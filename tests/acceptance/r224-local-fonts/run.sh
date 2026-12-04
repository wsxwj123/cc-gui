#!/usr/bin/env bash
# 一条命令跑整套 r224(字体改由本机服务提供):先构建前端产物,再起隔离后端直出 client/dist,跑完只杀自己记录的 pid。
#   bash tests/acceptance/r224-local-fonts/run.sh [-g '关键字']
#   R224_HOLD=1 bash .../run.sh          # 只起实例不跑用例(调试用)
#   R224_SKIP_BUILD=1 bash .../run.sh    # 跳过前端构建(client/dist 已是当前代码的产物时用)
# 端口:后端 6991(写死);启动前 lsof 确认空闲,被占就退出;硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
# 隔离:HOME / USERPROFILE / CU_TEST_HOME 指到 .artifacts/runtime-data/home,后端带 tests/unit/q8-helpers/cu-preload.mjs;
#       后端套 sandbox-exec(禁一切对外网络与 /usr/bin/security);ANTHROPIC_* / CLAUDE_CODE_* / CU_ALLOW_* 与代理变量全部剥掉。
# 收尾:kill 只按 .artifacts/pids 里记录的 pid,绝不 pkill / 不按端口或进程名去杀。不要同时跑两份。
set -uo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd)"
ART="$SUITE/.artifacts"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ROOT="$ART/runtime-data"
PIDFILE="$ART/pids"
BPORT=6991
case " 6677 6689 6710 8788 8789 8798 8799 " in *" $BPORT "*) echo "拒绝端口 $BPORT" >&2; exit 1;; esac
[ -z "$(lsof -nP -iTCP:"$BPORT" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $BPORT 已被占用(lsof 查到监听者),不抢,退出" >&2; exit 1; }
for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)[A-Za-z0-9_]*'); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

mkdir -p "$ART" "$ROOT/home/.claude" "$ROOT/home/.claude-gui"
: > "$ROOT/server.stdout.log"; : > "$ROOT/server.stderr.log"

if [ -z "${R224_SKIP_BUILD:-}" ]; then
  echo "[R224] 构建前端产物(npm run build:local)..."
  ( cd "$WORKTREE" && npm run build:local > "$ART/build.log" 2>&1 ) || { echo "前端构建失败:看 $ART/build.log" >&2; tail -20 "$ART/build.log" >&2; exit 1; }
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "client/dist/index.html 不存在" >&2; exit 1; }

cat > "$ART/sandbox.sb" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF
cat > "$ART/start-backend.sh" <<SHEOF
#!/usr/bin/env bash
cd "$ROOT"
exec env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \\
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" \\
  sandbox-exec -f "$ART/sandbox.sb" node --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js" >> "$ROOT/server.stdout.log" 2>> "$ROOT/server.stderr.log"
SHEOF
chmod +x "$ART/start-backend.sh"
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
nohup bash "$ART/start-backend.sh" > /dev/null 2>&1 &
echo "backend $!" >> "$PIDFILE"
for _ in $(seq 1 60); do curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null || { echo "后端起不来(端口 $BPORT):看 $ROOT/server.stdout.log / server.stderr.log" >&2; exit 1; }

BASE_URL="http://127.0.0.1:$BPORT"
echo "[R224] 隔离实例就绪:$BASE_URL(数据根 $ROOT;pids $PIDFILE)"
if [ -n "${R224_HOLD:-}" ]; then while :; do perl -e 'select(undef,undef,undef,2)'; done; fi
set +e
cd "$WORKTREE"
BASE_URL="$BASE_URL" npx playwright test -c "$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "R224-EXIT $rc"
exit "$rc"
