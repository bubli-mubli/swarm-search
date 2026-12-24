// Есть ли в отчёте воркера ответ по существу: заголовки, прочерки, «none» и отказы ответом не считаются.
import { URL_RE, PATH_LINE_RE } from './response-format.mjs';

const SECTION = /^(?:findings|uncertain|not found|confirmed|disputed|retracted|missing|sources|выводы|находки|неясно|не найдено|источники)\s*(?::\s*|$)/iu;
const PLACEHOLDER = new RegExp('^(?:' + [
  'none(?: found)?', 'nothing(?: (?:found|relevant|to report))?', 'n/a', 'null', 'unknown', 'empty', 'not found',
  'no (?:relevant |usable |new )?(?:findings?|information|info|data|results?|answers?|sources?(?: urls?)?|web access)(?: (?:was |were )?(?:found|available|provided))?',
  'status\\s*=\\s*unavailable',
  'нет', 'ничего(?: (?:не найдено|релевантного))?', 'пусто', 'неизвестно', '(?:данных )?не найдено',
  'нет (?:данных|информации|ответа|результатов|источников|находок)',
].join('|') + ')$', 'iu');
const APOLOGY = /^(?:(?:as an ai(?: language)?(?: model| assistant)?|(?:i['’]?m|i am) (?:very |so )?sorry|sorry|apologies|unfortunately|к сожалению|извините|простите|увы)(?:[\s,.:;—–-]+|$)(?:but\s+|но\s+)?)+/iu;
// Только речь о себе («I cannot…», «Could not open…»): «Users cannot access…» и «Cannot search archived chats…» — факты, а не отказ.
const REFUSAL = new RegExp('^(?:' + [
  "(?:(?:i|we) (?:can['’]?t|cannot|can not)|(?:i |we )?(?:could not|couldn['’]?t|(?:am |was |were )?(?:unable|not able) to|['’]m (?:unable|not able) to|did not|didn['’]?t)) (?:be able to )?" +
    '(?:help|assist|answer|comply|fulfill|access|browse|search|open|read|load|fetch|retrieve|verify|confirm|complete|provide|determine|find|locate|do (?:this|that))',
  "i['’]m (?:unable|not able) to", "(?:i |we )?(?:do not|don['’]?t) have (?:any )?(?:access|the ability|enough information|web)",
  '(?:the )?(?:web ?)?(?:search|browsing|page|source|tool)s?(?: tools?)? (?:is|was|are|were) (?:not available|unavailable|disabled|inaccessible)$',
  'please\\b', 'let me know\\b', 'feel free\\b',
  '(?:я )?не (?:могу|смог(?:ла)?|удалось|получилось|имею (?:доступа|возможности))', 'у меня нет (?:доступа|возможности|данных|информации)',
  'пожалуйста', 'уточните', 'пришлите',
].join('|') + ')', 'iu');

function isHollowClause(clause) {
  const text = clause.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(APOLOGY, '').trim();
  if (!text || PLACEHOLDER.test(text)) return true;
  // Число внутри отказа — уже сведение; код ошибки загрузки — нет.
  return REFUSAL.test(text) && !/\d/.test(text.replace(/\b(?:HTTP|error|status|ошибк\p{L}*)[\s=:]*\d{3}\b/giu, ''));
}

export function hasAnswerContent(text) {
  // Адреса из выдачи дописывает код (web-sources.mjs), а не воркер.
  const answer = String(text || '').split(/^Provider sources:$/m)[0];
  return answer.split('\n').some((raw) => {
    if (/^\s*(?:#|```|~~~)/.test(raw)) return false;
    const line = raw.replace(/\s*(?:—\s*)?VERIFIED=unverified \([^)\n]*\)/g, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])(?:\s+|$)/, '').replace(/[*_`]+/g, '').trim();
    const body = line.replace(SECTION, '');
    const prose = body.replace(URL_RE, '').replace(PATH_LINE_RE, '');
    // Голая ссылка — ответ на вопрос «где это»; ссылка внутри отказа ответом его не делает.
    if (!/[\p{L}\p{N}]/u.test(prose)) return prose !== body;
    return prose.split(/[.!?;]+(?:\s+|$)|\s+—\s+|,?\s+(?:but|however|но|однако)\s+/iu).some((clause) => !isHollowClause(clause));
  });
}
