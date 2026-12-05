#!/usr/bin/env bash
# r225 原生权限档位验收,一条命令:
#   tests/acceptance/r225-native-perm/run.sh                # 全量
#   tests/acceptance/r225-native-perm/run.sh -g 'N02'       # 额外参数原样转给 playwright
# 自己做:在系统临时目录的物理路径下建数据根(临时 HOME + 工作区 + claude 垫片)→ 起本地假模型接口
#        → 在 sandbox-exec 里起隔离后端(禁止出站,只放行本套件的两个本机端口;真实 ~/.claude、~/.claude-gui、~/.claude.json 禁写)
#        → 起 dev server → 跑用例 → 按记录的 pid 收进程 → 用 fs.rmSync 删本套件自己的数据根。
# 报告:.artifacts/last-run.json(playwright json)与 .artifacts/junit.xml。端口只在 7300–7349 里挑空闲的。
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
NODE="$(command -v node)"
TMPREAL="$("$NODE" -e 'process.stdout.write(require("fs").realpathSync(require("os").tmpdir()))')"
REALHOME="$("$NODE" -e 'process.stdout.write(require("os").userInfo().homedir)')"
ROOT="$(mktemp -d "$TMPREAL/r225-XXXXXX")"
ROOT="$(cd "$ROOT" && pwd -P)"
LOGS="$ROOT/logs"; mkdir -p "$LOGS" "$ROOT/tmp" "$SUITE/.artifacts"
export R225_DATA_ROOT="$ROOT"

pick_port() {
  local exclude=" $* " port
  for port in $(seq 7300 7349); do
    case "$exclude" in *" $port "*) continue ;; esac
    if ! lsof -nP -iTCP:"$port" -sTCP:LISTEN -t >/dev/null 2>&1; then echo "$port"; return 0; fi
  done
  echo "7300-7349 没有空闲端口" >&2; return 1
}
API_PORT="$(pick_port)"; UI_PORT="$(pick_port "$API_PORT")"; MOCK_PORT="$(pick_port "$API_PORT" "$UI_PORT")"
export R225_MOCK_BASE="http://127.0.0.1:$MOCK_PORT"

PIDS=(); VITE_PID=""; VITE_WRAPPER_PID=""
cleanup() {
  [ -n "$VITE_PID" ] && kill "$VITE_PID" 2>/dev/null || true
  [ -n "$VITE_WRAPPER_PID" ] && kill "$VITE_WRAPPER_PID" 2>/dev/null || true
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  sleep 1
  "$NODE" -e 'require("fs").rmSync(process.argv[1], { recursive: true, force: true })' "$ROOT" || true
}
trap cleanup EXIT

"$NODE" "$SUITE/helpers/fixtures.mjs"

# 沙箱:禁止出站,只放行本套件的后端端口与假接口端口(+ 本机 unix socket);真实家目录里的 Claude 配置禁写
cat > "$ROOT/sandbox.sb" <<SB
(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:$API_PORT"))
(allow network-outbound (remote ip "localhost:$MOCK_PORT"))
(allow network-outbound (remote unix-socket))
(deny file-write* (subpath "$REALHOME/.claude"))
(deny file-write* (subpath "$REALHOME/.claude-gui"))
(deny file-write* (regex #"^$REALHOME/\.claude\.json"))
SB

nohup "$NODE" "$SUITE/helpers/mock-upstream.mjs" "$MOCK_PORT" "$ROOT/mock" > "$LOGS/mock.log" 2>&1 &
MOCK_PID=$!; PIDS+=("$MOCK_PID")

cd "$ROOT"
nohup sandbox-exec -f "$ROOT/sandbox.sb" env -i PATH="$ROOT/fakebin:$(dirname "$NODE"):/usr/bin:/bin:/usr/sbin:/sbin" HOME="$ROOT/home" USERPROFILE="$ROOT/home" \
  USER="${USER:-tester}" LOGNAME="${LOGNAME:-tester}" SHELL=/bin/sh LANG=en_US.UTF-8 TMPDIR="$ROOT/tmp" PORT="$API_PORT" CGUI_DISABLE_FILE_WATCHER=1 \
  "$NODE" "$WORKTREE/server/index.js" > "$LOGS/server.log" 2>&1 &
API_PID=$!; PIDS+=("$API_PID")
for _ in $(seq 1 80); do curl -sf -m 2 "http://127.0.0.1:$API_PORT/api/health" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
kill -0 "$API_PID" 2>/dev/null || { echo "后端已退出:看 $LOGS/server.log" >&2; cat "$LOGS/server.log" >&2; exit 1; }
curl -sf -m 2 "http://127.0.0.1:$API_PORT/api/health" >/dev/null || { echo "后端没起来:看 $LOGS/server.log" >&2; exit 1; }
lsof -nP -iTCP:"$MOCK_PORT" -sTCP:LISTEN -t 2>/dev/null | grep -qx "$MOCK_PID" || { echo "假模型接口没起来:看 $LOGS/mock.log" >&2; exit 1; }
echo "[r225] 后端 http://127.0.0.1:$API_PORT(pid $API_PID,沙箱内,HOME=$ROOT/home);假接口 :$MOCK_PORT(pid $MOCK_PID)"

( cd "$WORKTREE/client" && R225_API_PORT="$API_PORT" R225_UI_PORT="$UI_PORT" \
    nohup "$NODE" "$WORKTREE/client/node_modules/vite/bin/vite.js" --config "$SUITE/vite.dev.config.mjs" > "$LOGS/vite.log" 2>&1 & echo $! > "$LOGS/vite.pid" )
VITE_WRAPPER_PID="$(cat "$LOGS/vite.pid")"
for _ in $(seq 1 80); do curl -sf -m 2 "http://127.0.0.1:$UI_PORT/" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
LISTENER="$(lsof -nP -iTCP:"$UI_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
if [ -n "$LISTENER" ] && ps -p "$LISTENER" -o command= | grep -q "r225-native-perm"; then VITE_PID="$LISTENER"
else echo "dev server 没起来或端口 $UI_PORT 上不是本套件的进程:看 $LOGS/vite.log" >&2; exit 1; fi
echo "[r225] dev server http://127.0.0.1:$UI_PORT(pid $VITE_PID)"

cd "$WORKTREE"
set +e
R225_UI_BASE="http://127.0.0.1:$UI_PORT" R225_API_BASE="http://127.0.0.1:$API_PORT" \
  npx playwright test -c "$SUITE/playwright.config.mjs" "$@"
CODE=$?
set -e
echo "[r225] playwright 退出码 $CODE"
exit $CODE
