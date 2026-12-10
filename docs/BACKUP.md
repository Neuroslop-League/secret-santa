# Резервное копирование и восстановление

Данные приложения — один файл SQLite (`/opt/secret-santa/data/santa.sqlite`) в
режиме WAL. Терять его нельзя: там игры, участники и результаты жеребьёвки.

## Как устроен бэкап

```bash
sudo secret-santa-backup          # снимок сейчас
sudo secret-santa-backup --list   # список снимков
```

Скрипт (`scripts/secret-santa-backup.sh`) выполняет:

1. `VACUUM INTO` через Node.js (`scripts/db-snapshot.mjs`) — транзакционно
   согласованная копия базы **без остановки службы**, включая данные из `-wal`;
2. `PRAGMA integrity_check` на снимке;
3. gzip-сжатие, файл `santa-YYYYMMDDTHHMMSSZ.sqlite.gz` (0640);
4. удаление старых снимков, кроме последних `BACKUP_RETAIN` (по умолчанию 30);
5. проверку `gzip -t` и заголовка `SQLite format 3`.

Простое копирование `santa.sqlite` неверно: в режиме WAL часть данных лежит в
`santa.sqlite-wal`, и копия будет неполной или битой.

## Расписание

`secret-santa-backup.timer` запускает бэкап ежедневно в 03:30 с случайной
задержкой до 15 минут. Пропущенный из-за выключения сервера запуск выполнится
после загрузки (`Persistent=true`).

```bash
systemctl list-timers secret-santa-backup.timer
journalctl -u secret-santa-backup -n 20
ls -lh /var/backups/secret-santa
```

Изменить время или частоту:

```bash
sudo systemctl edit secret-santa-backup.timer
# [Timer]
# OnCalendar=*-*-* 02:00:00     (или *-*-* *:00:00 для ежечасного)
sudo systemctl daemon-reload && sudo systemctl restart secret-santa-backup.timer
```

Изменить число хранимых копий: `BACKUP_RETAIN=60` в
`/etc/secret-santa/install.conf`.

## Внешнее хранилище

Бэкап на том же диске не спасает от отказа диска или удаления сервера.
Настройте выгрузку в S3-совместимое хранилище, rsync на другой хост или
`restic`/`borg`. Пример с rclone:

```bash
# /usr/local/bin/secret-santa-offsite
#!/bin/sh
set -e
/usr/local/bin/secret-santa-backup
rclone copy /var/backups/secret-santa remote:santa-backups --max-age 24h
```

```bash
sudo chmod +x /usr/local/bin/secret-santa-offsite
sudo crontab -e
# 20 4 * * * /usr/local/bin/secret-santa-offsite >> /var/log/santa-offsite.log 2>&1
```

Проверяйте восстановление из внешней копии хотя бы раз в год — см. ниже.

## Восстановление

Порядок важен: останавливаем службу, чтобы никто не писал в базу.

```bash
# 1. Служба остановлена
sudo systemctl stop secret-santa

# 2. Свежий снимок текущей базы на всякий случай
sudo cp -a /opt/secret-santa/data/santa.sqlite /tmp/santa-before-restore.sqlite

# 3. Распаковать выбранный бэкап
sudo ls -1t /var/backups/secret-santa | head
sudo sh -c 'zcat /var/backups/secret-santa/santa-20261210T033000Z.sqlite.gz > /opt/secret-santa/data/santa.sqlite'

# 4. Убрать старые WAL-файлы — они относятся к прежней базе
sudo rm -f /opt/secret-santa/data/santa.sqlite-wal /opt/secret-santa/data/santa.sqlite-shm

# 5. Права
sudo chown secret-santa:secret-santa /opt/secret-santa/data/santa.sqlite
sudo chmod 0600 /opt/secret-santa/data/santa.sqlite

# 6. Запуск и проверка
sudo systemctl start secret-santa
curl -fsS https://santa.example.com/healthz
journalctl -u secret-santa -n 30
```

Проверить содержимое базы, не запуская службу:

```bash
sudo -u secret-santa node -e '
const {DatabaseSync}=require("node:sqlite");
const d=new DatabaseSync("/opt/secret-santa/data/santa.sqlite");
console.log("integrity:", Object.values(d.prepare("pragma integrity_check").get())[0]);
console.log("games:", d.prepare("select count(*) c from groups").get().c);
console.log("members:", d.prepare("select count(*) c from members").get().c);'
```

## Перенос на другой сервер

```bash
# на старом сервере
sudo secret-santa-backup
scp /var/backups/secret-santa/santa-*.sqlite.gz new-host:/tmp/

# на новом (после установки чистого экземпляра)
sudo systemctl stop secret-santa
sudo sh -c 'zcat /tmp/santa-*.sqlite.gz > /opt/secret-santa/data/santa.sqlite'
sudo rm -f /opt/secret-santa/data/santa.sqlite-wal /opt/secret-santa/data/santa.sqlite-shm
sudo chown secret-santa:secret-santa /opt/secret-santa/data/santa.sqlite
sudo systemctl start secret-santa
```

Токен бота и `BASE_URL` переносятся отдельно (они не в базе):
`/etc/secret-santa/secret-santa.env` и `/etc/secret-santa/bot-token`.

## Docker

В Docker-варианте база лежит в томе `santa-data`. Без остановки контейнера:

```bash
docker compose exec santa node /app/scripts/db-snapshot.mjs /data/santa.sqlite /data/snapshot.sqlite
docker compose cp santa:/data/snapshot.sqlite ./santa-$(date +%F).sqlite
```

С остановкой (проще, но с простоем):

```bash
docker compose stop santa
docker run --rm -v santa_santa-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/santa-volume-$(date +%F).tar.gz -C /data .
docker compose start santa
```

Том нельзя пересоздавать при обновлении: `docker compose up -d --build`
сохраняет его, а `docker compose down -v` — **удаляет**.

## Чек-лист

- [ ] Бэкап создаётся ежедневно (`systemctl list-timers`)
- [ ] Копии выгружаются за пределы сервера
- [ ] `BACKUP_RETAIN` задан осознанно
- [ ] Восстановление на тестовом хосте проверено
- [ ] Перед каждым заметным изменением (переезд, смена домена) есть свежий бэкап
