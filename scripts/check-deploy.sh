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
for file in deploy/lib.sh deploy/install.sh deploy/uninstall.sh scripts/*.sh; do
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
for file in server/index.mjs scripts/db-snapshot.mjs; do
  if node --check "$file" 2>/dev/null; then ok "$file"; else bad "$file"; fi
done

if [ "$fail" -eq 0 ]; then printf '\nAll deployment checks passed.\n'; else printf '\nSome checks failed.\n'; fi
exit "$fail"
