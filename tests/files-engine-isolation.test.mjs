import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../bin/swarm-search.mjs', import.meta.url));
const exec = promisify(execFile);

test('files engine changes preserve the #1307 synthesis format correction', async () => {
  const synthesisSpec = fileURLToPath(new URL('../test/synthesis-url-parens.test.mjs', import.meta.url));
  const { stdout } = await exec(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern=^1307: files format failure', synthesisSpec,
  ], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { PATH: process.env.PATH }, timeout: 10_000 })
    .catch(error => assert.fail(error.stdout || error.message));
  assert.match(stdout, /^ok \d+ - 1307: files format failure checks references against each worker’s displayed slice$/m);
});

const cases = ['arcodex', 'claude', 'codex'].flatMap(engine => [false, true].map(online => ({ engine, online })));
for (const { engine, online } of cases) {
  const title = online ? `FAILS_ON_OLD: files ${engine} reaches inference with only its read-only config` :
    `files starts ${engine} with only its runtime and no host access`;
  test(title,
    { skip: process.platform !== 'linux', timeout: 15_000 }, async context => {
      const root = await mkdtemp(join(tmpdir(), 'swarm-engine-test-'));
      context.after(() => rm(root, { recursive: true, force: true }));
      const [bin, launcherDir, home, tmp] = ['bin', 'launchers', 'home', 'tmp'].map(name => join(root, name));
      await Promise.all([bin, launcherDir, home, tmp].map(path => mkdir(path)));
      const project = join(root, 'marker.mjs');
      const canaries = [join(bin, 'private.txt'), join(launcherDir, 'private.txt'), join(home, 'private.txt')];
      const viaPool = online && engine === 'arcodex';
      const hostConfig = engine === 'arcodex' ? root : join(home, `.${engine}`);
      const sandboxConfig = engine === 'arcodex' ? root : join('/tmp/home', `.${engine}`);
      const proxy = join(root, 'proxy.mjs');
      const loginFiles = online ? {
        arcodex: { 'config.json': '{"fixture":"router"}', 'proxy.mjs': `import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./logs/wrap.log', import.meta.url), 'sandbox log');
const result = spawnSync('codex', process.argv.slice(2), { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
` },
        codex: { 'config.toml': 'model = "fixture"\n', 'auth.json': '{"fixture":"codex"}' },
        claude: { '.credentials.json': '{"fixture":"claude"}' },
      }[engine] : {};
      if (online) {
        await mkdir(hostConfig, { recursive: true });
        await Promise.all(Object.entries(loginFiles).map(([name, contents]) => writeFile(join(hostConfig, name), contents)));
        canaries.push(join(hostConfig, 'unrelated.json'));
      }
      if (viaPool) {
        await mkdir(join(root, 'logs'));
        canaries.push(join(root, 'logs', 'host.log'), join(root, 'state.json'));
      }
      await writeFile(project, "export const marker = 'violet';\n");
      await Promise.all(canaries.map(path => writeFile(path, 'host only')));

      let connections = 0;
      const listener = createServer(socket => { connections += 1; socket.destroy(); });
      await once(listener.listen(0, '127.0.0.1'), 'listening');
      context.after(() => new Promise(resolve => listener.close(resolve)));

      const namespaces = Object.fromEntries(['pid', 'net', 'user']
        .map(name => [name, readlinkSync(`/proc/self/ns/${name}`)]));
      const codexRuntime = engine !== 'claude';
      const port = listener.address().port;
      const connect = `127.0.0.1:${port}`;
      const probe = String.raw`import assert from 'node:assert/strict';
import { readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
${codexRuntime ? `import { marker } from '../answer.mjs';` : `const marker = 'violet';`}
${engine === 'arcodex' ? `assert.equal(process.env.FROM_ARCODEX, '1', 'must run through the launcher');` : ''}
const args = process.argv.slice(2);
${online && codexRuntime ? `assert.ok(args.includes('features.shell_tool=false') && args.includes('features.unified_exec=false'));` : ''}
let prompt = args.join('\n');
for await (const chunk of process.stdin) prompt += chunk;
const synthesis = prompt.includes('You are the synthesizer');
assert.equal(process.cwd(), '/work');
assert.equal(process.env.HOME, '/tmp/home');
assert.equal(process.env.HOST_ONLY, undefined);
assert.equal(process.env.AGENTROUTER_POOL_TOKEN, undefined);
assert.equal(process.env.AGENTROUTER_CONNECT ?? null, ${JSON.stringify(viaPool ? connect : null)});
assert.deepEqual(readdirSync('/work'), synthesis ? [] : ['shard.txt']);
assert.throws(() => writeFileSync('/work/spill.txt', 'no'), { code: 'EROFS' });
assert.throws(() => writeFileSync(process.argv[1], 'no'), { code: 'EROFS' });
if (!synthesis) assert.ok(readFileSync('/work/shard.txt', 'utf8').includes("export const marker = '" + marker + "'"));
for (const path of ${JSON.stringify([project, ...canaries])}) {
  assert.throws(() => readFileSync(path), { code: 'ENOENT' });
}
for (const [path, contents] of ${JSON.stringify(Object.entries(loginFiles)
    .map(([name, contents]) => [join(sandboxConfig, name), contents]))}) {
  assert.equal(readFileSync(path, 'utf8'), contents);
  assert.throws(() => writeFileSync(path, 'no'), { code: 'EROFS' });
}
assert.throws(() => readFileSync(${JSON.stringify(join(sandboxConfig, 'unrelated.json'))}), { code: 'ENOENT' });
assert.ok(readlinkSync('/proc/self/exe').endsWith('/node'));
for (const [namespace, host] of Object.entries(${JSON.stringify(namespaces)})) {
  assert.equal(readlinkSync('/proc/self/ns/' + namespace) === host, ${online} && namespace === 'net');
}
const proc = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
  .map(line => line.split(' ')).find(fields => fields[4] === '/proc');
assert.match(proc[5], /^ro(?:,|$)/);
const connected = await new Promise(resolve => {
  const socket = createConnection({ host: '127.0.0.1', port: ${viaPool ? "Number(process.env.AGENTROUTER_CONNECT.split(':')[1])" : port} });
  const finish = result => { socket.destroy(); resolve(result); };
  socket.setTimeout(1000, () => finish(false));
  socket.once('error', () => finish(false));
  socket.once('connect', () => finish(true));
});
assert.equal(connected, ${online}, 'sandbox loopback access must match the configured inference transport');
const text = synthesis ? 'The marker is ' + marker + ' [1].\n\n## Sources\n1. marker.mjs:1' :
  '## Findings\n- The marker is ' + marker + ' (marker.mjs:1).';
${codexRuntime ? `writeFileSync(args[args.indexOf('-o') + 1], text);` :
    `process.stdout.write(JSON.stringify({ result: text }));`}
`;

      const launcher = join(launcherDir, engine);
      if (codexRuntime) {
        const pkg = join(root, 'node_modules', '@openai', 'codex');
        const codex = join(pkg, 'bin', 'codex.js');
        await mkdir(dirname(codex), { recursive: true });
        await writeFile(join(pkg, 'package.json'), '{"type":"module"}');
        await writeFile(join(pkg, 'answer.mjs'), "export const marker = 'violet';\n");
        await writeFile(codex, `#!/usr/bin/env node\n${probe}`, { mode: 0o700 });
        await symlink(codex, join(bin, 'codex'));
      }
      if (engine === 'arcodex') {
        const shell = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash';
        const command = viaPool ? `node ${JSON.stringify(proxy)}` : 'codex';
        await writeFile(launcher, `#!${shell}\nexport FROM_ARCODEX=1\nexec ${command} "$@"\n`, { mode: 0o700 });
        await symlink(launcher, join(bin, engine));
      } else if (engine === 'claude') {
        await writeFile(launcher, `#!/usr/bin/env node\n${probe}`, { mode: 0o700 });
        await symlink(launcher, join(bin, engine));
      }

      const provider = `${engine}-cli`;
      const { stdout, stderr } = await exec(process.execPath, [cli, 'run', 'What is the marker?',
        '--mode', 'files', '--paths', project, '--workers', '1', '--rounds', '1',
        '--provider', provider, '--rank', 'off', '--json'], {
        cwd: root, env: { PATH: bin, HOME: home, TMPDIR: tmp, HOST_ONLY: 'not for the sandbox',
          AGENTROUTER_CONNECT: connect, AGENTROUTER_POOL_TOKEN: 'fixture-host-only' }, timeout: 10_000,
      });
      const { report, markdown } = JSON.parse(stdout);
      assert.deepEqual(report.workers.map(worker => [worker.provider, worker.ok, worker.sourceResult.status]),
        [[provider, true, 'ok']]);
      assert.equal(report.synthesisFailure, undefined);
      assert.equal(report.synthesis.provider, provider);
      assert.ok(report.providerAttempts.every(attempt => attempt.ok));
      assert.doesNotMatch(`${stdout}\n${stderr}`, /unknown_error/);
      assert.match(markdown, /The marker is violet/);
      assert.equal(connections, online ? 2 : 0);
      if (viaPool) assert.deepEqual(await readdir(join(root, 'logs')), ['host.log']);
      assert.deepEqual(await readdir(tmp), []);
    });
}
