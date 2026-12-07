#!/usr/bin/env bash
# 一条命令跑整套 r217:自己起隔离后端 + Vite 源码直出(不用 client/dist,不需要先 build),跑完只杀自己记录的 pid。
#
#   bash tests/acceptance/r217-native-rollback/run.sh                       # 全量
#   bash .../run.sh --reporter=line,json                                         # 额外参数原样转给 npx playwright test
#   PLAYWRIGHT_JSON_OUTPUT_NAME=/path/out.json bash .../run.sh --reporter=line,json
#   bash .../run.sh -g 'A5'                                                      # 只跑某几条
#   R217_HOLD=1 bash .../run.sh                                                  # 只起实例不跑用例(调试用)
#   R217_WRITE_BASELINE=1 bash .../run.sh -g 'A1 普通会话'                         # 重写 A1 基准 baseline/a1-messages.json:只在改动前的代码上做,与代码一起提交
#
# 端口:后端 6927、开发服务器 6928(写死);启动前用 lsof 确认空闲,被占就退出。硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
# 隔离:HOME 与 USERPROFILE 指到本套件 .artifacts/runtime-data/home;后端带 tests/unit/q8-helpers/cu-preload.mjs 预加载;
#       快照大小阈值注入成 64 KB(CGUI_CHECKPOINT_MAX_BYTES,同 r120):只有带 big.bin 的大目录夹具会弹「要不要保存快照」的询问(P5 用),其余用例的工作区只有几个字节,不受影响;
#       后端套 sandbox-exec(禁一切对外网络与 /usr/bin/security);PATH 最前面挂假 claude;ANTHROPIC_* / CU_ALLOW_* 全部剥掉。
# 收尾:kill 只按 .artifacts/pids 里记录的 pid,绝不 pkill / 不按端口或进程名去杀。
# 本套件不要和别的验收套件同时运行,也不要同时跑两份。
set -uo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
ART="$SUITE/.artifacts"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ROOT="$ART/runtime-data"
PIDFILE="$ART/pids"
BPORT=6927
VPORT=6928
for p in "$BPORT" "$VPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 " in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用(lsof 查到监听者),不抢,退出" >&2; exit 1; }
done

for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)[A-Za-z0-9_]*'); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

mkdir -p "$ART"
cat > "$ART/sandbox.sb" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF
mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui"
node "$SUITE/helpers/fixtures.mjs" >/dev/null || { echo "夹具生成失败" >&2; exit 1; }
: > "$PIDFILE"

cleanup() {
  local name pid i alive
  [ -f "$PIDFILE" ] || return 0
  while read -r name pid; do [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true; done < "$PIDFILE"
  for i in 1 2 3 4 5 6 7 8 9 10; do
    alive=0
    while read -r name pid; do if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi; done < "$PIDFILE"
    [ "$alive" = 0 ] && break
    perl -e 'select(undef,undef,undef,0.5)'
  done
  while read -r name pid; do if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi; done < "$PIDFILE"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

set -e
cd "$ROOT"
env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY \
  -u CLAUDE_CODE_OAUTH_TOKEN \
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" \
  PATH="$ART/fakebin:$PATH" \
  CGUI_FAKE_CLAUDE_DIR="$ROOT/home/fake-claude" CGUI_DISABLE_FILE_WATCHER=1 \
  CGUI_CHECKPOINT_MAX_BYTES=65536 \
  nohup sandbox-exec -f "$ART/sandbox.sb" node --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js" > "$ROOT/server.stdout.log" 2> "$ROOT/server.stderr.log" &
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.5)'
done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null \
  || { echo "后端起不来(端口 $BPORT):看 $ROOT/server.stdout.log / server.stderr.log" >&2; exit 1; }

# 不能写成 `( cd … && … & )`——那样 $! 是子 shell 的 pid,收尾时杀不到真正的 vite 进程。
cd "$WORKTREE/client"
env HOME="$ROOT/home" USERPROFILE="$ROOT/home" R217_BACKEND_PORT="$BPORT" \
  nohup node node_modules/vite/bin/vite.js --config "$SUITE/vite.isolated.config.mjs" \
    --host 127.0.0.1 --port "$VPORT" --strictPort > "$ROOT/vite.log" 2>&1 &
echo "vite $!" >> "$PIDFILE"
cd "$WORKTREE"
for _ in $(seq 1 120); do
  curl -sf -m 3 "http://127.0.0.1:$VPORT/" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.5)'
done
curl -sf -m 3 "http://127.0.0.1:$VPORT/" >/dev/null \
  || { echo "Vite 起不来(端口 $VPORT):看 $ROOT/vite.log" >&2; exit 1; }

BASE_URL="http://127.0.0.1:$VPORT"
echo "$BASE_URL" > "$ART/base-url"
echo "[R217] 隔离实例就绪:$BASE_URL(后端端口 $BPORT;数据根 $ROOT;pids 记在 $PIDFILE)"

if [ -n "${R217_HOLD:-}" ]; then
  while :; do perl -e 'select(undef,undef,undef,2)'; done
fi

cd "$WORKTREE"
set +e
BASE_URL="$BASE_URL" R217_BACKEND_PORT="$BPORT" npx playwright test -c "$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "R217-EXIT $rc"
exit "$rc"
