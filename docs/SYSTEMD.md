# systemd: службы и таймеры

Установщик ставит пять юнитов в `/etc/systemd/system/`. Шаблоны лежат в
`deploy/systemd/` и обновляются вместе с релизом.

| Юнит | Тип | Что делает |
|------|-----|-----------|
| `secret-santa.service` | служба | само приложение (Node.js) |
| `secret-santa-update.service` | oneshot | обновление из Git |
| `secret-santa-update.timer` | таймер | запускает обновление каждые 15 минут |
| `secret-santa-backup.service` | oneshot | бэкап базы |
| `secret-santa-backup.timer` | таймер | запускает бэкап ежедневно в 03:30 |

## Служба приложения

```ini
[Service]
Type=simple
User=secret-santa
Group=secret-santa
WorkingDirectory=/opt/secret-santa/app
EnvironmentFile=/etc/secret-santa/secret-santa.env
ExecStart=/usr/bin/node server/index.mjs
Restart=always
RestartSec=3
```

- `User=secret-santa` — непривилегированный системный пользователь без shell.
- `EnvironmentFile` — секреты и пути, файл 0600, читается systemd **до** сброса
  привилегий, поэтому сервису не нужен доступ на чтение.
- `Restart=always` — падение перезапускается через 3 секунды; в журнале видно
  причину.

### Изоляция

Юнит включает набор hardening-опций: `NoNewPrivileges`, `ProtectSystem=strict`,
`ProtectHome`, `PrivateTmp`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`,
`RestrictNamespaces`, `LockPersonality`, `UMask=0077`.

Разрешена запись только в `ReadWritePaths=/opt/secret-santa/data`. Если вы
перенесли базу (`--data-dir`), установщик обновляет эту строку; при ручном
переносе подправьте юнит и выполните `systemctl daemon-reload`.

`MemoryMax=512M` и `TasksMax=64` — предохранитель от утечек и fork-бомб;
для больших инсталляций значения можно поднять.

### Управление

```bash
systemctl status secret-santa
systemctl restart secret-santa          # перезапуск
systemctl stop secret-santa             # остановка (бот перестанет отвечать)
systemctl enable --now secret-santa     # автозапуск при загрузке
systemctl is-enabled secret-santa       # проверка автозапуска
systemd-analyze security secret-santa   # оценка изоляции
```

## Журналы

Приложение пишет в journald (`SyslogIdentifier=secret-santa`):

```bash
journalctl -u secret-santa -f                 # живой хвост
journalctl -u secret-santa -n 100 --no-pager  # последние 100 строк
journalctl -u secret-santa --since '1 hour ago'
journalctl -u secret-santa -p err             # только ошибки
journalctl -u secret-santa-update -n 50       # журнал обновлений
journalctl -u secret-santa-backup -n 50       # журнал бэкапов
```

Ограничить рост журнала:

```bash
sudo sed -i 's/^#\?SystemMaxUse=.*/SystemMaxUse=500M/' /etc/systemd/journald.conf
sudo systemctl restart systemd-journald
```

## Таймеры

```bash
systemctl list-timers 'secret-santa*'            # когда следующий запуск
systemctl list-timers --all 'secret-santa*'
systemctl start secret-santa-update.service      # обновиться немедленно
systemctl start secret-santa-backup.service      # бэкап немедленно
systemctl status secret-santa-update.timer
```

Расписание:

- **Обновление:** `OnBootSec=10min`, затем `OnUnitActiveSec=15min` со случайной
  задержкой до 5 минут (`RandomizedDelaySec`), чтобы множество установок не
  обращались к GitHub одновременно.
- **Бэкап:** `OnCalendar=*-*-* 03:30:00` + случайная задержка 15 минут,
  `Persistent=true` (пропущенный из-за выключения запуск выполнится после старта).

Проверить конфигурацию таймера:

```bash
systemd-analyze calendar '*-*-* 03:30:00'
systemd-analyze verify deploy/systemd/secret-santa.service
```

## Почему не notify/cgroup-«health check»

Приложение — долгоживущий HTTP-сервер и бот; systemd не нужен `Type=notify`,
достаточно `Type=simple`. Проверка живости выполняется извне — установщик,
автообновление и nginx-мониторинг дёргают `GET /healthz`, который отвечает
`{"status":"ok"}` только если процесс может обратиться к SQLite.

## Таймаут остановки

`TimeoutStopSec=20`: при остановке бот получает SIGTERM, и уведомление о
жеребьёвке, которое в этот момент отправляется в Telegram, успевает уйти. Если
через 20 секунд процесс не завершился, systemd посылает SIGKILL.

## Ручной запуск без systemd

Для отладки можно запустить процесс вручную тем же окружением:

```bash
sudo -u secret-santa bash -c 'set -a; . /etc/secret-santa/secret-santa.env; set +a; cd /opt/secret-santa/app && node server/index.mjs'
```

Останавливая службу, помните: два процесса с одним `BOT_TOKEN` конфликтуют в
`getUpdates`, а SQLite допускает только одного писателя.
