import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byId } from '../src/providers/index.mjs';
import { ProviderError, postJson } from '../src/providers/base.mjs';
import { swarmSearch } from '../src/swarm.mjs';
import { mockAvailable } from './helpers.mjs';

const finding = { text: '- A finding (https://example.org/finding)' };
const options = { query: 'Check a finding', angles: ['One'], rounds: 1 };
const unavailable = () => new ProviderError('fixture: unavailable', { status: 503 });

test('503 retries share four slots across planning and parallel workers; synthesis still moves to the engine that answered', async t => {
  mockAvailable(t, ['arcodex-cli', 'agy-cli', 'claude-cli']);
  const angles = Array.from({ length: 8 }, (_, index) => `Angle ${index + 1}`);
  const primary = t.mock.method(byId['arcodex-cli'], 'complete', async () => { throw unavailable(); });
  const fallback = t.mock.method(byId['agy-cli'], 'complete', async ({ system }) =>
    system.startsWith('You split') ? { text: JSON.stringify(angles) } :
      system.startsWith('You are the synthesizer') ? { text: 'A finding [1].\n## Sources\n1. https://example.org/finding' } : finding);
  const last = t.mock.method(byId['claude-cli'], 'complete', async () => finding);

  const { report } = await swarmSearch({ query: options.query, rounds: 1 });
  assert.equal(primary.mock.callCount(), 10, 'planning, eight workers and synthesis get a first attempt');
  const isSynthesis = ({ arguments: [{ system }] }) => system.startsWith('You are the synthesizer');
  assert.equal(fallback.mock.calls.filter(call => !isSynthesis(call)).length, 4, 'planning and all workers spend from the same retry budget');
  assert.equal(fallback.mock.calls.filter(isSynthesis).length, 1, '2671: a spent budget does not leave the run without a summary');
  assert.equal(last.mock.callCount(), 0);
  assert.equal(report.workers.filter(worker => worker.ok).length, 3);
  assert.equal(report.synthesisFailure, undefined);
  assert.equal(report.synthesis.provider, 'agy-cli');
});

test('a hung request reaches the batch deadline and leaves no time for fallback or queued workers', async t => {
  mockAvailable(t, ['arcodex-cli', 'agy-cli']);
  const signals = [];
  t.mock.method(byId['arcodex-cli'], 'complete', async ({ signal }) => {
    signals.push(signal);
    return signals.length === 1 ? new Promise(() => {}) : finding;
  });
  const fallback = t.mock.method(byId['agy-cli'], 'complete', async () => finding);

  await assert.rejects(swarmSearch({ ...options, angles: ['One', 'Two', 'Three'], workers: 1, timeoutMs: 120 }),
    error => error.workers?.length === 3 && error.workers.every(worker => worker.sourceResult.status === 'timeout'));
  assert.equal(signals.length, 1);
  assert.ok(signals[0].aborted);
  assert.equal(fallback.mock.callCount(), 0);
});

function httpFixture(t, response) {
  mockAvailable(t, ['arcodex-cli', 'agy-cli']);
  const fetch = t.mock.method(globalThis, 'fetch', response);
  t.mock.method(byId['arcodex-cli'], 'complete', async ({ system, signal, timeoutMs }) => {
    if (!system.startsWith('You are one worker')) return { text: 'A finding [1].\n## Sources\n1. https://example.org/finding' };
    return postJson('https://fixture.invalid/search', { body: {}, timeoutMs, signal, provider: 'fixture' });
  });
  const fallback = t.mock.method(byId['agy-cli'], 'complete', async () => finding);
  return { fetch, fallback };
}

test('429 honors Retry-After in seconds before using another provider', async t => {
  let repliedAt;
  const { fetch, fallback } = httpFixture(t, async () => {
    repliedAt = performance.now();
    return new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
  });
  let retriedAt;
  fallback.mock.mockImplementation(async ({ system }) => {
    if (system.startsWith('You are one worker')) {
      retriedAt = performance.now();
      return finding;
    }
    return { text: 'A finding [1].\n## Sources\n1. https://example.org/finding' };
  });

  const { report } = await swarmSearch({ ...options, timeoutMs: 5000 });
  assert.equal(fetch.mock.callCount(), 1, 'the failed POST is not replayed');
  assert.equal(fallback.mock.calls.filter(call => call.arguments[0].system.startsWith('You are one worker')).length, 1);
  assert.ok(retriedAt - repliedAt >= 990, `fallback started after ${retriedAt - repliedAt}ms`);
  assert.deepEqual(report.workers[0].sourceAttempts.map(attempt => attempt.sourceResult.status), ['rate_limit', 'ok']);
});

test('503 Retry-After with an HTTP date prevents retry when it cannot fit the batch deadline', async t => {
  const { fallback } = httpFixture(t, async () => new Response('maintenance', {
    status: 503, headers: { 'Retry-After': new Date(Date.now() + 60_000).toUTCString() },
  }));
  await assert.rejects(swarmSearch({ ...options, timeoutMs: 500 }), /HTTP 503/);
  assert.equal(fallback.mock.callCount(), 0);
});

test('cancellation during Retry-After prevents fallback', async t => {
  const controller = new AbortController();
  let timer;
  t.after(() => clearTimeout(timer));
  const { fetch, fallback } = httpFixture(t, async () => {
    timer = setTimeout(() => controller.abort(), 25);
    return new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
  });
  await assert.rejects(swarmSearch({ ...options, signal: controller.signal, timeoutMs: 5000 }), /cancelled/i);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fallback.mock.callCount(), 0);
});

test('a final HTTP error is not retried even if the body mentions a retryable failure', async t => {
  const { fetch, fallback } = httpFixture(t, async () => new Response('invalid input: quota field mentions HTTP 429', {
    status: 400, headers: { 'Retry-After': '0' },
  }));
  await assert.rejects(swarmSearch(options), /HTTP 400/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fallback.mock.callCount(), 0);
});
