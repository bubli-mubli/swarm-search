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

for (const engine of ['arcodex', 'claude', 'codex']) {
  test(`files starts ${engine} with only its runtime and no host access`,
    { skip: process.platform !== 'linux', timeout: 15_000 }, async context => {
      const root = await mkdtemp(join(tmpdir(), 'swarm-engine-test-'));
      context.after(() => rm(root, { recursive: true, force: true }));
      const [bin, launcherDir, home, tmp] = ['bin', 'launchers', 'home', 'tmp'].map(name => join(root, name));
      await Promise.all([bin, launcherDir, home, tmp].map(path => mkdir(path)));
      const project = join(root, 'marker.mjs');
      const canaries = [join(bin, 'private.txt'), join(launcherDir, 'private.txt'), join(home, 'private.txt')];
      await writeFile(project, "export const marker = 'violet';\n");
      await Promise.all(canaries.map(path => writeFile(path, 'host only')));

      let connections = 0;
      const listener = createServer(socket => { connections += 1; socket.destroy(); });
      await once(listener.listen(0, '127.0.0.1'), 'listening');
      context.after(() => new Promise(resolve => listener.close(resolve)));

      const namespaces = Object.fromEntries(['pid', 'net', 'user']
        .map(name => [name, readlinkSync(`/proc/self/ns/${name}`)]));
      const codexRuntime = engine !== 'claude';
      const probe = String.raw`import assert from 'node:assert/strict';
import { readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
${codexRuntime ? `import { marker } from '../answer.mjs';` : `const marker = 'violet';`}
${engine === 'arcodex' ? `assert.equal(process.env.FROM_ARCODEX, '1', 'must run through the launcher');` : ''}
const args = process.argv.slice(2);
let prompt = args.join('\n');
for await (const chunk of process.stdin) prompt += chunk;
const synthesis = prompt.includes('You are the synthesizer');
assert.equal(process.cwd(), '/work');
assert.equal(process.env.HOME, '/tmp/home');
assert.equal(process.env.HOST_ONLY, undefined);
assert.deepEqual(readdirSync('/work'), synthesis ? [] : ['shard.txt']);
assert.throws(() => writeFileSync('/work/spill.txt', 'no'), { code: 'EROFS' });
assert.throws(() => writeFileSync(process.argv[1], 'no'), { code: 'EROFS' });
if (!synthesis) assert.ok(readFileSync('/work/shard.txt', 'utf8').includes("export const marker = '" + marker + "'"));
for (const path of ${JSON.stringify([project, ...canaries])}) {
  assert.throws(() => readFileSync(path), { code: 'ENOENT' });
}
assert.ok(readlinkSync('/proc/self/exe').endsWith('/node'));
for (const [namespace, host] of Object.entries(${JSON.stringify(namespaces)})) {
  assert.notEqual(readlinkSync('/proc/self/ns/' + namespace), host);
}
const proc = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
  .map(line => line.split(' ')).find(fields => fields[4] === '/proc');
assert.match(proc[5], /^ro(?:,|$)/);
const connected = await new Promise(resolve => {
  const socket = createConnection({ host: '127.0.0.1', port: ${listener.address().port} });
  const finish = result => { socket.destroy(); resolve(result); };
  socket.setTimeout(1000, () => finish(false));
  socket.once('error', () => finish(false));
  socket.once('connect', () => finish(true));
});
assert.equal(connected, false, 'sandbox reached the host loopback');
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
        await writeFile(launcher, `#!${shell}\nexport FROM_ARCODEX=1\nexec codex "$@"\n`, { mode: 0o700 });
        await symlink(launcher, join(bin, engine));
      } else if (engine === 'claude') {
        await writeFile(launcher, `#!/usr/bin/env node\n${probe}`, { mode: 0o700 });
        await symlink(launcher, join(bin, engine));
      }

      const provider = `${engine}-cli`;
      const { stdout, stderr } = await exec(process.execPath, [cli, 'run', 'What is the marker?',
        '--mode', 'files', '--paths', project, '--workers', '1', '--rounds', '1',
        '--provider', provider, '--rank', 'off', '--json'], {
        cwd: root, env: { PATH: bin, HOME: home, TMPDIR: tmp, HOST_ONLY: 'not for the sandbox' }, timeout: 10_000,
      });
      const { report, markdown } = JSON.parse(stdout);
      assert.deepEqual(report.workers.map(worker => [worker.provider, worker.ok, worker.sourceResult.status]),
        [[provider, true, 'ok']]);
      assert.equal(report.synthesisFailure, undefined);
      assert.equal(report.synthesis.provider, provider);
      assert.ok(report.providerAttempts.every(attempt => attempt.ok));
      assert.doesNotMatch(`${stdout}\n${stderr}`, /unknown_error/);
      assert.match(markdown, /The marker is violet/);
      assert.equal(connections, 0);
      assert.deepEqual(await readdir(tmp), []);
    });
}
