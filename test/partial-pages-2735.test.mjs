// #2735: неполный web-ответ начинается со страниц, которые нашли уцелевшие воркеры.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as dns } from 'node:dns';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { callTool, UNTRUSTED_NOTE } from '../src/mcp.mjs';
import { ProviderError } from '../src/providers/base.mjs';
import { byId } from '../src/providers/index.mjs';
import { swarmSearch } from '../src/swarm.mjs';
import { mockAvailable, tempDir } from './helpers.mjs';

const cli = fileURLToPath(new URL('../bin/swarm-search.mjs', import.meta.url));
const page = n => `https://fixture.example/2735/page-${n}`;
const PAGES = [1, 2, 3, 4, 5].map(page);
const FIVE = `## Findings\n${PAGES.map((url, i) => `- Находка номер ${i + 1} (${url}) — Quote: "passage ${i + 1}"`).join('\n')}\n## Uncertain\n- none`;
const isSynthesis = system => system.startsWith('You are the synthesizer');
const block = markdown => markdown.split('\n\n').slice(0, 2).join('\n\n');
const listed = markdown => block(markdown).split('\n').filter(line => line.startsWith('- '));

// Случай Веры 28.12 через настоящую команду `run`: agy — 429, arcodex — 503, claude отвечает только воркеру 2.
async function veraRun(t, text) {
  const dir = await tempDir(t);
  const bin = (name, body) => writeFile(join(dir, name), `#!${process.execPath}\nimport fs from 'node:fs';\n${body}`, { mode: 0o755 });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  await writeFile(join(dir, 'offline.mjs'), "import dns from 'node:dns';\ndns.promises.lookup = async () => { throw new Error('offline'); };\n");
  await bin('agy', `fs.writeSync(2, 'error: Individual quota reached.\\nAGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429}'); process.exit(3);`);
  // Запас повторов общий: остальные отказы ждут ответа воркера 2, чтобы исход не зависел от нагрузки.
  await bin('arcodex', `const input = process.argv.slice(2).join('\\n') + fs.readFileSync(0, 'utf8');
const fail = () => { fs.writeSync(2, 'unexpected status 503 Service Unavailable'); process.exit(1); };
if (!input.includes('You are one worker') || input.includes('Your sub-question: angle 2')) fail();
const started = Date.now();
setInterval(() => { if (fs.existsSync(process.env.TMPDIR + '/answered') || Date.now() - started > 10000) fail(); }, 20);`);
  await bin('claude', `const input = process.argv.slice(2).join('\\n') + fs.readFileSync(0, 'utf8');
const say = result => { fs.writeSync(1, JSON.stringify({ type: 'result', is_error: false, usage: {}, result }) + '\\n'); process.exit(0); };
if (input.includes('You split a research question')) say('["angle 1","angle 2","angle 3","angle 4","angle 5"]');
if (input.includes('You are one worker') && input.includes('Your sub-question: angle 2')) {
  fs.writeFileSync(process.env.TMPDIR + '/answered', '');
  say(${JSON.stringify(text)});
}
fs.writeSync(2, 'request timed out'); process.exit(1);`);
  return new Promise((resolve, reject) => execFile(process.execPath, ['--import', join(dir, 'offline.mjs'), cli, 'run',
    'Что известно?', '--mode', 'web', '--workers', '5'], {
    timeout: 25_000, env: { PATH: dir, HOME: dir, TMPDIR: dir, SWARM_PROVIDER: 'agy-cli', SWARM_RETRY_BACKOFF_MS: '1' },
  }, (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(stdout)));
}

// Воркеры отвечают текстами из replies по порядку углов, null — отказ; summary null — сводки нет.
function engine(t, replies, summary = null) {
  mockAvailable(t, ['claude-cli']);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline fixture'); });
  t.mock.method(byId['claude-cli'], 'complete', async ({ system, prompt }) => {
    const reply = isSynthesis(system) ? summary : replies[Number(/angle (\d+)/.exec(prompt)[1]) - 1];
    if (reply === null) throw new ProviderError('claude-cli: overloaded', { status: 503 });
    return typeof reply === 'string' ? { text: reply } : reply;
  });
  return { query: 'What is known?', provider: 'claude-cli', angles: replies.map((_, i) => `angle ${i + 1}`), workers: replies.length };
}

test('FAILS_ON_OLD 2735: one worker of five found five pages, no summary: the pages come first', { timeout: 30_000 }, async t => {
  const markdown = await veraRun(t, FIVE);
  assert.match(markdown, /^## Найденные страницы\n/);
  assert.deepEqual(listed(markdown), PAGES.map((url, i) => `- ${url} — Находка номер ${i + 1} — не проверено (no_fetch)`));
  const below = markdown.slice(block(markdown).length);
  assert.match(below, /^\n\nответа нет — частично, ответ неполный: ответили 1 из 5 воркеров, упали 4; сводки нет, /);
  for (const reason of [/agy-cli: rate_limit/, /arcodex-cli: http_error \(HTTP 503\)/, /claude-cli: timeout/]) {
    assert.match(below.trim().split('\n')[0], reason);
  }
});

test('FAILS_ON_OLD 2735: an incomplete answer without pages says so', { timeout: 30_000 }, async t => {
  const markdown = await veraRun(t, '## Findings\n- Ответ известен, адреса нет\n## Uncertain\n- none');
  assert.match(markdown, /^ответа нет — частично, .*\nНайденных страниц нет\.\n/);
  assert.doesNotMatch(markdown, /## Найденные страницы/);
});

test('FAILS_ON_OLD 2735: repeated addresses are shown once, with the phrase of the worker that gave one', async t => {
  const { markdown } = await swarmSearch(engine(t, [
    `## Findings\n- ${page(1)}\n- Second page (${page(2)})\n## Uncertain\n- none`,
    `## Findings\n- First page (${page(1)}/#part)\n- Second again (${page(2)})\n- Other query (${page(2)}?v=2)\n## Uncertain\n- none`,
    null,
  ]));
  assert.deepEqual(listed(markdown), [
    `- ${page(1)} — First page — unverified (no_fetch)`,
    `- ${page(2)} — Second page — unverified (no_fetch)`,
    `- ${page(2)}?v=2 — Other query — unverified (no_fetch)`,
  ]);
});

test('2735: only addresses the workers really returned, and no invented phrase', async t => {
  const wiki = 'https://fixture.example/wiki/Swarm_(search)';
  const { markdown } = await swarmSearch(engine(t, [
    { text: `## Findings\n- Found (${page(1)})\n- Invented (${page(2)})\n## Uncertain\n- status=unavailable (${page(3)})`,
      sources: [{ url: page(1), via: 'search' }, { url: page(4) }], retrieval: { state: 'reported' } },
    { text: `## Findings\n- From memory (${page(5)})\n## Uncertain\n- none`, sources: [], retrieval: { state: 'none', reason: 'not_called' } },
    `## Findings\n- [Bracket page](${wiki}).\n- Claim above\n  Source: ${page(6)}\n- Another claim (${page(7)})\n  ${page(8)}\n## Uncertain\n- none`,
    null,
  ]));
  assert.deepEqual(listed(markdown), [
    `- ${page(1)} — Found — unverified (no_fetch)`,
    `- ${page(4)} — unverified (no_fetch)`,
    `- ${wiki} — Bracket page. — unverified (no_fetch)`,
    `- ${page(6)} — Claim above — unverified (no_fetch)`,
    `- ${page(7)} — Another claim — unverified (no_fetch)`,
    `- ${page(8)} — unverified (no_fetch)`,
  ]);
});

test('2735: a page is called verified only when the code found the quote on it', async t => {
  const options = engine(t, [`## Findings\n- Real (${page(1)}) — Quote: "exact words"\n- Wrong (${page(2)}) — Quote: "missing words"\n## Uncertain\n- none`, null]);
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  t.mock.method(globalThis, 'fetch', async () => new Response(`Some exact words here. ${'text '.repeat(400)}`));
  const { markdown } = await swarmSearch(options);
  assert.deepEqual(listed(markdown), [
    `- ${page(1)} — Real — verified: the quote is on the page`,
    `- ${page(2)} — Wrong — unverified (quote_not_found)`,
  ]);
});

test('2735: with a summary the order is pages, the partial line, the summary', async t => {
  const { markdown } = await swarmSearch(engine(t, [`## Findings\n- Found (${page(1)})\n## Uncertain\n- none`, null],
    `Summary text [1].\n## Sources\n1. ${page(1)}`));
  assert.match(markdown, /^## Pages found\n.*\n\n- .*page-1 — Found — .*\n\nPartial, the answer is incomplete: 1 of 2 .*\n\n(?:Insufficient coverage .*\n\n)?Summary text \[1\]/);
});

test('2735: a complete answer is unchanged', async t => {
  const { markdown, report } = await swarmSearch(engine(t, [`## Findings\n- Found (${page(1)})\n## Uncertain\n- none`],
    `Summary text [1].\n## Sources\n1. ${page(1)}`));
  assert.equal(report.partial, undefined);
  assert.match(markdown, /^Summary text \[1\]/);
  assert.doesNotMatch(markdown, /Pages found|No pages were found/);
});

test('2735: in MCP the untrusted-data note stays above the text of the pages', async t => {
  const { query, provider, angles, workers } = engine(t, [`## Findings\n- Found (${page(1)})\n## Uncertain\n- none`, null]);
  const { content: [{ text }], structuredContent } = await callTool('swarm_search', { query, provider, angles, workers });
  assert.ok(text.startsWith(`${UNTRUSTED_NOTE}## Pages found\n`));
  assert.ok(text.indexOf(page(1)) < text.indexOf(structuredContent.partial.message));
});
