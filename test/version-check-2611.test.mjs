// #2611: код изменён без новой версии — ошибка, иначе claude plugin update отвечает «already at the latest version».
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = join(root, 'scripts/check-version.mjs');
// Свой конфиг git: ни хуки, ни подпись коммитов с машины разработчика на временный репозиторий не влияют.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
};

const check = (dir, extraEnv = {}) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, dir], { encoding: 'utf8', env: { ...env, ...extraEnv } });
  return { status, stdout, stderr };
};

async function repo(t) {
  const dir = await tempDir(t);
  const git = (...args) => {
    const { status, stdout, stderr } = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
    assert.equal(status, 0, stderr);
    return stdout.trim();
  };
  const write = async (files) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    }
  };
  const version = (v) => write({
    'package.json': { name: 'swarm-search', version: v },
    'package-lock.json': { version: v, packages: { '': { version: v } } },
    '.claude-plugin/plugin.json': { name: 'swarm-search', version: v },
    '.claude-plugin/marketplace.json': { plugins: [{ name: 'swarm-search', version: v }] },
  });
  const changelog = (...versions) => write({ 'CHANGELOG.md': `# Changelog\n\n${versions.map((v) => `## [${v}] - 2026-12-27\n\n- Change.\n`).join('\n')}` });
  const commit = (message = 'change') => { git('add', '-A'); git('commit', '-qm', message); };
  const landOnMain = () => git('update-ref', 'refs/remotes/origin/main', 'HEAD');

  git('init', '-q', '-b', 'main');
  await version('1.2.3');
  await changelog('1.2.3');
  await write({ 'src/a.mjs': 'export const a = 1;\n', 'README.md': 'readme\n', 'skills/s/SKILL.md': 'skill\n' });
  commit('base');
  landOnMain();
  git('checkout', '-qb', 'feature');
  return { dir, git, write, version, changelog, commit, landOnMain };
}

test('version-check-2611: changed code without a new version fails', async (t) => {
  const r = await repo(t);
  await r.write({ 'src/a.mjs': 'export const a = 2;\n' });
  const uncommitted = check(r.dir);
  assert.equal(uncommitted.status, 1, 'uncommitted edits count too');
  r.commit();
  const result = check(r.dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /code changed \(src\/a\.mjs\) but version 1\.2\.3 is not higher than 1\.2\.3/);
});

test('version-check-2611: skill texts, deleted code and unknown folders are behavior too', async (t) => {
  for (const change of [
    (r) => r.write({ 'skills/s/SKILL.md': 'new instructions\n' }),
    (r) => rm(join(r.dir, 'src/a.mjs')),
    (r) => r.write({ 'hooks/hooks.json': {} }),
  ]) {
    const r = await repo(t);
    await change(r);
    r.commit();
    assert.equal(check(r.dir).status, 1);
  }
});

test('version-check-2611: changed code with a new version and a CHANGELOG entry passes, also after the merge', async (t) => {
  const r = await repo(t);
  await r.write({ 'src/a.mjs': 'export const a = 2;\n' });
  await r.version('1.3.0');
  await r.changelog('1.3.0', '1.2.3');
  r.commit();
  const result = check(r.dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /version 1\.2\.3 -> 1\.3\.0/);
  r.landOnMain();
  assert.equal(check(r.dir).status, 0, 'main itself passes');
});

test('version-check-2611: a new version without a CHANGELOG entry, or with an empty one, fails', async (t) => {
  const r = await repo(t);
  await r.write({ 'src/a.mjs': 'export const a = 2;\n' });
  await r.version('1.3.0');
  r.commit();
  const missing = check(r.dir);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /CHANGELOG\.md has no "## \[1\.3\.0\]" entry/);
  await r.write({ 'CHANGELOG.md': '# Changelog\n\n## [1.3.0] - 2026-12-27\n\n## [1.2.3]\n\n- Change.\n' });
  const empty = check(r.dir);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /entry for 1\.3\.0 is empty/);
});

test('version-check-2611: a lowered version fails; 1.10.0 is higher than 1.9.0', async (t) => {
  const r = await repo(t);
  await r.write({ 'src/a.mjs': 'export const a = 2;\n' });
  for (const [version, status] of [['1.2.2', 1], ['1.9.0', 0]]) {
    await r.version(version);
    await r.changelog(version);
    assert.equal(check(r.dir).status, status, version);
  }
  r.commit();
  r.landOnMain();
  await r.write({ 'src/a.mjs': 'export const a = 3;\n' });
  await r.version('1.10.0');
  await r.changelog('1.10.0');
  assert.equal(check(r.dir).status, 0);
});

test('version-check-2611: a number already taken by origin/main fails', async (t) => {
  const r = await repo(t);
  const bump = async (code) => {
    await r.write({ 'src/a.mjs': code });
    await r.version('1.3.0');
    await r.changelog('1.3.0', '1.2.3');
    r.commit();
  };
  await bump('export const a = 2;\n');
  r.landOnMain();
  r.git('checkout', '-qb', 'neighbour', 'main');
  await bump('export const a = 3;\n');
  const result = check(r.dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not higher than 1\.3\.0 in origin\/main/);
});

test('version-check-2611: documents and tests alone need no version', async (t) => {
  const r = await repo(t);
  await r.write({ 'README.md': 'new readme\n', 'docs/a.md': 'doc\n', 'test/a.test.mjs': '// test\n' });
  r.commit();
  const result = check(r.dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no behavior changes/);
});

test('version-check-2611: a different version in any manifest fails', async (t) => {
  const listing = (version) => ({ plugins: [{ name: 'swarm-search', version }] });
  for (const [path, content] of [
    ['package.json', { version: '1.2.4' }],
    ['package-lock.json', { version: '1.2.4', packages: { '': { version: '1.2.3' } } }],
    ['package-lock.json', { version: '1.2.3', packages: { '': { version: '1.2.4' } } }],
    ['.claude-plugin/plugin.json', { name: 'swarm-search', version: '1.2.4' }],
    ['.claude-plugin/marketplace.json', listing('1.2.4')],
    ['.claude-plugin/marketplace.json', { plugins: [] }],
  ]) {
    const r = await repo(t);
    await r.write({ [path]: content });
    const result = check(r.dir);
    assert.equal(result.status, 1, path);
    assert.match(result.stderr, /versions differ: package\.json /);
  }
});

test('version-check-2611: without origin/main, a common base or git the check says it did not compare', async (t) => {
  const r = await repo(t);
  r.git('checkout', '-q', '--orphan', 'unrelated');
  r.commit();
  const unrelated = check(r.dir);
  r.git('update-ref', '-d', 'refs/remotes/origin/main');
  const noMain = check(r.dir);
  const noGit = check(r.dir, { PATH: '' });
  await rm(join(r.dir, '.git'), { recursive: true });
  const noRepo = check(r.dir);
  for (const [name, result] of Object.entries({ unrelated, noMain, noGit, noRepo })) {
    assert.equal(result.status, 2, `${name}: ${result.stderr}`);
    assert.match(result.stderr, /COMPARISON WITH origin\/main NOT DONE/, name);
    assert.equal(result.stdout, '', name);
  }
});

test('version-check-2611: this repository passes its own check', () => {
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
});

test('version-check-2611: both READMEs describe update and rollback; npm test never runs the live check', async () => {
  for (const [file, heading] of [['README.md', '## How to update'], ['README.ru.md', '## Как обновить']]) {
    const section = (await readFile(join(root, file), 'utf8')).split(`${heading}\n`)[1]?.split(/^## /m)[0];
    assert.ok(section, `${file} must have "${heading}"`);
    assert.ok(section.includes('claude plugin marketplace update jumplego && claude plugin update swarm-search@jumplego'), file);
    assert.ok(section.includes('git -C ~/swarm-search checkout main && git -C ~/swarm-search pull --ff-only'), file);
    assert.ok(section.includes('claude plugin marketplace add ~/swarm-search-old'), file);
  }
  const { scripts } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(scripts['check:live'], 'node scripts/live-check.mjs');
  assert.doesNotMatch(scripts.test, /live|scripts\//);
});
