#!/usr/bin/env bash
#
# Secret Santa uninstaller.
#
# Stops and removes the systemd units, the helper scripts, the system user and
# the nginx site. The database and the backups are KEPT unless --purge is given,
# because they cannot be recreated.
#
#   sudo ./deploy/uninstall.sh            # remove the installation, keep data
#   sudo ./deploy/uninstall.sh --purge    # also delete database, backups, cert
#   sudo ./deploy/uninstall.sh --dry-run  # show what would be removed

set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/lib.sh
. "$SCRIPT_DIR/lib.sh"

SERVICE_NAME=secret-santa
STATE_FILE=${SANTA_STATE_FILE:-/etc/secret-santa/install.conf}
PURGE=0
DRY_RUN=0
for arg in "$@"; do
  case $arg in
    --purge)   PURGE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $arg" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die 'Run as root: sudo ./deploy/uninstall.sh'
run() { if [ "$DRY_RUN" = 1 ]; then log "[dry-run] $*"; else "$@"; fi; }

APP_DIR=/opt/secret-santa/app
DATA_DIR=/opt/secret-santa/data
BACKUP_DIR=/var/backups/secret-santa
SERVICE_USER=secret-santa
DOMAIN=''
if [ -r "$STATE_FILE" ]; then
  read_state "$STATE_FILE" || true
fi

say_step 'Остановка служб'
run systemctl disable --now secret-santa-update.path secret-santa-update.timer secret-santa-backup.timer 2>/dev/null || true
run systemctl disable --now "$SERVICE_NAME".service 2>/dev/null || true
for unit in secret-santa.service secret-santa-update.service secret-santa-update.timer secret-santa-update.path \
            secret-santa-backup.service secret-santa-backup.timer; do
  run rm -f "/etc/systemd/system/$unit"
done
if [ "$DRY_RUN" = 0 ]; then systemctl daemon-reload; fi

say_step 'Удаление nginx-сайта'
for name in secret-santa secret-santa-http; do
  run rm -f "/etc/nginx/sites-enabled/$name" "/etc/nginx/sites-available/$name"
done
if [ "$DRY_RUN" = 0 ] && command -v nginx >/dev/null; then
  nginx -t >/dev/null 2>&1 && systemctl reload nginx || warn 'nginx -t failed after removal; check /etc/nginx.'
fi

say_step 'Удаление файлов'
run rm -f /usr/local/bin/secret-santa-update /usr/local/bin/secret-santa-backup
run rm -rf /usr/local/lib/secret-santa

if [ "$PURGE" = 1 ]; then
  log 'Ключ --purge: удаляю базу данных, резервные копии и сертификат.'
  run rm -rf "$DATA_DIR" "$BACKUP_DIR"
  if [ -n "$DOMAIN" ] && command -v certbot >/dev/null; then
    run certbot delete --non-interactive --cert-name "$DOMAIN" || true
    run rm -f /etc/letsencrypt/renewal-hooks/deploy/secret-santa-nginx.sh
  fi
  run rm -rf /opt/secret-santa /etc/secret-santa
  if id "$SERVICE_USER" >/dev/null 2>&1; then
    run userdel "$SERVICE_USER"
  fi
else
  log 'Данные сохранены:'
  log "  база:       $DATA_DIR"
  log "  бэкапы:     $BACKUP_DIR"
  log "  настройки:  /etc/secret-santa"
  log 'Удалить всё: sudo ./deploy/uninstall.sh --purge'
fi

log ''
log 'Готово. Не забудьте отключить Mini App в @BotFather, если бот больше не нужен.'
