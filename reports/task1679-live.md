# #1679 — живая проверка режима `files`

## Чистый `main`

Установленный `swarm-search` разрешается в `~/agent-hq/repos/swarm-search/bin/swarm-search.mjs`. Рабочая копия чистая, `main` = `0c41899fa1836bc50f617d00866ef216e16ef90f`.

```bash
cd "$HOME/agent-hq/repos/swarm-search"
timeout 95s env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u OPENROUTER_API_KEY -u GEMINI_API_KEY -u GOOGLE_API_KEY \
  SWARM_TIMEOUT_MS=18000 SWARM_RETRY_BACKOFF_MS=5 \
  swarm-search run 'How does pipeline_lock.py handle a stale lock?' \
  --mode files --paths "$HOME/agent-hq/repos/investments/pipeline_lock.py" \
  --workers 1 --rounds 1 --provider arcodex-cli --rank off --json
```

Код `1`; stdout пуст (первых 300 символов ответа нет). stderr:

```text
swarm-search: All 1 workers returned nothing.
- arcodex-cli: arcodex-cli: files sandbox for arcodex exited with code 1
bwrap: execvp /home/painsearchdev/agentrouter-pool/bin/arcodex: No such file or directory
- claude-cli: files sandbox for claude exited with code 134
panic(main thread): abort() called
- codex-cli: files sandbox for codex exited with code 1
Error loading config.toml: no /proc/self/exe available. Is /proc mounted?
found=0, empty=0, failed=4 (unknown_error=3, auth_error=1)
```

## Шаг 1 — проверка движков

Проверки запускались с установленными бинарниками, `bwrap --clearenv`, отдельными PID/user namespaces и пустым `$HOME`. Содержимое файлов входа не выводилось. Синтетический HTTP-приёмник возвращал `401`; запросы не отправлялись к платным API.

| Движок | Команда и результат | Необходимый доступ |
| --- | --- | --- |
| `arcodex` | `arcodex --version`: без `config.json` → `1` (`Cannot find module`), только с `config.json` → `1` (нет `proxy.mjs`), с обоими → `0`. `node:net.connect` к настроенному loopback-туннелю: `--unshare-net` → `1` (`ECONNREFUSED`), `--share-net` → `0`. | `config.json` и `proxy.mjs` в родителе `bin/`, `codex` в PATH, приватный каталог `logs`, адрес `AGENTROUTER_CONNECT`. Для вывода версии `state.json` и логин Codex не нужны. |
| `codex` | `codex --version` → `0` (`0.167.0`); `codex login status` с пустым домом и с `config.toml` → `1` (`Not logged in`). С синтетическим `auth.json` и `cli_auth_credentials_store="file"` → `0`. `codex exec --ephemeral --skip-git-repo-check -s read-only` с локальной фикстурой: `--unshare-net` → тайм-аут `124`, ноль POST; `--share-net` → `1`, один POST `/v1/responses`. | `config.toml` для настроек; `auth.json` для файлового входа. На хосте `auth.json` отсутствует. Сетевой доступ нужен для инференса, не для проверки входа. |
| `claude` | `claude auth status` без файлов → `1`, `loggedIn=false`; только с `.claude/.credentials.json` → `0`, `loggedIn=true` (`claude.ai`). Добавление `.claude.json` ничего не меняет. `claude -p --tools '' --setting-sources ''` с локальной фикстурой: `--unshare-net` → `124`, ноль POST; `--share-net` → `124`, четыре POST `/v1/messages` (повторы на `401`). | `.claude/.credentials.json`; `.claude.json` и пользовательские settings не нужны для штатного lean-режима. Сеть нужна для инференса. |

Целевые проверки: `node --test tests/files-engine-isolation.test.mjs` и `node --test test/files-*.test.mjs`. Порог: живой ответ ветки на том же файле при сбое `main`, обе группы тестов зелёные, проверка недоступности посторонних файлов сервера не ослаблена. Полный `npm test` не запускается.
