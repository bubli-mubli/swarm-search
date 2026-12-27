# Changelog

## Unreleased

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
