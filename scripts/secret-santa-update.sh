#!/usr/bin/env bash
#
# Secret Santa automatic update from Git.
#
# Installed as /usr/local/bin/secret-santa-update and started every 15 minutes
# by secret-santa-update.timer. The deployed directory /opt/secret-santa/app is
# a Git checkout, so an update is: fetch, back up the database, check out the new
# commit, restart, verify /healthz, and roll back on any failure.
#
#   sudo secret-santa-update             # update if the remote has new commits
#   sudo secret-santa-update --dry-run   # show what would happen
#   sudo secret-santa-update --force     # reinstall the current commit anyway
#
# See docs/AUTO-UPDATE.md.

set -Eeuo pipefail

BIN_DIR=$(cd -- "$(dirname -- "$0")" && pwd)
LIB=${SANTA_LIB:-/usr/local/lib/secret-santa/lib.sh}
if [ ! -f "$LIB" ]; then
  for candidate in "$BIN_DIR/../deploy/lib.sh" "$BIN_DIR/../lib/secret-santa/lib.sh"; do
    [ -f "$candidate" ] && { LIB=$(cd -- "$(dirname -- "$candidate")" && pwd)/$(basename -- "$candidate"); break; }
  done
fi
# shellcheck source=deploy/lib.sh
. "$LIB"

DRY_RUN=0
FORCE=0
for arg in "$@"; do
  case $arg in
    --dry-run) DRY_RUN=1 ;;
    --force)   FORCE=1 ;;
    -h|--help)
      sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) die "Unknown option: $arg" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die 'Run as root: sudo secret-santa-update'

STATE_FILE=${SANTA_STATE_FILE:-/etc/secret-santa/install.conf}
read_state "$STATE_FILE"
: "${APP_DIR:?APP_DIR is missing in $STATE_FILE}" "${DATA_DIR:?}" "${ENV_FILE:?}" "${SERVICE_NAME:?}"
BRANCH=${BRANCH:-main}
APP_PORT=${APP_PORT:-3000}
TLS_MODE=${TLS_MODE:-auto}

[ -d "$APP_DIR/.git" ] || die "$APP_DIR is not a Git checkout. Re-run deploy/install.sh."
cd "$APP_DIR"

# Serialize with install.sh and backup so two runs never overlap. If the timer
# fires while the previous run is still busy, exiting 0 keeps the unit green.
if [ "$DRY_RUN" = 0 ]; then
  acquire_lock /run/secret-santa.lock
fi

# Consume a request only after holding the lock: a competing run must leave it
# for the next timer invocation instead of silently dropping it.
REQUESTED=0
REQUEST_CHAT=''
if [ "$DRY_RUN" = 0 ] && [ -f "$DATA_DIR/.update-request" ]; then
  REQUESTED=1
  # The marker is writable by the bot. Only a numeric ID in the configured
  # allowlist may receive an update result; never trust its contents directly.
  if [ ! -L "$DATA_DIR/.update-request" ]; then
    candidate=$(head -c 24 -- "$DATA_DIR/.update-request" || true)
    admins=$(env_file_get TELEGRAM_ADMIN_IDS "$ENV_FILE" || env_file_get TELEGRAM_ADMIN_CHAT_ID "$ENV_FILE" || true)
    admins=${admins//[[:space:]]/}
    if [[ "$candidate" =~ ^[0-9]+$ ]] && [[ ",$admins," == *",$candidate,"* ]]; then
      REQUEST_CHAT=$candidate
    fi
  fi
  rm -f -- "$DATA_DIR/.update-request"
fi

# --- Fetch -------------------------------------------------------------------
say_step 'Получение изменений из Git'
if [ "$DRY_RUN" = 1 ]; then
  log "[dry-run] git -C $APP_DIR fetch origin $BRANCH"
else
  if ! GIT_TERMINAL_PROMPT=0 git fetch --quiet --prune origin "$BRANCH"; then
    warn 'git fetch failed (network or credentials); will retry on the next timer run.'
    [ "$REQUESTED" = 0 ] || notify_admin '⚠️ Secret Santa: не удалось получить обновления.' "$REQUEST_CHAT"
    exit 0
  fi
fi

target=$(git rev-parse --verify --quiet "origin/$BRANCH" || true)
[ -n "$target" ] || die "Remote branch origin/$BRANCH not found."
previous=$(git rev-parse HEAD)
short_previous=$(git rev-parse --short "$previous")
short_target=$(git rev-parse --short "$target")

if [ "$target" = "$previous" ] && [ "$FORCE" = 0 ]; then
  log "Уже установлена последняя версия ($short_previous)."
  [ "$REQUESTED" = 0 ] || notify_admin "✅ Secret Santa: уже установлена последняя версия ($short_previous)." "$REQUEST_CHAT"
  exit 0
fi

say_step "Обновление $short_previous → $short_target"
git --no-pager log --oneline "$previous..$target" | sed 's/^/    /'

if [ "$DRY_RUN" = 1 ]; then
  log '[dry-run] Дальше: бэкап базы, git checkout, перезапуск и проверка /healthz.'
  exit 0
fi

# --- Safety checks ------------------------------------------------------------
# Refuse to discard hand edits in the deployment directory instead of silently
# throwing them away: someone may have applied an emergency hotfix there.
if ! git diff --quiet || ! git diff --cached --quiet; then
  die "Local modifications in $APP_DIR. Inspect: git -C $APP_DIR status"
fi
# Node.js 24 is required by node:sqlite; a downgraded runtime must not be deployed.
# The timer runs with systemd's PATH, which on Debian 12 resolves to Node 20
# (/usr/bin/node) — that runtime has no node:sqlite. Prefer the interpreter the
# installed unit already points at, then PATH, and only accept Node 24+.
node_of() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
NODE_BIN=
unit=/etc/systemd/system/"$SERVICE_NAME".service
if [ -f "$unit" ]; then
  unit_node=$(sed -n 's/^ExecStart=\([^ ]*\) .*/\1/p' "$unit" | head -1)
  if [ -n "$unit_node" ] && [ -x "$unit_node" ] && [ "$(node_of "$unit_node")" -ge 24 ]; then
    NODE_BIN=$unit_node
  fi
fi
if [ -z "$NODE_BIN" ] && command -v node >/dev/null 2>&1 && [ "$(node_of node)" -ge 24 ]; then
  NODE_BIN=$(command -v node)
fi
[ -n "$NODE_BIN" ] || die "Node.js 24+ required, found $(node --version 2>/dev/null || echo 'none'). Install it and re-run."
NODE_BIN=$(readlink -f "$NODE_BIN" 2>/dev/null || printf '%s' "$NODE_BIN")

restart_and_verify() {
  # 9>&- keeps the lock file descriptor out of the restarted service, so a
  # long-running process can never keep the update lock held.
  systemctl restart "$SERVICE_NAME" 9>&-
  wait_health "http://127.0.0.1:$APP_PORT/healthz" 30
}

ROLLING_BACK=0
ROLLED_BACK=0
# Called from the ERR trap, which carries the failing status in $?.
rollback() {
    # shellcheck disable=SC2319  # $? is the status of the command that failed
  local code=${1:-$?}
  [ "$code" -ne 0 ] || code=1
  [ "$ROLLING_BACK" = 0 ] || exit "$code"
  ROLLING_BACK=1
  trap - ERR EXIT
  ROLLED_BACK=1
  warn "Обновление не удалось (код $code). Откат на $short_previous."
  git checkout --quiet --detach "$previous" || true
  if restart_and_verify; then
    warn "Прежняя версия $short_previous снова работает."
  else
    warn "Служба не отвечает и после отката. journalctl -u $SERVICE_NAME -n 100 --no-pager"
  fi
  notify_admin "⚠️ Secret Santa: обновление до $short_target не удалось, выполнен откат на $short_previous." "$REQUEST_CHAT"
  exit "$code"
}
# ERR covers normal command failures. The EXIT handler additionally catches
# die() calls, which terminate with a plain exit and would otherwise skip the
# rollback. ROLLED_BACK marks the one run that must not roll back.
trap rollback ERR
on_exit() {
  local code=$?
  if [ "$code" -ne 0 ] && [ "$ROLLED_BACK" = 0 ]; then rollback; fi
}
trap on_exit EXIT
# fail CODE MESSAGE — like die(), but with an explicit non-zero status.
fail() { local code=$1; shift; warn "$*"; exit "$code"; }

say_step 'Резервная копия базы перед обновлением'
# Installed layout: the helper lives next to this script in /usr/local/bin.
# Checkout layout (tests, manual runs): scripts/secret-santa-backup.sh.
backup_helper=$BIN_DIR/secret-santa-backup
[ -x "$backup_helper" ] || backup_helper=$BIN_DIR/secret-santa-backup.sh
[ -x "$backup_helper" ] || die "Backup helper not found next to $0."
"$backup_helper" >/dev/null || die 'Backup failed; aborting the update.'

say_step 'Переключение кода'
# A stale untracked file (someone copied a release by hand, or the installer
# left the tree uncommitted) makes `git checkout` refuse to move with
# "untracked working tree files would be overwritten". Such files are not part
# of any release, so they are removed first; everything tracked is untouched.
untracked=$(git -C "$APP_DIR" clean -nd 2>/dev/null || true)
if [ -n "$untracked" ]; then
  log 'Удаляю посторонние файлы, мешающие обновлению:'
  printf '%s\n' "$untracked"
  git -C "$APP_DIR" clean -fdq || die 'Не удалось убрать посторонние файлы в $APP_DIR.'
fi
git checkout --quiet --detach "$target"

# Release metadata is refreshed on every update (helper scripts, units, nginx
# templates), so a new release can fix its own deployment plumbing.
install -d -m 0755 /usr/local/lib/secret-santa
install -m 0644 -o root -g root "$APP_DIR/deploy/lib.sh" /usr/local/lib/secret-santa/lib.sh 2>/dev/null || true
install -m 0644 -o root -g root "$APP_DIR/scripts/db-snapshot.mjs" /usr/local/lib/secret-santa/db-snapshot.mjs 2>/dev/null || true
for helper in "$APP_DIR"/scripts/secret-santa-update.sh "$APP_DIR"/scripts/secret-santa-backup.sh \
              "$APP_DIR"/scripts/secret-santa-token.sh; do
  [ -f "$helper" ] || continue
  install -m 0755 -o root -g root "$helper" "/usr/local/bin/$(basename "$helper" .sh)"
done
for unit in "$APP_DIR"/deploy/systemd/*.service "$APP_DIR"/deploy/systemd/*.timer "$APP_DIR"/deploy/systemd/*.path; do
  [ -f "$unit" ] || continue
  install -m 0644 -o root -g root "$unit" "/etc/systemd/system/$(basename "$unit")"
done
sed -i \
  -e "s#^User=.*#User=$(env_file_get SERVICE_USER "$STATE_FILE" 2>/dev/null || id -un "${SERVICE_NAME//-/_}" 2>/dev/null || echo secret-santa)#" \
  -e "s#^EnvironmentFile=.*#EnvironmentFile=$ENV_FILE#" \
  -e "s#^ReadWritePaths=.*#ReadWritePaths=$DATA_DIR#" \
  -e "s#^WorkingDirectory=.*#WorkingDirectory=$APP_DIR#" \
  -e "s#^ExecStart=.*#ExecStart=$NODE_BIN server/index.mjs#" \
  /etc/systemd/system/"$SERVICE_NAME".service
sed -i "s#<DATA_DIR>#$DATA_DIR#g" /etc/systemd/system/secret-santa-update.{path,service}
systemctl daemon-reload
systemctl enable --now secret-santa-update.path

say_step 'Перезапуск и проверка'
if ! restart_and_verify; then
  # Pass the exit code explicitly: die() below would otherwise report 0.
  fail 1 "Новая версия не отвечает на /healthz. Смотрите: journalctl -u $SERVICE_NAME -n 100 --no-pager"
fi

# --- Redeploy nginx only if the template output changed -----------------------
refresh_nginx() {
  command -v nginx >/dev/null || return 0
  [ -d /etc/nginx/sites-available ] || return 0
  [ -f "$APP_DIR/deploy/nginx/tls.conf" ] || return 0
  local domain=${DOMAIN:-} tmp current=/etc/nginx/sites-available/secret-santa
  [ -n "$domain" ] || return 0
  local cert=/etc/letsencrypt/live/$domain/fullchain.pem key=/etc/letsencrypt/live/$domain/privkey.pem
  tmp=$(mktemp)
  if [ "$TLS_MODE" = none ]; then
    TEMPLATE_DIR=$APP_DIR/deploy/nginx render_nginx_config "$domain" "127.0.0.1:$APP_PORT" none '' '' >/dev/null
    rm -f "$tmp"; return 0
  fi
  [ -f "$cert" ] || return 0
  # Render to a scratch copy first: the live config must never be left invalid.
  cp "$current" "$tmp" 2>/dev/null || : > "$tmp"
  sed -e "s|@DOMAIN@|${domain//|/\\|}|g" \
      -e "s|@UPSTREAM@|127.0.0.1:$APP_PORT|g" \
      -e "s|@CERT@|${cert//|/\\|}|g" \
      -e "s|@KEY@|${key//|/\\|}|g" \
      -e "s|@ACME_ROOT@|${WEBROOT:-/var/www/letsencrypt}|g" \
      "$APP_DIR/deploy/nginx/tls.conf" > "$tmp.rendered"
  if cmp -s "$tmp.rendered" "$current"; then
    rm -f "$tmp" "$tmp.rendered"
    return 0
  fi
  if cp "$tmp.rendered" "$current" && nginx -t >/dev/null 2>&1; then
    systemctl reload nginx
    log 'nginx перезагружен с конфигурацией из новой версии.'
  else
    warn 'nginx -t отклонил новую конфигурацию, оставляю прежнюю. Проверьте вручную.'
    [ -f "$tmp" ] && cp "$tmp" "$current"
  fi
  rm -f "$tmp" "$tmp.rendered"
}
refresh_nginx || warn 'Не удалось обновить конфигурацию nginx.'

trap - ERR
log ''
log "Обновление завершено: $short_previous → $short_target"
notify_admin "✅ Secret Santa обновлён: $short_previous → $short_target" "$REQUEST_CHAT"
