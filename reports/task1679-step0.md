# Шаг 0 — сбой запуска воркеров `files` (#1679)

Проверено на чистой распаковке `git archive main -- bin src package.json`, ревизия `0c41899fa1836bc50f617d00866ef216e16ef90f`. В `$snapshot/path` имя `swarm-search` указывает на CLI из распаковки, а `node`, `arcodex` и `claude` — на установленные команды. Корпус — один исходный файл из реального проекта `investments`. Ключи, сохранённые логины и сетевой доступ к моделям не использовались.

```bash
project="$HOME/agent-hq/repos/investments"
cd "$snapshot"
env -i HOME="$snapshot/home" TMPDIR="$snapshot/tmp" \
  PATH="$snapshot/path:/usr/bin:/bin" SWARM_TIMEOUT_MS=5500 SWARM_RETRY_BACKOFF_MS=5 \
  swarm-search run 'How does pipeline_lock.py handle a stale lock?' \
  --mode files --paths "$project/pipeline_lock.py" --workers 2 --rounds 1 \
  --provider arcodex-cli,claude-cli --rank off --json
```

Код CLI — `1`, stdout пуст. Один шард, две попытки провайдера. Существенные строки stderr:

```text
swarm-search: All 1 workers returned nothing.
- worker 1 (claude-cli): files mode: all offline providers failed; check installation, login or quota.
- arcodex-cli: arcodex-cli: files sandbox for arcodex exited with code 1
bwrap: execvp /home/painsearchdev/agentrouter-pool/bin/arcodex: No such file or directory
- claude-cli: files sandbox for claude exited with code 134
panic(main thread): abort() called
found=0, empty=0, failed=2 (unknown_error=2)
- Worker 1 (arcodex-cli): unknown_error
- Worker 1 (claude-cli:haiku): unknown_error
```

- `src/providers/base.mjs:55` находит launcher на хосте; `src/providers/base.mjs:74` монтирует его. `src/providers/base.mjs:67` не монтирует `/bin/zsh`, указанный в `#!` установленного `arcodex`, поэтому `execvp` в `src/providers/base.mjs:87` возвращает `ENOENT`, хотя файл launcher смонтирован. Родительский PATH очищается в `src/providers/base.mjs:64`; вложенный `codex` по имени также не попадёт в этот PATH автоматически.
- Бинарь Claude смонтирован и запускается, но нативная сборка Bun падает без procfs (`src/providers/base.mjs:61`). `claude --version` воспроизводит `134` с аргументами песочницы main; без bubblewrap в очищенном окружении возвращает `0` и `2.1.304 (Claude Code)`. С `--proc /proc --remount-ro /proc` внутри той же PID-изоляции `claude --version` также возвращает `0`.
- Офлайн-контроль `arcodex`: минимальный launcher с тем же `#!/bin/zsh` и локальным `print` получил тот же `bwrap: execvp ...: No such file or directory` на main. Тот же launcher без bubblewrap вернул `0` и `offline-launcher-ok`. Вне песочницы установленный AgentRouter не запускался: его прокси требует сети и конфигурации пула с учётными данными; конфигурация не читалась.

Целевые проверки: новый сценарий в `tests/` на main и ветке, смежные тесты `files` и провайдеров, CLI на исходнике `investments`. Порог из поручения: ответ без `unknown_error` и полностью зелёный `npm test`; полный набор прогоняет система ревью.
