# Автообновление из Git

Приложение обновляется из Git-репозитория по таймеру systemd, без сборки, без
простоя дольше нескольких секунд и с автоматическим откатом, если новая версия
не проходит проверку здоровья.

## Как это работает

```
secret-santa-update.timer  (каждые 15 минут)
        │
        ▼
/usr/local/bin/secret-santa-update
        │
        ├─ git fetch origin main
        ├─ сравнить HEAD с origin/main ──── нет изменений → выход
        ├─ создать бэкап базы (VACUUM INTO, без остановки службы)
        ├─ git checkout --detach <новый коммит>
        ├─ обновить /usr/local/bin, /usr/local/lib/secret-santa, юниты
        ├─ systemctl restart secret-santa
        ├─ GET /healthz до 30 с ──── не ответил → git checkout <старый> + restart
        └─ обновить конфигурацию nginx, если шаблоны изменились
```

Каталог `/opt/secret-santa/app` — обычный Git-checkout (detached HEAD на
коммите релиза). Управляет им только автообновление; локальные правки в нём
запрещены — при их наличии скрипт откажется обновляться, чтобы не потерять
горячую правку.

## Ручной запуск

```bash
sudo secret-santa-update                 # обновить, если есть новое
sudo secret-santa-update --dry-run       # показать, что будет сделано
sudo secret-santa-update --force         # переустановить текущий коммит
sudo secret-santa-update --help
systemctl start secret-santa-update.service   # то же через systemd
journalctl -u secret-santa-update -n 50
```

`--dry-run` печатает список новых коммитов и ничего не меняет.

## Доступ к репозиторию

### Публичный репозиторий по HTTPS (по умолчанию)

Ничего настраивать не нужно: `git fetch` анонимный.

### Приватный репозиторий по HTTPS

Git спросит логин и пароль, чего в неинтерактивном режиме не произойдёт.
Настройте хранилище учётных данных **только для root и только для этого remote**:

```bash
# GitHub: Personal Access Token (classic) с правом repo:read, без даты истечения
sudo git config --system credential.helper store
sudo install -m 0600 /dev/null /root/.git-credentials
sudo sh -c 'printf %s "https://<user>:<token>@github.com\n" > /root/.git-credentials'
```

Токен действует только на чтение репозитория — выдавайте минимальные права.
После смены токена обновите `/root/.git-credentials`.

### Приватный репозиторий по SSH (рекомендуется)

Установщик создаёт ключ, если `origin` указывает на `git@github.com:…`, и
печатает публичную часть. Добавьте её в GitHub:

**Settings → Deploy keys → Add deploy key** (права **только на чтение**,
read-only).

Готовый ключ лежит в `/etc/secret-santa/deploy_key` (0600), юнит
`secret-santa-update.service` подхватывает его через `GIT_SSH_COMMAND`.

Проверка доступа:

```bash
sudo git -C /opt/secret-santa/app ls-remote origin | head -3
```

## Расписание

`deploy/systemd/secret-santa-update.timer`:

```ini
[Timer]
OnBootSec=10min
OnUnitActiveSec=15min
RandomizedDelaySec=5min
Persistent=true
```

Изменить частоту:

```bash
sudo systemctl edit secret-santa-update.timer   # создайте override
# [Timer]
# OnUnitActiveSec=5min
sudo systemctl daemon-reload && sudo systemctl restart secret-santa-update.timer
```

Не ставьте интервал чаще минуты — GitHub ограничивает частоту анонимных
запросов, а пользы от этого нет.

## Ветка обновлений

По умолчанию обновления берутся из `main`. Ветка хранится в
`/etc/secret-santa/install.conf` (`BRANCH=main`). Например, чтобы следить за
веткой `stable`:

```bash
sudo sed -i 's/^BRANCH=.*/BRANCH=stable/' /etc/secret-santa/install.conf
sudo secret-santa-update
```

Убедитесь, что ветка существует на `origin` и содержит рабочую версию.

## Откат

Откат происходит автоматически, если после `checkout` и `restart` приложение не
отвечает на `/healthz` в течение 30 секунд. Скрипт возвращает предыдущий коммит,
перезапускает службу, пишет об этом в журнал и завершается с кодом 1, поэтому
таймер покажет неудачный запуск.

Ручной откат на конкретную версию:

```bash
sudo git -C /opt/secret-santa/app log --oneline -10
sudo git -C /opt/secret-santa/app checkout --detach <коммит>
sudo systemctl restart secret-santa
sudo secret-santa-update --force     # переустановить этот коммит целиком
```

Проверить, что всё хорошо:

```bash
curl -fsS https://santa.example.com/healthz
sudo git -C /opt/secret-santa/app rev-parse --short HEAD
```

Чтобы временно отключить обновления (например, на время праздников):

```bash
sudo systemctl disable --now secret-santa-update.timer
sudo systemctl enable --now secret-santa-update.timer   # включить обратно
```

## Что обновляется вместе с кодом

- `server/`, `public/` — само приложение;
- `/usr/local/bin/secret-santa-update`, `secret-santa-backup`;
- `/usr/local/lib/secret-santa/lib.sh`, `db-snapshot.mjs`;
- юниты в `/etc/systemd/system` (`daemon-reload` выполняется автоматически);
- `sites-available/secret-santa*` — только если шаблон изменился и `nginx -t`
  проходит.

## Безопасность обновлений

- `GIT_TERMINAL_PROMPT=0`: отсутствие учётных данных даёт ошибку, а не зависание.
- Блокировка `/run/secret-santa.lock` (`flock`) не даёт обновлению и установке
  идти одновременно; если таймер сработал во время другой задачи, запуск
  завершается успешно без действий.
- Перед переключением кода проверяется версия Node.js (нужна ≥ 24) и отсутствие
  локальных изменений.
- Бэкап базы создаётся **до** изменения кода: даже полностью неудачное
  обновление не может испортить данные.
- После обновления служба обязана ответить на `/healthz`; проверка обращается
  к локальному порту, минуя nginx.

## Уведомления в Telegram

Если в `/etc/secret-santa/secret-santa.env` задан `TELEGRAM_ADMIN_CHAT_ID`,
результат обновления (успех или откат) придёт сообщением от бота:

```bash
sudo sh -c 'printf "TELEGRAM_ADMIN_CHAT_ID=%s\n" 123456789 >> /etc/secret-santa/secret-santa.env'
sudo systemctl restart secret-santa
```

Chat ID можно узнать у [@userinfobot](https://t.me/userinfobot). Бот должен
уже получать от вас сообщения (нажмите /start).

## Запрос из Telegram

Администратор может запросить обновление в панели с подтверждением (не чаще
одного раза в минуту). Бот создаёт `DATA_DIR/.update-request`, а systemd
`secret-santa-update.path` запускает существующий привилегированный сервис.
Скрипт удаляет маркер в начале и использует обычную блокировку. Результат,
включая отсутствие новых изменений, отправляется запросившему администратору.
Бот не запускает sudo. Чтобы отключить кнопку, задайте `BOT_ADMIN_UPDATE=false`.
