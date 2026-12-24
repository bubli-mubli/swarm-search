import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as dns } from 'node:dns';
import { swarmSearch } from '../src/swarm.mjs';
import { byId } from '../src/providers/index.mjs';
import { ProviderError } from '../src/providers/base.mjs';
import { mockAvailable, setEnv } from './helpers.mjs';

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

const html = (body, address = url) => {
  const response = new Response(body, { headers: { 'content-type': 'text/html' } });
  Object.defineProperty(response, 'url', { value: address });
  return response;
};
const probe = (source) => source.includes('/.swarm-search-missing-') && new Response('nothing here', { status: 404 });

async function check(t, page, reply = quoted) {
  const fx = fixture(t, { replies: [{ text: reply, sources: [{ url }] }], synthesis: cited,
    page: page && (source => probe(source) || page(source)) });
  return { ...await fx.run(), opened: fx.opened };
}

test('2267.2: a page that was opened and contains the quote is verified', async (t) => {
  const { markdown, report } = await check(t, () => html('<html><body><p>Ten messages</p></body></html>'));
  assert.match(markdown, /VERIFIED=yes/);
  assert.equal(report.sourceCheck.verified, 1);
});

test('2267.2: a redirect to the renamed article still counts as opening the page', async (t) => {
  const { report } = await check(t, () => html('<html><body><p>Ten messages</p></body></html>', `${url}-and-quotas`));
  assert.equal(report.sourceCheck.verified, 1);
});

for (const [name, page] of Object.entries({
  'HTTP 503': () => new Response('Ten messages', { status: 503 }),
  'network error': () => { throw new TypeError('fetch failed'); },
})) {
  test(`2267.2: ${name} does not verify the page`, async (t) => {
    const { markdown, report } = await check(t, page);
    assert.doesNotMatch(markdown, /VERIFIED\W*yes/i);
    assert.equal(report.sourceCheck.verified, 0);
  });
}

test('2267.2: a quote found only in the title of an unrendered page is not verified', async (t) => {
  const { markdown, report } = await check(t, () =>
    html('<html><head><title>Ten messages</title></head><body><div id="root"></div></body></html>'));
  assert.doesNotMatch(markdown, /VERIFIED\W*yes/i);
  assert.equal(report.workers[0].sourceVerification[0].reason, 'quote_not_found');
});

for (const address of ['https://help.example/', 'https://help.example/en', 'https://auth.example/log-in?next=limits']) {
  test(`2267.2: a page replaced by ${address} was not opened`, async (t) => {
    const { markdown, report } = await check(t, () => html('<html><body><p>Ten messages</p></body></html>', address));
    assert.doesNotMatch(markdown, /VERIFIED\W*yes/i);
    assert.equal(report.sourceCheck.verified, 0);
    assert.equal(report.workers[0].sourceVerification[0].reason, 'redirected_elsewhere');
  });
}

for (const claim of ['VERIFIED=yes', 'VERIFIED: yes', '**VERIFIED**=yes', 'VERIFIED = **yes**', 'VERIFIED=true']) {
  test(`2267.2: the model's own "${claim}" on a search-result address is dropped, even in raw reports`, async (t) => {
    const fx = fixture(t, { replies: [{ text: `## Findings\n- Limit (${url}) ${claim}`, sources: [{ url }] }],
      synthesis: new ProviderError('down') });
    const { markdown, report } = await fx.run();
    assert.doesNotMatch(markdown + report.workers[0].text, /VERIFIED\W*(?:yes|true)/i);
    assert.match(markdown, /VERIFIED=unverified \(no_fetch\)/);
    assert.deepEqual(fx.opened, []);
  });
}

// Auto selection with the real registry; only the model calls are replaced.
function sources(t, ids, { broken = [] } = {}) {
  mockAvailable(t, ids);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  t.mock.method(dns, 'lookup', async () => { throw new Error('offline'); });
  const workers = [];
  for (const id of ids) {
    t.mock.method(byId[id], 'complete', async (request) => {
      if (!isWorker(request)) return { text: 'NO ANSWER' };
      workers.push(id);
      if (broken.includes(id)) throw new ProviderError(`${id}: down`, { status: 503 });
      return { text: `- Limit is ten messages (${url})` };
    });
  }
  return workers;
}
const chain = ['arcodex-cli', 'agy-cli', 'claude-cli'];

for (const query of ['Приведи дословную цитату о лимите ChatGPT', 'Нужны точные фрагменты официальных страниц',
  'Открой страницу справки и скажи лимит', 'Give the exact quote about the limit', 'Read the page and report the limit',
  `What does ${url} say?`]) {
  test(`2267.3: a source that reads pages is chosen for: ${query}`, async (t) => {
    const workers = sources(t, chain);
    const { markdown, report } = await swarmSearch({ query, angles: ['a'] });
    assert.deepEqual(workers, ['agy-cli']);
    assert.deepEqual(report.pageReading, { required: true, status: 'ok', readers: ['agy-cli'], nonReaders: [] });
    assert.doesNotMatch(markdown, /не умеет открывать|cannot open pages/);
  });
}

for (const query of ['Какой лимит у ChatGPT?', 'What is the stock quote of ACME?', 'How to cite a source?']) {
  test(`2267.3: an ordinary question keeps the usual order: ${query}`, async (t) => {
    const workers = sources(t, chain);
    const { report } = await swarmSearch({ query, angles: ['a'] });
    assert.deepEqual(workers, ['arcodex-cli']);
    assert.equal(report.pageReading, undefined);
  });
}

test('2267.3: without a reading source the result says so', async (t) => {
  sources(t, ['arcodex-cli']);
  const { markdown, report } = await swarmSearch({ query: 'Приведи дословную цитату о лимите', angles: ['a'] });
  assert.match(markdown, /источника с чтением страниц нет.*arcodex-cli/u);
  assert.equal(report.pageReading.status, 'unavailable');
});

test('2267.3: an explicitly chosen source is kept and its limitation is stated', async (t) => {
  const workers = sources(t, ['openai', 'claude-cli']);
  const { markdown } = await swarmSearch({ query: 'Give a verbatim quote about the limit', provider: 'openai', angles: ['a'] });
  assert.deepEqual(workers, ['openai']);
  assert.match(markdown, /no selected source can open pages.*openai/);
});

test('2267.3: an explicit list gives every worker to its reading source', async (t) => {
  const workers = sources(t, ['openai', 'claude-cli']);
  await swarmSearch({ query: 'Give a verbatim quote', provider: 'openai,claude-cli', angles: ['a', 'b'] });
  assert.deepEqual(workers, ['claude-cli', 'claude-cli']);
});

test('2267.3: SWARM_PROVIDER is respected, nothing outside it is started', async (t) => {
  const workers = sources(t, ['openai', 'claude-cli']);
  setEnv(t, { SWARM_PROVIDER: 'openai' });
  await swarmSearch({ query: 'Give a verbatim quote', angles: ['a'] });
  assert.deepEqual(workers, ['openai']);
});

test('2267.3: auto selection finds a reading source outside the first slot', async (t) => {
  const workers = sources(t, ['codex-cli', 'agy-cli']);
  await swarmSearch({ query: 'Give a verbatim quote', angles: ['a'] });
  assert.deepEqual(workers, ['agy-cli']);
});

test('2267.3: a fallback to a search-only source after a reader failure is stated', async (t) => {
  const workers = sources(t, ['arcodex-cli', 'agy-cli'], { broken: ['agy-cli'] });
  const { markdown, report } = await swarmSearch({ query: 'Приведи дословную цитату', angles: ['a'] });
  assert.deepEqual(workers, ['agy-cli', 'arcodex-cli']);
  assert.match(markdown, /источник с чтением страниц не дал ответа.*arcodex-cli/u);
  assert.equal(report.pageReading.status, 'failed');
});
