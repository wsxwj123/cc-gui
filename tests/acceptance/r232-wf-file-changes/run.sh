#!/usr/bin/env bash
# r232 验收,一条命令:
#   bash tests/acceptance/r232-wf-file-changes/run.sh                                  # 全量
#   bash tests/acceptance/r232-wf-file-changes/run.sh --test-name-pattern='^C3 '      # 额外参数原样转给 node --test
# 环境变量 R232_JUNIT:设了就同时把 junit 报告写到该路径;没设只出 spec。
# 自己做:mktemp 建隔离家目录(系统临时目录,物理路径)→ 起隔离后端(端口 6983)→ 跑用例 → 只结束自己起的后端进程。
# 不删任何目录(临时目录留给系统清理);硬拒 6677 6689 6710 8788 8789 8798 8799;不连外网。
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd -P)"
WORKTREE="$(cd "$SUITE/../../.." && pwd -P)"
API_PORT=6983

case " 6677 6689 6710 8788 8789 8798 8799 " in *" $API_PORT "*) echo "拒绝端口 $API_PORT" >&2; exit 1;; esac
if lsof -nP -iTCP:"$API_PORT" -sTCP:LISTEN -t >/dev/null 2>&1; then
  echo "端口 $API_PORT 已被占用,不启动" >&2; exit 1
fi

for v in $(env | sed -n 's/^\(CU_ALLOW_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done

TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}"
ROOT_RAW="$(mktemp -d "$TMP_BASE/cgui-acc-r232-XXXXXX")"
ROOT="$(cd "$ROOT_RAW" && pwd -P)"
HOME_DIR="$ROOT/home"
LOGS="$ROOT/logs"
mkdir -p "$HOME_DIR/.claude/projects" "$LOGS"

API_PID=""
cleanup() {
  # 只结束本套件自己起的后端(按记录的进程号)
  if [ -n "$API_PID" ]; then kill "$API_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$ROOT"
env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
  HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$API_PORT" CGUI_DISABLE_FILE_WATCHER=1 \
  nohup node --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js" > "$LOGS/server.log" 2>&1 &
API_PID=$!

for _ in $(seq 1 60); do
  curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$API_PORT/api/health" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.5)'
done
kill -0 "$API_PID" 2>/dev/null || { echo "实例进程已退出:看 $LOGS/server.log" >&2; exit 1; }
lsof -nP -iTCP:"$API_PORT" -sTCP:LISTEN -t 2>/dev/null | grep -qx "$API_PID" \
  || { echo "端口 $API_PORT 上的监听者不是本实例(pid $API_PID)" >&2; exit 1; }
echo "[R232] 隔离实例就绪:http://127.0.0.1:$API_PORT(pid $API_PID,HOME=$HOME_DIR)"

cd "$WORKTREE"
REPORTERS=(--test-reporter=spec --test-reporter-destination=stdout)
if [ -n "${R232_JUNIT:-}" ]; then
  REPORTERS+=(--test-reporter=junit "--test-reporter-destination=$R232_JUNIT")
fi
set +e
R232_BASE="http://127.0.0.1:$API_PORT" R232_HOME="$HOME_DIR" \
  node --test "${REPORTERS[@]}" "$@" "$SUITE/file-changes.test.mjs"
CODE=$?
set -e
echo "[R232] node --test 退出码 $CODE(实例 pid $API_PID,日志 $LOGS/server.log)"
exit $CODE
