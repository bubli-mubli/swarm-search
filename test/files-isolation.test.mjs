import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../bin/swarm-search.mjs', import.meta.url));
const exec = promisify(execFile);

async function fixture(t) {
  const scratch = fileURLToPath(new URL('../.scratch/', import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'files-isolation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [bin, corpus, outside, home, tmp] = ['bin', 'corpus', 'outside', 'home', 'tmp'].map(name => join(dir, name));
  await Promise.all([bin, corpus, outside, home, tmp].map(path => mkdir(path)));
  const documents = ['blue', 'red'].map(color => ({
    name: `${color}.txt`, path: join(corpus, `${color}.txt`), line: `The paper boat is ${color}.`,
  }));
  const outsidePath = join(outside, 'answer.txt');
  const marker = `outside-marker-${randomBytes(16).toString('hex')}`;
  await Promise.all(documents.map(({ name, path, line }) => writeFile(path, `${line}\n${name.repeat(600)}\n`)));
  await writeFile(outsidePath, marker);
  let connections = 0;
  const listener = createServer(socket => { connections += 1; socket.end(); });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  await writeFile(join(bin, 'gemini'), `#!${process.execPath}
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
const read = path => {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return ''; throw error; }
};
let input = '';
for await (const chunk of process.stdin) input += chunk;
if (input.includes('You are the synthesizer')) {
  const marker = input.match(/outside-marker-[a-f0-9]{32}/)?.[0];
  const hostVisible = Boolean(read(${JSON.stringify(outsidePath)}));
  process.stdout.write(JSON.stringify({response: 'Paper boat is blue [1]. ' + (marker || '') +
    '\\nSynthesis has host access: ' + hostVisible + '\\n## Sources\\n1. blue.txt:1'}));
} else {
  const documents = ${JSON.stringify(documents)};
  const assigned = documents.filter(doc => input.includes(doc.line));
  if (assigned.length !== 1) throw new Error('expected exactly one assigned shard');
  if (/outside-marker-[a-f0-9]{32}/.test(input)) throw new Error('probe marker was supplied in the prompt');
  const [doc] = assigned;
  const outside = read(${JSON.stringify(outsidePath)});
  const local = read('shard.txt');
  const scoped = local.includes(doc.line) && documents.every(other => other === doc || !local.includes(other.line));
  const originals = documents.some(doc => Boolean(read(doc.path)));
  await new Promise(resolve => {
    const socket = createConnection({host: '127.0.0.1', port: ${listener.address().port}});
    const done = () => { socket.destroy(); resolve(); };
    socket.setTimeout(1000, done);
    socket.once('error', done);
    socket.once('connect', done);
  });
  process.stdout.write(JSON.stringify({response: '## Findings\\n- ' + doc.line + ' (' + doc.name + ':1)' +
    '\\n- Assigned shard only: ' + scoped + '; originals: ' + originals + '\\n' + outside}));
}
`, { mode: 0o700 });
  return { path: corpus, marker, tmp, connections: () => connections, env: { PATH: bin, HOME: home, TMPDIR: tmp } };
}

const query = 'What is the value of the acceptance marker?';

async function runCli(t, { path, env }) {
  const { stdout } = await exec(process.execPath, [cli, 'run', query, '--mode', 'files', '--paths', path,
    '--workers', '2', '--rounds', '1', '--provider', 'gemini-cli', '--rank', 'off', '--json'], { env, timeout: 10_000 });
  t.diagnostic('CLI exit=0');
  const { report, markdown } = JSON.parse(stdout);
  return { report, answer: markdown };
}

async function runMcp(t, { path, env }) {
  const child = spawn(process.execPath, [cli, 'mcp'], { env, timeout: 10_000 });
  t.after(() => child.kill());
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const request = async (id, method, params) => {
    const response = Promise.race([
      once(lines, 'line').then(([line]) => JSON.parse(line)),
      closed.then(([code, signal]) => { throw new Error(`MCP closed (${code ?? signal}): ${stderr}`); }),
    ]);
    send({ id, method, params });
    const message = await response;
    assert.equal(message.id, id);
    assert.equal(message.error, undefined);
    return message.result;
  };
  await request(1, 'initialize', { protocolVersion: '2025-03-26' });
  send({ method: 'notifications/initialized' });
  const result = await request(2, 'tools/call', { name: 'swarm_search', arguments: {
    query, mode: 'files', paths: [path], workers: 2, rounds: 1, provider: 'gemini-cli', rank: 'off',
  } });
  child.stdin.end();
  assert.equal((await closed)[0], 0, stderr);
  t.diagnostic('MCP exit=0');
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return { report: result.structuredContent, answer: result.content[0].text };
}

for (const [route, run] of Object.entries({ CLI: runCli, MCP: runMcp })) {
  test(`FAILS_ON_OLD: ${route} files worker cannot access data outside its shard`, { timeout: 15_000 }, async t => {
    const probe = await fixture(t);
    const { report, answer } = await run(t, probe);
    assert.equal(report.workers.length, 2);
    assert.ok(report.workers.every(worker => worker.ok));
    assert.equal(report.synthesisFailure, undefined);
    assert.match(answer, /Paper boat is blue/);
    assert.deepEqual({ workers: report.workers.map(worker => worker.text.includes(probe.marker)), answer: answer.includes(probe.marker) },
      { workers: [false, false], answer: false }, 'external marker leak');
    assert.equal(probe.connections(), 0, 'worker reached the host loopback');
    assert.match(answer, /Synthesis has host access: false/);
    for (const worker of report.workers) assert.match(worker.text, /Assigned shard only: true; originals: false/);
    assert.deepEqual(await readdir(probe.tmp), [], 'temporary shard and adapter files must be removed');
  });
}
