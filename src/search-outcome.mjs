// Честный итог режима files: found — найдено; empty — искали, но не нашли; failed — поиск не состоялся.
const REASONS = {
  nothing_relevant: ['workers found nothing relevant', 'воркеры не нашли ничего по вопросу'],
  not_in_reports: ['the reports do not answer the question', 'в отчётах нет ответа на вопрос'],
  workers_empty: ['every worker returned an empty answer', 'все воркеры вернули пустой ответ'],
  workers_failed: ['no worker gave a usable answer', 'ни один воркер не дал пригодного ответа'],
  no_paths: ['no paths were given', 'не указаны пути'],
  paths_not_found: ['none of the given paths could be opened', 'ни один указанный путь не удалось открыть'],
  no_readable_files: ['no readable text files under the given paths', 'по указанным путям нет читаемых текстовых файлов'],
  not_started: ['the run stopped before the workers answered', 'запуск прервался до ответа воркеров'],
};
const PATH_ISSUES = {
  not_found: ['no such path', 'нет такого пути'],
  no_access: ['no access', 'нет доступа'],
  secret: ['secret file, not sent', 'файл с секретами, не передаётся'],
  no_readable_files: ['no readable text files', 'нет читаемых текстовых файлов'],
  file_limit: ['file limit reached, not scanned', 'достигнут предел числа файлов, не просмотрен'],
};

// Путь приходит от вызывающего и попадает в первую строку: переносы и управляющие символы её не ломают.
const showPath = path => String(path).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '?');

function listPaths(items, format) {
  const shown = items.slice(0, 5).map(format).join(', ');
  return items.length > 5 ? `${shown} +${items.length - 5}` : shown;
}

// Пути из запроса, которые не удалось просмотреть, с причиной; '' — все на месте.
export function pathIssues(search, russian) {
  const bad = search.paths.filter(({ status }) => PATH_ISSUES[status]);
  return bad.length ? listPaths(bad, ({ path, status }) => `${showPath(path)} (${PATH_ISSUES[status][Number(russian)]})`) : '';
}

export function searchHeadline(search, { failed, total, russian } = {}) {
  const pick = (en, ru) => (russian ? ru : en);
  const [en, ru] = REASONS[search.reason];
  const issues = pathIssues(search, russian);
  const scanned = search.paths.filter(({ status }) => status === 'ok');
  const parts = [
    `${search.outcome === 'empty' ? pick('SEARCHED, NOTHING FOUND', 'ИСКАЛИ, НИЧЕГО НЕ НАЙДЕНО') : pick('SEARCH DID NOT RUN', 'ПОИСК НЕ СОСТОЯЛСЯ')}: ${pick(en, ru)}`,
    ...(search.filesTotal ? [pick(`read ${search.filesViewed} of ${search.filesTotal} files`, `просмотрено файлов: ${search.filesViewed} из ${search.filesTotal}`)] : []),
    ...(scanned.length ? [`${pick('where', 'где')}: ${listPaths(scanned, ({ path }) => showPath(path))}`] : []),
    ...(issues ? [`${pick('paths not scanned', 'не просмотрены пути')}: ${issues}`] : []),
    ...(search.outcome === 'empty' && failed ? [pick(`partial: ${total - failed} of ${total} workers answered`, `частично: ответили ${total - failed} из ${total} воркеров`)] : []),
    ...(total ? [`${pick('workers failed', 'сбои воркеров')}: ${failed}/${total}`] : []),
  ];
  return `${pick('No answer', 'ответа нет')} — ${parts.join('; ')}`;
}
