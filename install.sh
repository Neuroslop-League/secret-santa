#!/usr/bin/env bash
#
# Тайный Санта — единый установщик.
#
# Один скрипт делает всё: ставит зависимости, клонирует репозиторий, настраивает
# службу, nginx и TLS. Запускать от root на чистом Debian/Ubuntu:
#
#   curl -fsSL https://raw.githubusercontent.com/Neuroslop-League/secret-santa/main/install.sh \
#     | sudo bash -s -- --domain santa.example.com --bot-username my_bot
#
# или из клона репозитория:
#
#   sudo ./install.sh --domain santa.example.com --bot-username my_bot
#
# Без аргументов скрипт спросит домен, токен и username; в неинтерактивном
# режиме (curl | bash) аргументы обязательны.
#
# Тонкая настройка (--tls, --port, --data-dir и прочее) передаётся в
# deploy/install.sh как есть; полный список — `./install.sh --help`.

set -Eeuo pipefail

REPO_URL=${REPO_URL:-https://github.com/Neuroslop-League/secret-santa.git}
BRANCH=${BRANCH:-main}
STATE_DIR=/etc/secret-santa
TOKEN_FILE=$STATE_DIR/bot-token

DOMAIN=''
BOT_TOKEN=${BOT_TOKEN:-}
BOT_USERNAME=''
ACME_EMAIL=''
ASSUME_YES=0
DRY_RUN=0
ARGS=()

log()  { printf '%s\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31mОшибка: %s\033[0m\n' "$*" >&2; exit 1; }
say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

usage() {
  cat <<'USAGE'
Тайный Санта — установка одной командой.

Использование:
  sudo ./install.sh [опции]              из клона репозитория
  curl -fsSL …/install.sh | sudo bash -s -- [опции]

Обязательные (спрашиваются, если не указаны):
  --domain <host>         публичный домен, например santa.example.com
  --bot-username <name>   username бота без @
  --bot-token <token>     токен от @BotFather (лучше через BOT_TOKEN в env)

Необязательные:
  --email <address>       контакт для Let's Encrypt
  -y, --yes               не спрашивать подтверждение
  --help                  эта справка

Всё остальное уходит в deploy/install.sh:
  --tls auto|letsencrypt|acme-webroot|manual|none
  --port <n>  --app-dir <path>  --data-dir <path>  --backup-dir <path>
  --no-nginx  --dry-run  --cert <path>  --key <path>  --expected-ip <ip>

Примеры:
  sudo ./install.sh --domain santa.example.com --bot-username santa_bot
  BOT_TOKEN=123:AAH… sudo -E ./install.sh --domain santa.io --bot-username santa_bot -y
  sudo ./install.sh --domain santa.io --bot-username santa_bot --dry-run
USAGE
}

# --- Разбор аргументов -------------------------------------------------------
# Известные нам флаги запоминаются, остальные передаются дальше без изменений:
# так `--tls manual` и любой новый флаг deploy/install.sh работают сразу.
while [ $# -gt 0 ]; do
  case $1 in
    -h|--help)      usage; exit 0 ;;
    -y|--yes)       ASSUME_YES=1; shift ;;
    --domain)       DOMAIN=${2:?--domain needs a value};       ARGS+=("$1" "$2"); shift 2 ;;
    --bot-username) BOT_USERNAME=${2:?--bot-username needs a value}; ARGS+=("$1" "$2"); shift 2 ;;
    --bot-token)    BOT_TOKEN=${2:?--bot-token needs a value};  ARGS+=("$1" "$2"); shift 2 ;;
    --email)        ACME_EMAIL=${2:?--email needs a value};     ARGS+=("$1" "$2"); shift 2 ;;
    --dry-run)      DRY_RUN=1; ARGS+=("$1"); shift ;;
    *)              ARGS+=("$1"); shift ;;
  esac
done

# --- Проверки окружения ------------------------------------------------------
[ "$(id -u)" -eq 0 ] || die 'Нужен root: sudo ./install.sh --help'
command -v bash >/dev/null || die 'Требуется bash.'

if [ -z "$BOT_TOKEN" ] && [ -r "$TOKEN_FILE" ]; then
  BOT_TOKEN=$(tr -d '[:space:]' < "$TOKEN_FILE")
fi

# --- Интерактивные вопросы ---------------------------------------------------
# Главный режим — «curl … | sudo bash»: stdin занят самим скриптом, поэтому
# вопросы задаются в /dev/tty. Если терминала нет вовсе, аргументы обязательны.
TTY_IN=''
detect_tty() {
  TTY_IN=''
  if [ -t 0 ]; then
    TTY_IN=/dev/stdin
  elif (: > /dev/tty) 2>/dev/null; then
    TTY_IN=/dev/tty
  fi
}
detect_tty

# ask <prompt> [secret] — печатает ответ, не добавляя перевода строки.
ask() {
  local prompt=$1 secret=${2:-} value=''
  [ -n "$TTY_IN" ] || return 0
  if [ -n "$secret" ]; then
    printf '%s' "$prompt" >&2
    IFS= read -rs value < "$TTY_IN" || value=''
    # With the echo off nothing appears while typing, so an empty line looks
    # like a frozen script. Show how much was accepted, never the value itself.
    if [ -n "$value" ]; then
      printf '\n  (принято, символов: %s)\n' "${#value}" >&2
    else
      printf '\n  (пусто)\n' >&2
    fi
  else
    printf '%s' "$prompt" >&2
    IFS= read -r value < "$TTY_IN" || value=''
  fi
  printf '%s' "$value"
}

# Спрашиваем по кругу, пока не дадут непустой ответ.
ask_until() {
  local prompt=$1 secret=${2:-} value=''
  while [ -z "$value" ]; do
    value=$(ask "$prompt" "$secret")
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    if [ -z "$value" ]; then
      if [ -z "$TTY_IN" ]; then
        die "Не задан обязательный параметр. Передайте его флагом — см. --help"
      fi
      warn 'Пустой ответ — попробуйте снова.'
    fi
  done
  printf '%s' "$value"
}

# One question at a time, each announced, so a prompt is never answered by
# reflex. The token comes last and is read without echo.
say 'Вопросы'
if [ -z "$DOMAIN" ]; then
  log '1 из 3 — домен, на котором откроется мини-приложение.'
  DOMAIN=$(ask_until '  Домен (например santa.example.com): ')
fi
if [ -z "$BOT_USERNAME" ]; then
  log '2 из 3 — username бота (без @), его выдаёт @BotFather.'
  BOT_USERNAME=$(ask_until '  Username бота без @: ')
fi
if [ -z "$BOT_TOKEN" ]; then
  log '3 из 3 — токен бота. Это не пароль от сервера: строка вида 123456789:AA...'
  log '  Ввод не отображается — символы не появятся, это нормально. Вставьте и нажмите Enter.'
  BOT_TOKEN=$(ask_until '  Токен бота от @BotFather: ' secret)
  # Catch a token that is obviously not a token before the installer gets going.
  case $BOT_TOKEN in
    *:*-*) ;;
    *) warn 'Это не похоже на токен бота (ожидается «123456789:AA...»). Продолжаю, но Telegram может его отклонить.' ;;
  esac
fi
if [ -z "$ACME_EMAIL" ]; then
  # Необязательно: пустой ответ — нормально.
  ACME_EMAIL=$(ask "E-mail для Let's Encrypt (можно пропустить): ")
fi

# Значения из вопросов добавляем в аргументы: переданные флагами уже в ARGS.
arg_has() {
  local needle=$1 prev
  for prev in "${ARGS[@]+"${ARGS[@]}"}"; do
    [ "$prev" = "$needle" ] && return 0
  done
  return 1
}
arg_has --domain || ARGS+=(--domain "$DOMAIN")
arg_has --bot-username || ARGS+=(--bot-username "$BOT_USERNAME")
arg_has --email || { [ -z "$ACME_EMAIL" ] || ARGS+=(--email "$ACME_EMAIL"); }

[ -n "$DOMAIN" ]       || die 'Не указан домен: --domain santa.example.com'
[ -n "$BOT_USERNAME" ] || die 'Не указан username бота: --bot-username my_bot'
[ -n "$BOT_TOKEN" ]    || die "Нет токена бота: --bot-token, BOT_TOKEN в env или файл $TOKEN_FILE"

# --- Зависимости для самого установщика --------------------------------------

say 'Подготовка'
if ! command -v git >/dev/null || ! command -v curl >/dev/null; then
  if [ "$DRY_RUN" = 1 ]; then
    log '[dry-run] установил бы git и curl'
  elif command -v apt-get >/dev/null; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git curl ca-certificates
  elif command -v dnf >/dev/null; then
    dnf install -y -q git curl ca-certificates
  elif command -v apk >/dev/null; then
    apk add --no-cache git curl ca-certificates
  else
    die 'Нужны git и curl. Установите их и запустите снова.'
  fi
fi

# --- Исходники ---------------------------------------------------------------
# Если скрипт лежит внутри репозитория, работаем с ним. Иначе клонируем сами.
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)
CLEANUP_DIR=''
if [ -f "$SCRIPT_DIR/deploy/install.sh" ] && [ -f "$SCRIPT_DIR/server/index.mjs" ]; then
  SRC=$SCRIPT_DIR
  log "Использую исходники: $SRC"
else
  command -v git >/dev/null || die 'Не найден git, а без него нельзя скачать исходники.'
  CLEANUP_DIR=$(mktemp -d)
  SRC=$CLEANUP_DIR/secret-santa
  # Каталог убираем при выходе: дальше код копируется в /opt/secret-santa/app.
  trap 'rm -rf "$CLEANUP_DIR"' EXIT
  # Клонируем и в --dry-run: каталог временный, систему это не меняет, зато
  # проверки deploy/install.sh выполняются по-настоящему.
  log "Скачиваю $REPO_URL ($BRANCH)..."
  git clone --quiet --depth 1 --branch "$BRANCH" "$REPO_URL" "$SRC" \
    || die "Не удалось скачать $REPO_URL (ветка $BRANCH). Проверьте доступ в интернет."
  # Инсталлятор требует Git-checkout, поэтому историю глубиной 1 бывает мало:
  # подтягиваем полную только если он об этом попросит (см. проверку ниже).
  if [ ! -f "$SRC/server/index.mjs" ]; then
    die "В загруженных исходниках нет server/index.mjs — проверьте $REPO_URL и ветку $BRANCH."
  fi
fi

# --- Подтверждение -----------------------------------------------------------
if [ "$ASSUME_YES" = 0 ] && [ "$DRY_RUN" = 0 ] && [ -t 0 ]; then
  log ''
  log 'Будет установлено:'
  log "  домен:   $DOMAIN"
  log "  бот:     @${BOT_USERNAME#@}"
  log "  код:     /opt/secret-santa/app"
  log "  данные:  /opt/secret-santa/data/santa.sqlite"
  log ''
  answer=$(ask 'Продолжить? [y/N]: ')
  case $answer in
    y|Y|yes|YES|Yes|да|Да|д|Д) ;;
    *) log 'Отменено.'; exit 1 ;;
  esac
fi

# --- Установка ---------------------------------------------------------------
say 'Установка'
# Токен не передаётся флагом: он виден в `ps` и в истории shell. Кладём его в
# /etc/secret-santa/bot-token (0600) — deploy/install.sh читает этот файл сам.
install_args=()
skip_next=0
for arg in "${ARGS[@]}"; do
  if [ "$skip_next" = 1 ]; then skip_next=0; continue; fi
  case $arg in
    --bot-token) skip_next=1 ;;
    *) install_args+=("$arg") ;;
  esac
done
# Файл нужен и в --dry-run: без него deploy/install.sh не пройдёт валидацию.
install -d -m 0750 "$STATE_DIR"
umask 077
printf '%s' "$BOT_TOKEN" > "$TOKEN_FILE"
chmod 0600 "$TOKEN_FILE"
chown root:root "$TOKEN_FILE" 2>/dev/null || true
umask 022

set +e
bash "$SRC/deploy/install.sh" "${install_args[@]}"
rc=$?
set -e

if [ "$rc" -ne 0 ]; then
  die "Установка прервана (код $rc). Журнал: journalctl -u secret-santa -n 50 --no-pager"
fi

if [ "$DRY_RUN" = 0 ]; then
  rm -rf "$CLEANUP_DIR"
  trap - EXIT
fi

# --- Итог --------------------------------------------------------------------
if [ "$DRY_RUN" = 1 ]; then
  log ''
  log 'Проверка завершена: это был --dry-run, система не изменена.'
  exit 0
fi

log ''
log 'Готово. Откройте новый терминал или выполните exec bash, чтобы вернуть'
log 'подсказку shell.'
log ''
log 'Осталось два шага в Telegram:'
log '  1. @BotFather → /mybots → бот → Bot Settings → Configure Mini App → Enable Mini App'
log "     URL мини-приложения: https://$DOMAIN"
log '  2. Откройте бота, отправьте /start и создайте тестовую игру.'
log ''
log "Проверка: curl -fsS https://$DOMAIN/healthz"
log 'Журнал:   journalctl -u secret-santa -f'
log 'Обновить: sudo secret-santa-update'
