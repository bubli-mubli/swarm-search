import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { byId } from '../src/providers/index.mjs';
import { ProviderError } from '../src/providers/base.mjs';
import { swarmSearch } from '../src/swarm.mjs';
import { mockAvailable, tempDir } from './helpers.mjs';

const fragment = '  return route.workerId;';
const validAnswer = 'Маршрут возвращает ID воркера [1].\n## Источники\n1. slice-8.mjs:1';

async function filesSearch(t, { failed, empty = 0, synthesis }) {
  const workers = 8;
  const dir = await tempDir(t);
  const padding = `// ${'x'.repeat(85)}\n`.repeat(50);
  await Promise.all(Array.from({ length: workers }, (_, index) =>
    writeFile(join(dir, `slice-${index + 1}.mjs`), `${fragment}\n${padding}`)));

  mockAvailable(t, []);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network call'));
  t.after(() => assert.equal(fetch.mock.callCount(), 0));
  t.mock.method(byId.openai, 'complete', async ({ prompt, web }) => {
    assert.equal(web, false);
    const shard = Number(prompt.match(/===== FILE: slice-(\d+)\.mjs =====/)?.[1]);
    assert.ok(shard >= 1 && shard <= workers);
    if (shard <= failed) throw new ProviderError('fixture Sol unavailable', { status: 503 });
    return { text: shard <= failed + empty ? 'NOTHING RELEVANT.' :
      `## Findings\n- The route returns the worker ID (slice-${shard}.mjs:1)\n## Not found\n- none` };
  });
  t.mock.method(byId.anthropic, 'complete', async ({ system, web }) => {
    assert.equal(web, false);
    assert.match(system, /^You are the synthesizer/);
    return { text: synthesis };
  });

  return swarmSearch({
    query: 'Где обрабатывается отказ воркера?', mode: 'files', paths: [dir], filesRoots: [dir],
    workers, rounds: 1, rank: 'off', provider: 'openai:sol-fixture', synthProvider: 'anthropic', timeoutMs: 5000,
  });
}

test('FAILS_ON_OLD 1684: files synthesis warns before a code fragment when 4 of 8 workers fail', async t => {
  const { markdown, report } = await filesSearch(t, {
    failed: 4, synthesis: `\`\`\`js\n${fragment} // [1]\n\`\`\`\n## Источники\n1. slice-8.mjs:1`,
  });
  assert.equal(report.workers.length, 8);
  assert.deepEqual(report.workers.filter(worker => !worker.ok).map(worker => worker.sourceResult.http_status),
    [503, 503, 503, 503]);
  assert.equal(report.synthesisFailure, undefined, 'the excerpt passes the synthesis format check');
  assert.ok(markdown.includes(fragment), 'the synthesizer supplied a raw excerpt, not a direct answer');
  assert.match(markdown.split('\n')[0], /^ответа нет .*4\/8/u);
  assert.match(markdown, /полезных отчётов: 4\/8/u);
  assert.match(markdown, /Worker 4 \(openai:sol-fixture\): http_error \(HTTP 503\)/);
});

for (const { empty, warn } of [{ empty: 0, warn: false }, { empty: 1, warn: false }, { empty: 2, warn: true }]) {
  test(`1684: 3 failed workers and ${empty} empty reports ${warn ? 'mark no answer' : 'allow an answer'}`, async t => {
    const { markdown, report } = await filesSearch(t, { failed: 3, empty, synthesis: validAnswer });
    assert.equal(report.workers.filter(worker => !worker.ok).length, 3);
    assert.equal(report.sourceSummary.empty, empty);
    assert.equal(report.synthesisFailure, undefined);
    if (warn) {
      assert.match(markdown.split('\n')[0], /^ответа нет .*3\/8/u);
      assert.match(markdown, /полезных отчётов: 3\/8/u);
    } else {
      // 2671: ответ есть, но об упавших воркерах сказано до него.
      assert.match(markdown, new RegExp(`^Частично, ответ неполный: ответили 5 из 8 воркеров, упали 3; причина: openai: http_error \\(HTTP 503\\)\n\nМаршрут возвращает ID воркера`, 'u'));
    }
  });
}

test('1684: malformed synthesis after correction leads with no answer even with all workers healthy', async t => {
  const { markdown, report } = await filesSearch(t, { failed: 0, synthesis: fragment });
  assert.equal(report.synthesisFailure?.code, 'SYNTHESIS_FORMAT');
  assert.match(markdown, /^ответа нет .*0\/8\n\nСинтез не выполнен .*\nПричина:/u);
  assert.match(markdown, /## Исходные отчёты воркеров/u);
});

test('1684: synthesis can abstain without a format retry or a worker failure', async t => {
  const { markdown, report } = await filesSearch(t, { failed: 0, synthesis: 'NO ANSWER' });
  assert.equal(byId.anthropic.complete.mock.callCount(), 1);
  assert.equal(report.synthesisFailure, undefined);
  assert.match(markdown, /^ответа нет .*0\/8\n\nПо отчётам нельзя ответить на вопрос\./u);
});

test('1684: all failed workers still reject with structured diagnostics and a no-answer line', async t => {
  await assert.rejects(filesSearch(t, { failed: 8 }), error => {
    assert.match(error.message.split('\n')[0], /^ответа нет .*8\/8/u);
    assert.match(error.message, /Worker 8 \(openai:sol-fixture\): http_error \(HTTP 503\)/);
    assert.equal(error.workers.length, 8);
    assert.equal(error.sourceSummary.failed, 8);
    return true;
  });
  assert.equal(byId.anthropic.complete.mock.callCount(), 0);
});
