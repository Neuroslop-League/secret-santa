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
node --test tests/*.test.mjs
```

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
| `server/index.mjs` | HTTP-сервер, авторизация, API, бот |
| `server/commands.mjs` | slash-команды бота |
| `server/db.mjs` | схема и подключение к SQLite |
| `public/app.js` | экраны, вызовы API, `Telegram.WebApp` |
| `public/style.css` | оформление |
| `tests/backend.test.mjs` | интеграционные тесты API |
| `tests/commands.test.mjs` | тесты команд бота |
| `deploy/lib.sh` | общие функции установщика и скриптов |
| `deploy/install.sh` | установка «под ключ» |
| `deploy/uninstall.sh` | удаление |
| `deploy/nginx/`, `deploy/systemd/` | шаблоны конфигурации |
| `scripts/` | автообновление, бэкап, снимок БД |

## Соглашения

- **Никаких новых зависимостей без необходимости.** Сервер использует только
  стандартную библиотеку Node.
- Ошибки API — через `error(status, message)`; текст на русском, по делу.
- Любой ввод валидируется по длине и типу (`string()`).
- SQL — только через подготовленные выражения с параметрами.
- Пользовательские данные в HTML — через `esc()`.
- Приватность: `recipient_id` никогда не попадает в чужие ответы.
- Комментарии в коде — по-английски, интерфейс и документация — по-русски.

## Изменение схемы БД

Схема создаётся через `CREATE TABLE IF NOT EXISTS` при старте. Для новой
колонки добавьте идемпотентную миграцию рядом с созданием таблиц, например:

```js
try { db.exec('ALTER TABLE groups ADD COLUMN archived INTEGER NOT NULL DEFAULT 0'); }
catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }
```

Миграция должна безопасно применяться к уже заполненной базе: автообновление
перезапускает службу без ручных шагов.

## Ветки и релизы

- `main` — продакшен-ветка, её и тянет автообновление.
- Изменения — через pull request; перед мержем тесты должны быть зелёными.
- Тег/коммит в `main` автоматически разъезжается по установкам в течение
  ~15 минут.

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
