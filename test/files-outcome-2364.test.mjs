// №2364: пустой поиск по коду виден как пустой, а пути из списка точно доходят до воркеров.
// Всё идёт через рабочие входы (bin run и bin mcp по stdio); подменён только провайдер, сети нет.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const MARKER = 'TARGET_2364';

// reply — ответ воркера: found | nothing | blank | crash | mixed (пусто только по шарду с BLANK_2364); воркер «находит» только шард с MARKER.
const preload = (reply) => `data:text/javascript,${encodeURIComponent(`
  const { byId, PROVIDERS } = await import(${JSON.stringify(new URL('../src/providers/index.mjs', import.meta.url).href)});
  for (const p of PROVIDERS) p.detect = () => false;
  globalThis.fetch = async () => { throw new Error('unexpected network'); };
  byId.fixture2364 = { id: 'fixture2364', defaultModel: 'stub', async complete({ system, prompt }) {
    if (!system.startsWith('You are one worker')) {
      process.stderr.write('SYNTH_CALLED\\n');
      return { text: 'Found it [1].\\n## Sources\\n1. target.mjs:1' };
    }
    for (const [, name] of prompt.matchAll(/^===== FILE: (.+) =====$/gm)) process.stderr.write('SENT ' + name + '\\n');
    const reply = ${JSON.stringify(reply)};
    if (reply === 'crash') throw new Error('fixture worker crashed');
    if (reply === 'blank') return { text: ' \\n\\t ' };
    if (reply === 'mixed') return { text: prompt.includes('BLANK_2364') ? '' : 'NOTHING RELEVANT.' };
    if (reply === 'nothing' || !prompt.includes('${MARKER}')) return { text: 'NOTHING RELEVANT.' };
    return { text: '## Findings\\n- marker is here (target.mjs:1)\\n## Not found\\n- none' };
  } };`)}`;

async function run(args, reply, input) {
  const child = spawn(process.execPath, ['--import', preload(reply), 'bin/swarm-search.mjs', ...args], { cwd: root });
  let stdout = '', stderr = '';
  // MCP-сервер завершается по закрытию stdin, поэтому закрываем его только после ответа.
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; if (input && stdout.endsWith('\n')) child.stdin.end(); });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  if (input) child.stdin.write(input); else child.stdin.end();
  const [code] = await once(child, 'close');
  return { code, stdout, stderr, sent: [...stderr.matchAll(/^SENT (.+)$/gm)].map(m => m[1]) };
}

const cli = (paths, reply, ...extra) => run(['run', 'where is the marker?', '--mode', 'files', '--paths', paths.join(','),
  '--provider', 'fixture2364', '--rounds', '1', ...extra], reply);

async function mcp(paths, reply) {
  const { stdout, code, sent } = await run(['mcp'], reply, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'swarm_search', arguments: { query: 'where is the marker?', mode: 'files', paths, provider: 'fixture2364', rounds: 1 } } }) + '\n');
  assert.equal(code, 0);
  return { ...JSON.parse(stdout).result, sent };
}

// Каталог с целью и шумом: при top-n 8 цель без слов вопроса в выборку не попадает.
async function corpus(t, noise = 0) {
  const dir = await tempDir(t);
  await mkdir(join(dir, 'src'));
  await mkdir(join(dir, 'lib'));
  await writeFile(join(dir, 'src', 'target.mjs'), `const ${MARKER} = 1;\n`);
  await writeFile(join(dir, 'lib', 'other.mjs'), 'export const other = 2;\n');
  for (let i = 0; i < noise; i++) await writeFile(join(dir, 'src', `a-marker-${i}.mjs`), `// where is the marker ${i}\n`);
  return { dir, src: join(dir, 'src'), lib: join(dir, 'lib'), target: join(dir, 'src', 'target.mjs'), missing: join(dir, 'no-such.mjs') };
}

const first = text => text.split('\n')[0];

test('2364: found — one path works as before and is marked found', async t => {
  const { src } = await corpus(t);
  const { code, stdout } = await cli([src], 'found', '--json');
  const { markdown, report } = JSON.parse(stdout);
  assert.equal(code, 0);
  assert.equal(first(markdown).startsWith('Found it'), true, first(markdown));
  assert.doesNotMatch(markdown, /outcome:/);
  assert.equal(report.search?.outcome, 'found');
  assert.equal(report.search.reason, null);
  assert.deepEqual(report.search.paths, [{ path: src, status: 'ok', files: 1 }]);
  assert.deepEqual(report.search.files, ['target.mjs']);
});

test('2364: empty — the first line says where and how many files were read', async t => {
  const { src } = await corpus(t, 12);
  const { code, stdout, stderr } = await cli([src], 'nothing', '--json');
  const { markdown, report } = JSON.parse(stdout);
  assert.equal(code, 0, 'a completed search without matches keeps exit 0');
  assert.match(first(markdown), /^No answer — SEARCHED, NOTHING FOUND: /);
  assert.match(first(markdown), /read 8 of 13 files/);
  assert.ok(first(markdown).includes(src), first(markdown));
  assert.match(markdown.trimEnd().split('\n').at(-1), /outcome: empty/, 'the tail shows it too: agent-hq keeps only the last 4000 chars');
  assert.match(markdown, /INCOMPLETE ANSWER: processed 8 of 13 files/, 'both counters agree');
  assert.equal(report.search?.outcome, 'empty');
  assert.equal(report.search.reason, 'nothing_relevant');
  assert.equal(report.search.filesViewed, 8);
  assert.equal(report.search.filesTotal, 13);
  assert.doesNotMatch(stderr, /SYNTH_CALLED/, 'nothing to synthesize');

  const result = await mcp([src], 'nothing');
  assert.notEqual(result.isError, true);
  assert.match(first(result.content[0].text), /^No answer — SEARCHED, NOTHING FOUND: /);
  assert.equal(result.structuredContent.search.outcome, 'empty');
});

test('2364: failed — whitespace-only worker answers are not a search', async t => {
  const { src } = await corpus(t);
  const { code, stdout, stderr } = await cli([src], 'blank', '--json');
  const { markdown, report } = JSON.parse(stdout);
  assert.match(first(markdown), /^No answer — SEARCH DID NOT RUN: /);
  assert.equal(report.search?.outcome, 'failed');
  assert.equal(report.search.reason, 'workers_empty');
  assert.equal(report.search.filesViewed, 0);
  assert.equal(code, 1);
  assert.match(stderr.trimEnd().split('\n').at(-1), /SEARCH DID NOT RUN/);
  assert.doesNotMatch(stderr, /SYNTH_CALLED/);

  const result = await mcp([src], 'blank');
  assert.equal(result.isError, true);
  assert.match(first(result.content[0].text), /^No answer — SEARCH DID NOT RUN: /);
  assert.equal(result.structuredContent.search.outcome, 'failed');
});

test('2364: failed — crashed workers', async t => {
  const { src } = await corpus(t);
  const { code, stdout, stderr } = await cli([src], 'crash', '--json');
  assert.equal(code, 1);
  assert.equal(stdout, '', 'contract 1537: no stdout on interruption');
  assert.match(stderr, /^swarm-search: No answer — SEARCH DID NOT RUN: .*workers failed: 1\/1$/m);
  assert.match(stderr, /fixture worker crashed/);
  assert.equal(JSON.parse(stderr.trimEnd().split('\n').at(-1)).search.reason, 'workers_failed');

  const result = await mcp([src], 'crash');
  assert.equal(result.isError, true);
  assert.match(first(result.content[0].text), /SEARCH DID NOT RUN/);
  assert.equal(result._meta?.search.outcome, 'failed');
});

test('2364: failed — the only path does not exist', async t => {
  const { missing } = await corpus(t);
  const { code, stderr, sent } = await cli([missing], 'found', '--json');
  assert.equal(code, 1);
  assert.deepEqual(sent, []);
  const line = stderr.split('\n').find(l => l.startsWith('swarm-search: '));
  assert.match(line, /SEARCH DID NOT RUN/);
  assert.ok(line.includes(missing), line);
  const { search } = JSON.parse(stderr.trimEnd().split('\n').at(-1));
  assert.equal(search.reason, 'paths_not_found');
  assert.deepEqual(search.paths, [{ path: missing, status: 'not_found', files: 0 }]);

  const result = await mcp([missing], 'found');
  assert.equal(result.isError, true);
  assert.ok(first(result.content[0].text).includes(missing));
  assert.equal(result._meta?.search.reason, 'paths_not_found');
});

test('2364: two paths — both are scanned, also as a repeated flag and with a space after the comma', async t => {
  const { src, lib } = await corpus(t);
  for (const args of [[[src, lib]], [[src, ` ${lib}`]], [[src], '--paths', lib]]) {
    const [paths, ...extra] = args;
    const { code, stdout, sent } = await cli(paths, 'found', '--json', ...extra);
    assert.equal(code, 0);
    assert.deepEqual(sent.sort(), ['other.mjs', 'target.mjs']);
    assert.deepEqual(JSON.parse(stdout).report.search?.paths.map(p => [p.path, p.status]), [[src, 'ok'], [lib, 'ok']]);
  }
});

test('2364: one of two paths is missing — it is named, the other is processed', async t => {
  const { src, missing } = await corpus(t);
  const { code, stdout, sent } = await cli([missing, src], 'found', '--json');
  const { markdown, report } = JSON.parse(stdout);
  assert.equal(code, 0);
  assert.deepEqual(sent, ['target.mjs']);
  assert.ok(first(markdown).includes(missing), first(markdown));
  assert.match(markdown, /^Found it/m);
  assert.equal(report.search?.outcome, 'found');
  assert.deepEqual(report.search.paths, [{ path: missing, status: 'not_found', files: 0 }, { path: src, status: 'ok', files: 1 }]);
  assert.ok((await mcp([missing, src], 'found')).content[0].text.includes(missing));
});

test('2364: a file named in paths reaches the workers on top of the top-n selection', async t => {
  const { src, target } = await corpus(t, 12);
  const plain = await cli([src], 'found', '--json');
  assert.ok(!plain.sent.includes('target.mjs'), 'the fixture must rank the target out');
  for (const extra of [[], ['--rank', 'off']]) {
    const { sent, stdout } = await cli([src, target], 'found', '--json', ...extra);
    assert.equal(sent.filter(name => name === 'target.mjs').length, 1);
    assert.equal(sent.length, 9, '8 ranked files plus the named one');
    const { report } = JSON.parse(stdout);
    assert.ok(report.search?.files.includes('target.mjs'));
    assert.equal(report.search.outcome, 'found');
  }
  assert.ok((await mcp([src, target], 'found')).structuredContent.search.files.includes('target.mjs'));
});

test('2364: a secret and a binary named in paths are reported, not silently dropped', async t => {
  const { dir, src } = await corpus(t);
  const secret = join(dir, '.env');
  const binary = join(dir, 'blob.dat');
  await writeFile(secret, 'TOKEN=1\n');
  await writeFile(binary, 'a\0b');
  const { code, stdout, sent } = await cli([secret, binary, src], 'found', '--json');
  const { report, markdown } = JSON.parse(stdout);
  assert.equal(code, 0);
  assert.deepEqual(sent, ['target.mjs']);
  assert.deepEqual(report.search?.paths.map(p => p.status), ['secret', 'no_readable_files', 'ok']);
  assert.ok(first(markdown).includes(secret) && first(markdown).includes(binary), first(markdown));
});

test('2364: blank answers next to NOTHING RELEVANT do not count as viewed files', async t => {
  const { dir, src } = await corpus(t);
  await writeFile(join(dir, 'src', 'blank.mjs'), `// BLANK_2364 ${'x'.repeat(7900)}\n`);
  await writeFile(join(dir, 'src', 'big.mjs'), `// ${'y'.repeat(7900)}\n`);
  const { code, stdout } = await cli([src], 'mixed', '--json', '--workers', '3');
  const { report, markdown } = JSON.parse(stdout);
  assert.equal(code, 0);
  assert.equal(report.search?.outcome, 'empty');
  assert.ok(report.search.filesViewed < report.search.filesTotal, first(markdown));
  assert.match(first(markdown), /workers failed: 1\/\d$/);
});
