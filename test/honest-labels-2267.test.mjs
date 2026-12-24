import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as dns } from 'node:dns';
import { swarmSearch } from '../src/swarm.mjs';
import { byId } from '../src/providers/index.mjs';
import { ProviderError } from '../src/providers/base.mjs';
import { mockAvailable } from './helpers.mjs';

const url = 'https://help.example/articles/limits';
const quoted = `## Findings\n- Limit (${url}) — Quote: "Ten messages"\n## Uncertain\n- none`;
const cited = `Limit [1].\n## Sources\n1. ${url}`;
const isWorker = ({ system }) => system.startsWith('You are one worker');

// Every case goes through swarmSearch, the entry point shared by CLI and MCP.
function fixture(t, { replies, synthesis = 'NO ANSWER', page }) {
  mockAvailable(t, []);
  const opened = [];
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  t.mock.method(globalThis, 'fetch', async (source) => {
    opened.push(source);
    if (!page) throw new Error('unexpected network');
    return page(source);
  });
  const id = 'honest-2267';
  byId[id] = {
    id, defaultModel: 'stub',
    async complete(request) {
      if (!isWorker(request)) {
        if (synthesis instanceof Error) throw synthesis;
        return { text: synthesis };
      }
      const reply = replies[Number(request.prompt.split('Your sub-question: ').at(-1))];
      return typeof reply === 'string' ? { text: reply } : reply;
    },
  };
  t.after(() => { delete byId[id]; });
  return { opened, run: () => swarmSearch({ query: 'What is the limit?', provider: id, workers: replies.length,
    angles: replies.map((_, i) => String(i)) }) };
}

const hollow = {
  'empty string': '',
  'whitespace only': ' \n\t ',
  'headings only': '## Findings\n\n## Uncertain\n',
  'bare bullets': '## Findings\n-\n\n## Uncertain\n-',
  'bold headings': '**Findings**\n\n**Uncertain**\n',
  'plain headings': 'Findings:\n\nUncertain: none',
  'decorated none': '## Findings\n- (none)\n## Uncertain\n- _None._',
  'no findings': '## Findings\n- No findings.\n## Uncertain\n- нет данных',
  'refusal': "I'm sorry, but I can't help with that.",
  'refusal with a request': 'Unfortunately, I cannot browse the web. Please provide the page text.',
  'refusal under Uncertain': `## Findings\n- none\n## Uncertain\n- I could not open the page (${url}), HTTP 403.`,
  'Russian refusal': 'К сожалению, я не могу помочь с этим запросом.',
  'empty code fence': '```\n```',
  'empty report with a search-result address': { text: '## Findings\n\n## Uncertain\n', sources: [{ url }] },
};
for (const [name, reply] of Object.entries(hollow)) {
  test(`2267.1: ${name} is a failed answer, not a useful one`, async (t) => {
    const { markdown, report } = await fixture(t, { replies: [reply] }).run();
    assert.match(markdown, /0 useful, 1 failed, incl\. 1 empty\)/);
    assert.match(markdown.split('\n')[0], /1\/1/);
    assert.equal(report.usage.usefulAnswers, 0);
    assert.equal(report.workers[0].sourceResult.status, 'ok_empty');
    assert.equal(report.sourceSummary.found, 0);
    assert.notEqual(report.workers[0].retrieval, 'no-retrieval');
  });
}

const substantive = ['42', 'Да.', 'No, 10 messages per 5 hours.', 'Findings: 10 messages.', url,
  'Users cannot access the model on the free plan.', 'Cannot search archived chats on the free plan.',
  'Web search is not available on the free plan.',
  'I could not open the page, but the search result says ten messages.',
  "I can't confirm the reported 40 messages per 3 hours.",
  'Не могу открыть страницу, но в выдаче указано десять сообщений.',
  '## Findings\n- none\n## Uncertain\n- Two official pages contradict each other on the limit.'];
for (const reply of substantive) {
  test(`2267.1: a short substantive answer stays useful: ${reply.replace(/\s+/g, ' ').slice(0, 60)}`, async (t) => {
    const { markdown, report } = await fixture(t, { replies: [reply] }).run();
    assert.match(markdown, /1 useful, 0 failed\)/);
    assert.equal(report.workers[0].sourceResult.status, 'ok');
  });
}

test("2267.1: Vera's case 1, four empty reports and a failed synthesis", async (t) => {
  const { markdown, report } = await fixture(t, {
    replies: Array(4).fill('## Findings\n-\n\n## Uncertain\n-'), synthesis: new ProviderError('agy failed'),
  }).run();
  assert.match(markdown, /workers: 4 \(caller; 0 useful, 4 failed, incl\. 4 empty\)/);
  assert.match(markdown.split('\n')[0], /workers failed: 4\/4/);
  assert.equal(report.usage.usefulAnswers, 0);
});
