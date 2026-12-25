# Changelog

## Unreleased

- Files mode reports `search.outcome`: `found`, `empty` or `failed`; the last two lead the text, and `failed` exits 1 (MCP: `isError`).
- Files named in `paths` always reach the workers; paths that cannot be scanned are named in the answer.

## [0.3.1] - 2026-11-08

- Neutralized role spoofing in untrusted content before synthesis.
- Added project metadata, a Dockerfile, and a threat model for Anthropic OSS Scanner.
