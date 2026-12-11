#!/usr/bin/env bash
#
# Secret Santa installer for a Debian/Ubuntu server with nginx.
#
# Run as root from the repository checkout:
#   sudo ./deploy/install.sh --domain santa.example.com \
#        --bot-token '123:ABC...' --bot-username santa_bot --email you@example.com
#
# The installer is idempotent: re-running keeps the database, the secrets in
# /etc/secret-santa and an existing TLS certificate. See docs/DEPLOY.md for the
# walkthrough and `./deploy/install.sh --help` for every option.

set -Eeuo pipefail
umask 022

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/lib.sh
. "$SCRIPT_DIR/lib.sh"

BIN_DIR=/usr/local/bin
STATE_DIR=/etc/secret-santa
STATE_FILE=$STATE_DIR/install.conf
ENV_FILE=$STATE_DIR/secret-santa.env

# --- Defaults (overridable via CLI flags) ------------------------------------
APP_DIR=/opt/secret-santa/app
DATA_DIR=/opt/secret-santa/data
BACKUP_DIR=/var/backups/secret-santa
SERVICE_USER=secret-santa
SERVICE_NAME=secret-santa
# 0 = pick a free port automatically; a re-run keeps the port already in use.
APP_PORT=0
# Absolute path of the Node.js 24+ interpreter, pinned into the systemd unit.
NODE_BIN=
DOMAIN=''
BOT_TOKEN=''
BOT_USERNAME=''
APP_URL=''
ACME_EMAIL=''
EXPECTED_IP=''
TLS_MODE=auto
WEBROOT=/var/www/letsencrypt
UPSTREAM=127.0.0.1:3000
TEMPLATE_DIR=''
CERT=''
KEY=''
SKIP_NGINX=0
DRY_RUN=0

usage() {
  cat <<'USAGE'
Secret Santa installer

Usage:
  sudo ./deploy/install.sh [options]

Required (either --domain or --app-url):
  --domain <host>         Public hostname, e.g. santa.example.com
  --app-url <url>         Full public URL, e.g. https://santa.example.com
  --bot-token <token>     Token from @BotFather
  --bot-username <name>   Bot username without the leading @

TLS options:
  --email <address>       Contact e-mail for Let's Encrypt
  --tls <mode>            auto (default) | letsencrypt | acme-webroot | manual | none
                            auto          reuse an existing certificate, then
                                          Let's Encrypt (standalone)
                            letsencrypt   force standalone Let's Encrypt issuance
                            acme-webroot  obtain certificates with an already
                                          running nginx via the ACME webroot
                            manual        use the --cert/--key you provide
                            none          plain HTTP only (no TLS)
  --cert <path>           Certificate for --tls manual
  --key <path>            Private key for --tls manual
  --expected-ip <ipv4>    Public IP of this server. When given, Let's Encrypt is
                          only attempted if DNS points here, which avoids
                          burning rate limits on a wrong A record.

Layout options:
  --app-dir <path>        Code directory       (default /opt/secret-santa/app)
  --data-dir <path>       SQLite directory     (default /opt/secret-santa/data)
  --backup-dir <path>     Backup directory     (default /var/backups/secret-santa)
  --port <n>              Local port (default: a random free one)
  --service-user <name>   System user          (default secret-santa)

Behaviour:
  --no-nginx              Install and start the service, skip nginx entirely
  --dry-run               Print the steps without changing the system
  -h, --help              This help
USAGE
}

# --- Argument parsing ---------------------------------------------------------
while [ $# -gt 0 ]; do
  case $1 in
    --domain)       DOMAIN=${2:?--domain needs a value}; shift 2 ;;
    --app-url)      APP_URL=${2:?--app-url needs a value}; shift 2 ;;
    --bot-token)    BOT_TOKEN=${2:?--bot-token needs a value}; shift 2 ;;
    --bot-username) BOT_USERNAME=${2:?--bot-username needs a value}; shift 2 ;;
    --email)        ACME_EMAIL=${2:?--email needs a value}; shift 2 ;;
    --tls)          TLS_MODE=${2:?--tls needs a value}; shift 2 ;;
    --cert)         CERT=${2:?--cert needs a value}; shift 2 ;;
    --key)          KEY=${2:?--key needs a value}; shift 2 ;;
    --expected-ip)  EXPECTED_IP=${2:?--expected-ip needs a value}; shift 2 ;;
    --app-dir)      APP_DIR=${2:?--app-dir needs a value}; shift 2 ;;
    --data-dir)     DATA_DIR=${2:?--data-dir needs a value}; shift 2 ;;
    --backup-dir)   BACKUP_DIR=${2:?--backup-dir needs a value}; shift 2 ;;
    --port)         APP_PORT=${2:?--port needs a value}; shift 2 ;;
    --service-user) SERVICE_USER=${2:?--service-user needs a value}; shift 2 ;;
    --no-nginx)     SKIP_NGINX=1; shift ;;
    --dry-run)      DRY_RUN=1; shift ;;
    -h|--help)      usage; exit 0 ;;
    *) die "Unknown option: $1 (try --help)" ;;
  esac
done

run() { if [ "$DRY_RUN" = 1 ]; then log "[dry-run] $*"; else "$@"; fi; }

# --- Validation ---------------------------------------------------------------
log ''
log '  Тайный Санта · установка'
log '  ======================='
log ''

[ "$(id -u)" -eq 0 ] || die 'Run as root: sudo ./deploy/install.sh --help'

# One deployment task at a time. Without this an installer racing the update
# timer can rewrite /etc and the checkout simultaneously; the shared lock is the
# same one the update and backup scripts take.
acquire_lock
[ -f "$SCRIPT_DIR/../server/index.mjs" ] || die "Run deploy/install.sh from the repository checkout."

# Allow running the installer from a copy inside the deployed tree as well.
if ! git -C "$SCRIPT_DIR/.." rev-parse --verify HEAD >/dev/null 2>&1; then
  # A tarball install still works: the code is copied and committed as a
  # snapshot, and the first self-update fetches the real history.
  warn 'Исходники не в Git-репозитории: ставлю снимок, автообновление подтянет историю при первом запуске.'
fi

if [ -z "$BOT_TOKEN" ] && [ -f "$STATE_DIR/bot-token" ]; then
  BOT_TOKEN=$(tr -d '[:space:]' < "$STATE_DIR/bot-token")
  log 'BOT_TOKEN взят из /etc/secret-santa/bot-token'
fi
BOT_TOKEN=$(printf '%s' "$BOT_TOKEN" | tr -d '[:space:]')

# Derive DOMAIN and APP_URL from each other so that only one is required.
if [ -z "$DOMAIN" ] && [ -n "$APP_URL" ]; then
  DOMAIN=${APP_URL#*://}
  DOMAIN=${DOMAIN%%/*}
  DOMAIN=${DOMAIN%%:*}
fi
if [ -z "$APP_URL" ] && [ -n "$DOMAIN" ]; then
  case $TLS_MODE in
    none) APP_URL="http://$DOMAIN" ;;
    *)    APP_URL="https://$DOMAIN" ;;
  esac
fi
APP_URL=${APP_URL%/}

[ -n "$BOT_TOKEN" ] || die 'Missing --bot-token (or /etc/secret-santa/bot-token). See --help.'
[ -n "$BOT_USERNAME" ] || die 'Missing --bot-username. See --help.'
[ -n "$DOMAIN" ] || die 'Could not determine the public hostname; pass --domain explicitly.'
BOT_USERNAME=${BOT_USERNAME#@}

case $BOT_USERNAME in *[!A-Za-z0-9_]*) die "BOT_USERNAME may only contain letters, digits and _: $BOT_USERNAME" ;; esac
case $DOMAIN in *[!A-Za-z0-9.-]*) die "Domain contains invalid characters: $DOMAIN" ;; esac
case $APP_PORT in ''|*[!0-9]*) die "--port must be a number, got '$APP_PORT'" ;; esac
[ "$APP_PORT" -ge 0 ] && [ "$APP_PORT" -le 65535 ] || die "Invalid --port: $APP_PORT"
if [ "$APP_PORT" = 0 ]; then
  # Keep the port a previous install left in the env file: changing it would
  # break a running service for no reason.
  existing_port=$(env_file_get PORT "$ENV_FILE" 2>/dev/null || true)
  case $existing_port in ''|*[!0-9]*) existing_port='' ;; esac
  if [ -n "$existing_port" ] && [ "$existing_port" -ge 1 ] && port_is_free "$existing_port"; then
    APP_PORT=$existing_port
    log "Сохраняю занятый ранее порт $APP_PORT."
  else
    APP_PORT=$(pick_free_port) || die 'Не удалось найти свободный порт. Задайте его явно через --port.'
    log "Выбран свободный порт: $APP_PORT"
  fi
fi
case $TLS_MODE in auto|letsencrypt|acme-webroot|manual|none) ;; *) die "--tls must be auto, letsencrypt, acme-webroot, manual or none" ;; esac
if [ "$TLS_MODE" = manual ] && { [ -z "$CERT" ] || [ -z "$KEY" ]; }; then
  die '--tls manual needs --cert and --key.'
fi
if [ -n "$ACME_EMAIL" ] && ! email_valid "$ACME_EMAIL"; then
  die "--email is not a valid address: $ACME_EMAIL"
fi
UPSTREAM=127.0.0.1:$APP_PORT
# The public URL and the TLS mode must agree, otherwise the Mini App URL that is
# registered in BotFather would not match what nginx serves.
case "$TLS_MODE:$APP_URL" in
  none:https://*) die "APP_URL=$APP_URL but --tls none serves plain HTTP." ;;
  letsencrypt:http://*|acme-webroot:http://*|manual:http://*)
    die "APP_URL=$APP_URL but --tls $TLS_MODE requires HTTPS." ;;
esac
case "$TLS_MODE:$APP_URL" in
  auto:http://*) TLS_MODE=none; log 'APP_URL использует HTTP — TLS отключён.' ;;
esac

# Validate the token before touching the system: a wrong one produces a healthy
# site with a silent bot, which is the hardest failure to notice.
if [ "$DRY_RUN" = 1 ]; then
  log '[dry-run] проверил бы токен бота через Telegram getMe'
else
  token_state=$(telegram_token_state "$BOT_TOKEN")
  case $token_state in
    ok) log 'Токен бота принят Telegram.' ;;
    unauthorized)
      die 'Telegram отклонил токен бота. Возьмите актуальный у @BotFather (/mybots → API Token) и запустите снова.' ;;
    invalid)
      die 'Токен бота не похож на токен (ожидается «123456789:AA...»). Проверьте значение и запустите снова.' ;;
    *) log 'Внимание: не удалось проверить токен — нет связи с api.telegram.org. Проверю позже.' ;;
  esac
fi

log "  Домен:           $DOMAIN"
log "  Публичный URL:   $APP_URL"
log "  Код:             $APP_DIR"
log "  База данных:     $DATA_DIR/santa.sqlite"
log "  Бэкапы:          $BACKUP_DIR"
log "  Локальный порт:  $UPSTREAM"
log "  nginx:           $([ "$SKIP_NGINX" = 1 ] && echo 'пропущен' || echo 'настраивается')"
log "  TLS:             $TLS_MODE"
log "  Режим:           $([ "$DRY_RUN" = 1 ] && echo 'DRY-RUN (ничего не меняется)' || echo 'установка')"
log ''

# --- 1. Packages --------------------------------------------------------------
say_step 'Пакеты'
PKGS=(curl ca-certificates git rsync openssl)
[ "$SKIP_NGINX" = 1 ] || PKGS+=(nginx)
if command -v apt-get >/dev/null; then
  run apt-get update -qq
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${PKGS[@]}"
elif command -v dnf >/dev/null; then
  run dnf install -y -q "${PKGS[@]}"
elif command -v apk >/dev/null; then
  run apk add --no-cache "${PKGS[@]}"
else
  die 'Unsupported distribution: install curl git rsync openssl and nginx manually.'
fi

# --- 2. Node.js 24+ -----------------------------------------------------------
say_step 'Node.js'
node_ok() {
  command -v node >/dev/null 2>&1 &&
    [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 24 ]
}
install_node() {
  local arch series base tmp expected actual
  command -v xz >/dev/null || apt-get install -y -qq xz-utils
  case $(uname -m) in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) die "Unsupported CPU: $(uname -m). Install Node.js 24+ manually and re-run." ;;
  esac
  base=https://nodejs.org/dist/latest-v24.x
  # Pick the newest node-v24.x.y-linux-<arch>.tar.xz listed in the directory.
  series=$(curl -fsSL "$base/" | grep -oE "node-v24\.[0-9]+\.[0-9]+-linux-${arch}\.tar\.xz" | head -1) || true
  [ -n "$series" ] || die 'Could not find a Node.js 24 release. Install Node.js 24+ manually and re-run.'
  tmp=$(mktemp -d)
  # Clean up on every exit path: a RETURN trap inside a function is skipped when
  # die() ends the script.
  trap 'rm -rf "$tmp"' EXIT

  # Keep the original file name: SHASUMS256.txt lists names, not contents.
  if ! curl -fsSL -o "$tmp/$series" "$base/$series"; then
    die "Не удалось скачать $base/$series. Проверьте доступ к nodejs.org (прокси, firewall) и запустите снова."
  fi
  if ! curl -fsSL -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"; then
    die "Не удалось скачать $base/SHASUMS256.txt — проверку подписи выполнить нечем."
  fi

  # Compare the digests ourselves instead of `sha256sum -c -`: that form resolves
  # the file name relative to the current directory, so it fails from anywhere
  # else and would happily verify a stale file with the same name.
  expected=$(grep -E "[[:space:]]${series//./\\.}\$" "$tmp/SHASUMS256.txt" | head -1 | cut -d' ' -f1) || true
  [ -n "$expected" ] || die "В SHASUMS256.txt нет строки для $series; проверка невозможна."
  actual=$(cd "$tmp" && sha256sum "$series" | cut -d' ' -f1)
  if [ "$expected" != "$actual" ]; then
    die "Контрольная сумма Node.js не совпала (ожидалось $expected, получено $actual). Загрузка прервана."
  fi
  log 'Контрольная сумма Node.js совпала.'

  tar -xJf "$tmp/$series" -C "$tmp" \
    || die "Архив $series не распаковался; возможно, загрузка повреждена."
  rm -rf /usr/local/lib/nodejs
  install -d -m 0755 /usr/local/lib/nodejs
  mv "$tmp/node-v24."* /usr/local/lib/nodejs/
  trap - EXIT
  rm -rf "$tmp"
  # /usr/local/bin comes first in PATH, so a node binary of unknown vintage may
  # be shadowing the one just installed. Replace it with the verified symlink;
  # anything not named node/npm is left alone.
  for shadow in /usr/local/bin/node /usr/local/bin/npm; do
    [ -e "$shadow" ] || continue
    [ -L "$shadow" ] || log "Внимание: $shadow — обычный файл, он перекрывает установленный Node.js. Удалите его и запустите установку снова."
  done
  ln -sfn /usr/local/lib/nodejs/node-v24.*/bin/node /usr/local/bin/node
  ln -sfn /usr/local/lib/nodejs/node-v24.*/bin/npm /usr/local/bin/npm
  hash -r 2>/dev/null || true
}
if node_ok; then
  log "Найден $(node --version)"
else
  if [ "$DRY_RUN" = 1 ]; then
    log '[dry-run] установил бы Node.js 24 LTS с nodejs.org'
  else
    log 'Устанавливаю Node.js 24 LTS с nodejs.org (с проверкой SHA-256)...'
    install_node
    hash -r
    node_ok || die 'Node.js 24+ is still not on PATH.'
    log "Установлен $(node --version)"
  fi
fi
# systemd uses a fixed PATH that may contain an older Node.js (/usr/bin/node is
# Node 20 on Debian 12), and /usr/local/bin can hold a stale symlink. The unit
# therefore gets the absolute interpreter path that was just verified here.
NODE_BIN=$(command -v node)
[ -n "$NODE_BIN" ] || NODE_BIN=/usr/bin/node
NODE_BIN=$(readlink -f "$NODE_BIN" 2>/dev/null || printf '%s' "$NODE_BIN")
case $NODE_BIN in
  /*) ;;
  *) NODE_BIN=/usr/bin/$NODE_BIN ;;
esac

# --- 3. User, directories, code ----------------------------------------------
say_step 'Пользователь и каталоги'
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  run useradd --system --home-dir /opt/secret-santa --shell /usr/sbin/nologin "$SERVICE_USER"
fi
run install -d -m 0755 -o root -g root /opt/secret-santa
run install -d -m 0755 -o root -g root "$(dirname -- "$APP_DIR")"
run install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"
run install -d -m 0750 -o root -g root "$BACKUP_DIR"
run install -d -m 0750 -o root -g root "$STATE_DIR"
# Base directory for the app code; the release itself lives in APP_DIR.
run install -d -m 0755 -o root -g root "$APP_DIR"

SOURCE_COMMIT=$(git -C "$SCRIPT_DIR/.." rev-parse HEAD 2>/dev/null || echo '')
ORIGIN_URL=$(git -C "$SCRIPT_DIR/.." remote get-url origin 2>/dev/null || echo 'https://github.com/Neuroslop-League/secret-santa.git')

say_step "Код в $APP_DIR"
if [ "$DRY_RUN" = 1 ]; then
  log "[dry-run] rsync $SCRIPT_DIR/.. -> $APP_DIR/ (без .git, docs, tests)"
else
  # The service only needs server/, public/ and the release metadata
  # (scripts/ and deploy/) that keeps auto-update and uninstall working.
  # The copy is made over the checkout, never next to it: files must either be
  # tracked or absent, otherwise the next `git checkout` refuses to run with
  # "untracked working tree files would be overwritten".
  # shellcheck disable=SC2086
  rsync -a --delete \
    --exclude '.git/' --exclude '.env' --exclude 'data/' --exclude 'node_modules/' \
    --exclude 'tests/' --exclude 'docs/' --exclude '.github/' \
    --exclude '*.sqlite' --exclude '*.sqlite-*' \
    "$SCRIPT_DIR/.." "$APP_DIR/"
  chown -R root:root "$APP_DIR"
  chmod -R u=rwX,go=rX "$APP_DIR"

  # Turn APP_DIR into the Git checkout that secret-santa-update() updates.
  if [ ! -d "$APP_DIR/.git" ]; then
    git -C "$APP_DIR" init --quiet
  fi
  if git -C "$APP_DIR" remote get-url origin >/dev/null 2>&1; then
    git -C "$APP_DIR" remote set-url origin "$ORIGIN_URL"
  else
    git -C "$APP_DIR" remote add origin "$ORIGIN_URL"
  fi
  # Record the copied tree BEFORE fetching: a shallow install has no remote ref
  # yet, and leaving the files untracked would make the next checkout fail.
  git -C "$APP_DIR" -c user.name='Secret Santa installer' \
    -c user.email='installer@localhost' add -A
  if ! git -C "$APP_DIR" rev-parse --verify HEAD >/dev/null 2>&1; then
    git -C "$APP_DIR" -c user.name='Secret Santa installer' \
      -c user.email='installer@localhost' commit --quiet --allow-empty \
      -m "Install snapshot ${SOURCE_COMMIT:-unknown}"
  fi

  # Best effort: bring the history in so the first self-update is a fast-forward.
  git -C "$APP_DIR" fetch --quiet origin 2>/dev/null \
    || log 'Внимание: не удалось получить историю из origin; первое автообновление сделает это.'
  if [ -n "$SOURCE_COMMIT" ] && git -C "$APP_DIR" cat-file -e "${SOURCE_COMMIT}^{commit}" 2>/dev/null; then
    # The tree is already committed, so this checkout can only move files aside,
    # never collide with untracked ones.
    git -C "$APP_DIR" checkout --quiet --detach "$SOURCE_COMMIT" \
      || log 'Внимание: не удалось переключиться на установленный коммит; остаётся снимок.'
  fi
  log "Установлен коммит: $(git -C "$APP_DIR" rev-parse --short HEAD)"
fi

# --- 4. Environment file ------------------------------------------------------
say_step "Настройки $ENV_FILE"
if [ "$DRY_RUN" = 1 ]; then
  log "[dry-run] записал бы $ENV_FILE (0600)"
else
  previous_token=$(env_file_get BOT_TOKEN "$ENV_FILE" || true)
  previous_chat=$(env_file_get TELEGRAM_ADMIN_CHAT_ID "$ENV_FILE" || true)
  [ -n "$BOT_TOKEN" ] || BOT_TOKEN=$previous_token
  {
    printf '# Generated by deploy/install.sh — keep mode 0600.\n'
    printf 'BOT_TOKEN=%s\n' "$BOT_TOKEN"
    printf 'BOT_USERNAME=%s\n' "$BOT_USERNAME"
    printf 'APP_URL=%s\n' "$APP_URL"
    printf 'NODE_ENV=production\n'
    printf 'PORT=%s\n' "$APP_PORT"
    printf 'DATABASE_PATH=%s/santa.sqlite\n' "$DATA_DIR"
    # Optional: chat id that receives update/backup notifications.
    [ -z "$previous_chat" ] || printf 'TELEGRAM_ADMIN_CHAT_ID=%s\n' "$previous_chat"
  } > "$ENV_FILE"
  chmod 0600 "$ENV_FILE"
  chown root:root "$ENV_FILE"
  # Losing the alert chat id would silently stop security notifications.
  [ -n "$previous_chat" ] || warn "TELEGRAM_ADMIN_CHAT_ID не задан: алерты об обновлениях и бэкапах отправляться не будут. Добавьте его в $ENV_FILE и перезапустите службу."
  # Remembering the token lets a re-run omit --bot-token.
  printf '%s\n' "$BOT_TOKEN" > "$STATE_DIR/bot-token"
  chmod 0600 "$STATE_DIR/bot-token"
  chown root:root "$STATE_DIR/bot-token"
fi
log "BOT_USERNAME=$BOT_USERNAME  APP_URL=$APP_URL  DATABASE_PATH=$DATA_DIR/santa.sqlite"

# --- 5. systemd ---------------------------------------------------------------
say_step 'systemd'
run install -m 0644 -o root -g root "$APP_DIR/deploy/systemd/secret-santa.service" "/etc/systemd/system/$SERVICE_NAME.service"
for extra in secret-santa-update.service secret-santa-update.timer secret-santa-update.path \
             secret-santa-backup.service secret-santa-backup.timer; do
  run install -m 0644 -o root -g root "$APP_DIR/deploy/systemd/$extra" "/etc/systemd/system/$extra"
done
if [ "$DRY_RUN" = 0 ]; then
  sed -i "s#<DATA_DIR>#$DATA_DIR#g" /etc/systemd/system/secret-santa-update.{path,service}
  # Apply a non-default layout to the main unit.
  sed -i \
    -e "s#^User=.*#User=$SERVICE_USER#" \
    -e "s#^Group=.*#Group=$SERVICE_USER#" \
    -e "s#^WorkingDirectory=.*#WorkingDirectory=$APP_DIR#" \
    -e "s#^EnvironmentFile=.*#EnvironmentFile=$ENV_FILE#" \
    -e "s#^ReadWritePaths=.*#ReadWritePaths=$DATA_DIR#" \
    -e "s#^ExecStart=.*#ExecStart=$NODE_BIN server/index.mjs#" \
    "/etc/systemd/system/$SERVICE_NAME.service"
  log "Служба запускается через $NODE_BIN ($(node --version))"
fi
run install -d -m 0755 /usr/local/lib/secret-santa
run install -m 0644 -o root -g root "$APP_DIR/deploy/lib.sh" /usr/local/lib/secret-santa/lib.sh
run install -m 0644 -o root -g root "$APP_DIR/scripts/db-snapshot.mjs" /usr/local/lib/secret-santa/db-snapshot.mjs
run install -m 0755 -o root -g root "$APP_DIR/scripts/secret-santa-update.sh" "$BIN_DIR/secret-santa-update"
run install -m 0755 -o root -g root "$APP_DIR/scripts/secret-santa-backup.sh" "$BIN_DIR/secret-santa-backup"
run install -m 0755 -o root -g root "$APP_DIR/scripts/secret-santa-token.sh" "$BIN_DIR/secret-santa-token"
run install -m 0755 -o root -g root "$APP_DIR/deploy/install.sh" "$BIN_DIR/secret-santa-install"
run install -m 0755 -o root -g root "$APP_DIR/deploy/uninstall.sh" "$BIN_DIR/secret-santa-uninstall"
if [ "$DRY_RUN" = 0 ]; then systemctl daemon-reload; fi

# --- 6. Start the service -----------------------------------------------------
say_step 'Запуск службы'
run systemctl enable --now "$SERVICE_NAME.service"
if [ "$DRY_RUN" = 0 ]; then
  if ! wait_health "http://127.0.0.1:$APP_PORT/healthz" 40; then
    # The most common failure is a runtime mismatch, not a network problem, so
    # name it instead of sending the user to read 100 journal lines.
    journal=$(journalctl -u "$SERVICE_NAME" -n 60 --no-pager 2>/dev/null || true)
    case $journal in
      *ERR_UNKNOWN_BUILTIN_MODULE*node:sqlite*)
        die "Служба падает: Node.js без модуля node:sqlite (нужна версия 24+). Служба запускает $NODE_BIN, а он старой версии. Установите Node.js 24+ и запустите установку снова." ;;
      *"EADDRINUSE"*)
        die "Порт $APP_PORT уже занят другой службой. Освободите его или задайте --port и запустите снова." ;;
    esac
    die "Служба не отвечает на /healthz. Смотрите: journalctl -u $SERVICE_NAME -n 100 --no-pager"
  fi
  log 'Служба запущена и отвечает на /healthz.'
  # /healthz reports whether getUpdates already reached Telegram.
  bot_state=$(curl -fsS --max-time 10 "http://127.0.0.1:$APP_PORT/healthz" 2>/dev/null || true)
  case $bot_state in
    *'"bot":"ok"'*) log 'Бот на связи с Telegram: команды обрабатываются.' ;;
    *'"bot":"error"'*)
      warn 'Сайт работает, но бот не отвечает Telegram. Журнал: journalctl -u secret-santa -n 50 --no-pager' ;;
    *) log 'Бот ещё подключается к Telegram — это нормально в первые секунды.' ;;
  esac
fi

# --- 7. TLS -------------------------------------------------------------------
say_step 'TLS'
CERT_PATH=''
KEY_PATH=''
case $TLS_MODE in
  manual)
    [ -r "$CERT" ] && [ -r "$KEY" ] || die "Cannot read --cert $CERT / --key $KEY"
    CERT_PATH=$CERT
    KEY_PATH=$KEY
    ;;
  none)
    log 'TLS не используется: настраивается только HTTP.'
    ;;
  auto)
    for candidate in "/etc/letsencrypt/live/$DOMAIN" /etc/ssl/secret-santa /etc/ssl/"$DOMAIN"; do
      if [ -r "$candidate/fullchain.pem" ] && [ -r "$candidate/privkey.pem" ]; then
        CERT_PATH=$candidate/fullchain.pem
        KEY_PATH=$candidate/privkey.pem
        log "Найден существующий сертификат: $candidate"
        break
      fi
    done
    ;;
esac

if [ "$TLS_MODE" != none ] && [ "$SKIP_NGINX" = 0 ] && [ -z "$CERT_PATH" ]; then
  # The DNS checks run in a dry run too: they are read-only, and catching a wrong
  # A record before the real install is the whole point of rehearsing it.
  if ! resolvable_by_public_dns "$DOMAIN"; then
    die "DNS: $DOMAIN не разрешается. Создайте A-запись, дождитесь распространения и запустите установку снова. См. docs/DEPLOY.md"
  else
    # read -r: no subprocess, so this works with a minimal PATH.
    read -r resolved _ < <(getent ahosts "$DOMAIN") || resolved=''
    if [ -n "$EXPECTED_IP" ] && ! dns_matches_ip "$DOMAIN" "$EXPECTED_IP"; then
      die "$DOMAIN не указывает на $EXPECTED_IP. Исправьте DNS или уберите --expected-ip."
    fi
    if ip_is_private "$resolved"; then
      die "$DOMAIN указывает на приватный адрес ($resolved); Let's Encrypt не сможет проверить домен. Используйте --tls manual или --tls none."
    fi
    if [ "$DRY_RUN" = 1 ]; then
      log "[dry-run] запросил бы сертификат Let's Encrypt для $DOMAIN (DNS и IP проверены)"
      CERT_PATH=/etc/letsencrypt/live/$DOMAIN/fullchain.pem
      KEY_PATH=/etc/letsencrypt/live/$DOMAIN/privkey.pem
    elif [ "$TLS_MODE" = acme-webroot ]; then
      install -d -m 0755 "$WEBROOT"
      ensure_nginx_http_for_acme
      obtain_certificate webroot
    else
      # The standalone authenticator needs port 80, so nginx steps aside briefly.
      nginx_was_running=0
      if systemctl is-active --quiet nginx; then nginx_was_running=1; systemctl stop nginx; fi
      obtain_certificate standalone
      [ "$nginx_was_running" = 1 ] || true
    fi
    CERT_PATH=/etc/letsencrypt/live/$DOMAIN/fullchain.pem
    KEY_PATH=/etc/letsencrypt/live/$DOMAIN/privkey.pem
    if [ "$DRY_RUN" = 0 ]; then
      [ -r "$CERT_PATH" ] || die "certbot завершился, но $CERT_PATH отсутствует. Смотрите /var/log/letsencrypt/letsencrypt.log"
      log 'Сертификат получен.'
    fi
  fi
fi

# --- 8. nginx -----------------------------------------------------------------
if [ "$SKIP_NGINX" = 1 ]; then
  log ''
  log "nginx пропущен (--no-nginx): приложение слушает $UPSTREAM."
else
  say_step 'nginx'
  if [ "$DRY_RUN" = 1 ]; then
    log "[dry-run] сгенерировал бы конфигурацию nginx для $DOMAIN"
  else
    TEMPLATE_DIR=$APP_DIR/deploy/nginx
    render_nginx_config "$DOMAIN" "$UPSTREAM" "$TLS_MODE" "$CERT_PATH" "$KEY_PATH"
    nginx -t || die 'nginx -t отклоняет конфигурацию. Исправьте ошибку выше и запустите установку снова.'
    systemctl enable --now nginx
    reload_or_start_nginx
    log "nginx настроен: $( [ "$TLS_MODE" = none ] && echo http || echo https )://$DOMAIN → $UPSTREAM"
    if [ "$DRY_RUN" = 1 ]; then
      log '[dry-run] открыл бы 80/443 в UFW, если он включён'
    else
      open_firewall_ports
    fi
    if [ "$TLS_MODE" != none ] && command -v certbot >/dev/null; then
      systemctl enable --now certbot.timer 2>/dev/null || true
      log 'Автопродление сертификата: certbot.timer'
    fi
  fi
fi

if [ "$SKIP_NGINX" = 0 ] && [ "$DRY_RUN" = 0 ]; then
  warn "Если сайт не открывается снаружи, проверьте firewall провайдера (Security Group / Cloud Firewall): он должен пропускать 80 и 443. UFW настраивается автоматически, но облачный фильтр — нет."
fi

# --- 9. Auto-update, backup, deploy key --------------------------------------
say_step 'Автообновление и бэкапы'
if [ "$DRY_RUN" = 1 ]; then
  log '[dry-run] включил бы secret-santa-update.timer и secret-santa-backup.timer'
else
  write_state_file
  setup_deploy_key
  systemctl enable --now secret-santa-update.path
  systemctl enable --now secret-santa-update.timer
  systemctl enable --now secret-santa-backup.timer
  # One immediate snapshot proves the backup path works end to end.
  "$BIN_DIR/secret-santa-backup" >/dev/null && log 'Первый бэкап создан.'
  log 'Таймеры: обновление каждые 15 минут, бэкап ежедневно в 03:30.'
fi

# --- 10. Checklist ------------------------------------------------------------
log ''
log 'Готово. Осталось настроить Telegram:'
log '  1. @BotFather → /mybots → бот → Bot Settings → Configure Mini App → Enable Mini App'
log "     URL мини-приложения: $APP_URL"
log '  2. Откройте бота, отправьте /start, создайте игру и проверьте жеребьёвку.'
log ''
log "Проверка:  curl -fsS $( [ "$TLS_MODE" = none ] && echo http || echo https )://$DOMAIN/healthz"
log 'Журнал:    journalctl -u secret-santa -f'
log 'Сменить токен: sudo secret-santa-token'
log 'Обновить:  sudo secret-santa-update'
log "Бэкапы:    $BACKUP_DIR"
log "Настройки: $STATE_FILE"
log ''
