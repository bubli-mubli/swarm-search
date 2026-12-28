// Изоляция CLI в files-режиме на macOS через sandbox-exec: запрещено всё, что не перечислено в профиле.
import { spawnSync } from 'node:child_process';
import { access, constants, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { bindCliSettings, findBinary, ProviderError, sandboxHome, sandboxPath, spawnProcess } from './base.mjs';

const sandboxExec = '/usr/bin/sandbox-exec';

const homebrewPrefixes = ['/opt/homebrew', '/usr/local'];
const systemReads = [
  '/System', '/bin', '/sbin', '/usr/bin', '/usr/lib', '/usr/libexec', '/usr/sbin', '/usr/share',
  '/Library/Apple', '/Library/Keychains', '/Library/Preferences', '/private/etc',
  '/private/var/db/dyld', '/private/var/db/mds', '/private/var/db/timezone', '/private/var/run/resolv.conf', '/private/var/select',
  // Библиотеки Homebrew нужны node; данные служб (var) и остальной префикс закрыты.
  ...homebrewPrefixes.flatMap(prefix =>
    ['Cellar', 'lib', 'opt', 'share', 'etc/ca-certificates'].map(name => join(prefix, name))),
];
const opensslName = /^openssl(?:@[\w.]+)?$/;
// Что прокси arcodex читает рядом с собой кроме обязательных config.json и proxy.mjs; в разных его версиях набор разный.
const poolReads = ['package.json', 'request-body.mjs', 'state.json', 'pauses.json', 'waf.json'];
const machServices = [
  'com.apple.bsd.dirhelper', 'com.apple.logd', 'com.apple.system.logger', 'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo', 'com.apple.system.opendirectoryd.membership',
];
// Проверка TLS-сертификатов и DNS; SecurityServer также открывает Claude его вход из связки ключей.
const onlineMachServices = [
  'com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.networkd', 'com.apple.ocspd', 'com.apple.trustd', 'com.apple.trustd.agent',
  'com.apple.SystemConfiguration.DNSConfiguration', 'com.apple.SystemConfiguration.configd',
];

function quote(value) {
  if (/[\0-\x1f\x7f]/.test(value)) throw new Error('files sandbox: control characters in a path');
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}
const rules = (filter, values) => values.map(value => `  (${filter} ${quote(value)})`).join('\n');

// node из Homebrew при старте читает etc/openssl@<версия>/openssl.cnf; номер меняется с обновлением, поэтому каталоги ищем.
// Открываем только этот файл: рядом с ним лежат private и certs.
// Ссылка, ведущая за пределы etc этого же Homebrew, ничего не открывает.
async function opensslReads() {
  const found = new Set();
  for (const prefix of homebrewPrefixes) {
    const etc = await realpath(join(prefix, 'etc')).catch(() => undefined);
    if (!etc) continue;
    for (const name of await readdir(etc).catch(() => [])) {
      if (!opensslName.test(name)) continue;
      const path = await realpath(join(etc, name)).catch(() => undefined);
      if (path && dirname(path) === etc && opensslName.test(basename(path)) && (await stat(path)).isDirectory()) found.add(join(path, 'openssl.cnf'));
    }
  }
  return [...found];
}

// Все пути — после realpath: sandbox-exec сверяет настоящие пути, а /tmp и /var на macOS — ссылки.
function seatbeltProfile({ runtime, read, write, online = false, keychain = false }) {
  const readable = rules('subpath', [...systemReads, ...runtime, ...read]);
  return `(version 1)
(deny default)
(allow process-fork)
(allow process-exec
${rules('subpath', ['/bin', '/usr/bin', ...runtime])})
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(allow ipc-posix-sem)
(allow ipc-posix-shm)
(allow mach-lookup
${rules('global-name', online ? [...machServices, ...onlineMachServices] : machServices)})
; Names and sizes only: node resolves every parent directory of its own files.
(allow file-read-metadata)
(allow file-read*
  (literal "/")
${readable})
(allow file-map-executable
${readable})
(allow file-read* file-write-data file-ioctl
${rules('literal', ['/dev/null', '/dev/zero', '/dev/tty', '/dev/dtracehelper'])})
(allow file-read*
${rules('literal', ['/dev/random', '/dev/urandom'])})
(allow file-read* file-write-data
  (subpath "/dev/fd"))
(allow file-write*
${rules('subpath', write)})
${keychain ? `; The Keychain library keeps its module index in the per-user cache and fails without it.
(allow file-read* file-write*
  (regex #"^/private/var/folders/[^/]+/[^/]+/C/mds(/|$)"))
` : ''}${online ? `(allow system-socket)
(allow network-outbound
  (literal "/private/var/run/mDNSResponder")
  (remote ip "*:*"))
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
` : ''}`;
}

// Каталог npm-пакета с платформенным соседом (@openai/codex-darwin-arm64) либо сам исполняемый файл.
function macRuntime(executable) {
  const pkg = /^.*\/node_modules\/(?:@[^/]+\/)?[^/.][^/]*(?=\/)/.exec(executable)?.[0];
  return pkg ? [pkg, join(dirname(pkg), `${pkg.slice(dirname(pkg).length + 1)}-darwin-${process.arch}`)] : [executable];
}

// Codex пишет ответ в файл -o: создаём его заранее и открываем на запись только его.
async function createOutput(cmd, args) {
  const outputIndex = args.lastIndexOf('-o') + 1;
  if (!outputIndex) throw new ProviderError(`files sandbox for ${cmd}: missing output path`);
  const output = resolve(args[outputIndex]);
  await writeFile(output, '', { flag: 'wx', mode: 0o600 });
  return realpath(output);
}

// Вход CLI на macOS: файлы настроек подставляются ссылками в пустой домашний каталог, секреты не копируются.
async function linkMacSettings(cmd, executable, home) {
  const mounts = [];
  const settings = { read: [], write: [], env: {}, online: await bindCliSettings(mounts, cmd, executable), keychain: false };
  if (cmd === 'arcodex' && settings.online) {
    const pool = dirname(dirname(executable));
    settings.read.push(join(pool, 'config.json'), join(pool, 'proxy.mjs'));
    for (const path of poolReads.map(name => join(pool, name))) {
      if ((await lstat(path).catch(() => undefined))?.isFile()) settings.read.push(path);
    }
    // Прокси не стартует без своего журнала.
    settings.write.push(join(pool, 'logs'));
    if (process.env.AGENTROUTER_CONNECT !== undefined) settings.env.AGENTROUTER_CONNECT = process.env.AGENTROUTER_CONNECT;
    return settings;
  }
  const link = async (source, target) => {
    await mkdir(dirname(target), { recursive: true });
    await symlink(source, target);
    settings.read.push(await realpath(source));
  };
  for (let i = 0; i < mounts.length; i += 3) await link(mounts[i + 1], join(home, mounts[i + 2].slice(sandboxHome.length)));
  if (cmd !== 'claude') return settings;

  // На macOS Claude хранит вход в связке ключей и ищет её от HOME.
  const library = join(homedir(), 'Library');
  if (await stat(join(library, 'Keychains', 'login.keychain-db')).catch(() => undefined)) {
    for (const name of ['Keychains/login.keychain-db', 'Preferences/com.apple.security.plist']) {
      if (await stat(join(library, name)).catch(() => undefined)) await link(join(library, name), join(home, 'Library', name));
    }
    // Имя записи в связке зависит от нестандартного каталога настроек.
    if (!settings.online && process.env.CLAUDE_CONFIG_DIR) settings.env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
    settings.online = settings.keychain = true;
  }
  return settings;
}

export async function runMacSandbox(cmd, args, options, shard, binary) {
  // Профиль сверяет настоящие пути, а tmpdir() на macOS лежит за ссылкой /var.
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'swarm-files-')));
  try {
    const [work, home, tmp, bin] = ['work', 'home', 'tmp', 'bin'].map(name => join(workspace, name));
    for (const dir of [work, home, tmp, bin]) await mkdir(dir, { mode: 0o700 });
    if (shard !== undefined) await writeFile(join(work, 'shard.txt'), shard, { mode: 0o600 });
    const executable = await realpath(binary);
    const node = await realpath(process.execPath);
    const runtime = [node, ...macRuntime(executable)];
    await symlink(node, join(bin, 'node'));
    const codex = cmd === 'arcodex' && await findBinary('codex');
    if (codex) {
      const helper = await realpath(codex);
      runtime.push(...macRuntime(helper));
      await symlink(helper, join(bin, 'codex'));
    }
    const { read, write, env, online, keychain } = await linkMacSettings(cmd, executable, home);
    read.push(workspace, ...await opensslReads());
    write.push(home, tmp);
    if (cmd === 'gemini' && args.at(-2) === '--policy') read.push(await realpath(args.at(-1)));
    if (cmd === 'arcodex' || cmd === 'codex') {
      const output = await createOutput(cmd, args);
      read.push(output);
      write.push(output);
      args = ['-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false', ...args];
    }
    const user = process.env.USER || userInfo().username;
    return await spawnProcess(cmd, ['-p', seatbeltProfile({ runtime, read, write, online, keychain }), '--', executable, ...args], options, {
      launcher: sandboxExec, cwd: work,
      env: { PATH: `${bin}:${sandboxPath}`, HOME: home, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp, USER: user, LOGNAME: user, ...env },
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

// Почему CLI нельзя изолировать на этой машине; undefined — можно.
export async function filesSandboxIssue() {
  const mac = process.platform === 'darwin';
  if (!mac && process.platform !== 'linux') {
    return `CLI isolation requires Linux with bubblewrap or macOS with sandbox-exec (running on ${process.platform})`;
  }
  const [name, sandbox] = mac ? ['sandbox-exec', sandboxExec] : ['bubblewrap', '/usr/bin/bwrap'];
  try {
    await access(sandbox, constants.X_OK);
  } catch (error) {
    return `CLI isolation requires executable ${name} at ${sandbox} (${error.code})`;
  }
  if (!mac) return;
  // Внутри чужой песочницы sandbox-exec есть, но применить профиль не может.
  const probe = spawnSync(sandbox, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8', env: {}, timeout: 5000 });
  if (probe.status !== 0) {
    return `CLI isolation: ${sandbox} does not work here (${probe.stderr?.trim() || probe.error?.message || `exit ${probe.status}`})`;
  }
}

// Потомки процесса: у системных программ ps не показывает метку, их видно только по дереву.
function macDescendants(root) {
  const table = spawnSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 1000 });
  const rows = (table.stdout || '').trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  const tree = new Set([root]);
  for (let size = 0; size !== tree.size;) {
    size = tree.size;
    for (const [pid, parent] of rows) if (tree.has(parent)) tree.add(pid);
  }
  tree.delete(root);
  return tree;
}

// Завершает группу процесса на macOS и потомков, ушедших из неё в свою сессию.
export function killMacProcesses(child) {
  const running = child.exitCode === null && child.signalCode === null;
  const tree = running ? macDescendants(child.pid) : [];
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch { child.kill('SIGKILL'); }
  for (const pid of tree) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* exited/inaccessible */ }
  }
}

export function killMacTagged(processTag) {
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
