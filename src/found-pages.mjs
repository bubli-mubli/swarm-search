// Первый блок неполного web-ответа: страницы, которые вернули уцелевшие воркеры, и что они о них написали.
import { URL_RE, sourceEvidence } from './web-verification.mjs';
import { sourceUrlIssue } from './web-sources.mjs';

const MAX_PHRASE = 200;
const TOP_ITEM = /^(?:[-*+]|\d+[.)])\s/;
const LABEL_ONLY = /^(?:sources?|urls?|links?|pages?|provider sources|источники?|ссылк[аи]|адрес|страниц[аы])$/iu;

// Одна страница: схема, регистр домена, якорь и слэш в конце не различают адреса; путь и запрос различают.
function pageKey(address) {
  const { host, pathname, search, hash } = new URL(address);
  return host + pathname.replace(/\/+$/, '') + search + (/^#[/!]/.test(hash) ? hash : '');
}

// URL_RE обрывает адрес на «)»; незакрытая скобка внутри адреса значит, что в строке он продолжается.
function fullAddress(url, line) {
  if (url.split('(').length <= url.split(')').length) return url;
  const rest = line.slice(line.indexOf(url) + url.length).match(/^\)[^\s()\]>"'`<[]*/)?.[0] ?? '';
  return url + rest.replace(/[.,;:!?]+$/, '');
}

function phraseIn(line, address) {
  const text = line.replace(/\bVERIFIED=(?:yes|unverified(?: \([^)\n]*\))?);?/g, '')
    .replace(/\bQuote:.*$/i, '')
    .replaceAll(address, '').replace(URL_RE, '')
    .replace(/\[([^\]]*)\]\(\s*\)/g, '$1').replace(/\(\s*\)|<\s*>|\[\s*\]/g, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').replace(/\*\*|__|`/g, '')
    .replace(/[\p{Cc}|\s]+/gu, ' ').replace(/^[\s,;:—–-]+|[\s,;:—–-]+$/gu, '');
  return /\p{L}/u.test(text) && !LABEL_ONLY.test(text) ? text : '';
}

// Фраза стоит в строке адреса или выше в том же пункте списка. Чужую находку странице не приписываем.
function pagePhrase(lines, index, address) {
  let phrase = phraseIn(lines[index], address);
  for (let i = index; !phrase && i > 0 && !TOP_ITEM.test(lines[i]); i--) {
    const above = lines[i - 1];
    if (!above.trim() || /^\s*#/.test(above)) break;
    phrase = phraseIn(above, address);
    if (phrase && above.match(URL_RE)) return '';
  }
  if (phrase.length > MAX_PHRASE) phrase = `${phrase.slice(0, MAX_PHRASE).replace(/\s+\S*$/, '')}…`;
  return phrase.replace(/</g, '&lt;');
}

export function foundPages(reports) {
  const pages = new Map();
  // Движок, который сам сообщил, что поиска не было, страниц не находил: адреса в его тексте — по памяти.
  for (const report of reports.filter(r => r.ok && !r.retrievalReason)) {
    const lines = report.text.split('\n');
    for (const { source_url: url, line, status, reason } of report.facts) {
      if (!url || sourceUrlIssue(url) === 'invalid_source_url') continue;
      // Сам воркер или журнал его движка сообщил, что страница не открылась и поиском не найдена.
      if (status === 'unavailable' && reason === 'provider_unavailable') continue;
      const evidence = sourceEvidence(url, reports);
      if (report.unopenedUrls?.includes(url) && evidence.verified !== 'yes') continue;
      const address = fullAddress(url, lines[line - 1]);
      const key = pageKey(address);
      const page = pages.get(key) ?? { url: address, phrase: '', verified: evidence.verified === 'yes', reason: evidence.reason };
      page.phrase ||= pagePhrase(lines, line - 1, address);
      pages.set(key, page);
    }
  }
  return [...pages.values()];
}

export function foundPagesBlock(pages, russian) {
  return `${russian ? '## Найденные страницы' : '## Pages found'}\n_[untrusted source: web pages via worker reports]_\n\n` +
    pages.map(({ url, phrase, verified, reason }) => `- ${url}${phrase ? ` — ${phrase}` : ''} — ` +
      (verified ? (russian ? 'проверено: цитата есть на странице' : 'verified: the quote is on the page')
        : `${russian ? 'не проверено' : 'unverified'} (${reason})`)).join('\n');
}
