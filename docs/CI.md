# CI

Непрерывная интеграция описана в [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).
Она запускается на каждый push в `main` и на каждый pull request.

Права workflow — только чтение репозитория.

## Что проверяется

### Job `Tests (Node 24)`

1. `actions/checkout@v5`.
2. `actions/setup-node@v4` с `node-version: 24`.
3. `node --version` — фиксирует фактическую версию в логе.
4. `npm test` — `node --test tests/*.test.mjs` (backend, команды, правила игры,
   миграции, напоминания, мини-игры, локализация, Mini App).
5. `npm run check` — синтаксис серверных модулей через `node --check`.

npm-зависимостей нет, поэтому `npm install`/кэш не нужны.

### Job `Docker build`

1. `docker build -t secret-santa:ci .`.
2. Запуск контейнера с тестовым окружением:

```bash
docker run -d --name santa-smoke -p 3000:3000 \
  -e BOT_TOKEN=1:TEST -e BOT_USERNAME=test_bot \
  -e APP_URL=https://santa.example.com -e BOT_POLLING=false \
  -e DATABASE_PATH=/data/santa.sqlite \
  secret-santa:ci
```

3. До 30 секунд опрашивается `http://127.0.0.1:3000/healthz`.
4. При ошибке всегда печатаются `docker ps -a` и `docker logs`, чтобы причина
   была видна в логе CI.
5. Контейнер удаляется в шаге `if: always()`.

`APP_URL` обязан быть `https://`: в образе задан `NODE_ENV=production`, и сервер
намеренно отказывается стартовать с `http://`. Токен `1:TEST` ненастоящий —
`BOT_POLLING=false` отключает обращения к Telegram.

## Локальное воспроизведение

```bash
node --version          # должно быть 24+
npm test
npm run check
```

Docker:

```bash
docker build -t secret-santa:ci .
docker run -d --name santa-smoke -p 3000:3000 \
  -e BOT_TOKEN=1:TEST -e BOT_USERNAME=test_bot \
  -e APP_URL=https://santa.example.com -e BOT_POLLING=false \
  -e DATABASE_PATH=/data/santa.sqlite \
  secret-santa:ci
curl -fsS http://127.0.0.1:3000/healthz
docker logs santa-smoke
docker rm -f santa-smoke
```

## Что CI не делает

- Не устанавливает зависимости и не публикует Docker-образы в registry.
- Не общается с настоящим Telegram Bot API (нужен реальный токен).
- Не запускает deploy-проверки: `shellcheck`, `systemd-analyze` и рендеринг
  nginx требуют инструментов хоста. Локально:

```bash
./scripts/check-deploy.sh
```

- Не разворачивает на серверы. Это делает автообновление из `main` — см.
  [AUTO-UPDATE.md](AUTO-UPDATE.md).
- Не удаляет ветки в самом CI: этим занимается отдельная работа
  «Cleanup branches» (см. ниже).

## Уборка веток

Ветки после закрытия pull request удаляет
[`.github/workflows/cleanup-branches.yml`](../.github/workflows/cleanup-branches.yml).
Штатная настройка GitHub «Automatically delete head branches» делает то же самое,
но её не всегда можно включить из API, поэтому работа делает это в репозитории.

Правило одно для всех запусков, чтобы пути не расходились:

1. `main` (и другие долгоживущие ветки) не удаляются никогда, как и ветки с
   префиксом `arena/` — это сессии ассистента Arena, и сессия теряет контекст,
   если её ветка исчезает. Префикс задаётся в `PROTECTED_PREFIXES`;
2. ветка с **открытым** pull request остаётся;
3. ветка удаляется, если её верхушка уже влита в `main` или если у неё нет
   собственных коммитов (пустая, устаревшая);
4. закрытый pull request с **уникальными** коммитами ветку сохраняет — удаление
   потеряло бы работу.

Запускается при закрытии pull request (сразу), по расписанию раз в неделю
(подбирает забытые ветки) и вручную. Ручной запуск по умолчанию только
показывает, что было бы удалено (`dry_run: true`).

## Правила merge

Рекомендуется включить в GitHub защиту ветки `main`:

- обязательные проверки: `Tests (Node 24)` и `Docker build`;
- запрет force-push и удаления ветки;
- merge только через pull request (squash).

Тогда сломанный код не попадёт в продакшен-ветку, которую тянет
автообновление.
