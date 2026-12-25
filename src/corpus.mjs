// Режим files: собираем текстовые файлы по путям и режем на шарды для воркеров.
import { readdir, readFile, stat, realpath } from 'node:fs/promises';
import { join, relative, resolve, extname, basename, sep } from 'node:path';

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', '.output', '.nuxt', '.next', 'coverage',
  '.cache', '.turbo', 'vendor', '__pycache__', '.venv', 'venv', 'target', '.idea', '.vscode',
]);

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg', '.pdf', '.zip', '.gz', '.tar', '.7z', '.rar',
  '.mp3', '.mp4', '.mov', '.wav', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.lock', '.map', '.min.js',
  '.exe', '.dll', '.so', '.dylib', '.class', '.jar', '.pyc', '.wasm', '.sqlite', '.db',
]);

const MAX_FILE_BYTES = 400_000;

// Секреты не уходят воркерам ни при обходе каталога, ни при явном указании файла.
// Шаблоны .env.example/.sample/.template — не секреты.
const SECRET_NAME = new RegExp(
  [
    '^\\.env(?!\\.(?:example|sample|template)$)',
    '\\.(?:pem|key|p12|pfx|keystore|jks|tfstate|tfstate\\.backup)$',
    '^id_(?:rsa|dsa|ecdsa|ed25519)',
    '^(?:credentials(?:\\.json)?|\\.npmrc|\\.netrc|_netrc|\\.git-credentials|\\.pgpass|\\.pypirc|kubeconfig)$',
    '^secrets?\\.(?:json|ya?ml|toml|env|ini)$',
    'service-account.*\\.json$',
  ].join('|'),
  'i',
);
// Секреты, которые узнаются только по каталогу.
const SECRET_PATH = /(?:^|\/)(?:\.docker\/config\.json|\.kube\/config)$/i;

export function isSecretFile(path) {
  const p = String(path).split(sep).join('/');
  return SECRET_NAME.test(basename(p)) || SECRET_PATH.test(p);
}

// Скрытый файл или каталог в пути внутри корня (.git, .ssh, .aws, .npmrc); шаблон .env.example допустим.
async function hiddenInsideRoots(abs, roots) {
  const real = await realpath(abs);
  for (const root of roots) {
    const r = await realpath(resolve(root)).catch(() => null);
    if (!r) continue;
    const rel = relative(r, real);
    if (rel === '..' || rel.startsWith(`..${sep}`)) continue;
    if (rel.split(sep).some((part) => part.startsWith('.') && part !== '.env.example')) return true;
  }
  return false;
}

// Путь после realpath лежит внутри одного из корней (симлинки наружу не проходят).
async function insideRoots(abs, roots) {
  const real = await realpath(abs).catch(() => null);
  if (!real) return false;
  for (const root of roots) {
    const r = await realpath(resolve(root)).catch(() => null);
    if (r && (real === r || real.startsWith(r.endsWith(sep) ? r : r + sep))) return true;
  }
  return false;
}

// roots — если задан, файлы берутся только из этих каталогов (удалённые клиенты MCP по HTTP).
export async function assertPathsAllowed(paths, roots) {
  if (!roots) return;
  for (const p of paths) {
    const abs = resolve(p);
    if (!(await insideRoots(abs, roots))) throw new Error(`path is outside SWARM_FILES_ROOTS: ${p}`);
    if (await hiddenInsideRoots(abs, roots)) throw new Error(`hidden files and directories are not served to remote clients: ${p}`);
  }
}

// Файл, названный в paths явно, получает pinned: отбор его не отбрасывает.
// pathResults — если передан массив, туда пишется судьба каждого пути: { path, status, files }.
export async function collectFiles(paths, { maxFiles = 4000, roots, pathResults = [] } = {}) {
  const files = [];
  await assertPathsAllowed(paths, roots);
  for (const p of paths) {
    const abs = resolve(p);
    let issue;
    const st = await stat(abs).catch((err) => { issue = ['ENOENT', 'ENOTDIR'].includes(err.code) ? 'not_found' : 'no_access'; });
    if (!st) {
      pathResults.push({ path: p, status: issue, files: 0 });
      continue;
    }
    if (st.isFile()) {
      const secret = isSecretFile(abs) || isSecretFile(await realpath(abs));
      pathResults.push({ path: p, status: secret ? 'secret' : 'ok', files: secret ? 0 : 1 });
      if (!secret) files.push({ path: abs, root: resolve(abs, '..'), size: st.size, pinned: true });
      continue;
    }
    if (files.length >= maxFiles) {
      pathResults.push({ path: p, status: 'file_limit', files: 0 });
      continue;
    }
    const before = files.length;
    await walk(abs, abs, files, maxFiles);
    const found = files.length - before;
    pathResults.push({ path: p, status: found ? 'ok' : 'no_readable_files', files: found });
  }
  // Файл может быть назван сам и лежать в названном каталоге: воркерам он уходит один раз, с путём от каталога.
  const unique = new Map();
  for (const file of files) {
    const known = unique.get(file.path);
    if (!known) unique.set(file.path, file);
    else if (file.pinned) known.pinned = true;
    else if (known.pinned) known.root = file.root;
  }
  return [...unique.values()];
}

async function walk(dir, root, out, maxFiles) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (out.length >= maxFiles) return;
    if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walk(full, root, out, maxFiles);
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (BINARY_EXT.has(ext) || entry.name.endsWith('.min.js') || isSecretFile(full)) continue;
      const st = await stat(full).catch(() => null);
      if (!st || st.size === 0 || st.size > MAX_FILE_BYTES) continue;
      out.push({ path: full, root, size: st.size });
    }
  }
}

// Читает файл и добавляет номера строк, чтобы воркер мог ссылаться на file:line.
export async function readNumbered(file) {
  const raw = await readFile(file.path, 'utf8').catch(() => null);
  if (raw == null || raw.includes('\u0000')) return null;
  const rel = relative(file.root, file.path) || file.path;
  const lines = raw.split('\n').map((l, i) => `${String(i + 1).padStart(4)}| ${l}`);
  return { rel, text: lines.join('\n') };
}

// Режет корпус на куски не больше maxChars, файл не дробится без необходимости. sources — полные пути файлов шарда.
export async function buildShards(files, { maxChars = 60_000 } = {}) {
  const shards = [];
  const seen = new Map();
  let current = { files: [], sources: [], parts: [], chars: 0 };
  const flush = () => {
    if (!current.files.length) return;
    let text = '';
    let chars = 0;
    let deduped = 0;
    for (const { doc, block, lines } of current.parts) {
      const canonical = seen.get(doc.text);
      if (canonical) {
        const reference = `===== FILE: ${doc.rel} =====\n1| [same content as ${canonical.rel}:1-${canonical.lines}]\n\n`;
        text += reference;
        chars += reference.length;
        deduped += 1;
        continue;
      }
      seen.set(doc.text, { rel: doc.rel, lines });
      text += block;
      chars += block.length;
    }
    shards.push({ files: current.files, sources: current.sources, text, chars, deduped });
    current = { files: [], sources: [], parts: [], chars: 0 };
  };

  const append = (doc, block, lines, source) => {
    if (current.chars + block.length > maxChars) flush();
    current.files.push(doc.rel);
    current.sources.push(source);
    current.chars += block.length;
    current.parts.push({ doc, block, lines });
  };

  for (const file of files) {
    const doc = await readNumbered(file);
    if (!doc) continue;
    const lineCount = Math.max(1, doc.text.split('\n').length);
    const block = `===== FILE: ${doc.rel} =====\n${doc.text}\n\n`;
    if (block.length > maxChars) {
      // Слишком большой файл — делим по строкам на несколько кусков.
      flush();
      seen.set(doc.text, { rel: doc.rel, lines: lineCount });
      const lines = doc.text.split('\n');
      let part = [];
      let partLen = 0;
      let idx = 1;
      for (const line of lines) {
        if (partLen + line.length + 1 > maxChars - 200 && part.length) {
          shards.push({ files: [`${doc.rel} (part ${idx})`], sources: [file.path], text: `===== FILE: ${doc.rel} (part ${idx}) =====\n${part.join('\n')}\n\n`, chars: partLen });
          idx += 1;
          part = [];
          partLen = 0;
        }
        part.push(line);
        partLen += line.length + 1;
      }
      if (part.length) {
        shards.push({ files: [`${doc.rel} (part ${idx})`], sources: [file.path], text: `===== FILE: ${doc.rel} (part ${idx}) =====\n${part.join('\n')}\n\n`, chars: partLen });
      }
      continue;
    }
    append(doc, block, lineCount, file.path);
  }
  flush();
  return shards;
}

// Частые слова вопроса не говорят о релевантности файла.
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'what', 'where', 'which', 'how', 'does', 'are', 'is', 'in', 'of', 'to', 'an', 'or', 'on',
  'do', 'we', 'our', 'this', 'that', 'from', 'it', 'be', 'as', 'by', 'at', 'all', 'any',
  'как', 'что', 'где', 'это', 'для', 'или', 'при', 'все', 'так', 'его', 'она', 'они', 'мы', 'не', 'на', 'по', 'из', 'ли',
]);

// Слова для лексического поиска: camelCase и snake_case делим, чтобы «validateJwt» находился по «jwt».
export function tokenize(text) {
  const words = String(text).replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return words.filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

// Ранжирует файлы по вопросу (BM25) до шардинга: сначала названные в вопросе, потом по score.
// maxChars — бюджет корпуса: файлы ниже по рейтингу, которые не влезли, отбрасываются (их число возвращается).
// Файлы pinned (названы в paths) идут первыми, остаются всегда и не расходуют maxFiles и maxChars.
export async function rankFiles(files, query, { maxChars = Infinity, maxFiles = Infinity } = {}) {
  const terms = [...new Set(tokenize(query))];
  const q = String(query).toLowerCase();
  const docs = [];
  for (const [index, file] of files.entries()) {
    const raw = await readFile(file.path, 'utf8').catch(() => '');
    const rel = (relative(file.root, file.path) || file.path).toLowerCase();
    const name = basename(rel);
    // Путь считается трижды: файл с темой в имени важнее случайного упоминания в тексте.
    const pathTokens = tokenize(rel);
    const tokens = tokenize(raw).concat(pathTokens, pathTokens, pathTokens);
    const tf = new Map();
    for (const t of tokens) if (terms.includes(t)) tf.set(t, (tf.get(t) || 0) + 1);
    const named = (name.includes('.') && name.length >= 4 && q.includes(name)) || (rel.includes('/') && q.includes(rel));
    docs.push({ file, index, len: tokens.length, tf, named, score: 0 });
  }
  const avgLen = docs.reduce((sum, d) => sum + d.len, 0) / (docs.length || 1) || 1;
  const k1 = 1.2;
  const b = 0.75;
  for (const term of terms) {
    const df = docs.filter((d) => d.tf.has(term)).length;
    if (!df) continue;
    const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
    for (const d of docs) {
      const f = d.tf.get(term) || 0;
      if (f) d.score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avgLen));
    }
  }
  docs.sort((x, y) => Number(Boolean(y.file.pinned)) - Number(Boolean(x.file.pinned)) || Number(y.named) - Number(x.named) || y.score - x.score || x.index - y.index);
  const kept = [];
  let chars = 0;
  let selected = 0;
  for (const d of docs) {
    if (d.file.pinned) {
      kept.push(d.file);
      continue;
    }
    if (selected >= maxFiles) break;
    if (selected && !d.named && chars + d.file.size > maxChars) break;
    kept.push(d.file);
    selected += 1;
    chars += d.file.size;
  }
  return { files: kept, dropped: files.length - kept.length, scores: new Map(docs.map((d) => [d.file.path, d.score])) };
}
