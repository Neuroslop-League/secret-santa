#!/usr/bin/env bash
#
# Secret Santa — сменить токен бота без переустановки.
#
# Ставится как /usr/local/bin/secret-santa-token и делает три вещи:
#   1. записывает токен в /etc/secret-santa/secret-santa.env (его читает служба)
#      и в /etc/secret-santa/bot-token (его читает установщик при следующем запуске);
#   2. проверяет токен через Telegram getMe — до перезапуска службы;
#   3. перезапускает службу и показывает, вышел ли бот на связь.
#
#   sudo secret-santa-token                 # спросит токен, ввод не отображается
#   sudo secret-santa-token '123:AA...'     # значение остаётся в истории shell

set -Eeuo pipefail

BIN_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)
LIB=${SANTA_LIB:-/usr/local/lib/secret-santa/lib.sh}
if [ ! -f "$LIB" ]; then
  # Running straight from a Git checkout: use the adjacent sources.
  for candidate in "$BIN_DIR/../deploy/lib.sh" "$BIN_DIR/deploy/lib.sh"; do
    [ -f "$candidate" ] && { LIB=$candidate; break; }
  done
fi
self_url=https://raw.githubusercontent.com/Neuroslop-League/secret-santa/main/deploy/lib.sh
if [ ! -f "$LIB" ] && command -v curl >/dev/null 2>&1; then
  # The command can be run before it is installed, straight from a fresh VPS:
  #   curl -fsSL .../scripts/secret-santa-token.sh | sudo bash
  # In that case there is no checkout to borrow lib.sh from, so fetch it.
  LIB=$(mktemp)
  if ! curl -fsSL --max-time 20 "$self_url" -o "$LIB" 2>/dev/null; then
    printf '%s\n' \
      'Ошибка: не найден /usr/local/lib/secret-santa/lib.sh и не удалось скачать его с GitHub.' \
      "Проверьте интернет или задайте SANTA_LIB=<путь к deploy/lib.sh>." >&2
    exit 1
  fi
  FETCHED_LIB=$LIB
  trap 'rm -f "${FETCHED_LIB:-}"' EXIT
fi
[ -f "$LIB" ] || { printf '\033[31mОшибка: не найден lib.sh (%s).\033[0m\n' "$LIB" >&2; exit 1; }
# shellcheck source=deploy/lib.sh
. "$LIB"

# Self-check: if the file is truncated or HTML (wrong URL, proxy error page),
# say so instead of failing on a "command not found" further down.
if ! declare -F read_state >/dev/null 2>&1; then
  printf '%s\n' \
    'Ошибка: lib.sh загрузился не полностью — похоже, скачалась не та ссылка.' \
    'Скачайте заново (одна строка, файл .sh в конце):' \
    '  curl -fsSL https://raw.githubusercontent.com/Neuroslop-League/secret-santa/main/scripts/secret-santa-token.sh | sudo bash' >&2
  exit 1
fi


usage() {
  cat <<'USAGE'
Secret Santa — смена токена бота.

Использование:
  sudo secret-santa-token                 спросить токен (ввод не отображается)
  sudo secret-santa-token '<token>'       передать аргументом
  sudo secret-santa-token --check         только проверить текущий токен
  sudo secret-santa-token --help

Если команда ещё не установлена, её можно запустить сразу с GitHub:
  curl -fsSL https://raw.githubusercontent.com/Neuroslop-League/secret-santa/main/scripts/secret-santa-token.sh \
    | sudo bash

Токен пишется в /etc/secret-santa/secret-santa.env (0600) и в
/etc/secret-santa/bot-token (0600), служба перезапускается один раз.
USAGE
}

[ "$#" -gt 0 ] || true
case ${1:-} in
  -h|--help) usage; exit 0 ;;
esac
[ "$(id -u)" -eq 0 ] || die 'Run as root: sudo secret-santa-token'

STATE_FILE=${SANTA_STATE_FILE:-/etc/secret-santa/install.conf}
if [ -f "$STATE_FILE" ]; then
  read_state "$STATE_FILE"
else
  # A VPS where the installer stopped before writing the state file: the paths
  # below are exactly what deploy/install.sh would have recorded.
  warn "Нет $STATE_FILE — использую стандартные пути. Возможно, установка не завершена."
  ENV_FILE=/etc/secret-santa/secret-santa.env
  SERVICE_NAME=secret-santa
fi
: "${ENV_FILE:?}" "${SERVICE_NAME:?}"
# read_state does not carry STATE_DIR; it is where ENV_FILE already lives.
STATE_DIR=$(dirname -- "$ENV_FILE")

# Ask on the terminal, not stdin: with `curl | bash` stdin is the script itself.
tty_open() {
  if [ -t 0 ]; then printf '/dev/stdin'; elif (: > /dev/tty) 2>/dev/null; then printf '/dev/tty'; fi
}
read_secret() {
  local prompt=$1 tty value=''
  tty=$(tty_open)
  [ -n "$tty" ] || die 'Нужен терминал. Передайте токен аргументом: sudo secret-santa-token "<token>"'
  printf '%s' "$prompt" >&2
  IFS= read -rs value < "$tty" || value=''
  printf '\n' >&2
  printf '%s' "$value"
}

check_only=0
[ "${1:-}" = --check ] && check_only=1

if [ "$check_only" = 1 ]; then
  current=$(env_file_get BOT_TOKEN "$ENV_FILE" 2>/dev/null || true)
  [ -n "$current" ] || die "В $ENV_FILE нет BOT_TOKEN."
else
  token=${1:-}
  if [ -z "$token" ]; then
    log 'Ввод не отображается — символы не появятся, это нормально.'
    token=$(read_secret '  Токен бота от @BotFather: ')
  fi
  # Strip spaces and newlines pasted along with the token.
  token=$(printf '%s' "$token" | tr -d '[:space:]')
  [ -n "$token" ] || die 'Пустой токен.'
  case $token in
    *:*) ;;
    *) die 'Это не похоже на токен бота (ожидается «123456789:AA...»).' ;;
  esac
  current=$token
fi
[ -n "${current:-}" ] || die 'Токен не задан.'

say_step 'Проверка токена'
state=$(telegram_token_state "$current")
case $state in
  ok) log 'Telegram принял токен.' ;;
  unauthorized) die 'Telegram отклонил токен. Возьмите актуальный у @BotFather (/mybots → API Token).' ;;
  invalid) die 'Токен не похож на токен бота (ожидается «123456789:AA...»).' ;;
  *)
    if [ "$check_only" = 1 ]; then
      warn 'Не удалось связаться с api.telegram.org — проверить токен сейчас нельзя. Это не значит, что он плохой.'
    else
      warn 'Не удалось связаться с api.telegram.org. Токен будет записан, но проверить его сейчас нельзя.'
    fi
    ;;
esac

if [ "$check_only" = 1 ]; then
  log 'Токен в порядке. Изменить: sudo secret-santa-token'
  exit 0
fi

say_step 'Запись токена'
# Two places, on purpose: the unit reads ENV_FILE, the installer reads the file.
umask 077
tmp=$(mktemp "$ENV_FILE.XXXXXX")
if [ -f "$ENV_FILE" ]; then
  # Drop every BOT_TOKEN line and write exactly one. A duplicate would be read
  # from the FIRST line by env_file_get but from the LAST by systemd, so the
  # service could keep running with a token nobody sees in the file.
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      BOT_TOKEN=*) ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < "$ENV_FILE" > "$tmp"
  printf 'BOT_TOKEN=%s\n' "$current" >> "$tmp"
else
  printf 'BOT_TOKEN=%s\n' "$current" > "$tmp"
fi
chmod 0600 "$tmp"
chown root:root "$tmp"
mv "$tmp" "$ENV_FILE"
printf '%s\n' "$current" > "$STATE_DIR/bot-token"
chmod 0600 "$STATE_DIR/bot-token"
chown root:root "$STATE_DIR/bot-token"
umask 022
log "Токен записан в $ENV_FILE и $STATE_DIR/bot-token."

# Right after writing, re-read the file the way the service will see it: one
# line, correct length, nothing wrapped. A pasted token with a newline in the
# middle used to end up as two broken lines in the env file.
written=$(env_file_get BOT_TOKEN "$ENV_FILE" || true)
[ "$written" = "$current" ] || die "Токен записан в $ENV_FILE в искажённом виде (возможно, при вставке попал перенос строки). Повторите: sudo secret-santa-token"
token_len=${#current}
case $current in
  *:*:*) warn "В токене больше одного двоеточия — Telegram обычно отвечает 404 на такой." ;;
esac
log "Проверка файла: BOT_TOKEN записан, длина $token_len, двоеточие одно."

say_step 'Перезапуск службы'
systemctl restart "$SERVICE_NAME"
# Give the long poll one round to reach Telegram before judging the result.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  sleep 1
  health=$(curl -fsS --max-time 5 "http://127.0.0.1:$(env_file_get PORT "$ENV_FILE" 2>/dev/null || echo 3000)/healthz" 2>/dev/null || true)
  case $health in
    *'"bot":"ok"'*)
      log 'Бот на связи с Telegram: команды обрабатываются.'
      exit 0
      ;;
  esac
done
case ${health:-} in
  *'"bot":"error"'*)
    warn 'Служба работает, но Telegram не принимает токен. Смотрите: journalctl -u '"$SERVICE_NAME"' -n 30 --no-pager'
    exit 1
    ;;
  *) log 'Служба перезапущена. Статус бота: journalctl -u '"$SERVICE_NAME"' -n 20' ;;
esac
