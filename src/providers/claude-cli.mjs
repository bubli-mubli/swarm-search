// Claude Code CLI (`claude -p`). Дефолт — Haiku, работает по подписке без API-ключа.
import { hasBinary, runProcess, ProviderError } from './base.mjs';
import { claudeToolLog, parseEvents } from './tool-log.mjs';

// input_tokens у CLI — только некэшированный хвост; реальный объём контекста лежит в cache_*.
export function claudeUsage(data) {
  const u = data.usage || {};
  return {
    inputTokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0),
    outputTokens: u.output_tokens,
    costUsd: data.total_cost_usd,
  };
}

const isResult = (data) => data.type === 'result' || 'result' in data || 'is_error' in data;

// Диагностика сбоя — только итоговое событие: в потоке лежат тексты страниц, по ним причину не определить.
function withoutStream(output) {
  if (!output) return output;
  const { events, rest } = parseEvents(output);
  return [...rest, ...events.filter(isResult).map((event) => JSON.stringify(event))].join('\n');
}

export const claudeCli = {
  id: 'claude-cli',
  family: 'anthropic',
  kind: 'cli',
  label: 'Claude Code CLI (Haiku by default)',
  defaultModel: process.env.SWARM_CLAUDE_MODEL || 'haiku',
  detect: () => hasBinary('claude'),

  buildArgs({ model, web, system }) {
    const tools = web ? 'WebSearch,WebFetch' : '';
    // В вебе нужен поток событий: только из него видно, какие адреса поиск нашёл и открыл.
    const args = ['-p', '--model', model, '--output-format', ...(web ? ['stream-json', '--verbose'] : ['json']), '--no-session-persistence', '--tools', tools];
    // Без этого каждый воркер тащит MCP-серверы, скиллы, плагины и CLAUDE.md пользователя:
    // замер — ~30k токенов контекста на «pong» и 500–850k на веб-воркера против ~6k с флагами.
    // SWARM_CLAUDE_LEAN=0 возвращает полную обвязку (например, если авторизация задана в user settings).
    if (process.env.SWARM_CLAUDE_LEAN !== '0') args.push('--strict-mcp-config', '--disable-slash-commands', '--setting-sources', '');
    // Без allowedTools headless-режим просит разрешение на веб-поиск и не ищет.
    if (web) args.push('--allowedTools', tools);
    if (system) args.push('--system-prompt', system);
    return args;
  },

  async complete({ system, prompt, model = this.defaultModel, web = false, timeoutMs, signal }) {
    const args = this.buildArgs({ model, web, system });
    // Промпт через stdin — не упираемся в лимит длины argv на больших шардах файлов.
    const { stdout } = await runProcess('claude', args, { input: prompt, timeoutMs, signal }).catch((error) => {
      if (web) Object.assign(error, { stderr: withoutStream(error.stderr), stdout: withoutStream(error.stdout) });
      throw error;
    });
    let data;
    let events = [];
    try {
      if (web) {
        ({ events } = parseEvents(stdout));
        data = events.findLast(isResult);
      }
      data ??= JSON.parse(stdout);
    } catch {
      throw new ProviderError('claude-cli: could not parse JSON output', { provider: this.id, stderr: stdout.slice(0, 500) });
    }
    if (data.is_error) throw new ProviderError(`claude-cli: ${data.result || 'unknown error'}`, { provider: this.id });
    return {
      text: String(data.result ?? ''),
      usage: claudeUsage(data),
      ...(web ? claudeToolLog(events) : {}),
    };
  },
};
