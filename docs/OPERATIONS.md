# Эксплуатация

Повседневные задачи: смена настроек, домена, токена, обновления и переезды.

## Шпаргалка

```bash
systemctl status secret-santa                  # состояние
journalctl -u secret-santa -f                  # журнал
curl -fsS https://<домен>/healthz              # живость
sudo secret-santa-update                        # обновить из Git
sudo secret-santa-backup                        # бэкап
sudo secret-santa-install --help                # переустановка/переконфигурация
sudo secret-santa-uninstall                     # удалить (данные остаются)
```

## Смена настроек

1. Отредактируйте `/etc/secret-santa/secret-santa.env`.
2. `sudo systemctl restart secret-santa`.
3. Проверьте журнал на ошибки старта.

Если меняется `PORT`, обновите конфигурацию nginx: проще всего повторить
установщик с новым `--port` (он идемпотентен и не тронет базу).

## Смена домена

```bash
# 1. Новая A-запись и проверка DNS
dig +short new.example.com

# 2. Повторная установка с новым доменом (данные и токен сохранятся)
cd /path/to/secret-santa && git pull
sudo ./deploy/install.sh --domain new.example.com --bot-username <бот> --email <mail>

# 3. BotFather: Configure Mini App → новый URL
# 4. Проверка
curl -fsS https://new.example.com/healthz
```

Старый сертификат остаётся в `/etc/letsencrypt` и не мешает.

## Смена токена бота

См. [SECURITY.md](SECURITY.md#что-делать-при-утечке-токена). Кратко: новый
токен в BotFather → обновить env-файл → `systemctl restart secret-santa`.

## Просмотр данных

Удобной админки нет; для диагностики используйте Node.js:

```bash
sudo -u secret-santa node -e '
const {DatabaseSync}=require("node:sqlite");
const d=new DatabaseSync("/opt/secret-santa/data/santa.sqlite",{readOnly:true});
console.log("games:", d.prepare("select id,name,started from groups order by id desc limit 10").all());
console.log("members:", d.prepare("select count(*) c from members").get());'
```

Не открывайте базу на запись, пока служба работает: конкурирующие писатели
получат `SQLITE_BUSY`.

## Удаление игры

В интерфейсе удаление не предусмотрено. При необходимости (после бэкапа):

```bash
sudo systemctl stop secret-santa
sudo -u secret-santa node -e '
const {DatabaseSync}=require("node:sqlite");
const d=new DatabaseSync("/opt/secret-santa/data/santa.sqlite");
d.prepare("delete from activities where group_id=?").run(<id>);
d.prepare("delete from activity_accounts where group_id=?").run(<id>);
d.prepare("delete from minigame_players where round_id in (select id from minigame_rounds where group_id=?)").run(<id>);
d.prepare("delete from minigame_rounds where group_id=?").run(<id>);
d.prepare("delete from invites where group_id=?").run(<id>);
d.prepare("delete from reminders where group_id=?").run(<id>);
d.prepare("delete from exclusions where group_id=?").run(<id>);
d.prepare("delete from members where group_id=?").run(<id>);
d.prepare("delete from groups where id=?").run(<id>);'
sudo systemctl start secret-santa
```

## Настройки игры, дедлайн и напоминания

Всё доступно из Mini App (блок «Настроить игру») и командами организатора:

```text
/budget 2000 ₽                  бюджет подарка
/deadline 31.12.2026 18:00      дедлайн (московское время)
/deadline -                     снять дедлайн
/remind                         напомнить тем, у кого нет пожелания
/exclude @user                  не дарить друг другу (взаимно)
/kick 2                         исключить участника (до жеребьёвки)
/leave                          выйти из игры (до жеребьёвки)
/redraw                         перемешать заново (раз в 10 минут)
```

Напоминания за 24 и 2 часа до дедлайна рассылаются автоматически и не
повторяются. Если участник заполнил пожелание, напоминание ему больше не
приходит.

## Мини-игры

Движок работает, но игр пока нет, поэтому в интерфейсе видна только заглушка, а
`POST /api/groups/:id/minigames` отвечает `409 minigames.createDisabled`. Это
нормальное состояние, а не сбой.

```bash
# Сколько раундов заведено и в каком они состоянии
sqlite3 /opt/secret-santa/data/santa.sqlite \
  "SELECT game, status, COUNT(*) FROM minigame_rounds GROUP BY game, status;"
```

Раунд принадлежит одной игре и виден только её участникам. При удалении игры
раунды остаются в базе как осиротевшие строки — они никому не отдаются, потому
что проверка членства идёт по `members`. При желании почистить:

```bash
sqlite3 /opt/secret-santa/data/santa.sqlite \
  "DELETE FROM minigame_players WHERE round_id NOT IN (SELECT id FROM minigame_rounds);"
```

## Язык пользователей

```bash
# кто на каком языке
sqlite3 /opt/secret-santa/data/santa.sqlite \
  "SELECT COALESCE(language,'(default)') AS lang, COUNT(*) FROM users GROUP BY lang;"

# вернуть конкретного пользователя на русский
sqlite3 /opt/secret-santa/data/santa.sqlite "UPDATE users SET language='ru' WHERE id=123456789;"
```

## Мониторинг

Минимальный набор:

```bash
# /etc/cron.d/santa-check
*/5 * * * * root curl -fsS --max-time 10 https://santa.example.com/healthz >/dev/null || \
  systemctl restart secret-santa

# /healthz теперь отдаёт ещё uptime, polling и last_poll_at — удобно для графиков
curl -fsS https://santa.example.com/healthz | jq .
```

Лучше — внешний мониторинг (Uptime Kuma, healthchecks.io, Zabbix), который
дёргает `/healthz` и алертит. Полезные метрики в журнале: сообщения
`Telegram polling:` (сеть/токен) и `Notification failed:` (доставка).

Проверка таймеров:

```bash
systemctl list-timers 'secret-santa*'
journalctl -u secret-santa-update --since yesterday | grep -E 'Обновление|Откат'
```

## Уведомления администратора

Бот присылает в Telegram результаты автообновления (успех или откат), а также
алерты сервера: ответы `500` и сбои отправки уведомлений участникам.

1. Напишите боту `/start` из аккаунта, который будет получать алерты, или
   добавьте бота в нужную группу: Telegram не позволяет боту писать первым.
2. Узнайте chat ID (например, через `@userinfobot` или `getUpdates`).
3. Добавьте в `/etc/secret-santa/secret-santa.env`:
   `TELEGRAM_ADMIN_CHAT_ID=123456789`.
4. Перезапустите службу: `sudo systemctl restart secret-santa`.
5. Проверьте доставку прямым запросом к Bot API:

```bash
curl -fsS -X POST "https://api.telegram.org/bot<TOKEN>/sendMessage" \
  -d chat_id=<CHAT_ID> -d text=test
```

Либо дождитесь ближайшего автообновления: после него придёт сообщение.

Серверные алерты ограничены одним сообщением в минуту на тему. Если сообщения
не приходят, проверьте журнал `journalctl -u secret-santa`, правильность chat ID
и что бот не заблокирован в этом чате.

## Обновление вручную

```bash
sudo secret-santa-update --dry-run   # что изменится
sudo secret-santa-update             # обновить
```

Если репозиторий форкнули и `origin` другой — автообновление тянет код из
`origin` каталога `/opt/secret-santa/app`:

```bash
sudo git -C /opt/secret-santa/app remote set-url origin https://github.com/<вы>/secret-santa.git
```

## Переезд на другой сервер

1. На старом: `sudo secret-santa-backup`, скачайте последний `.sqlite.gz` и
   `/etc/secret-santa/secret-santa.env`.
2. На новом: поставьте приложение установщиком (любой домен), затем
   остановите службу и восстановите базу — см.
   [BACKUP.md](BACKUP.md#перенос-на-другой-сервер).
3. Переключите DNS, проверьте `/healthz` и Mini App в BotFather.

## Изменение расписания

```bash
sudo systemctl edit secret-santa-update.timer   # OnUnitActiveSec
sudo systemctl edit secret-santa-backup.timer   # OnCalendar
sudo systemctl daemon-reload
sudo systemctl restart secret-santa-update.timer secret-santa-backup.timer
```

## Отключение автообновления

```bash
sudo systemctl disable --now secret-santa-update.timer
```

Вернуть:

```bash
sudo systemctl enable --now secret-santa-update.timer
```

## Что делать при массовых ошибках Telegram

`journalctl -u secret-santa` показывает `Telegram getUpdates: …`:

| Сообщение | Вероятная причина |
|-----------|-------------------|
| `Conflict: terminated by other getUpdates request` | запущен второй экземпляр (или dev-копия с тем же токеном) |
| `Unauthorized` | неверный или отозванный токен |
| `Webhook is active` | у бота установлен webhook — снимите его и перезапустите |
| таймауты/`ETIMEDOUT` | проблемы сети или блокировка `api.telegram.org` |

Снять webhook:

```bash
curl "https://api.telegram.org/bot<ТОКЕН>/deleteWebhook"
```

Найти второй экземпляр:

```bash
ss -ltnp | grep 3000
pgrep -af 'server/index.mjs'
```

## Резервное копирование перед изменениями

Перед сменой домена, переносом или ручной правкой БД:

```bash
sudo secret-santa-backup && sudo secret-santa-backup --list
```

## Админ-панель бота

Для ID из `TELEGRAM_ADMIN_IDS` в главном меню доступна панель: статус процесса,
состояние polling, размер БД и счётчики, запрос обновления, перезапуск и
последние предупреждения/ошибки. Перезапуск и обновление требуют подтверждения;
перезапуск выполняется через systemd и не выполняется при занятой блокировке
обновления. Логи хранятся только в памяти (200 записей), секреты маскируются;
их можно очистить кнопкой. Для получения результатов обновления начните личный диалог с ботом.
