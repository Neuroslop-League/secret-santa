# Разработка

## Требования

- Node.js 24 (нужен встроенный `node:sqlite`); npm-зависимостей нет.
- Любой редактор; сборки и транспайлинга нет.

## Локальный запуск

```bash
export BOT_TOKEN='123456:TEST' \
       BOT_USERNAME='test_bot' \
       APP_URL='http://127.0.0.1:3000' \
       BOT_POLLING='false' \
       DATABASE_PATH='/tmp/santa-dev.sqlite' \
       PORT=3000
node server/index.mjs
```

Откройте `http://127.0.0.1:3000` — вне Telegram приложение покажет «Откройте
приложение через Telegram», это ожидаемо. Для отладки API используйте тестовый
хелпер (см. ниже).

`BOT_POLLING=false` обязателен: иначе локальная копия начнёт конкурировать за
`getUpdates` с ботом (в том числе с продакшеном, если токен один).

## Тесты

```bash
npm test          # node --test tests/*.test.mjs
npm run check     # синтаксис всех серверных модулей
```

CI (`.github/workflows/ci.yml`) гоняет тесты на Node 24 и собирает Docker-образ
с проверкой `/healthz`. Подробно — [CI.md](CI.md).

Тест поднимает настоящий сервер на отдельном порту с временной БД и проверяет
контракт API: подпись, просрочку, доступ к чужой игре, минимум участников,
права организатора, приватность получателей, однократность жеребьёвки,
`/healthz`.

Чтобы добавить кейс, используйте готовые хелперы в файле:

```js
const [status, body] = await api('/groups', 1, 'POST', {name:'Друзья'});
// api(path, telegramUserId, method, body, rawInitData?)
```

## Скрипты развёртывания

Вся обвязка — bash, без внешних зависимостей кроме `coreutils`/`git`/`curl`.

```bash
bash -n deploy/install.sh                    # синтаксис
shellcheck -x -s bash -S warning deploy/*.sh deploy/lib.sh scripts/*.sh
systemd-analyze verify deploy/systemd/*.service deploy/systemd/*.timer
```

Все статические проверки обвязки одной командой (ничего не меняет на хосте):

```bash
./scripts/check-deploy.sh
```

Проверить рендеринг nginx-шаблонов, ничего не устанавливая:

```bash
NGINX_DIR=/tmp/nginx-test TEMPLATE_DIR=deploy/nginx bash -c '
  . deploy/lib.sh
  render_nginx_config santa.example.com 127.0.0.1:3000 letsencrypt /c/fullchain.pem /c/privkey.pem'
grep -r '@[A-Z_]*@' /tmp/nginx-test || echo 'no placeholders left'
```

Проверить установщик без изменений в системе:

```bash
sudo ./deploy/install.sh --domain santa.example.com \
  --bot-token '1:TEST' --bot-username test_bot --dry-run
```

## Структура кода

| Файл | Ответственность |
|------|-----------------|
| `server/index.mjs` | HTTP-сервер, авторизация, API, бот, graceful shutdown |
| `server/domain.mjs` | правила игры (состав, жеребьёвка, ограничения, дедлайны) |
| `server/commands.mjs` | slash-команды бота |
| `server/reminders.mjs` | таймер напоминаний |
| `server/db.mjs` | схема, миграции, подключение к SQLite |
| `server/i18n.mjs` | выбор языка, `translate`/`translator`, проверка каталогов |
| `server/locales/ru.mjs`, `en.mjs` | все пользовательские тексты сервера |
| `server/minigames.mjs` | движок мини-игр (регистрация, раунды, действия) |
| `public/app.js` | экраны, вызовы API, `Telegram.WebApp` |
| `public/i18n.js` | словари интерфейса (ru/en) и выбор языка |
| `public/style.css` | оформление |
| `public/snow.js` | снегопад с учётом `prefers-reduced-motion` |
| `tests/backend.test.mjs` | интеграционные тесты API (живой процесс) |
| `tests/commands.test.mjs` | тесты команд бота |
| `tests/domain.test.mjs` | правила игры, миграции, напоминания |
| `tests/minigames.test.mjs` | движок мини-игр |
| `tests/i18n.test.mjs` | синхронность словарей и серверный `/language` |
| `tests/frontend.test.mjs` | разметка, снегопад и запуск без Telegram |
| `deploy/lib.sh` | общие функции установщика и скриптов |
| `deploy/install.sh` | установка «под ключ» |
| `deploy/uninstall.sh` | удаление |
| `deploy/nginx/`, `deploy/systemd/` | шаблоны конфигурации |
| `.github/workflows/ci.yml` | CI: тесты и Docker smoke-тест |
| `scripts/` | автообновление, бэкап, снимок БД |
| `scripts/check-deploy.sh` | статические проверки deploy-обвязки |

## Соглашения

- **Никаких новых зависимостей без необходимости.** Сервер использует только
  стандартную библиотеку Node.
- Ошибки — через `error(status, code)` / `domainError(status, key)`; текст берётся
  из каталога в `server/locales/`, поэтому новых русских строк в коде быть не
  должно. Новая строка = новый ключ в **обоих** каталогах и в `public/i18n.js`,
  если она нужна интерфейсу.
- Любой ввод валидируется по длине и типу (`string()`).
- SQL — только через подготовленные выражения с параметрами.
- Пользовательские данные в HTML — через `esc()`.
- Приватность: `recipient_id` никогда не попадает в чужие ответы; данные
  мини-игр (`state`, `data`) видит только участник группы.
- Новая мини-игра — объект с `id`, `title` (ru/en), `actions`, `view`; регистрируйте
  его в `server/index.mjs` через `minigames.register(game)`.
- Комментарии в коде — по-английски, интерфейс и документация — по-русски.

## Изменение схемы БД

Схема создаётся при старте из `SCHEMA` (`CREATE TABLE/INDEX IF NOT EXISTS`), а
новые колонки добавляет `migrate()` в `server/db.mjs`:

```js
const ADDED_COLUMNS = [
  ['groups', 'archived', 'INTEGER NOT NULL DEFAULT 0'], // [таблица, колонка, DDL]
];
```

Одна строка в этом массиве — и существующая база обновится при следующем
запуске (проверка по `PRAGMA table_info`). Ничего вручную запускать не нужно:
автообновление перезапускает службу. Для новых таблиц достаточно добавить
`CREATE TABLE IF NOT EXISTS` в `SCHEMA` и тест-миграцию в
`tests/domain.test.mjs`.

## Ветки и релизы

- `main` — продакшен-ветка, её и тянет автообновление.
- Изменения — через pull request; перед мержем тесты должны быть зелёными.
- Тег/коммит в `main` автоматически разъезжается по установкам в течение
  ~15 минут.
- Номер версии, правила SemVer, теги и порядок релиза —
  [VERSIONING.md](VERSIONING.md). Версия поднимается в том же pull request,
  история изменений — в [CHANGELOG.md](../CHANGELOG.md).
- Как предложить изменение и что проверить перед PR —
  [CONTRIBUTING.md](../CONTRIBUTING.md).
- Обновление установок между версиями и откат — [UPGRADING.md](UPGRADING.md).
- Практический сценарий выпуска и теги — [RELEASES.md](RELEASES.md).

## Отладка Telegram Mini App

Полноценно — только из Telegram и только через публичный HTTPS. Советы:

- Разверните тестовый бот на отдельном домене и не используйте прод-токен.
- В desktop-клиенте Telegram: правый клик по Mini App → «Inspect» (DevTools).
- `tg.initDataUnsafe` показывает то, что прислал клиент; подпись проверяется
  на сервере, поэтому подделанные данные не пройдут.
- Логи сервера: `journalctl -u secret-santa -f`.

## Что проверить перед релизом

- [ ] `node --test tests/*.test.mjs` зелёный
- [ ] `shellcheck` чистый, `systemd-analyze verify` без ошибок
- [ ] Установщик проходит `--dry-run` для всех TLS-режимов
- [ ] Рендеринг nginx не оставляет `@PLACEHOLDERS@`
- [ ] Новая версия проходит тест автообновления на staging-сервере
- [ ] Документация в `docs/` обновлена вместе с поведением
