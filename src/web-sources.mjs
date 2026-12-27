import { URL_RE } from './web-verification.mjs';

// Parse for validation only. Return the original string, including path, query and fragment.
export function sourceUrlIssue(value) {
  try {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /\s/.test(value)) return 'invalid_source_url';
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return 'invalid_source_url';
    return url.pathname === '/' && !url.search ? 'page_url_required' : null;
  } catch {
    return 'invalid_source_url';
  }
}

// Найденных поиском страниц бывают десятки: в отчёт без ссылок попадает только столько.
const MAX_UNCITED_FOUND = 5;

// Один адрес модель и движок могут записать чуть по-разному: http/https, регистр, якорь, слэш в конце.
const addressKey = (url) => url.toLowerCase().replace(/^https?:\/\//, '').replace(/#.*$/, '').replace(/\/+$/, '');

export function workerSources(result) {
  let text = String(result.text || '');
  const sources = new Map();
  const sourceIssues = [];
  const inText = new Set((text.match(URL_RE) || []).map(u => u.replace(/[.,;:!?]+$/, '')));
  const add = (source) => {
    const url = typeof source === 'string' ? source : source?.source_url ?? source?.url;
    const reason = sourceUrlIssue(url);
    if (reason === 'invalid_source_url') {
      sourceIssues.push({ url: typeof url === 'string' ? url : null, reason });
      return;
    }
    const previous = sources.get(url);
    sources.set(url, { url, title: (typeof source?.title === 'string' ? source.title : '') || previous?.title || '' });
  };
  const provided = Array.isArray(result.sources) ? result.sources : [];
  const found = provided.filter(source => source?.via === 'search');
  for (const source of provided) {
    if (source?.via === 'search') continue;
    if (source?.status === 'unavailable' && result.retrieval && !inText.has(source.url)) continue;
    add(source);
  }
  if (result.source_url) add(result.source_url);
  // Retrieved = reported by the provider's search/read step. URLs written in the model text are not evidence of retrieval.
  // Neither is a page that failed to open or one the provider opened without reporting the outcome.
  const unconfirmed = new Set(provided.filter(source => ['unavailable', 'unknown'].includes(source?.status))
    .map(source => source.source_url ?? source.url));
  const cited = found.filter(source => inText.has(source.url));
  for (const source of cited.length || sources.size ? cited : found.slice(0, MAX_UNCITED_FOUND)) add(source);
  const retrieved = new Set([...sources.keys(), ...found.map(source => source.url)].filter(url => !unconfirmed.has(url)));
  const retrievedSources = retrieved.size;
  // Only a complete tool log can tell that an address in the text was never found or opened.
  const retrievedKeys = new Set([...retrieved].map(addressKey));
  const unopenedUrls = result.retrieval?.state === 'reported'
    ? [...inText].filter(url => !retrievedKeys.has(addressKey(url))) : [];
  for (const url of inText) add(url);
  const missing = [...sources.keys()].filter(url => !inText.has(url));
  if (missing.length) text += `\n\nProvider sources:\n${missing.map(url => `- ${url}`).join('\n')}`;
  for (const url of sources.keys()) {
    const reason = sourceUrlIssue(url);
    if (reason) sourceIssues.push({ url, reason });
  }
  if (!sources.size) sourceIssues.push({ reason: 'missing_source_url' });
  return { text, sources: [...sources.values()], retrievedSources, unopenedUrls, sourceIssues, status: sourceIssues.length ? 'partial' : 'ok' };
}
