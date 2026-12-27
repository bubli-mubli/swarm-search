// OpenAI Codex CLI (`codex exec`). Работает по подписке ChatGPT, веб-поиск через web_search="live".
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasBinary, runProcess, mergeSystem } from './base.mjs';
import { codexToolLog, parseEvents } from './tool-log.mjs';

// С --json ошибки уходят в stdout событиями; возвращаем их в stderr, где причину ищет рой.
// Остальной поток в диагностику не берём: там запросы и ответ модели.
function codexDiagnostics({ stdout, stderr }) {
  const { events, rest } = parseEvents(stdout);
  const messages = events.map((event) => event.type === 'error' ? event.message
    : event.type === 'turn.failed' ? event.error?.message
      : event.item?.type === 'error' ? event.item.message : null);
  return [stderr, ...rest, ...messages].filter(Boolean).join('\n');
}

// Общий запуск codex и arcodex: в вебе читает журнал поиска из событий --json.
export async function runCodex(cmd, args, { web, ...options }) {
  const result = await runProcess(cmd, args, options).catch((error) => {
    // runProcess кладёт stdout в stderr, если stderr пуст.
    if (web) Object.assign(error, { stderr: codexDiagnostics(error.stdout ? error : { stdout: error.stderr }), stdout: undefined });
    throw error;
  });
  return web ? { diagnostics: codexDiagnostics(result), log: codexToolLog(parseEvents(result.stdout).events) }
    : { diagnostics: `${result.stdout}\n${result.stderr}`, log: {} };
}

export const codexCli = {
  id: 'codex-cli',
  family: 'openai',
  kind: 'cli',
  label: 'OpenAI Codex CLI',
  // Дешёвая модель, доступная по подписке ChatGPT; SWARM_CODEX_MODEL='' — модель из ~/.codex/config.toml.
  defaultModel: process.env.SWARM_CODEX_MODEL ?? 'gpt-6-luna',
  // -s read-only разрешает shell-чтение любого файла на диске: удалённым клиентам MCP провайдер не даём.
  localFiles: true,
  detect: () => hasBinary('codex'),

  buildArgs({ model, web, outFile }) {
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '--color', 'never'];
    if (model) args.push('-m', model);
    // По умолчанию у codex веб-поиск из кэша включён, поэтому без веба выключаем его явно.
    args.push('-c', web ? 'web_search="live"' : 'web_search="disabled"');
    if (web) args.push('--json');
    args.push('-o', outFile);
    return args;
  },

  async complete({ system, prompt, model = this.defaultModel, web = false, timeoutMs, signal }) {
    const dir = await mkdtemp(join(tmpdir(), 'swarm-codex-'));
    const outFile = join(dir, 'last.md');
    try {
      const args = this.buildArgs({ model, web, outFile });
      // Промпт передаём через stdin («-»), чтобы не упереться в лимит argv.
      args.push('-');
      const { log } = await runCodex('codex', args, { web, input: mergeSystem(system, prompt), timeoutMs, signal });
      const text = await readFile(outFile, 'utf8').catch(() => '');
      return { text: text.trim(), ...log };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
};
