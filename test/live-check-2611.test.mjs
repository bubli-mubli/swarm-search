// #2611: живая проверка не должна принять за ответ пустоту, отказ или ответ без ссылок. Сам живой запуск — npm run check:live.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { failure, sourceLinks } from '../scripts/live-check.mjs';
import { tempDir } from './helpers.mjs';

const LINKED = 'Node.js 24 [1].\n\n## Sources\n1. https://nodejs.org/en/about — VERIFIED=yes\n\n## Data gaps\n- https://gap.example/';
const result = (markdown, report = {}, rest = {}) => ({
  code: 0, signal: null, stderr: '',
  stdout: JSON.stringify({ markdown, report: { workers: [{ provider: 'claude-cli' }], synthesis: { provider: 'claude-cli' }, ...report } }),
  ...rest,
});

test('live-check-2611: a real answer passes', () => {
  assert.equal(failure('web', result(LINKED)), null);
  assert.deepEqual(sourceLinks(LINKED), ['https://nodejs.org/en/about']);
  assert.equal(failure('files', result('The value is amber-1.', { search: { outcome: 'found' } }), 'amber-1'), null);
});

test('live-check-2611: anything else is a failure with its reason', () => {
  for (const [kind, run, reason] of [
    ['web', result(''), /empty/],
    ['web', result('Node.js 24.\n\n## Data gaps\n- https://gap.example/'), /no links/],
    ['web', result(`No answer — workers failed: 0/1\n\n${LINKED}`), /No answer/],
    ['web', result(`Search did not run: claude-cli\n\n${LINKED}`), /Search did not run/],
    ['web', result(LINKED, { synthesisFailure: { reason: 'timeout' } }), /synthesis failed: timeout/],
    ['web', result(LINKED, { synthesis: { provider: 'anthropic' } }), /anthropic instead of claude-cli/],
    ['web', result(LINKED, {}, { stdout: 'oops' }), /no valid JSON/],
    ['web', result(LINKED, {}, { code: 1, stderr: '· planning\nswarm-search: not logged in\n' }), /^swarm-search: not logged in$/],
    ['web', result(LINKED, {}, { code: null, signal: 'SIGTERM' }), /stopped by SIGTERM/],
    ['files', result('amber-1', { search: { outcome: 'empty' } }), /outcome: empty/],
    ['files', result('It is defined there.', { search: { outcome: 'found' } }), /does not contain "amber-1"/],
  ]) assert.match(failure(kind, run, 'amber-1') ?? 'passed', reason);
});

test('live-check-2611: a broken claude gives a nonzero exit and both reasons', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, 'claude'), '#!/bin/sh\necho "Invalid API key: please run /login" >&2\nexit 1\n', { mode: 0o755 });
  const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/live-check.mjs', import.meta.url))], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, SWARM_RETRY_BACKOFF_MS: '1' },
  });
  assert.equal(status, 1, stderr);
  assert.equal(stdout, '');
  assert.match(stderr, /live-check: web FAILED [\s\S]*login[\s\S]*live-check: files FAILED [\s\S]*login/i);
});
