#!/usr/bin/env bash
# r229 四个列表改读命令行 —— 验收,一条命令:
#   tests/acceptance/r229-native-lists/run.sh                 # 全量(约 8 分钟)
#   tests/acceptance/r229-native-lists/run.sh -g 'T05'        # 额外参数原样转给 playwright
# 自己做:建隔离家目录与夹具(真命令行装夹具插件)→ 起假上游 / http 夹具 MCP / 后端 / dev server(全部套 sandbox-exec 挡受保护端口)
#        → 跑用例 → 只按记录的 pid 收进程。端口只在 6711–6999 里挑空闲的。
set -euo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
SB="$SUITE/fixtures/deny-protected-ports.sb"
TMPBASE="$(cd "${TMPDIR:-$(getconf DARWIN_USER_TEMP_DIR)}" && pwd -P)"
ROOT="$TMPBASE/r229-run-$(date +%Y%m%d-%H%M%S)-$$"
HOME_DIR="$ROOT/home"; RES="$ROOT/res"; LOGS="$ROOT/logs"
mkdir -p "$HOME_DIR/.claude" "$HOME_DIR/.claude-gui" "$HOME_DIR/work" "$RES" "$LOGS"
CLAUDE_REAL="$(command -v claude)"
NODE_BIN="$(command -v node)"

pick_port() {
  local exclude=" $* " port
  for port in $(seq 6711 6999); do
    case "$port" in 6710) continue ;; esac
    case "$exclude" in *" $port "*) continue ;; esac
    if ! lsof -nP -iTCP:"$port" -sTCP:LISTEN -t >/dev/null 2>&1; then echo "$port"; return 0; fi
  done
  echo "没有空闲端口" >&2; return 1
}
API_PORT="$(pick_port)"; UI_PORT="$(pick_port "$API_PORT")"; UP_PORT="$(pick_port "$API_PORT" "$UI_PORT")"
MCPH_PORT="$(pick_port "$API_PORT" "$UI_PORT" "$UP_PORT")"; DEAD_PORT="$(pick_port "$API_PORT" "$UI_PORT" "$UP_PORT" "$MCPH_PORT")"

export R229_ROOT="$ROOT" R229_HOME="$HOME_DIR" R229_RES="$RES" R229_SUITE="$SUITE" R229_WORKTREE="$WORKTREE" R229_SB="$SB"
export R229_API_PORT="$API_PORT" R229_UI_PORT="$UI_PORT" R229_UP_PORT="$UP_PORT" R229_MCPH_PORT="$MCPH_PORT" R229_DEAD_PORT="$DEAD_PORT"
export R229_CLAUDE_REAL="$CLAUDE_REAL" R229_NODE="$NODE_BIN"
PIDS=()
# 给 env -i 用的最小环境;R229_* 原样带上(夹具脚本与用例要读)
CLEAN_ENV=("PATH=$PATH" "HOME=$HOME_DIR" "USERPROFILE=$HOME_DIR" "CU_TEST_HOME=$HOME_DIR" "DISABLE_AUTOUPDATER=1" "TMPDIR=$TMPBASE" "USER=${USER:-tester}" "LOGNAME=${USER:-tester}" "LANG=en_US.UTF-8")
for v in $(compgen -e | grep '^R229_'); do CLEAN_ENV+=("$v=${!v}"); done
cleanup() {
  # sandbox-exec 是父进程、真正的服务是它的子进程:先收子进程再收父进程(只按自己记下的 pid)
  for p in "${PIDS[@]:-}"; do
    [ -n "$p" ] || continue
    for c in $(pgrep -P "$p" 2>/dev/null); do kill "$c" 2>/dev/null || true; done
    kill "$p" 2>/dev/null || true
  done
  # 用例自己起的后端 / 假命令行进程:按它们登记的 pid 收
  if [ -f "$RES/spawned-pids.log" ]; then
    while read -r p; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done < "$RES/spawned-pids.log"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
start_bg() { # 名字 命令...
  local name="$1"; shift
  ( cd "$ROOT" && nohup "$@" > "$LOGS/$name.log" 2>&1 & echo $! > "$LOGS/$name.pid" )
  PIDS+=("$(cat "$LOGS/$name.pid")")
}
wait_http() { for _ in $(seq 1 80); do curl -sf -m 2 --noproxy '*' "$1" >/dev/null && return 0; perl -e 'select(undef,undef,undef,0.5)'; done; return 1; }

# 假上游、http 夹具 MCP 服务器
start_bg upstream sandbox-exec -f "$SB" "$NODE_BIN" "$SUITE/fixtures/fake-upstream-stream.mjs" "$UP_PORT" 0 3 10
start_bg mcphttp sandbox-exec -f "$SB" "$NODE_BIN" "$SUITE/fixtures/mcp-http.mjs" "$MCPH_PORT" "$RES/http-launch.log"
echo "{\"path\":\"$CLAUDE_REAL\"}" > "$HOME_DIR/.claude-gui/claude-bin.json"
# 夹具(含真命令行装插件)
sandbox-exec -f "$SB" env -i "${CLEAN_ENV[@]}" \
  "$NODE_BIN" "$SUITE/helpers/setup-home.mjs" > "$LOGS/setup-home.log" 2>&1 || { echo "夹具建立失败:看 $LOGS/setup-home.log" >&2; cat "$LOGS/setup-home.log" >&2; exit 1; }

# 后端:隔离家目录;HOME / USERPROFILE / CU_TEST_HOME 都指向它
PRELOAD_URL="file://$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs"
start_bg backend sandbox-exec -f "$SB" env -i "${CLEAN_ENV[@]}" PORT="$API_PORT" HOST=127.0.0.1 \
  "$NODE_BIN" --import "$PRELOAD_URL" "$WORKTREE/server/index.js"
API_PID="$(cat "$LOGS/backend.pid")"
wait_http "http://127.0.0.1:$API_PORT/api/health" || { echo "后端没起来:看 $LOGS/backend.log" >&2; tail -20 "$LOGS/backend.log" >&2; exit 1; }
API_REAL="$(pgrep -P "$API_PID" | head -1)"
lsof -nP -iTCP:"$API_PORT" -sTCP:LISTEN -t 2>/dev/null | grep -qx "${API_REAL:-none}" || { echo "端口 $API_PORT 的监听者不是本实例(父 $API_PID / 子 ${API_REAL:-无})" >&2; exit 1; }
echo "$API_REAL" >> "$RES/spawned-pids.log"
echo "[r229] 后端就绪:http://127.0.0.1:$API_PORT(pid $API_PID,HOME=$HOME_DIR)"

# dev server(源码直出,不构建 client/dist)
( cd "$WORKTREE/client" && R229_API_PORT="$API_PORT" R229_UI_PORT="$UI_PORT" \
    nohup sandbox-exec -f "$SB" "$NODE_BIN" "$WORKTREE/client/node_modules/vite/bin/vite.js" --config "$SUITE/vite.dev.config.mjs" \
    > "$LOGS/vite.log" 2>&1 & echo $! > "$LOGS/vite.pid" )
PIDS+=("$(cat "$LOGS/vite.pid")")
wait_http "http://127.0.0.1:$UI_PORT/" || { echo "dev server 没起来:看 $LOGS/vite.log" >&2; exit 1; }
LISTENER="$(lsof -nP -iTCP:"$UI_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
if [ -z "$LISTENER" ] || ! ps -p "$LISTENER" -o command= | grep -q "r229-native-lists"; then
  echo "端口 $UI_PORT 上不是本套件的 dev server" >&2; exit 1
fi
PIDS+=("$LISTENER")
echo "[r229] dev server 就绪:http://127.0.0.1:$UI_PORT(pid $LISTENER)"

cd "$WORKTREE"
set +e
R229_UI_BASE="http://127.0.0.1:$UI_PORT" R229_API_BASE="http://127.0.0.1:$API_PORT" \
  npx playwright test -c "$SUITE/playwright.config.mjs" "$@"
CODE=$?
set -e
node "$SUITE/helpers/summary.mjs" "$ROOT/last-run.json" || true
echo "[r229] playwright 退出码 $CODE(数据在 $ROOT)"
exit $CODE
