// Журнал поиска CLI-движка: какие адреса он нашёл и открыл. Читаем события инструментов, а не слова модели.
// sources: без status — адрес найден поиском (via: 'search') или успешно открыт;
//   status 'unavailable' — открыть не удалось; 'unknown' — движок открывал, но не сообщил, удачно ли.
// retrieval.state: reported — журнал полный; unknown — движок не сообщает, что открыл; none — поиска не было.
import { sourceFailure, sourceOutcomeReason } from '../source-provenance.mjs';

export const UNKNOWN_RETRIEVAL = Object.freeze({ state: 'unknown' });

// Построчный JSON; строки, которые не разобрались, возвращаются отдельно.
export function parseEvents(stdout) {
  const events = [];
  const rest = [];
  for (const line of String(stdout || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === 'object') events.push(event);
      else rest.push(line);
    } catch {
      rest.push(line);
    }
  }
  return { events, rest };
}

const isAddress = (url) => typeof url === 'string' && /^https?:\/\//i.test(url);

// claude -p --output-format stream-json
export function claudeToolLog(events) {
  if (!events.some((event) => event.type === 'assistant')) return { retrieval: UNKNOWN_RETRIEVAL };
  const calls = new Map();
  const found = new Map();
  const opened = new Map();
  const failed = new Set();
  const failures = new Set();
  let unreadable = false;
  for (const event of events) {
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    for (const block of blocks) {
      if (event.type === 'assistant' && block.type === 'tool_use' && ['WebSearch', 'WebFetch'].includes(block.name)) {
        calls.set(block.id, block);
      }
      const call = event.type === 'user' && block.type === 'tool_result' && calls.get(block.tool_use_id);
      if (!call) continue;
      const result = event.tool_use_result;
      const url = call.input?.url;
      if (block.is_error) {
        failures.add(`${call.name}: ${sourceOutcomeReason(sourceFailure(typeof block.content === 'string' ? block.content : ''))}`);
        if (isAddress(url)) failed.add(url);
      } else if (call.name === 'WebFetch' && Number.isInteger(result?.code)) {
        if (result.code >= 200 && result.code < 300) opened.set(url, { url });
        // Переадресация — ещё не отказ: движок открывает новый адрес отдельным вызовом.
        else if (result.code >= 400) {
          failures.add(`WebFetch: ${sourceOutcomeReason(sourceFailure({ status: result.code }))}`);
          failed.add(url);
        }
      } else if (call.name === 'WebSearch' && Array.isArray(result?.results)) {
        for (const { url: address, title } of result.results.flatMap((entry) => entry?.content ?? [])) {
          if (isAddress(address)) found.set(address, { url: address, title, via: 'search' });
        }
      } else unreadable = true;
    }
  }
  const sources = [...new Map([...found, ...opened]).values()]
    .map((source) => ({ ...source, title: source.title || found.get(source.url)?.title || '' }));
  const unavailable = [...failed].filter((url) => !found.has(url) && !opened.has(url)).map((url) => ({ url, status: 'unavailable' }));
  const retrieval = unreadable ? UNKNOWN_RETRIEVAL
    : sources.length ? { state: 'reported' }
      : { state: 'none', ...(!calls.size ? { reason: 'not_called' }
        : failures.size ? { reason: 'failed', detail: [...failures].join(', ') } : { reason: 'no_results' }) };
  return { sources: [...sources, ...unavailable], retrieval };
}

// codex exec --json: событие web_search называет адрес, но не сообщает, открылся ли он.
export function codexToolLog(events) {
  const searches = events.filter((event) => event.type === 'item.completed' && event.item?.type === 'web_search');
  const urls = new Set(searches.map(({ item }) => item.action?.url).filter(isAddress));
  const retrieval = !searches.length && events.some((event) => event.type === 'turn.completed')
    ? { state: 'none', reason: 'not_called' } : UNKNOWN_RETRIEVAL;
  return { sources: [...urls].map((url) => ({ url, status: 'unknown' })), retrieval };
}
