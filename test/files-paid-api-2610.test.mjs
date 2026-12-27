// Files-режим не обращается к платному API, пока его id не назван в --provider.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './helpers.mjs';

const cli = fileURLToPath(new URL('../bin/swarm-search.mjs', import.meta.url));
const keys = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', google: 'GEMINI_API_KEY', openrouter: 'OPENROUTER_API_KEY' };
const hosts = {
  'api.anthropic.com': text => ({ content: [{ type: 'text', text }] }),
  'api.openai.com': text => ({ output_text: text }),
  'generativelanguage.googleapis.com': text => ({ candidates: [{ content: { parts: [{ text }] } }] }),
  'openrouter.ai': text => ({ choices: [{ message: { content: text } }] }),
};
const answer = input => input.includes('You are the synthesizer')
  ? 'The port is 8787 [1].\n\n## Sources\n1. server.mjs:1' : '## Findings\n- The port is 8787 (server.mjs:1)';

// Настоящий запуск CLI: ключи поддельные, все HTTP-запросы уходят на локальный сервер и считаются.
async function files(t, { env = {}, claude, args = [], apis = Object.keys(keys), noSandbox = false }) {
  const dir = await tempDir(t);
  const [bin, home, tmp] = ['bin', 'home', 'tmp'].map(name => join(dir, name));
  await Promise.all([bin, home, tmp].map(path => mkdir(path)));
  const corpus = join(dir, 'server.mjs');
  await writeFile(corpus, 'const port = 8787;\n');
  const paid = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const host = request.headers['x-fixture-host'];
    paid.push({ host, leaked: body.includes('8787') });
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(hosts[host](answer(body))));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const preload = join(dir, 'preload.mjs');
  await writeFile(preload, `const direct = globalThis.fetch;
globalThis.fetch = (url, options) => direct('http://127.0.0.1:${server.address().port}/', { ...options,
  headers: { ...options.headers, 'x-fixture-host': new URL(url).host } });
${noSandbox ? "Object.defineProperty(process, 'platform', { value: 'freebsd' });" : ''}`);
  if (claude) {
    await writeFile(join(bin, 'claude'), `#!${process.execPath}
let input = process.argv.join('\\n');
for await (const chunk of process.stdin) input += chunk;
const answer = ${answer};
${claude === 'logged out' ? "process.stderr.write('Login required\\n'); process.exit(1);" : 'process.stdout.write(JSON.stringify({ result: answer(input) }));'}
`, { mode: 0o755 });
  }
  const child = spawn(process.execPath, [cli, 'run', 'Which port?', '--mode', 'files', '--paths', corpus,
    '--workers', '1', '--rounds', '1', '--rank', 'off', '--json', ...args], {
    env: { PATH: bin, HOME: home, TMPDIR: tmp, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      ...Object.fromEntries(apis.map(id => [keys[id], 'fixture-not-a-key'])), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'close');
  return { code, stderr, stdout, paid, report: code === 0 ? JSON.parse(stdout).report : undefined };
}

const unnamed = {
  'no --provider': {},
  '--provider auto': { args: ['--provider', 'auto'] },
  '--provider mixed': { args: ['--provider', 'mixed'] },
  'SWARM_PROVIDER=anthropic': { env: { SWARM_PROVIDER: 'anthropic' } },
  'SWARM_PROVIDER=anthropic with --provider auto': { env: { SWARM_PROVIDER: 'anthropic' }, args: ['--provider', 'auto'] },
  'SWARM_PROVIDER=mixed': { env: { SWARM_PROVIDER: 'mixed' } },
};
const timeout = 20_000;

for (const [name, setup] of Object.entries(unnamed)) {
  test(`FAILS_ON_OLD 2610: ${name} without a CLI stops with an error and 0 paid calls`, { timeout }, async t => {
    const { code, stderr, paid } = await files(t, setup);
    assert.deepEqual(paid, [], 'file contents reached a paid API');
    assert.equal(code, 1);
    for (const line of ['claude-cli: `claude` not found in PATH', 'codex-cli: `codex` not found in PATH',
      'Install and log in to claude, codex or arcodex', 'Paid API not used: anthropic, openai, google, openrouter', '--provider anthropic']) {
      assert.ok(stderr.includes(line), `${line}\n---\n${stderr}`);
    }
  });

  test(`FAILS_ON_OLD 2610: ${name} answers through the free CLI with 0 paid calls`, { timeout }, async t => {
    const { code, stderr, paid, report } = await files(t, { ...setup, claude: 'ok' });
    assert.deepEqual(paid, [], 'file contents reached a paid API');
    assert.equal(code, 0, stderr);
    assert.deepEqual([report.workers[0].provider, report.synthesis.provider], ['claude-cli', 'claude-cli']);
  });
}

test('FAILS_ON_OLD 2610: a CLI without a login does not fall back to a paid API', { timeout }, async t => {
  for (const args of [[], ['--provider', 'claude-cli'], ['--provider', 'claude-cli:haiku']]) {
    const { code, stderr, paid } = await files(t, { claude: 'logged out', args });
    assert.deepEqual(paid, [], 'file contents reached a paid API');
    assert.equal(code, 1);
    assert.match(stderr, /claude-cli: .*\nLogin required/);
    assert.match(stderr, /Log in to claude/);
    assert.match(stderr, /Paid API not used: anthropic, openai, google, openrouter/);
  }
});

test('FAILS_ON_OLD 2610: a CLI that cannot be isolated does not fall back to a paid API', { timeout }, async t => {
  const { code, stderr, paid } = await files(t, { claude: 'ok', noSandbox: true });
  assert.deepEqual(paid, [], 'file contents reached a paid API');
  assert.equal(code, 1);
  assert.match(stderr, /files mode unavailable: CLI isolation requires Linux with bubblewrap or macOS with sandbox-exec/);
  assert.match(stderr, /claude-cli: installed, but cannot be isolated/);
});

test('FAILS_ON_OLD 2610: an API named only in --synth-provider writes the answer and never works as a worker', { timeout }, async t => {
  const args = ['--provider', 'claude-cli', '--synth-provider', 'anthropic'];
  const { code, stderr, paid, report } = await files(t, { claude: 'ok', args });
  assert.equal(code, 0, stderr);
  assert.deepEqual(paid.map(({ host }) => host), ['api.anthropic.com'], 'one synthesis call');
  assert.deepEqual([report.workers[0].provider, report.synthesis.provider], ['claude-cli', 'anthropic']);

  const failed = await files(t, { claude: 'logged out', args });
  assert.equal(failed.code, 1);
  assert.deepEqual(failed.paid, [], 'a failed worker moved to the synthesis API');
});

test('2610: a paid API named in --provider is used, and only that one', { timeout: 60_000 }, async t => {
  for (const [id, host] of Object.keys(keys).map((id, index) => [id, Object.keys(hosts)[index]])) {
    const { code, stderr, paid, report } = await files(t, { claude: 'logged out', args: ['--provider', id] });
    assert.equal(code, 0, stderr);
    assert.deepEqual(paid, [{ host, leaked: true }, { host, leaked: true }], 'one worker and one synthesis call');
    assert.equal(report.workers[0].provider, id);
  }
});

test('2610: an API named after a CLI is its paid backup, other APIs stay unused', { timeout }, async t => {
  const { code, stderr, paid } = await files(t, { claude: 'logged out', args: ['--provider', 'claude-cli,openrouter'] });
  assert.equal(code, 0, stderr);
  assert.deepEqual(paid.map(({ host }) => host), ['openrouter.ai', 'openrouter.ai']);
});

test('2610: npm test runs the engine isolation tests', async () => {
  const { scripts } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
  assert.ok(scripts.test.includes('tests/files-engine-isolation.test.mjs'));
});
