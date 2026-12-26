---
name: swarm-search
description: "Does: broad, multi-angle web research or a scan of a large local codebase/doc set via `swarm_search` (parallel workers + one synthesizer) for a sourced summary. Does not: edit/run tasks, answer single-fact or in-context questions, search the internet in files mode, scan project code in web mode, or provide a model second opinion — use `council`. Choose another mode or tool: files mode + `paths` for project code, web mode for the internet, serp mode for native organic positions, ordinary search/context for one fact, `council` for a second opinion. Next: call `swarm_search` with the matching mode; if no provider is available, call `swarm_providers`."
---

# Swarm search

The `swarm_search` tool (MCP server `swarm-search`) does map-reduce research:

1. a planner splits the question into N sub-questions,
2. N workers run in parallel — web search (default) or a scan of local files when `paths` is given,
3. one synthesizer merges the reports into an answer with `[n]` references and a Sources list.

## When to call it

- Broad research: "what is the current state of X", "compare A vs B vs C", "risks and criticism of Y".
- Facts that change over time: versions, prices, benchmarks, release dates.
- Scanning a big repo or docs folder for a pattern, a behaviour, or every place something happens
  (`paths: ["src", "docs"]`) — much cheaper than reading the files yourself.
- Cross-model sanity check: `provider: "mixed"` spreads workers across Claude, GPT and Gemini so the
  synthesis shows where model families disagree.

## When NOT to call it

- Single-fact lookups a normal web search answers in one step.
- Anything already answerable from the conversation or a couple of files.
- Tasks that need actions (edits, commands) — the swarm is read-only.

## How to call it

Minimal: `swarm_search({ query })`. Useful options:

| arg | meaning |
|---|---|
| `paths` | list of directories/files to scan → files mode. A file named here always reaches the workers, on top of the `top_n` ranking: to be sure it is read, pass it next to its directory (`["src", "src/app.mjs"]`). Relative paths resolve from the directory the server (or CLI) was started in; for any other folder pass an absolute path |
| `mode: "serp"` | first organic search positions, or explicit `unavailable` with a reason; skips planner and synthesis |
| `top_n` / `region` | SERP: number of positions (1–100, default 10) and provider region, e.g. `RU`; omitted region may be unknown |
| `workers` | omit → auto: the planner decides how many independent angles the question has (1–8). Pass a number only when the user asked for one |
| `rounds` | `1` (default) or `2`. Use 2 when the question is contested, the answer depends on conflicting sources, or `provider` is `mixed` |
| `round2` | `gaps` (default, cheap: auditor + a few follow-up workers) or `critique` (every worker reviews the others; N extra calls) |
| `budget` | `fast` = 1 worker × 1 round; `deep` = 4 workers × 2 rounds; `extended` = 8 workers × 2 rounds. Omit for legacy auto sizing; `mode: "fast"` also works as a shortcut when no files/web/serp selector is needed |
| `provider` | `auto` (first available), `mixed` (one per model family), or an id like `claude-cli`, `codex-cli`, `agy-cli`, `anthropic`, `openai`, `google`, `openrouter`; `id:model` pins a model |
| `synth_provider` / `synth_model` | stronger model for the final synthesis only |
| `angles` | your own sub-questions, skips the planner |
| `language` | force answer language |

Use `budget: "fast"` for one claim, `"deep"` for contradictions, and `"extended"` to check alternatives.
Without `budget`, leave `workers` unset so a narrow factual question costs one worker and a broad comparison
gets one per facet. Add `rounds: 2` for "is X true / which is better / people disagree" questions;
prefer `round2: "critique"` together with `provider: "mixed"` so different model families check each other.

Before calling, tell the user in one line that a swarm search is running and may take a few minutes.
Return the tool output verbatim; it is already formatted. Never restate the findings without the
`[n]` references — the sources are the point.

For web sources, `VERIFIED=yes` means code fetched HTTP 200 and found the worker's exact quote
in the page body. `VERIFIED=unverified` includes a reason (`no_fetch`, `http_<code>`,
`quote_not_found`, `blocked_address` or `no_fetch_files_mode`); preserve it and do not present
that source's claims as checked facts. Internal addresses are blocked, including redirect targets.
Files mode performs no source fetch or DNS lookup; URLs remain unverified.

For requests for the first N organic search results, use `mode: "serp"`. Preserve native
`position`, full `url`, `title`, `fetched_at` and search region from `structuredContent.serp`.
Current LLM adapters return `unavailable` because they do not expose native SERP positions;
never number domains or citations as a substitute. A `partial` web result means page sources
are missing or incomplete; preserve this status and the full page URLs without shortening paths.

In files mode check `structuredContent.search.outcome` (or the first line of the text) before using the answer:
`found` — findings; `empty` ("SEARCHED, NOTHING FOUND") — the listed files were read and nothing matched, so say
where and how many files were read, not that the thing does not exist; `failed` ("SEARCH DID NOT RUN") — no path or
no worker answered, so report the reason and do not treat it as a negative result. Paths that were not scanned are
named in the answer; fix them or tell the user.

In web mode there is no `search.outcome`. A tool result with `isError: true` (no `structuredContent`) means the
search failed. Otherwise check `structuredContent.sourceSummary`: `found: 0` with `failed: 0` — searched, nothing
found; `found: 0` with `failed` above 0 — sources failed, not a negative result. With `found` above 0 the line
"The reports do not support an answer" means the search ran but did not answer the question. Do not judge by
"No answer — workers failed: N/M" alone: it also counts workers that found nothing.

For a script, use the CLI instead of the tool, with the question first and flags after it:
`swarm-search run "$question" --json` (add `--paths /abs/a.mjs,/abs/b.mjs` for files mode; if the command is not on
`PATH`: `node ${CLAUDE_PLUGIN_ROOT}/bin/swarm-search.mjs run "$question" --json`). Stdout is one JSON object
`{markdown, report}`, where `report` is the same object as `structuredContent`; progress goes to stderr. Exit code 1
means the search failed and stdout may be empty; 2 means a wrong call (no question). "Nothing found" exits 0, but so
can a web search whose sources all failed: on exit 0 still check `report.sourceSummary` as above.

The question is plain text: quotes and newlines are kept, and swarm-search sets no length limit of its own. In the
CLI pass it as one quoted argument that does not start with `--`, otherwise it is read as a flag.

If the tool answers "No LLM provider available", run `swarm_providers` and relay which CLI/API key
the user needs to set up.
