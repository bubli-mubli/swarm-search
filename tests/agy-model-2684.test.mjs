// #2684: у Антигравити исчезла модель по умолчанию, а сводке не хватило времени после воркеров.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProviderError } from '../src/providers/base.mjs';
import { PROVIDERS, byId } from '../src/providers/index.mjs';
import { swarmSearch } from '../src/swarm.mjs';
import { installBinary, mockAvailable, setEnv } from '../test/helpers.mjs';

const url = 'https://fixture.example/2684';
const finding = `## Findings\n- Working engine found a result (${url})\n## Uncertain\n- none`;
const summary = `Working engine found a result [1].\n## Sources\n1. ${url}`;
const isWorker = system => system.startsWith('You are one worker');
const isSynthesis = system => system.startsWith('You are the synthesizer');
const angles = n => Array.from({ length: n }, (_, i) => `angle ${i + 1}`);
const reply = ({ system }) => ({ text: system.startsWith('You split') ? JSON.stringify(angles(4))
  : isSynthesis(system) ? summary : finding });
const synthesisCalls = mock => mock.mock.calls.filter(({ arguments: [{ system }] }) => isSynthesis(system)).length;
const pause = (ms, value) => new Promise(resolve => { setTimeout(resolve, ms, value); });

// Настоящий ответ agy 1.6.4 на имя, которого нет в списке: код 1, причина в stderr.
const refusal = 'process.stderr.write(`error: invalid model selection (--model "${model}" --effort ""): model ${model} is not recognized ' +
  'as a known model or custom model in settings\\nAvailable models:\\n  Gemini Helium (Low)\\n`); process.exit(1);';

// Движки как в живом запуске: SWARM_PROVIDER=agy-cli, agy не знает модель, arcodex отвечает 503. Остальные не вызываются.
async function liveCase(t, claude, known = '', refuse = refusal) {
  const dir = await installBinary(t, 'agy', `const model = args[args.indexOf('--model') + 1];
    fs.appendFileSync(process.env.TMPDIR + '/calls', model + '\\n');
    if (model !== ${JSON.stringify(known)}) { ${refuse} }
    else process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: ${JSON.stringify(finding)} }));`);
  mockAvailable(t, ['arcodex-cli', 'agy-cli', 'claude-cli']);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline fixture'); });
  const { complete } = byId['agy-cli'];
  const stubs = {
    'agy-cli': complete,
    'arcodex-cli': async () => { throw new ProviderError('arcodex-cli: AgentRouter network connection failed', { status: 503 }); },
    'claude-cli': claude,
  };
  const mocks = Object.fromEntries(PROVIDERS.map(({ id }) => [id, t.mock.method(byId[id], 'complete',
    stubs[id] ?? (async () => assert.fail(`${id} must not be called`)))]));
  setEnv(t, { SWARM_PROVIDER: 'agy-cli' });
  return { mocks, agyCalls: () => readFileSync(`${dir}/calls`, 'utf8').trim().split('\n') };
}

test('FAILS_ON_OLD 2684: agy-cli asks for a model Antigravity has; SWARM_AGY_MODEL still wins', () => {
  const model = value => {
    const { SWARM_AGY_MODEL, ...env } = process.env;
    return execFileSync(process.execPath, ['--input-type=module', '-e',
      "const { agyCli } = await import('./src/providers/agy-cli.mjs'); process.stdout.write(agyCli.defaultModel)"],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', env: value ? { ...env, SWARM_AGY_MODEL: value } : env });
  };
  // Список из `agy models` (agy 1.6.4, 28.12.2026).
  const available = ['helium', '4-hydrogen'].flatMap(name => ['low', 'medium', 'high', 'xhigh'].map(level => `gemini-${name}-${level}`));
  assert.ok(available.includes(model()), model());
  assert.equal(model('custom-model'), 'custom-model');
});

test('FAILS_ON_OLD 2684: an unrecognized model is its own reason and is not asked for again', { timeout: 30_000 }, async t => {
  const { mocks, agyCalls } = await liveCase(t, async request => reply(request));
  const { markdown, report } = await swarmSearch({ query: 'What is known?', mode: 'web', workers: 4 });
  assert.equal(agyCalls().length, 1, 'planning learns that the name is wrong; workers and synthesis do not repeat it');
  assert.ok(report.workers.some(worker => worker.ok));
  for (const { sourceAttempts } of report.workers) {
    assert.deepEqual([sourceAttempts[0].sourceResult.status, sourceAttempts[0].skipped], ['model_unavailable', true]);
  }
  assert.equal(report.synthesis.provider, 'claude-cli');
  assert.equal(report.synthesisFailure, undefined);
  assert.equal(synthesisCalls(mocks['claude-cli']), 1);
  assert.match(markdown, /agy-cli:\S+ — model_unavailable \(agy exited with code 1: error: invalid model selection .*Available models: Gemini Helium \(Low\)\)/);
});

test('FAILS_ON_OLD 2684: only the wrong name is skipped, another model of the same engine still works', { timeout: 30_000 }, async t => {
  const { agyCalls } = await liveCase(t, async request => reply(request), 'right');
  const { report } = await swarmSearch({ query: 'What is known?', provider: 'agy-cli:wrong,agy-cli:right', synthProvider: 'claude-cli', angles: angles(1) });
  assert.deepEqual(agyCalls(), ['wrong', 'right']);
  assert.deepEqual([report.workers[0].ok, report.workers[0].model], [true, 'right']);
});

test('FAILS_ON_OLD 2684: a spent agy quota hands the search over to the other engines', { timeout: 30_000 }, async t => {
  // Живой ответ 28.12 на верное имя модели: код 3, недельная квота исчерпана.
  const { agyCalls } = await liveCase(t, async request => reply(request), '',
    "process.stderr.write('error: Individual quota reached. Resets in 2h53m3s.\\nAGY_ERROR: {\"status\":\"RESOURCE_EXHAUSTED\",\"error_code\":429}'); process.exit(3);");
  const { report } = await swarmSearch({ query: 'What is known?', mode: 'web', workers: 4 });
  assert.equal(agyCalls().length, 1);
  assert.ok(report.workers.some(worker => worker.ok && worker.provider === 'claude-cli'));
  assert.equal(report.synthesis.provider, 'claude-cli');
  assert.equal(report.synthesisFailure, undefined);
});

test('FAILS_ON_OLD 2684: slow workers leave the working engine time to write the summary', { timeout: 30_000 }, async t => {
  let workers = 0;
  const { mocks } = await liveCase(t, async request => {
    if (isWorker(request.system) && ++workers > 2) return new Promise(() => {});
    if (isSynthesis(request.system)) return pause(200, reply(request));
    return reply(request);
  });
  const started = performance.now();
  const { markdown, report } = await swarmSearch({ query: 'What is known?', mode: 'web', angles: angles(4), workers: 4, timeoutMs: 6000 });
  const elapsed = performance.now() - started;
  assert.equal(report.synthesisFailure, undefined);
  assert.ok(elapsed < 6000, 'the run deadline still covers everything');
  assert.equal(report.synthesis.provider, 'claude-cli');
  assert.equal(synthesisCalls(mocks['claude-cli']), 1);
  assert.match(markdown, /Working engine found a result \[1\]/);
  assert.equal(report.workers.filter(worker => worker.ok).length, 2);
  for (const worker of report.workers.filter(({ ok }) => !ok)) {
    assert.equal(worker.sourceResult.status, 'timeout');
    assert.equal(worker.sourceAttempts.at(-1).provider, 'claude-cli');
  }
  assert.equal(new Set(report.workers.map(({ sourceAttempts }) => sourceAttempts)).size, 4, 'stopped workers keep their own attempts');
  assert.deepEqual([report.partial.answered, report.partial.failed, report.partial.summary], [2, 2, true]);
});

test('2684: without a single answer workers keep the whole time', { timeout: 30_000 }, async t => {
  await liveCase(t, async request => isWorker(request.system) ? pause(2300, reply(request)) : reply(request));
  const { report } = await swarmSearch({ query: 'What is known?', provider: 'claude-cli', angles: angles(1), timeoutMs: 3000 });
  assert.equal(report.workers[0].ok, true, 'the reserve starts at 2000 ms, the only answer comes later');
  assert.equal(report.synthesisFailure, undefined);
});
