#!/usr/bin/env bash
# 一条命令跑整套:自己起隔离后端(7841)+ Vite 源码直出(7842),跑完只杀自己记录的 pid;结束时打印「通过 / 失败 / 跳过」计数与失败用例名。
#
#   bash tests/acceptance/r250-cu-embed/run.sh               # 全量
#   bash .../run.sh --grep 'U01'                              # 额外参数原样转给 playwright
#   bash .../run.sh --list                                    # 只收集用例
# 端口:后端 7841、开发服务器 7842(写死);启动前用 lsof 确认空闲,被占就退出。硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
# 隔离:HOME/USERPROFILE 指向短临时目录(<R250_SHORT_ROOT>/run/home,macOS unix 套接字路径上限约 103 字节);后端带 cu-preload(把 os.userInfo().homedir 指到假家目录)
#       与 no-outbound 预加载;PATH 最前面挂假 claude;CCGUI_CUA_DRIVER 指向本套件自造假驱动。
# 收尾:kill 只按 .artifacts/pids 里记录的 pid,绝不 pkill / 不按端口或进程名去杀。
# 本套件不要和别的验收套件同时运行,也不要同时跑两份。
set -euo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ART="$SUITE/.artifacts"
SHORT_ROOT="$(mktemp -d /tmp/r25.XXXXXX)"
[ -O "$SHORT_ROOT" ] && [ ! -L "$SHORT_ROOT" ] || { echo "临时目录不合规:$SHORT_ROOT" >&2; exit 1; }
export R250_SHORT_ROOT="$SHORT_ROOT"
ROOT="$SHORT_ROOT/run"
PIDFILE="$ART/pids"
BPORT=7841
VPORT=7842
for p in "$BPORT" "$VPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 " in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用(lsof 查到监听者),不抢,退出" >&2; exit 1; }
done

for v in $(env | sed -n 's/^\(CU_ALLOW_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done

mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/fixture-workspace" "$ART"
chmod 755 "$SUITE/helpers/fake-driver.mjs"
node "$SUITE/helpers/fixtures.mjs" >/dev/null
: > "$ROOT/driver.jsonl"
printf '{}' > "$ROOT/driver-scenario.json"
: > "$PIDFILE"

SBPROFILE="$ART/deny-ports.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  for p in 6677 6689 6710 8788 8789 8798 8799; do echo "(deny network-outbound (remote ip \"*:$p\"))"; done
} > "$SBPROFILE"
sandbox-exec -f "$SBPROFILE" /usr/bin/true || { echo "sandbox-exec 不可用,不起后端" >&2; exit 1; }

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
  node -e 'for (const p of process.argv.slice(1)) require("fs").rmSync(p, { recursive: true, force: true });' "$SHORT_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$ROOT"
NOOUT_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/no-outbound.mjs")"
CUPRE_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY \
  -u CLAUDE_CODE_OAUTH_TOKEN \
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" \
  PATH="$ART/fakebin:$PATH" \
  CGUI_FAKE_CLAUDE_DIR="$ROOT/home/fake-claude" \
  CGUI_DISABLE_FILE_WATCHER=1 CGUI_ENABLE_LOCAL_ROUTES=1 \
  CCGUI_CUA_DRIVER="$SUITE/helpers/fake-driver.mjs" \
  CUA_FAKE_DRIVER_LOG="$ROOT/driver.jsonl" CUA_FAKE_DRIVER_SCENARIO="$ROOT/driver-scenario.json" \
  NODE_OPTIONS="--import=$NOOUT_URL --import=$CUPRE_URL" nohup sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js" > "$ROOT/server.log" 2>&1 &
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  sleep 0.5
done
curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null \
  || { echo "后端起不来(端口 $BPORT):看 $ROOT/server.log" >&2; exit 1; }

cd "$WORKTREE/client"
env HOME="$ROOT/home" USERPROFILE="$ROOT/home" R250_BACKEND_PORT="$BPORT" \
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
echo "$BASE_URL" > "$ART/base-url"
echo "[R250] 隔离实例就绪:$BASE_URL(后端端口 $BPORT;数据根 $ROOT;pids 记在 $PIDFILE)"

cd "$WORKTREE"
: > "$ART/results.json"
rc=0
BASE_URL="$BASE_URL" NO_PROXY='127.0.0.1,localhost' no_proxy='127.0.0.1,localhost' npx playwright test -c "$SUITE/playwright.config.mjs" "$@" || rc=$?
node "$SUITE/helpers/summary.mjs" || true
exit "$rc"
