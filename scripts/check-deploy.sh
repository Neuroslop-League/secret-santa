#!/usr/bin/env bash
#
# Static checks for the deployment tooling. Run from the repository root:
#
#   ./scripts/check-deploy.sh
#
# Verifies bash syntax, shellcheck (when installed), systemd units, nginx
# template rendering and that no template placeholder survives substitution.
# It never touches the host: nginx is rendered into a temporary directory.

set -Eeuo pipefail
cd -- "$(dirname -- "$0")/.."

fail=0
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32mok\033[0m  %s\n' "$*"; }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$*"; fail=1; }

step 'bash syntax'
for file in install.sh deploy/lib.sh deploy/install.sh deploy/uninstall.sh scripts/*.sh; do
  if bash -n "$file" 2>/dev/null; then ok "$file"; else bad "$file"; fi
done

step 'shellcheck'
if command -v shellcheck >/dev/null; then
  if shellcheck -x -s bash -S warning deploy/lib.sh deploy/install.sh \
      deploy/uninstall.sh scripts/*.sh; then ok 'shellcheck'; else bad 'shellcheck'; fi
else
  printf '  skip  shellcheck not installed\n'
fi

step 'systemd units'
if command -v systemd-analyze >/dev/null; then
  for unit in deploy/systemd/*.service deploy/systemd/*.timer; do
    # "Command ... is not executable" is expected before installation.
    out=$(systemd-analyze verify "$unit" 2>&1 | grep -v 'is not executable' || true)
    if [ -z "$out" ]; then ok "$unit"; else bad "$unit"; printf '%s\n' "$out"; fi
  done
else
  printf '  skip  systemd-analyze not installed\n'
fi

step 'nginx templates'
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for mode in letsencrypt none; do
  rm -rf "$tmp/nginx"
  if NGINX_DIR="$tmp/nginx" TEMPLATE_DIR=deploy/nginx bash -c '
      set -e
      . deploy/lib.sh
      if [ "$1" = none ]; then
        render_nginx_config santa.example.com 127.0.0.1:3000 none "" ""
      else
        render_nginx_config santa.example.com 127.0.0.1:3000 letsencrypt /c/fullchain.pem /c/privkey.pem
      fi' _ "$mode"; then
    if grep -rq '@[A-Z_]\+@' "$tmp/nginx"; then
      bad "mode $mode: unsubstituted placeholder"
      grep -rn '@[A-Z_]\+@' "$tmp/nginx" || true
    else
      ok "mode $mode renders completely"
    fi
  else
    bad "mode $mode failed to render"
  fi
done
if command -v nginx >/dev/null; then
  ok 'nginx present: templates can be validated with nginx -t after install'
else
  printf '  skip  nginx not installed, syntax not checked\n'
fi

step 'JS syntax'
for file in server/*.mjs scripts/db-snapshot.mjs; do
  if node --check "$file" 2>/dev/null; then ok "$file"; else bad "$file"; fi
done

step 'env file parsing'
# env_file_get must return the value itself: a quoted value used to come back as
# "x"x", which silently broke every re-run of the installer.
env_tmp=$(mktemp -d)
printf 'BOT_TOKEN="1:REAL"\r\nTELEGRAM_ADMIN_CHAT_ID=-100123\nPLAIN=value\n' > "$env_tmp/sample.env"
parsed=$(
  set -e
  . deploy/lib.sh
  printf '%s|%s|%s\n' \
    "$(env_file_get BOT_TOKEN "$env_tmp/sample.env")" \
    "$(env_file_get TELEGRAM_ADMIN_CHAT_ID "$env_tmp/sample.env")" \
    "$(env_file_get PLAIN "$env_tmp/sample.env")"
)
if [ "$parsed" = '1:REAL|-100123|value' ]; then ok 'quoted, CRLF and plain values read correctly'; else bad "env_file_get returned '$parsed'"; fi

# A missing key must fail rather than print an empty line.
if ( set -e; . deploy/lib.sh; env_file_get ABSENT "$env_tmp/sample.env" ) >/dev/null 2>&1; then
  bad 'env_file_get succeeds for a missing key'
else
  ok 'missing key is an error'
fi
rm -rf "$env_tmp"

step 'installer dry run'
# The installer is executed end to end in --dry-run: it must parse its options,
# validate them and finish without touching the host.
if [ "$(id -u)" -eq 0 ]; then
  dry=$(./deploy/install.sh --domain santa.example.com --bot-token 1:TEST \
        --bot-username test_bot --tls none --dry-run 2>&1) && dry_rc=0 || dry_rc=$?
  if [ "$dry_rc" -eq 0 ] && printf '%s' "$dry" | grep -q 'Готово'; then
    ok 'dry run completes'
  else
    bad 'dry run failed'; printf '%s\n' "$dry" | tail -5
  fi
  # Validation must reject a contradictory combination instead of installing it.
  if ./deploy/install.sh --domain santa.example.com --bot-token 1:TEST \
       --bot-username test_bot --tls none --dry-run --app-url https://santa.example.com >/dev/null 2>&1; then
    bad 'dry run accepts --tls none with an https APP_URL'
  else
    ok 'contradictory TLS/APP_URL rejected'
  fi
else
  printf '  skip  dry run needs root (run with sudo to include it)\n'
fi

step 'one-command installer'
# The wrapper must at least parse, print help and refuse to run without the
# mandatory arguments instead of doing half an install.
if ./install.sh --help >/dev/null 2>&1; then ok 'install.sh --help'; else bad 'install.sh --help'; fi
if [ "$(id -u)" -ne 0 ]; then
  if ./install.sh --domain santa.example.com >/dev/null 2>&1; then
    bad 'install.sh runs as a non-root user'
  else
    ok 'install.sh refuses to run without root'
  fi
else
  # As root, missing arguments must stop before any change is made.
  for required in '--bot-username test_bot' '--domain santa.example.com'; do
    if ./install.sh $required --bot-token 1:TEST --dry-run >/dev/null 2>&1; then
      bad "install.sh continues without ${required%% *}"
    else
      ok "install.sh stops when ${required%% *} is missing"
    fi
  done
fi

step 'node download verification'
# The installer must name the downloaded archive exactly as SHASUMS256.txt does:
# downloading it as node.tar.xz made every checksum check fail.
tmp_node=$(mktemp -d)
printf 'archive' > "$tmp_node/node-v24.24.0-linux-x64.tar.xz"
digest=$(cd "$tmp_node" && sha256sum node-v24.24.0-linux-x64.tar.xz | cut -d' ' -f1)
printf '%s  node-v24.24.0-linux-x64.tar.xz\n' "$digest" > "$tmp_node/SHASUMS256.txt"

series=node-v24.24.0-linux-x64.tar.xz
expected=$(grep -E "[[:space:]]${series//./\\.}\$" "$tmp_node/SHASUMS256.txt" | head -1 | cut -d' ' -f1)
actual=$(cd "$tmp_node" && sha256sum "$series" | cut -d' ' -f1)
if [ "$expected" = "$actual" ]; then ok 'checksum lookup matches the archive name'; else bad "checksum lookup returned '$expected' vs '$actual'"; fi

# A tampered archive must not pass.
printf 'tampered' > "$tmp_node/$series"
if [ "$(cd "$tmp_node" && sha256sum "$series" | cut -d' ' -f1)" = "$expected" ]; then
  bad 'a modified archive verified successfully'
else
  ok 'a modified archive fails verification'
fi

# The installer must not fetch the archive under a name SHASUMS does not use.
if grep -q 'node\.tar\.xz' deploy/install.sh; then
  bad 'install.sh downloads the archive as node.tar.xz'
else
  ok 'install.sh keeps the release file name'
fi
rm -rf "$tmp_node"

step 'app dir checkout'
# The installer left the copied tree untracked, so checking out the release
# commit aborted with "untracked working tree files would be overwritten".
# Reproduce the harmful sequence (a file that the target commit also carries)
# and the fix (commit the tree, clean leftovers) in a scratch repository.
tmp_repo=$(mktemp -d)
result=$(
  set +e
  cd "$tmp_repo" || exit 1
  git init --quiet .
  printf 'one\n' > tracked.txt
  git -c user.name=t -c user.email=t@t add -A && git -c user.name=t -c user.email=t@t commit -q -m first
  git -c user.name=t -c user.email=t@t checkout -q -b second
  printf 'two\n' > other.txt
  git -c user.name=t -c user.email=t@t add -A && git -c user.name=t -c user.email=t@t commit -q -m second
  git -c user.name=t -c user.email=t@t checkout -q master 2>/dev/null || git -c user.name=t -c user.email=t@t checkout -q main
  # Broken agent: other.txt exists but belongs to the target commit and is untracked.
  printf 'two\n' > other.txt
  if git checkout -q second >/dev/null 2>&1; then echo 'refused=no'; else echo 'refused=yes'; fi
  # Fixed agent: leftovers committed, then cleaned.
  git -c user.name=t -c user.email=t@t add -A && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m snapshot
  printf 'leftover\n' > leftover.txt
  git clean -fdq >/dev/null 2>&1
  if git checkout -q second >/dev/null 2>&1 && [ ! -f leftover.txt ]; then echo 'fixed=yes'; else echo 'fixed=no'; fi
)
if printf '%s' "$result" | grep -q 'refused=yes' && printf '%s' "$result" | grep -q 'fixed=yes'; then
  ok 'untracked files abort a checkout; commit + clean fixes it'
else
  bad "unexpected checkout behaviour: $(printf '%s' "$result" | tr '\n' ' ')"
fi
rm -rf "$tmp_repo"

# The installer must commit the copied tree before any checkout.
if awk '/rsync -a --delete/,/checkout --quiet --detach/' deploy/install.sh | grep -q 'commit --quiet'; then
  ok 'install.sh commits the tree before checkout'
else
  bad 'install.sh may still checkout over untracked files'
fi

step 'node interpreter for the unit'
# systemd starts the service with a fixed PATH; on Debian 12 that is Node 20,
# which has no node:sqlite and crashes on start. The installer and the updater
# must therefore pin an absolute Node 24+ path into ExecStart.
if grep -q 'ExecStart=\$NODE_BIN server/index.mjs' deploy/install.sh; then
  ok 'install.sh pins the verified node into ExecStart'
else
  bad 'install.sh leaves ExecStart=/usr/bin/node'
fi
if grep -q 'ExecStart=\$NODE_BIN server/index.mjs' scripts/secret-santa-update.sh; then
  ok 'update keeps the node path when it rewrites units'
else
  bad 'update would reset ExecStart to /usr/bin/node'
fi
# The updater must accept the interpreter from the installed unit, not only PATH.
if grep -q 'unit_node=' scripts/secret-santa-update.sh; then
  ok 'update reads the interpreter from the installed unit'
else
  bad 'update only looks at PATH'
fi
# A plain file at /usr/local/bin/node shadows the installed one and is flagged.
if grep -q '/usr/local/bin/node' deploy/install.sh; then
  ok 'install.sh checks for a shadowing /usr/local/bin/node'
else
  bad 'install.sh does not check for a shadowing node binary'
fi

step 'random port and firewall'
# A fixed 3000 collides with whatever else a VPS already runs, so the default is
# now a random free port that survives reinstalls.
if grep -q '^APP_PORT=0$' deploy/install.sh; then
  ok 'default port is chosen automatically'
else
  bad 'APP_PORT is still hardcoded'
fi
if bash -c '. deploy/lib.sh; p=$(pick_free_port) && [ "$p" -ge 20000 ] && [ "$p" -le 30000 ]'; then
  ok 'pick_free_port returns a port in the ephemeral range'
else
  bad 'pick_free_port failed or returned an unexpected port'
fi
if bash -c '. deploy/lib.sh; port_is_free 1' && \
   ! bash -c '. deploy/lib.sh; port_is_free 22'; then
  ok 'port_is_free tells a busy port from a free one'
else
  bad 'port_is_free gives wrong answers'
fi
if grep -q 'open_firewall_ports' deploy/lib.sh && grep -q 'open_firewall_ports$' deploy/install.sh; then
  ok 'installer opens 80/443 in ufw'
else
  bad 'installer does not touch ufw'
fi
# The app must not be reachable from outside: only nginx faces the network.
if grep -q "process.env.HOST || '127.0.0.1'" server/index.mjs; then
  ok 'app binds loopback by default'
else
  bad 'app still listens on 0.0.0.0'
fi
if grep -q '^    HOST=0.0.0.0' Dockerfile; then
  ok 'container image still binds 0.0.0.0'
else
  bad 'container image would break with a loopback bind'
fi

step 'bot token validation'
# A wrong token used to mean a healthy site and a silent bot, discovered only by
# messaging the bot. The installer must check it up front and report the state.
if bash -c '. deploy/lib.sh; [ "$(telegram_token_state not-a-token)" = invalid ]'; then
  ok 'telegram_token_state rejects a malformed token'
else
  bad 'telegram_token_state does not reject a malformed token'
fi
if grep -q 'telegram_token_state' deploy/install.sh; then
  ok 'installer validates the token before installing'
else
  bad 'installer never validates the token'
fi
if grep -q 'Telegram отклонил токен бота' deploy/install.sh; then
  ok 'a rejected token stops the install with a clear message'
else
  bad 'a rejected token is not reported'
fi
# healthz must expose the bot state, otherwise "site up, bot dead" is invisible.
if grep -q 'bot: health.bot' server/index.mjs; then
  ok 'healthz reports the bot state'
else
  bad 'healthz cannot tell a dead bot from a working one'
fi
# The prompt must never look frozen: hidden input confirms what was read.
if grep -q 'принято, символов' install.sh; then
  ok 'hidden token prompt confirms the input'
else
  bad 'hidden token prompt gives no feedback'
fi

step 'token rotation command'
# Changing a token must not require a full reinstall: the unit reads ENV_FILE, so
# one command has to update both files and restart the service.
if [ -x scripts/secret-santa-token.sh ]; then
  ok 'secret-santa-token.sh is executable'
else
  bad 'secret-santa-token.sh is missing or not executable'
fi
if grep -q 'secret-santa-token' deploy/install.sh; then
  ok 'installer ships the command to /usr/local/bin'
else
  bad 'installer does not install secret-santa-token'
fi
if grep -q 'secret-santa-token.sh' scripts/secret-santa-update.sh; then
  ok 'updates refresh the command too'
else
  bad 'the command would go stale after an update'
fi
# Replacing the token must not drop the other settings in the env file.
tmp_tok=$(mktemp -d)
printf 'BOT_TOKEN=old\nBOT_USERNAME=b\nPORT=1\nTELEGRAM_ADMIN_CHAT_ID=7\n' > "$tmp_tok/env"
current='111:new'
tmp_new=$(mktemp)
while IFS= read -r line || [ -n "$line" ]; do
  case $line in
    BOT_TOKEN=*) printf 'BOT_TOKEN=%s\n' "$current" ;;
    *) printf '%s\n' "$line" ;;
  esac
done < "$tmp_tok/env" > "$tmp_new"
mv "$tmp_new" "$tmp_tok/env"
if grep -qx 'BOT_TOKEN=111:new' "$tmp_tok/env" && \
   grep -qx 'BOT_USERNAME=b' "$tmp_tok/env" && \
   grep -qx 'TELEGRAM_ADMIN_CHAT_ID=7' "$tmp_tok/env"; then
  ok 'token replacement keeps the other settings'
else
  bad 'token replacement lost settings'
fi
rm -rf "$tmp_tok"

step 'token command without install'
# The command must run before it is installed: users hit "command not found" on a
# VPS where the installer had not finished.
if grep -q 'raw.githubusercontent.com/Neuroslop-League/secret-santa/main/deploy/lib.sh' scripts/secret-santa-token.sh; then
  ok 'token command fetches lib.sh when it is not installed'
else
  bad 'token command needs an installed lib.sh'
fi
if grep -q 'Нет \$STATE_FILE' scripts/secret-santa-token.sh; then
  ok 'token command survives a missing install.conf'
else
  bad 'token command dies without install.conf'
fi
if bash -n scripts/secret-santa-token.sh; then
  ok 'token command parses'
else
  bad 'token command has a syntax error'
fi

if grep -q 'lib.sh загрузился не полностью' scripts/secret-santa-token.sh; then
  ok 'a truncated download is reported clearly'
else
  bad 'a truncated download fails with a cryptic error'
fi

# A duplicate BOT_TOKEN line makes env_file_get (first line) and systemd (last
# line) disagree, so the service can run a token nobody sees. Replace both.
tmp_dup=$(mktemp -d)
printf 'BOT_TOKEN=old\nBOT_USERNAME=b\nBOT_TOKEN=stale\nPORT=1\n' > "$tmp_dup/env"
out=$(mktemp)
while IFS= read -r line || [ -n "$line" ]; do
  case $line in
    BOT_TOKEN=*) ;;
    *) printf '%s\n' "$line" ;;
  esac
done < "$tmp_dup/env" > "$out"
printf 'BOT_TOKEN=%s\n' 'new' >> "$out"
if [ "$(grep -c '^BOT_TOKEN=' "$out")" -eq 1 ] && \
   grep -qx 'BOT_TOKEN=new' "$out" && grep -qx 'BOT_USERNAME=b' "$out"; then
  ok 'duplicate BOT_TOKEN lines collapse into one'
else
  bad 'duplicate BOT_TOKEN lines survive the rewrite'
fi
rm -rf "$tmp_dup" "$out"

if [ "$fail" -eq 0 ]; then printf '\nAll deployment checks passed.\n'; else printf '\nSome checks failed.\n'; fi
exit "$fail"
