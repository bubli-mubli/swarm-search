// Evidence is produced by Node fetch at the worker stage, never by model/CLI assertions.
import { randomUUID } from 'node:crypto';
import { fetchSource } from './source-fetch.mjs';
import { responseFormat, URL_RE, PATH_LINE_RE } from './response-format.mjs';
export { URL_RE, PATH_LINE_RE } from './response-format.mjs';

const WORKER_FORMAT = responseFormat('worker');
const receipts = new WeakSet();
const key = (url) => url.replace(/\/+$/, '');
const urlsIn = (text) => [...new Set((String(text).match(URL_RE) || []).map((u) => u.replace(/[.,;:!?]+$/, '')))];
const normalize = (text) => text.normalize('NFC').replace(/\s+/gu, ' ').trim();
const SOFT_404_MIN_TEXT_LENGTH = 1500;
const SOFT_404_MARKERS = /\b404\b|not[\s-]+found|страниц[а-яё]*\s+не\s+найден[а-яё]*/iu;

export function stripVerification(text) {
  return String(text || '').replace(/\bVERIFIED[*_`\s]*(?:[=:][*_`\s]*(?:yes|true)|=\s*(?:no|unverified))\b(?:\s*\([^\n)]*\))?/gi,
    'VERIFIED=unverified (no_fetch)');
}

export function verificationMark(evidence) {
  return evidence.verified === 'yes' ? 'VERIFIED=yes' : `VERIFIED=unverified (${evidence.reason})`;
}

function pageText(body) {
  return normalize(body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos|nbsp));/gi, (m, decimal, hex, name) => {
      if (name) return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[name.toLowerCase()];
      const code = parseInt(decimal || hex, decimal ? 10 : 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }));
}

function titleText(body) {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(body);
  return match ? pageText(match[1]) : '';
}

function pageFingerprint(body) {
  return {
    // The title alone is what search results show; a quote must come from the page content.
    body: pageText(body), content: pageText(body.replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi, ' ')), title: titleText(body), bytes: Buffer.byteLength(body),
    document: /<(?:html|head|title|body)\b/i.test(body),
  };
}

function isSuspiciousPage(url, page) {
  const finalUrl = new URL(page.final_url || url);
  const requestedUrl = new URL(url);
  const redirected = finalUrl.pathname === '/' || finalUrl.pathname !== requestedUrl.pathname;
  return (page.document && (redirected || page.body.length < SOFT_404_MIN_TEXT_LENGTH)) ||
    SOFT_404_MARKERS.test(page.title) || SOFT_404_MARKERS.test(page.body);
}

// A redirect to the home or login page means the cited page itself was never opened; renamed articles stay valid.
function openedElsewhere(url, page) {
  const place = (address) => {
    const { pathname } = new URL(address);
    if (/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/?)?$/i.test(pathname)) return 'home';
    return /\/(?:log-?in|sign-?in)\/?$/i.test(pathname) ? 'login' : 'page';
  };
  const target = place(page.final_url || url);
  return target !== 'page' && target !== place(url);
}

function hashShingle(shingle) {
  let hash = 2166136261;
  for (let i = 0; i < shingle.length; i++) {
    hash ^= shingle.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function shingleSet(text) {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  if (!words.length) return new Set();
  const width = Math.min(5, words.length);
  const hashes = new Set();
  for (let i = 0; i <= words.length - width; i++) {
    hashes.add(hashShingle(words.slice(i, i + width).join(' ')));
  }
  return hashes;
}

function textSimilarity(left, right) {
  if (left === right) return 1;
  const a = shingleSet(left);
  const b = shingleSet(right);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const hash of a) if (b.has(hash)) common += 1;
  return (2 * common) / (a.size + b.size);
}

function looksLikeSoft404(page, baseline) {
  if (page.status !== 200 || baseline?.status !== 200) return false;
  const largest = Math.max(page.bytes, baseline.bytes, 1);
  if (Math.abs(page.bytes - baseline.bytes) / largest > 0.12) return false;
  const similarity = textSimilarity(page.body, baseline.body);
  if (similarity < 0.9) return false;
  if (page.title && baseline.title) return textSimilarity(page.title, baseline.title) >= 0.8;
  return !page.title && !baseline.title && similarity >= 0.97;
}

async function missingPageBaseline(url, cache, signal) {
  const origin = new URL(url).origin;
  if (cache.has(origin)) return cache.get(origin);
  const probe = new URL(url);
  probe.pathname = `/.swarm-search-missing-${randomUUID()}`;
  probe.search = '';
  probe.hash = '';
  const pending = (async () => {
    try {
      const response = await fetchSource(probe.href, { signal });
      if (response.status === 200) {
        return { status: 200, ...pageFingerprint(await readBody(response)) };
      }
      await response.body?.cancel();
    } catch {
      // A timeout or network/5xx failure is inconclusive, not proof that the source is invented.
    }
    return null;
  })();
  cache.set(origin, pending);
  return pending;
}

async function readBody(response) {
  // Bound memory as well as time; incomplete bodies never provide evidence.
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks).toString('utf8');
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024) throw new Error('page too large');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function verifyWorkerSources(text, {
  timeoutMs = 10_000, signal, mode = 'web', sources = [], status, soft404Cache = new Map(),
} = {}) {
  const clean = stripVerification(text);
  const lines = clean.split('\n');
  const sourceVerification = [];
  const facts = [];
  // A provider may admit missing evidence, but cannot grant successful verification.
  const declaredUnavailable = new Set((Array.isArray(sources) ? sources : [])
    .filter(s => s?.status === 'unavailable').map(s => s.source_url ?? s.url));
  const pages = new Map();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 10_000));
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    for (let i = 0; i < lines.length; i++) {
      const urls = urlsIn(lines[i]);
      // A quote belongs to the single URL on the same finding line. Never borrow another claim's quote.
      const { quote } = WORKER_FORMAT.parseLine(lines[i]);
      const marks = [];
      for (const url of urls) {
        const evidence = { url, quote, verified: 'unverified', reason: mode === 'files' ? 'no_fetch_files_mode' : 'no_fetch',
          source_url: url, fetched_at: null, source_status: 'partial' };
        const unavailableMarker = /^\s*(?:[-*+]|\d+[.)])?\s*status\s*=\s*unavailable\b/i.test(lines[i]);
        if (mode !== 'files' && (status === 'unavailable' || declaredUnavailable.has(url) || unavailableMarker)) {
          evidence.source_status = 'unavailable';
          evidence.reason = 'provider_unavailable';
        } else if (mode !== 'files' && quote && (pages.has(url) || pages.size < 12) && !controller.signal.aborted) {
          if (!pages.has(url)) {
            try {
              const response = await fetchSource(url, { signal: controller.signal });
              const fingerprint = response.status === 200 ? pageFingerprint(await readBody(response)) : null;
              if (response.status !== 200) await response.body?.cancel();
              pages.set(url, { status: response.status, ...(fingerprint || {}), final_url: response.url || url,
                fetched_at: new Date().toISOString() });
            } catch (error) {
              pages.set(url, { reason: error?.code === 'blocked_address' ? 'blocked_address' : 'no_fetch',
                fetched_at: new Date().toISOString() });
            }
          }
          const page = pages.get(url);
          if (page) {
            evidence.fetched_at = page.fetched_at;
            if (page.status !== undefined) evidence.status = page.status;
            if (page.reason || page.status !== 200) {
              evidence.reason = page.reason || `http_${page.status}`;
              evidence.source_status = 'unavailable';
            }
            else if (openedElsewhere(url, page)) {
              evidence.reason = 'redirected_elsewhere';
              evidence.source_status = 'unavailable';
            }
            else if (!page.content.includes(normalize(quote))) evidence.reason = 'quote_not_found';
            else {
              const baseline = isSuspiciousPage(url, page)
                ? await missingPageBaseline(page.final_url, soft404Cache, controller.signal) : null;
              if (looksLikeSoft404(page, baseline)) {
                evidence.reason = 'soft_404';
                evidence.source_status = 'unavailable';
              } else {
                evidence.verified = 'yes';
                evidence.source_status = 'ok';
                delete evidence.reason;
              }
            }
          }
        }
        receipts.add(evidence);
        sourceVerification.push(evidence);
        facts.push({ text: lines[i], line: i + 1, source_url: url, fetched_at: evidence.fetched_at,
          status: evidence.source_status, ...(evidence.reason ? { reason: evidence.reason } : {}) });
        marks.push(verificationMark(evidence));
      }
      if (!urls.length && lines[i].trim() && !/^\s*#|^Provider sources:|^NOTHING RELEVANT\.?$/i.test(lines[i]) &&
          !/^\s*(?:[-*+]|\d+[.)])?\s*(?:none|nothing|нет|ничего|n\/a)[.!]?\s*$/i.test(lines[i])) {
        const refs = mode === 'files' ? [...new Set(lines[i].match(PATH_LINE_RE) || [])] : [];
        for (const ref of refs.length ? refs : [null]) {
          facts.push({ text: lines[i], line: i + 1, source_url: ref,
            fetched_at: ref ? new Date().toISOString() : null, status: ref ? 'ok' : status === 'unavailable' ? 'unavailable' : 'partial',
            ...(ref ? {} : { reason: status === 'unavailable' ? 'provider_unavailable' : 'missing_source_url' }) });
        }
      }
      if (marks.length) {
        lines[i] = lines[i].replace(/\bVERIFIED=unverified \(no_fetch\)/g, '').trimEnd() +
          ` — ${[...new Set(marks)].join('; ')}`;
      }
    }
    if (signal?.aborted) throw new Error('cancelled');
    return { text: lines.join('\n'), sourceVerification, facts };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Only receipts created here are trusted; serialized provider metadata cannot grant VERIFIED=yes.
export function sourceEvidence(url, reports) {
  const evidence = [];
  for (const report of reports) {
    const text = typeof report === 'string' ? report : report.text || '';
    if (!urlsIn(text).some((u) => key(u) === key(url))) continue;
    const found = typeof report === 'object' && report.ok !== false
      ? (report.sourceVerification || []).filter((e) => receipts.has(e) && key(e.url) === key(url)) : [];
    evidence.push(...(found.length ? found : [{ url, verified: 'unverified', reason: 'no_fetch' }]));
  }
  const failed = evidence.find((e) => e.verified !== 'yes');
  const result = failed || evidence[0] || { url, verified: 'unverified', reason: 'no_fetch' };
  return { ...result, url };
}
