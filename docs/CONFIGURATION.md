# Конфигурация

## Язык

Отдельной переменной нет: язык — свойство пользователя, а не установки.

| Где | Как задаётся | Приоритет |
|-----|--------------|-----------|
| Мини-приложение | переключатель `RU`/`EN` в шапке, запрос `?lang=en` | сохраняется в профиле |
| Бот | `/language en`, кнопки после `/language` | сохраняется в профиле |
| Первый контакт | `language_code` из Telegram | записывается только если язык ещё не выбран |
| API без сохранённого языка | заголовок `Accept-Language` | только на этот запрос |

Каталоги текстов: `server/locales/ru.mjs`, `server/locales/en.mjs` (сервер) и
`public/i18n.js` (интерфейс). Новый язык добавляется каталогом с тем же набором
ключей и строкой в `LOCALES` (`server/i18n.mjs`) и `SANTAI18N` (`public/i18n.js`);
`npm test` сразу покажет расхождения.

## Переменные окружения

Файл для systemd-установки: `/etc/secret-santa/secret-santa.env` (0600, root).
Для Docker — `.env` в каталоге репозитория (см. `.env.example`).

| Переменная | Обязательна | По умолчанию | Описание |
|-----------|-------------|--------------|----------|
| `BOT_TOKEN` | да | — | Токен из BotFather. Секрет: не попадает в журналы и ответы API. |
| `BOT_USERNAME` | да | — | Username бота **без** `@`. Используется в ссылках-приглашениях и кнопках. |
| `APP_URL` | да | — | Публичный URL приложения без завершающего `/`. В production обязан начинаться с `https://` (кроме `NODE_ENV≠production`). |
| `PORT` | нет | случайный свободный | Локальный HTTP-порт. Установщик выбирает свободный порт и сохраняет его при переустановке. |
| `HOST` | нет | `127.0.0.1` | Адрес прослушивания. В контейнере — `0.0.0.0` (задаётся в `Dockerfile`). |
| `DATABASE_PATH` | нет | `./data/santa.sqlite` | Путь к файлу SQLite. Каталог создаётся автоматически. |
| `NODE_ENV` | нет | — | `production` включает требование HTTPS для `APP_URL`. |
| `BOT_POLLING` | нет | включён | `false` отключает long polling — режим без бота, только API (используется в тестах). |
| `STATIC_DIR` | нет | `./public` | Каталог со статикой мини-приложения. |
| `TELEGRAM_ADMIN_CHAT_ID` | нет | — | Chat ID для результатов автообновления (успех/откат) и алертов сервера об ошибках (не чаще раза в минуту). Бот должен уже состоять с этим чатом в переписке. |
| `BOT_RATE_LIMIT` | нет | `20` | Лимит команд/нажатий в минуту на одного пользователя. |
| `API_RATE_LIMIT` | нет | `60` | Лимит мутирующих запросов API в минуту на пользователя. |
| `REMINDER_INTERVAL_MS` | нет | `60000` | Как часто проверять дедлайны для напоминаний. |

При отсутствии обязательной переменной процесс завершается с ошибкой
`Set BOT_TOKEN, BOT_USERNAME and APP_URL` — это видно в
`journalctl -u secret-santa`.

Дедлайны и напоминания всегда считаются в **Europe/Moscow** (UTC+3, без
перехода на летнее время). Отдельной переменной для таймзоны нет: время в
`/deadline`, в карточке игры и в Mini App вводится и показывается в МСК.

### Пример файла

```ini
# /etc/secret-santa/secret-santa.env
BOT_TOKEN=123456789:AAH…
BOT_USERNAME=my_santa_bot
APP_URL=https://santa.example.com
NODE_ENV=production
PORT=3000
DATABASE_PATH=/opt/secret-santa/data/santa.sqlite
# TELEGRAM_ADMIN_CHAT_ID=123456789
# API_RATE_LIMIT=60
# REMINDER_INTERVAL_MS=60000
```

После изменения переменных перезапустите службу:

```bash
sudo systemctl restart secret-santa
journalctl -u secret-santa -n 20
```

## Состояние установки

`/etc/secret-santa/install.conf` (0600) создаётся установщиком и читается
скриптами обновления, бэкапа и удаления:

```bash
APP_DIR=/opt/secret-santa/app
DATA_DIR=/opt/secret-santa/data
BACKUP_DIR=/var/backups/secret-santa
ENV_FILE=/etc/secret-santa/secret-santa.env
STATE_DIR=/etc/secret-santa
SERVICE_NAME=secret-santa
SERVICE_USER=secret-santa
APP_PORT=3000
DOMAIN=santa.example.com
TLS_MODE=auto
BRANCH=main
BACKUP_RETAIN=30
WEBROOT=/var/www/letsencrypt
```

| Ключ | Смысл | Меняется вручную? |
|------|-------|-------------------|
| `BRANCH` | ветка для автообновления | да |
| `BACKUP_RETAIN` | сколько снимков хранить | да |
| `APP_PORT` | локальный порт (должен совпадать с `PORT`) | с осторожностью |
| `DOMAIN`, `TLS_MODE` | для рендеринга nginx | лучше через установщик |
| остальное | пути и имена юнитов | через `--app-dir` и т. п. |

## Флаги установщика

```bash
./deploy/install.sh --help
```

| Флаг | По умолчанию | Описание |
|------|--------------|----------|
| `--domain <host>` | — | Публичный домен; из него выводится `APP_URL` |
| `--app-url <url>` | — | Полный публичный URL (альтернатива `--domain`) |
| `--bot-token <token>` | — | Токен бота (или `/etc/secret-santa/bot-token`) |
| `--bot-username <name>` | — | Username без `@` |
| `--email <addr>` | без e-mail | Контакт для Let's Encrypt |
| `--tls <mode>` | `auto` | `auto`, `letsencrypt`, `acme-webroot`, `manual`, `none` |
| `--cert`, `--key` | — | Сертификат для `--tls manual` |
| `--expected-ip <ipv4>` | — | Не выпускать сертификат, если DNS указывает не туда |
| `--app-dir <path>` | `/opt/secret-santa/app` | Каталог кода |
| `--data-dir <path>` | `/opt/secret-santa/data` | Каталог SQLite |
| `--backup-dir <path>` | `/var/backups/secret-santa` | Каталог бэкапов |
| `--port <n>` | свободный случайный | Локальный порт; при переустановке сохраняется прежний |
| `--service-user <name>` | `secret-santa` | Системный пользователь |
| `--no-nginx` | выкл. | Не настраивать nginx |
| `--dry-run` | выкл. | Только напечатать шаги |
| `--help` | — | Справка |

Правила валидации: домен и username проверяются по допустимым символам, порт —
в диапазоне 1–65535, `APP_URL` должен соответствовать режиму TLS
(`http://` только с `--tls none`), для `--tls manual` обязательны `--cert` и
`--key`.

## Флаги скриптов

| Команда | Флаги |
|---------|-------|
| `secret-santa-update` | `--dry-run`, `--force`, `--help` |
| `secret-santa-backup` | `--list` |
| `secret-santa-token` | `--check`, `--help`; токен — аргументом или скрытым запросом |
| `secret-santa-uninstall` | `--purge`, `--dry-run`, `--help` |

## Переменные для разработки

При локальном запуске (`node server/index.mjs`) `.env` не читается
автоматически — экспортируйте переменные сами:

```bash
export BOT_TOKEN='123:TEST' BOT_USERNAME=test_bot \
       APP_URL=http://127.0.0.1:3000 BOT_POLLING=false \
       DATABASE_PATH=/tmp/santa.sqlite PORT=3000
node server/index.mjs
```

`BOT_POLLING=false` обязателен, если не хотите, чтобы разработческая копия
конкурировала с продакшен-ботом за `getUpdates`.

### Админ-панель Telegram

`TELEGRAM_ADMIN_IDS` — числовые ID пользователей через запятую. Если параметр
не задан, используется `TELEGRAM_ADMIN_CHAT_ID`; если задан пустым, доступ
отключён. `TELEGRAM_ADMIN_CHAT_ID` по-прежнему определяет получателя автоматических
системных уведомлений, которому нужно предварительно написать боту.
`BOT_ADMIN_UPDATE=false` запрещает запросы обновления из панели. `DATA_DIR`
определяет каталог маркера запроса, по умолчанию это каталог `DATABASE_PATH`;
он должен совпадать с каталогом, указанным при установке systemd.
