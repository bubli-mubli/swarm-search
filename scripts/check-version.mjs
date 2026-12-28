#!/usr/bin/env node
// Проверка перед мержем: код изменён — версия поднята, одинакова во всех манифестах и описана в CHANGELOG.
// Коды выхода: 0 — всё в порядке, 1 — нарушение, 2 — сравнить с origin/main не удалось.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN = 'refs/remotes/origin/main';
// Всё, что сюда не попало, считается поведением: новый каталог плагина (hooks/, agents/) не проскочит молча.
// Тексты в commands/ и skills/ — инструкции для Claude, а не документация.
const NOT_BEHAVIOR = [
  /^(test|tests|docs|reports|bench|eval|scripts|\.oss-scanner|\.github)\//,
  /^[^/]+\.md$/,
  /^(LICENSE|\.gitignore)$/,
];

const root = resolve(process.argv[2] || fileURLToPath(new URL('../', import.meta.url)));
const problems = [];

const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const readJson = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const parseVersion = (version) => /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '')?.slice(1).map(Number);

function isHigher(version, than) {
  const [a, b] = [parseVersion(version), parseVersion(than)];
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i] > b[i];
}

function checkManifests() {
  const lock = readJson('package-lock.json');
  const plugin = readJson('.claude-plugin/plugin.json');
  const listing = readJson('.claude-plugin/marketplace.json').plugins?.find((entry) => entry.name === plugin.name);
  const { version } = readJson('package.json');
  const versions = {
    'package.json': version,
    'package-lock.json': lock.version,
    'package-lock.json packages[""]': lock.packages?.['']?.version,
    '.claude-plugin/plugin.json': plugin.version,
    '.claude-plugin/marketplace.json': listing?.version,
  };
  if (new Set(Object.values(versions)).size > 1) {
    problems.push(`versions differ: ${Object.entries(versions).map(([file, v]) => `${file} ${v ?? 'none'}`).join(', ')}`);
  }
  if (!parseVersion(version)) problems.push(`package.json version must look like 1.2.3, got ${version ?? 'none'}`);
  return version;
}

function checkChangelog(version) {
  const sections = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').split(/^##[ \t]+/m).slice(1);
  const section = sections.find((text) => [version, `[${version}]`].includes(text.split(/\s/, 1)[0]));
  if (section === undefined) problems.push(`CHANGELOG.md has no "## [${version}]" entry`);
  else if (!section.split('\n').slice(1).join('').trim()) problems.push(`CHANGELOG.md entry for ${version} is empty`);
}

function compareWithMain(version) {
  let base, changed, baseVersion, mainVersion;
  try {
    // Каталог внутри чужого репозитория — не наш репозиторий: его история ни о чём не говорит.
    if (git('rev-parse', '--show-prefix').trim()) throw new Error(`${root} is not a git repository root`);
    git('rev-parse', '--verify', '--quiet', `${MAIN}^{commit}`);
  } catch (err) {
    return notCompared(err, 'git or origin/main is unavailable');
  }
  try {
    base = git('merge-base', 'HEAD', MAIN).trim();
    // Без имени второго коммита git сравнивает с рабочей копией: незакоммиченные правки тоже видны.
    changed = git('diff', '--name-only', '--no-renames', '-z', base).split('\0').filter(Boolean)
      .filter((path) => !NOT_BEHAVIOR.some((re) => re.test(path)));
    baseVersion = JSON.parse(git('show', `${base}:package.json`)).version;
    mainVersion = JSON.parse(git('show', `${MAIN}:package.json`)).version;
  } catch (err) {
    return notCompared(err, 'HEAD and origin/main have no readable common base');
  }
  if (!changed.length) return `no behavior changes since ${base.slice(0, 7)}`;
  if (!parseVersion(version)) return '';
  const files = `${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ` and ${changed.length - 5} more` : ''}`;
  // Соседняя ветка могла уже занять этот номер: после мержа claude plugin update снова увидел бы «latest».
  for (const [where, old] of [[`the common base ${base.slice(0, 7)}`, baseVersion], ['origin/main', mainVersion]]) {
    if (parseVersion(old) && !isHigher(version, old)) {
      problems.push(`code changed (${files}) but version ${version} is not higher than ${old} in ${where}: ` +
        'raise it in all manifests and describe the change in CHANGELOG.md');
      break;
    }
  }
  return `version ${baseVersion} -> ${version}, changed: ${files}`;
}

function notCompared(err, why) {
  const detail = String(err.stderr || err.message).trim().split('\n')[0];
  console.error(`check-version: COMPARISON WITH origin/main NOT DONE: ${why}${detail ? ` (${detail})` : ''}. ` +
    'Run "git fetch origin main" in a full clone and repeat.');
  process.exitCode = 2;
  return '';
}

try {
  const version = checkManifests();
  checkChangelog(version);
  const summary = compareWithMain(version);
  if (problems.length) {
    for (const problem of problems) console.error(`check-version: ${problem}`);
    process.exitCode = 1;
  } else if (!process.exitCode) console.log(`check-version: ok, ${version}; ${summary}`);
} catch (err) {
  console.error(`check-version: ${err.message}`);
  process.exitCode = 1;
}
