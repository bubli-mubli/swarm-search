import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byId } from '../src/providers/index.mjs';
import { swarmSearch } from '../src/swarm.mjs';

const sourceAnswer = 'Answer [1].\n## Sources\n1. src/a.mjs:1';

function fixture(t, answer, { unavailable } = {}) {
  const requests = [];
  const id = 'synthesis-recommendation-fixture';
  byId[id] = {
    id,
    family: 'fake',
    defaultModel: 'fake-1',
    detect: () => true,
    async complete({ system, prompt }) {
      if (system.startsWith('You are one worker')) {
        return { text: `## Findings\n- The answer is in the route (src/a.mjs:1)\n## Uncertain\n- ${unavailable ? `status=unavailable (${unavailable})` : 'none'}` };
      }
      requests.push({ system, prompt });
      return { text: answer };
    },
  };
  t.after(() => { delete byId[id]; });
  return requests;
}

function search(provider, query = 'Should we migrate now?') {
  return swarmSearch({ query, provider, angles: ['evidence'], workers: 1 });
}

test('FAILS_ON_OLD 1569: synthesis names a counterfactual and the cheapest check, or says no source exists', async (t) => {
  const unavailable = 'https://missing.example/primary';
  const requests = fixture(t, sourceAnswer, { unavailable });
  const { markdown, report } = await search('synthesis-recommendation-fixture', 'Стоит ли мигрировать сейчас?');

  assert.equal(report.synthesisFailure, undefined);
  assert.match(requests[0].system, /What would change the recommendation/);
  assert.match(requests[0].system, /How to verify it cheaply/);
  assert.match(markdown, /## Что изменило бы рекомендацию/);
  assert.match(markdown, /В переданных отчётах нет источника, который устанавливает, какое наблюдение изменило бы рекомендацию/);
  assert.match(markdown, /## Как дешевле всего это проверить/);
  assert.match(markdown, new RegExp(`Нужного источника нет в переданных отчётах: ${unavailable.replaceAll('.', '\\.')}`));
});

test('1569: model-provided decision fields are preserved without duplication', async (t) => {
  fixture(t, `Answer [1].

## What would change the recommendation
A newer primary source that reports the opposite value would reverse this recommendation.

## How to verify it cheaply
Open src/a.mjs:1 once and compare the exported value with the cited claim.

## Sources
1. src/a.mjs:1`);
  const { markdown } = await search('synthesis-recommendation-fixture');

  assert.equal((markdown.match(/## What would change the recommendation/g) || []).length, 1);
  assert.equal((markdown.match(/## How to verify it cheaply/g) || []).length, 1);
  assert.doesNotMatch(markdown, /No source in the supplied reports establishes/);
});
