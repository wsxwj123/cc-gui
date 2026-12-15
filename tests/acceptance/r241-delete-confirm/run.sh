#!/usr/bin/env bash
# r241 原生权限档位验收,一条命令:
#   tests/acceptance/r241-delete-confirm/run.sh                # 全量
#   tests/acceptance/r241-delete-confirm/run.sh -g 'N02'       # 额外参数原样转给 playwright
# 端口只在 7761–7769:主后端、页面、假模型接口 + 两个只给后台代理用例用的附加后端(C 钩子脚本换成不存在的路径;D node 换成不存在的路径);主后端 A 带 CGUI_HOOK_TIMEOUT_MS=15000。
# 隔离家目录与工作区放系统临时目录的物理路径,跑完留着(不删);只停本套件在隔离家目录里起的常驻进程。
# 自己做:在系统临时目录的物理路径下建数据根(临时 HOME + 工作区 + claude 垫片)→ 起本地假模型接口
#        → 在 sandbox-exec 里起隔离后端(禁止出站,只放行本套件的两个本机端口;真实 ~/.claude、~/.claude-gui、~/.claude.json 禁写)
#        → 起 dev server → 跑用例 → 按记录的 pid 收进程 → 数据根留着不删。
# 报告:.artifacts/last-run.json(playwright json)与 .artifacts/junit.xml。端口只在 7761–7769 里挑空闲的。
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
NODE="$(command -v node)"
TMPREAL="$("$NODE" -e 'process.stdout.write(require("fs").realpathSync(require("os").tmpdir()))')"
REALHOME="$("$NODE" -e 'process.stdout.write(require("os").userInfo().homedir)')"
ROOT="$(mktemp -d "$TMPREAL/r241-XXXXXX")"
ROOT="$(cd "$ROOT" && pwd -P)"
LOGS="$ROOT/logs"; mkdir -p "$LOGS" "$ROOT/tmp" "$SUITE/.artifacts"
export R241_DATA_ROOT="$ROOT"

pick_port() {
  local exclude=" $* " port
  for port in $(seq 7761 7769); do
    case "$exclude" in *" $port "*) continue ;; esac
    if ! lsof -nP -iTCP:"$port" -sTCP:LISTEN -t >/dev/null 2>&1; then echo "$port"; return 0; fi
  done
  echo "7761-7769 没有空闲端口" >&2; return 1
}
API_PORT="$(pick_port)"; UI_PORT="$(pick_port "$API_PORT")"; MOCK_PORT="$(pick_port "$API_PORT" "$UI_PORT")"
C_PORT="$(pick_port "$API_PORT" "$UI_PORT" "$MOCK_PORT")"; D_PORT="$(pick_port "$API_PORT" "$UI_PORT" "$MOCK_PORT" "$C_PORT")"
export R241_API_C="http://127.0.0.1:$C_PORT" R241_API_D="http://127.0.0.1:$D_PORT"
export R241_MOCK_BASE="http://127.0.0.1:$MOCK_PORT"

PIDS=(); VITE_PID=""; VITE_WRAPPER_PID=""
cleanup() {
  [ -n "$VITE_PID" ] && kill "$VITE_PID" 2>/dev/null || true
  [ -n "$VITE_WRAPPER_PID" ] && kill "$VITE_WRAPPER_PID" 2>/dev/null || true
  # 只在隔离家目录里停本套件起的常驻进程(垫片把配置目录钉在 $ROOT/home/.claude)
  if [ -x "$ROOT/fakebin/claude" ]; then
    ( export HOME="$ROOT/home" PATH="$ROOT/fakebin:$(dirname "$NODE"):/usr/bin:/bin"
      perl -e 'alarm 25; exec @ARGV' "$ROOT/fakebin/claude" daemon stop >> "$LOGS/daemon-stop.log" 2>&1 \
        || perl -e 'alarm 25; exec @ARGV' "$ROOT/fakebin/claude" daemon stop --any >> "$LOGS/daemon-stop.log" 2>&1 || true )
  fi
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  sleep 1
  echo "[r241] 数据根留在 $ROOT(日志在 $LOGS)"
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
(allow network-outbound (remote ip "localhost:$C_PORT"))
(allow network-outbound (remote ip "localhost:$D_PORT"))
(allow network-outbound (remote unix-socket))
(deny file-write* (subpath "$REALHOME/.claude"))
(deny file-write* (subpath "$REALHOME/.claude-gui"))
(deny file-write* (regex #"^$REALHOME/\.claude\.json"))
SB

nohup "$NODE" "$SUITE/helpers/mock-upstream.mjs" "$MOCK_PORT" "$ROOT/mock" > "$LOGS/mock.log" 2>&1 &
MOCK_PID=$!; PIDS+=("$MOCK_PID")

cd "$ROOT"
start_backend() { # $1=端口 $2=标签 其余=额外环境变量
  local port="$1" tag="$2"; shift 2
  nohup sandbox-exec -f "$ROOT/sandbox.sb" env -i PATH="$ROOT/fakebin:$(dirname "$NODE"):/usr/bin:/bin:/usr/sbin:/sbin" HOME="$ROOT/home" USERPROFILE="$ROOT/home" \
    USER="${USER:-tester}" LOGNAME="${LOGNAME:-tester}" SHELL=/bin/sh LANG=en_US.UTF-8 TMPDIR="$ROOT/tmp" PORT="$port" CGUI_DISABLE_FILE_WATCHER=1 "$@" \
    "$NODE" "$WORKTREE/server/index.js" > "$LOGS/server-$tag.log" 2>&1 &
  PIDS+=("$!"); eval "PID_$tag=$!"
}
start_backend "$API_PORT" A CGUI_HOOK_TIMEOUT_MS=15000
start_backend "$C_PORT" C CGUI_TEST_BG_HOOK_SCRIPT="$ROOT/nope/no-such-hook.js"
start_backend "$D_PORT" D CGUI_TEST_BG_HOOK_NODE="$ROOT/nope/no-such-node"
API_PID="$PID_A"
for P in "$API_PORT" "$C_PORT" "$D_PORT"; do
  for _ in $(seq 1 80); do curl -sf -m 2 "http://127.0.0.1:$P/api/health" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
  curl -sf -m 2 "http://127.0.0.1:$P/api/health" >/dev/null || { echo "后端 :$P 没起来:看 $LOGS/server-*.log" >&2; exit 1; }
done
lsof -nP -iTCP:"$MOCK_PORT" -sTCP:LISTEN -t 2>/dev/null | grep -qx "$MOCK_PID" || { echo "假模型接口没起来:看 $LOGS/mock.log" >&2; exit 1; }
echo "[r241] 后端 A http://127.0.0.1:$API_PORT(pid $API_PID,沙箱内,HOME=$ROOT/home;附加后端 C:$C_PORT D:$D_PORT);假接口 :$MOCK_PORT(pid $MOCK_PID)"

( cd "$WORKTREE/client" && R241_API_PORT="$API_PORT" R241_UI_PORT="$UI_PORT" \
    nohup "$NODE" "$WORKTREE/client/node_modules/vite/bin/vite.js" --config "$SUITE/vite.dev.config.mjs" > "$LOGS/vite.log" 2>&1 & echo $! > "$LOGS/vite.pid" )
VITE_WRAPPER_PID="$(cat "$LOGS/vite.pid")"
for _ in $(seq 1 80); do curl -sf -m 2 "http://127.0.0.1:$UI_PORT/" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
LISTENER="$(lsof -nP -iTCP:"$UI_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
if [ -n "$LISTENER" ] && ps -p "$LISTENER" -o command= | grep -q "r241-delete-confirm"; then VITE_PID="$LISTENER"
else echo "dev server 没起来或端口 $UI_PORT 上不是本套件的进程:看 $LOGS/vite.log" >&2; exit 1; fi
echo "[r241] dev server http://127.0.0.1:$UI_PORT(pid $VITE_PID)"

cd "$WORKTREE"
set +e
R241_UI_BASE="http://127.0.0.1:$UI_PORT" R241_API_BASE="http://127.0.0.1:$API_PORT" \
  npx playwright test -c "$SUITE/playwright.config.mjs" "$@"
CODE=$?
set -e
echo "[r241] playwright 退出码 $CODE"
exit $CODE
