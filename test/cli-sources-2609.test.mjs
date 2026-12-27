// #2609: адреса, которые открыл CLI-движок, доходят до ответа; незнание — не «источников нет».
// Настоящая команда `run`, вместо движка — скрипт, который проигрывает записанный вывод.
// claude-*: запись живого claude 2.1.304. codex-web: codex 0.167 с локальным сервером вместо модели
// (arcodex в день записи отвечал обрывом, он записан в arcodex-web-down).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers.mjs';

const cli = fileURLToPath(new URL('../bin/swarm-search.mjs', import.meta.url));
const recording = async (name) => (await readFile(new URL(`./fixtures/${name}-2609.jsonl`, import.meta.url), 'utf8'))
  .trim().split('\n').map(JSON.parse);
const RELEASES = 'https://nodejs.org/en/about/releases/';
const PREVIOUS = 'https://nodejs.org/en/about/previous-releases';
const INVENTED = 'https://nodejs.org/en/blog/invented-page';

// Синтезатор ведёт себя как модель по промпту: отчёт [no-retrieval] не цитирует.
const ENGINE = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const { events, text, links, exitCode, log } = JSON.parse(fs.readFileSync(process.env.ENGINE_FIXTURE, 'utf8'));
const name = process.argv[1].split('/').at(-1);
const flat = args.join('\\n') + (name === 'claude' || name === 'codex' ? fs.readFileSync(0, 'utf8') : '');
const worker = flat.includes('You are one worker');
const planner = flat.includes('You split a research question');
if (!worker && !planner) fs.writeFileSync(log, flat);
const answer = worker ? text : planner ? '["Node.js LTS"]' : /### Worker \\d+ .*\\[no-retrieval/.test(flat) ? 'NO ANSWER'
  : links.map((_, i) => 'Fact [' + (i + 1) + '].').join('\\n') + '\\n\\n## Sources\\n' + links.map((url, i) => (i + 1) + '. ' + url).join('\\n');
const print = value => fs.writeSync(1, value + '\\n');
if (name === 'claude') {
  const stream = args[args.indexOf('--output-format') + 1] === 'stream-json';
  const result = { ...(events.findLast(e => e.type === 'result') ?? { type: 'result', is_error: false, usage: {} }), result: answer };
  if (stream && worker) for (const event of events) if (event.type !== 'result') print(JSON.stringify(event));
  print(JSON.stringify(result));
} else if (name === 'agy') {
  print(JSON.stringify({ status: 'SUCCESS', response: answer }));
} else {
  if (args.includes('--json')) for (const event of events) print(JSON.stringify(event));
  if (exitCode) { fs.writeSync(2, 'Reading additional input from stdin...\\n'); process.exit(exitCode); }
  fs.writeFileSync(args[args.indexOf('-o') + 1], answer);
}
`;

async function run(t, engine, fixture) {
  const dir = await tempDir(t);
  const log = join(dir, 'synthesis.txt');
  await writeFile(join(dir, engine), `#!${process.execPath}\n${ENGINE}`, { mode: 0o755 });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  await writeFile(join(dir, 'fixture.json'), JSON.stringify({ events: [], links: [], log, ...fixture }));
  // Страницы из записей в тесте не загружаем.
  await writeFile(join(dir, 'offline.mjs'), "import dns from 'node:dns';\ndns.promises.lookup = async () => { throw new Error('offline'); };\n");
  const { stdout, stderr, code } = await new Promise((resolve) => execFile(process.execPath, ['--import', join(dir, 'offline.mjs'), cli, 'run',
    'What is the latest stable Node.js LTS version?', '--mode', 'web', '--workers', '1', '--rounds', '1',
    '--provider', `${engine}-cli`, '--json'], {
    timeout: 20_000, env: { PATH: dir, HOME: dir, TMPDIR: dir, ENGINE_FIXTURE: join(dir, 'fixture.json') },
  }, (error, out, err) => resolve({ stdout: out, stderr: err, code: error?.code ?? 0 })));
  if (code) return { code, stderr };
  const { markdown, report } = JSON.parse(stdout);
  return { code, stderr, markdown, report, worker: report.workers[0], prompt: await readFile(log, 'utf8').catch(() => '') };
}

test('2609: pages opened by claude reach the answer', async (t) => {
  const events = await recording('claude-web');
  const { markdown, worker, prompt } = await run(t, 'claude', { events, text: events.at(-1).result, links: [RELEASES] });
  assert.doesNotMatch(markdown, /No answer/);
  assert.match(markdown, new RegExp(`1\\. ${RELEASES}`));
  assert.match(markdown, /no-retrieval: 0\/1 \(0%\)/);
  assert.equal(worker.retrieval, undefined);
  assert.ok(worker.retrievedSources > 0);
  // Страница открыта, но в тексте модели её нет: адрес добавлен из журнала.
  assert.ok(worker.sources.some(({ url }) => url === 'https://github.com/nodejs/Release'));
  assert.match(prompt, /https:\/\/github\.com\/nodejs\/Release\b/);
});

test('2609: an address claude never opened is not confirmed next to a real one', async (t) => {
  const events = await recording('claude-web');
  const text = `## Findings\n- Node.js 26 is LTS (${RELEASES})\n- Invented claim (${INVENTED})\n\n## Uncertain\n- none`;
  const { markdown, report, worker, prompt } = await run(t, 'claude', { events, text, links: [RELEASES, INVENTED] });
  assert.deepEqual(worker.unopenedUrls, [INVENTED]);
  assert.match(prompt, new RegExp(`never found or opened:\\n- ${INVENTED}`));
  assert.match(markdown, new RegExp(`2\\. ${INVENTED} — \\*\\*source not found in worker reports\\*\\*`));
  assert.doesNotMatch(markdown, new RegExp(`1\\. ${RELEASES} — \\*\\*source not found`));
  assert.equal(report.sourceCheck.verified, 0);
});

test('2609: pages that failed to open are not sources, and the answer says why the search did not run', async (t) => {
  const events = await recording('claude-web-failed');
  const failed = 'https://nodejs.org/en/no-such-page-xyz';
  const { markdown, worker } = await run(t, 'claude', { events, text: `## Findings\n- Node.js 26 is LTS (${failed})\n\n## Uncertain\n- none`, links: [failed] });
  assert.equal(worker.retrievedSources, 0);
  assert.match(markdown, /^No answer.*\nSearch did not run: claude-cli: search calls failed \(WebFetch: network_error, WebFetch: http_error \(HTTP 404\)\)/);
});

for (const [engine, events] of [
  ['claude', [{ type: 'assistant', message: { content: [{ type: 'text', text: 'From memory.' }] } }]],
  ['arcodex', [{ type: 'turn.started' }, { type: 'turn.completed', usage: {} }]],
]) {
  test(`2609: ${engine} that never searched is still no-retrieval, with the reason`, async (t) => {
    const { markdown, worker } = await run(t, engine, { events, text: `## Findings\n- Node.js 26 is LTS (${INVENTED})\n\n## Uncertain\n- none`, links: [INVENTED] });
    assert.equal(worker.retrieval, 'no-retrieval');
    assert.match(markdown, /no-retrieval: 1\/1 \(100%\)/);
    assert.match(markdown, new RegExp(`^No answer.*\\nSearch did not run: ${engine}-cli: the engine did not call its search tool`));
  });
}

for (const engine of ['arcodex', 'codex']) {
  test(`2609: ${engine} reports opened addresses without the outcome: unknown, not "no sources"`, async (t) => {
    const events = await recording('codex-web');
    const { markdown, worker, prompt } = await run(t, engine, { events, text: `## Findings\n- Node.js 26 is LTS (${PREVIOUS})\n\n## Uncertain\n- none`, links: [PREVIOUS] });
    assert.doesNotMatch(markdown, /No answer/);
    assert.match(markdown, new RegExp(`1\\. ${PREVIOUS}`));
    assert.match(markdown, /no-retrieval: 0\/1 \(0%\) · retrieval unknown: 1\/1/);
    assert.equal(worker.retrieval, 'unknown');
    assert.equal(worker.retrievedSources, 0, 'an opened page without an outcome is not confirmed');
    assert.match(prompt, /### Worker 1 .*\[retrieval unknown/);
  });
}

test('2609: "I do not know" from a provider without a search log is not "no sources"', async (t) => {
  const { markdown, worker, prompt } = await run(t, 'agy', { text: 'I do not know which version is the latest.', links: [PREVIOUS] });
  assert.equal(worker.retrieval, 'unknown');
  assert.doesNotMatch(prompt, /### Worker 1 .*no sources/);
  assert.match(markdown, /no-retrieval: 0\/1 \(0%\)/);
  assert.doesNotMatch(markdown, /Search did not run/);
});

test('2609: arcodex failure keeps its reason when errors arrive as events', async (t) => {
  const { code, stderr } = await run(t, 'arcodex', { events: await recording('arcodex-web-down'), text: '', exitCode: 1 });
  assert.equal(code, 1);
  assert.match(stderr, /Search did not run: arcodex-cli: http_error \(HTTP 503\)/);
});
