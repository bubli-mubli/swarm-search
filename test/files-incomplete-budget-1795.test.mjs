import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { swarmSearch } from '../src/swarm.mjs';
import { PROVIDERS, byId } from '../src/providers/index.mjs';
import { ProviderError } from '../src/providers/base.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'swarm-1795-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (let i = 0; i < 12; i++) {
    const name = `file-${String(i).padStart(2, '0')}.js`;
    await writeFile(join(dir, name), `export const value${i} = ${i};\n`);
  }
  return dir;
}

function installFake(t, prompts) {
  for (const provider of PROVIDERS) t.mock.method(provider, 'detect', () => false);
  byId.fake1795 = {
    id: 'fake1795',
    family: 'fake',
    kind: 'api',
    defaultModel: 'fixture',
    detect: () => true,
    async complete({ system, prompt }) {
      if (system.startsWith('You are one worker')) {
        return { text: `## Findings\n- value found (file-00.js:1) ${'x'.repeat(2400)}\n## Not found\n- none` };
      }
      prompts.push(prompt);
      if (prompts.length === 1) {
        throw new ProviderError('fixture: HTTP 402 weight_exceeds_budget', { status: 402 });
      }
      return { text: 'Value 0 is exported [1].\n## Sources\n1. file-00.js:1' };
    },
  };
  t.after(() => delete byId.fake1795);
}

test('FAILS_ON_OLD 1795: files synthesis retries once with a smaller input and reports partial coverage', async t => {
  const dir = await fixture(t);
  const prompts = [];
  installFake(t, prompts);

  const { markdown, report } = await swarmSearch({
    query: 'Где экспортируется value?', mode: 'files', paths: [dir], provider: 'fake1795',
    workers: 1, rounds: 1, rank: 'off', filesResults: 3, timeoutMs: 5000,
  });

  assert.equal(prompts.length, 2, 'budget failure gets exactly one synthesis retry');
  assert.ok(prompts[1].length < prompts[0].length, 'retry uses a smaller synthesis input');
  assert.match(markdown, /НЕПОЛНЫЙ ОТВЕТ: обработано 3 из 12 файлов, причина: .*бюджет/);
  assert.equal(report.incomplete, true);
  assert.equal(report.status, 'partial');
  assert.equal(report.filesProcessed, 3);
  assert.equal(report.filesTotal, 12);
  assert.equal(report.incompleteReason, 'synthesis_input_budget');
  assert.equal(report.synthesisRetry.attempted, true);
  assert.equal(report.synthesisRetry.ok, true);
  assert.equal(report.synthesisFailure, undefined);
});
