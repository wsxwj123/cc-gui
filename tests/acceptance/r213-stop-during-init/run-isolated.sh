#!/usr/bin/env bash
# 一条命令跑整套 B 用例:自己起隔离后端 + Vite 源码直出(不用 client/dist,不需要先 build),跑完只杀自己记录的 pid。
#
#   bash tests/acceptance/r213-stop-during-init/run-isolated.sh                 # 全量(webkit,6 条)
#   bash tests/acceptance/r213-stop-during-init/run-isolated.sh -g 'B2 '        # 只跑一条(额外参数原样转给 playwright)
#   R213_HOLD=1 bash .../run-isolated.sh                                        # 只起实例不跑用例(调试用)
#
# 端口:后端 6911、开发服务器 6912(写死);启动前用 lsof 确认空闲,被占就退出,不会去抢。硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
# 隔离:HOME 与 USERPROFILE 都指到本套件 .artifacts/runtime-data/home;后端进程(只有后端)带 tests/unit/q8-helpers/cu-preload.mjs 预加载,
#       CU_TEST_HOME 指向同一个假家目录;CGUI_DISABLE_FILE_WATCHER=1;PATH 最前面挂假 claude;
#       ANTHROPIC_* / CU_ALLOW_* / CLAUDE_CODE_* / 代理变量一律 unset。
# 挡外网:后端(连同它起的假命令行)在 sandbox-exec 里跑,只放行回环地址的出站连接,并显式拒绝回环上的 6677 / 8798 / 8799。
# 收尾:kill 只按 .artifacts/pids 里记录的 pid(先温和、再对仍存活的强制),绝不 pkill / 不按端口或进程名去杀。
# 输出:Playwright 的完整输出同时存一份到 .artifacts/run.log;结束时打印通过 / 失败 / 跳过计数;退出码 = Playwright 的退出码。
# 本套件不要和别的验收套件同时运行,也不要同时跑两份。
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ART="$SUITE/.artifacts"
ROOT="$ART/runtime-data"
PIDFILE="$ART/pids"
BPORT=6911
VPORT=6912
for p in "$BPORT" "$VPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 " in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用(lsof 查到监听者),不抢,退出" >&2; exit 1; }
done

for v in $(env | sed -n 's/^\(ANTHROPIC_[A-Za-z0-9_]*\|CU_ALLOW_[A-Za-z0-9_]*\|CLAUDE_CODE_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
unset http_proxy https_proxy all_proxy no_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY

mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/fixture-workspace"
node "$SUITE/helpers/fixtures.mjs" >/dev/null
: > "$PIDFILE"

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

# 沙箱配置:放行回环出站,其余出站全拒;回环上的 6677 / 8798 / 8799 再拒一次(后规则优先)。
cat > "$ART/net-deny.sb" <<'EOF'
(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))
(deny network-outbound (remote ip "localhost:6677") (remote ip "localhost:6689") (remote ip "localhost:6710") (remote ip "localhost:8788") (remote ip "localhost:8789") (remote ip "localhost:8798") (remote ip "localhost:8799"))
EOF

# 后端:端口由本脚本写死;预加载只加在后端进程上;关文件监听;外网出站被沙箱挡掉。
cd "$ROOT"
env HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" \
  PATH="$ART/fakebin:$PATH" \
  CGUI_FAKE_CLAUDE_DIR="$ROOT/home/fake-claude" \
  CGUI_DISABLE_FILE_WATCHER=1 CGUI_ENABLE_LOCAL_ROUTES=1 \
  nohup sandbox-exec -f "$ART/net-deny.sb" node --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js" > "$ROOT/server.log" 2>&1 &
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf --noproxy '*' -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  sleep 0.5
done
curl -sf --noproxy '*' -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null \
  || { echo "后端起不来(端口 $BPORT):看 $ROOT/server.log" >&2; exit 1; }

# 注意:不能写成 `( cd … && … & )`——那样 $! 是子 shell 的 pid,收尾时杀不到真正的 vite 进程。
cd "$WORKTREE/client"
env HOME="$ROOT/home" USERPROFILE="$ROOT/home" R213_BACKEND_PORT="$BPORT" \
  nohup node node_modules/vite/bin/vite.js --config "$SUITE/vite.isolated.config.mjs" \
    --host 127.0.0.1 --port "$VPORT" --strictPort > "$ROOT/vite.log" 2>&1 &
echo "vite $!" >> "$PIDFILE"
cd "$WORKTREE"
for _ in $(seq 1 120); do
  curl -sf --noproxy '*' -m 3 "http://127.0.0.1:$VPORT/" >/dev/null && break
  sleep 0.5
done
curl -sf --noproxy '*' -m 3 "http://127.0.0.1:$VPORT/" >/dev/null \
  || { echo "Vite 起不来(端口 $VPORT):看 $ROOT/vite.log" >&2; exit 1; }

BASE_URL="http://127.0.0.1:$VPORT"
echo "$BASE_URL" > "$ART/base-url"
echo "[R213] 隔离实例就绪:$BASE_URL(后端端口 $BPORT;数据根 $ROOT;pids 记在 $PIDFILE)"

if [ -n "${R213_HOLD:-}" ]; then
  while :; do sleep 2; done
fi

cd "$WORKTREE"
node -e 'try{require("fs").unlinkSync(process.argv[1])}catch{}' "$ART/results.json"
set +e
BASE_URL="$BASE_URL" npx playwright test -c "$SUITE/playwright.config.mjs" "$@" 2>&1 | tee "$ART/run.log"
RC="${PIPESTATUS[0]}"
set -e
node "$SUITE/helpers/summary.mjs" "$ART/results.json" || true
exit "$RC"
