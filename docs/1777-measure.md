# Замер 1777: files mode, origin/main против ветки

Дата замера: 2026-12-15 UTC (в поручении указано 22.12).

Вопрос: `How do files mode rankFiles, buildShards, maxFiles and dedup repeated fragments work?`

Метод: один вызов `swarmSearch` с `mode: files`, `rounds: 1`, детерминированным fake-провайдером и одним общим снимком `HEAD`. Снимок исключает `docs/1777-repro.txt`, чтобы созданный для этого замера лог не влиял на ранжирование. `shardContextChars` — сумма длин текста шардов без обёрток и промпта вопроса. Повторные фрагменты считаются по совпадающему содержимому файлов плюс коротким ссылкам `[same content as ...]`. Релевантные файлы зафиксированы до сравнения: `src/swarm.mjs`, `src/corpus.mjs`, `test/files-context-1777.test.mjs`, `test/swarm.test.mjs`.

## origin/main

```json
{
  "workerCalls": 13,
  "shardContextChars": 490961,
  "fileBlocks": 13,
  "sliceFiles": 33,
  "repeatedContentCopies": 0,
  "referenceCopies": 0,
  "repeatedFragments": 0,
  "ranking": { "total": 96, "kept": 33, "dropped": 63, "maxChars": 480000 },
  "relevantFound": [
    "src/swarm.mjs",
    "src/corpus.mjs",
    "test/files-context-1777.test.mjs",
    "test/swarm.test.mjs"
  ]
}
```

## Ветка hq/nika/1777

```json
{
  "workerCalls": 9,
  "shardContextChars": 270745,
  "fileBlocks": 9,
  "sliceFiles": 8,
  "repeatedContentCopies": 0,
  "referenceCopies": 0,
  "repeatedFragments": 0,
  "ranking": { "total": 96, "kept": 8, "dropped": 88, "maxChars": 480000, "limit": 8 },
  "filesContext": { "limit": 8, "total": 96, "selected": 8, "omitted": 88, "deduped": 0 },
  "relevantFound": [
    "src/swarm.mjs",
    "src/corpus.mjs",
    "test/files-context-1777.test.mjs",
    "test/swarm.test.mjs"
  ]
}
```

Сокращение контекста: `(490961 - 270745) / 490961 = 44.85%`. В выбранных файлах этого репозитория точных повторов не было, поэтому обе версии показали `0` повторных фрагментов; замена повторов проверена целевым тестом на специальной паре файлов.

Порог: PASS — контекст ветки меньше на 44.85% (нужно не менее 20%), все 4 релевантных файла, найденные на `main`, найдены и на ветке.
