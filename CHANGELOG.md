# Changelog

## Unreleased

## [0.5.6] - 2026-12-28

- An incomplete web answer (some workers failed or there is no summary) now starts with the pages the other workers found: the address, what the worker wrote about it, and whether the code confirmed the quote. The line about the incomplete answer and the reasons follow. If there are no pages, the answer says so.
- In MCP such an answer starts with the note about untrusted data, because the page descriptions come from the web.
- Complete answers, files search, commands, options, MCP fields and the skill did not change. Nothing to do by hand after the update.

## [0.5.5] - 2026-12-28

- Files search on macOS: in the Homebrew `openssl` folders the sandbox now lets the engines read only `openssl.cnf`, the file Node needs to start. Version 0.5.2 opened the whole folder, including `private` and `certs`.
- New tests repeat the macOS failure from 0.5.1, when Codex and arcodex handed files search over to Claude, and check that each now answers itself. They ran on Linux with a stand-in for the macOS sandbox, not yet on a Mac.
- Linux, web search, commands, MCP and the skill did not change. Nothing to do by hand after the update.

## [0.5.4] - 2026-12-28

- Antigravity is asked for a model that exists: the default is now `gemini-helium-low`, because `gemini-3.8-flash-low` no longer exists there. If you set `SWARM_AGY_MODEL` yourself, check that the name is still in `agy models`.
- A model the engine does not know is a separate reason, `model_unavailable`, with the model name and the engine's own message. The same name is not asked for again in this run, and another allowed engine answers instead.
- When the Antigravity quota is used up, web search moves on to the other free engines.
- The summary no longer loses its time to slow workers. In web search the last third of the run (at most a minute) is kept for it: once at least one worker has answered, the rest are stopped and shown as `timeout`.
- Commands, options, MCP fields and the skill did not change. Nothing else to do by hand after the update.

## [0.5.3] - 2026-12-28

- If the engine that writes the summary fails, the next allowed engine writes it, starting with the one that already answered the workers. Before, one failure could leave you with raw reports although another engine was working. A paid API is not used as a spare unless you named it.
- If some workers failed or there is no summary, the first line says so: "Partial, the answer is incomplete: 2 of 5 workers answered, 3 failed; reason: …". If nobody answered, it says "Search did not run" with the reasons.
- Instead of a bare `unknown_error` you see the exit code and the engine's own message. Keys and tokens are hidden.
- JSON and MCP reports have a new optional field `partial`. Commands, options and the skill did not change. Nothing to do by hand after the update.

## [0.5.2] - 2026-12-28

- Files search on macOS: Codex and arcodex should now answer themselves instead of falling back to Claude. The sandbox lets them read the Homebrew `openssl` settings of any version (it knew only `openssl@3`), and lets the arcodex proxy read the files next to it that it needs: `package.json`, `request-body.mjs`, `state.json`, `pauses.json`, `waf.json`. All of this is read-only; your other files stay closed. Checked by tests of the sandbox rules on Linux, not yet on a Mac.
- Tests no longer fail on macOS because of a `package.json` above the test CLIs.
- Linux, web search, commands, MCP and the skill did not change. Nothing to do by hand after the update.

## [0.5.1] - 2026-12-27

- README has a "How to update" section: one command for the Claude Code plugin, one for a clone (Codex, Antigravity), and how to go back to a previous version.
- Every change of behavior now has to come with a new version and a note here; a test fails otherwise. So "already at the latest version" will no longer hide new code.
- Before a release `npm run check:live` asks one real web and one real files question through Claude CLI.
- Search itself did not change.
- **What to do by hand:** update with `claude plugin marketplace update jumplego && claude plugin update swarm-search@jumplego`. The second half alone may still answer "already at the latest version" because Claude Code keeps a saved copy of the plugin list.

## [0.5.0] - 2026-12-27

- Files search works on macOS for free: Claude, Codex and arcodex run on your subscription inside the system `sandbox-exec`. They cannot read your other files and can write only to a temporary folder and what they need to start.
- Files search never sends your files to a paid API on its own, on any system. If no free engine works, it stops and says which ones, why, and what to do.
- **What to do by hand:** if you want a paid API in files search, name it every time: `--provider anthropic` (also `openai`, `google`, `openrouter`; in MCP the `provider` field). `auto`, `mixed` and `SWARM_PROVIDER=anthropic` do not count as permission. An API named in `--synth-provider` only writes the final answer from the workers' reports; it never reads files as a worker. `--provider claude-cli` no longer switches to the Anthropic API when a key is set; write `--provider claude-cli,anthropic` to allow it (the API then answers in place of Claude CLI, as before).
- Web search and Linux isolation did not change.

## [0.4.0] - 2026-12-27

- Web search through the free engines answers with links again instead of "No answer". The pages Claude found and opened are now passed on to the answer.
- Codex, arcodex, Antigravity, Gemini CLI and OpenRouter do not tell which pages really opened. Their reports are now used and marked "retrieval unknown", not treated as "no sources".
- An address the model made up, or a page that failed to open, is not counted as a source.
- If the engine did not search at all, the answer says "Search did not run" and why.
- Nothing to do by hand after the update.
- Files mode reports `search.outcome`: `found`, `empty` or `failed`; the last two lead the text, and `failed` exits 1 (MCP: `isError`).
- Files named in `paths` always reach the workers; paths that cannot be scanned are named in the answer.

## [0.3.1] - 2026-11-08

- Neutralized role spoofing in untrusted content before synthesis.
- Added project metadata, a Dockerfile, and a threat model for Anthropic OSS Scanner.
