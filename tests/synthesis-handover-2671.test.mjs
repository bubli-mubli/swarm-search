import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProviderError } from '../src/providers/base.mjs';
import { PROVIDERS, byId } from '../src/providers/index.mjs';
import { swarmSearch } from '../src/swarm.mjs';
import { callTool, UNTRUSTED_NOTE } from '../src/mcp.mjs';
import { installBinary, mockAvailable, setEnv } from '../test/helpers.mjs';

const url = 'https://fixture.example/2671';
const finding = `## Findings\n- Working engine found a result (${url})\n## Uncertain\n- none`;
const summary = `Working engine found a result [1].\n## Sources\n1. ${url}`;
const secret = 'sk-fixture2671secretvalue000';
const angles = n => Array.from({ length: n }, (_, i) => `angle ${i + 1}`);
const isSynthesis = system => system.startsWith('You are the synthesizer');
const reply = ({ system }) => system.startsWith('You split') ? { text: JSON.stringify(angles(5)) }
  : { text: isSynthesis(system) ? summary : finding };
const first = text => text.split('\n')[0];
// 2735: неполный ответ начинается со страниц воркеров, строка о неполноте идёт сразу под ними.
const pagesBlock = new RegExp(`^## (?:Pages found|Найденные страницы)\\n.*\\n\\n- ${url} — Working engine found a result — (?:unverified|не проверено) \\(no_fetch\\)\\n\\n`);
const afterPages = markdown => {
  assert.match(markdown, pagesBlock);
  return first(markdown.replace(pagesBlock, ''));
};
const synthesisCalls = mock => mock.mock.calls.filter(({ arguments: [{ system }] }) => isSynthesis(system)).length;

// Движки без заглушки в тесте не запускаются: ни платные, ни настоящие.
function engines(t, available, stubs) {
  mockAvailable(t, available);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline fixture'); });
  return Object.fromEntries(PROVIDERS.map(({ id }) => [id, t.mock.method(byId[id], 'complete',
    stubs[id] ?? (async () => assert.fail(`${id} must not be called`)))]));
}
const unknown = message => async () => { throw new ProviderError(message); };

// Живой случай: SWARM_PROVIDER=agy-cli, agy выходит с кодом 1, arcodex отвечает 503, claude исправен.
// Первый ответ claude приходит позже всех отказов, как в жизни: запасные повторы к этому времени уже израсходованы.
async function veraCase(t, workers, claude = async request => reply(request)) {
  await installBinary(t, 'agy', `fs.writeSync(2, 'error: invalid model selection\\nOPENAI_API_KEY=${secret}\\nlast stderr line'); process.exit(1);`);
  const { complete } = byId['agy-cli'];
  let refused = 0, release;
  const allRefused = new Promise(resolve => { release = resolve; });
  const isWorker = system => system.startsWith('You are one worker');
  const mocks = engines(t, ['arcodex-cli', 'agy-cli', 'claude-cli', 'openrouter', 'anthropic'], {
    'agy-cli': complete,
    'arcodex-cli': async ({ system }) => {
      if (isWorker(system) && ++refused === workers) release();
      throw new ProviderError('arcodex-cli: AgentRouter network connection failed', { status: 503 });
    },
    'claude-cli': async request => {
      const result = await claude(request);
      if (isWorker(request.system)) await allRefused;
      return result;
    },
  });
  setEnv(t, { SWARM_PROVIDER: 'agy-cli' });
  return mocks;
}

for (const [workers, failed] of [[4, 2], [5, 3]]) {
  test(`FAILS_ON_OLD 2671: agy fails synthesis after ${failed} of ${workers} workers failed, claude writes the summary`, { timeout: 30_000 }, async t => {
    const mocks = await veraCase(t, workers);
    const { markdown, report } = await swarmSearch({ query: 'What is known?', mode: 'web', workers });
    assert.equal(report.workers.filter(worker => worker.ok).length, 2);
    assert.equal(report.synthesisFailure, undefined);
    assert.equal(report.synthesis.provider, 'claude-cli');
    assert.equal(synthesisCalls(mocks['agy-cli']), 1);
    assert.equal(synthesisCalls(mocks['claude-cli']), 1);
    assert.equal(synthesisCalls(mocks['arcodex-cli']), 0, 'the engine that answered the workers goes first');
    assert.match(markdown, /Working engine found a result \[1\]/);
    assert.match(afterPages(markdown), new RegExp(`^Partial, the answer is incomplete: 2 of ${workers} workers answered, ${failed} failed; ` +
      'reason: .*arcodex-cli: http_error \\(HTTP 503\\)'));
    assert.match(afterPages(markdown), /agy-cli: unknown_error, exit code 1/);
    assert.match(markdown, /agy-cli:\S+ — unknown_error \(agy exited with code 1: error: invalid model selection .*last stderr line\)/);
    assert.match(markdown.split('## Synthesis provider failures')[1], /agy-cli:\S+ — unknown_error \(agy exited with code 1: /);
    assert.ok(!JSON.stringify({ markdown, report }).includes(secret));
    assert.equal(report.status, 'partial');
    assert.deepEqual({ ...report.partial, message: undefined }, { total: workers, answered: 2, failed, summary: true, message: undefined });
  });
}

test('2671: every engine refuses synthesis — raw reports, and the line under the pages says there is no summary', async t => {
  const mocks = await veraCase(t, 4, async request => {
    if (isSynthesis(request.system)) throw new ProviderError('claude exited with code 7', { stderr: 'claude stderr tail' });
    return reply(request);
  });
  const { markdown, report } = await swarmSearch({ query: 'Что известно?', mode: 'web', workers: 4 });
  assert.match(afterPages(markdown), /^ответа нет — частично, ответ неполный: ответили 2 из 4 воркеров, упали 2; сводки нет, .*claude-cli: unknown_error, код возврата 7.*сбои воркеров: 2\/4$/);
  assert.match(markdown, /## Исходные отчёты воркеров/);
  assert.match(markdown, /Working engine found a result/);
  assert.match(report.synthesisFailure.reason, /claude exited with code 7: claude stderr tail/);
  for (const id of ['agy-cli', 'arcodex-cli', 'claude-cli']) assert.equal(synthesisCalls(mocks[id]), 1, `${id} is tried once`);
  assert.doesNotMatch(afterPages(markdown), /ничего не найдено/i);
});

test('2671: nobody answered — the first line says the search did not run', async t => {
  await veraCase(t, 4, unknown('claude exited with code 7'));
  await assert.rejects(swarmSearch({ query: 'Что известно?', mode: 'web', workers: 4 }), error => {
    assert.match(first(error.message), /сбои воркеров: 4\/4\. Поиск не состоялся: .*claude exited with code 7/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
});

test('2671: any synthesis error hands over to the engine of the workers, whatever the error is', async t => {
  for (const error of [new ProviderError('agy-cli: ERROR'), new ProviderError('bad request', { status: 400 }), new SyntaxError('bad JSON')]) {
    await t.test(error.message, async t => {
      const mocks = engines(t, ['agy-cli', 'claude-cli', 'codex-cli'],
        { 'agy-cli': async () => { throw error; }, 'claude-cli': async request => reply(request) });
      const { markdown, report } = await swarmSearch({ query: 'What is known?', provider: 'claude-cli', synthProvider: 'agy-cli', angles: angles(2) });
      assert.equal(report.synthesis.provider, 'claude-cli');
      assert.equal(mocks['agy-cli'].mock.callCount(), 1);
      assert.equal(report.partial, undefined, 'all workers answered and the summary is there');
      assert.match(markdown, /^Working engine found a result/);
    });
  }
});

test('2671: a paid API is never a spare synthesizer unless the user named it', async t => {
  const paid = PROVIDERS.filter(provider => provider.kind === 'api').map(provider => provider.id);
  await t.test('not named: installed keys are not used', async t => {
    const mocks = engines(t, ['agy-cli', ...paid], { 'agy-cli': async request => {
      if (isSynthesis(request.system)) throw new ProviderError('agy exited with code 1');
      return reply(request);
    } });
    setEnv(t, { SWARM_PROVIDER: 'agy-cli' });
    const { report } = await swarmSearch({ query: 'What is known?', angles: angles(2) });
    assert.equal(report.synthesisFailure.stage, 'synthesis');
    for (const id of paid) assert.equal(mocks[id].mock.callCount(), 0, id);
  });
  await t.test('picked by auto for workers, not named: not used as a spare', async t => {
    const mocks = engines(t, ['anthropic'], { anthropic: async request => reply(request), 'agy-cli': unknown('agy-cli: ERROR') });
    const { report } = await swarmSearch({ query: 'What is known?', synthProvider: 'agy-cli', angles: angles(2) });
    assert.equal(report.synthesisFailure.stage, 'synthesis');
    assert.equal(synthesisCalls(mocks.anthropic), 0);
  });
  await t.test('named in provider: used', async t => {
    const mocks = engines(t, ['agy-cli', ...paid], { openai: async request => reply(request), 'agy-cli': unknown('agy-cli: ERROR') });
    const { report } = await swarmSearch({ query: 'What is known?', provider: 'openai', synthProvider: 'agy-cli', angles: angles(2) });
    assert.equal(report.synthesis.provider, 'openai');
    assert.equal(synthesisCalls(mocks.openai), 1);
  });
});

test('2671: the run deadline still ends the handover', async t => {
  const mocks = engines(t, ['agy-cli', 'claude-cli'], {
    'claude-cli': async request => reply(request),
    'agy-cli': () => new Promise(() => {}),
  });
  const started = performance.now();
  const { report } = await swarmSearch({ query: 'What is known?', provider: 'claude-cli', synthProvider: 'agy-cli', angles: angles(1), timeoutMs: 300 });
  assert.ok(performance.now() - started < 1500);
  assert.equal(report.synthesisFailure.code, 'ETIMEDOUT');
  assert.equal(synthesisCalls(mocks['claude-cli']), 0, 'no time left for another engine');
});

test('2671: MCP keeps the partial line; the untrusted-data note stays above the pages (2735)', async t => {
  await veraCase(t, 4);
  const { content, structuredContent, isError } = await callTool('swarm_search', { query: 'What is known?', mode: 'web', workers: 4 });
  assert.ok(content[0].text.startsWith(UNTRUSTED_NOTE));
  assert.match(afterPages(content[0].text.slice(UNTRUSTED_NOTE.length)), /^Partial, the answer is incomplete: 2 of 4 workers answered/);
  assert.equal(content[0].text.split(structuredContent.partial.message).length, 2, 'the line is not repeated');
  assert.equal(isError, undefined);
});

test('2671: secrets are hidden and a long stderr keeps its beginning and end', async t => {
  const { redactSecrets, diagnosticLine } = await import('../src/failure-details.mjs');
  setEnv(t, { FIXTURE_TOKEN: 'plainwordsecret' });
  for (const [text, hidden] of [['Authorization: Bearer abc.def-123', 'abc.def-123'], ['{"api_key": "short1"}', 'short1'],
    ['password=hunter2 next', 'hunter2'], ['https://user:pass@host/x', 'user:pass'], [`key ${secret}`, secret],
    ['said plainwordsecret aloud', 'plainwordsecret'], ['id 0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef']]) {
    assert.ok(!redactSecrets(text).includes(hidden), redactSecrets(text));
  }
  assert.equal(redactSecrets('agy exited with code 1: invalid model gemini-3.8-flash-low'), 'agy exited with code 1: invalid model gemini-3.8-flash-low');
  const line = diagnosticLine(`REASON\n${'x '.repeat(2000)}\nEND`);
  assert.match(line, /^REASON .* … .* END$/);
  assert.ok(line.length < 600);
});
