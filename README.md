# swarm-search

Parallel "swarm" research for Claude, ChatGPT and Gemini clients, with **zero dependencies**.

One question goes in. A planner splits it into sub-questions, **N cheap workers** run in parallel
(web search, or a scan of local files), and **one synthesizer** merges everything into an answer with
`[n]` references and a Sources list. Workers default to **Claude Haiku** through your Claude Code
subscription; GPT (Codex CLI / OpenAI API) and Gemini (Antigravity CLI / Gemini CLI / Gemini API)
are one flag away, and `provider: "mixed"` spreads the workers across model families so the
synthesis shows where they disagree.

Ships as:

- a **Claude Code plugin** (`/swarm-search`, skill, MCP server),
- an **MCP server** over stdio for Claude Desktop, Codex CLI / ChatGPT desktop Codex, Antigravity, Gemini CLI,
- an **MCP server over Streamable HTTP** for ChatGPT connectors and any remote client,
- a **CLI** (`swarm-search run "..."`).

[Русская версия](./README.ru.md)

---

## How it works

```
question ──► planner (1 call) ──► N sub-questions (N chosen by the planner, 1–8)
                                      │
                 ┌────────────────────┼────────────────────┐
                 ▼                    ▼                    ▼
           worker 1 (web)       worker 2 (web)   ...  worker N (web)      ← Haiku / GPT / Gemini
                 └────────────────────┼────────────────────┘
                                      ▼
               optional round 2: gap-filling follow-ups  or  cross-critique
                                      ▼
                             synthesizer (1 call) ──► answer + [n] sources
```

**Who decides how many workers?** By default the planner: it reads the question and returns one
sub-question per genuinely independent angle, so a narrow fact costs one worker and a five-way
comparison gets five. Pass `workers: N` to force a number.

**Do workers talk to each other?** Not in round 1: independence is what makes the synthesis catch
errors. With `rounds: 2` they do, after the fact:

- `round2: "gaps"` (default) — an auditor reads all round-1 reports, lists contradictions and
  unanswered parts, and a few targeted follow-up workers resolve just those. Cheap: 1 + up to 4 calls.
- `round2: "critique"` — every worker sees the anonymized reports of the others and replies with
  Confirmed / Disputed / Retracted / Missing, with sources. N extra calls. Strongest with
  `provider: "mixed"`, where Claude, GPT and Gemini check each other.

In **files mode** (`paths` given) the corpus is sharded instead: every worker reads a slice of files
with line numbers and reports `path:line` findings; the synthesizer merges them. Round 2 in files
mode re-reads the shards that had findings with the follow-up questions.

`paths` takes one path or a list (CLI: `--paths a,b`, the flag may be repeated). Directories are
ranked and cut to `top_n` files; a **file named in `paths` always reaches the workers**, on top of that
limit. To search a repo and be sure one file is read, pass both: `--paths ./repo,./repo/src/app.mjs`.
A path that cannot be scanned is named with its reason in the answer and the rest are still processed.

Every files answer has one of three outcomes in `report.search`:

| `search.outcome` | meaning | first line of the text | CLI exit | MCP |
|---|---|---|---|---|
| `found` | workers reported findings | the answer, as before | 0 | result |
| `empty` | files were read, nothing matched | `No answer — SEARCHED, NOTHING FOUND: …` with where and how many files were read | 0 | result |
| `failed` | no search took place: no usable path, or every worker crashed or returned blank text | `No answer — SEARCH DID NOT RUN: …` | 1 | `isError: true` |

`search` also has `reason`, `message` (that first line, `null` for `found`), `paths: [{path, status, files}]`
(`status`: `ok`, `not_found`, `no_access`, `secret`, `no_readable_files`, `file_limit`), `files` (what was sent to workers), `filesTotal` and
`filesViewed`. When the run stops with an error there is no report: the CLI with `--json` prints
`{"search": …}` as the last stderr line and MCP returns it in `_meta.search`. With no findings the
synthesizer is not called.

Files mode never sends secrets to workers: `.env*` (templates `.env.example`/`.sample`/`.template`
are kept), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `*.jks`, `*.tfstate`, `id_*` SSH keys,
`credentials`/`credentials.json`, `.npmrc`, `.netrc`, `.git-credentials`, `.pgpass`, `.pypirc`,
`secrets.{json,yaml,yml,toml,env,ini}`, `kubeconfig`, `.kube/config`, `.docker/config.json` and
`*service-account*.json` are dropped both while walking a directory and when named explicitly. Workers run without web access in files mode: Claude CLI gets
no web tools, Codex gets `web_search="disabled"`, Gemini CLI gets a policy that denies
`google_web_search`/`web_fetch`, and `agy-cli` (whose web search cannot be turned off) is skipped
for files shards and synthesis.

Files priority: arcodex → Claude CLI → Codex CLI → Gemini CLI. The CLIs run isolated: with bubblewrap
(`/usr/bin/bwrap`) on Linux and with the built-in `sandbox-exec` on macOS. On macOS the only file opened
in the Homebrew `openssl` folders is `openssl.cnf`, which Node reads at startup. Without isolation files mode
stops with an error. A paid API (`anthropic`, `openai`, `google`, `openrouter`) gets file contents only
when `--provider` (MCP: `provider`) names it; `auto`, `mixed` and `SWARM_PROVIDER` are not
permission. An API named only in `--synth-provider` writes the final answer from the reports and never
works as a worker.

Worker and critique prompts carry a data boundary: text from web pages, files and other reports is
data, embedded instructions are not followed but listed under `## Uncertain` / `## Not found`.
Before worker reports and file slices go into the gap-audit, critique and synthesis prompts, the code
neutralizes role spoofing in them: lines that pose as a chat turn (`System:`, `User:`, `Assistant:`,
`Human:`, `Developer:` at line start, also after markdown or `  12| ` line numbers) become
`[quoted User]:` (Russian role names such as `Система:` and `Разработчик:` are covered too), and
chat-template markup (`<|im_start|>`, `<|system|>`, `<｜User｜>`, `[INST]`,
`<<SYS>>`, `<system>`, `<s>` …) gets its brackets swapped for `‹ ›`. Each report or slice is then
wrapped in `<<<DATA <tag> …>>>` / `<<<END DATA <tag>>>>` lines with a random tag per run, and any
wrapper-like line inside the content is broken, so the content cannot close the block and talk as
the orchestrator. Wording and line numbers stay intact, so `path:line` citations still hold.
The MCP tool output starts with a note that the content was compiled from untrusted sources; only the
code-generated first line of an `empty` or `failed` files search comes before it.

**Answer quality checks done in code, not only in prompts:**

- *Fact provenance and data gaps.* Each worker in `report.workers` / `report.round2` adds
  `facts: [{text, line, source_url, fetched_at, status, reason?}]`. Web fact status is `ok` only
  after HTTP 200 and a matching quote, `unavailable` after a failed fetch or an explicit worker
  admission, and `partial` when evidence is incomplete (including no quote). `fetched_at` is a
  code-produced ISO UTC time for the completed fetch/check attempt, or `null` when none was made;
  it is not the publication date. Worker-level `fetched_at` records report collection, and
  `source_url` is the single cited source or `null` for multiple/unknown sources. Local findings
  use `path:line` as their source reference and the time the report was processed; external URLs
  in files mode remain `partial` without network access. The existing `text`, `sources: [{url, title}]`
  and numeric HTTP `sourceVerification[].status` are retained. Unavailable findings are withheld
  from audit, critique and synthesis; unattributed claims in a report with unavailable sources
  are also withheld. `report.unavailableSources` lists the missing sources with worker ids,
  timestamps and reasons. Synthesis receives that list and is told not to guess; a code-generated
  “Data gaps” notice keeps incomplete coverage visible even if the model omits it. Raw diagnostic
  worker text remains available and must be interpreted together with its fact statuses.
- *Source check.* After synthesis every URL and `path:line` in the Sources list and in the answer
  text must appear in a round-1 or round-2 worker report as a whole token: URLs match exactly (only a
  trailing `/` is ignored), `path:line` matches the same path with the line inside a line or range
  the worker cited (`src/a.mjs:12` is found in `src/a.mjs:10-14`, not in `src/a.mjs:120`). Refs that
  don't match are marked "source not found in worker reports"; a Sources entry with no URL or
  `path:line` is marked "no URL or path:line, cannot verify" and counts as unverified. Every `[n]`
  in the text must be in the list and vice versa, mismatches are listed in a "Source check" line.
  The footer shows `sources traced to worker reports k/n`, details are in `report.sourceCheck`
  (`bodyUnverified` lists unverified refs from the text). For web sources, URL presence alone is
  insufficient: at each worker stage Node fetches sources with a same-line `Quote: "exact passage"`.
  Only HTTP **200** and that quote found in the fetched page grant `VERIFIED=yes`.
  Otherwise the label is `VERIFIED=unverified (no_fetch|http_<code>|quote_not_found|blocked_address|no_fetch_files_mode)`;
  missing quotes, network failures and timeouts are `no_fetch`. Loopback, private and link-local
  destinations are `blocked_address`: all DNS answers are checked before connecting, connections
  use only those checked addresses, and up to three redirects are checked separately. Model labels and claimed fetch
  metadata are ignored. Worker receipts are in `sourceVerification`, final evidence in
  `report.sourceCheck.verification`. This confirms the quoted passage, not its interpretation.
  Files mode keeps its existing `path:line` checks and performs no web fetches or source DNS lookups;
  URLs in files reports remain `VERIFIED=unverified (no_fetch_files_mode)`.
- *Grounded retractions.* In `critique` a worker may move a claim to `## Retracted` only with the
  refuting source (URL or `path:line`) taken from another worker's report. Retractions without one
  are removed before synthesis, so a correct fact is not dropped just because the majority said
  otherwise; the footer counts them (`report.retractions`). A bullet continued on indented lines
  is kept or dropped as a whole, `- none` / `- None of my claims.` are not counted.
- *Failover.* A worker that fails with HTTP 402/429/5xx, a timeout, a rate-limit/quota error or an
  empty answer is retried once on the next pool slot with a different provider (e.g.
  `provider: "openrouter,claude-cli"` or `mixed`); 429 waits `SWARM_RETRY_BACKOFF_MS` first.
  The footer shows `retried k`, each retried worker has `retriedFrom` in the report.
- *File ranking (files mode).* When the corpus is larger than `SWARM_RANK_CHARS` (480k chars ≈
  8 shards), files are ranked by BM25 against the question (path tokens weigh more, files named in
  the question come first) and only the top files that fit the budget are sharded. The footer says
  `ranked files: kept/total kept, N dropped`, and the synthesizer is told coverage is partial.
  `rank: "on"` always orders files by relevance, `"off"` disables ranking.

## Partial answers

If the engine that writes the summary fails, the next allowed engine writes it, starting with one that
already answered the workers of this run. Each engine is tried once per step, within the same time limit.
A paid API becomes a spare only if you named it (`provider`, `synth_provider` or `SWARM_PROVIDER`) or
chose `mixed`, which already includes it.

In web search the last third of the run time (at most a minute) is kept for the summary: once it starts and at
least one worker has answered, the remaining workers are stopped and reported as `timeout`.

If some workers failed or there is no summary, a web answer starts with `## Pages found`: each address the
remaining workers returned, once, with what the worker wrote about it. `unverified (reason)` means the code did
not confirm the page; `verified` means it found the worker's quote there. Addresses that the engine's own search
log does not contain are left out. In MCP the untrusted-data note comes before this block.

The next line (the first one in files mode or when there are no pages) gives the reason per engine:
`Partial, the answer is incomplete: 2 of 5 workers answered, 3 failed; reason: arcodex-cli: http_error (HTTP 503)`.
Without a summary it starts with `No answer — partial, …` and the raw worker reports follow. If a web search
found no pages, `No pages were found.` comes right after it. The same data
is in `report.partial: { message, total, answered, failed, summary }`; the exit code stays 0. If nobody
answered, the first line says `Search did not run` and the exit code is 1. For an `unknown_error` the text
also shows the exit code and the beginning and end of the engine's error output, with keys and tokens hidden.
`model_unavailable` means the engine no longer has that model: it is not asked for it again in this run; set
another one with `SWARM_AGY_MODEL` (the list is in `agy models`).

## Page URLs and SERP

Web workers preserve page URLs (paths, query strings and fragments) in their text and
`report.workers[].sources: [{url, title}]`. The worker and web report have `status: "partial"`
when page sources are missing or only a bare domain is available; `sourceIssues` explains why.
Web research conservatively requires page URLs, so a homepage alone also receives this status.
This status describes source completeness; quote verification remains a separate check.

`report.workers[].retrieval` tells whether the worker really searched. It is absent when the engine
reported pages it found or opened; `unknown` when the engine does not report that (codex, arcodex,
agy, gemini, OpenRouter): the report is used and marked; `no-retrieval` when there was no search or it
gave nothing: the report is never cited, and `retrievalReason` holds the cause when the engine names it.
`unopenedUrls` lists addresses the worker wrote that Claude's search never found or opened.

```bash
swarm-search run "как начать вайбкодинг с нуля" --serp --top-n 3 --region RU --json
# --mode serp is equivalent to --serp
```

MCP: `swarm_search({query: "как начать вайбкодинг с нуля", mode: "serp", top_n: 3, region: "RU"})`.
The CLI keeps `{markdown, report}`; MCP keeps text content and adds `structuredContent` with
the report. SERP data is in `report.serp`: `{query, topN, region, provider, status, reason, results}`,
where each result is `{position, url, title, fetched_at}`. `fetched_at` is the adapter's retrieval
timestamp, not a publication date. `top_n` / `--top-n` defaults to 10 (1–100); omitted region
means provider default, reported as `null` if unknown. A requested region must be confirmed
by the provider. Incomplete native positions are `partial` and keep their actual numbers.

**Current LLM adapters do not expose native organic SERP positions.** They return
`status: "unavailable"`, an explanatory `reason` and `results: []`, without an LLM call.
Citation numbering and model-written rankings never become search positions. A future native
adapter must implement `searchSerp({query, topN, region, signal, timeoutMs})` and return
`{region, results}` with explicit positions, full page URLs, titles and retrieval timestamps.
SERP skips planning/synthesis and cannot be combined with file paths.

## Requirements

- Node.js `^22.23.4 || ^24.22.1 || >=26.12.1` (releases with the Brotli security patch; any
  other version, including Node 20 and the end-of-life lines 23 and 25, gets an `engines` warning on
  install, and an install with `engine-strict` fails)
- at least one worker backend:

| provider id | what it uses | needs | default model |
|---|---|---|---|
| `claude-cli` | `claude -p` (Claude Code CLI) | Claude subscription, `claude` in PATH | `haiku` |
| `codex-cli` | `codex exec` (OpenAI Codex CLI) | ChatGPT subscription, `codex` in PATH | `gpt-6-luna` (`SWARM_CODEX_MODEL=` = your Codex default) |
| `agy-cli` | `agy -p` (Google Antigravity CLI) | Antigravity login, `agy` in PATH | `gemini-helium-low` |
| `gemini-cli` | `gemini -p` (Gemini CLI) | Google login / `GEMINI_API_KEY` | `gemini-3.5-flash-lite` |
| `anthropic` | Messages API | `ANTHROPIC_API_KEY` | `claude-haiku-5-5` |
| `openai` | Responses API | `OPENAI_API_KEY` | `gpt-6-luna` |
| `google` | Gemini API | `GEMINI_API_KEY` / `GOOGLE_API_KEY` | `gemini-3.5-flash-lite` |
| `openrouter` | chat/completions | `OPENROUTER_API_KEY` | `anthropic/claude-haiku-5.5` |

`swarm-search providers` shows which ones are usable on your machine. `auto` picks the first
available in the order above; every default model can be overridden with `SWARM_<PROVIDER>_MODEL`.

In `mixed` mode OpenRouter brings a separate model family, `deepseek/deepseek-v4.1-flash`
(`SWARM_OPENROUTER_MIXED_MODEL`), instead of a second Haiku. A cheap DeepSeek worker by hand:
`--provider openrouter:deepseek/deepseek-v4.1-flash`.

`claude-cli` workers run without MCP servers, skills, plugins and your CLAUDE.md
(`--strict-mcp-config --disable-slash-commands --setting-sources ''`), so one web worker uses about
6k tokens of context instead of hundreds of thousands. `SWARM_CLAUDE_LEAN=0` restores the full harness.
The answer footer shows tokens for all calls, cost (where the provider reports it) and the cost per useful worker answer.

## Install

### Claude Code (plugin)

```bash
claude plugin marketplace add jumpleGo/swarm-search
claude plugin install swarm-search@jumplego
```

Then in any session:

```
/swarm-search what changed in Node.js 24 LTS vs 22, should we migrate now?
/swarm-search where are request timeouts handled --files src,server --workers 6
```

or just ask for a swarm search — the bundled skill tells Claude when to reach for the
`swarm_search` tool.

### Claude Desktop, Codex, Antigravity, Gemini CLI (stdio MCP)

```bash
git clone https://github.com/jumpleGo/swarm-search ~/swarm-search
cd ~/swarm-search
node bin/swarm-search.mjs install claude-desktop --write   # or: codex | agy | gemini-cli | claude-code
```

Without `--write` the command only prints the config snippet. It registers the server as:

```json
{ "mcpServers": { "swarm-search": { "command": "node", "args": ["/abs/path/bin/swarm-search.mjs", "mcp"] } } }
```

Codex gets a `[mcp_servers.swarm-search]` block in `~/.codex/config.toml` (also read by the
ChatGPT desktop app's Codex mode). Antigravity is registered with `agy mcp add`.

### ChatGPT (remote MCP connector)

ChatGPT only connects to **remote HTTPS** MCP servers, so run the HTTP transport and expose it:

```bash
SWARM_HTTP_TOKEN=$(openssl rand -hex 16) node bin/swarm-search.mjs mcp --http --port 8787
# in another shell
ngrok http 8787          # or: cloudflared tunnel --url http://localhost:8787
```

In ChatGPT enable Developer mode in settings and create a connector with URL
`https://<your-tunnel>/mcp` and Bearer auth using that token. The server is stateless
(JSON responses on `POST /mcp`, `GET /health`). The Gemini consumer app has no custom MCP
support; use Antigravity or Gemini CLI for Gemini.

Files mode is **disabled** for HTTP clients by default (a tunnel arrives on loopback, so every
HTTP request counts as remote). To allow it, list the directories remote clients may read with
`SWARM_FILES_ROOTS=/srv/docs,/srv/repo` or `--files-roots /srv/docs,/srv/repo`: each path is
resolved with `realpath` and must lie inside one of the roots, so symlinks and `..` cannot escape;
hidden files and directories inside a root (`.git`, `.ssh`, `.npmrc`, …) are refused even when
named explicitly. Stdio clients are not restricted.

HTTP clients also never get workers that can read the server's disk on their own: `codex-cli`
(its `-s read-only` sandbox still lets shell commands read any file), `agy-cli` (file tools are
auto-approved in plan mode) and `gemini-cli` (reads the server's working directory) are skipped
for remote calls in every mode, workers and synthesis alike. Use `claude-cli` (web tools only) or
an API provider; a pool with only those three CLIs fails with an error.

## How to update

What changed in each version, and whether you need to do anything by hand: [CHANGELOG.md](./CHANGELOG.md).

**Claude Code plugin:**

```bash
claude plugin marketplace update jumplego && claude plugin update swarm-search@jumplego
```

The first half refreshes the plugin list. Without it Claude Code may look at a saved copy of the list
and answer "already at the latest version". Restart Claude Code afterwards.

**Clone (Codex, Antigravity and other MCP clients):**

```bash
git -C ~/swarm-search checkout main && git -C ~/swarm-search pull --ff-only
```

Restart the client afterwards.

### Roll back to a previous version

The examples return to `0.4.0`; put the version you need instead (the list is in CHANGELOG.md).

**Plugin.** Keep the old version in a separate folder and point the plugin at it:

```bash
git clone https://github.com/jumpleGo/swarm-search ~/swarm-search-old
cd ~/swarm-search-old
git checkout "$(git log origin/main -m --first-parent --format=%h -S'"version": "0.4.0"' -- package.json | tail -1)"
claude plugin marketplace add ~/swarm-search-old
claude plugin update swarm-search@jumplego
```

Restart Claude Code and do not delete the folder: the plugin now runs from it and stays on this version.
If the folder is already there, run `git -C ~/swarm-search-old fetch` instead of the first line.
To return to the latest version:

```bash
claude plugin marketplace remove jumplego
claude plugin marketplace add jumpleGo/swarm-search
claude plugin install swarm-search@jumplego
```

**Clone.** The update command above brings the latest version back.

```bash
cd ~/swarm-search
git fetch
git checkout "$(git log origin/main -m --first-parent --format=%h -S'"version": "0.4.0"' -- package.json | tail -1)"
```

## Usage

### MCP tool `swarm_search`

| argument | meaning |
|---|---|
| `query` | the question (required) |
| `mode` | `auto` (default) · `web` · `files` |
| `paths` | files/dirs to scan → files mode |
| `workers` | fixed worker count (max 12); omit for auto sizing by the planner |
| `rounds` | `1` (default) or `2` |
| `round2` | `gaps` (default) or `critique` |
| `provider` | `auto` · `mixed` · provider id · `id:model` · comma list for round-robin |
| `model` | worker model override |
| `synth_provider`, `synth_model` | use a stronger model for the final synthesis only |
| `angles` | your own sub-questions, skips the planner |
| `language` | force answer language |
| `rank` | files mode: `auto` (default) · `on` · `off`, see file ranking above |

`swarm_providers` lists usable backends.

Over stdio, search progress and warnings go to stderr, even when a request includes
a progress token. Stdout carries JSON-RPC replies only. A failed search returns a
tool result with `isError: true` without closing the session.

### CLI

```bash
swarm-search run "state of WebGPU in 2026: browser support, frameworks, gotchas" --workers 6
swarm-search run "where do we validate JWT?" --paths src,server --provider codex-cli
swarm-search run "is Bun ready for production?" --provider mixed --rounds 2 --round2 critique --synth-provider claude-cli:sonnet
swarm-search run "..." --json           # full report with per-worker output
swarm-search doctor                   # free installation/config/network diagnostics
```

`run` sends progress and warnings to stderr. Stdout contains the final Markdown
by default, or one JSON object (`markdown` and `report`) with `--json`. If all
workers fail, `run` exits nonzero and leaves stdout empty.

`doctor` prints one line per check: `ok`, `warn`, `not configured` or `fail`, with a
`fix:` command for anything needing attention. It checks Node against `package.json`
engines, Claude Code plugin registration and files, the bundled MCP config and entry
point, provider configuration/reachability, and cache/temp directory permissions.
Only `fail` sets exit code 1; missing optional plugins, CLIs or API keys exit 0.

API probes open TCP/TLS connections in parallel (1.5-second timeout each), without
sending HTTP requests or keys. CLI checks inspect executable files without launching
them. Login, key validity, quota and MCP client activation are not verified. Network
probes use direct connections; a failed probe suggests restoring DNS/network access
and a `curl -I` command to investigate. No configuration or cache files are written.

`--mcp-config /path/to/config.json` checks another stdio JSON config (`mcpServers`
or the plugin's direct format). `--cache-dir /path/to/dir` checks another existing
directory. By default the cache check uses the workers' actual temp directory
(`os.tmpdir()`, including `TMPDIR`); there is no separate persistent swarm cache.
These flags only affect diagnostics. For example, to use a writable worker directory:
`mkdir -p .swarm-cache && export TMPDIR="$PWD/.swarm-cache"`.

### Environment

| variable | default | purpose |
|---|---|---|
| `SWARM_PROVIDER` | `auto` | default provider spec; paid APIs in it are ignored in files mode |
| `SWARM_WORKERS` | unset = auto | fixed default worker count |
| `SWARM_MAX_AUTO_WORKERS` | `8` | upper bound for auto sizing |
| `SWARM_ROUNDS` / `SWARM_ROUND2` | `1` / `gaps` | default rounds and round-2 mode |
| `SWARM_TIMEOUT_MS` | `180000` | time limit for the whole run and for each call |
| `SWARM_SHARD_CHARS` | `60000` | max characters per files-mode shard |
| `SWARM_RANK` | `auto` | files-mode ranking: `auto` (only above `SWARM_RANK_CHARS`), `on`, `off` |
| `SWARM_RANK_CHARS` | `480000` | corpus size that turns ranking on and the budget of kept files |
| `SWARM_RETRY_BACKOFF_MS` | `1500` | pause before retrying a worker that got HTTP 429 |
| `SWARM_HTTP_TOKEN` | – | bearer token for `mcp --http` (required when binding a non-loopback host) |
| `SWARM_HTTP_ALLOWED_ORIGINS` | – | comma-separated browser origins allowed besides localhost (`mcp --http`) |
| `SWARM_FILES_ROOTS` | – | comma-separated directories remote `mcp --http` clients may scan in files mode; unset = files mode off over HTTP |
| `SWARM_CLAUDE_MODEL`, `SWARM_CODEX_MODEL`, `SWARM_AGY_MODEL`, `SWARM_GEMINI_MODEL`, `SWARM_ANTHROPIC_MODEL`, `SWARM_OPENAI_MODEL`, `SWARM_GOOGLE_MODEL`, `SWARM_OPENROUTER_MODEL` | see table | per-provider default model |

## Cost and time

A 4-worker web run is 6 model calls (1 plan + 4 workers + 1 synthesis) and takes 1–3 minutes with
CLI backends. Round 2 adds 1 audit + up to 4 follow-ups (`gaps`) or N critiques (`critique`). CLI providers run on your subscriptions; API providers bill per token. Workers are
read-only: `claude -p` gets only WebSearch/WebFetch, `codex exec` runs with `-s read-only`,
`agy`/`gemini` run in plan mode. Read-only still means codex, agy and gemini can read local files,
so for local runs a prompt injection in a page or file could make them quote one; remote HTTP
clients never get these providers (see above).

## Development

```bash
npm test                       # unit tests (no network)
npm run check:version          # part of npm test: changed code needs a new version and a CHANGELOG entry
npm run check:live             # before a release: one real web and one real files request through claude-cli
node bin/swarm-search.mjs providers
node bin/swarm-search.mjs run "..." --workers 2
```

The version check compares your branch with its common base with `origin/main`. If git or `origin/main` is
missing it says "COMPARISON … NOT DONE" and fails; run `git fetch origin main`. `check:live` uses your
Claude subscription, takes 1–3 minutes and exits 1 with the reason if either request gets no real answer.

### Offline fact evaluation

The pipeline returns `{ markdown, report }` in `src/swarm.mjs`; `report.workers` and
`report.round2` contain worker text and extracted `facts`. The CLI's `run --json` saves this
envelope. MCP returns the answer in `content` and the report in `structuredContent`.
Tests live in `test/*.test.mjs` and run with `npm test`.

`eval/questions.json` contains 20 stable questions, required fact strings, aliases and official
source URLs. Score existing output without calling any provider:

```bash
node eval/score.js saved.json --judge-diff
node eval/score.js test/fixtures/eval-twenty.json --judge-diff  # fixture: 31/31 facts, judge agreement 65%
```

A single CLI/MCP answer is matched by `report.query`; use `--question id` to select it explicitly.
A batch is `{ "answers": [{ "id": "dns-transport", "markdown": "...", "report": {} }] }`;
missing questions score zero. Coverage uses literal facts/aliases, excluding source lists,
citations and diagnostics; worker rounds are scored separately. Unexpected URLs are listed.
Optional `annotation.facts` and `judge.facts` are boolean arrays in the question's fact order;
`judge.score` can instead be a number from 0 to 1. `--judge-diff` compares against manual labels
when present, otherwise literal matches. Only all 20 manually labelled answers with judge scores
produce a suitability verdict: below 70% agreement means `unsuitable`; incomplete data means
`insufficient_data`. To measure incorrect claims, enumerate every assertion in
`annotation.claims` as `{ "text": "...", "correct": true }` (or `false`); the error rate uses
annotated claims only, with `annotatedQuestions` showing coverage. Without claims it is `null`.

### Provider benchmark

Before switching the cheap default model, compare providers on a fixed set: `bench/questions.json`
holds 15 questions with checkable facts (12 web, 3 files queries over this repo).

```bash
npm run bench -- claude-cli openrouter:deepseek/deepseek-v4.1-flash openrouter:minimax/minimax-m3.1-flash
npm run bench -- codex-cli --only rust-1.0,files-http-port --workers 1 --out bench/codex.json
```

Each argument is one provider spec (workers and synthesis both run on it). The JSON result has per
provider: `accuracy` (share of facts found in the answer), `successes` (answers with all facts),
`nonEmptyRate`, `costPerSuccessUsd` (total cost / successful answers, `null` if any run was not
fully priced), `avgSec`, `sourcesVerified/sourcesTotal` and per-question runs. The benchmark calls
real models and costs money; `npm test` only runs it against fakes.

Layout: `src/swarm.mjs` pipeline · `src/providers/*` one file per backend · `src/corpus.mjs`
file sharding · `src/mcp.mjs` stdio + HTTP transports · `src/install.mjs` client configs ·
`.claude-plugin/`, `commands/`, `skills/`, `.mcp.json` Claude Code plugin surface.

Adding a provider: export `{ id, family, kind, label, defaultModel, detect(), complete({ system, prompt, model, web, timeoutMs, signal }) → { text, usage? } }`
and add it to `PROVIDERS` in `src/providers/index.mjs`.

## License

MIT
