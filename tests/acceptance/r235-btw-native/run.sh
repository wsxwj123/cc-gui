#!/usr/bin/env bash
# r235-btw-native 验收套件:一条命令跑完。
#   bash tests/acceptance/r235-btw-native/run.sh                                   # 全量
#   bash tests/acceptance/r235-btw-native/run.sh --test-name-pattern='^B05 '       # 额外参数原样转给 node --test
# 环境变量 R235_JUNIT:设了就同时把 junit 报告写到该路径。
# 自己做:在系统临时目录(物理路径,不在项目目录树下)建隔离家目录 → 起隔离后端(7761,套沙箱:默认禁出站,只放行假上游 7762)
#         → 用例进程里起假上游(7762)→ 后端起真实命令行(继承沙箱)→ 跑完只结束自己起的进程(按记录的进程号及其子孙)。
# 不删任何目录;硬拒 6677 6689 6710 8788 8789 8798 8799;不连 7890 / 7897,不连外网。
set -uo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd -P)"
WORKTREE="$(cd "$SUITE/../../.." && pwd -P)"
BPORT=7761
UPORT=7762
CLAUDE_BIN_DIR=/Users/wsxwj/.npm-global/bin

for p in "$BPORT" "$UPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 7890 7897 " in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用,不抢,退出" >&2; exit 1; }
done
[ -x "$CLAUDE_BIN_DIR/claude" ] || { echo "环境不满足:找不到真实命令行 $CLAUDE_BIN_DIR/claude" >&2; exit 1; }
[ -x /usr/bin/sandbox-exec ] || { echo "环境不满足:没有 sandbox-exec,拒绝裸跑" >&2; exit 1; }
for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)[A-Za-z0-9_]*'); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

TMPREAL="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
ROOT="$(mktemp -d "$TMPREAL/r235-btw-native.XXXXXX")"
ROOT="$(cd "$ROOT" && pwd -P)"
mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/ws" "$ROOT/tmp" "$ROOT/logs"
printf '{ "model": "claude-sonnet-4-6", "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:%s", "ANTHROPIC_AUTH_TOKEN": "sk-ant-fake-r235" } }\n' "$UPORT" > "$ROOT/home/.claude/settings.json"
cat > "$ROOT/sandbox.sb" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$UPORT"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF

BACKEND_PID=""
descendants() { ps -axo pid=,ppid= | awk -v root="$1" '{p[$1]=$2} END{for(i in p){x=i;while(x!=""&&x!=0){if(p[x]==root){print i;break};x=p[x]}}}'; }
cleanup() {
  [ -n "$BACKEND_PID" ] || return 0
  local kids; kids="$(descendants "$BACKEND_PID" | tr '\n' ' ')"
  kill "$BACKEND_PID" 2>/dev/null || true
  for k in $kids; do kill "$k" 2>/dev/null || true; done
  for _ in 1 2 3 4 5 6 7 8; do
    local alive=0; for k in $BACKEND_PID $kids; do kill -0 "$k" 2>/dev/null && alive=1; done
    [ "$alive" = 0 ] && break; perl -e 'select(undef,undef,undef,0.5)'
  done
  for k in $BACKEND_PID $kids; do kill -0 "$k" 2>/dev/null && kill -9 "$k" 2>/dev/null; done
  return 0
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$ROOT"
env -u ANTHROPIC_MODEL -u CLAUDE_CODE_OAUTH_TOKEN \
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" TMPDIR="$ROOT/tmp/" CGUI_DISABLE_FILE_WATCHER=1 \
  PATH="/usr/bin:/bin:/usr/sbin:/sbin:$(dirname "$(command -v node)"):$CLAUDE_BIN_DIR" \
  ANTHROPIC_BASE_URL="http://127.0.0.1:$UPORT" ANTHROPIC_API_KEY="sk-ant-fake-r235" DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  nohup sandbox-exec -f "$ROOT/sandbox.sb" node --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js" > "$ROOT/logs/server.stdout.log" 2> "$ROOT/logs/server.stderr.log" &
BACKEND_PID=$!
for _ in $(seq 1 60); do curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null || { echo "后端起不来(端口 $BPORT):看 $ROOT/logs/server.stderr.log" >&2; exit 1; }
lsof -nP -iTCP:"$BPORT" -sTCP:LISTEN -t 2>/dev/null | grep -qx "$BACKEND_PID" || { echo "端口 $BPORT 上的监听者不是本实例(pid $BACKEND_PID)" >&2; exit 1; }
echo "[R235] 隔离后端就绪 127.0.0.1:$BPORT(pid $BACKEND_PID);数据根 $ROOT"

cd "$WORKTREE"
REPORTERS=(--test-reporter=spec --test-reporter-destination=stdout)
if [ -n "${R235_JUNIT:-}" ]; then REPORTERS+=(--test-reporter=junit "--test-reporter-destination=$R235_JUNIT"); fi
R235_ROOT="$ROOT" R235_BACKEND_PID="$BACKEND_PID" HOME="$ROOT/home" \
  node --test --test-concurrency=1 "${REPORTERS[@]}" "$@" "$SUITE"/*.test.mjs
rc=$?
echo "R235-EXIT $rc(后端日志 $ROOT/logs/server.stderr.log)"
exit "$rc"
