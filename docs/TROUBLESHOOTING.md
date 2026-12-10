# Решение проблем

Начинайте с трёх команд — они отвечают на большинство вопросов:

```bash
systemctl status secret-santa --no-pager
journalctl -u secret-santa -n 60 --no-pager
curl -fsS https://<домен>/healthz
```

## Интерфейс не на том языке

- Порядок выбора: `?lang=` в ссылке → сохранённый язык пользователя →
  `language_code` из Telegram → русский.
- Проверить сохранённое значение:
  `sqlite3 data/santa.sqlite "SELECT language FROM users WHERE id=<id>;"`.
- В боте `/language` показывает текущий язык и две кнопки, `/language ru`
  переключает сразу.
- В мини-приложении выбор хранится ещё и в `localStorage` (`santa-lang`); если
  очистить его, язык вернётся к серверному.
- Перезапуск не нужен: изменение применяется к следующему сообщению или запросу.
- Языка нет в меню бота — проверьте, что он есть в `LOCALES`, и что при старте
  отработал `setMyCommands` (в журнале `Bot commands registered (xx)`).

## Мини-игры не создаются

Ответ `409` с кодом `minigames.createDisabled` означает, что движок поднят, но ни
одна игра не зарегистрирована — так и должно быть в текущей версии. Когда игра
появится (`minigames.register(game)` в `server/index.mjs`), каталог
`GET /api/minigames` перестанет быть пустым, а заглушка в интерфейсе исчезнет.

Если раунд «не найден» (`404 minigames.notFound`), проверьте, что вы участник
именно той игры: раунды видны только участникам группы.

## Установка

### `Run deploy/install.sh from the repository checkout`

Скрипт запускают не из клона репозитория. `cd` в каталог с `server/index.mjs`
или клонируйте репозиторий заново.

### `The installer must run from a Git checkout`

Каталог скопирован без `.git` (например, через zip). Автообновление без Git
невозможно: клонируйте репозиторий.

### `DNS: <домен> не разрешается` / `указывает на приватный адрес`

- Проверьте A/AAAA-запись: `dig +short <домен>`.
- Домен должен указывать на публичный IP сервера, а не на `192.168.*`/`10.*`.
- DNS распространяется до нескольких часов. Дождитесь и повторите.
- Проверить IP и не тратить лимиты Let's Encrypt: `--expected-ip <ipv4>`.
- Нет домена вообще? `--tls none` или `--tls manual`.

### `Certbot failed`

```bash
sudo tail -50 /var/log/letsencrypt/letsencrypt.log
```

Частые причины: порт 80 закрыт файрволом/провайдером; DNS ещё не обновился;
исчерпан лимит Let's Encrypt (5 неудач/час) — подождите; nginx занял порт 80 при
standalone-режиме.

```bash
sudo ufw allow 80,443/tcp      # если используется ufw
sudo ss -ltnp | grep ':80 '
```

Другой вариант — `--tls acme-webroot` (не останавливает nginx) или
`--tls manual` с готовым сертификатом.

### `node:sqlite` / `node --version` меньше 24

```bash
node --version
which -a node
```

Нужен Node.js ≥ 24. Установщик скачивает его в `/usr/local/lib/nodejs` и
симлинкует `/usr/local/bin/node`. Если в системе несколько Node, PATH мог
выбрать другой:

```bash
hash -r
/usr/local/bin/node --version
sudo sed -i 's#^ExecStart=.*#ExecStart=/usr/local/bin/node server/index.mjs#' \
  /etc/systemd/system/secret-santa.service
sudo systemctl daemon-reload && sudo systemctl restart secret-santa
```

### Установка прервалась посередине

Установщик идемпотентен — просто запустите его снова с теми же флагами. Токен
подхватится из `/etc/secret-santa/bot-token`, база не тронется.

## Служба не запускается

```bash
journalctl -u secret-santa -n 80 --no-pager
systemctl cat secret-santa
sudo -u secret-santa bash -c 'set -a; . /etc/secret-santa/secret-santa.env; set +a; cd /opt/secret-santa/app && node server/index.mjs'
```

| Ошибка в журнале | Причина | Решение |
|------------------|---------|---------|
| `Set BOT_TOKEN, BOT_USERNAME and APP_URL` | пустой/отсутствующий env | заполните `/etc/secret-santa/secret-santa.env` |
| `APP_URL must use HTTPS` | HTTP-адрес при `NODE_ENV=production` | используйте HTTPS или `--tls none` |
| `EACCES … /data` | права на каталог данных | `chown -R secret-santa:secret-santa /opt/secret-santa/data` |
| `EADDRINUSE` | порт занят другим процессом | `ss -ltnp \| grep 3000`, остановите дубликат или смените `PORT` |
| `SQLITE_CANTOPEN` | нет каталога/прав | `install -d -m 0700 -o secret-santa -g secret-santa /opt/secret-santa/data` |

## Приложение не открывается в Telegram

Порядок проверки:

1. **URL открывается в браузере** — если нет, смотрите nginx ниже.
2. **Mini App включён в BotFather** и URL совпадает с `APP_URL` (символ в
   символ, без завершающего `/`).
3. **Сертификат валиден** и выдан на это имя: `curl -vI https://<домен>`.
4. **Кнопка меню/приглашение** ведут на правильный домен.
5. Если страница пустая в desktop-клиенте — откройте в мобильном Telegram,
   `X-Frame-Options`/CSP не должны блокировать iframe.

## `Откройте приложение через Telegram`

Страница открыта не из Telegram (или у клиента устаревшая версия). `initData`
появляется только внутри клиента. В браузере это ожидаемое поведение.

## `Сессия истекла, откройте приложение заново`

`auth_date` старше 24 часов. Закройте и снова откройте Mini App из бота. Если
повторяется постоянно — проверьте часы сервера:

```bash
timedatectl status
sudo timedatectl set-ntp true
```

## `Неверная подпись Telegram`

- `BOT_TOKEN` в env не соответствует боту, из которого открыто приложение
  (например, остался токен тестового бота).
- Приложение открыто по старому адресу после смены токена.

## nginx

```bash
sudo nginx -t
sudo nginx -T | sed -n '/secret-santa/,/^}/p'
journalctl -u nginx -n 40 --no-pager
```

| Симптом | Причина | Решение |
|---------|---------|---------|
| `502 Bad Gateway` | приложение не слушает порт | `systemctl status secret-santa`, проверьте `PORT` |
| `404` на всех путях | другой `server_name` / default server | проверьте `server_name` и `sites-enabled` |
| `413 Request Entity Too Large` | маленький `client_max_body_size` | в шаблоне 32k — не уменьшайте ниже 16k |
| `http2` ошибка конфигурации | версия nginx | `sudo secret-santa-update --force` (пересоберёт конфиг) |
| циклический редирект | HTTPS-блок на 80 порту | порт-80 конфиг должен отдавать ACME и 301 |

## Команды бота

| Симптом | Причина | Решение |
|---------|---------|---------|
| `/help` не работает, меню команд пустое | бот не перезапускался после обновления | `sudo systemctl restart secret-santa` |
| Бот отвечает «Неизвестная команда» | опечатка или старая версия кода | `/help`, обновитесь: `sudo secret-santa-update` |
| В группе бот молчит | это осознанно: команды только в личном чате | напишите боту в личку |
| «Слишком много команд подряд» | анти-флуд, 20 в минуту | подождите минуту или измените `BOT_RATE_LIMIT` |
| `/open` пишет «не найдена» | номер/название/ID не совпадают | `/games` покажет точные номера |
| После перезапуска «слетела» выбранная игра | состояние диалога живёт в памяти | выполните `/game` или `/open` снова |
| `Ограничения несовместимы, уберите часть исключений` | запретов больше, чем позволяет число участников (например, 3 игрока и запрет пары) | снимите ограничение: `/exclude - @user` или добавьте участников |
| `Повторная жеребьёвка возможна через N мин.` | троттлинг `/redraw` — раз в 10 минут | подождите или используйте первый `/draw` |
| `/deadline` пишет «Такой даты не существует» | неверная дата/время | формат `ДД.ММ.ГГГГ ЧЧ:ММ`, время московское |
| Напоминания не приходят | дедлайн не задан или игра уже сыграна | `/deadline`, проверьте статус: `/game` |
| `429` от API | больше 60 изменяющих запросов в минуту | подождите минуту (`Retry-After: 60`) |
| Бот молчит после `kill` | graceful shutdown ждёт до 8 секунд | это нормально, `systemctl restart` завершит остановку |

## Бот не отвечает на `/start`

```bash
journalctl -u secret-santa | grep -i telegram | tail -20
curl -s "https://api.telegram.org/bot<ТОКЕН>/getMe"
curl -s "https://api.telegram.org/bot<ТОКЕН>/getWebhookInfo"
```

- `Conflict: terminated by other getUpdates` — второй экземпляр с тем же
  токеном (часто забытый `node server/index.mjs` или dev-копия). Остановите его.
- `Webhook is active` — снимите webhook: `…/deleteWebhook`.
- `Unauthorized` — токен отозван; обновите его.

## Автообновление

```bash
systemctl status secret-santa-update.service
journalctl -u secret-santa-update -n 60
sudo secret-santa-update --dry-run
sudo git -C /opt/secret-santa/app ls-remote origin
```

| Симптом | Причина | Решение |
|---------|---------|---------|
| `git fetch failed` | нет сети / нет прав на репозиторий | проверьте DNS, ключ/токен |
| `Local modifications in /opt/secret-santa/app` | ручная правка кода | перенесите правку в Git, затем `git checkout -- .` |
| `Another Secret Santa task is already running` | параллельный запуск | подождите, проверьте `systemctl list-jobs` |
| `Откат на <коммит>` в журнале | новая версия не прошла `/healthz` | посмотрите ошибку в журнале службы, исправьте в Git |
| Ничего не происходит | таймер выключен | `systemctl enable --now secret-santa-update.timer` |

Отключить на время, если обновления мешают:

```bash
sudo systemctl disable --now secret-santa-update.timer
```

## Бэкапы

```bash
sudo secret-santa-backup --list
journalctl -u secret-santa-backup -n 40
```

- `Database not found` — неверный `DATA_DIR` в `/etc/secret-santa/install.conf`.
- `Snapshot verification failed` — повреждён диск; проверьте `dmesg`, сделайте
  бэкап другим способом и проверьте `PRAGMA integrity_check`.
- Копии не появляются — таймер выключен или `Persistent=true` ждёт загрузки.

## Напоминания и алерты

- Напоминания о дедлайне проверяются раз в минуту (`REMINDER_INTERVAL_MS`) и
  отправляются за 24 и за 2 часа. Отметки хранятся в БД `reminders` — после
  перезапуска повторов не будет.
- Если задан `TELEGRAM_ADMIN_CHAT_ID`, администратор получает сообщения об
  ошибках `500` и о неудачных уведомлениях о жеребьёвке (не чаще раза в минуту).

```bash
# проверить, что таймер работает
journalctl -u secret-santa | grep -i reminder
sudo -u secret-santa node -e 'const{DatabaseSync}=require("node:sqlite");console.log(new DatabaseSync("/opt/secret-santa/data/santa.sqlite").prepare("select * from reminders").all())'
```

## Диагностический снимок для поддержки

```bash
{
  echo '--- versions'; node --version; nginx -v 2>&1; systemctl --version | head -1
  echo '--- service'; systemctl status secret-santa --no-pager
  echo '--- listeners'; ss -ltnp
  echo '--- env keys'; cut -d= -f1 /etc/secret-santa/secret-santa.env
  echo '--- state'; cat /etc/secret-santa/install.conf
  echo '--- health'; curl -fsS http://127.0.0.1:3000/healthz
  echo '--- log'; journalctl -u secret-santa -n 100 --no-pager
} > /tmp/santa-diag.txt 2>&1
```

Файл не содержит токенов (`env` выводится только по именам ключей), но перед
публикацией просмотрите его.
