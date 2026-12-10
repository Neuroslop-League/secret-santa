# Тайный Санта

Telegram-бот и мини-приложение для создания игр «Тайный Санта»: приглашения,
пожелания к подаркам и жеребьёвка, где каждый видит только своего получателя.

Минимум участников — двое. Жеребьёвка проводится один раз, после неё новые
участники присоединиться не могут. Результат остаётся доступен участнику в
приложении, а участники получают уведомление в Telegram.

```
Telegram ── t.me/<бот>?startapp=… ──▶ мини-приложение (public/)
                                        │  X-Telegram-Init-Data
                                        ▼
                              Node.js 24 + SQLite ──▶ Telegram Bot API
                                        ▲
                              nginx (TLS) 127.0.0.1:3000
```

## Что есть в репозитории

| Путь | Назначение |
|------|------------|
| `server/index.mjs` | HTTP-сервер, Telegram Web App авторизация, API, бот (long polling) |
| `public/` | Мини-приложение (HTML/CSS/JS, без сборки) |
| `tests/backend.test.mjs` | Интеграционные тесты API на `node:test` |
| `deploy/install.sh` | Установщик: пользователь, каталоги, systemd, nginx, TLS, таймеры |
| `deploy/nginx/` | Шаблоны nginx: HTTP-only, HTTPS, ACME companion |
| `deploy/systemd/` | Юниты службы, автообновления и резервного копирования |
| `scripts/` | Автообновление из Git, бэкап SQLite, снимок базы |
| `Dockerfile`, `compose.yaml` | Альтернативный запуск в Docker |
| `docs/` | Подробная документация |

## Быстрый старт на сервере

Требования: Debian 12 / Ubuntu 22.04+, root, публичный домен с A-записью на
сервер, бот из [@BotFather](https://t.me/BotFather).

```bash
git clone https://github.com/Neuroslop-League/secret-santa.git
cd secret-santa
sudo ./deploy/install.sh \
  --domain santa.example.com \
  --bot-token '123456:AA…' \
  --bot-username my_santa_bot \
  --email admin@example.com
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
| [docs/BACKUP.md](docs/BACKUP.md) | Резервное копирование и восстановление базы |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Эксплуатация: смена токена, домена, диагностика |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Все переменные окружения и флаги установщика |
| [docs/API.md](docs/API.md) | HTTP API мини-приложения |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Как устроено приложение и БД |
| [docs/SECURITY.md](docs/SECURITY.md) | Модель угроз, секреты, что делать при утечке |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Частые проблемы и их решения |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Локальный запуск, тесты, стиль кода |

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

## Локальная разработка

Нужен Node.js 24. Тесты: `node --test tests/backend.test.mjs`. См.
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Лицензия

Репозиторий пока без файла лицензии; уточните условия у владельца перед
публичным развёртыванием.
