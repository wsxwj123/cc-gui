#!/usr/bin/env bash
# r328-domestic-proxy 黑盒验收测试入口（28 条：T01–T28）
#
# 用法：
#   bash tests/acceptance/r328-domestic-proxy/run.sh
#   bash tests/acceptance/r328-domestic-proxy/run.sh --test-name-pattern=T06
#   bash tests/acceptance/r328-domestic-proxy/run.sh tests/acceptance/r328-domestic-proxy/01-tool-schema-sanitize.test.mjs
#
# 隔离：HOME / USERPROFILE / TMPDIR 全部指向独立目录 /private/var/tmp/cgui-r328-*；
#       所有动态端口严格限制在 6771–6799，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799；
#       不在 tests/acceptance/ 内留存任何日志、临时配置或产物。
set -uo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
for env_port_var in PORT API_PORT R328_PORT CGUI_TEST_API_PORT ANTHROPIC_PROXY_PORT OPENAI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*) echo "拒绝受保护端口 $env_port_var=$val" >&2; exit 1 ;;
    esac
  fi
done

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r328-XXXXXX")"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "临时隔离目录不合规: $RUN_ROOT" >&2
  exit 1
fi
mkdir -p "$RUN_ROOT/home/.claude" "$RUN_ROOT/home/.claude-gui" "$RUN_ROOT/tmp"
PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

# 清理干扰环境变量、宿主代理与敏感凭证
for v in $(env | sed -n 's/^\(\(ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\|OPENAI_API_KEY\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED CGUI_TAURI
export NO_PROXY="127.0.0.1,localhost,::1"
export no_proxy="127.0.0.1,localhost,::1"

cleanup() {
  local _name pid i alive
  if [ -f "$PIDFILE" ]; then
    while read -r _name pid; do
      [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    for i in 1 2 3 4 5 6 7 8; do
      alive=0
      while read -r _name pid; do
        if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
      done < "$PIDFILE"
      [ "$alive" = 0 ] && break
      sleep 0.25
    done
    while read -r _name pid; do
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

HAS_TEST_FILE=0
for arg in "$@"; do
  case "$arg" in
    *.test.mjs|*.test.js|*.spec.mjs) HAS_TEST_FILE=1 ;;
  esac
done

DEFAULT_FILES=(
  "$SUITE/01-tool-schema-sanitize.test.mjs"
  "$SUITE/02-tool-args-and-think.test.mjs"
  "$SUITE/03-ollama-num-ctx.test.mjs"
  "$SUITE/04-error-classification-and-timeout.test.mjs"
  "$SUITE/05-key-pool-api-and-runtime.test.mjs"
)

cd "$WORKTREE"
export HOME="$RUN_ROOT/home"
export USERPROFILE="$RUN_ROOT/home"
export TMPDIR="$RUN_ROOT/tmp"
export R328_RUN_ROOT="$RUN_ROOT"
export R328_PIDFILE="$PIDFILE"
export R328_WORKTREE="$WORKTREE"

if [ "$HAS_TEST_FILE" -eq 1 ]; then
  node --test --test-force-exit --test-concurrency=1 "$@"
else
  node --test --test-force-exit --test-concurrency=1 "$@" "${DEFAULT_FILES[@]}"
fi
rc=$?
exit "$rc"
