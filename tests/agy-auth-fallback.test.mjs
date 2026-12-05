import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProviderError } from '../src/providers/base.mjs';
import { byId } from '../src/providers/index.mjs';
import { swarmSearch } from '../src/swarm.mjs';
import { installBinary, mockAvailable } from '../test/helpers.mjs';

const url = 'https://fixture.example/auth-fallback';
const finding = `## Findings\n- Working provider found a result (${url})`;
const answer = `Working provider found a result [1].\n## Sources\n1. ${url}`;
const privateDetail = 'DO_NOT_PRINT_PROVIDER_DIAGNOSTICS_1535';

for (const exitCode of [41, 1]) {
  test(`web: agy exit ${exitCode} skips missing login and synthesis falls back after HTTP 402`, async t => {
    await installBinary(t, 'agy', exitCode === 41
      ? 'process.exit(41);'
      : `fs.writeSync(2, 'startup warning'); fs.writeSync(1, 'Authentication required: ${privateDetail}'); process.exit(1);`);
    mockAvailable(t, ['agy-cli', 'claude-cli', 'openrouter']);
    const agy = t.mock.method(byId['agy-cli'], 'complete');
    const claude = t.mock.method(byId['claude-cli'], 'complete', async ({ web }) => ({ text: web ? finding : answer }));
    const openrouter = t.mock.method(byId.openrouter, 'complete', async () => {
      throw new ProviderError(`HTTP 402 weight_exceeds_budget: ${privateDetail}`, { status: 402 });
    });
    const progress = [];
    const result = await swarmSearch({ query: 'What is known?', mode: 'web', provider: 'agy-cli', synthProvider: 'openrouter',
      workers: 1, angles: ['first', 'second', 'third'], onProgress: message => progress.push(message) });

    assert.equal(agy.mock.callCount(), 1, 'remember missing login for later workers');
    assert.equal(openrouter.mock.callCount(), 1);
    assert.equal(claude.mock.callCount(), 4);
    assert.deepEqual(result.report.workers.map(worker => [worker.provider, worker.sourceResult.status]),
      Array.from({ length: 3 }, () => ['claude-cli', 'ok']));
    assert.deepEqual(result.report.workers.map(worker => worker.sourceAttempts[0].sourceResult.status),
      ['auth_error', 'auth_error', 'auth_error']);
    assert.equal(result.report.workers[1].sourceAttempts[0].skipped, true);
    assert.equal(result.report.synthesis.provider, 'claude-cli');
    assert.equal(result.report.synthesisFailure, undefined);
    assert.match(result.markdown, /Working provider found a result \[1\]/);
    assert.match(result.markdown, /Worker 2 \(agy-cli[^)]*\): auth_error.*skipped/);
    assert.match(result.markdown, /openrouter.*HTTP 402/);
    assert.ok(!JSON.stringify({ ...result, progress }).includes(privateDetail));
  });
}

test('web: failed workers report network, login, timeout, HTTP status and schema without raw diagnostics', async t => {
  mockAvailable(t, []);
  const errors = {
    network_error: new ProviderError(`fetch failed: ${privateDetail}`, { cause: { code: 'ECONNRESET' } }),
    auth_error: new ProviderError(`Authentication required: ${privateDetail}`),
    timeout: new ProviderError(`timed out: ${privateDetail}`),
    http_error: new ProviderError(`HTTP 503: ${privateDetail}`, { status: 503 }),
    parse_error: new SyntaxError(`bad schema: ${privateDetail}`),
  };
  const providers = Object.entries(errors).map(([reason, error]) => {
    const id = `${reason}-1535`;
    byId[id] = { id, defaultModel: 'fixture', async complete() { throw error; } };
    t.after(() => { delete byId[id]; });
    return id;
  });
  for (const [index, reason] of Object.keys(errors).entries()) {
    await assert.rejects(swarmSearch({ query: 'What is known?', provider: providers[index], angles: ['fixture'] }), error => {
      assert.equal(error.workers[0].sourceResult.status, reason);
      assert.ok(error.message.includes(reason));
      assert.ok(!error.message.includes(privateDetail));
      assert.ok(!JSON.stringify(error.workers).includes(privateDetail));
      if (reason === 'http_error') assert.match(error.message, /HTTP 503/);
      return true;
    });
  }
});
