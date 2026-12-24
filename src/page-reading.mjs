// Вопрос, которому нужна открытая страница или дословная цитата, и источники, которые умеют страницы открывать.
import { supportsCapability } from './providers/index.mjs';

const NEEDS_READING = new RegExp([
  'https?://',
  // Дословность: цитата, точный фрагмент, текст слово в слово.
  '(?<!\\p{L})(?:дословн|процитир)\\p{L}*', '(?<!\\p{L})цитат(?:а|ы|у|е|ой|ами|ах)?(?!\\p{L})', 'слово в слово',
  '(?<!\\p{L})точн\\p{L}* (?:фрагмент|формулировк|текст|выдержк)\\p{L}*',
  '\\b(?:verbatim|word[- ]for[- ]word)\\b', '\\b(?:exact|direct|literal) (?:quot(?:e|es|ation|ations)|wording|passages?|text)\\b',
  '\\bquote (?:the|from)\\b',
  // Прямая просьба открыть страницу.
  '(?<!\\p{L})(?:откр(?:ой|ойте|ыть)|про(?:чти|чтите|читай|читайте|честь|читать)) (?:\\p{L}+ ){0,2}(?:страниц|стать|сайт|документаци)\\p{L}*',
  '\\b(?:open|read|visit) (?:the |this |that |their )?(?:\\w+ ){0,2}(?:page|article|website|webpage)s?\\b',
].join('|'), 'iu');

export const needsPageReading = (texts) => texts.some((text) => NEEDS_READING.test(String(text || '')));
export const readsPages = ({ provider }) => supportsCapability(provider, 'read');

// Что сказать в итоге: кто из ответивших воркеров мог открыть страницу.
export function pageReadingResult(reports, byId, hadReader) {
  const used = [...new Set(reports.filter((r) => r.ok).map((r) => r.provider))];
  const readers = used.filter((id) => supportsCapability(byId[id], 'read'));
  const nonReaders = used.filter((id) => !readers.includes(id));
  const status = !nonReaders.length ? 'ok' : readers.length ? 'partial' : hadReader ? 'failed' : 'unavailable';
  return { required: true, status, readers, nonReaders };
}

export function pageReadingNote({ status, nonReaders }, russian) {
  if (status === 'ok') return '';
  const reason = {
    unavailable: ['среди выбранных источников источника с чтением страниц нет', 'no selected source can open pages'],
    failed: ['источник с чтением страниц не дал ответа', 'the source that can open pages gave no answer'],
    partial: ['часть воркеров работала без чтения страниц', 'some workers ran without page reading'],
  }[status][russian ? 0 : 1];
  return russian
    ? `Вопрос требует открыть страницу или дать дословную цитату, но ${reason}; только поиск: ${nonReaders.join(', ')}. Цитаты без VERIFIED=yes не подтверждены.\n\n`
    : `The question needs an opened page or a verbatim quote, but ${reason}; search only: ${nonReaders.join(', ')}. Quotes without VERIFIED=yes are unconfirmed.\n\n`;
}
