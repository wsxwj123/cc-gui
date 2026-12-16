#!/usr/bin/env bash
# 一条命令跑整套:自己起隔离后端(7831)+ Vite 源码直出(7832),跑完只杀自己记录的 pid;结束时打印「通过 / 失败 / 跳过」计数。
#
#   bash tests/acceptance/r247-draft-attachments/run.sh                # 全量
#   bash .../run.sh --grep 'T05'                                       # 额外参数原样转给 playwright
#   R247_HOLD=1 bash .../run.sh                                        # 只起实例不跑用例(调试用)
#
# 端口:后端 7831、页面 7832(写死);启动前用 lsof 确认空闲,被占就退出,不抢。硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
# 隔离:HOME、USERPROFILE、CU_TEST_HOME 都指到本套件 .artifacts/runtime-data/home,TMPDIR 指到其下 tmp;
#       后端 NODE_OPTIONS 带 tests/unit/q8-helpers/no-outbound.mjs 与 cu-preload.mjs 两个预加载;
#       清掉 ANTHROPIC_*、CLAUDE_CODE_OAUTH_TOKEN、CU_ALLOW_*、各种 *_proxy / *_PROXY;PATH 最前面挂假 claude;
#       后端套 sandbox-exec,禁止向 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799 发起出站连接。
# 收尾:kill 只按 .artifacts/pids 里记录的 pid,绝不 pkill / 不按端口或进程名去杀;跑完核对两个端口已释放。
# 本套件不要和别的验收套件同时运行,也不要同时跑两份。
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ART="$SUITE/.artifacts"
ROOT="$ART/runtime-data"
PIDFILE="$ART/pids"
BPORT=7831
VPORT=7832
RESERVED=" 6677 6689 6710 8788 8789 8798 8799 "
for p in "$BPORT" "$VPORT"; do
  case "$RESERVED" in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用(lsof 查到监听者),不抢,退出" >&2; exit 1; }
done

for v in $(env | sed -n 's/^\([A-Za-z0-9_]*\)=.*/\1/p'); do
  case "$v" in ANTHROPIC_*|CU_ALLOW_*|CLAUDE_CODE_OAUTH_TOKEN|*_proxy|*_PROXY) unset "$v";; esac
done

mkdir -p "$ART" "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/home/tmp"
node "$SUITE/helpers/fixtures.mjs" >/dev/null
: > "$PIDFILE"

SBPROFILE="$ART/deny-ports.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  for p in 6677 6689 6710 8788 8789 8798 8799; do echo "(deny network-outbound (remote ip \"*:$p\"))"; done
} > "$SBPROFILE"
sandbox-exec -f "$SBPROFILE" /usr/bin/true || { echo "sandbox-exec 不可用,不起后端" >&2; exit 1; }

url_of() { node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$1"; }
NO_OUT="$(url_of "$WORKTREE/tests/unit/q8-helpers/no-outbound.mjs")"
CU_PRE="$(url_of "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"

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
  for p in "$BPORT" "$VPORT"; do
    for i in 1 2 3 4 5 6 7 8 9 10; do
      [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] && break
      sleep 0.5
    done
    if [ -n "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ]; then echo "[R247] 警告:端口 $p 收尾后仍有监听者" >&2; else echo "[R247] 端口 $p 已释放"; fi
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$ROOT"
env HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" TMPDIR="$ROOT/home/tmp" PORT="$BPORT" \
  NODE_OPTIONS="--import=$NO_OUT --import=$CU_PRE" \
  PATH="$ART/fakebin:$PATH" \
  CGUI_FAKE_CLAUDE_DIR="$ROOT/home/fake-claude" \
  CGUI_DISABLE_FILE_WATCHER=1 CGUI_ENABLE_LOCAL_ROUTES=1 CGUI_STALL_MS=4000 \
  nohup sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js" > "$ROOT/server.log" 2>&1 &
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  sleep 0.5
done
curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null \
  || { echo "后端起不来(端口 $BPORT):看 $ROOT/server.log" >&2; exit 1; }

cd "$WORKTREE/client"
env HOME="$ROOT/home" USERPROFILE="$ROOT/home" R247_BACKEND_PORT="$BPORT" \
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
echo "[R247] 隔离实例就绪:$BASE_URL(后端 $BPORT;数据根 $ROOT;pids 记在 $PIDFILE)"

if [ -n "${R247_HOLD:-}" ]; then
  while :; do sleep 2; done
fi

: > "$ART/results.json"
rc=0
BASE_URL="$BASE_URL" NO_PROXY='127.0.0.1,localhost' no_proxy='127.0.0.1,localhost' npx playwright test -c "$SUITE/playwright.config.mjs" "$@" || rc=$?
node "$SUITE/helpers/summary.mjs" "$ART/results.json" || true
exit "$rc"
