import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byId } from '../src/providers/index.mjs';
import { ProviderError } from '../src/providers/base.mjs';
import { swarmSearch } from '../src/swarm.mjs';
import { mockAvailable } from './helpers.mjs';

const query = 'What changed in the fixture?';
const angles = Array.from({ length: 6 }, (_, index) => `Fixture angle ${index + 1}`);
const finding = { text: '- Fixture finding (https://example.org/finding)' };
const timeout = () => new ProviderError('arcodex exited with code 7', { stderr: 'fixture timed out' });
const unknownAgy = () => new ProviderError('agy exited with code 1', { stderr: 'agy stderr marker' });

test('six workers fall through timeout and unknown_error to claude-cli', { timeout: 5000 }, async (t) => {
  mockAvailable(t, ['arcodex-cli', 'agy-cli', 'claude-cli']);
  const arcodex = t.mock.method(byId['arcodex-cli'], 'complete', async () => { throw timeout(); });
  const agy = t.mock.method(byId['agy-cli'], 'complete', async () => { throw unknownAgy(); });
  const claudeTimeouts = [];
  const claude = t.mock.method(byId['claude-cli'], 'complete', async ({ system, timeoutMs }) => {
    claudeTimeouts.push(timeoutMs);
    return system.startsWith('You are the synthesizer')
      ? { text: 'Fixture answer [1].\n## Sources\n1. https://example.org/finding' }
      : finding;
  });

  const { report, markdown } = await swarmSearch({ query, angles, workers: 6, timeoutMs: 1234 });

  assert.equal(report.workers.length, 6);
  assert.ok(report.workers.every((worker) => worker.ok && worker.provider === 'claude-cli'));
  assert.ok(report.workers.every((worker) => worker.sourceAttempts.map((attempt) => attempt.sourceResult.status)
    .join(',') === 'timeout,unknown_error,ok'));
  assert.equal(arcodex.mock.callCount(), 7, 'six workers and synthesis try arcodex first');
  assert.equal(agy.mock.callCount(), 6, 'six workers try agy second; synthesis goes straight to the engine that answered them (2671)');
  assert.equal(claude.mock.callCount(), 7);
  assert.ok(claudeTimeouts.every((timeoutMs) => timeoutMs === 1234), `unexpected claude timeouts: ${claudeTimeouts}`);
  assert.match(markdown, /workers on claude-cli/);
});

test('without claude-cli all workers fail quickly with a reason per engine', { timeout: 5000 }, async (t) => {
  mockAvailable(t, ['arcodex-cli', 'agy-cli']);
  t.mock.method(byId['arcodex-cli'], 'complete', async () => { throw timeout(); });
  t.mock.method(byId['agy-cli'], 'complete', async () => { throw unknownAgy(); });

  const started = performance.now();
  await assert.rejects(
    swarmSearch({ query, angles, workers: 6, timeoutMs: 1234 }),
    (error) => {
      assert.match(error.message, /All 6 workers returned nothing/);
      const workerLines = error.message.split('\n').filter((line) => line.startsWith('- worker '));
      assert.equal(workerLines.length, 6);
      for (const line of workerLines) {
        assert.match(line, /arcodex-cli: timeout/);
        assert.match(line, /arcodex exited with code 7/);
        assert.match(line, /fixture timed out/);
        assert.match(line, /agy-cli: unknown_error/);
        assert.match(line, /agy exited with code 1/);
        assert.match(line, /agy stderr marker/);
      }
      return true;
    },
  );
  assert.ok(performance.now() - started < 1500, 'failure path must not wait for another retry cycle');
});
