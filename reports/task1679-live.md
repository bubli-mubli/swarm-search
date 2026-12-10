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

## Повтор с одинаковым сетевым бюджетом

Первая веточная попытка той же команды из раздела «Чистый `main`» (CLI из ветки, `SWARM_TIMEOUT_MS=18000`) вернула `1`, stdout пуст. Ошибка: `round 1 worker 1: arcodex-cli timed out after 18000ms`. В `files` это общий бюджет, поэтому до следующего провайдера не дошло. TLS-проба без авторизации через настроенный туннель вернула `0` и на хосте, и в `bwrap --share-net` (`TLSv1.3`).

Следующий прогон: один `swarm-search run` на каждой ревизии, сначала на чистом `main`, затем на `2531fd3c2cb18fb425e729ce12fa9f4a90eff86f`. Постоянные настройки CLI и домашние каталоги не менялись.

```bash
run_live() {
  timeout 145s env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u OPENROUTER_API_KEY -u GEMINI_API_KEY -u GOOGLE_API_KEY \
    SWARM_TIMEOUT_MS=115000 SWARM_RETRY_BACKOFF_MS=5 \
    swarm-search run 'How does pipeline_lock.py handle a stale lock?' \
    --mode files --paths "$HOME/agent-hq/repos/investments/pipeline_lock.py" \
    --workers 1 --rounds 1 --provider arcodex-cli --rank off --json
}
(cd "$HOME/agent-hq/repos/swarm-search" && run_live)

cd "$HOME/agent-hq/workspaces/nika/1679"
cli_bin=$(mktemp -d "$PWD/.scratch/task1679-cli.XXXXXX")
trap 'if test -L "$cli_bin/swarm-search"; then unlink "$cli_bin/swarm-search"; fi; rmdir "$cli_bin"' EXIT
ln -s "$PWD/bin/swarm-search.mjs" "$cli_bin/swarm-search"
export PATH="$cli_bin:$PATH"
run_live
```

- `main`: код `1`, 5 с, stdout пуст. Те же ошибки `execvp`, Bun и `/proc/self/exe`, что и с 18-секундным бюджетом.
- Ветка: код `0`, 56 с; после неуспешной попытки `arcodex-cli` воркер и синтезатор отработали через установленный `claude-cli`. Статус воркера `ok`, ответ соответствует проверке mtime, PID и перезаписи в `pipeline_lock.py:29`.
- Источник второго отказа `arcodex-cli` не определён: успешный CLI-прогон выводит только сообщение о переключении, `round 1 worker 1: arcodex-cli failed, trying next offline provider`. Он не засчитан как успешная живая проверка Arcodex.

Первые 300 символов ответа ветки (`markdown` из `--json`):

```text
**Direct answer:** Per Worker 1's reading of `pipeline_lock.py`, a lock is stale and gets overwritten in three cases: its file is at least `stale_sec` old (default 2 hours), its PID no longer exists under `/proc`, or its contents are corrupt or unreadable. Reclaiming is a plain overwrite with no ato
```

## Регрессия и изоляция

- Итоговый `tests/files-engine-isolation.test.mjs` на снимке `094559f`: код `1`, старые 3 сценария зелёные, новые 3 падают из-за отсутствия `proxy.mjs`, `.credentials.json` и `config.toml` в песочнице. На исправлении: код `0`, 6/6.
- `node --test test/files-*.test.mjs`: код `0`, 21/21, включая неизменённые проверки изоляции CLI и MCP.
- В новых сценариях с сетью сохранены `--clearenv`, PID/user namespaces и проверки недоступности оригинала, файлов рядом с рантаймом, в домашнем каталоге и рядом с разрешёнными настройками. Конфиг/логин монтируются как отдельные `--ro-bind`, без копий; `/work` только для чтения, логи пула в tmpfs. CLI без подходящих файлов сохраняют отдельный сетевой namespace.

## Повторная проверка после отказа ревью

- Чистый detached worktree `main` (`0c41899fa1836bc50f617d00866ef216e16ef90f`), без изменений ветки: `node --test test/synthesis-url-parens.test.mjs` → код `0`, 44/44. Тест `1307: files format failure checks references against each worker’s displayed slice` прошёл.
- Ветка до исправления (`2f9b27eb3f69371f633b3a5fc0dc6085f3c6dbac`, исходники те же, что в отклонённой ревизии `6a08c0a`): та же команда → код `1`, 43/44, одно падение. Условие прошлого отказа воспроизведено: `AssertionError [ERR_ASSERTION]`, actual=`synthesis`, expected=`synthesis format correction`.
- Причина: при бюджете фикстуры 8 000 символов на шард в `main` было два фрагмента `base.mjs` (строки 1–158 и 159–254). На ветке добавился третий (321–332); мок воркера понимает только первые два. Его ошибка попадает в файловый fallback по провайдерам, и первичный синтез не доходит до проверки формата и запроса коррекции.
- В `src/providers/base.mjs` объединена сборка монтирований и аргументов запуска. Снова два фрагмента (1–151 и 152–317), исходный тест 1307 не изменён. Политика доступа прежняя: отдельный сетевой namespace по умолчанию, доступ к сети только для CLI с теми же разрешёнными настройками; файловые монтирования рантаймов и настроек остаются read-only.
- В `tests/files-engine-isolation.test.mjs` добавлен точечный запуск неизменённого 1307, чтобы отдельная проверка рантаймов ловила и этот отказ. На старом `base.mjs` новый вход даёт код `1` с теми же actual/expected, на исправлении проходит.
- `node --test test/synthesis-url-parens.test.mjs tests/files-engine-isolation.test.mjs` → 51/51, включая 1307 и шесть проверок `bwrap`. Файл изоляции находится в `tests/`, а не в `test/`. `node --test test/files-*.test.mjs test/synthesis-timeout-986.test.mjs` → 35/35.

## Повторный живой поиск на исправлении

На `7db605e7cedccff690af613e75c8e67c7e87a8b4` использован CLI ветки. `PATH` содержал только `swarm-search` из рабочей копии, `node` и установленный `claude`; API-ключи из окружения не передавались. Проверен тот же вопрос к реальному `investments/pipeline_lock.py`, напрямую через провайдер, который отработал в предыдущем прогоне:

```bash
timeout --kill-after=8s 145s env -i HOME="$HOME" PATH="$cli_bin" \
  SWARM_TIMEOUT_MS=115000 SWARM_RETRY_BACKOFF_MS=5 \
  swarm-search run 'How does pipeline_lock.py handle a stale lock?' \
  --mode files --paths "$HOME/agent-hq/repos/investments/pipeline_lock.py" \
  --workers 1 --rounds 1 --provider claude-cli --rank off --json
```

Код CLI `0`, 37 с. Воркер `claude-cli` — `ok`; ответ объясняет проверку PID, возраста mtime и перезапись stale lock, в ответе 7 ссылок, сверенных с показанным срезом. Синтезатор дошёл до `synthesis format correction`, но модель снова вернула неверный формат: `SYNTHESIS_FORMAT`, `Invalid citation number or range`. Поэтому ответ выдан через fallback по отчётам воркера. Дополнительная проверка отсутствия `synthesisFailure` не прошла; требование задачи (ответ и код CLI `0`) выполнено. Живой Arcodex в этом повторном прогоне не проверялся.

## Закрытие условия ревью

Единственный полный `npm test` запущен после целевых и живой проверки, потому что ревью отказало на полном наборе. На `8a211462726658229e90781561227e23f940e8f6` (исходники те же, что на `7db605e`) код `0`, 323/323, пропусков и падений нет. Неизменённый 1307 прошёл и в полном наборе: расхождение actual=`synthesis`, expected=`synthesis format correction` из отказа закрыто.

`COMMIT` — ревизия исправленных исходников в живом прогоне; последующие коммиты меняют только этот отчёт.

ENGINE_ACTUAL=codex
COMMIT=7db605e7cedccff690af613e75c8e67c7e87a8b4
BRANCH=hq/nika/1679
FILES_CHANGED=src/providers/base.mjs, tests/files-engine-isolation.test.mjs, reports/task1679-live.md
TESTS=целевые 51/51; соседние 35/35; npm test 323/323; investments exit 0 (fallback по проверенным ссылкам)
FAILED_TESTS=0
FAILS_ON_OLD=true
OPEN_QUESTIONS=Отвязать фикстуру 1307 от размера base.mjs отдельной задачей? По умолчанию оставить исходный тест без изменений.
