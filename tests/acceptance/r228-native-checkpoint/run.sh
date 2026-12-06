#!/usr/bin/env bash
# r228 原生文件快照验收,一条命令:
#   tests/acceptance/r228-native-checkpoint/run.sh                 # 全量(两个阶段:主阶段 + 无 git 阶段)
#   tests/acceptance/r228-native-checkpoint/run.sh -g 'R05'        # 额外参数原样转给 playwright(只在主阶段生效;无 git 阶段仍只跑带 @nogit 的用例,用 -g 选中它时跳过主阶段)
# 与 r225 同一套做法:真实命令行 + 本机假模型接口 + 沙箱里的隔离后端(禁止出站)+ dev server + Playwright(webkit)。
# 主阶段的 PATH 里有 git(用来检验「归 git 管」的文件恢复仍走 git);无 git 阶段另起一整套,PATH 里只有一小撮系统工具(没有 git),
# 只跑标题带 @nogit 的用例。每个阶段结束都按记录的 pid 收进程,并用 fs.rmSync 删本阶段自己的数据根。
# 报告:.artifacts/last-run.json(两个阶段合并)与 .artifacts/junit.xml。端口只在 7350–7399 里挑空闲的。
# 注意:helpers 复用 r225 的夹具与界面层,它们读 R225_* 环境变量,这里照样导出(只是变量名,与 r225 套件互不相干)。
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
R225="$SUITE/../r225-native-perm"
NODE="$(command -v node)"
TMPREAL="$("$NODE" -e 'process.stdout.write(require("fs").realpathSync(require("os").tmpdir()))')"
REALHOME="$("$NODE" -e 'process.stdout.write(require("os").userInfo().homedir)')"
mkdir -p "$SUITE/.artifacts"

PIDS=(); VITE_PID=""; VITE_WRAPPER_PID=""; ROOT=""
pick_port() {
  local exclude=" $* " port
  for port in $(seq 7350 7399); do
    case "$exclude" in *" $port "*) continue ;; esac
    if ! lsof -nP -iTCP:"$port" -sTCP:LISTEN -t >/dev/null 2>&1; then echo "$port"; return 0; fi
  done
  echo "7350-7399 没有空闲端口" >&2; return 1
}
stop_stack() {
  [ -n "$VITE_PID" ] && kill "$VITE_PID" 2>/dev/null || true
  [ -n "$VITE_WRAPPER_PID" ] && kill "$VITE_WRAPPER_PID" 2>/dev/null || true
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  sleep 1
  if [ -n "$ROOT" ]; then "$NODE" -e 'require("fs").rmSync(process.argv[1], { recursive: true, force: true })' "$ROOT" || true; fi
  PIDS=(); VITE_PID=""; VITE_WRAPPER_PID=""; ROOT=""
}
trap stop_stack EXIT

# 无 git 的 PATH:只放一小撮系统工具的符号链接(node 单独链,因为它所在目录里有 git)
make_nogit_bin() {
  local dir="$1" t src
  mkdir -p "$dir"
  for t in sh bash zsh env cat ls mkdir rm cp mv touch echo uname sed grep awk head tail dirname basename ps lsof kill sleep which id whoami tr sort cut wc find xargs stat readlink chmod ln date tee tar gzip mktemp test true false; do
    src="$(PATH=/usr/bin:/bin:/usr/sbin:/sbin command -v "$t" 2>/dev/null || true)"
    [ -n "$src" ] && ln -sf "$src" "$dir/$t"
  done
  ln -sf "$NODE" "$dir/node"
  if env -i PATH="$dir" /bin/sh -c 'command -v git' >/dev/null 2>&1; then echo "无 git 的 PATH 里仍能找到 git,中止" >&2; return 1; fi
}

run_phase() {
  local phase="$1" pathkind="$2"; shift 2
  ROOT="$(mktemp -d "$TMPREAL/r228-XXXXXX")"; ROOT="$(cd "$ROOT" && pwd -P)"
  local LOGS="$ROOT/logs"; mkdir -p "$LOGS" "$ROOT/tmp"
  export R225_DATA_ROOT="$ROOT"
  local API_PORT UI_PORT MOCK_PORT
  API_PORT="$(pick_port)"; UI_PORT="$(pick_port "$API_PORT")"; MOCK_PORT="$(pick_port "$API_PORT" "$UI_PORT")"
  export R225_MOCK_BASE="http://127.0.0.1:$MOCK_PORT"
  "$NODE" "$R225/helpers/fixtures.mjs"
  local PATHVAL
  if [ "$pathkind" = "nogit" ]; then make_nogit_bin "$ROOT/nogit-bin"; PATHVAL="$ROOT/fakebin:$ROOT/nogit-bin"
  else PATHVAL="$ROOT/fakebin:$(dirname "$NODE"):/usr/bin:/bin:/usr/sbin:/sbin"; fi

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
  nohup "$NODE" "$R225/helpers/mock-upstream.mjs" "$MOCK_PORT" "$ROOT/mock" > "$LOGS/mock.log" 2>&1 &
  local MOCK_PID=$!; PIDS+=("$MOCK_PID")
  cd "$ROOT"
  nohup sandbox-exec -f "$ROOT/sandbox.sb" env -i PATH="$PATHVAL" HOME="$ROOT/home" USERPROFILE="$ROOT/home" \
    USER="${USER:-tester}" LOGNAME="${LOGNAME:-tester}" SHELL=/bin/sh LANG=en_US.UTF-8 TMPDIR="$ROOT/tmp" PORT="$API_PORT" CGUI_DISABLE_FILE_WATCHER=1 \
    "$NODE" "$WORKTREE/server/index.js" > "$LOGS/server.log" 2>&1 &
  local API_PID=$!; PIDS+=("$API_PID")
  for _ in $(seq 1 80); do curl -sf -m 2 "http://127.0.0.1:$API_PORT/api/health" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
  kill -0 "$API_PID" 2>/dev/null || { echo "后端已退出:看 $LOGS/server.log" >&2; cat "$LOGS/server.log" >&2; return 97; }
  curl -sf -m 2 "http://127.0.0.1:$API_PORT/api/health" >/dev/null || { echo "后端没起来:看 $LOGS/server.log" >&2; return 97; }
  lsof -nP -iTCP:"$MOCK_PORT" -sTCP:LISTEN -t 2>/dev/null | grep -qx "$MOCK_PID" || { echo "假模型接口没起来:看 $LOGS/mock.log" >&2; return 97; }
  echo "[r228:$phase] 后端 http://127.0.0.1:$API_PORT(pid $API_PID,沙箱内,HOME=$ROOT/home,PATH 类型 $pathkind);假接口 :$MOCK_PORT(pid $MOCK_PID)"

  ( cd "$WORKTREE/client" && R228_API_PORT="$API_PORT" R228_UI_PORT="$UI_PORT" \
      nohup "$NODE" "$WORKTREE/client/node_modules/vite/bin/vite.js" --config "$SUITE/vite.dev.config.mjs" > "$LOGS/vite.log" 2>&1 & echo $! > "$LOGS/vite.pid" )
  VITE_WRAPPER_PID="$(cat "$LOGS/vite.pid")"
  for _ in $(seq 1 80); do curl -sf -m 2 "http://127.0.0.1:$UI_PORT/" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
  local LISTENER; LISTENER="$(lsof -nP -iTCP:"$UI_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
  if [ -n "$LISTENER" ] && ps -p "$LISTENER" -o command= | grep -q "r228-native-checkpoint"; then VITE_PID="$LISTENER"
  else echo "dev server 没起来或端口 $UI_PORT 上不是本套件的进程:看 $LOGS/vite.log" >&2; return 97; fi
  echo "[r228:$phase] dev server http://127.0.0.1:$UI_PORT(pid $VITE_PID)"

  cd "$WORKTREE"
  local code=0
  R228_PHASE="$phase" R228_API_BASE="http://127.0.0.1:$API_PORT" R228_UI_BASE="http://127.0.0.1:$UI_PORT" R225_API_BASE="http://127.0.0.1:$API_PORT" R225_UI_BASE="http://127.0.0.1:$UI_PORT" \
    npx playwright test -c "$SUITE/playwright.config.mjs" "$@" || code=$?
  echo "[r228:$phase] playwright 退出码 $code"
  cp "$LOGS/server.log" "$SUITE/.artifacts/server-$phase.log" 2>/dev/null || true
  stop_stack
  return $code
}

rm -f "$SUITE/.artifacts"/last-run-*.json "$SUITE/.artifacts"/junit-*.xml
CODE=0
# 用户用 -g 指定了只跑带 @nogit 的用例时,跳过主阶段;否则主阶段排除 @nogit
ONLY_NOGIT=0; for a in "$@"; do case "$a" in *@nogit*) ONLY_NOGIT=1 ;; esac; done
if [ "$ONLY_NOGIT" = 0 ]; then run_phase main with-git --grep-invert '@nogit' "$@" || CODE=$?; fi
if [ "$#" -eq 0 ] || [ "$ONLY_NOGIT" = 1 ]; then run_phase nogit nogit --grep '@nogit' || { c=$?; [ "$CODE" = 0 ] && CODE=$c; }; fi
"$NODE" "$SUITE/helpers/merge-reports.mjs" "$SUITE/.artifacts" || true
echo "[r228] 总退出码 $CODE;报告 $SUITE/.artifacts/last-run.json 与 junit.xml"
exit $CODE
