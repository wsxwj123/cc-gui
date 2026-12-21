#!/usr/bin/env bash
# r483-5-win-cu 黑盒平台契约验收测试入口（25 条：B01–B25）
#
# 用法：
#   bash tests/acceptance/r483-5-win-cu/run.sh
#   bash tests/acceptance/r483-5-win-cu/run.sh --test-reporter=spec
#   bash tests/acceptance/r483-5-win-cu/run.sh tests/acceptance/r483-5-win-cu/darwin-regression.test.mjs
#
# 隔离：HOME / USERPROFILE / CU_TEST_HOME / TMPDIR 全部指向独立短临时目录；
#       硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799；
#       收尾仅按自记录 PID 文件清理，不按端口或进程名批量杀。
set -uo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ART="$SUITE/.artifacts"
mkdir -p "$ART"

# 短临时目录（规避 macOS unix socket 103 字节路径上限，且不污染用户真实家目录与仓库树）
TMPBASE="/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
SHORT_ROOT="$(mktemp -d "$TMPBASE/r483w.XXXXXX")"
if [ ! -d "$SHORT_ROOT" ] || [ -L "$SHORT_ROOT" ]; then
  echo "临时隔离目录不合规: $SHORT_ROOT" >&2
  exit 1
fi
ROOT="$SHORT_ROOT/run"
mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/tmp" "$ROOT/pipes"

PIDFILE="$ART/pids.$$"
: > "$PIDFILE"

# 防止外部传入受保护端口
for env_port_var in PORT API_PORT R483_PORT CGUI_TEST_API_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case " 6677 6689 6710 8788 8789 8798 8799 " in
      *" $val "*) echo "拒绝受保护端口 $env_port_var=$val" >&2; exit 1 ;;
    esac
  fi
done

# 清理干扰环境变量，隔离网络代理与敏感凭证
for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY="127.0.0.1,localhost"
export no_proxy="127.0.0.1,localhost"

cleanup() {
  local name pid i alive
  if [ -f "$PIDFILE" ]; then
    while read -r name pid; do
      [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    for i in 1 2 3 4 5 6 7 8; do
      alive=0
      while read -r name pid; do
        if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
      done < "$PIDFILE"
      [ "$alive" = 0 ] && break
      sleep 0.25
    done
    while read -r name pid; do
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
    done < "$PIDFILE"
    rm -f "$PIDFILE" 2>/dev/null || true
  fi
  node -e 'for (const p of process.argv.slice(1)) require("fs").rmSync(p, { recursive: true, force: true });' "$SHORT_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 区分用户是否显式传入了测试文件，以便透传 --test-reporter 等参数给 node --test
HAS_TEST_FILE=0
for arg in "$@"; do
  case "$arg" in
    *.test.mjs|*.test.js|*.spec.mjs) HAS_TEST_FILE=1 ;;
  esac
done

DEFAULT_FILES=(
  "$SUITE/win-runtime.test.mjs"
  "$SUITE/win-apps.test.mjs"
  "$SUITE/win-http-access.test.mjs"
  "$SUITE/darwin-regression.test.mjs"
)

cd "$WORKTREE"
export HOME="$ROOT/home"
export USERPROFILE="$ROOT/home"
export CU_TEST_HOME="$ROOT/home"
export TMPDIR="$ROOT/tmp"
export R483_SHORT_ROOT="$SHORT_ROOT"
export R483_PIDFILE="$PIDFILE"
export R483_WORKTREE="$WORKTREE"

if [ "$HAS_TEST_FILE" -eq 1 ]; then
  node --test --test-concurrency=1 "$@"
else
  node --test --test-concurrency=1 "$@" "${DEFAULT_FILES[@]}"
fi
rc=$?
exit "$rc"
