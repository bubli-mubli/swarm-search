// Разбор аргументов CLI: флаги, слова вопроса и список путей.
export function parseArgs(argv) {
  const flags = {};
  const paths = []; // --paths можно повторять
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (key === 'serp') { flags[key] = true; continue; }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
      if (key === 'paths') paths.push(...String(flags[key]).split(',').map(p => p.trim()).filter(Boolean));
    } else positional.push(a);
  }
  return { flags, positional, paths };
}
