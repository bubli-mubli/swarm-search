import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byId } from '../src/providers/index.mjs';
import { callTool, TOOLS } from '../src/mcp.mjs';
import { swarmSearch } from '../src/swarm.mjs';

const ANGLES = Array.from({ length: 10 }, (_, index) => `Angle ${index + 1}`);

function installFake(t, plannerAngles = ANGLES.slice(0, 3)) {
  let workers = 0;
  byId.fake = {
    id: 'fake', family: 'fake', defaultModel: 'fake-model', detect: () => true,
    async complete({ system }) {
      if (system.startsWith('You split')) return { text: JSON.stringify(plannerAngles) };
      if (system.startsWith('You are one worker')) {
        workers += 1;
        return { text: '## Findings\n- Fact\n## Uncertain\n- none' };
      }
      if (system.startsWith('You audit')) return { text: '{"followups":[]}' };
      return { text: 'Answer [1].\n## Sources\n1. https://example.org/fact' };
    },
  };
  t.after(() => delete byId.fake);
  return () => workers;
}

test('budget modes: default is legacy auto and explicit modes cap workers and rounds', async t => {
  installFake(t);

  const legacy = await swarmSearch({ query: 'q', provider: 'fake' });
  assert.equal(legacy.report.workers.length, 3);
  assert.equal(legacy.report.rounds, 1);
  assert.match(legacy.markdown, /mode: web · workers: 3 \(auto;/);
  assert.equal(legacy.report.budget.mode, 'auto');

  const fast = await swarmSearch({ query: 'q', provider: 'fake', mode: 'fast', angles: ANGLES });
  const deep = await swarmSearch({ query: 'q', provider: 'fake', mode: 'deep', angles: ANGLES });
  const extended = await swarmSearch({ query: 'q', provider: 'fake', mode: 'extended', angles: ANGLES });

  assert.deepEqual(
    [fast, deep, extended].map(({ report }) => [report.budget.mode, report.budget.workers, report.budget.rounds]),
    [['fast', 1, 1], ['deep', 4, 2], ['extended', 8, 2]],
  );
  assert.deepEqual([fast, deep, extended].map(({ report }) => report.workers.length), [1, 4, 8]);
  assert.ok(fast.report.workers.length < deep.report.workers.length);
  assert.ok(deep.report.workers.length < extended.report.workers.length);
  assert.match(fast.markdown, /budget: fast \(1 worker, 1 round\)/);
  assert.match(deep.markdown, /budget: deep \(4 workers, 2 rounds\)/);
  assert.match(extended.markdown, /budget: extended \(8 workers, 2 rounds\)/);
});

test('budget argument is additive over the frozen MCP mode argument', async t => {
  installFake(t);
  const budget = TOOLS.find(tool => tool.name === 'swarm_search').inputSchema.properties.budget;
  assert.deepEqual(budget.enum, ['fast', 'deep', 'extended']);

  const result = await callTool('swarm_search', {
    query: 'q', provider: 'fake', budget: 'fast', angles: ANGLES,
  });
  assert.equal(result.structuredContent.budget.mode, 'fast');
  assert.equal(result.structuredContent.workers.length, 1);
});
