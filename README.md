# Тайный Санта

Бот открывает кнопочное меню командами `/start` и `/menu`. Администраторы
могут управлять статусом, обновлением, перезапуском и логами из админ-панели;
настройка описана в [документации](docs/CONFIGURATION.md).

Telegram-бот и мини-приложение для создания игр «Тайный Санта»: приглашения,
пожелания к подаркам и жеребьёвка, где каждый видит только своего получателя.
Играть можно и в мини-приложении, и прямо в чате через команды бота —
данные и правила общие.

Интерфейс двуязычный: русский и английский — язык выбирается в приложении, в
каталоге Telegram или командой `/language`, и запоминается для каждого
пользователя отдельно.

Минимум участников — двое. После жеребьёвки новые участники присоединиться не
могут. Организатор может провести повторную жеребьёвку с ограничением по
времени. Каждый участник видит только своего получателя. Результат доступен
в приложении; бот также пытается отправить уведомления в Telegram. Для их
получения участнику может понадобиться заранее запустить бота в личном чате;
доставка не гарантируется и не влияет на результат.

## Мини-приложение

- Для каждой игры участник задаёт имя, пожелание и фотографию; также доступен
  Telegram username или идентификатор участника. Приглашение открывает нужную игру.
- В настройках можно выбрать русский или английский язык и светлую или тёмную
  тему. Тема сохраняется на устройстве; язык сохраняется в профиле.
- Внутри игры доступны загадки с несколькими допустимыми ответами, снегобой
  с выбором направления броска и уклонения и подначивания с защитой из трёх
  вопросов. Подначивания отображаются в Mini App, Telegram-сообщения о них не
  отправляются. После ответа защитник видит разбор; старые записи без ответов
  не восстанавливаются задним числом.
- За действия в мини-играх начисляются снежинки. Уровень ёлки растёт при
  накоплении 0, 5, 15, 30 и 50 снежинок, а рейтинг показывает счёт участников.
  Ожидающие личного ответа действия отмечены числовыми индикаторами. Рейтинг
  развлекательный: повторные игры возможны, защиты от сговора нет.

Интерфейс обновляет счётчики при возвращении в приложение и периодически,
пока оно открыто. Детальные правила, API и ограничения описаны в
[docs/API.md](docs/API.md).

```
Telegram ── t.me/<бот>?startapp=… ──▶ мини-приложение (public/)
                                        │  X-Telegram-Init-Data
                                        ▼
                              Node.js 24 + SQLite ──▶ Telegram Bot API
                                        ▲
                              nginx (TLS) 127.0.0.1:<свободный порт>
```

## Что есть в репозитории

| Путь | Назначение |
|------|------------|
| `server/index.mjs` | HTTP-сервер, Telegram Web App авторизация, API, бот (long polling) |
| `server/domain.mjs` | Правила игры: состав, жеребьёвка, исключения, дедлайны |
| `server/commands.mjs` | Slash-команды бота — тот же сценарий игры, что в приложении |
| `server/groupchat.mjs` | Поведение бота в групповых чатах: узкий набор команд и правило «в группу — только имена и статус» |
| `server/reminders.mjs` | Таймер напоминаний о дедлайне |
| `server/i18n.mjs`, `server/locales/` | Локализация: каталоги ru/en для бота, API и уведомлений |
| `server/minigames.mjs` | Движок мини-игр: реестр, раунды, изоляция данных по играм |
| `server/activities.mjs` | Загадки, подначивания, снегобой, счёт и ёлки участников |
| `server/avatar.mjs` | Проверка загружаемых фотографий участников |
| `server/db.mjs` | Схема, миграции и подключение к SQLite |
| `package.json`, `.nvmrc` | Версия, npm-скрипты и требуемая версия Node.js |
| `.github/workflows/` | CI: тесты на Node 24, Docker smoke-тест и уборка веток после закрытия PR |
| `LICENSE`, `CHANGELOG.md` | MIT-лицензия и история версий |
| `public/` | Мини-приложение: разметка, стили, логика, снегопад и переключение RU/EN |
| `tests/backend.test.mjs` | Интеграционные тесты API на `node:test` |
| `tests/commands.test.mjs` | Тесты команд бота на `node:test` |
| `tests/domain.test.mjs` | Тесты правил игры, миграций и напоминаний |
| `tests/groupchat.test.mjs` | Тесты групповых чатов: приглашения, согласие и запрет на утечку получателя |
| `tests/minigames.test.mjs` | Тесты движка мини-игр |
| `tests/activities.test.mjs` | Правила активностей, приватность и начисления |
| `tests/i18n.test.mjs` | Полнота словарей и подстановок |
| `tests/frontend.test.mjs` | Тесты разметки, снегопада и запуска Mini App |
| `deploy/install.sh` | Установщик: пользователь, каталоги, systemd, nginx, TLS, таймеры |
| `deploy/nginx/` | Шаблоны nginx: HTTP-only, HTTPS, ACME companion |
| `deploy/systemd/` | Юниты службы, автообновления и резервного копирования |
| `scripts/` | Автообновление из Git, бэкап SQLite, снимок базы, проверка deploy-скриптов |
| `Dockerfile`, `compose.yaml` | Альтернативный запуск в Docker |
| `docs/` | Подробная документация |

## Быстрый старт на сервере

Требования: Debian 12 / Ubuntu 22.04+, root, публичный домен с A-записью на
сервер, бот из [@BotFather](https://t.me/BotFather).

Одна команда — она сама скачает код, спросит домен, бота и токен, и всё
настроит:

```bash
curl -fsSL https://raw.githubusercontent.com/Neuroslop-League/secret-santa/main/install.sh \
  | sudo bash
```

Вопросы задаются в терминале, поэтому запускать нужно в интерактивной сессии.
Параметры можно передать и сразу, без вопросов:

```bash
curl -fsSL https://raw.githubusercontent.com/Neuroslop-League/secret-santa/main/install.sh \
  | sudo bash -s -- --domain santa.example.com --bot-username my_santa_bot
```

Из клона репозитория — то же самое:

```bash
git clone https://github.com/Neuroslop-League/secret-santa.git
cd secret-santa
sudo ./install.sh
```

Установщик сам поставит nginx и Node.js 24, получит сертификат Let's Encrypt,
запустит службу, включит ежедневные бэкапы и автообновление из Git. После
установки останется включить Mini App в BotFather — установщик напечатает
готовую ссылку.

Подробности: **[docs/DEPLOY.md](docs/DEPLOY.md)**.

## Документация

| Документ | О чём |
|----------|-------|
| [docs/DEPLOY.md](docs/DEPLOY.md) | Установка с нуля: бот, DNS, сертификат, проверка |
| [docs/NGINX.md](docs/NGINX.md) | Reverse proxy: режимы TLS, Cloudflare, свой сертификат |
| [docs/SYSTEMD.md](docs/SYSTEMD.md) | Службы и таймеры, журналы, ручное управление |
| [docs/AUTO-UPDATE.md](docs/AUTO-UPDATE.md) | Автообновление из Git: ключи, расписание, откат |
| [docs/UPGRADING.md](docs/UPGRADING.md) | Обновление между версиями, миграции и откат |
| [docs/BACKUP.md](docs/BACKUP.md) | Резервное копирование и восстановление базы |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Эксплуатация: смена токена, домена, диагностика, алерты |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Все переменные окружения и флаги установщика |
| [docs/BOT-COMMANDS.md](docs/BOT-COMMANDS.md) | Команды бота: весь сценарий в чате |
| [docs/API.md](docs/API.md) | HTTP API мини-приложения |
| [docs/openapi.yaml](docs/openapi.yaml) | OpenAPI-описание HTTP API |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Как устроено приложение, БД и миграции |
| [docs/FRONTEND.md](docs/FRONTEND.md) | Устройство Mini App: экраны, поток данных, снегопад |
| [docs/SECURITY.md](docs/SECURITY.md) | Модель угроз, секреты, что делать при утечке |
| [docs/PRIVACY.md](docs/PRIVACY.md) | Какие данные хранятся, сроки и удаление |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Частые проблемы и их решения |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Локальный запуск, тесты, стиль кода |
| [docs/CI.md](docs/CI.md) | Что проверяет CI и как повторить локально |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Как участвовать: PR, тесты, коммиты, стиль |
| [docs/VERSIONING.md](docs/VERSIONING.md) | Правила версионирования: SemVer, теги, совместимость |
| [docs/RELEASES.md](docs/RELEASES.md) | Практический сценарий выпуска, теги и проверка после релиза |
| [CHANGELOG.md](CHANGELOG.md) | История изменений |

## Управление после установки

```bash
sudo secret-santa-update      # обновиться из Git сейчас
sudo secret-santa-backup      # создать бэкап базы сейчас
sudo secret-santa-backup --list
systemctl status secret-santa # состояние службы
journalctl -u secret-santa -f # журнал в реальном времени
curl -fsS https://santa.example.com/healthz
sudo secret-santa-uninstall   # удалить (данные сохраняются)
```

## Запуск в Docker (альтернатива)

```bash
cp .env.example .env   # заполните BOT_TOKEN, BOT_USERNAME, APP_URL
docker compose up -d --build
docker compose logs -f
```

Порт публикуется только на `127.0.0.1:3000`, TLS по-прежнему нужен снаружи
(nginx или Caddy). Данные хранятся в томе `santa-data`. Раздел
[Docker](docs/DEPLOY.md#docker) описывает особенности: один экземпляр бота,
обновление, бэкап тома.

## Команды бота

```
/new — создать игру          /invite — ссылка-приглашение
/games — мои игры            /draw — провести жеребьёвку
/join <ссылка> — войти       /redraw — перемешать заново
/game, /open — текущая игра  /who — кому я дарю
/add <@username> — пригласить  /wish, /name — пожелание и имя
/invites, /accept, /decline — приглашения и согласие на них
/budget, /deadline, /remind — бюджет, дедлайн, напоминания
/exclude, /kick, /leave — ограничения пар, исключение, выход
/help — вся справка
```

Бота можно добавить и в **групповой чат**: там он отвечает только на `/new`,
`/game`, `/invite`, `/add`, `/invites`, `/draw`, `/redraw`, `/cancel` и никогда не
показывает в группе получателя или пожелания.

Полное описание со сценариями: [docs/BOT-COMMANDS.md](docs/BOT-COMMANDS.md).

## Локальная разработка

Нужен Node.js 24 (`nvm use` берёт версию из `.nvmrc`). Тесты: `npm test`, запуск: `npm start`.
См.
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Лицензия

Проект распространяется под лицензией [MIT](LICENSE).

© 2026 Neuroslop-League
