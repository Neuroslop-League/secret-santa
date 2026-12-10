# nginx и TLS

Установщик сам подбирает режим nginx под ситуацию. Этот документ объясняет
шаблоны, режимы TLS и ручную настройку.

## Файлы

| Шаблон | Куда устанавливается | Когда используется |
|--------|---------------------|--------------------|
| `deploy/nginx/tls.conf` | `/etc/nginx/sites-available/secret-santa` | HTTPS-сервер (443) |
| `deploy/nginx/acme-http.conf` | `/etc/nginx/sites-available/secret-santa-http` | порт 80: ACME + редирект на HTTPS |
| `deploy/nginx/http-only.conf` | `/etc/nginx/sites-available/secret-santa` | только HTTP (за внешним TLS) |

Симлинки создаются в `/etc/nginx/sites-enabled/`, стоковый
`sites-enabled/default` удаляется, чтобы он не отвечал как default server.
Файлы помечены как сгенерированные: **правьте шаблоны в Git**, а не копию в
`/etc/nginx` — автообновление перезаписывает их и перезагружает nginx,
предварительно проверяя `nginx -t`.

## Режимы TLS (`--tls`)

### `auto` (по умолчанию)

1. Ищет готовый сертификат: `/etc/letsencrypt/live/<домен>`, `/etc/ssl/secret-santa`,
   `/etc/ssl/<домен>` — и использует его, если найден.
2. Иначе выпускает сертификат Let's Encrypt (standalone, порт 80 на время
   выдачи освобождается).
3. Устанавливает deploy-hook, который перезагружает nginx после продления.

### `letsencrypt`

Принудительная выдача через standalone даже при наличии сертификата. Полезно,
если старый сертификат нужно перевыпустить.

### `acme-webroot`

Для случая, когда nginx уже работает и останавливать его нельзя. Установщик
раскладывает порт-80 конфиг с `/.well-known/acme-challenge/` из
`/var/www/letsencrypt` и выпускает сертификат через webroot.

### `manual`

Свой сертификат (корпоративный CA, Cloudflare Origin, самоподписанный для теста):

```bash
sudo ./deploy/install.sh --domain s.io --tls manual \
  --cert /etc/ssl/s.io/fullchain.pem \
  --key  /etc/ssl/s.io/privkey.pem \
  --bot-token '…' --bot-username bot
```

При продлении сертификата вручную выполните `sudo systemctl reload nginx`.

### `none`

Только HTTP, без 443-сервера. Подходит, когда TLS терминирует что-то перед
сервером: Cloudflare (proxied), балансировщик, другой nginx, Caddy, Traefik.
`APP_URL` при этом должен начинаться с `http://`.

## Проверка конфигурации

```bash
sudo nginx -t                       # синтаксис
sudo nginx -T | sed -n '/secret-santa/,/^}/p'   # итоговый конфиг
curl -I https://santa.example.com/  # заголовки
curl -fsS https://santa.example.com/healthz
```

Установщик и автообновление **всегда** вызывают `nginx -t` перед reload. Если
новая конфигурация не проходит проверку, остаётся прежняя, а в журнал пишется
предупреждение.

## Версия nginx и HTTP/2

Синтаксис HTTP/2 менялся:

| nginx | Директива |
|-------|-----------|
| ≥ 1.25.1 | `listen 443 ssl;` + `http2 on;` |
| < 1.25.1 (Debian 12) | `listen 443 ssl http2;` |

`deploy/lib.sh` определяет версию и подставляет нужный вариант при генерации
конфигурации, поэтому шаблон работает на обеих ветках. Если вы обновляете nginx
через `apt upgrade`, перезапустите автообновление, чтобы конфиг пересобрался:

```bash
sudo secret-santa-update --force
```

## Cloudflare

Если домен проксируется Cloudflare (оранжевое облако):

1. TLS-режим — **Full (strict)**; на сервере нужен валидный сертификат.
2. Для Let's Encrypt HTTP-01 временно отключите прокси (серое облако) на время
   установки **или** сразу используйте Origin-сертификат Cloudflare и `--tls manual`.
3. Или включите `--tls none` и оставьте TLS целиком Cloudflare.
4. Не включайте Cloudflare-функции, которые ломают iframe Mini App (например,
   агрессивный брандмауэр или «Under Attack» для пути приложения).

## Почему нет X-Frame-Options

Telegram Web открывает Mini App внутри iframe. Заголовок `X-Frame-Options: DENY`
или `SAMEORIGIN` сломает приложение в браузерной версии. Шаблоны его не
отправляют; при ручной настройке тоже не добавляйте.

## Ручная настройка без установщика

Если nginx у вас уже настроен, установите приложение с `--no-nginx` и добавьте
блок самостоятельно:

```nginx
server {
    listen 443 ssl;
    server_name santa.example.com;

    ssl_certificate     /etc/letsencrypt/live/santa.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/santa.example.com/privkey.pem;

    client_max_body_size 32k;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Проверьте, что `proxy_pass` указывает на порт из `/etc/secret-santa/secret-santa.env`
(`PORT`), а домен в `server_name` совпадает с `APP_URL`.

## Продление сертификата

```bash
sudo systemctl list-timers certbot.timer     # расписание
sudo certbot renew --dry-run                 # репетиция продления
sudo certbot renew                           # продлить сейчас
```

После продления nginx перезагружается автоматически (deploy-hook
`/etc/letsencrypt/renewal-hooks/deploy/secret-santa-nginx.sh`).
