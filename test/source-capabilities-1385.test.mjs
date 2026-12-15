import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROVIDERS, byId } from '../src/providers/index.mjs';
import { swarmSearch } from '../src/swarm.mjs';
import { mockAvailable } from './helpers.mjs';

test('every built-in source describes search, reading, discussions, time coverage and auth', () => {
  for (const provider of PROVIDERS) {
    const capabilities = provider.capabilities;
    assert.ok(capabilities, `${provider.id} capabilities`);
    assert.equal(typeof capabilities.search, 'boolean', `${provider.id} search`);
    assert.equal(typeof capabilities.read, 'boolean', `${provider.id} read`);
    assert.equal(typeof capabilities.discussions, 'boolean', `${provider.id} discussions`);
    assert.equal(typeof capabilities.time, 'string', `${provider.id} time`);
    assert.equal(typeof capabilities.authRequired, 'boolean', `${provider.id} authRequired`);
    assert.equal(typeof capabilities.auth, 'string', `${provider.id} auth`);
    assert.ok(capabilities.time.trim(), `${provider.id} time description`);
    assert.ok(capabilities.auth.trim(), `${provider.id} auth description`);
  }
  assert.equal(byId['claude-cli'].capabilities.read, true);
  assert.equal(byId.openai.capabilities.read, false);
});

test('FAILS_ON_OLD 1385: selected worker gets its source capabilities and the result names uncovered reading', async (t) => {
  mockAvailable(t, ['openai']);
  let workers = 0;
  let workerSystem = '';
  t.mock.method(byId.openai, 'complete', async ({ system }) => {
    if (!system.startsWith('You are one worker')) {
      return { text: 'Факт подтверждён [1].\n## Источники\n1. https://example.org/fact' };
    }
    workers += 1;
    workerSystem = system;
    return { text: '## Findings\n- Факт подтверждён (https://example.org/fact)\n## Uncertain\n- none' };
  });

  const { markdown, report } = await swarmSearch({
    query: 'Что известно?', provider: 'openai', angles: ['a'], workers: 1, rounds: 1,
  });

  assert.equal(workers, 1);
  assert.match(workerSystem, /## Selected source capabilities/);
  assert.match(workerSystem, /- search: yes/);
  assert.match(workerSystem, /- read: no/);
  assert.match(workerSystem, /- discussions: yes/);
  assert.match(workerSystem, /- time: live web/);
  assert.match(workerSystem, /- authorization: required \(OPENAI_API_KEY\)/);
  assert.match(markdown, /## Не покрыто/u);
  assert.match(markdown, /Прямое чтение страниц.*openai/u);
  assert.deepEqual(report.sourceCapabilities.map(({ id }) => id), ['openai']);
  assert.equal(report.sourceCapabilities[0].read, false);
  assert.deepEqual(report.uncoveredCapabilities.map(({ capability }) => capability), ['read']);
  assert.match(markdown, /## Возможности источников/u);
  assert.match(markdown, /openai.*поиск: да.*чтение: нет.*обсуждения: да.*время: live web.*авторизация: требуется \(OPENAI_API_KEY\)/u);
});
