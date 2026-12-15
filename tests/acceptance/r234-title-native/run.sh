#!/usr/bin/env bash
# r234-title-native 验收套件,一条命令:
#   bash tests/acceptance/r234-title-native/run.sh                                   # 全量
#   bash tests/acceptance/r234-title-native/run.sh --test-name-pattern='^T3 '        # 额外参数原样转给 node --test
# 环境变量 R234_JUNIT:设了就同时把 junit 报告写到该路径。
# 端口:后端 7751、假上游 7752(写死;启动前 lsof 确认空闲,被占就退出)。硬拒 6677 6689 6710 8788 8789 8798 8799;不连 7890 / 7897。
# 隔离:家目录与临时目录都在系统临时目录的物理路径下(不在项目目录树下);后端连同它起的真实命令行一起套 sandbox-exec,
#       默认禁一切出站,只放行本机假上游端口 7752 与后端端口 7751;不设 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC(命令行要自己起标题)。
# 收尾:只按记录的 pid 结束自己起的后端;不删任何目录(留给系统清理)。不要和别的验收套件同时跑,也不要同时跑两份。
set -uo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd -P)"
WORKTREE="$(cd "$SUITE/../../.." && pwd -P)"
BPORT=7751
UPORT=7752
CLAUDE_BIN="${R234_CLAUDE_BIN:-/Users/wsxwj/.npm-global/bin/claude}"

for p in "$BPORT" "$UPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 7890 7897 " in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用,不抢,退出" >&2; exit 1; }
done
[ -x "$CLAUDE_BIN" ] || { echo "环境不满足:找不到真实命令行 $CLAUDE_BIN" >&2; exit 1; }
[ -x /usr/bin/sandbox-exec ] || { echo "环境不满足:没有 sandbox-exec,拒绝裸跑真实命令行" >&2; exit 1; }
for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)[A-Za-z0-9_]*'); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

TMPREAL="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
ROOT="$(mktemp -d "$TMPREAL/r234-title-native.XXXXXX")"
ROOT="$(cd "$ROOT" && pwd -P)"
mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/ws" "$ROOT/tmp"
# 后端起命令行时的环境取自家目录 settings.json 的 env(进程环境里的 ANTHROPIC_* 不会原样传下去,实测命令行因此没有凭据):
# 上游地址指向本机假上游,Key 是假的,小模型用一个假名字以便在上游日志里认出起标题请求用的模型。
cat > "$ROOT/home/.claude/settings.json" <<STEOF
{ "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:$UPORT", "ANTHROPIC_API_KEY": "sk-ant-fake-r234", "ANTHROPIC_DEFAULT_HAIKU_MODEL": "r234-haiku-fake", "DISABLE_AUTOUPDATER": "1" } }
STEOF
cat > "$ROOT/sandbox.sb" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$UPORT"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF

BACKEND_PID=""
cleanup() {
  if [ -n "$BACKEND_PID" ]; then
    kill "$BACKEND_PID" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$BACKEND_PID" 2>/dev/null || break; perl -e 'select(undef,undef,undef,0.5)'; done
    kill -0 "$BACKEND_PID" 2>/dev/null && kill -9 "$BACKEND_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$ROOT"
env HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" TMPDIR="$ROOT/tmp/" CGUI_DISABLE_FILE_WATCHER=1 \
  PATH="$(dirname "$CLAUDE_BIN"):$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin" \
  ANTHROPIC_BASE_URL="http://127.0.0.1:$UPORT" ANTHROPIC_API_KEY="sk-ant-fake-r234" ANTHROPIC_DEFAULT_HAIKU_MODEL="r234-haiku-fake" DISABLE_AUTOUPDATER=1 \
  nohup sandbox-exec -f "$ROOT/sandbox.sb" node --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js" > "$ROOT/server.stdout.log" 2> "$ROOT/server.stderr.log" &
BACKEND_PID=$!
for _ in $(seq 1 60); do curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null || { echo "后端起不来(端口 $BPORT):看 $ROOT/server.stderr.log" >&2; exit 1; }
echo "[R234] 隔离后端就绪 127.0.0.1:$BPORT(pid $BACKEND_PID);数据根 $ROOT"

REPORTERS=(--test-reporter=spec --test-reporter-destination=stdout)
if [ -n "${R234_JUNIT:-}" ]; then REPORTERS+=(--test-reporter=junit "--test-reporter-destination=$R234_JUNIT"); fi
cd "$WORKTREE"
R234_ROOT="$ROOT" HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" TMPDIR="$ROOT/tmp/" \
  node --test --test-concurrency=1 "${REPORTERS[@]}" "$@" "$SUITE/title.test.mjs"
rc=$?
echo "[R234] node --test 退出码 $rc(后端日志 $ROOT/server.stderr.log)"
exit "$rc"
