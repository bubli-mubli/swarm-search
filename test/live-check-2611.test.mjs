// #2611: живая проверка не должна принять за ответ пустоту, отказ или ответ без ссылок. Сам живой запуск — npm run check:live.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
    ['files', result('amber-1', { search: { outcome: 'found' }, synthesis: { provider: 'codex-cli' },
      providerAttempts: [{ provider: 'claude-cli', ok: false, error: 'exited with code 1', stderr: 'please run /login\n' }, { provider: 'codex-cli', ok: true }] }),
    /^answered by codex-cli instead of claude-cli\nclaude-cli failed: exited with code 1\nplease run \/login$/],
    ['files', result('It is defined there.', { search: { outcome: 'found' } }), /does not contain "amber-1"/],
  ]) assert.match(failure(kind, run, 'amber-1') ?? 'passed', reason);
});

// Окружение целиком подставное: движки, входы и ключи этой машины на итог не влияют.
async function runWithBrokenClaude(t, engines = {}) {
  const dir = await tempDir(t);
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const scripts = { claude: 'echo "Invalid API key: please run /login" >&2\nexit 1', ...engines };
  for (const [name, body] of Object.entries(scripts)) await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/live-check.mjs', import.meta.url))], {
    encoding: 'utf8', timeout: 60_000, env: { PATH: bin, HOME: dir, TMPDIR: dir, SWARM_RETRY_BACKOFF_MS: '1' },
  });
  assert.equal(status, 1, stderr);
  assert.equal(stdout, '');
  assert.match(stderr, /live-check: web FAILED [\s\S]*login[\s\S]*live-check: files FAILED [\s\S]*login/i);
  return stderr;
}

test('live-check-2611: a broken claude gives a nonzero exit and both reasons', { skip: process.platform === 'win32' }, async (t) => {
  await runWithBrokenClaude(t);
});

// Так тест падал на машине, где вход выполнен в codex: files отвечал он, а причина отказа claude пропадала.
test('live-check-2611: a broken claude keeps its reason when another engine answers files', { skip: process.platform === 'win32' }, async (t) => {
  const stderr = await runWithBrokenClaude(t, {
    codex: `while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done
while read -r line; do :; done
printf '## Findings\\n- releaseName is set there (release.mjs:2)\\n## Not found\\n- nothing\\n' > "$out"`,
  });
  assert.match(stderr, /files FAILED [^\n]*synthesis failed[^\n]*\nclaude-cli failed: /);
});
