#!/usr/bin/env bash
# r255-proxy-hardening 黑盒验收测试入口（23 条：C01–C23）
#
# 用法：
#   bash tests/acceptance/r255-proxy-hardening/run.sh
#   bash tests/acceptance/r255-proxy-hardening/run.sh --test-reporter=spec
#   bash tests/acceptance/r255-proxy-hardening/run.sh tests/acceptance/r255-proxy-hardening/redaction-obfuscation.test.mjs
#
# 隔离：HOME / USERPROFILE / TMPDIR 全部指向独立短临时目录 /tmp/r255.XXXXXX；
#       硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799；
#       不在 tests/acceptance/ 下生成任何持久化产物或 .artifacts 残余文件。
set -uo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

# 防止外部传入受保护端口
for env_port_var in PORT API_PORT R255_PORT CGUI_TEST_API_PORT ANTHROPIC_PROXY_PORT OPENAI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case " 6677 6689 6710 8788 8789 8798 8799 " in
      *" $val "*) echo "拒绝受保护端口 $env_port_var=$val" >&2; exit 1 ;;
    esac
  fi
done

# 独立隔离临时目录（不污染用户家目录，也不在仓库或 tests/acceptance 下留下任何产物）
TMPBASE="/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
SHORT_ROOT="$(mktemp -d "$TMPBASE/r255.XXXXXX")"
if [ ! -d "$SHORT_ROOT" ] || [ -L "$SHORT_ROOT" ]; then
  echo "临时隔离目录不合规: $SHORT_ROOT" >&2
  exit 1
fi
ROOT="$SHORT_ROOT/run"
mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/tmp"

PIDFILE="$SHORT_ROOT/pids.$$"
: > "$PIDFILE"

# 清理干扰环境变量、网络代理与敏感凭证
for v in $(env | sed -n 's/^\(\(ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED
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
  "$SUITE/anthropic-stream-boundaries.test.mjs"
  "$SUITE/anthropic-read-failure-timeout.test.mjs"
  "$SUITE/openai-and-timing.test.mjs"
  "$SUITE/redaction-obfuscation.test.mjs"
)

cd "$WORKTREE"
export HOME="$ROOT/home"
export USERPROFILE="$ROOT/home"
export TMPDIR="$ROOT/tmp"
export R255_SHORT_ROOT="$SHORT_ROOT"
export R255_PIDFILE="$PIDFILE"
export R255_WORKTREE="$WORKTREE"

if [ "$HAS_TEST_FILE" -eq 1 ]; then
  node --test --test-force-exit --test-concurrency=1 "$@"
else
  node --test --test-force-exit --test-concurrency=1 "$@" "${DEFAULT_FILES[@]}"
fi
rc=$?
exit "$rc"
