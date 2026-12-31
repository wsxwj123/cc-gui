#!/usr/bin/env bash
# r391-fold-steer-collapse 纯黑盒验收测试一键入口（UI 套件）
#
# 用法：
#   bash tests/acceptance/r391-fold-steer-collapse/run.sh --list
#   bash tests/acceptance/r391-fold-steer-collapse/run.sh
#   bash tests/acceptance/r391-fold-steer-collapse/run.sh --filter T01
#   R391_FORCE_BUILD=1 bash tests/acceptance/r391-fold-steer-collapse/run.sh
#   R391_BROWSER=webkit bash tests/acceptance/r391-fold-steer-collapse/run.sh
#
# 隔离约定：
#   - 端口动态探测 6990–6999，硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
#   - 临时目录/日志/PID 落在 /private/var/tmp/cgui-r391-run-*，Playwright 产物写到主仓 .devflow/pw-results-r391/test-output
#   - 退出按 R391_PIDFILE 精确回收子进程并清理临时目录，严禁按端口/进程名批量杀
set -euo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

resolve_main_repo() {
  local common_dir
  common_dir="$(git -C "$WORKTREE" rev-parse --git-common-dir 2>/dev/null || true)"
  if [ -n "$common_dir" ]; then
    case "$common_dir" in
      /*|[A-Za-z]:/*|[A-Za-z]:\\*) ;;
      *) common_dir="$WORKTREE/$common_dir" ;;
    esac
    if [ -d "$common_dir" ]; then
      (cd "$common_dir" && cd .. && pwd)
      return 0
    fi
  fi
  case "$WORKTREE" in
    */.claude/worktrees/*) (cd "$WORKTREE/../../.." && pwd) ;;
    *) printf '%s\n' "$WORKTREE" ;;
  esac
}
MAIN_REPO="$(resolve_main_repo)"

LIST_ONLY=0
FILTER_PATTERN=""
PW_EXTRA_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --list|-l)
      LIST_ONLY=1
      shift
      ;;
    --filter|-g|--grep|--test-name-pattern)
      if [ $# -lt 2 ]; then
        echo "[R391] $1 需要提供匹配模式" >&2
        exit 2
      fi
      FILTER_PATTERN="$2"
      shift 2
      ;;
    --filter=*|--grep=*|--test-name-pattern=*)
      FILTER_PATTERN="${1#*=}"
      shift
      ;;
    *)
      PW_EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
for env_port_var in CGUI_PORT API_PORT R391_PORT CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  [ -z "$val" ] && continue
  case "$PROTECTED_PORTS" in
    *" $val "*)
      echo "[R391] 拒绝受保护端口环境变量 ${env_port_var}=${val}" >&2
      exit 1
      ;;
  esac
done

BROWSER_RAW="$(printf '%s' "${R391_BROWSER:-chromium}" | tr '[:upper:]' '[:lower:]')"
case "$BROWSER_RAW" in
  chromium|webkit) BROWSER_NAME="$BROWSER_RAW" ;;
  *)
    echo "[R391] 不支持的 R391_BROWSER=${R391_BROWSER}（仅支持 chromium|webkit）" >&2
    exit 2
    ;;
esac

OUT_BASE="${R391_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r391/test-output}"

if [ "$LIST_ONLY" -eq 1 ]; then
  cd "$WORKTREE"
  PW_ARGS=(--config="$SUITE/playwright.config.mjs" --list)
  if [ -n "$FILTER_PATTERN" ]; then PW_ARGS+=(-g "$FILTER_PATTERN"); fi
  R391_BROWSER="$BROWSER_NAME" R391_OUTPUT_DIR="$OUT_BASE" npx playwright test "${PW_ARGS[@]}"
  exit 0
fi

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r391-run-XXXXXX")"
mkdir -p "$RUN_ROOT/tmp" "$OUT_BASE"
PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

HOST_HOME="${HOME:-}"
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -n "$HOST_HOME" ]; then
  if [ -d "$HOST_HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/Library/Caches/ms-playwright"
  elif [ -d "$HOST_HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/.cache/ms-playwright"
  fi
fi

for v in $(env | sed -n 's/^\(\(ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\|CGUI_GEMINI_\|GEMINI_PROXY_\|OPENAI_API_KEY\|TUNNEL_TOKEN\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS CGUI_TAURI
export NO_PROXY="127.0.0.1,localhost,::1"
export no_proxy="127.0.0.1,localhost,::1"

cleanup() {
  local _name pid i alive
  if [ -f "$PIDFILE" ]; then
    while read -r _name pid; do
      if [ -n "${pid:-}" ]; then
        kill -- "-$pid" 2>/dev/null || true
        kill "$pid" 2>/dev/null || true
      fi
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
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
        kill -9 -- "-$pid" 2>/dev/null || true
        kill -9 "$pid" 2>/dev/null || true
      fi
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export TMPDIR="$RUN_ROOT/tmp"
export R391_RUN_ROOT="$RUN_ROOT"
export R391_PIDFILE="$PIDFILE"
export R391_OUTPUT_DIR="$OUT_BASE"
export R391_BROWSER="$BROWSER_NAME"

if [ "${R391_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R391] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R391] client/dist/index.html 不存在" >&2; exit 1; }

cd "$WORKTREE"
PW_ARGS=(--config="$SUITE/playwright.config.mjs")
if [ -n "$FILTER_PATTERN" ]; then
  PW_ARGS+=(-g "$FILTER_PATTERN")
fi
if [ "${#PW_EXTRA_ARGS[@]}" -gt 0 ]; then
  PW_ARGS+=("${PW_EXTRA_ARGS[@]}")
fi
set +e
npx playwright test "${PW_ARGS[@]}"
rc=$?
set -e
echo "R391-EXIT $rc"
exit "$rc"
