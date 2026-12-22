#!/usr/bin/env bash
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
OUT_BASE="${R275_OUTPUT_DIR:-/tmp/pw-results-r275-layout-c}"
RUN_DIR="$OUT_BASE/runtime-$$"
ROOT="$RUN_DIR/runtime-data"
PIDFILE="$RUN_DIR/pids"
VITE_CACHE="$RUN_DIR/vite-cache"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "

is_port_denied() {
  local p="$1"
  case "$PROTECTED_PORTS" in *" $p "*) return 0;; esac
  return 1
}

is_port_free() {
  local p="$1"
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ]
}

pick_port() {
  local requested="${1:-}"
  local used_list="${2:-}"
  local start="${3:-6720}"
  if [ -n "$requested" ]; then
    if ! [[ "$requested" =~ ^[0-9]+$ ]] || [ "$requested" -lt 6700 ] || [ "$requested" -gt 6999 ]; then
      echo "端口 $requested 超出允许范围 (6700-6999)" >&2
      return 1
    fi
    if is_port_denied "$requested"; then
      echo "拒绝使用受保护端口 $requested" >&2
      return 1
    fi
    case " $used_list " in *" $requested "*) echo "端口 $requested 重复分配" >&2; return 1;; esac
    if ! is_port_free "$requested"; then
      echo "端口 $requested 已被占用，退出" >&2
      return 1
    fi
    echo "$requested"
    return 0
  fi

  local p
  for p in $(seq "$start" 6999); do
    is_port_denied "$p" && continue
    case " $used_list " in *" $p "*) continue;; esac
    if is_port_free "$p"; then
      echo "$p"
      return 0
    fi
  done
  echo "6700-6999 范围内未找到空闲端口" >&2
  return 1
}

BPORT="$(pick_port "${R275_BACKEND_PORT:-}" "" 6730)"
PPORT="$(pick_port "${R275_PROXY_PORT:-}" "$BPORT" "$((BPORT + 1))")"
VPORT="$(pick_port "${R275_VITE_PORT:-}" "$BPORT $PPORT" "$((PPORT + 1))")"

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy

mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$RUN_DIR" "$OUT_BASE" "$VITE_CACHE"
: > "$PIDFILE"

# 预置隔离 HOME 下的首启已阅标记与默认设置，避免无关弹窗阻断黑盒流程
APP_VER="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$WORKTREE/package.json")"
printf '{"releaseNotesSeen":"%s"}\n' "$APP_VER" > "$ROOT/home/.claude-gui/prefs.json"
printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$ROOT/home/.claude-gui/permission-guide-shown.flag"
printf '{"model":"claude-opus-4-6"}\n' > "$ROOT/home/.claude/settings.json"

SBPROFILE="$RUN_DIR/deny-ports.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  for p in 6677 6689 6710 8788 8789 8798 8799; do
    echo "(deny network-outbound (remote ip \"*:$p\"))"
  done
} > "$SBPROFILE"

USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

cleanup() {
  local name pid i alive
  if [ -f "$PIDFILE" ]; then
    while read -r name pid; do
      [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    for i in 1 2 3 4 5 6 7 8 9 10; do
      alive=0
      while read -r name pid; do
        if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
      done < "$PIDFILE"
      [ "$alive" = 0 ] && break
      sleep 0.5
    done
    while read -r name pid; do
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
    done < "$PIDFILE"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$ROOT"
NOOUT_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/no-outbound.mjs")"
CUPRE_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"

BACKEND_CMD=(node "$WORKTREE/server/index.js")
if [ "$USE_SANDBOX" = 1 ]; then
  BACKEND_CMD=(sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js")
fi

env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy \
  -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY \
  -u CLAUDE_CODE_OAUTH_TOKEN -u CGUI_TAURI \
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" \
  CGUI_DISABLE_FILE_WATCHER=1 CGUI_ENABLE_LOCAL_ROUTES=1 \
  NODE_OPTIONS="--import=$NOOUT_URL --import=$CUPRE_URL" \
  nohup "${BACKEND_CMD[@]}" > "$ROOT/server.log" 2>&1 &
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  sleep 0.5
done
curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null \
  || { echo "后端启动失败(端口 $BPORT)，日志见 $ROOT/server.log" >&2; exit 1; }

cd "$WORKTREE/client"
env -u CGUI_TAURI -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" \
  R275_BACKEND_PORT="$BPORT" R275_PROXY_PORT="$PPORT" R275_VITE_CACHE="$VITE_CACHE" \
  nohup node node_modules/vite/bin/vite.js --config "$SUITE/vite.isolated.config.mjs" \
    --host 127.0.0.1 --port "$VPORT" --strictPort > "$ROOT/vite.log" 2>&1 &
echo "vite $!" >> "$PIDFILE"

cd "$WORKTREE"
for _ in $(seq 1 120); do
  curl -sf -m 3 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null && break
  sleep 0.5
done
curl -sf -m 3 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null \
  || { echo "Vite 启动失败(端口 $VPORT)，日志见 $ROOT/vite.log" >&2; exit 1; }

BASE_URL="http://127.0.0.1:$VPORT"
echo "[R275] 隔离实例就绪: $BASE_URL (backend=$BPORT proxy=$PPORT out=$OUT_BASE)"

rc=0
BASE_URL="$BASE_URL" \
  R275_BACKEND_PORT="$BPORT" \
  R275_PROXY_PORT="$PPORT" \
  R275_HOME="$ROOT/home" \
  R275_OUTPUT_DIR="$OUT_BASE" \
  NO_PROXY='127.0.0.1,localhost' no_proxy='127.0.0.1,localhost' \
  npx playwright test -c "$SUITE/playwright.config.mjs" "$@" || rc=$?
exit "$rc"
