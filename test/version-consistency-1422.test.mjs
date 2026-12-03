import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function readJson(path) {
  return JSON.parse(readFileSync(join(root, path), 'utf8'));
}

function assertManifestVersions(pkg, plugin, marketplace) {
  const listing = marketplace.plugins.find(entry => entry.name === plugin.name);
  assert.ok(listing, `marketplace.json must list ${plugin.name}`);
  assert.ok(typeof pkg.version === 'string' && pkg.version.trim(), 'package.json must declare a version');
  assert.equal(plugin.version, pkg.version, 'plugin.json version must match package.json');
  assert.equal(listing.version, pkg.version, 'marketplace.json version must match package.json');
}

test('version-consistency-1422: manifests match and CHANGELOG.md lists the release', () => {
  const pkg = readJson('package.json');
  assertManifestVersions(pkg, readJson('.claude-plugin/plugin.json'), readJson('.claude-plugin/marketplace.json'));

  const changelogPath = join(root, 'CHANGELOG.md');
  assert.ok(existsSync(changelogPath), 'CHANGELOG.md is missing');
  const changelog = readFileSync(changelogPath, 'utf8');
  const headings = [...changelog.matchAll(/^##[ \t]+(\S+)/gm)];
  assert.ok(headings.some(([, title]) => title === pkg.version || title === `[${pkg.version}]`),
    `CHANGELOG.md must have a release heading for ${pkg.version}`);
});

test('version-consistency-1422: rejects mismatched manifest fixtures', () => {
  const pkg = { version: '1.2.3' };
  const plugin = { name: 'swarm-search', version: pkg.version };
  const stalePlugin = { ...plugin, version: '1.2.2' };
  assert.throws(() => assertManifestVersions(pkg, stalePlugin, { plugins: [plugin] }),
    /plugin\.json version must match package\.json/);
  assert.throws(() => assertManifestVersions(pkg, plugin, { plugins: [stalePlugin] }),
    /marketplace\.json version must match package\.json/);
});

test('version-consistency-1422: npm pack includes the CLI and MCP entrypoints', t => {
  const npmHome = mkdtempSync(join(root, '.version-consistency-1422-'));
  t.after(() => rmSync(npmHome, { recursive: true, force: true }));
  const npmCli = process.env.npm_execpath;
  const [command, ...prefix] = npmCli ? [process.execPath, npmCli]
    : process.platform === 'win32' ? ['cmd.exe', '/d', '/c', 'npm'] : ['npm'];
  const output = execFileSync(command, [...prefix, 'pack', '--dry-run', '--json', '--ignore-scripts', '--offline'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH,
      HOME: npmHome,
      USERPROFILE: npmHome,
      npm_config_cache: join(npmHome, 'cache'),
      npm_config_globalconfig: join(npmHome, 'global.npmrc'),
      npm_config_update_notifier: 'false',
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    },
  });

  const [packed] = JSON.parse(output);
  assert.equal(packed.version, readJson('package.json').version, 'packed version must match package.json');
  const files = new Set(packed.files.map(file => file.path));
  for (const path of ['bin/swarm-search.mjs', '.mcp.json', 'src/mcp.mjs']) {
    assert.ok(files.has(path), `npm package must include ${path}`);
  }
});
