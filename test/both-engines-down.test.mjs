import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { byId } from '../src/providers/index.mjs';
import { ProviderError } from '../src/providers/base.mjs';
import { swarmSearch } from '../src/swarm.mjs';
import { mockAvailable, tempDir } from './helpers.mjs';

const query = 'Что нового в фикстуре?';
const synthesisText = 'Находка [1].\n## Sources\n1. https://example.org/finding';
const finding = { text: '- Находка (https://example.org/finding)' };
const isPlan = system => system.startsWith('You split');
const isSynthesis = system => system.startsWith('You are the synthesizer');
const agyDown = () => new ProviderError('agy exited with code 1', { stderr: 'internal failure' });
const arcodexDown = () => new ProviderError('arcodex-cli: AgentRouter network connection failed', { status: 503 });
const answer = system => isPlan(system) ? { text: '["Угол 1", "Угол 2"]' } : isSynthesis(system) ? { text: synthesisText } : finding;

function engines(t, { arcodex, agy }) {
  mockAvailable(t, ['arcodex-cli', 'agy-cli']);
  return {
    arcodex: t.mock.method(byId['arcodex-cli'], 'complete', arcodex),
    agy: t.mock.method(byId['agy-cli'], 'complete', agy),
  };
}

function assertBothReasons(message) {
  const line = message.split('\n').find(row => /поиск не состоялся/i.test(row));
  assert.ok(line, `no outcome line in: ${message}`);
  assert.match(line, /agy-cli: unknown_error/);
  assert.match(line, /arcodex-cli: http_error \(HTTP 503\)/);
}

// Настоящий CLI с исполняемыми заглушками движков; ключи API в окружение не попадают.
async function runCli(t, args, delayMs) {
  const dir = await tempDir(t);
  const calls = join(dir, 'calls');
  const stub = (name, stderr) => writeFile(join(dir, name), `#!${process.execPath}
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(calls)}, '${name}\\n');
setTimeout(() => { process.stderr.write('${stderr}'); process.exit(1); }, ${delayMs});
`, { mode: 0o755 });
  await stub('agy', 'internal failure');
  await stub('arcodex', 'unexpected status 503 Service Unavailable: HTTP 503');
  const started = performance.now();
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/swarm-search.mjs', import.meta.url)), 'run', query, ...args],
    { env: { PATH: dir, HOME: dir, TMPDIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise(resolve => child.on('close', resolve));
  const elapsedMs = Math.round(performance.now() - started);
  const log = (await readFile(calls, 'utf8')).trim().split('\n');
  t.diagnostic(`exit ${code} in ${elapsedMs}ms, ${log.length} engine calls`);
  return { code, stderr, elapsedMs, log };
}

for (const args of [[], ['--provider', 'auto', '--workers', '1'], ['--workers', '8']]) {
  test(`CLI run ${args.join(' ')}: both engines refuse, the run ends with a reason per engine`, { timeout: 60_000 }, async t => {
    const { code, stderr, elapsedMs, log } = await runCli(t, args, 0);
    assert.equal(code, 1);
    assertBothReasons(stderr);
    assert.ok(elapsedMs < 10_000, `took ${elapsedMs}ms`);
    // Одна попытка и один повтор на движок, а не новый проход цепочки каждым воркером.
    assert.deepEqual(log.sort(), ['agy', 'agy', 'arcodex', 'arcodex']);
  });
}

test('slow refusals are not multiplied by the workers', { timeout: 20_000 }, async t => {
  const refuse = error => async () => { await delay(400); throw error(); };
  const { arcodex, agy } = engines(t, { arcodex: refuse(arcodexDown), agy: refuse(agyDown) });
  const started = performance.now();
  const error = await swarmSearch({ query }).then(() => assert.fail('the search must be rejected'), err => err);
  const elapsedMs = Math.round(performance.now() - started);
  t.diagnostic(`rejected in ${elapsedMs}ms after ${arcodex.mock.callCount() + agy.mock.callCount()} engine calls`);
  assertBothReasons(error.message);
  assert.match(error.message, /^ответа нет — сбои воркеров: 3\/3/);
  assert.equal(error.workers.length, 3);
  assert.equal(arcodex.mock.callCount() + agy.mock.callCount(), 4);
  assert.ok(elapsedMs < 1550, `expected three 400ms steps, took ${elapsedMs}ms`);
});

test('queued workers do not start after both engines have refused twice', async t => {
  const { arcodex, agy } = engines(t, { arcodex: async () => { throw arcodexDown(); }, agy: async () => { throw agyDown(); } });
  await assert.rejects(swarmSearch({ query, angles: ['1', '2', '3', '4'], workers: 1 }), error => {
    assertBothReasons(error.message);
    assert.equal(error.workers.length, 4);
    return true;
  });
  assert.equal(arcodex.mock.callCount(), 2);
  assert.equal(agy.mock.callCount(), 2);
});

test('one engine refuses, the search goes on with the other', async t => {
  engines(t, { arcodex: async () => { throw arcodexDown(); }, agy: async ({ system }) => answer(system) });
  const { report, markdown } = await swarmSearch({ query });
  assert.equal(report.workers.length, 2);
  assert.ok(report.workers.every(worker => worker.ok && worker.provider === 'agy-cli'));
  assert.match(markdown, /Находка/);
  assert.doesNotMatch(markdown, /поиск не состоялся/i);
});

for (const recovered of ['arcodex', 'agy']) {
  test(`${recovered} fails once and answers on retry: not a final refusal`, async t => {
    let failed = false;
    const refusals = { arcodex: arcodexDown, agy: agyDown };
    const engine = name => async ({ system }) => {
      if (name === recovered && failed) return answer(system);
      if (name === recovered) failed = true;
      throw refusals[name]();
    };
    const mocks = engines(t, { arcodex: engine('arcodex'), agy: engine('agy') });
    const { report, markdown } = await swarmSearch({ query });
    assert.ok(report.workers.every(worker => worker.ok && worker.provider === `${recovered}-cli`));
    assert.match(markdown, /Находка/);
    assert.equal(mocks[recovered].mock.calls.filter(({ arguments: [{ prompt }] }) => /core facts/.test(prompt) && !/## Round 1/.test(prompt)).length, 1,
      'the answer to the retry is reused as the first worker report');
  });
}

test('findings collected before both engines went down stay in the result', async t => {
  let answered = false;
  const { arcodex } = engines(t, {
    arcodex: async () => {
      if (answered) throw arcodexDown();
      answered = true;
      return finding;
    },
    agy: async () => { throw agyDown(); },
  });
  const { report, markdown } = await swarmSearch({ query, angles: ['1', '2', '3', '4', '5'], workers: 1 });
  assert.deepEqual(report.workers.map(worker => worker.ok), [true, false, false, false, false]);
  assert.match(markdown, /Находка \(https:\/\/example\.org\/finding\)/);
  assert.match(markdown, /сбои воркеров: 4\/5/);
  assert.equal(arcodex.mock.callCount(), 4, 'one answer, two refused workers, one synthesis attempt');
});
