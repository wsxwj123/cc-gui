#!/usr/bin/env bash
# r335b-tray-icon-and-quit 纯黑盒验收测试一键入口（共 13 条：T01–T13）
#
# 用法：
#   bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --list
#   R335B_BROWSER=webkit bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --list
#   bash tests/acceptance/r335b-tray-icon-and-quit/run.sh
#   R335B_BROWSER=webkit bash tests/acceptance/r335b-tray-icon-and-quit/run.sh
#   bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --api-only
#   bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --ui-only
#   bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --filter T01
#   R335B_FORCE_BUILD=1 bash tests/acceptance/r335b-tray-icon-and-quit/run.sh
#
# 隔离红线：
#   - 独占端口段 6741–6769，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
#   - 隔离临时目录固定位于 /private/var/tmp/cgui-r335b-runtime-$$，EXIT/INT/TERM 按记录 PID 精确清理
#   - Playwright outputDir 固定写至主仓 .devflow/pw-results-r335b/test-output，不污染 tests/acceptance/
set -uo pipefail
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
OUT_BASE="${R335B_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r335b/test-output}"

API_FILE="$SUITE/01-api-close-behavior-and-health.test.mjs"
UI_FILE="$SUITE/02-ui-close-behavior-and-quit.spec.mjs"
PW_CONFIG="$SUITE/playwright.config.mjs"

LIST_ONLY=0
RUN_API=1
RUN_UI=1
FILTER_PATTERN=""
EXTRA_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --list|-l)
      LIST_ONLY=1
      shift
      ;;
    --api-only)
      RUN_API=1
      RUN_UI=0
      shift
      ;;
    --ui-only)
      RUN_API=0
      RUN_UI=1
      shift
      ;;
    --filter)
      if [ $# -lt 2 ]; then
        echo "[R335B] --filter 需要提供匹配模式" >&2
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

# 始终硬拦截受保护端口环境变量
PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
for env_port_var in PORT CGUI_PORT API_PORT R335B_PORT CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*)
        echo "[R335B] 拒绝受保护端口环境变量 ${env_port_var}=${val}" >&2
        exit 1
        ;;
    esac
  fi
done

list_api_tests() {
  node -e '
    const fs = require("node:fs"), path = require("node:path");
    const file = process.argv[1];
    const text = fs.readFileSync(file, "utf8");
    const rel = path.basename(file);
    let count = 0;
    for (const m of text.matchAll(/^test\(\s*([\x27"])(.+?)\1\s*,/gm)) {
      count += 1;
      console.log(`  [${rel}] ${m[2]}`);
    }
    console.log(`API Total: ${count}`);
  ' "$API_FILE"
}

if [ "$LIST_ONLY" -eq 1 ]; then
  echo "r335b-tray-icon-and-quit 验收用例清单（browser=${R335B_BROWSER:-chromium}）："
  if [ "$RUN_API" -eq 1 ]; then
    echo "── 后端 HTTP / WS 契约（T01–T07）──"
    if [ -n "$FILTER_PATTERN" ]; then
      list_api_tests | grep -E "$FILTER_PATTERN" || true
    else
      list_api_tests
    fi
  fi
  if [ "$RUN_UI" -eq 1 ]; then
    echo "── 前端 Playwright 交互与无障碍（T08–T13）──"
    cd "$WORKTREE"
    PW_ARGS=(--config="$PW_CONFIG" --list)
    [ -n "$FILTER_PATTERN" ] && PW_ARGS+=(-g "$FILTER_PATTERN")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && PW_ARGS+=("${EXTRA_ARGS[@]}")
    R335B_OUTPUT_DIR="$OUT_BASE" npx playwright test "${PW_ARGS[@]}" || exit $?
  fi
  exit 0
fi

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$TMPBASE/cgui-r335b-runtime-$$"
if [ -L "$RUN_ROOT" ]; then
  echo "[R335B] 拒绝符号链接隔离目录: $RUN_ROOT" >&2
  exit 1
fi
mkdir -p "$RUN_ROOT/tmp" "$OUT_BASE"
PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

# 保留宿主 Playwright 浏览器缓存路径，防止 HOME 隔离导致浏览器找不到
HOST_HOME="${HOME:-}"
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -n "$HOST_HOME" ]; then
  if [ -d "$HOST_HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/Library/Caches/ms-playwright"
  elif [ -d "$HOST_HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/.cache/ms-playwright"
  fi
fi

# 清理干扰测试的宿主代理与托管环境变量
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
export R335B_RUN_ROOT="$RUN_ROOT"
export R335B_PIDFILE="$PIDFILE"
export R335B_OUTPUT_DIR="$OUT_BASE"

cd "$WORKTREE"
OVERALL_RC=0
MATCHED_ANY=0

matches_file() {
  local pat="$1"
  local file="$2"
  node -e '
    const fs = require("node:fs");
    const re = new RegExp(process.argv[1]);
    const text = fs.readFileSync(process.argv[2], "utf8");
    for (const m of text.matchAll(/^test\(\s*([\x27"])(.+?)\1\s*,/gm)) {
      if (re.test(m[2])) process.exit(0);
    }
    process.exit(1);
  ' "$pat" "$file"
}

if [ "$RUN_API" -eq 1 ]; then
  if [ -z "$FILTER_PATTERN" ] || matches_file "$FILTER_PATTERN" "$API_FILE"; then
    MATCHED_ANY=1
    echo "[R335B] 运行后端 HTTP / WS 黑盒验收测试..."
    NODE_CMD=(node --test --test-force-exit --test-concurrency=1)
    [ -n "$FILTER_PATTERN" ] && NODE_CMD+=("--test-name-pattern=$FILTER_PATTERN")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && NODE_CMD+=("${EXTRA_ARGS[@]}")
    "${NODE_CMD[@]}" "$API_FILE" || OVERALL_RC=$?
  fi
fi

if [ "$RUN_UI" -eq 1 ]; then
  if [ -z "$FILTER_PATTERN" ] || matches_file "$FILTER_PATTERN" "$UI_FILE"; then
    MATCHED_ANY=1
    if [ "${R335B_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
      echo "[R335B] 构建前端静态产物 (cd client && npx vite build)..."
      ( cd "$WORKTREE/client" && npx vite build ) || exit 1
    fi
    echo "[R335B] 运行 Playwright (${R335B_BROWSER:-chromium}) 前端交互验收测试..."
    PW_CMD=(npx playwright test --config="$PW_CONFIG")
    [ -n "$FILTER_PATTERN" ] && PW_CMD+=("--grep" "$FILTER_PATTERN")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && PW_CMD+=("${EXTRA_ARGS[@]}")
    "${PW_CMD[@]}" || OVERALL_RC=$?
  fi
fi

if [ "$MATCHED_ANY" -eq 0 ]; then
  echo "[R335B] 未匹配到任何验收用例 (filter=$FILTER_PATTERN)" >&2
  exit 1
fi

exit "$OVERALL_RC"
