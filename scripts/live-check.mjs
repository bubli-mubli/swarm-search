#!/usr/bin/env node
// Живая проверка перед выпуском: настоящие веб- и files-запрос через claude-cli. В npm test не входит.
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/swarm-search.mjs', import.meta.url));
const PROVIDER = 'claude-cli';
// Внутри запроса у каждого вызова свой предел; этот — на случай, если зависнет сам CLI.
const LIMIT_MS = 10 * 60_000;
// Проверка идёт по подписке: без ключей ни swarm-search, ни сам claude не уйдут в платный API.
const API_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY'];

function runCli(args) {
  const env = { ...process.env };
  for (const key of API_KEYS) delete env[key];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'run', ...args, '--provider', PROVIDER, '--workers', '1', '--rounds', '1',
      '--language', 'en', '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: LIMIT_MS });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => resolve({ code: null, stdout, stderr: err.message }));
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

// Адреса из раздела Sources самого ответа: сырые отчёты воркеров ниже по тексту не считаются.
export function sourceLinks(markdown) {
  const section = markdown.split(/^## Sources[^\n]*$/m)[1]?.split(/^## /m)[0] ?? '';
  return [...new Set(section.match(/https?:\/\/[^\s)\]>]+/g) ?? [])];
}

// Почему отказал сам claude: в files вместо него мог ответить другой движок, и без этого причина терялась.
function providerFailures(report) {
  return (report.providerAttempts ?? []).filter(({ provider, ok }) => provider === PROVIDER && !ok)
    .map(({ error, stderr }) => `\n${PROVIDER} failed: ${error}${stderr ? `\n${stderr.trim()}` : ''}`).join('');
}

// Причина провала или null, если ответ настоящий.
export function failure(kind, { code, signal, stdout, stderr }, marker) {
  const log = stderr.split('\n').filter((line) => line.trim() && !line.startsWith('· ') && !line.startsWith('{')).join('\n');
  if (signal) return `the CLI was stopped by ${signal} (limit ${LIMIT_MS / 60_000} min)${log ? `\n${log}` : ''}`;
  if (code !== 0) return log || `the CLI exited with code ${code} and no message`;
  let answer;
  try { answer = JSON.parse(stdout); } catch { return 'the CLI printed no valid JSON'; }
  const reason = answerFailure(kind, answer, marker);
  return reason && reason + providerFailures(answer.report);
}

function answerFailure(kind, { markdown, report }, marker) {
  const firstLine = markdown?.trim().split('\n')[0];
  if (!firstLine) return 'the answer is empty';
  if (report.synthesisFailure) return `synthesis failed: ${report.synthesisFailure.reason}`;
  if (/^(No answer|Search did not run|Search ran but gave no sources)\b/.test(firstLine)) {
    return markdown.trim().split('\n').filter(Boolean).slice(0, 3).join('\n');
  }
  const others = [...report.workers, report.synthesis].map((call) => call.provider).filter((id) => id !== PROVIDER);
  if (others.length) return `answered by ${[...new Set(others)].join(', ')} instead of ${PROVIDER}`;
  if (kind === 'web' && !sourceLinks(markdown).length) return 'the answer has no links in Sources';
  if (kind === 'files' && report.search?.outcome !== 'found') return `files search outcome: ${report.search?.outcome}`;
  if (kind === 'files' && !markdown.includes(marker)) return `the answer does not contain "${marker}" from the file`;
  return null;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-live-check-'));
  // Случайное имя знает только файл: угадать ответ, не прочитав его, нельзя.
  const marker = `amber-${randomInt(100_000, 1_000_000)}`;
  writeFileSync(join(dir, 'release.mjs'), `// Release settings.\nexport const releaseName = '${marker}';\n`);
  const checks = [
    ['web', ['What is the latest stable Node.js LTS version?', '--mode', 'web']],
    ['files', ['What is the value of releaseName?', '--mode', 'files', '--paths', dir]],
  ];
  try {
    for (const [kind, args] of checks) {
      const started = Date.now();
      const result = await runCli(args);
      const reason = failure(kind, result, marker);
      const seconds = `${Math.round((Date.now() - started) / 1000)}s`;
      if (reason) {
        console.error(`live-check: ${kind} FAILED (${seconds}): ${reason}`);
        process.exitCode = 1;
        continue;
      }
      const { markdown } = JSON.parse(result.stdout);
      console.log(`live-check: ${kind} ok (${seconds}): ${markdown.trim().split('\n')[0]}`);
      if (kind === 'web') console.log(sourceLinks(markdown).map((url) => `  ${url}`).join('\n'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// realpath: запуск через симлинк иначе молча завершился бы успехом, ничего не проверив.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) await main();
