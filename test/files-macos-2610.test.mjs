// Изоляция files-режима на macOS. На Linux платформа и sandbox-exec подменяются: проверяются команда, профиль и уборка.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packageConfigsAbove, tempDir } from './helpers.mjs';

const cli = fileURLToPath(new URL('../bin/swarm-search.mjs', import.meta.url));
const timeout = 20_000;

async function fixture(t, { sandbox } = {}) {
  const dir = await realpath(await tempDir(t));
  const [bin, home, tmp, pool] = ['bin', 'home', 'tmp', 'pool'].map(name => join(dir, name));
  await Promise.all([bin, home, tmp, join(pool, 'bin'), join(pool, 'logs')].map(path => mkdir(path, { recursive: true })));
  const corpus = join(dir, 'server.mjs');
  const secret = join(home, 'private.txt');
  await writeFile(corpus, 'const port = 8787;\n');
  await writeFile(secret, 'host only');
  const env = { PATH: bin, HOME: home, TMPDIR: tmp, USER: 'fixture', HOST_ONLY: 'not for the sandbox',
    ANTHROPIC_API_KEY: 'fixture-not-a-key', OPENROUTER_API_KEY: 'fixture-not-a-key' };
  const log = join(dir, 'sandbox.log');
  // Файлы, которые поддельная песочница по-настоящему закрывает, если профиль их не открыл: [путь на диске, путь в профиле].
  const guard = join(dir, 'guarded.json');
  if (sandbox) {
    const launcher = join(dir, 'fake-sandbox-exec');
    await writeFile(launcher, `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const [flag, profile, ...rest] = process.argv.slice(2);
${sandbox === 'broken' ? "process.stderr.write('sandbox_apply: Operation not permitted\\n'); process.exit(71);" : ''}
if (rest[0] !== '--') process.exit(rest[0] === '/usr/bin/true' ? 0 : 64);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ flag, profile, command: rest.slice(1), env: process.env, cwd: process.cwd(),
  work: fs.readdirSync('.') }) + '\\n');
const canRead = ${canRead};
const guarded = fs.existsSync(${JSON.stringify(guard)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(guard)}, 'utf8')) : [];
const closed = guarded.filter(([, path]) => !canRead(profile, path)).map(([file]) => file);
for (const file of closed) fs.chmodSync(file, 0);
const result = spawnSync(rest[1], rest.slice(2), { stdio: 'inherit' });
for (const file of closed) fs.chmodSync(file, 0o644);
process.exit(result.status ?? 1);
`, { mode: 0o755 });
    const preload = join(dir, 'preload.mjs');
    await writeFile(preload, `import fs from 'node:fs/promises';
import children from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
// Homebrew этой машины не виден: его etc лежит в каталоге теста, а настоящие пути возвращаются как на маке.
const brew = ${JSON.stringify(join(dir, 'brew'))};
const toBrew = path => /^\\/(?:opt\\/homebrew|usr\\/local)\\/(?:brew-)?etc(?:\\/|$)/.test(path) ? brew + path : path;
for (const name of ['realpath', 'readdir', 'stat']) {
  const original = fs[name];
  fs[name] = async (path, ...args) => {
    const result = await original(toBrew(path), ...args);
    return name === 'realpath' && result.startsWith(brew + '/') ? result.slice(brew.length) : result;
  };
}
const swap = path => path === '/usr/bin/sandbox-exec' ? ${JSON.stringify(sandbox === 'missing' ? join(dir, 'missing') : launcher)} : path;
const { access } = fs;
const { spawn, spawnSync } = children;
fs.access = (path, ...args) => access(swap(path), ...args);
children.spawn = (path, ...args) => spawn(swap(path), ...args);
children.spawnSync = (path, ...args) => spawnSync(swap(path), ...args);
syncBuiltinESMExports();
globalThis.fetch = async url => { process.stderr.write('PAID CALL ' + url + '\\n'); throw new Error('no network in this test'); };
Object.defineProperty(process, 'platform', { value: 'darwin' });
`);
    env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
  }
  const run = (provider, extraEnv = {}) => new Promise(resolve => {
    execFile(process.execPath, [cli, 'run', 'Which port?', '--mode', 'files', '--paths', corpus, '--workers', '1', '--rounds', '1',
      '--rank', 'off', '--json', ...(provider ? ['--provider', provider] : [])], { env: { ...env, ...extraEnv } },
    (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { dir, bin, home, tmp, pool, corpus, secret, guard, run, calls };
}

// Поддельный CLI: отвечает как воркер или синтезатор, body выполняется до ответа.
const engine = (body = '') => `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
(async () => {
  let input = args.join('\\n');
  for await (const chunk of process.stdin) input += chunk;
  let text = input.includes('You are the synthesizer') ? 'The port is 8787 [1].\\n\\n## Sources\\n1. server.mjs:1'
    : '## Findings\\n- The port is 8787 (server.mjs:1)';
  ${body}
  if (args.includes('-o')) fs.writeFileSync(args[args.lastIndexOf('-o') + 1], text);
  else process.stdout.write(JSON.stringify({ result: text }));
})();
`;

async function install(f, name) {
  if (name === 'claude') {
    await mkdir(join(f.home, '.claude'));
    await writeFile(join(f.home, '.claude', '.credentials.json'), '{}');
    await writeFile(join(f.bin, 'claude'), engine(), { mode: 0o755 });
    return { runtime: [join(f.bin, 'claude')], login: [join(f.home, '.claude', '.credentials.json')], extraWrite: [] };
  }
  const pkg = join(f.dir, 'lib', 'node_modules', '@openai', 'codex');
  await mkdir(join(pkg, 'bin'), { recursive: true });
  await writeFile(join(pkg, 'package.json'), '{"type":"commonjs"}');
  await writeFile(join(pkg, 'bin', 'codex.js'), engine(), { mode: 0o755 });
  await symlink(join(pkg, 'bin', 'codex.js'), join(f.bin, 'codex'));
  if (name === 'codex') {
    await mkdir(join(f.home, '.codex'));
    const login = ['config.toml', 'auth.json'].map(file => join(f.home, '.codex', file));
    await Promise.all(login.map(path => writeFile(path, '')));
    return { runtime: [pkg, `${pkg}-darwin-${process.arch}`], login, extraWrite: [] };
  }
  const login = ['config.json', 'proxy.mjs', 'package.json', 'request-body.mjs', 'state.json', 'pauses.json', 'waf.json'].map(file => join(f.pool, file));
  await Promise.all(login.map(path => writeFile(path, '')));
  const launcher = join(f.pool, 'bin', 'arcodex');
  await writeFile(launcher, '#!/bin/sh\nexec codex "$@"\n', { mode: 0o755 });
  await symlink(launcher, join(f.bin, 'arcodex'));
  return { runtime: [launcher, pkg], login, extraWrite: [join(f.pool, 'logs')] };
}

const block = (profile, start) => profile.slice(profile.indexOf(start)).split('\n(')[0];
const paths = text => [...text.matchAll(/\((?:subpath|literal) "([^"]+)"\)/g)].map(([, path]) => path);

// Открыт ли файл на чтение хоть одним правилом профиля.
const canRead = (profile, path) => profile.split('\n(').filter(rule => rule.startsWith('allow file-read*'))
  .flatMap(rule => [...rule.matchAll(/\((subpath|literal) "([^"]+)"\)/g)])
  .some(([, filter, allowed]) => path === allowed || (filter === 'subpath' && path.startsWith(`${allowed}/`)));

for (const name of ['claude', 'codex', 'arcodex']) {
  test(`FAILS_ON_OLD 2610: macOS files runs ${name} inside sandbox-exec with a closed profile`, { timeout }, async t => {
    const f = await fixture(t, { sandbox: 'works' });
    const { runtime, login, extraWrite } = await install(f, name);
    const { code, stdout, stderr } = await f.run(name === 'claude' ? undefined : `${name}-cli`);
    assert.doesNotMatch(stderr, /PAID CALL/, 'file contents were sent to a paid API');
    assert.equal(code, 0, stderr);
    const { report } = JSON.parse(stdout);
    assert.deepEqual([report.workers[0].provider, report.synthesis.provider], [`${name}-cli`, `${name}-cli`]);

    const calls = await f.calls();
    assert.equal(calls.length, 2, 'worker and synthesis both run in the sandbox');
    assert.deepEqual(calls.map(call => call.work), [['shard.txt'], []]);
    for (const { flag, profile, command, env, cwd } of calls) {
      const workspace = dirname(cwd);
      assert.ok(workspace.startsWith(join(f.tmp, 'swarm-files-')));
      assert.equal(flag, '-p');
      assert.equal(command[0], runtime[0].endsWith('codex') && name === 'codex' ? join(runtime[0], 'bin', 'codex.js') : runtime[0]);
      // Закрытый package.json выше заглушки не дал бы node 26 её запустить.
      const [config] = packageConfigsAbove(dirname(command[0]));
      assert.ok(!config || canRead(profile, config), `node cannot read ${config}`);
      assert.match(profile, /^\(version 1\)\n\(deny default\)\n/);
      assert.equal((profile.match(/\(/g)).length, (profile.match(/\)/g)).length, 'balanced profile');
      // Кроме закрытого списка, в профиле нет правил на чтение содержимого или запись без пути.
      assert.doesNotMatch(profile, /\(allow (?:default|file-read\*|file-write\*|file\*|network\*|mach-lookup|process-exec)\)/);

      const output = command.includes('-o') ? [command[command.lastIndexOf('-o') + 1]] : [];
      assert.deepEqual(paths(block(profile, '(allow file-write*')).sort(),
        [...extraWrite, ...output, join(workspace, 'home'), join(workspace, 'tmp')].sort());
      const readable = paths(block(profile, '(allow file-read*\n  (literal "/")'));
      const own = readable.filter(path => path.startsWith(`${f.dir}/`));
      for (const path of [...runtime, ...login, workspace]) assert.ok(own.includes(path), path);
      for (const path of own) assert.ok([...runtime, ...login, ...output, workspace].some(allowed => path.startsWith(allowed)), `extra read: ${path}`);
      for (const hidden of [f.corpus, f.secret, join(f.home, '.claude.json'), '/Users/someone/project', '/Volumes/disk', '/opt/homebrew/var/db',
        '/Library/Application Support', '/private/var/folders/x']) {
        assert.ok(!readable.some(path => path !== '/' && (hidden === path || hidden.startsWith(`${path}/`))), `${hidden} is readable`);
      }
      assert.match(profile, /\(remote ip "\*:\*"\)/, 'a signed-in CLI reaches its model');

      assert.deepEqual([env.HOST_ONLY, env.ANTHROPIC_API_KEY, env.OPENROUTER_API_KEY], [undefined, undefined, undefined]);
      assert.equal(env.HOME, join(workspace, 'home'));
      assert.equal(env.TMPDIR, join(workspace, 'tmp'));
      assert.equal(env.PATH, `${join(workspace, 'bin')}:/usr/bin:/bin`);
      if (name !== 'claude') assert.ok(command.includes('features.shell_tool=false') && command.includes('features.unified_exec=false'));
    }
    assert.deepEqual(await readdir(f.tmp), [], 'temporary run directories must be removed');
    for (const path of login) await readFile(path);
  });
}

test('FAILS_ON_OLD 2644: macOS files opens Homebrew openssl settings of any version and nothing else in etc', { timeout }, async t => {
  const f = await fixture(t, { sandbox: 'works' });
  await install(f, 'codex');
  const [arm, intel] = ['/opt/homebrew/etc', '/usr/local/brew-etc'];
  const inBrew = path => join(f.dir, 'brew', path);
  const folders = [`${arm}/openssl`, `${arm}/openssl@3`, `${arm}/openssl@4`, `${intel}/openssl@1.1`, `${intel}/openssl@12`,
    `${arm}/nginx`, `${arm}/openssl-backup`, `${arm}/my-openssl@4`, `${intel}/nginx`];
  for (const folder of folders) await mkdir(inBrew(folder), { recursive: true });
  await writeFile(inBrew(`${arm}/openssl@7`), 'not a folder');
  await mkdir(join(f.home, 'openssl@9'));
  // Весь etc за ссылкой; ссылка на соседнюю версию; ссылки, уводящие к чужим файлам.
  await symlink(inBrew(intel), inBrew('/usr/local/etc'));
  await symlink('openssl@4', inBrew(`${arm}/openssl@5`));
  await symlink('nginx', inBrew(`${arm}/openssl@6`));
  await symlink(f.home, inBrew(`${arm}/openssl@8`));
  await symlink(join(f.home, 'openssl@9'), inBrew(`${arm}/openssl@9`));

  const { code, stderr } = await f.run('codex-cli');
  assert.equal(code, 0, stderr);
  const [{ profile }] = await f.calls();
  for (const folder of folders.slice(0, 5)) assert.ok(canRead(profile, `${folder}/openssl.cnf`), `${folder} is closed`);
  for (const path of [arm, intel, '/usr/local/etc', `${arm}/my.cnf`, `${arm}/openssl@7`, ...folders.slice(5).map(folder => `${folder}/secret`),
    f.secret, join(f.home, 'openssl@9', 'key.pem'), join(f.home, '.ssh', 'id_ed25519'), join(f.home, '.zshrc'), join(f.home, 'project', '.env')]) {
    assert.ok(!canRead(profile, path), `${path} is readable`);
  }
  assert.ok(!paths(block(profile, '(allow file-write*')).some(path => path.includes('openssl')), 'openssl settings stay read-only');
});

for (const name of ['codex', 'arcodex']) {
  test(`FAILS_ON_OLD 2689: macOS files is answered by ${name} itself, not by the spare engine`,
    { skip: process.getuid?.() === 0 && 'root reads closed files', timeout }, async t => {
      const f = await fixture(t, { sandbox: 'works' });
      await install(f, 'claude');
      await install(f, name);
      // Как node 26 из Homebrew: без своего openssl.cnf не стартует.
      const cnf = '/opt/homebrew/etc/openssl@4/openssl.cnf';
      const cnfFile = join(f.dir, 'brew', cnf);
      await mkdir(dirname(cnfFile), { recursive: true });
      await writeFile(cnfFile, 'openssl_conf = default');
      const guarded = [[cnfFile, cnf]];
      await writeFile(join(f.dir, 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
        engine(`fs.readFileSync(${JSON.stringify(cnfFile)});`), { mode: 0o755 });
      if (name === 'arcodex') {
        // Прокси с двумя ключами: первый на паузе. Не прочитав файлы рядом, он берёт первый и получает 403, как в письме №6503.
        const files = {
          'package.json': '{"type":"module"}',
          'config.json': '{"keys":["paused","working"]}',
          'request-body.mjs': 'export const args = process.argv.slice(3);',
          'state.json': '{}', 'waf.json': '{}', 'pauses.json': '{"paused":true}',
          'proxy.mjs': `import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { args } from './request-body.mjs';
const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
let paused = {};
try { read('./state.json'); read('./waf.json'); paused = read('./pauses.json'); } catch {}
if (read('./config.json').keys.find(key => !paused[key]) !== 'working') {
  console.error('HTTP 403: no access to the model');
  process.exit(1);
}
process.exit(spawnSync(process.argv[2], args, { stdio: 'inherit' }).status ?? 1);
`,
        };
        for (const [file, text] of Object.entries(files)) {
          await writeFile(join(f.pool, file), text);
          guarded.push([join(f.pool, file), join(f.pool, file)]);
        }
        await writeFile(join(f.pool, 'bin', 'arcodex'), `#!/bin/sh\nexec node ${JSON.stringify(join(f.pool, 'proxy.mjs'))} codex "$@"\n`, { mode: 0o755 });
      }
      await writeFile(f.guard, JSON.stringify(guarded));

      const { code, stdout, stderr } = await f.run(`${name}-cli`);
      assert.equal(code, 0, stderr);
      const { report } = JSON.parse(stdout);
      assert.deepEqual([report.workers[0].provider, report.synthesis.provider], [`${name}-cli`, `${name}-cli`]);
      assert.ok(report.providerAttempts.every(({ ok }) => ok), JSON.stringify(report.providerAttempts));
      assert.equal((await f.calls()).length, 2, 'the spare engine must not start');
    });
}

test('FAILS_ON_OLD 2689: macOS files opens only openssl.cnf, not the keys and certificates next to it', { timeout }, async t => {
  const f = await fixture(t, { sandbox: 'works' });
  await install(f, 'codex');
  const folders = ['/opt/homebrew/etc/openssl@3', '/opt/homebrew/etc/openssl@4', '/usr/local/etc/openssl@4'];
  for (const folder of folders) await mkdir(join(f.dir, 'brew', folder, 'private'), { recursive: true });
  const { code, stderr } = await f.run('codex-cli');
  assert.equal(code, 0, stderr);
  const [{ profile }] = await f.calls();
  for (const folder of folders) {
    assert.ok(canRead(profile, `${folder}/openssl.cnf`), `${folder}/openssl.cnf is closed`);
    for (const name of ['', '/private/server.key', '/certs/own.pem', '/openssl.cnf.default']) {
      assert.ok(!canRead(profile, folder + name), `${folder}${name} is readable`);
    }
  }
  // cert.pem в папке openssl — ссылка сюда: node из Homebrew берёт отсюда корневые сертификаты.
  assert.ok(canRead(profile, '/opt/homebrew/etc/ca-certificates/cert.pem'));
});

test('FAILS_ON_OLD 2644: macOS files opens to the arcodex proxy only its own files, read-only', { timeout }, async t => {
  const f = await fixture(t, { sandbox: 'works' });
  const { login } = await install(f, 'arcodex');
  const [waf, closed] = [join(f.pool, 'waf.json'), ['.env', 'config.json.bak', 'claim.mjs', 'profiles/cookies'].map(name => join(f.pool, name))];
  await rm(waf);
  await symlink(f.secret, waf);
  await rm(join(f.pool, 'pauses.json'));

  const { code, stderr } = await f.run('arcodex-cli');
  assert.equal(code, 0, stderr);
  const [{ profile }] = await f.calls();
  const missing = [waf, join(f.pool, 'pauses.json')];
  for (const path of login) assert.equal(canRead(profile, path), !missing.includes(path), path);
  for (const path of [f.pool, f.secret, f.corpus, ...closed]) assert.ok(!canRead(profile, path), `${path} is readable`);
  assert.deepEqual(paths(block(profile, '(allow file-write*')).filter(path => path.startsWith(f.pool)), [join(f.pool, 'logs')]);
});

test('2644: CLI stubs live outside the repository with no package.json above them', async t => {
  const dir = await tempDir(t);
  assert.equal(dir, await realpath(dir));
  assert.deepEqual(packageConfigsAbove(dir), []);
  assert.ok(!dir.startsWith(fileURLToPath(new URL('../', import.meta.url))));
});

test('2610: macOS files gives only Claude its Keychain login and no network to a CLI without one', { timeout }, async t => {
  const f = await fixture(t, { sandbox: 'works' });
  await writeFile(join(f.bin, 'claude'), engine(), { mode: 0o755 });
  await f.run('claude-cli');
  const [offline] = await f.calls();
  assert.doesNotMatch(offline.profile, /network|SecurityServer|Keychains\/login/);

  const keychain = join(f.home, 'Library', 'Keychains', 'login.keychain-db');
  await mkdir(dirname(keychain), { recursive: true });
  await writeFile(keychain, '');
  await f.run('claude-cli');
  const online = (await f.calls()).at(-1);
  assert.ok(online.profile.includes(`(subpath "${keychain}")`));
  assert.ok(!block(online.profile, '(allow file-write*').includes('Keychains'), 'the Keychain stays read-only');
  assert.match(online.profile, /SecurityServer[^]*\(remote ip "\*:\*"\)/);
});

for (const [sandbox, reason] of [['missing', /\/usr\/bin\/sandbox-exec \(ENOENT\)/], ['broken', /sandbox-exec does not work here \(sandbox_apply: Operation not permitted\)/]]) {
  test(`FAILS_ON_OLD 2610: macOS files with ${sandbox} sandbox-exec stops without running a CLI or a paid API`, { timeout }, async t => {
    const f = await fixture(t, { sandbox });
    const ran = join(f.dir, 'ran');
    await writeFile(join(f.bin, 'claude'), engine(`fs.writeFileSync(${JSON.stringify(ran)}, '');`), { mode: 0o755 });
    for (const provider of [undefined, 'mixed', 'claude-cli']) {
      const { code, stderr } = await f.run(provider);
      assert.doesNotMatch(stderr, /PAID CALL/, 'file contents were sent to a paid API');
      assert.equal(code, 1);
      assert.match(stderr, reason);
      assert.match(stderr, /No unsandboxed CLI will run/);
      assert.match(stderr, /regular macOS terminal/);
    }
    await assert.rejects(readFile(ran), { code: 'ENOENT' });
  });
}

test('FAILS_ON_OLD 2610: macOS files timeout kills every child process', { timeout }, async t => {
  const f = await fixture(t, { sandbox: 'works' });
  const pids = join(f.dir, 'pids');
  await writeFile(pids, '');
  // Первый потомок ушёл в свою сессию, второй ещё и без метки: у системных программ macOS ps её не показывает.
  await writeFile(join(f.bin, 'claude'), `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const child = env => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore', env });
require('node:fs').writeFileSync(${JSON.stringify(pids)}, [process.pid, child(process.env).pid, child({}).pid].join(' '));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const { code, stderr } = await f.run('claude-cli', { SWARM_TIMEOUT_MS: '2500' });
  assert.equal(code, 1);
  assert.match(stderr, /timed out/);
  const started = (await readFile(pids, 'utf8')).split(' ').filter(Boolean).map(Number);
  assert.equal(started.length, 3, 'the CLI must start inside the sandbox');
  const alive = async pid => {
    try { process.kill(pid, 0); } catch { return false; }
    return process.platform !== 'linux' || !/^\d+ \(.*\) [ZX]/.test(await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '0 () X'));
  };
  await delay(200);
  const left = [];
  for (const pid of started) if (await alive(pid)) left.push(pid);
  for (const pid of left) process.kill(pid, 'SIGKILL');
  assert.deepEqual(left, []);
  assert.deepEqual(await readdir(f.tmp), []);
});

// Здесь работает настоящий sandbox-exec: эту часть Linux проверить не может.
test('2610: real sandbox-exec hides host files, blocks writes and keeps the login readable',
  { skip: process.platform !== 'darwin' && 'needs macOS', timeout }, async t => {
    const f = await fixture(t);
    const login = join(f.home, '.claude', '.credentials.json');
    const listener = createServer(socket => socket.destroy());
    await once(listener.listen(0, '127.0.0.1'), 'listening');
    t.after(() => new Promise(resolve => listener.close(resolve)));
    await mkdir(dirname(login));
    await writeFile(login, '{}');
    await writeFile(join(f.bin, 'claude'), engine(`
  const attempt = action => { try { action(); return 'allowed'; } catch (error) { return error.code; } };
  const connected = await new Promise(resolve => require('node:net').connect(${listener.address().port}, '127.0.0.1')
    .once('connect', () => resolve(true)).once('error', () => resolve(false)));
  const seen = {
    original: attempt(() => fs.readFileSync(${JSON.stringify(f.corpus)})), secret: attempt(() => fs.readFileSync(${JSON.stringify(f.secret)})),
    listing: attempt(() => fs.readdirSync(${JSON.stringify(f.home)})), write: attempt(() => fs.writeFileSync(${JSON.stringify(join(f.home, 'spill'))}, '')),
    work: attempt(() => fs.writeFileSync('spill', '')), loginWrite: attempt(() => fs.writeFileSync(process.env.HOME + '/.claude/.credentials.json', '')),
    login: attempt(() => fs.readFileSync(process.env.HOME + '/.claude/.credentials.json')), temp: attempt(() => fs.writeFileSync(process.env.TMPDIR + '/x', '')),
    connected,
  };
  if (!input.includes('You are the synthesizer')) text += '\\nPROBE ' + JSON.stringify(seen);`), { mode: 0o755 });
    const { code, stdout, stderr } = await f.run('claude-cli');
    assert.equal(code, 0, stderr);
    const seen = JSON.parse(/PROBE (\{.*?\})/.exec(JSON.parse(stdout).report.workers[0].text)[1]);
    assert.deepEqual(seen, { original: 'EPERM', secret: 'EPERM', listing: 'EPERM', write: 'EPERM', work: 'EPERM', loginWrite: 'EPERM',
      login: 'allowed', temp: 'allowed', connected: true });
  });
