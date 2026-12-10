// Общие утилиты для провайдеров: запуск CLI-процессов и HTTP-запросы к API.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { access, constants, lstat, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

// Проверяет, есть ли исполняемый файл в PATH.
async function findBinary(name, searchPath = process.env.PATH || '') {
  const dirs = searchPath.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      const path = resolve(dir, name);
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch {
      // ищем дальше
    }
  }
}

export async function hasBinary(name) {
  return Boolean(await findBinary(name));
}

export class ProviderError extends Error {
  constructor(message, { provider, cause, stderr, stdout, status, retryAfterMs } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    // HTTP-статус ответа API: по нему рой решает, повторять ли задание на другом провайдере.
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    this.cause = cause;
    this.stderr = stderr;
    if (stdout) this.stdout = stdout;
  }
}

const filesSandbox = new AsyncLocalStorage();
const bubblewrap = '/usr/bin/bwrap';
const sandboxPath = '/usr/bin:/bin';
const sandboxHome = '/tmp/home';
const cliPackages = {
  gemini: ['/node_modules/@google/gemini-cli', '/bundle/gemini.js'],
  codex: ['/node_modules/@openai/codex', '/bin/codex.js'],
};

async function bindCliRuntime(sandboxArgs, cmd, executable) {
  const [packagePath, entry] = cliPackages[cmd] ?? [];
  const runtime = entry && executable.endsWith(packagePath + entry) ? executable.slice(0, -entry.length) : executable;
  sandboxArgs.push('--ro-bind', runtime, runtime);

  const launcher = await open(executable, constants.O_RDONLY | constants.O_NONBLOCK).catch(error => {
    if (error.code !== 'EACCES') throw error;
  });
  if (!launcher) return;
  try {
    const header = Buffer.alloc(256);
    const { bytesRead } = await launcher.read(header);
    const shebang = /^#![ \t]*(?:(\/(?:usr\/)?bin\/(?:sh|bash|zsh))|\/usr\/bin\/env[ \t]+(?:-S[ \t]+)?(sh|bash|zsh))(?=\s|$)/;
    const [, path, shell] = shebang.exec(header.toString('utf8', 0, bytesRead)) ?? [];
    const interpreter = path ?? (shell && await findBinary(shell, sandboxPath));
    if (interpreter && interpreter !== '/bin/sh') sandboxArgs.push('--ro-bind-try', interpreter, interpreter);
  } finally {
    await launcher.close();
  }
}

async function bindCliFile(sandboxArgs, source, target = source) {
  const file = await lstat(source).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  });
  if (!file?.isFile()) return false;
  sandboxArgs.push('--ro-bind', source, target);
  return true;
}

async function bindCliSettings(sandboxArgs, cmd, executable) {
  if (cmd === 'arcodex') {
    const pool = dirname(dirname(executable));
    const mounts = [];
    if (!await bindCliFile(mounts, join(pool, 'config.json')) || !await bindCliFile(mounts, join(pool, 'proxy.mjs'))) return false;
    sandboxArgs.push(...mounts, '--tmpfs', join(pool, 'logs'));
    const connect = process.env.AGENTROUTER_CONNECT;
    if (connect !== undefined) sandboxArgs.push('--setenv', 'AGENTROUTER_CONNECT', connect);
    return true;
  }
  if (cmd === 'codex') {
    const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
    const target = join(sandboxHome, '.codex');
    const settings = await bindCliFile(sandboxArgs, join(home, 'config.toml'), join(target, 'config.toml'));
    const login = await bindCliFile(sandboxArgs, join(home, 'auth.json'), join(target, 'auth.json'));
    return settings || login;
  }
  if (cmd === 'claude') {
    const home = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
    return bindCliFile(sandboxArgs, join(home, '.credentials.json'), join(sandboxHome, '.claude', '.credentials.json'));
  }
  return false;
}

export function withFilesSandbox(shard, run) {
  return filesSandbox.run({ shard }, run);
}

async function runIsolatedProcess(cmd, args, options, shard) {
  if (process.platform !== 'linux') throw new ProviderError('files CLI sandbox requires Linux with bubblewrap');
  const binary = await findBinary(cmd);
  if (!binary) throw new ProviderError(`failed to start ${cmd}: ENOENT (not found in PATH)`);
  const executable = await realpath(binary);
  const workspace = await mkdtemp(join(tmpdir(), 'swarm-files-'));
  try {
    if (shard !== undefined) await writeFile(join(workspace, 'shard.txt'), shard, { mode: 0o600 });
    const sandboxArgs = [
      '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
      '--disable-userns', '--die-with-parent', '--new-session',
      '--clearenv', '--setenv', 'PATH', sandboxPath, '--setenv', 'HOME', sandboxHome, '--setenv', 'TMPDIR', '/tmp',
      '--dev', '/dev', '--tmpfs', '/tmp', '--dir', sandboxHome,
      '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
      '--ro-bind', '/usr/bin/env', '/usr/bin/env', '--ro-bind', '/bin/sh', '/bin/sh',
      '--ro-bind', process.execPath, '/usr/bin/node',
      '--ro-bind', process.execPath, process.execPath,
      '--ro-bind', resolve(workspace), '/work', '--chdir', '/work',
    ];
    await bindCliRuntime(sandboxArgs, cmd, executable);

    if (cmd === 'arcodex') {
      const codex = await findBinary('codex');
      if (codex) {
        const helper = await realpath(codex);
        await bindCliRuntime(sandboxArgs, 'codex', helper);
        if (helper !== '/usr/bin/codex') sandboxArgs.push('--symlink', helper, '/usr/bin/codex');
      }
    }
    if (cmd === 'arcodex' || cmd === 'codex' || cmd === 'claude') {
      sandboxArgs.push('--proc', '/proc', '--remount-ro', '/proc');
    }

    if (await bindCliSettings(sandboxArgs, cmd, executable)) {
      sandboxArgs.push('--share-net');
      for (const file of ['/etc/resolv.conf', '/etc/ssl/certs/ca-certificates.crt']) {
        sandboxArgs.push('--ro-bind-try', file, file);
      }
      if (cmd === 'arcodex' || cmd === 'codex') {
        args = ['-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false', ...args];
      }
    } else {
      sandboxArgs.push('--unshare-net');
    }

    if (cmd === 'gemini' && args.at(-2) === '--policy') {
      const policy = resolve(args.at(-1));
      sandboxArgs.push('--ro-bind', policy, policy);
    }
    if (cmd === 'codex' || cmd === 'arcodex') {
      const outputIndex = args.lastIndexOf('-o') + 1;
      if (!outputIndex) throw new ProviderError(`files sandbox for ${cmd}: missing output path`);
      const output = resolve(args[outputIndex]);
      await writeFile(output, '', { flag: 'wx', mode: 0o600 });
      sandboxArgs.push('--bind', output, output);
    }
    return await spawnProcess(cmd, [...sandboxArgs, '--', executable, ...args], options, true);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

// Запускает процесс, собирает stdout/stderr, завершает дерево при остановке.
export function runProcess(cmd, args, options) {
  const isolation = filesSandbox.getStore();
  return isolation ? runIsolatedProcess(cmd, args, options, isolation.shard) : spawnProcess(cmd, args, options);
}

function spawnProcess(cmd, args, { input, timeoutMs = 180_000, env, signal } = {}, isolated = false) {
  return new Promise((resolve, reject) => {
    const label = isolated ? `files sandbox for ${cmd}` : cmd;
    if (signal?.aborted) return reject(new ProviderError(`${label} aborted`, { stderr: '' }));
    const processTag = `SWARM_PROCESS_${randomUUID().replaceAll('-', '')}`;
    const child = spawn(isolated ? bubblewrap : cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: isolated ? {} : { ...process.env, ...env, [processTag]: '1' },
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let inputError;
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };

    const terminateOwnedProcesses = () => {
      if (child.pid) {
        if (process.platform === 'win32') {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
          killer.on('error', () => child.kill('SIGKILL'));
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch { child.kill('SIGKILL'); }
        }
      }
      if (isolated) return;
      if (process.platform === 'linux') {
        // Метка переживает setsid.
        const tag = `${processTag}=1`;
        try {
          let killed;
          do {
            killed = false;
            for (const pid of readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
              try {
                if (!readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(tag)) continue;
                process.kill(Number(pid), 'SIGKILL');
                killed = true;
              } catch { /* exited/inaccessible */ }
            }
          } while (killed); // Повторяем для новых детей.
        } catch { /* no procfs: group only */ }
      } else if (process.platform === 'darwin') {
        // Detached descendants can leave the original process group on macOS too.
        // Match only our random inherited environment marker; never print process environments.
        const tag = new RegExp(`(?:^|\\s)${processTag}=1(?:\\s|$)`);
        try {
          for (let sweep = 0; sweep < 4; sweep++) {
            const snapshot = spawnSync('/bin/ps', ['eww', '-axo', 'pid=,command='], {
              encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 1000,
            });
            if (snapshot.status !== 0) break;
            const owned = snapshot.stdout.split('\n').filter(line => tag.test(line))
              .map(line => Number(line.trim().match(/^\d+/)?.[0])).filter(pid => pid && pid !== process.pid);
            if (!owned.length) break;
            for (const pid of owned) {
              try { process.kill(pid, 'SIGKILL'); } catch { /* exited/inaccessible */ }
            }
          }
        } catch { /* no process table: group only */ }
      }
    };

    const stop = (error) => {
      if (settled) return;
      terminateOwnedProcesses();
      // Освобождаем каналы.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      finish(reject, error);
    };

    const timer = setTimeout(() => stop(new ProviderError(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`, { stderr })), timeoutMs);

    const onAbort = () => {
      stop(new ProviderError(`${label} aborted`, { stderr }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.on('error', (err) => {
      if (err.code !== 'EPIPE') inputError = err;
    });
    child.on('error', (err) => finish(reject, new ProviderError(`failed to start ${label}: ${err.message}`, { cause: err })));
    child.on('exit', () => {
      if (settled) return;
      clearTimeout(timer);
      // Основной процесс завершён: убираем потомков, но дочитываем каналы до close.
      terminateOwnedProcesses();
    });
    child.on('close', (code) => {
      if (inputError) finish(reject, new ProviderError(`${label} stdin: ${inputError.message}`, { cause: inputError, stderr }));
      else if (code === 0) finish(resolve, { stdout, stderr });
      else finish(reject, new ProviderError(`${label} exited with code ${code}`, { stderr: stderr || stdout, stdout: stderr && stdout }));
    });

    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

function retryAfterDelay(value) {
  const header = value?.trim();
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const timestamp = /^[a-z]{3}[ ,]/i.test(header) ? Date.parse(header) : NaN;
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
}

// POST JSON с таймаутом, возвращает распарсенный ответ или бросает ProviderError.
export async function postJson(url, { headers = {}, body, timeoutMs = 180_000, signal, provider }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new ProviderError(`${provider}: HTTP ${res.status} ${text.slice(0, 500)}`, {
        provider, status: res.status, retryAfterMs: retryAfterDelay(res.headers?.get('retry-after')),
      });
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new ProviderError(`${provider}: non-JSON response`, { provider, cause: err });
    }
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`${provider}: ${err.name === 'AbortError' ? 'timed out' : err.message}`, { provider, cause: err });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Склеивает system + prompt для CLI, у которых нет отдельного system-параметра.
export function mergeSystem(system, prompt) {
  return system ? `<instructions>\n${system}\n</instructions>\n\n${prompt}` : prompt;
}
