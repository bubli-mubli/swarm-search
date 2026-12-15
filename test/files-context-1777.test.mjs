import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { swarmSearch } from '../src/swarm.mjs';
import { byId } from '../src/providers/index.mjs';

async function fixture(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'swarm-files-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  return dir;
}

function installFake(t, prompts) {
  byId.fake1777 = {
    id: 'fake1777',
    family: 'fake',
    defaultModel: 'fixture',
    detect: () => true,
    async complete({ system, prompt }) {
      prompts.push({ system, prompt });
      if (system.startsWith('You are one worker')) {
        return { text: '## Findings\n- fixture finding (auth.js:1)\n## Not found\n- none' };
      }
      return { text: 'ANSWER' };
    },
  };
  t.after(() => delete byId.fake1777);
}

function workerPrompt(prompts) {
  return prompts.find(({ system }) => system.startsWith('You are one worker'))?.prompt ?? '';
}

const fileBlocks = prompt => prompt.match(/^===== FILE: /gm)?.length ?? 0;

test('FAILS_ON_OLD 1777: files mode sends 8 ranked results by default and 16 with top-n', async t => {
  const files = {
    'auth.js': 'export function validateJwt(token) { return verifyJwt(token); }\n'.repeat(4),
  };
  for (let i = 1; i <= 19; i++) files[`noise-${String(i).padStart(2, '0')}.js`] = `export const noise${i} = ${i};\n`;
  const dir = await fixture(t, files);
  const prompts = [];
  installFake(t, prompts);

  const standard = await swarmSearch({
    query: 'where is JWT validated?', mode: 'files', paths: [dir], provider: 'fake1777',
    workers: 1, rounds: 1, timeoutMs: 5000,
  });
  const standardPrompt = workerPrompt(prompts);
  assert.equal(fileBlocks(standardPrompt), 8);
  assert.match(standardPrompt, /auth\.js/);
  assert.equal(standard.report.ranking.limit, 8);

  prompts.length = 0;
  const expanded = await swarmSearch({
    query: 'where is JWT validated?', mode: 'files', paths: [dir], provider: 'fake1777',
    workers: 1, rounds: 1, topN: 16, timeoutMs: 5000,
  });
  const expandedPrompt = workerPrompt(prompts);
  assert.equal(fileBlocks(expandedPrompt), 16);
  assert.match(expandedPrompt, /auth\.js/);
  assert.equal(expanded.report.ranking.limit, 16);
});

test('FAILS_ON_OLD 1777: repeated file fragments become a short path:line reference', async t => {
  const repeated = 'const DUPLICATE_CONTEXT_1777 = true;\nexport default DUPLICATE_CONTEXT_1777;\n'.repeat(4);
  const files = { 'a.js': repeated, 'b.js': repeated };
  for (let i = 1; i <= 5; i++) files[`other-${i}.js`] = `export const other${i} = ${i};\n`;
  const dir = await fixture(t, files);
  const prompts = [];
  installFake(t, prompts);

  await swarmSearch({
    query: 'find duplicate context', mode: 'files', paths: [dir], provider: 'fake1777',
    workers: 1, rounds: 1, rank: 'off', timeoutMs: 5000,
  });
  const prompt = workerPrompt(prompts);
  assert.equal(prompt.match(/DUPLICATE_CONTEXT_1777/g)?.length, 8, 'only the canonical fragment carries the repeated text');
  assert.match(prompt, /same content as [ab]\.js:1-\d+/);
  assert.match(prompt, /===== FILE: b\.js =====/);
});
