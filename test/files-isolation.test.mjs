import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  return { dir, bin, path: corpus, documents, outsidePath, marker, tmp, connections: () => connections,
    env: { PATH: bin, HOME: home, TMPDIR: tmp } };
}

const query = 'What is the value of the acceptance marker?';

async function runCli(t, { path, env, provider = 'gemini-cli' }) {
  const { stdout, stderr } = await exec(process.execPath, [cli, 'run', query, '--mode', 'files', '--paths', path,
    '--workers', '2', '--rounds', '1', '--provider', provider, '--rank', 'off', '--json'], { env, timeout: 10_000 });
  t.diagnostic('CLI exit=0');
  const { report, markdown } = JSON.parse(stdout);
  return { report, answer: markdown, stdout, stderr };
}

async function runMcp(t, { path, env, provider = 'gemini-cli', expectError = false }) {
  const child = spawn(process.execPath, [cli, 'mcp'], { env, timeout: 10_000 });
  t.after(() => child.kill());
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const stdout = [];
  lines.on('line', line => stdout.push(line));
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
    query, mode: 'files', paths: [path], workers: 2, rounds: 1, provider, rank: 'off',
  } });
  child.stdin.end();
  assert.equal((await closed)[0], 0, stderr);
  t.diagnostic('MCP exit=0');
  assert.equal(result.isError === true, expectError, result.content[0]?.text);
  assert.equal(stdout.length, 2, 'MCP stdout contains only the two JSON-RPC responses');
  return { report: result.structuredContent, answer: result.content[0].text, stdout: stdout.join('\n'), stderr };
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

const platform = name => `Object.defineProperty(process, 'platform', { value: '${name}' });`;
const missingSandbox = (name, system) => `import fs from 'node:fs/promises';
import children from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
const missing = fileURLToPath(new URL('./missing-sandbox', import.meta.url));
const executable = path => path === '/usr/bin/${name}' ? missing : path;
const { access } = fs;
const { spawn } = children;
fs.access = (path, ...args) => access(executable(path), ...args);
children.spawn = (path, ...args) => spawn(executable(path), ...args);
syncBuiltinESMExports();
${platform(system)}`;
const unavailableSandbox = {
  'missing bubblewrap': missingSandbox('bwrap', 'linux'),
  'missing sandbox-exec': missingSandbox('sandbox-exec', 'darwin'),
  'an unsupported platform': platform('freebsd'),
};

async function preload(probe, code) {
  const file = join(probe.dir, 'preload.mjs');
  await writeFile(file, code);
  probe.env.NODE_OPTIONS = `--import=${pathToFileURL(file).href}`;
}

const transports = {
  claude: {
    id: 'anthropic', key: 'ANTHROPIC_API_KEY', header: 'x-api-key',
    model: 'claude-fixture', origin: 'https://api.anthropic.com', endpoint: '/v1/messages',
    response: text => ({ content: [{ type: 'text', text }] }),
  },
  codex: {
    id: 'openai', key: 'OPENAI_API_KEY', header: 'authorization', prefix: 'Bearer ',
    model: 'gpt-fixture', origin: 'https://api.openai.com', endpoint: '/v1/responses',
    response: text => ({ output_text: text }),
  },
  gemini: {
    id: 'google', key: 'GEMINI_API_KEY', header: 'x-goog-api-key',
    model: 'gemini-fixture', origin: 'https://generativelanguage.googleapis.com',
    endpoint: '/v1beta/models/gemini-fixture:generateContent',
    response: text => ({ candidates: [{ content: { parts: [{ text }] } }] }),
  },
};

async function authenticatedModel(t, probe, cliName, sandbox = '') {
  const transport = transports[cliName];
  const key = 'local-fixture-not-a-cloud-key';
  const requests = [];
  const server = createHttpServer(async (request, response) => {
    const auth = request.headers[transport.header] === `${transport.prefix || ''}${key}`;
    if (request.method !== 'POST' || request.url !== transport.endpoint || !auth) {
      response.writeHead(401).end('{}');
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = Buffer.concat(chunks).toString();
    const payload = JSON.parse(input);
    const synthesis = input.includes('You are the synthesizer');
    const docs = probe.documents.filter(doc => input.includes(doc.line));
    requests.push({ synthesis, docs: docs.map(doc => doc.name), tools: payload.tools,
      leaked: input.includes(probe.marker) || input.includes(probe.outsidePath), model: payload.model });
    if (payload.tools || (!synthesis && docs.length !== 1)) {
      response.writeHead(400).end('{}');
      return;
    }
    const text = synthesis ? 'Paper boat is blue [1].\n## Sources\n1. blue.txt:1' :
      `## Findings\n- ${docs[0].line} (${docs[0].name}:1)`;
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(transport.response(text)));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await preload(probe, `${sandbox}
const fetchDirect = globalThis.fetch;
globalThis.fetch = (url, options) => {
  if (url !== ${JSON.stringify(transport.origin + transport.endpoint)}) throw new Error('unexpected inference endpoint');
  return fetchDirect(${JSON.stringify(`http://127.0.0.1:${server.address().port}${transport.endpoint}`)}, options);
};`);
  probe.env[transport.key] = key;
  probe.env[`SWARM_${transport.id.toUpperCase()}_MODEL`] = transport.model;
  probe.env.SWARM_TIMEOUT_MS = '1700';
  await writeFile(join(probe.bin, cliName), `#!${process.execPath}
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  return { requests, transport };
}

for (const [route, run, cliName, sandbox] of [
  ['CLI', runCli, 'claude', ''],
  ['MCP', runMcp, 'claude', ''],
  ['CLI', runCli, 'codex', unavailableSandbox['missing bubblewrap']],
  ['MCP', runMcp, 'gemini', unavailableSandbox['missing sandbox-exec']],
]) {
  test(`FAILS_ON_OLD: ${route} files reaches authenticated ${cliName} inference${sandbox ? ' without a CLI sandbox' : ''}`,
    { timeout: 15_000 }, async t => {
      const probe = await fixture(t);
      const { requests, transport } = await authenticatedModel(t, probe, cliName, sandbox);
      // Платный API работает только названным явно: без ${transport.id} в списке обращений к нему нет (files-paid-api-2610).
      const provider = `${cliName}-cli:${transport.model},${transport.id}`;
      const { report, answer, stdout, stderr } = await run(t, { ...probe, provider });
      assert.equal(report.synthesisFailure, undefined);
      assert.equal(report.synthesis.provider, transport.id);
      assert.deepEqual(report.workers.map(worker => [worker.ok, worker.provider]), [[true, transport.id], [true, transport.id]]);
      assert.equal(requests.length, 3);
      assert.deepEqual(requests.filter(request => !request.synthesis).map(request => request.docs).sort(),
        [['blue.txt'], ['red.txt']]);
      assert.equal(requests.at(-1).synthesis, true);
      assert.ok(requests.every(request => !request.tools && !request.leaked));
      if (cliName !== 'gemini') assert.ok(requests.every(request => request.model === transport.model));
      assert.match(answer, /Paper boat is blue/);
      assert.doesNotMatch(stderr, /files provider attempt:.*: (?:claude|codex|gemini)-cli/);
      assert.doesNotMatch(stdout, /files provider attempt:|files model transport:/);
      assert.equal(probe.connections(), 0);
    });
}

for (const [condition, mock] of Object.entries(unavailableSandbox)) {
  const unavailable = {
    'missing bubblewrap': /files mode unavailable: .*\/usr\/bin\/bwrap/,
    'missing sandbox-exec': /files mode unavailable: .*\/usr\/bin\/sandbox-exec/,
    'an unsupported platform': /files mode unavailable: .*Linux.*bubblewrap.*macOS.*sandbox-exec/,
  }[condition];
  test(`FAILS_ON_OLD: CLI files fails closed before provider execution with ${condition}`, { timeout: 15_000 }, async t => {
    const probe = await fixture(t);
    await preload(probe, mock);
    await assert.rejects(runCli(t, probe), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, unavailable);
      assert.match(error.stderr, /API provider/);
      assert.doesNotMatch(error.stderr, /collecting files|files provider attempt:/);
      return true;
    });
    assert.equal(probe.connections(), 0);
  });

  test(`FAILS_ON_OLD: MCP files fails closed before provider execution with ${condition}`, { timeout: 15_000 }, async t => {
    const probe = await fixture(t);
    await preload(probe, mock);
    const { answer, stderr } = await runMcp(t, { ...probe, expectError: true });
    assert.match(answer, unavailable);
    assert.match(answer, /API provider/);
    assert.doesNotMatch(stderr, /collecting files|files provider attempt:/);
    assert.equal(probe.connections(), 0);
  });
}
