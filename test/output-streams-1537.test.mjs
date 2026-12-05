import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = JSON.parse(readFileSync(new URL('./fixtures/plugin-compat-711.json', import.meta.url), 'utf8'));
const search = { ...fixture.searchCall.arguments, rounds: 1 };
const failedQuery = `${search.query}; simulate interrupted workers`;
const preload = `
  await import(${JSON.stringify(new URL('./fixtures/plugin-compat-provider-711.mjs', import.meta.url).href)});
  const { byId } = await import(${JSON.stringify(new URL('../src/providers/index.mjs', import.meta.url).href)});
  const { ProviderError } = await import(${JSON.stringify(new URL('../src/providers/base.mjs', import.meta.url).href)});
  for (const id of ${JSON.stringify([search.provider, search.synth_provider])}) {
    const provider = byId[id];
    const complete = provider.complete;
    provider.complete = async (request) => {
      if (request.prompt.includes(${JSON.stringify(failedQuery)})) {
        throw new ProviderError('fake worker exited with code 1');
      }
      return complete(request);
    };
  }
`;
const launch = ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, fixture.cli.path];
const options = {
  cwd: root,
  env: {
    CLAUDE_PLUGIN_ROOT: root,
    SWARM_RETRY_BACKOFF_MS: '1',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
  },
  timeout: 10_000,
};
const cliFlags = [
  '--paths', search.paths.join(','), '--workers', String(search.workers), '--rounds', String(search.rounds),
  '--provider', search.provider, '--model', search.model, '--synth-provider', search.synth_provider,
  '--synth-model', search.synth_model, '--language', search.language, '--rank', search.rank,
];
const run = (query, ...flags) => exec(process.execPath, [...launch, 'run', query, ...cliFlags, ...flags], options);

test('CLI stdout keeps the default Markdown and the existing one-object JSON format', async () => {
  const markdown = await run(search.query);
  assert.ok(markdown.stdout.startsWith(`${fixture.marker} is recorded`));
  assert.doesNotMatch(markdown.stdout, /^· /m);
  assert.match(markdown.stderr, /round 1 worker 1\/1 done/);

  const json = await run(search.query, '--json');
  const result = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(result), ['markdown', 'report']);
  assert.ok(result.markdown.startsWith(`${fixture.marker} is recorded`));
  assert.equal(result.report.query, search.query);
  assert.match(json.stderr, /round 1 worker 1\/1 done/);
});

test('CLI exits nonzero with no stdout when the workers are interrupted', async () => {
  await assert.rejects(run(failedQuery, '--json'), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /failed, trying next offline provider/);
    assert.match(error.stderr, /round 1 worker 1\/1 failed/);
    assert.match(error.stderr, /fake worker exited with code 1/);
    return true;
  });
});

test('MCP stdout has only replies after a worker interruption and the session can continue', async (t) => {
  const child = spawn(process.execPath, [...launch, 'mcp'], options);
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const send = (id, query) => child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call', params: {
      name: fixture.searchCall.name, arguments: { ...search, query }, _meta: { progressToken: id },
    },
  }) + '\n');

  const frames = [];
  send(1, failedQuery);
  for await (const line of lines) {
    const frame = JSON.parse(line);
    frames.push(frame);
    if (frame.id === 1) send(2, search.query);
    if (frame.id === 2) child.stdin.end();
  }
  assert.deepEqual(await closed, [0, null], stderr);
  assert.match(stderr, /failed, trying next offline provider/);
  assert.match(stderr, /round 1 worker 1\/1 failed/);
  assert.match(stderr, /round 1 worker 1\/1 done/);
  assert.deepEqual(frames.map(frame => frame.method ?? frame.id), [1, 2],
    'MCP stdout must contain only JSON-RPC replies, not progress notifications');
  const [failure, success] = frames;
  assert.equal(failure.result.isError, true);
  assert.equal(failure.result.structuredContent, undefined);
  assert.match(failure.result.content[0].text, /fake worker exited with code 1/);
  assert.equal(success.result.structuredContent.query, search.query);
  assert.ok(success.result.content[0].text.includes(fixture.marker));
});
