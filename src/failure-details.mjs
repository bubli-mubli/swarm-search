// Что показать об отказе движка вместо голого unknown_error: код возврата и конец stderr без секретов.
const SECRET_NAME = String.raw`[\w-]*(?:api[_-]?key|access[_-]?key|token|secret|passw(?:or)?d|credentials?|cookie|session[_-]?id)[\w-]*`;
const SECRET_PATTERNS = [
  [/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[hidden]'],
  [/\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s"',;]+/gi, '$1[hidden]'],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, '$1 [hidden]'],
  [/(\w+:\/\/)[^\s/@]+@/g, '$1[hidden]@'],
  [new RegExp(String.raw`(${SECRET_NAME}["']?\s*[:=]\s*)(?:"[^"]*"?|'[^']*'?|[^\s"',;&]+)`, 'gi'), '$1[hidden]'],
  [/\b(?:sk|pk|rk|gh[a-z]|github_pat|glpat|xox[a-z]|AKIA|ASIA|AIza|ya29|eyJ)[-_.]?[\w.-]{12,}/g, '[hidden]'],
  // Длинная строка из букв и цифр без разделителей — скорее ключ, чем слово.
  [/\b(?=[A-Za-z_-]*\d)(?=[\d_-]*[A-Za-z])[\w-]{32,}\b/g, '[hidden]'],
];
const HEAD = 200;
const TAIL = 300;

export function redactSecrets(value) {
  let text = String(value ?? '');
  for (const [name, secret] of Object.entries(process.env)) {
    if (secret?.length >= 8 && /key|token|secret|passw|credential/i.test(name)) text = text.replaceAll(secret, '[hidden]');
  }
  return SECRET_PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

// Одна строка: начало и конец. CLI пишет причину и первой строкой (дальше справка), и последней.
export function diagnosticLine(value) {
  const text = redactSecrets(value).replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replaceAll('`', "'").trim();
  return text.length > HEAD + TAIL ? `${text.slice(0, HEAD)} … ${text.slice(-TAIL)}` : text;
}

export const exitCode = message => /\bexited with code (\d+)\b/i.exec(message ?? '')?.[1];
