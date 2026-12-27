// Реестр провайдеров: автоопределение доступных и разбор строки выбора.
import { claudeCli } from './claude-cli.mjs';
import { codexCli } from './codex-cli.mjs';
import { agyCli } from './agy-cli.mjs';
import { geminiCli } from './gemini-cli.mjs';
import { anthropicApi } from './anthropic-api.mjs';
import { openaiApi } from './openai-api.mjs';
import { googleApi } from './google-api.mjs';
import { openrouterApi } from './openrouter-api.mjs';
import { arcodexCli } from './agentrouter-cli.mjs';

const capabilities = (spec) => Object.freeze(spec);

// What each source can do independently of whether it is installed or authorized.
// read is conservative: true only when the adapter exposes a page-fetch tool.
// Workers receive this verbatim; the final report also exposes it as structured data.
export const SOURCE_CAPABILITIES = Object.freeze({
  'arcodex-cli': capabilities({
    search: true, read: false, discussions: true,
    time: 'live web; publication dates vary',
    authRequired: true, auth: 'AgentRouter subscription/login',
  }),
  'claude-cli': capabilities({
    search: true, read: true, discussions: true,
    time: 'live web; publication dates vary',
    authRequired: true, auth: 'Claude subscription/login',
  }),
  anthropic: capabilities({
    search: true, read: false, discussions: true,
    time: 'live web; publication dates vary',
    authRequired: true, auth: 'ANTHROPIC_API_KEY',
  }),
  'codex-cli': capabilities({
    search: true, read: false, discussions: true,
    time: 'live web; publication dates vary',
    authRequired: true, auth: 'ChatGPT subscription/login',
  }),
  openai: capabilities({
    search: true, read: false, discussions: true,
    time: 'live web; publication dates vary',
    authRequired: true, auth: 'OPENAI_API_KEY',
  }),
  'agy-cli': capabilities({
    search: true, read: true, discussions: true,
    time: 'live web; publication dates vary',
    authRequired: true, auth: 'Antigravity login',
  }),
  google: capabilities({
    search: true, read: false, discussions: true,
    time: 'live web; publication dates vary',
    authRequired: true, auth: 'GEMINI_API_KEY or GOOGLE_API_KEY',
  }),
  'gemini-cli': capabilities({
    search: true, read: true, discussions: true,
    time: 'live web; publication dates vary',
    authRequired: true, auth: 'Google login or GEMINI_API_KEY',
  }),
  openrouter: capabilities({
    search: true, read: false, discussions: true,
    time: 'live web; publication dates vary',
    authRequired: true, auth: 'OPENROUTER_API_KEY',
  }),
});

// Порядок = приоритет автовыбора. Первым идёт Claude CLI (Haiku по подписке).
// arcodex стоит первым, но попадает в автовыбор только если установлен; тогда agy идёт перед claude (см. ROUTER_CHAIN).
export const PROVIDERS = [arcodexCli, claudeCli, anthropicApi, codexCli, openaiApi, agyCli, googleApi, geminiCli, openrouterApi];
for (const provider of PROVIDERS) provider.capabilities = SOURCE_CAPABILITIES[provider.id];

// Цепочка при найденном arcodex: arcodex → agy → claude. Авто-фолбэки не выходят за её пределы.
const ROUTER_CHAIN = ['arcodex-cli', 'agy-cli', 'claude-cli'];

function orderRouterChain(available) {
  if (!available.some((p) => p.id === ROUTER_CHAIN[0])) return available;
  const rank = (p) => ROUTER_CHAIN.includes(p.id) ? ROUTER_CHAIN.indexOf(p.id) : ROUTER_CHAIN.length;
  return [...available].sort((a, b) => rank(a) - rank(b));
}

export const FILES_PRIORITY = [
  'arcodex-cli',
  'claude-cli', 'codex-cli', 'gemini-cli', 'anthropic', 'openai', 'google', 'openrouter',
];

function orderFilesProviders(available) {
  const priority = (p) => FILES_PRIORITY.includes(p.id) ? FILES_PRIORITY.indexOf(p.id) : FILES_PRIORITY.length;
  return [...available].sort((a, b) => priority(a) - priority(b));
}

export const byId = Object.fromEntries(PROVIDERS.map((p) => [p.id, p]));

// Files отдаёт воркеру содержимое файлов. Платный API получает его, только если назван по id в --provider:
// auto, mixed и SWARM_PROVIDER согласием не считаются.
export const namedApis = (spec) => new Set(String(spec ?? '').split(',').map((part) => part.trim().split(':')[0])
  .filter((id) => byId[id]?.kind === 'api'));

const FILES_CLIS = { 'arcodex-cli': 'arcodex', 'claude-cli': 'claude', 'codex-cli': 'codex', 'gemini-cli': 'gemini' };

// Какие CLI не подошли files-режиму и почему, какие платные API намеренно не тронуты.
export function filesProvidersHelp(available, { allowedApis = new Set(), remote = false, issue } = {}) {
  const has = (id) => available.some((p) => p.id === id);
  const lines = Object.entries(FILES_CLIS).map(([id, command]) => `- ${id}: ${!has(id) ? `\`${command}\` not found in PATH`
    : remote && byId[id].localFiles ? 'can read the server\'s disk, not allowed for remote clients' : issue ?? 'available'}`);
  if (has('agy-cli')) lines.push('- agy-cli: web access cannot be disabled');
  const paid = available.filter((p) => p.kind === 'api' && !allowedApis.has(p.id)).map((p) => p.id);
  if (paid.length) lines.push(`Paid API not used: ${paid.join(', ')}. To send file contents there and pay for it, name it: --provider ${paid[0]} (MCP: provider).`);
  return lines.join('\n');
}

export const supportsCapability = (provider, capability) => provider?.capabilities?.[capability] !== false;

export async function detectAvailable({ mode, kind } = {}) {
  const candidates = kind ? PROVIDERS.filter((p) => p.kind === kind) : PROVIDERS;
  const flags = await Promise.all(candidates.map((p) => Promise.resolve(p.detect()).catch(() => false)));
  const available = candidates.filter((_, i) => flags[i]);
  return mode === 'files' ? orderFilesProviders(available) : orderRouterChain(available);
}

// Разбирает спецификацию вида "claude-cli", "codex-cli:gpt-5-mini", "mixed",
// "claude-cli,agy-cli" → массив {provider, model}. Пустая строка = авто.
export async function resolveProviders(spec, { available, mode, remote = false, includeFallbacks = false, allowedApis = namedApis(spec) } = {}) {
  const avail = available ?? (await detectAvailable({ mode }));
  const explicit = spec !== undefined && spec !== null && !['', 'auto'].includes(spec.trim());
  let raw = (spec || process.env.SWARM_PROVIDER || 'auto').trim();
  if (!explicit && mode === 'files') {
    const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
    const offlineParts = parts.filter((p) => {
      const provider = byId[p.split(':')[0]];
      return !provider?.webAlwaysOn && (provider?.kind !== 'api' || allowedApis.has(provider.id));
    });
    raw = offlineParts.length ? offlineParts.join(',') : 'auto';
  }
  // Filter before auto selection and mixed family deduplication.
  const compatible = avail.filter((p) => (mode !== 'files' || (!p.webAlwaysOn && (p.kind !== 'api' || allowedApis.has(p.id)))) &&
    (!remote || !p.localFiles) && (mode !== 'web' || supportsCapability(p, 'search')));
  const requireCompatible = () => {
    if (compatible.length) return;
    if (!avail.length) throw new Error(noProvidersMessage());
    if (mode === 'web' && avail.every((p) => !supportsCapability(p, 'search'))) {
      throw new Error(`web mode: ${avail.map((p) => p.id).join(', ')} do not declare web search capability`);
    }
    if (mode === 'files' && avail.every((p) => p.webAlwaysOn)) {
      throw new Error(`files mode: ${avail.map((p) => p.id).join(', ')} cannot run without web access; install arcodex or choose --provider claude-cli, codex-cli or gemini-cli.`);
    }
    if (mode === 'files' && avail.some((p) => p.kind === 'api' && !allowedApis.has(p.id))) {
      throw new Error(`files mode: no free CLI can read the files. Install and log in to claude, codex or arcodex, then retry.\n${filesProvidersHelp(avail, { allowedApis, remote })}`);
    }
    throw new Error(`remote clients: ${avail.map((p) => p.id).join(', ')} cannot run with the required restrictions; use --provider claude-cli or an API provider`);
  };

  if (raw === 'auto' || raw === '') {
    requireCompatible();
    // Фолбэки только при arcodex первым: arcodex → agy → claude из доступных, без codex/gemini и платных API.
    const chain = includeFallbacks && compatible[0].id === ROUTER_CHAIN[0]
      ? compatible.filter((p) => ROUTER_CHAIN.includes(p.id)) : compatible.slice(0, 1);
    return chain.map((provider) => ({ provider, model: undefined }));
  }

  if (raw === 'mixed') {
    // По одному провайдеру на семейство моделей — чтобы воркеры реально были разными.
    const seen = new Set();
    requireCompatible();
    const picked = compatible.filter((p) => (seen.has(p.family) ? false : (seen.add(p.family), true)));
    return picked.map((provider) => ({ provider, model: provider.mixedModel }));
  }

  return raw.split(',').map((part) => {
    const [id, ...rest] = part.trim().split(':');
    const provider = byId[id];
    if (!provider) throw new Error(`Unknown provider "${id}". Known: ${PROVIDERS.map((p) => p.id).join(', ')}`);
    if (mode === 'web' && !supportsCapability(provider, 'search')) {
      throw new Error(`web mode: ${provider.id} does not declare web search capability`);
    }
    return { provider, model: rest.join(':') || undefined };
  });
}

export function noProvidersMessage() {
  return [
    'No LLM provider available. Install one CLI or set one API key:',
    '  arcodex (AgentRouter) | agy (Antigravity CLI) | claude (Claude Code CLI) | codex (OpenAI Codex CLI) | gemini (Gemini CLI)',
    '  ANTHROPIC_API_KEY | OPENAI_API_KEY | GEMINI_API_KEY | OPENROUTER_API_KEY',
  ].join('\n');
}
