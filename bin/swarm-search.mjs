#!/usr/bin/env node
// CLI: swarm-search run|mcp|providers|install|doctor
import { swarmSearch } from '../src/swarm.mjs';
import { serveStdio, serveHttp, parseRoots } from '../src/mcp.mjs';
import { detectAvailable, PROVIDERS } from '../src/providers/index.mjs';
import { planInstall, CLIENTS } from '../src/install.mjs';

const USAGE = `swarm-search — parallel LLM workers + one synthesizer

Usage:
  swarm-search run "<question>" [--workers N|auto] [--rounds 1|2] [--round2 gaps|critique]
                                [--budget fast|deep|extended]
                                [--provider P] [--model M] [--paths a,b] [--mode web|files|serp]
                                [--serp] [--top-n N] [--region RU]
                                [--synth-provider P] [--synth-model M] [--language ru] [--rank auto|on|off] [--json]
    workers: omit (auto) and the planner decides how many angles the question has (1-8);
    rounds 2: a second round after workers see round-1 results — "gaps" fills contradictions and
    unanswered parts with targeted follow-ups, "critique" makes every worker review the others.
    rank (files mode): order files by relevance to the question before sharding; "auto" only when the
    corpus exceeds SWARM_RANK_CHARS, then the least relevant files over that budget are dropped (counted in the footer).
    serp: native organic search positions only; top-n defaults to 10, region omitted = unknown/provider default.
    Providers without native positions return unavailable with a reason, without calling a model.
  swarm-search mcp                      MCP server over stdio (Claude Code/Desktop, Codex, Antigravity, Gemini CLI)
  swarm-search mcp --http [--port 8787] [--host 0.0.0.0] [--token SECRET] [--files-roots dir1,dir2]
                                        MCP over Streamable HTTP (ChatGPT connectors, remote clients);
                                        files mode is off unless roots are given (or SWARM_FILES_ROOTS)
  swarm-search providers                Show which providers are usable on this machine
  swarm-search doctor [--cache-dir dir] [--mcp-config file]
                                        Free, read-only diagnostics; exits 1 only for fail
  swarm-search install <client> [--write]
                                        Print (or with --write apply) config for: ${CLIENTS.join(', ')}

Providers: auto | mixed | ${PROVIDERS.map((p) => p.id).join(' | ')}   (add ":model" to pin a model)
Env: SWARM_PROVIDER, SWARM_WORKERS (fixed default; unset = auto), SWARM_MAX_AUTO_WORKERS, SWARM_ROUNDS, SWARM_ROUND2,
     SWARM_TIMEOUT_MS, SWARM_SHARD_CHARS, SWARM_RANK, SWARM_RANK_CHARS, SWARM_RETRY_BACKOFF_MS, SWARM_HTTP_TOKEN, SWARM_HTTP_ALLOWED_ORIGINS, SWARM_FILES_ROOTS,
     SWARM_CLAUDE_MODEL, SWARM_CODEX_MODEL, SWARM_AGY_MODEL, SWARM_GEMINI_MODEL,
     SWARM_ANTHROPIC_MODEL, SWARM_OPENAI_MODEL, SWARM_GOOGLE_MODEL, SWARM_OPENROUTER_MODEL,
     SWARM_OPENROUTER_MIXED_MODEL (OpenRouter model in mixed mode), SWARM_CLAUDE_LEAN=0 (full Claude Code context for workers)
`;

function parseArgs(argv) {
  const flags = {};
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
    } else positional.push(a);
  }
  return { flags, positional };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);

  switch (cmd) {
    case 'doctor': {
      const { diagnose, doctorExitCode, formatCheck } = await import('../src/doctor.mjs');
      const invalid = positional.length || Object.keys(flags).some(key => !['cache-dir', 'mcp-config'].includes(key));
      const checks = invalid
        ? [{ status: 'fail', name: 'options', detail: 'expected doctor [--cache-dir dir] [--mcp-config file]', fix: 'swarm-search doctor' }]
        : await diagnose({ cacheDir: flags['cache-dir'], mcpConfig: flags['mcp-config'] });
      for (const check of checks) console.log(formatCheck(check));
      process.exitCode = doctorExitCode(checks);
      return;
    }
    case 'mcp': {
      if (flags.http) {
        serveHttp({
          port: Number(flags.port) || Number(process.env.PORT) || 8787,
          host: flags.host || (flags.token || process.env.SWARM_HTTP_TOKEN ? '0.0.0.0' : '127.0.0.1'),
          token: flags.token || process.env.SWARM_HTTP_TOKEN,
          filesRoots: parseRoots(typeof flags['files-roots'] === 'string' ? flags['files-roots'] : undefined),
        });
      } else serveStdio();
      return;
    }
    case 'providers': {
      const available = await detectAvailable();
      for (const p of PROVIDERS) {
        console.log(`${available.includes(p) ? '✓' : '✗'} ${p.id.padEnd(11)} ${p.label}${p.defaultModel ? ` — default model: ${p.defaultModel}` : ''}`);
      }
      if (!available.length) process.exitCode = 1;
      return;
    }
    case 'install': {
      const client = positional[0];
      if (!client) {
        console.error(`Usage: swarm-search install <${CLIENTS.join('|')}> [--write]`);
        process.exitCode = 2;
        return;
      }
      const plan = planInstall(client);
      console.log(`# ${plan.summary}\n`);
      console.log(plan.snippet);
      if (flags.write) {
        const where = await plan.apply();
        console.log(`\nApplied → ${where}`);
      } else {
        console.log('\n(dry run — add --write to apply)');
      }
      console.log(`\n${plan.after}`);
      return;
    }
    case 'run': {
      const query = positional.join(' ').trim();
      if (!query) {
        console.error('run: question is required');
        process.exitCode = 2;
        return;
      }
      const { markdown, report } = await swarmSearch({
        query,
        workers: flags.workers,
        budget: flags.budget,
        provider: flags.provider,
        model: flags.model,
        paths: flags.paths ? String(flags.paths).split(',') : [],
        mode: flags.mode,
        serp: flags.serp,
        topN: flags['top-n'],
        region: flags.region,
        synthProvider: flags['synth-provider'],
        synthModel: flags['synth-model'],
        language: flags.language,
        rounds: flags.rounds,
        round2: flags.round2,
        rank: flags.rank,
        onProgress: (m) => process.stderr.write(`· ${m}\n`),
      });
      if (flags.json) console.log(JSON.stringify({ markdown, report }, null, 2));
      else console.log(markdown);
      return;
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(USAGE);
      return;
    default:
      console.error(`Unknown command "${cmd}"\n\n${USAGE}`);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(`swarm-search: ${err.message}`);
  process.exitCode = 1;
});
