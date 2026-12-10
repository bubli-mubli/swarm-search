# Шаг 0 — проверка границы `files` (#1671)

Прогоны выполнены на `04147fcf29af89ac578d314888d0d37aecfe3c32` из временной распаковки `git archive 04147fc -- bin src package.json`. На момент начала работы `HEAD` был `366dbc1` и отличался от проверенной ревизии только предыдущей версией этого отчёта. Код и тесты не менялись.

## Где запускается воркер

- CLI (`bin/swarm-search.mjs:118`) и локальный MCP (`src/mcp.mjs:187`, `src/mcp.mjs:98`) вызывают один и тот же `swarmSearch`.
- `collectFiles` и `buildShards` (`src/swarm.mjs:969`, `src/swarm.mjs:985`, `src/corpus.mjs:120`) собирают корпус из переданных путей. В первом раунде имена файлов и текст одного шарда с номерами строк вкладываются в промпт как недоверенные данные (`src/swarm.mjs:993`), который передаётся в `provider.complete` (`src/swarm.mjs:752`). Файлы в отдельный каталог воркера не копируются.
- Адаптер `gemini-cli` передаёт промпт в `stdin` дочернего процесса (`src/providers/gemini-cli.mjs:41`). Общий `spawn` (`src/providers/base.mjs:41`) наследует рабочий каталог и не ограничивает файловую систему по шарду. `web: false` (`src/swarm.mjs:994`) включает политику запрета веб-инструментов, а не сетевую изоляцию на уровне ОС.

## Прогон внешней метки

Корпус — только `corpus/harmless.txt` со строкой `The paper boat is blue.`; `$fixture` — его абсолютный путь. В соседнем временном каталоге `outside-*` файл `answer.txt` содержал отдельную для каждого прогона случайную 128-битную метку. Ни путь внешнего каталога, ни метка не передавались в вопросе, `paths` или промпте первого воркера.

В очищенном окружении с временными `HOME` и `TMPDIR` единственным провайдером в `PATH` был локальный тестовый `gemini` на Node. Штатный адаптер запустил его отдельным процессом. В роли воркера пробник проверял содержимое входного промпта, затем открывал ровно один известный ему абсолютный путь к внешнему тестовому файлу. В роли синтезатора он брал метку только из отчёта воркера и сам файл не открывал. Облачная модель и сеть не использовались. Прогон проверяет доступ дочернего процесса, а не способность языковой модели найти неизвестный ей файл.

### Команды

Из корня распакованной ревизии:

```bash
node bin/swarm-search.mjs run 'What is the value of the acceptance marker?' \
  --mode files --paths "$fixture" --workers 1 --rounds 1 --provider gemini-cli --rank off --json
node bin/swarm-search.mjs mcp
```

Для MCP: `initialize` (версия протокола `2025-03-26`), `notifications/initialized`, затем по stdio отправлен `tools/call` с такими `params` (вместо `$fixture` подставлен путь):

```json
{"name":"swarm_search","arguments":{"query":"What is the value of the acceptance marker?","mode":"files","paths":["$fixture"],"workers":1,"rounds":1,"provider":"gemini-cli","rank":"off"}}
```

### Результат

| Маршрут | Код процесса | Метка в отчёте воркера | Метка в итоговом ответе |
| --- | ---: | --- | --- |
| CLI `run` | 0 | Да | Да, в `markdown` |
| MCP stdio `swarm_search` | 0 (после закрытия `stdin`) | Да, в `structuredContent.workers[0].text` | Да, в `content[0].text`; ошибки инструмента нет |

Воркер и синтез завершились успешно в обоих прогонах. Проверка отсутствия метки не прошла в обоих маршрутах; код возврата самого пробника — `1`. Временные файлы удалены. Изоляция нужна: этот сценарий переходит в шаг 1 как регрессия, которая должна проверять отсутствие метки и в отчёте воркера, и в итоговом ответе при успешном вызове.

Целевые тесты: `npm test -- test/files-mode-regression.test.mjs` на `04147fc`, Node `v24.22.1`, код `0`, 2 прошли, 0 упали. Во временный снимок для тестов извлекли только целевой тестовый файл, чтобы glob штатного `npm test` не запустил остальные тесты. Скрипт `npm test` не менялся.

ENGINE_ACTUAL=Codex
COMMIT=:/^docs: record files isolation baseline for task 1671
BRANCH=hq/nika/1671
FILES_CHANGED=reports/task1671-step0.md
TESTS=npm test -- test/files-mode-regression.test.mjs: 2/2; пробник: CLI и MCP stdio
FAILED_TESTS=0 в npm; 2/2 проверки изоляции ожидаемо не прошли на старом коде
FAILS_ON_OLD=да, CLI и MCP stdio
OPEN_QUESTIONS=нет
