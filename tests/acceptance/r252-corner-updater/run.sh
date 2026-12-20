#!/usr/bin/env bash
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ART="$SUITE/.artifacts"
ROOT="$ART/runtime-data"
PIDFILE="$ART/pids"
BPORT=7871
VPORT=7872
PPORT=7873

for p in "$BPORT" "$VPORT" "$PPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 " in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用,退出" >&2; exit 1; }
done

for v in $(env | sed -n 's/^\(CU_ALLOW_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done

mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ART"
: > "$PIDFILE"

SBPROFILE="$ART/deny-ports.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  for p in 6677 6689 6710 8788 8789 8798 8799; do echo "(deny network-outbound (remote ip \"*:$p\"))"; done
} > "$SBPROFILE"
sandbox-exec -f "$SBPROFILE" /usr/bin/true || { echo "sandbox-exec 不可用,退出" >&2; exit 1; }

cleanup() {
  local name pid i alive
  [ -f "$PIDFILE" ] || return 0
  while read -r name pid; do [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true; done < "$PIDFILE"
  for i in 1 2 3 4 5 6 7 8 9 10; do
    alive=0
    while read -r name pid; do if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi; done < "$PIDFILE"
    [ "$alive" = 0 ] && break
    sleep 0.5
  done
  while read -r name pid; do if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi; done < "$PIDFILE"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$ROOT"
NOOUT_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/no-outbound.mjs")"
CUPRE_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy \
  -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY \
  -u CLAUDE_CODE_OAUTH_TOKEN -u CGUI_TAURI \
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" \
  CGUI_DISABLE_FILE_WATCHER=1 CGUI_ENABLE_LOCAL_ROUTES=1 \
  NODE_OPTIONS="--import=$NOOUT_URL --import=$CUPRE_URL" \
  nohup sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js" > "$ROOT/server.log" 2>&1 &
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  sleep 0.5
done
curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null \
  || { echo "后端起不来(端口 $BPORT):看 $ROOT/server.log" >&2; exit 1; }

cd "$WORKTREE/client"
env HOME="$ROOT/home" USERPROFILE="$ROOT/home" R252_BACKEND_PORT="$BPORT" R252_PROXY_PORT="$PPORT" \
  nohup node node_modules/vite/bin/vite.js --config "$SUITE/vite.isolated.config.mjs" \
    --host 127.0.0.1 --port "$VPORT" --strictPort > "$ROOT/vite.log" 2>&1 &
echo "vite $!" >> "$PIDFILE"

cd "$WORKTREE"
for _ in $(seq 1 120); do
  curl -sf -m 3 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null && break
  sleep 0.5
done
curl -sf -m 3 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null \
  || { echo "Vite 起不来(端口 $VPORT):看 $ROOT/vite.log" >&2; exit 1; }

BASE_URL="http://127.0.0.1:$VPORT"
: > "$ART/results.json"
rc=0
BASE_URL="$BASE_URL" R252_BACKEND_PORT="$BPORT" R252_PROXY_PORT="$PPORT" \
  NO_PROXY='127.0.0.1,localhost' no_proxy='127.0.0.1,localhost' \
  npx playwright test -c "$SUITE/playwright.config.mjs" "$@" || rc=$?
exit "$rc"
