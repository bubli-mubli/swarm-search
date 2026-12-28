import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PROVIDERS } from '../src/providers/index.mjs';
import { DEFAULTS } from '../src/swarm.mjs';

export function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

// Все package.json, которые node найдёт, поднимаясь от каталога к корню.
export function packageConfigsAbove(dir) {
  const found = existsSync(join(dir, 'package.json')) ? [join(dir, 'package.json')] : [];
  return dirname(dir) === dir ? found : [...found, ...packageConfigsAbove(dirname(dir))];
}

// Заглушки CLI лежат вне репозитория: node ищет package.json вверх по дереву, а песочница macOS чужой файл не отдаёт.
// Каталог выбран при загрузке: тесты меняют TMPDIR, и он сам может указывать внутрь репозитория.
const scratch = [tmpdir(), '/tmp'].map(dir => realpathSync(dir)).find(dir => !packageConfigsAbove(dir).length);

export async function tempDir(t) {
  if (!scratch) throw new Error('tests need a temporary directory with no package.json above it: set TMPDIR');
  const dir = await mkdtemp(join(scratch, 'swarm-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Кладёт в пустой PATH исполняемый node-скрипт `name`; в body доступен массив args.
export async function installBinary(t, name, body) {
  const dir = await tempDir(t);
  await writeFile(join(dir, name), `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
${body}
`, { mode: 0o755 });
  setEnv(t, { PATH: dir, TMPDIR: dir });
  return dir;
}

// Подменяет detect() у всех провайдеров: доступны только перечисленные id.
export function mockAvailable(t, ids) {
  const backoff = DEFAULTS.retryBackoffMs;
  setEnv(t, { SWARM_PROVIDER: undefined });
  for (const provider of PROVIDERS) t.mock.method(provider, 'detect', () => ids.includes(provider.id));
  DEFAULTS.retryBackoffMs = 1;
  t.after(() => { DEFAULTS.retryBackoffMs = backoff; });
}
