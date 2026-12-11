#!/usr/bin/env bash
# Shared helpers for deploy/install.sh, scripts/secret-santa-update.sh,
# scripts/secret-santa-backup.sh and scripts/uninstall.sh.
#
# Sourced, never executed. It expects the caller to have exported the layout
# variables it needs (APP_DIR, DATA_DIR, BACKUP_DIR, SERVICE_NAME, ...).

# --- Logging -----------------------------------------------------------------
log()  { printf '%s\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31mОшибка: %s\033[0m\n' "$*" >&2; exit 1; }
say_step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

# Best-effort Telegram message to the administrator (optional).
# Requires TELEGRAM_ADMIN_CHAT_ID in the environment file.
notify_admin() {
  local text=$1 requested_chat=${2:-} token='' chat=''
  [ -r "${ENV_FILE:-/nonexistent}" ] || return 0
  token=$(env_file_get BOT_TOKEN "$ENV_FILE" || true)
  chat=${requested_chat:-$(env_file_get TELEGRAM_ADMIN_CHAT_ID "$ENV_FILE" || true)}
  [ -n "$token" ] && [ -n "$chat" ] || return 0
  printf '%s' "$text" | curl -fsS -m 10 -o /dev/null \
    -X POST "https://api.telegram.org/bot${token}/sendMessage" \
    --data-urlencode "chat_id=${chat}" \
    --data-urlencode "disable_web_page_preview=true" \
    --data-urlencode "text@-" >/dev/null 2>&1 || true
}

# --- Environment files -------------------------------------------------------
# env_file_get KEY FILE — read a single value without sourcing user input.
env_file_get() {
  local key=$1 file=$2 line value
  [ -r "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      "$key="*)
        value=${line#"$key="}
        value=${value%$'\r'}                       # tolerate CRLF files
        case $value in
          \"*\") value=${value#\"} ; value=${value%\"} ;;   # strip one pair of quotes
          \'*\') value=${value#\'} ; value=${value%\'} ;;
        esac
        printf '%s\n' "$value"
        return 0
        ;;
    esac
  done < "$file"
  return 1
}

# read_state FILE — source a KEY=VALUE state file written by the installer.
read_state() {
  local file=$1
  [ -r "$file" ] || die "State file $file not found. Run deploy/install.sh first."
  # shellcheck disable=SC1090
  . "$file"
}

# --- Mutex -------------------------------------------------------------------
# Serialize install/update/backup so two runs can never interleave.
# The descriptor stays open for the lifetime of the script. Callers that start
# long-running processes must pass 9>&- to avoid handing the lock to a child.
acquire_lock() {
  local lock=${1:-/run/secret-santa.lock}
  exec 9>"$lock"
  # The unprivileged bot checks this lock read-only before restarting.
  chmod a+r "$lock"
  flock -n 9 || die "Another Secret Santa task is already running ($lock)."
}

# --- Network helpers ---------------------------------------------------------
# A hostname that resolves to at least one address is good enough to try.
resolvable_by_public_dns() {
  local host=$1
  getent ahosts "$host" >/dev/null 2>&1 && return 0
  return 1
}

ip_is_private() {
  case $1 in
    10.*|192.168.*|127.*|169.254.*|0.0.0.0|::1|fc??:*|fd??:*|fe80:*) return 0 ;;
    172.1[6-9].*|172.2[0-9].*|172.3[01].*) return 0 ;;
  esac
  return 1
}

dns_matches_ip() {
  local host=$1 expected=$2 addr
  # Bash builtins only: awk is not guaranteed on a minimal image.
  local line
  while read -r addr _; do
    [ "$addr" = "$expected" ] && return 0
  done < <(getent ahosts "$host" 2>/dev/null)
  return 1
}

email_valid() { [[ $1 =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]; }

# wait_health URL TIMEOUT_SECONDS
wait_health() {
  local url=$1 timeout=${2:-30} i
  case $timeout in ''|*[!0-9]*) timeout=30 ;; esac
  for ((i = 0; i < timeout; i++)); do
    if curl -fsS -m 3 -o /dev/null "$url" 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}

# --- TLS ---------------------------------------------------------------------
# obtain_certificate standalone|webroot — issue a Let's Encrypt certificate.
obtain_certificate() {
  local mode=$1 email_args=(--register-unsafely-without-email) extra=()
  if [ -n "${ACME_EMAIL:-}" ]; then
    email_valid "$ACME_EMAIL" || die "--email is not a valid address: $ACME_EMAIL"
    email_args=(--email "$ACME_EMAIL")
  fi
  if ! command -v certbot >/dev/null; then
    log 'Устанавливаю certbot...'
    if command -v apt-get >/dev/null; then
      apt-get install -y -qq --no-install-recommends certbot
    elif command -v dnf >/dev/null; then
      dnf install -y -q certbot
    else
      die 'certbot is not available and could not be installed automatically.'
    fi
  fi
  if [ "$mode" = webroot ]; then
    extra=(--webroot -w "${WEBROOT:-/var/www/letsencrypt}")
  else
    extra=(--standalone)
  fi
  log "Запрашиваю сертификат Let's Encrypt для $DOMAIN ($mode)..."
  certbot certonly --non-interactive --agree-tos --preferred-challenges http \
    "${email_args[@]}" "${extra[@]}" -d "$DOMAIN" || die \
    "Certbot failed. Check DNS for $DOMAIN and that port 80 is reachable. See docs/TROUBLESHOOTING.md"
  # Reload nginx after every successful renewal.
  install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
  cat > /etc/letsencrypt/renewal-hooks/deploy/secret-santa-nginx.sh <<'HOOK'
#!/bin/sh
systemctl reload nginx 2>/dev/null || true
HOOK
  chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/secret-santa-nginx.sh
}

# render_nginx_config DOMAIN UPSTREAM TLS_MODE CERT KEY
# Writes sites-available/secret-santa (+ secret-santa-http for TLS) and links it.
# NGINX_DIR redirects the output, which the repository tests use for dry runs.
render_nginx_config() {
  local domain=$1 upstream=$2 tls=$3 cert=$4 key=$5
  local tpl=${TEMPLATE_DIR:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/nginx" && pwd)}
  local avail=${NGINX_DIR:-/etc/nginx}/sites-available
  local enabled=${NGINX_DIR:-/etc/nginx}/sites-enabled
  [ -f "$tpl/tls.conf" ] || die "nginx templates not found in $tpl"
  install -d -m 0755 "$avail" "$enabled"

  # nginx changed its HTTP/2 syntax in 1.25.1. Detect the installed version so
  # that both Debian 12 (1.22) and newer releases accept the generated file.
  local http2_listen='' http2_directive=''
  local nginx_version=''
  if command -v nginx >/dev/null 2>&1; then
    nginx_version=$(nginx -v 2>&1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)
  fi
  # Compare major/minor/minor as integers without awk.
  local v_major=0 v_minor=0 v_patch=0
  if [ -n "$nginx_version" ]; then
    IFS=. read -r v_major v_minor v_patch <<< "$nginx_version"
  fi
  if [ "$((v_major * 10000 + v_minor * 100 + v_patch))" -ge 12501 ] 2>/dev/null; then
    http2_directive='    http2 on;'
  else
    http2_listen=' http2'
  fi

  _escape() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }
  _render() { # template output
    sed -e "s|@HTTP2_LISTEN@|$http2_listen|g" \
        -e "s|@HTTP2_DIRECTIVE@|$http2_directive|g" \
        -e "s|@DOMAIN@|$(_escape "$domain")|g" \
        -e "s|@UPSTREAM@|$(_escape "$upstream")|g" \
        -e "s|@CERT@|$(_escape "$cert")|g" \
        -e "s|@KEY@|$(_escape "$key")|g" \
        -e "s|@ACME_ROOT@|$(_escape "${WEBROOT:-/var/www/letsencrypt}")|g" \
        "$1" > "$2"
  }

  rm -f "$enabled/secret-santa" "$enabled/secret-santa-http" \
        "$avail/secret-santa" "$avail/secret-santa-http"
  if [ "$tls" = none ]; then
    _render "$tpl/http-only.conf" "$avail/secret-santa"
    ln -sfn "$avail/secret-santa" "$enabled/secret-santa"
  else
    _render "$tpl/tls.conf" "$avail/secret-santa"
    _render "$tpl/acme-http.conf" "$avail/secret-santa-http"
    ln -sfn "$avail/secret-santa" "$enabled/secret-santa"
    ln -sfn "$avail/secret-santa-http" "$enabled/secret-santa-http"
  fi
  # The stock Debian welcome page would otherwise be the default server.
  rm -f "${NGINX_DIR:-/etc/nginx}/sites-enabled/default"
}

# Build (but do not start) the port-80 server needed for ACME HTTP-01.
ensure_nginx_http_for_acme() {
  local tpl=${TEMPLATE_DIR:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/nginx" && pwd)}
  local avail=/etc/nginx/sites-available enabled=/etc/nginx/sites-enabled
  local esc_domain esc_root
  esc_domain=$(printf '%s' "$DOMAIN" | sed -e 's/[\\&|]/\\&/g')
  esc_root=$(printf '%s' "$WEBROOT" | sed -e 's/[\\&|]/\\&/g')
  sed -e "s|@DOMAIN@|$esc_domain|g" -e "s|@ACME_ROOT@|$esc_root|g" \
    "$tpl/acme-http.conf" > "$avail/secret-santa-http"
  ln -sfn "$avail/secret-santa-http" "$enabled/secret-santa-http"
  nginx -t || die 'nginx configuration test failed before ACME.'
  systemctl enable --now nginx
  systemctl reload nginx
}

reload_or_start_nginx() {
  if systemctl is-active --quiet nginx; then systemctl reload nginx; else systemctl start nginx; fi
}

# --- Git deployment ----------------------------------------------------------
# Point APP_DIR at the Git repository so that self-updates can run from it.
# setup_deploy_key — create an SSH deploy key when origin uses SSH, and point
# the update unit at it. HTTPS remotes need no key (public repo) or a token
# supplied through a Git credential helper.
setup_deploy_key() {
  local origin unit=/etc/systemd/system/secret-santa-update.service
  [ -d "$APP_DIR/.git" ] || return 0
  origin=$(git -C "$APP_DIR" remote get-url origin 2>/dev/null || true)
  case $origin in
    ssh://*|git@*|git+ssh://*) ;;
    *) return 0 ;;
  esac
  if [ ! -f "$STATE_DIR/deploy_key" ]; then
    if ! command -v ssh-keygen >/dev/null; then
      warn "origin uses SSH ($origin) but ssh-keygen is missing. Install openssh-client."
      return 0
    fi
    log 'Создаю SSH-ключ для автообновления...'
    ssh-keygen -q -t ed25519 -N '' -C "secret-santa@$(hostname)" -f "$STATE_DIR/deploy_key"
    chmod 0600 "$STATE_DIR/deploy_key"
    chmod 0644 "$STATE_DIR/deploy_key.pub"
  fi
  if [ -f "$unit" ]; then
    sed -i "s#^Environment=\"GIT_SSH_COMMAND=ssh #Environment=\"GIT_SSH_COMMAND=ssh -i $STATE_DIR/deploy_key #" "$unit"
  fi
  log ''
  log 'Добавьте этот публичный ключ как Deploy Key (read-only) в настройках репозитория:'
  log ''
  log "  $(cat "$STATE_DIR/deploy_key.pub")"
  log ''
  log '  GitHub → репозиторий → Settings → Deploy keys → Add deploy key'
}

# write_state_file — record the layout for update/backup/uninstall scripts.
write_state_file() {
  {
    printf '# Generated by deploy/install.sh. Consumed by the secret-santa-* scripts.\n'
    printf 'APP_DIR=%q\n' "$APP_DIR"
    printf 'DATA_DIR=%q\n' "$DATA_DIR"
    printf 'BACKUP_DIR=%q\n' "$BACKUP_DIR"
    printf 'ENV_FILE=%q\n' "$ENV_FILE"
    printf 'STATE_DIR=%q\n' "$STATE_DIR"
    printf 'SERVICE_NAME=%q\n' "$SERVICE_NAME"
    printf 'SERVICE_USER=%q\n' "$SERVICE_USER"
    printf 'APP_PORT=%q\n' "$APP_PORT"
    printf 'DOMAIN=%q\n' "$DOMAIN"
    printf 'TLS_MODE=%q\n' "$TLS_MODE"
    printf 'BRANCH=%q\n' "${BRANCH:-main}"
    printf 'BACKUP_RETAIN=%q\n' "${BACKUP_RETAIN:-30}"
    printf 'WEBROOT=%q\n' "${WEBROOT:-/var/www/letsencrypt}"
  } > "$STATE_FILE"
  chmod 0600 "$STATE_FILE"
  chown root:root "$STATE_FILE"
}

# pick_free_port — prints a TCP port nothing is listening on, preferring a
# random one in the ephemeral range so two installs do not fight over 3000.
# A random port also keeps the loopback-only service out of port scanners.
pick_free_port() {
  local candidate tries=0
  while [ "$tries" -lt 40 ]; do
    # $RANDOM is 15 bits; combine two draws for the 20000-30000 window.
    candidate=$(( (RANDOM * 32768 + RANDOM) % 10001 + 20000 ))
    if port_is_free "$candidate"; then
      printf '%s' "$candidate"
      return 0
    fi
    tries=$((tries + 1))
  done
  return 1
}

# port_is_free PORT — true when nothing holds the port on loopback.
port_is_free() {
  local port=$1
  if command -v ss >/dev/null 2>&1; then
    [ -z "$(ss -Hltn "sport = :$port" 2>/dev/null)" ]
    return
  fi
  if command -v netstat >/dev/null 2>&1; then
    ! netstat -ltn 2>/dev/null | grep -qE "[:.]$port[[:space:]]"
    return
  fi
  # No way to probe: let the service fail loudly instead of guessing.
  return 0
}

# open_firewall_ports — allow 80/443 through ufw when it is the active firewall.
# The app itself only listens on loopback, so no application port is exposed.
open_firewall_ports() {
  command -v ufw >/dev/null 2>&1 || return 0
  if ! ufw status 2>/dev/null | grep -q '^Status: active'; then
    return 0
  fi
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  log 'UFW: порты 80 и 443 открыты.'
  return 0
}

# telegram_token_state TOKEN — prints ok, unauthorized, network or invalid.
# A wrong token used to surface only as a silent bot: the site came up, the
# unit stayed green, and nothing answered in Telegram.
telegram_token_state() {
  local token=$1 out code
  case $token in
    *:*) ;;
    *) printf 'invalid'; return 0 ;;
  esac
  # One request, no -f: the HTTP status distinguishes a rejected token from a
  # dead network, and the body is not needed.
  out=$(curl -sS --max-time 15 -w 'HTTPSTATUS:%{http_code}' \
    "https://api.telegram.org/bot$token/getMe" 2>&1) || true
  code=${out##*HTTPSTATUS:}
  case $code in
    200) printf 'ok' ;;
    401|404) printf 'unauthorized' ;;
    *[!0-9]*) printf 'network' ;;
    *) printf 'network' ;;
  esac
}
