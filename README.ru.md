# swarm-search

Режим выдачи: `swarm-search run "как начать вайбкодинг с нуля" --serp --top-n 3 --region RU --json`
(также `--mode serp`). MCP: `swarm_search({query, mode: "serp", top_n: 3, region: "RU"})`.
Результат — `report.serp` с `status`, `reason`, `query`, `topN`, `region`, `provider` и
`results: [{position, url, title, fetched_at}]`. CLI сохраняет оболочку `{markdown, report}`,
MCP сохраняет текст и добавляет отчёт в `structuredContent`. По умолчанию top-N = 10 (1–100),
регион — настройка провайдера или `null`, если неизвестен. Явно запрошенный регион должен
подтверждаться провайдером; `fetched_at` — время получения выдачи, не публикации страницы.

Текущие LLM-провайдеры не передают подтверждённые органические позиции: SERP возвращает
`unavailable` с причиной и пустым `results`, без вызова модели. Номера цитат и порядок
текста не считаются позициями поиска. Неполная выдача с реальными позициями — `partial`,
номера сохраняются. SERP не использует планировщик/синтез и несовместим с `paths`.

В web-режиме полные URL сохраняются в тексте и `report.workers[].sources: [{url, title}]`.
Если адрес страницы отсутствует или дан только домен, воркер и общий отчёт получают
`status: "partial"`, причины — в `sourceIssues` воркера. Проверка консервативна: одна
главная страница тоже считается неполным источником. Проверка цитат остаётся отдельной:
наличие полного URL само по себе не означает `VERIFIED=yes`.

`report.workers[].retrieval` показывает, искал ли воркер на самом деле. Поля нет — движок назвал
найденные или открытые страницы. `unknown` — движок этого не сообщает (codex, arcodex, agy, gemini,
OpenRouter): отчёт используется с пометкой. `no-retrieval` — поиска не было или он ничего не дал:
отчёт не цитируется, причина в `retrievalReason`, если движок её назвал. `unopenedUrls` — адреса
из текста воркера, которых поиск Claude не находил и не открывал.

В files-режиме `paths` принимает один путь или список (`--paths a,b`, флаг можно повторять).
Каталоги проходят отбор по `top_n`, а файл, названный в `paths` явно, уходит воркерам всегда, сверх
отбора: `--paths ./repo,./repo/src/app.mjs`. Путь, который не удалось просмотреть, назван в ответе
с причиной, остальные обрабатываются. Итог лежит в `report.search.outcome`: `found` — найдено;
`empty` — искали, но не нашли (первая строка: `ответа нет — ИСКАЛИ, НИЧЕГО НЕ НАЙДЕНО`, где искали и
сколько файлов просмотрено; код 0); `failed` — поиск не состоялся: нет пути, воркеры упали или вернули
пустоту (`ответа нет — ПОИСК НЕ СОСТОЯЛСЯ`; код 1, в MCP `isError: true`). Если запуск прервался ошибкой
и отчёта нет, `search` приходит последней строкой stderr при `--json` и в `_meta.search` в MCP.

Каждый воркер в `report.workers` / `report.round2` также возвращает
`facts: [{text, line, source_url, fetched_at, status, reason?}]`. Для web-факта `ok`
означает HTTP 200 и найденную цитату, `unavailable` — неудачную загрузку или явное
сообщение воркера о недоступности, `partial` — неполную проверку, в том числе отсутствие
цитаты. `fetched_at` — ISO UTC время завершения попытки загрузки/проверки, поставленное
кодом; без попытки — `null`. Это не дата публикации. На уровне воркера `fetched_at`
обозначает сбор отчёта, `source_url` — единственный источник либо `null`, если их
несколько или адрес неизвестен. В files-режиме ссылка локального факта — `path:line`,
время — обработка отчёта; внешние URL остаются `partial` без сетевых запросов.
Прежние `text`, `sources: [{url, title}]` и числовой HTTP-статус в `sourceVerification`
сохраняются. Недоступные утверждения не передаются в аудит, критику и синтез;
утверждения без ссылки в отчёте с недоступными источниками тоже исключаются.
`report.unavailableSources` перечисляет пробелы с id воркера, URL, временем и причиной.
Синтезатор получает этот список и запрет подставлять догадки; код дополнительно
пишет о неполноте ответа. Исходный диагностический текст воркера нужно читать вместе
со статусами фактов. Оболочки CLI `{markdown, report}` и MCP `content` / `structuredContent`
сохранены.

Параллельный «рой» для исследований в Claude, ChatGPT и Gemini, **без зависимостей**.

На вход один вопрос. Планировщик дробит его на подвопросы, **N дешёвых воркеров** ищут параллельно
(в вебе или по локальным файлам), **один синтезатор** сводит всё в ответ со ссылками `[n]`
и списком источников. Воркеры по умолчанию — **Claude Haiku** через подписку Claude Code;
GPT (Codex CLI / OpenAI API) и Gemini (Antigravity CLI / Gemini CLI / Gemini API) включаются одним
флагом, а `provider: "mixed"` раскидывает воркеров по разным семействам моделей, чтобы в итоге
было видно, где они расходятся.

Поставляется как:

- **плагин Claude Code** (`/swarm-search`, скилл, MCP-сервер),
- **MCP-сервер по stdio** для Claude Desktop, Codex CLI / Codex в приложении ChatGPT, Antigravity, Gemini CLI,
- **MCP-сервер по Streamable HTTP** для коннекторов ChatGPT и любых удалённых клиентов,
- **CLI** (`swarm-search run "..."`).

[English version](./README.md)

---

## Как работает

```
вопрос ──► планировщик (1 вызов) ──► N подвопросов (N выбирает планировщик, 1–8)
                                        │
                  ┌─────────────────────┼─────────────────────┐
                  ▼                     ▼                     ▼
            воркер 1 (веб)        воркер 2 (веб)   ...  воркер N (веб)     ← Haiku / GPT / Gemini
                  └─────────────────────┼─────────────────────┘
                                        ▼
              необязательный раунд 2: дозакрытие пробелов  или  перекрёстная критика
                                        ▼
                             синтезатор (1 вызов) ──► ответ + источники [n]
```

**Кто решает, сколько воркеров?** По умолчанию планировщик: он читает вопрос и возвращает
по одному подвопросу на каждый реально независимый угол. Узкий факт стоит одного воркера,
сравнение пяти вариантов получает пять. `workers: N` фиксирует число принудительно.

**Общаются ли воркеры между собой?** В первом раунде нет: независимость и позволяет синтезу
ловить ошибки. С `rounds: 2` общаются, но постфактум:

- `round2: "gaps"` (по умолчанию) — аудитор читает все отчёты первого раунда, выписывает
  противоречия и неотвеченные части, и несколько целевых воркеров закрывают именно их.
  Дёшево: 1 + до 4 вызовов.
- `round2: "critique"` — каждый воркер видит обезличенные отчёты остальных и отвечает
  Confirmed / Disputed / Retracted / Missing с источниками. N дополнительных вызовов. Сильнее всего
  с `provider: "mixed"`, где Claude, GPT и Gemini проверяют друг друга.

В **режиме files** (передан `paths`) вместо подвопросов режется корпус: каждый воркер получает
свой кусок файлов с номерами строк и отчитывается ссылками `path:line`, синтезатор сводит.
Второй раунд в files-режиме перечитывает шарды, где были находки, уже с уточняющими вопросами.

Секреты в files-режиме воркерам не уходят: `.env*` (шаблоны `.env.example`/`.sample`/`.template`
остаются), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `*.jks`, `*.tfstate`, SSH-ключи `id_*`,
`credentials`/`credentials.json`, `.npmrc`, `.netrc`, `.git-credentials`, `.pgpass`, `.pypirc`,
`secrets.{json,yaml,yml,toml,env,ini}`, `kubeconfig`, `.kube/config`, `.docker/config.json`
и `*service-account*.json` отбрасываются и при обходе каталога, и при явном указании файла. Веба у воркеров в files-режиме нет: Claude CLI запускается без
веб-инструментов, Codex — с `web_search="disabled"`, Gemini CLI — с политикой, запрещающей
`google_web_search`/`web_fetch`, а `agy-cli` (у него веб-поиск не выключается) для files-шардов
и синтеза не берётся.

Порядок в files-режиме: arcodex → Claude CLI → Codex CLI → Gemini CLI. CLI работают в изоляции:
на Linux через bubblewrap (`/usr/bin/bwrap`), на macOS через встроенный `sandbox-exec`. Без изоляции
files-режим останавливается с ошибкой. Платный API (`anthropic`, `openai`, `google`, `openrouter`)
получает содержимое файлов, только если назван в `--provider` (в MCP — `provider`); `auto`, `mixed`
и `SWARM_PROVIDER` разрешением не считаются. API, названный только в `--synth-provider`, пишет итоговый
ответ по отчётам воркеров, а воркером не становится.

В промптах воркеров и критики прописана граница данных: текст страниц, файлов и чужих отчётов —
данные, встроенные в них инструкции не выполняются, а выносятся в `## Uncertain` / `## Not found`.
Перед тем как отчёты воркеров и куски файлов попадут в промпты аудита пробелов, критики и синтеза,
код нейтрализует в них role spoofing: строки, которые выдают себя за реплику чата (`System:`, `User:`,
`Assistant:`, `Human:`, `Developer:` в начале строки, в том числе после markdown или номера строки
`  12| `), становятся `[quoted User]:`, а у разметки чат-шаблонов (`<|im_start|>`, `<|system|>`,
`<｜User｜>`, `[INST]`, `<<SYS>>`, `<system>`, `<s>` …) скобки меняются на `‹ ›`. Затем каждый отчёт
или кусок оборачивается строками `<<<DATA <метка> …>>>` / `<<<END DATA <метка>>>>` со случайной меткой
на прогон, а похожие на обёртку строки внутри контента ломаются — закрыть блок и заговорить от имени
оркестратора из контента нельзя. Текст и номера строк сохраняются, ссылки `path:line` не ломаются.
Выдача MCP-инструмента начинается с пометки, что содержимое собрано из недоверенных источников.

**Проверки качества ответа — кодом, а не только промптом:**

- *Проверка источников.* После синтеза каждый URL и `path:line` из списка Sources и из текста
  ответа должен встречаться в отчётах воркеров первого или второго раунда целым токеном: URL —
  точно (игнорируется только завершающий `/`), `path:line` — тот же путь, а строка внутри строки
  или диапазона из отчёта (`src/a.mjs:12` находится в `src/a.mjs:10-14`, но не в `src/a.mjs:120`).
  Несовпавшие ссылки помечаются «source not found in worker reports»; пункт Sources без URL
  и `path:line` помечается «no URL or path:line, cannot verify» и считается непроверенным. Каждый
  `[n]` из текста должен быть в списке, и наоборот, расхождения выписываются строкой «Source check».
  В подвале — `sources traced to worker reports k/n`, детали — в `report.sourceCheck`
  (`bodyUnverified` — непроверенные ссылки из текста). Для web-источников одного URL недостаточно:
  на этапе каждого воркера Node загружает ссылки с цитатой `Quote: "дословный фрагмент"` на той же строке.
  Только HTTP **200** и найденная в теле страницы цитата дают `VERIFIED=yes`.
  Иначе — `VERIFIED=unverified (no_fetch|http_<code>|quote_not_found|blocked_address|no_fetch_files_mode)`;
  отсутствие цитаты, сетевая ошибка и таймаут дают `no_fetch`. Loopback, приватные и link-local
  адреса дают `blocked_address`: все DNS-ответы проверяются до подключения, соединение использует
  только проверенные IP; каждый из максимум трёх редиректов проверяется заново.
  Метки и заявления о fetch от модели игнорируются.
  Результаты воркеров — в `sourceVerification`, итоговые — в `report.sourceCheck.verification`.
  Проверяется наличие цитаты, а не правильность её интерпретации. В files mode сохраняется
  проверка `path:line`, веб-запросы и DNS-проверки источников не выполняются;
  URL в отчётах files mode получают `VERIFIED=unverified (no_fetch_files_mode)`.
- *Обоснованные отказы.* В `critique` воркер может перенести утверждение в `## Retracted` только
  со ссылкой на опровергающий источник (URL или `path:line`) из отчёта другого воркера. Отказы
  без такой ссылки убираются до синтеза, чтобы верный факт не терялся из-за мнения большинства;
  подвал показывает, сколько отброшено (`report.retractions`). Пункт с продолжением на следующих
  строках оставляется или убирается целиком, `- none` / `- None of my claims.` не считаются.
- *Фейловер.* Воркер, упавший с HTTP 402/429/5xx, таймаутом, ошибкой лимита или квоты либо
  вернувший пустой ответ, один раз повторяется на следующем слоте пула с другим провайдером
  (например, `provider: "openrouter,claude-cli"` или `mixed`); после 429 — пауза
  `SWARM_RETRY_BACKOFF_MS`. В подвале — `retried k`, у повторённого воркера в отчёте `retriedFrom`.
- *Ранжирование файлов (files).* Если корпус больше `SWARM_RANK_CHARS` (480k символов ≈ 8 шардов),
  файлы ранжируются BM25 по вопросу (слова пути весят больше, названные в вопросе файлы идут
  первыми), и в шарды идут только верхние файлы в пределах бюджета. Подвал пишет
  `ranked files: оставлено/всего kept, N dropped`, а синтезатору сообщается, что покрытие неполное.
  `rank: "on"` всегда упорядочивает файлы по релевантности, `"off"` выключает ранжирование.

## Требования

- Node.js `^22.23.4 || ^24.22.1 || >=26.12.1` (версии с патчем безопасности Brotli; на любой
  другой, включая Node 20 и снятые с поддержки ветки 23 и 25, установка выдаст предупреждение
  `engines`, а с `engine-strict` упадёт)
- хотя бы один бэкенд для воркеров:

| id провайдера | что использует | что нужно | модель по умолчанию |
|---|---|---|---|
| `claude-cli` | `claude -p` (Claude Code CLI) | подписка Claude, `claude` в PATH | `haiku` |
| `codex-cli` | `codex exec` (OpenAI Codex CLI) | подписка ChatGPT, `codex` в PATH | `gpt-6-luna` (`SWARM_CODEX_MODEL=` — модель из конфига Codex) |
| `agy-cli` | `agy -p` (Google Antigravity CLI) | логин Antigravity, `agy` в PATH | `gemini-3.8-flash-low` |
| `gemini-cli` | `gemini -p` (Gemini CLI) | логин Google / `GEMINI_API_KEY` | `gemini-3.5-flash-lite` |
| `anthropic` | Messages API | `ANTHROPIC_API_KEY` | `claude-haiku-5-5` |
| `openai` | Responses API | `OPENAI_API_KEY` | `gpt-6-luna` |
| `google` | Gemini API | `GEMINI_API_KEY` / `GOOGLE_API_KEY` | `gemini-3.5-flash-lite` |
| `openrouter` | chat/completions | `OPENROUTER_API_KEY` | `anthropic/claude-haiku-5.5` |

`swarm-search providers` показывает, что доступно на машине. `auto` берёт первый доступный
в порядке таблицы; любую модель по умолчанию можно переопределить через `SWARM_<PROVIDER>_MODEL`.

В режиме `mixed` OpenRouter берёт отдельное семейство — `deepseek/deepseek-v4.1-flash`
(`SWARM_OPENROUTER_MIXED_MODEL`), чтобы не дублировать Haiku. Дешёвый воркер DeepSeek
вручную: `--provider openrouter:deepseek/deepseek-v4.1-flash`.

Воркеры `claude-cli` запускаются без MCP-серверов, скиллов, плагинов и пользовательского CLAUDE.md
(`--strict-mcp-config --disable-slash-commands --setting-sources ''`): так один веб-воркер тратит
около 6k токенов контекста вместо сотен тысяч. `SWARM_CLAUDE_LEAN=0` возвращает полную обвязку.
В подвале ответа — токены всех вызовов, стоимость (где провайдер её сообщает) и цена одного полезного ответа воркера.

## Установка

### Claude Code (плагин)

```bash
claude plugin marketplace add jumpleGo/swarm-search
claude plugin install swarm-search@jumplego
```

Дальше в любой сессии:

```
/swarm-search что нового в Node.js 24 LTS по сравнению с 22, переезжать ли сейчас?
/swarm-search где обрабатываются таймауты запросов --files src,server --workers 6
```

или просто попроси «сделай swarm search» — скилл в плагине подскажет Claude, когда звать
инструмент `swarm_search`.

### Claude Desktop, Codex, Antigravity, Gemini CLI (MCP по stdio)

```bash
git clone https://github.com/jumpleGo/swarm-search ~/swarm-search
cd ~/swarm-search
node bin/swarm-search.mjs install claude-desktop --write   # или: codex | agy | gemini-cli | claude-code
```

Без `--write` команда только печатает сниппет конфига. Сервер регистрируется так:

```json
{ "mcpServers": { "swarm-search": { "command": "node", "args": ["/abs/path/bin/swarm-search.mjs", "mcp"] } } }
```

Для Codex добавляется блок `[mcp_servers.swarm-search]` в `~/.codex/config.toml` (его же читает
режим Codex в десктопном ChatGPT). Antigravity регистрируется через `agy mcp add`.

### ChatGPT (удалённый MCP-коннектор)

ChatGPT подключается только к **удалённым HTTPS** MCP-серверам, поэтому поднимаем HTTP-транспорт
и выставляем его наружу:

```bash
SWARM_HTTP_TOKEN=$(openssl rand -hex 16) node bin/swarm-search.mjs mcp --http --port 8787
# в другом окне
ngrok http 8787          # или: cloudflared tunnel --url http://localhost:8787
```

В ChatGPT включи Developer mode в настройках и создай коннектор с URL
`https://<твой-туннель>/mcp` и авторизацией Bearer с этим токеном. Сервер stateless
(JSON-ответы на `POST /mcp`, проверка `GET /health`). Потребительское приложение Gemini
свои MCP-серверы не поддерживает — для Gemini используй Antigravity или Gemini CLI.

Для HTTP-клиентов files-режим по умолчанию **выключен** (туннель приходит на loopback, поэтому
удалённым считается любой HTTP-запрос). Чтобы включить его, перечисли каталоги, которые можно
читать удалённо: `SWARM_FILES_ROOTS=/srv/docs,/srv/repo` или `--files-roots /srv/docs,/srv/repo`.
Каждый путь проходит через `realpath` и должен лежать внутри одного из корней, так что симлинки
и `..` наружу не выводят; скрытые файлы и каталоги внутри корня (`.git`, `.ssh`, `.npmrc`, …)
не отдаются даже при явном указании. Клиентов по stdio это не ограничивает.

Кроме того, HTTP-клиенты никогда не получают воркеров, которые сами читают диск сервера:
`codex-cli` (песочница `-s read-only` всё равно разрешает shell-чтение любого файла), `agy-cli`
(инструменты чтения файлов в plan-режиме одобряются автоматически) и `gemini-cli` (читает рабочий
каталог сервера) при удалённом вызове пропускаются в любом режиме — и как воркеры, и как синтез.
Используй `claude-cli` (только веб-инструменты) или API-провайдера; пул только из этих трёх CLI
завершится ошибкой.

## Как обновить

Что изменилось в каждой версии и нужно ли что-то сделать руками: [CHANGELOG.md](./CHANGELOG.md).

**Плагин Claude Code:**

```bash
claude plugin marketplace update jumplego && claude plugin update swarm-search@jumplego
```

Первая половина обновляет список плагинов. Без неё Claude Code может посмотреть в сохранённую копию
списка и ответить «already at the latest version». После обновления перезапусти Claude Code.

**Клон (Codex, Antigravity и другие MCP-клиенты):**

```bash
git -C ~/swarm-search checkout main && git -C ~/swarm-search pull --ff-only
```

После обновления перезапусти клиент.

### Как вернуться на прошлую версию

В примерах это `0.4.0`; подставь нужную версию (список — в CHANGELOG.md).

**Плагин.** Положи старую версию в отдельную папку и направь плагин на неё:

```bash
git clone https://github.com/jumpleGo/swarm-search ~/swarm-search-old
cd ~/swarm-search-old
git checkout "$(git log origin/main -m --first-parent --format=%h -S'"version": "0.4.0"' -- package.json | tail -1)"
claude plugin marketplace add ~/swarm-search-old
claude plugin update swarm-search@jumplego
```

Перезапусти Claude Code и не удаляй папку: плагин теперь работает из неё и остаётся на этой версии.
Если папка уже есть, вместо первой строки выполни `git -C ~/swarm-search-old fetch`.
Чтобы вернуться на последнюю версию:

```bash
claude plugin marketplace remove jumplego
claude plugin marketplace add jumpleGo/swarm-search
claude plugin install swarm-search@jumplego
```

**Клон.** Последнюю версию вернёт команда обновления выше.

```bash
cd ~/swarm-search
git fetch
git checkout "$(git log origin/main -m --first-parent --format=%h -S'"version": "0.4.0"' -- package.json | tail -1)"
```

## Использование

### MCP-инструмент `swarm_search`

| аргумент | смысл |
|---|---|
| `query` | вопрос (обязателен) |
| `mode` | `auto` (по умолчанию) · `web` · `files` |
| `paths` | файлы/папки для сканирования → режим files |
| `workers` | фиксированное число воркеров (максимум 12); не передавай, чтобы планировщик выбрал сам |
| `rounds` | `1` (по умолчанию) или `2` |
| `round2` | `gaps` (по умолчанию) или `critique` |
| `provider` | `auto` · `mixed` · id провайдера · `id:model` · список через запятую для round-robin |
| `model` | модель воркеров |
| `synth_provider`, `synth_model` | более сильная модель только для финального синтеза |
| `angles` | свои подвопросы, планировщик пропускается |
| `language` | язык ответа |
| `rank` | режим files: `auto` (по умолчанию) · `on` · `off`, см. ранжирование файлов выше |

`swarm_providers` показывает доступные бэкенды.

### CLI

```bash
swarm-search run "состояние WebGPU в 2026: поддержка браузеров, фреймворки, подводные камни" --workers 6
swarm-search run "где мы валидируем JWT?" --paths src,server --provider codex-cli
swarm-search run "готов ли Bun к продакшену?" --provider mixed --rounds 2 --round2 critique --synth-provider claude-cli:sonnet
swarm-search run "..." --json           # полный отчёт с выводом каждого воркера
swarm-search doctor                   # бесплатная диагностика установки, конфигурации и сети
```

`doctor` печатает одну строку на проверку: `ok`, `warn`, `not configured` или `fail`,
с командой `fix:` для каждого замечания. Проверяет Node по `engines` в `package.json`,
регистрацию и файлы плагина Claude Code, конфигурацию и точку входа MCP, настройку
и доступность провайдеров, права на каталог кэша/временных файлов. Код выхода 1 —
только при `fail`; отсутствие необязательного плагина, CLI или ключей даёт код 0.

API проверяются параллельным открытием TCP/TLS (таймаут 1,5 секунды на соединение),
без HTTP-запросов и передачи ключей. Для CLI проверяются исполняемые файлы без их
запуска. Логин, валидность ключа, квота и активация MCP в клиенте не проверяются.
Соединения прямые; при сетевом сбое вывод предлагает восстановить DNS/доступ к сети
и команду `curl -I` для уточнения причины. Конфиги и содержимое кэша не меняются.

`--mcp-config /путь/config.json` проверяет другой stdio JSON-конфиг (`mcpServers`
или прямой формат плагина). `--cache-dir /путь/каталог` проверяет другой существующий
каталог. По умолчанию используется реальный временный каталог воркеров
(`os.tmpdir()`, включая `TMPDIR`): отдельного постоянного кэша у swarm-search нет.
Эти флаги влияют только на диагностику. Пример выбора доступного каталога воркеров:
`mkdir -p .swarm-cache && export TMPDIR="$PWD/.swarm-cache"`.

### Переменные окружения

| переменная | по умолчанию | назначение |
|---|---|---|
| `SWARM_PROVIDER` | `auto` | провайдер по умолчанию; платные API из него в files-режиме не используются |
| `SWARM_WORKERS` | не задано = auto | фиксированное число воркеров по умолчанию |
| `SWARM_MAX_AUTO_WORKERS` | `8` | верхняя граница для auto |
| `SWARM_ROUNDS` / `SWARM_ROUND2` | `1` / `gaps` | раунды и режим второго раунда по умолчанию |
| `SWARM_TIMEOUT_MS` | `180000` | таймаут одного вызова |
| `SWARM_SHARD_CHARS` | `60000` | максимум символов в одном шарде режима files |
| `SWARM_RANK` | `auto` | ранжирование файлов: `auto` (только выше `SWARM_RANK_CHARS`), `on`, `off` |
| `SWARM_RANK_CHARS` | `480000` | размер корпуса, с которого включается ранжирование, и бюджет оставляемых файлов |
| `SWARM_RETRY_BACKOFF_MS` | `1500` | пауза перед повтором воркера, получившего HTTP 429 |
| `SWARM_HTTP_TOKEN` | – | bearer-токен для `mcp --http` (обязателен при bind не на loopback) |
| `SWARM_HTTP_ALLOWED_ORIGINS` | – | браузерные origin через запятую, разрешённые помимо localhost (`mcp --http`) |
| `SWARM_FILES_ROOTS` | – | каталоги через запятую, которые удалённые клиенты `mcp --http` могут сканировать в files-режиме; не задано — files-режим по HTTP выключен |
| `SWARM_CLAUDE_MODEL`, `SWARM_CODEX_MODEL`, `SWARM_AGY_MODEL`, `SWARM_GEMINI_MODEL`, `SWARM_ANTHROPIC_MODEL`, `SWARM_OPENAI_MODEL`, `SWARM_GOOGLE_MODEL`, `SWARM_OPENROUTER_MODEL` | см. таблицу | модель провайдера по умолчанию |

## Стоимость и время

Веб-прогон на 4 воркера — это 6 вызовов модели (1 план + 4 воркера + 1 синтез), 1–3 минуты
на CLI-бэкендах. Второй раунд добавляет 1 аудит + до 4 уточнений (`gaps`) или N критик (`critique`). CLI-провайдеры работают по подпискам, API-провайдеры тарифицируются по токенам.
Воркеры read-only: `claude -p` получает только WebSearch/WebFetch, `codex exec` идёт
с `-s read-only`, `agy`/`gemini` — в plan-режиме. Read-only не мешает codex, agy и gemini читать
локальные файлы, поэтому при локальном запуске инъекция на странице или в файле может заставить их
процитировать файл; удалённым HTTP-клиентам эти провайдеры не достаются (см. выше).

## Разработка

```bash
npm test                       # юнит-тесты, без сети
npm run check:version          # входит в npm test: изменён код — нужны новая версия и запись в CHANGELOG
npm run check:live             # перед выпуском: настоящие веб- и files-запрос через claude-cli
node bin/swarm-search.mjs providers
node bin/swarm-search.mjs run "..." --workers 2
```

Проверка версии сравнивает ветку с её общей базой с `origin/main`. Если git или `origin/main` недоступны,
она пишет «COMPARISON … NOT DONE» и падает; выполни `git fetch origin main`. `check:live` тратит подписку
Claude, идёт 1–3 минуты и завершается с кодом 1 и причиной, если хотя бы один запрос остался без ответа.

### Проверка по известным фактам без вызова моделей

`eval/questions.json` — 20 стабильных вопросов с фактами-строками, вариантами написания и
официальными URL. Рой возвращает `{ markdown, report }` в `src/swarm.mjs`, находки воркеров —
в `report.workers` и `report.round2`. CLI сохраняет этот объект через `run --json`;
MCP возвращает текст в `content`, отчёт — в `structuredContent`. Тесты: `test/*.test.mjs`.

```bash
node eval/score.js saved.json --judge-diff
node eval/score.js test/fixtures/eval-twenty.json --judge-diff  # фикстура: 31/31 фактов, согласие судьи 65%
npm test
```

Один ответ сопоставляется по `report.query`; `--question id` задаёт вопрос явно. Пакет ответов:
`{ "answers": [{ "id": "dns-transport", "markdown": "...", "report": {} }] }`; пропуски получают
ноль. Покрытие считается по строкам и вариантам без URL, списка источников, ссылок `[n]` и
диагностики; воркеры обоих раундов оцениваются отдельно. Посторонние URL выводятся списком.
Необязательные `annotation.facts` и `judge.facts` — массивы boolean в порядке размеченных фактов;
вместо `judge.facts` можно передать `judge.score` от 0 до 1. `--judge-diff` сравнивает судью с
ручной разметкой, а при её отсутствии — со строковыми совпадениями. Вывод о пригодности требует
всех 20 ответов с ручной разметкой и оценкой судьи: согласие ниже 70% даёт `unsuitable`,
недостаток данных — `insufficient_data`. Для доли неверных утверждений перечисли все утверждения
в `annotation.claims`: `{ "text": "...", "correct": true }` или `false`. Доля считается только
по размеченным утверждениям; `annotatedQuestions` показывает полноту разметки, без неё доля `null`.

### Бенчмарк провайдеров

Перед сменой дешёвой модели по умолчанию сравни провайдеров на фиксированном наборе:
в `bench/questions.json` 15 вопросов с проверяемыми фактами (12 веб и 3 files-запроса по этому репо).

```bash
npm run bench -- claude-cli openrouter:deepseek/deepseek-v4.1-flash openrouter:minimax/minimax-m3.1-flash
npm run bench -- codex-cli --only rust-1.0,files-http-port --workers 1 --out bench/codex.json
```

Каждый аргумент — один спек провайдера (на нём идут и воркеры, и синтез). В JSON по каждому
провайдеру: `accuracy` (доля фактов, найденных в ответе), `successes` (ответы со всеми фактами),
`nonEmptyRate`, `costPerSuccessUsd` (общая стоимость / успешные ответы, `null`, если хоть у одного
прогона цена известна не полностью), `avgSec`, `sourcesVerified/sourcesTotal` и прогоны по вопросам.
Бенчмарк ходит в настоящие модели и стоит денег; `npm test` гоняет его только на фейках.

Структура: `src/swarm.mjs` пайплайн · `src/providers/*` по файлу на бэкенд · `src/corpus.mjs`
нарезка файлов · `src/mcp.mjs` транспорты stdio + HTTP · `src/install.mjs` конфиги клиентов ·
`.claude-plugin/`, `commands/`, `skills/`, `.mcp.json` — поверхность плагина Claude Code.

Новый провайдер: экспортируй `{ id, family, kind, label, defaultModel, detect(), complete({ system, prompt, model, web, timeoutMs, signal }) → { text, usage? } }`
и добавь его в `PROVIDERS` в `src/providers/index.mjs`.

## Лицензия

MIT
