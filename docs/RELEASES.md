# Релизы

Практический сценарий выпуска. Что считается `MAJOR`/`MINOR`/`PATCH`, как
хранится версия и какие обещания даёт SemVer — в
[VERSIONING.md](VERSIONING.md). Здесь — что нажимать и в каком порядке.

Коротко: **`main` — продакшен**. Merge в `main` запускает автообновление на
установках в течение ~15 минут. Версия поднимается в том же pull request, что и
изменение, история — в [CHANGELOG.md](../CHANGELOG.md).

## Перед релизом

1. Определите тип изменения по [VERSIONING.md](VERSIONING.md#семантика):
   `MAJOR`, `MINOR` или `PATCH`.
2. Поднимите `version` в `package.json` — это единственный источник версии.
3. Перенесите записи из `[Unreleased]` в новый раздел `CHANGELOG.md`:
   `## [X.Y.Z] — ГГГГ-ММ-ДД`. Категории — `Added`, `Changed`, `Deprecated`,
   `Removed`, `Fixed`, `Security`.
4. Обновите документацию, если изменилось поведение, API, env или БД.
5. Для `MINOR`/`PATCH` проверьте, что миграции только аддитивные; для `MAJOR`
   подготовьте ручную миграцию и откат по [UPGRADING.md](UPGRADING.md).

## Проверки

```bash
npm test          # все тесты на Node 24
npm run check     # синтаксис серверных модулей и Mini App
./scripts/check-deploy.sh   # если менялась deploy-обвязка
```

Локально те же проверки, что в CI: job `Tests (Node 24)` и `Docker build` —
см. [CI.md](CI.md). Merge только с зелёным CI.

## Выпуск

1. Создайте ветку от актуального `main`:
   `git switch -c release/x.y.z`.
2. Внесите bump версии, `CHANGELOG.md` и документацию.
3. Откройте pull request в `main`; дождитесь зелёного CI.
4. Смержьте squash-merge: заголовок PR становится сообщением коммита.
5. Поставьте аннотированный тег на `main` и запушьте его:

```bash
git switch main
git pull --ff-only
git tag -a vX.Y.Z -m "X.Y.Z"
git push origin vX.Y.Z
```

Тег обязан совпадать с `package.json` без `v`. Теги неизменяемы: ошибка —
следующий `PATCH`, а не перестановка тега.

## После выпуска

Автообновление само делает бэкап, переключает установку на `origin/main` и
перезапускает службу. Проверьте:

```bash
sudo secret-santa-update --dry-run     # что будет обновлено
curl -fsS https://<домен>/healthz | jq .
```

- `/healthz` отвечает `{"status":"ok"}`;
- бот отвечает на `/start` и `/help`;
- Mini App открывается, язык переключается `RU`/`EN`;
- тестовая игра: создание, приглашение, пожелание, жеребьёвка.

Если обновление не удалось, автообновление откатится на предыдущий коммит и
пришлёт сообщение администратору (`TELEGRAM_ADMIN_CHAT_ID`). Ручной откат —
[AUTO-UPDATE.md](AUTO-UPDATE.md#откат).

## Хотфикс

1. Ветка от тега последнего стабильного релиза:
   `git switch -c hotfix/x.y.z+1 vX.Y.Z`.
2. Минимальное исправление, `PATCH`-bump, запись в `CHANGELOG.md`.
3. Pull request в `main`, зелёный CI, merge.
4. Тег `vX.Y.Z+1` и проверка `/healthz`.

## Pre-release и staging

Для рискованных изменений используйте `X.Y.Z-rc.N` и ветку `release/x.y`:

- pre-release **не** мержится в `main` — автообновление раскатает его на
  продакшен;
- проверьте его на staging-копии;
- перед merge замените версию на стабильную.

## Docker

Docker-установка не тянет `main` автоматически:

```bash
docker compose pull
docker compose up -d --build
curl -fsS http://127.0.0.1:3000/healthz
```

Один экземпляр бота на токен: не запускайте старую и новую версию
одновременно.

## Шаблон заметок к релизу

```markdown
## X.Y.Z — ГГГГ-ММ-ДД

### Added
- …

### Changed
- …

### Fixed
- …

### Upgrade
- ручные шаги или «нет»
```

## Связанные документы

- [VERSIONING.md](VERSIONING.md) — SemVer, совместимость, теги.
- [UPGRADING.md](UPGRADING.md) — обновление установок и миграции.
- [AUTO-UPDATE.md](AUTO-UPDATE.md) — как работает автообновление и откат.
- [CI.md](CI.md) — обязательные проверки.
- [CHANGELOG.md](../CHANGELOG.md) — история версий.
