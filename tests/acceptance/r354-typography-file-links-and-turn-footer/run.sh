#!/usr/bin/env bash
# r354-typography-file-links-and-turn-footer 纯黑盒验收测试一键入口（共 22 条：B01–B22）
#
# 用法：
#   bash tests/acceptance/r354-typography-file-links-and-turn-footer/run.sh --list
#   R354_BROWSER=chromium bash tests/acceptance/r354-typography-file-links-and-turn-footer/run.sh --list
#   R354_BROWSER=webkit   bash tests/acceptance/r354-typography-file-links-and-turn-footer/run.sh --list
#   R354_BROWSER=chromium bash tests/acceptance/r354-typography-file-links-and-turn-footer/run.sh
#   R354_BROWSER=webkit   bash tests/acceptance/r354-typography-file-links-and-turn-footer/run.sh
#   bash tests/acceptance/r354-typography-file-links-and-turn-footer/run.sh --filter B01
#   R354_FORCE_BUILD=1 bash tests/acceptance/r354-typography-file-links-and-turn-footer/run.sh
#
# 端口与清理隔离：
#   - 独占测试端口段 6811–6839
#   - 硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799 及其他套件端口段
#   - Playwright 产物统一输出到主仓 .devflow/pw-results-r354/test-output（严禁写入 tests/acceptance/）
#   - 收尾按 R354_PIDFILE 精确回收全部子进程并清理临时目录（严禁按端口或进程名批量杀）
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
EXTRA_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --list|-l)
      LIST_ONLY=1
      shift
      ;;
    --filter)
      if [ $# -lt 2 ]; then
        echo "[R354] --filter 需要提供匹配模式" >&2
        exit 2
      fi
      FILTER_PATTERN="$2"
      shift 2
      ;;
    --filter=*)
      FILTER_PATTERN="${1#--filter=}"
      shift
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
check_port_value() {
  local name="$1"
  local val="$2"
  [ -z "$val" ] && return 0
  if ! [[ "$val" =~ ^[0-9]+$ ]]; then
    echo "[R354] 拒绝非法端口环境变量 ${name}=${val}" >&2
    exit 1
  fi
  case "$PROTECTED_PORTS" in
    *" $val "*)
      echo "[R354] 拒绝受保护端口环境变量 ${name}=${val}（本套件独占区间 6811–6839）" >&2
      exit 1
      ;;
  esac
  if [ "$val" -lt 6811 ] || [ "$val" -gt 6839 ]; then
    echo "[R354] 拒绝越界端口环境变量 ${name}=${val}（仅允许独占区间 6811–6839）" >&2
    exit 1
  fi
}

for env_port_var in PORT CGUI_PORT API_PORT R354_PORT CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  check_port_value "$env_port_var" "${!env_port_var:-}"
done

if [ -n "${R354_BASE_URL:-}" ]; then
  url_port="$(node -e 'try { const u = new URL(process.argv[1]); process.stdout.write(String(u.port || "")); } catch { process.stdout.write("INVALID"); }' "$R354_BASE_URL")"
  if [ "$url_port" = "INVALID" ] || [ -z "$url_port" ]; then
    echo "[R354] 拒绝非法 R354_BASE_URL=${R354_BASE_URL}" >&2
    exit 1
  fi
  check_port_value "R354_BASE_URL(port)" "$url_port"
fi

BROWSER_RAW="$(printf '%s' "${R354_BROWSER:-all}" | tr '[:upper:]' '[:lower:]')"
case "$BROWSER_RAW" in
  chromium|webkit|all) BROWSER_NAME="$BROWSER_RAW" ;;
  *)
    echo "[R354] 不支持的 R354_BROWSER=${R354_BROWSER}（仅支持 chromium|webkit|all）" >&2
    exit 2
    ;;
esac

OUT_BASE="${R354_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r354/test-output}"

if [ "$LIST_ONLY" -eq 1 ]; then
  cd "$WORKTREE"
  PW_ARGS=(--config="$SUITE/playwright.config.mjs" --list)
  if [ -n "$FILTER_PATTERN" ]; then
    PW_ARGS+=(-g "$FILTER_PATTERN")
  fi
  R354_BROWSER="$BROWSER_NAME" R354_OUTPUT_DIR="$OUT_BASE" npx playwright test "${PW_ARGS[@]}"
  exit 0
fi

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r354-run-XXXXXX")"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "[R354] 临时隔离目录不合规: $RUN_ROOT" >&2
  exit 1
fi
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
export R354_RUN_ROOT="$RUN_ROOT"
export R354_PIDFILE="$PIDFILE"
export R354_OUTPUT_DIR="$OUT_BASE"
export R354_BROWSER="$BROWSER_NAME"

if [ "${R354_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R354] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R354] client/dist/index.html 不存在" >&2; exit 1; }

cd "$WORKTREE"
PW_ARGS=(--config="$SUITE/playwright.config.mjs")
if [ -n "$FILTER_PATTERN" ]; then
  PW_ARGS+=(-g "$FILTER_PATTERN")
fi
if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then
  PW_ARGS+=("${EXTRA_ARGS[@]}")
fi

echo "[R354] 运行黑盒验收测试（browser=${BROWSER_NAME}）..."
set +e
npx playwright test "${PW_ARGS[@]}"
OVERALL_RC=$?
set -e

echo "R354-EXIT $OVERALL_RC"
exit "$OVERALL_RC"
