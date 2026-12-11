# Установка

Пошаговое руководство: от пустого сервера до работающего бота в Telegram.
Полный список флагов — в [CONFIGURATION.md](CONFIGURATION.md).

## 1. Что понадобится

| Требование | Детали |
|-----------|--------|
| Сервер | Debian 12/13 или Ubuntu 22.04+, x86_64 или arm64, ≥1 ГБ RAM |
| Root-доступ | `sudo` или прямой вход под root |
| Домен | A-запись (и желательно AAAA) указывает на IP сервера |
| Порты | 80 и 443 открыты из интернета |
| Бот | создан через [@BotFather](https://t.me/BotFather), сохранён токен |

Проверить DNS до установки:

```bash
dig +short santa.example.com        # должен показать IP сервера
curl -4 ifconfig.me                 # публичный IPv4 сервера
```

Сертификат Let's Encrypt не выдаётся, если домен указывает на приватный или
чужой адрес. Установщик это проверяет и останавливается с понятной ошибкой,
чтобы не тратить лимиты Let's Encrypt.

### Создание бота

1. Откройте [@BotFather](https://t.me/BotFather), отправьте `/newbot`.
2. Задайте имя и username (username понадобится без `@`).
3. Сохраните токен вида `123456789:AAH…` в менеджере секретов.

Mini App включается в самом конце (шаг 6): BotFather требует уже работающий
HTTPS-адрес, поэтому сначала нужно развернуть приложение.

## 2. Клонирование

Самый короткий путь — один скрипт из корня репозитория. Он скачает код сам,
спросит домен, токен и username и вызовет `deploy/install.sh`:

```bash
curl -fsSL https://raw.githubusercontent.com/Neuroslop-League/secret-santa/main/install.sh \
  | sudo bash
```

Скрипт спросит домен, username бота, токен (ввод не отображается) и, при
желании, e-mail для Let's Encrypt. Вопросы читаются из `/dev/tty`, поэтому
`curl … | sudo bash` работает как обычно — главное, чтобы сессия была
интерактивной. Параметры можно передать и флагами, тогда вопросов не будет:

```bash
curl -fsSL …/install.sh | sudo bash -s -- --domain santa.io --bot-username my_bot
```

Тот же скрипт работает и из клона:

```bash
git clone https://github.com/Neuroslop-League/secret-santa.git
cd secret-santa
sudo ./install.sh
```

После установки откройте новый терминал (или `exec bash`): `sudo bash` из
конвейера читает скрипт из stdin, поэтому в исходной сессии пропадёт подсказка
shell.

`install.sh` — обёртка: он ставит `git`/`curl`, кладёт токен в
`/etc/secret-santa/bot-token` (а не в аргументы командной строки, где его видно
в `ps`), передаёт остальные флаги в `deploy/install.sh` и печатает чек-лист для
BotFather. Токен можно передать через `BOT_TOKEN`, чтобы он не попал даже в
историю shell:

```bash
BOT_TOKEN='123456789:AAH…' sudo -E ./install.sh --domain santa.io --bot-username santa_bot -y
```

Дальше описан ручной путь — он нужен, если вы хотите контролировать каждый шаг
или ставить из архива без сети.

```bash
git clone https://github.com/Neuroslop-League/secret-santa.git
cd secret-santa
```

Установщик должен запускаться **из Git-клона**: это позволяет включить
автообновление (каталог `/opt/secret-santa/app` становится отдельным
checkout-ом того же репозитория).

## 3. Установка

```bash
sudo ./deploy/install.sh \
  --domain santa.example.com \
  --bot-token '123456789:AAH…' \
  --bot-username my_santa_bot \
  --email admin@example.com
```

Что происходит по шагам:

1. `apt` устанавливает `curl git rsync openssl nginx` (и `certbot` при необходимости).
2. Если Node.js 24 нет — скачивается официальный архив с nodejs.org и
   проверяется по SHA-256 (`/usr/local/lib/nodejs`).
3. Создаётся системный пользователь `secret-santa` и каталоги:
   `/opt/secret-santa/app` (код), `/opt/secret-santa/data` (БД, 0700),
   `/var/backups/secret-santa`, `/etc/secret-santa`.
4. Код копируется в `/opt/secret-santa/app` без `.git/docs/tests`, каталог
   инициализируется как Git-checkout нужного коммита.
5. Создаётся `/etc/secret-santa/secret-santa.env` (0600) с токеном и путями.
6. Устанавливаются и включаются юниты systemd (служба + два таймера).
7. Служба запускается, установщик ждёт ответа `/healthz` (до 40 с).
8. Выдаётся сертификат Let's Encrypt (или используется существующий).
9. Генерируется конфигурация nginx, проверяется `nginx -t`, nginx перезагружается.
10. Создаётся первый бэкап, включаются таймеры обновления и бэкапа.

В конце печатается чек-лист с URL для BotFather и командами проверки.

### Флаги, которые чаще всего нужны

```bash
# Свой сертификат вместо Let's Encrypt
sudo ./deploy/install.sh --domain s.io --tls manual \
  --cert /etc/ssl/s.io/fullchain.pem --key /etc/ssl/s.io/privkey.pem \
  --bot-token '…' --bot-username bot

# Только HTTP (за Cloudflare/внешним TLS-прокси)
sudo ./deploy/install.sh --app-url http://s.io --tls none \
  --bot-token '…' --bot-username bot

# Без nginx (nginx уже настроен вручную)
sudo ./deploy/install.sh --domain s.io --no-nginx \
  --bot-token '…' --bot-username bot

# Нестандартный порт и каталог данных
sudo ./deploy/install.sh --domain s.io --port 4000 \
  --data-dir /srv/santa-data \
  --bot-token '…' --bot-username bot

# Посмотреть план без изменений
sudo ./deploy/install.sh --domain s.io --bot-token '…' --bot-username bot --dry-run
```

**Установщик идемпотентен.** Повторный запуск не трогает базу и сертификат,
обновляет конфигурацию nginx и юниты. Токен можно не указывать повторно — он
читается из `/etc/secret-santa/bot-token`.

`--dry-run` выполняет все проверки (включая DNS для Let's Encrypt), но ничего не
меняет. Установщик берёт общую блокировку `/run/secret-santa.lock`, поэтому не
может пересечься с автообновлением или бэкапом: второй запуск сразу завершится с
понятной ошибкой, а не испортит конфигурацию на полпути.

Если `TELEGRAM_ADMIN_CHAT_ID` не задан, установщик предупредит: без него не
уходят алерты об обновлениях и бэкапах. Исходники можно ставить и из архива без
`.git` — тогда код сохраняется как снимок, а историю подтянет первое
автообновление.

Токен можно не передавать в командной строке (он попадёт в историю shell и в
`ps`), а положить в файл заранее:

```bash
sudo install -m 0600 /dev/null /etc/secret-santa/bot-token
sudo sh -c 'printf %s "123456789:AAH…" > /etc/secret-santa/bot-token'
sudo ./deploy/install.sh --domain s.io --bot-username bot
```

## 4. Проверка

```bash
curl -fsS https://santa.example.com/healthz        # {"status":"ok"}
systemctl status secret-santa --no-pager
journalctl -u secret-santa -n 30 --no-pager
sudo secret-santa-backup --list
systemctl list-timers 'secret-santa*'
```

`santa.example.com` должен открываться в браузере как страница «Тайный Санта»
(вне Telegram приложение попросит открыть его через бота — это нормально).

## 5. Настройка BotFather

1. `/mybots` → выберите бота → **Bot Settings** → **Configure Mini App**.
2. **Enable Mini App**, URL: `https://santa.example.com`.
3. При необходимости задайте кнопку меню: **Configure Mini App** → **Edit menu button**.

Ссылки-приглашения имеют вид `https://t.me/my_santa_bot?startapp=<токен>` — они
работают только когда Mini App включён и URL совпадает с `APP_URL`.

## 6. Приёмочный тест

1. Откройте бота, отправьте `/start` — придёт кнопка «Открыть Тайного Санту».
   Проверьте и чат-сценарий: `/new` → название → `/invite`
   ([BOT-COMMANDS.md](BOT-COMMANDS.md)).
2. Создайте игру, скопируйте приглашение.
3. Откройте приглашение со второго аккаунта Telegram и присоединитесь.
4. Заполните имя и пожелание в обоих аккаунтах.
5. Организатор нажимает «Провести жеребьёвку» — оба получают уведомление,
   каждый видит только своего получателя.
6. Проверьте, что третья попытка присоединиться после жеребьёвки отклоняется.
7. Проверьте `/who` в чате — получатель совпадает с показанным в приложении.
8. Проверьте новые возможности: `/budget 2000 ₽`, `/deadline 31.12.2026 18:00`,
   `/exclude @friend`, `/remind`, `/redraw` (после жеребьёвки).

## Docker

Docker — альтернатива для тех, у кого уже есть Docker и внешний TLS-прокси.
Автообновление и таймеры systemd в этом варианте не используются.

```bash
cp .env.example .env
$EDITOR .env        # BOT_TOKEN, BOT_USERNAME, APP_URL, DATABASE_PATH=/data/santa.sqlite
docker compose up -d --build
docker compose logs -f
```

Особенности:

- Один экземпляр: бот работает на long polling, второй контейнер с тем же токеном
  получит конфликт `getUpdates`.
- Порт опубликован как `127.0.0.1:3000:3000`; TLS терминирует внешний nginx/Caddy:
  ```caddyfile
  santa.example.com {
      reverse_proxy 127.0.0.1:3000
  }
  ```
- БД лежит в томе `santa-data`. Для консистентного бэкапа либо остановите
  контейнер, либо используйте снимок через `VACUUM INTO`:
  ```bash
  docker compose exec santa node /app/scripts/db-snapshot.mjs \
    /data/santa.sqlite /data/backup.sqlite
  docker compose cp santa:/data/backup.sqlite ./santa-$(date +%F).sqlite
  ```
- Обновление: `git pull && docker compose up -d --build` (том не удаляется).
- Проверка: `docker compose exec santa wget -qO- http://127.0.0.1:3000/healthz`.

## Удаление

```bash
sudo secret-santa-uninstall            # остановить и удалить, данные сохранить
sudo secret-santa-uninstall --purge    # удалить также БД, бэкапы и сертификат
```

Без `--purge` база, бэкапы и `/etc/secret-santa` остаются на месте — их можно
использовать при повторной установке или переносе.

## Дальше

- [NGINX.md](NGINX.md) — режимы TLS, Cloudflare, свой сертификат
- [AUTO-UPDATE.md](AUTO-UPDATE.md) — как работает обновление из Git
- [BACKUP.md](BACKUP.md) — резервное копирование и восстановление

`secret-santa-update.path` включается установщиком вместе с таймерами. Его путь
к маркеру подставляется из `DATA_DIR`; каталог принадлежит пользователю бота,
а сервис обновления работает от root. Для запросов из панели `DATA_DIR` процесса
должен указывать на тот же каталог (по умолчанию каталог `DATABASE_PATH`).
