import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { swarmSearch, verifySources } from '../src/swarm.mjs';

test('2013: web worker without sources is marked no-retrieval and excluded from [n]', async (t) => {
  const { byId } = await import('../src/providers/index.mjs');
  const id = 'no-retrieval-2013-web';
  const prompts = [];
  byId[id] = {
    id, family: 'test', defaultModel: 'test-model', detect: () => true,
    async complete(request) {
      if (request.system.startsWith('You are one worker')) {
        if (request.prompt.includes('INVENTED')) {
          // Search failed: the model wrote a URL from memory, the provider reported no retrieved sources.
          return { text: '## Findings\n- Invented claim (https://invented.example/page)\n\n## Uncertain\n- none' };
        }
        return request.prompt.includes('MODEL_ONLY')
          ? { text: '## Findings\n- Model-only claim.\n\n## Uncertain\n- no source URL' }
          : { text: '## Findings\n- Grounded claim (https://grounded.example/fact)\n\n## Uncertain\n- none',
              sources: [{ url: 'https://grounded.example/fact', title: 'Fact' }] };
      }
      prompts.push(request);
      return { text: 'Grounded claim [1].\n\n## Sources\n1. https://grounded.example/fact' };
    },
  };
  t.after(() => { delete byId[id]; });

  const { markdown, report } = await swarmSearch({
    query: 'What is known?', provider: id, workers: 3, rounds: 1,
    angles: ['MODEL_ONLY', 'GROUNDED', 'INVENTED'], timeoutMs: 5000,
  });

  const modelOnly = report.workers.find((worker) => worker.label === 'MODEL_ONLY');
  const grounded = report.workers.find((worker) => worker.label === 'GROUNDED');
  const invented = report.workers.find((worker) => worker.label === 'INVENTED');
  assert.equal(modelOnly.retrieval, 'no-retrieval');
  assert.equal(invented.retrieval, 'no-retrieval'); // URL in the model text is not a retrieved source
  assert.notEqual(grounded.retrieval, 'no-retrieval');
  assert.match(prompts[0].system, /no-retrieval/);
  assert.match(prompts[0].system, /never cite them as \[n\]/i);
  assert.match(prompts[0].prompt, /Worker 1 .*\[no-retrieval: no sources\]/);
  assert.match(markdown, /no-retrieval: 2\/3 \(67%\)/);
});

test('2013: files worker without path references is marked no-retrieval', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'swarm-no-retrieval-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'notes.md'), 'A relevant line.\n');
  const { byId } = await import('../src/providers/index.mjs');
  const id = 'no-retrieval-2013-files';
  const prompts = [];
  byId[id] = {
    id, family: 'test', defaultModel: 'test-model', detect: () => true,
    async complete(request) {
      if (request.system.startsWith('You are one worker')) {
        return { text: '## Findings\n- Model-only summary about the file.\n\n## Not found\n- none' };
      }
      prompts.push(request);
      return { text: 'Summary [1].\n\n## Sources\n1. notes.md:1' };
    },
  };
  t.after(() => { delete byId[id]; });

  const { markdown, report } = await swarmSearch({
    query: 'Summarize notes', mode: 'files', paths: [dir], provider: id,
    workers: 1, rounds: 1, rank: 'off', timeoutMs: 5000,
  });

  assert.equal(report.workers[0].retrieval, 'no-retrieval');
  assert.match(prompts[0].prompt, /Worker 1 .*\[no-retrieval: no sources\]/);
  assert.match(markdown, /no-retrieval: 1\/1 \(100%\)/);
  assert.equal(report.sourceCheck.verified, 0);
  assert.match(markdown, /notes\.md:1 — \*\*source not found in worker reports\*\*/);
});

test('2013: no-retrieval report cannot supply an [n] source', () => {
  const reports = [
    { id: 1, ok: true, retrieval: 'no-retrieval', text: '- model-only (https://excluded.example/only)', facts: [] },
    { id: 2, ok: true, text: '- grounded (https://allowed.example/fact)', facts: [] },
  ];
  const text = [
    'Allowed [1]. Excluded [2].',
    '',
    '## Sources',
    '1. https://allowed.example/fact',
    '2. https://excluded.example/only',
  ].join('\n');
  const { markdown, check } = verifySources(text, reports);

  assert.match(markdown, /https:\/\/excluded\.example\/only — \*\*source not found in worker reports\*\*/);
  assert.deepEqual(check.unverified.find((entry) => entry.n === 2)?.refs, ['https://excluded.example/only']);
});

test('2034: no-retrieval share counts round 2 workers too', async (t) => {
  const { byId } = await import('../src/providers/index.mjs');
  const id = 'no-retrieval-2034-r2';
  byId[id] = {
    id, family: 'test', defaultModel: 'test-model', detect: () => true,
    async complete(request) {
      if (request.system.startsWith('You are one worker')) {
        return { text: '## Findings\n- Model-only claim.\n\n## Uncertain\n- no source URL' };
      }
      return { text: 'Unsourced answer.' };
    },
  };
  t.after(() => { delete byId[id]; });

  const { markdown, report } = await swarmSearch({
    query: 'What is known?', provider: id, workers: 2, rounds: 2, round2: 'critique',
    angles: ['A', 'B'], timeoutMs: 5000,
  });
  assert.match(markdown, /round 2: critique: 2\/2/);
  assert.equal(report.workers.length, 2);
  assert.match(markdown, /no-retrieval: 4\/4 \(100%\)/);
});
