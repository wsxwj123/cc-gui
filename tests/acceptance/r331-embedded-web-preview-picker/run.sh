#!/usr/bin/env bash
# r331-embedded-web-preview-picker 纯黑盒验收测试一键入口（共 28 条：T01–T28）
#
# 用法：
#   bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --list
#   R331_BROWSER=webkit bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --list
#   bash tests/acceptance/r331-embedded-web-preview-picker/run.sh
#   bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --api-only
#   bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --ui-only
#   R331_BROWSER=webkit bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --ui-only
#   R331_FORCE_BUILD=1 bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --filter T19
#
# 隔离红线：
#   - 被测 CC-GUI 端口段严格使用 6771–6799，硬拒 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
#   - 临时目录固定使用 /private/var/tmp/cgui-r331-runtime-$$（非 macOS 回落 os.tmpdir()）
#   - Playwright outputDir 固定写至主仓 .devflow/pw-results-r331/test-output（绝不污染 tests/acceptance/）
#   - EXIT/INT/TERM trap 按 PID 精准清理并清除临时目录，零残留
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
PW_OUT_DIR="${R331_PW_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r331/test-output}"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
for env_port_var in PORT CGUI_PORT API_PORT R331_PORT CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*)
        echo "[r331] 拒绝受保护端口环境变量 ${env_port_var}=${val}" >&2
        exit 1
        ;;
    esac
  fi
done

API_FILES=(
  "$SUITE/01-api-control-validation.test.mjs"
  "$SUITE/02-proxy-security-and-headers.test.mjs"
  "$SUITE/03-proxy-html-injection-stream-and-script.test.mjs"
)
UI_FILE="$SUITE/04-ui-web-preview-and-picker.spec.mjs"
UI_CONFIG="$SUITE/playwright.config.mjs"

MODE="all"
FILTER=""
LIST_ONLY=0
EXTRA_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --list|-l)
      LIST_ONLY=1
      shift
      ;;
    --api-only)
      MODE="api"
      shift
      ;;
    --ui-only)
      MODE="ui"
      shift
      ;;
    --filter)
      if [ $# -lt 2 ]; then
        echo "[r331] --filter 需要提供匹配模式" >&2
        exit 2
      fi
      FILTER="$2"
      shift 2
      ;;
    --filter=*)
      FILTER="${1#--filter=}"
      shift
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

list_api_tests() {
  node - "${API_FILES[@]}" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
for (const file of process.argv.slice(2)) {
  const rel = path.basename(file);
  const text = fs.readFileSync(file, 'utf8');
  const re = /^\s*test\(\s*(['"`])((?:\\.|(?!\1).)*)\1/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    console.log(`  [${rel}] ${m[2]}`);
  }
}
JS
}

if [ "$LIST_ONLY" -eq 1 ]; then
  echo "r331-embedded-web-preview-picker 验收用例清单（共 28 条，browser=${R331_BROWSER:-chromium}）："
  if [ "$MODE" != "ui" ]; then
    echo "── 第一段：后端控制接口与隔离代理安全矩阵（T01–T16）──"
    if [ -n "$FILTER" ]; then
      list_api_tests | grep -E "$FILTER" || true
    else
      list_api_tests
    fi
  fi
  if [ "$MODE" != "api" ]; then
    echo "── 第二段：真实浏览器 UI 交互与安全对抗（T17–T28）──"
    cd "$WORKTREE"
    mkdir -p "$PW_OUT_DIR"
    PW_ARGS=(--config="$UI_CONFIG" --list)
    if [ -n "$FILTER" ]; then PW_ARGS+=(-g "$FILTER"); fi
    if [ ${#EXTRA_ARGS[@]} -gt 0 ]; then PW_ARGS+=("${EXTRA_ARGS[@]}"); fi
    R331_PW_OUTPUT_DIR="$PW_OUT_DIR" npx playwright test "${PW_ARGS[@]}"
  fi
  exit 0
fi

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi

RUN_DIR="$TMPBASE/cgui-r331-runtime-$$"
if [ -L "$RUN_DIR" ]; then
  echo "[r331] 临时目录不得为软链: $RUN_DIR" >&2
  exit 1
fi
mkdir -p "$RUN_DIR/home/.claude/projects" "$RUN_DIR/home/.claude-gui" "$RUN_DIR/tmp" "$PW_OUT_DIR"
PIDFILE="$RUN_DIR/pids"
: > "$PIDFILE"

# 保留宿主 Playwright 浏览器缓存路径，避免隔离 HOME 找不到已安装浏览器
HOST_HOME="${HOME:-}"
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -n "$HOST_HOME" ]; then
  if [ -d "$HOST_HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/Library/Caches/ms-playwright"
  elif [ -d "$HOST_HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/.cache/ms-playwright"
  fi
fi

# 清除宿主机代理与敏感环境变量
for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\|CGUI_GEMINI_\|GEMINI_PROXY_\|OPENAI_API_KEY\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED CGUI_TAURI
export NO_PROXY="127.0.0.1,localhost,::1"
export no_proxy="127.0.0.1,localhost,::1"

cleanup() {
  local _name pid i alive
  if [ -f "$PIDFILE" ]; then
    while read -r _name pid; do
      if [ -n "${pid:-}" ]; then
        kill "$pid" 2>/dev/null || true
      fi
    done < "$PIDFILE"
    for i in 1 2 3 4 5 6 7 8; do
      alive=0
      while read -r _name pid; do
        if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
      done < "$PIDFILE"
      [ "$alive" = 0 ] && break
      perl -e 'select(undef,undef,undef,0.25)' 2>/dev/null || sleep 1
    done
    while read -r _name pid; do
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
        kill -9 "$pid" 2>/dev/null || true
      fi
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export HOME="$RUN_DIR/home"
export USERPROFILE="$RUN_DIR/home"
export TMPDIR="$RUN_DIR/tmp"
export R331_RUN_ROOT="$RUN_DIR"
export R331_PIDFILE="$PIDFILE"
export R331_PW_OUTPUT_DIR="$PW_OUT_DIR"

RUN_API=0
RUN_UI=0
if [ "$MODE" = "api" ] || [ "$MODE" = "all" ]; then RUN_API=1; fi
if [ "$MODE" = "ui" ] || [ "$MODE" = "all" ]; then RUN_UI=1; fi

matches_file() {
  local pat="$1"
  shift
  node -e '
    const fs = require("node:fs");
    const re = new RegExp(process.argv[1]);
    for (const file of process.argv.slice(2)) {
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/^\s*test\(\s*([\x27"`])((?:\\.|(?!\1).)*)\1/gm)) {
        if (re.test(m[2])) process.exit(0);
      }
    }
    process.exit(1);
  ' "$pat" "$@"
}

if [ -n "$FILTER" ]; then
  if [ "$RUN_API" -eq 1 ] && ! matches_file "$FILTER" "${API_FILES[@]}"; then
    RUN_API=0
  fi
  if [ "$RUN_UI" -eq 1 ] && ! matches_file "$FILTER" "$UI_FILE"; then
    RUN_UI=0
  fi
fi

if [ "$RUN_API" -eq 0 ] && [ "$RUN_UI" -eq 0 ]; then
  echo "[r331] 未匹配到任何验收用例 (filter=$FILTER, mode=$MODE)" >&2
  exit 1
fi

API_RC=0
UI_RC=0
cd "$WORKTREE"

if [ "$RUN_API" -eq 1 ]; then
  echo "=== [r331] 第一段：后端控制接口与隔离代理安全矩阵（T01–T16）==="
  MATCHED_API_FILES=()
  for f in "${API_FILES[@]}"; do
    if [ -z "$FILTER" ] || matches_file "$FILTER" "$f"; then
      MATCHED_API_FILES+=("$f")
    fi
  done
  NODE_ARGS=(--test --test-force-exit --test-concurrency=1)
  if [ -n "$FILTER" ]; then NODE_ARGS+=("--test-name-pattern=$FILTER"); fi
  if [ ${#EXTRA_ARGS[@]} -gt 0 ]; then NODE_ARGS+=("${EXTRA_ARGS[@]}"); fi
  node "${NODE_ARGS[@]}" "${MATCHED_API_FILES[@]}"
  API_RC=$?
  echo "=== [r331] 第一段退出码: $API_RC ==="
fi

if [ "$RUN_UI" -eq 1 ]; then
  if [ "${R331_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
    echo "=== [r331] 构建前端产物 (cd client && npx vite build) ==="
    ( cd "$WORKTREE/client" && npx vite build ) || exit 1
  fi
  [ -f "$WORKTREE/client/dist/index.html" ] || { echo "[r331] 缺少 client/dist/index.html" >&2; exit 1; }
  echo "=== [r331] 第二段：真实浏览器 UI 交互与安全对抗（T17–T28, browser=${R331_BROWSER:-chromium}）==="
  PW_ARGS=(--config="$UI_CONFIG")
  if [ -n "$FILTER" ]; then PW_ARGS+=(-g "$FILTER"); fi
  if [ ${#EXTRA_ARGS[@]} -gt 0 ]; then PW_ARGS+=("${EXTRA_ARGS[@]}"); fi
  npx playwright test "${PW_ARGS[@]}"
  UI_RC=$?
  echo "=== [r331] 第二段退出码: $UI_RC ==="
fi

if [ "$API_RC" -ne 0 ] || [ "$UI_RC" -ne 0 ]; then
  echo "[r331] 验收未通过：API_RC=$API_RC, UI_RC=$UI_RC" >&2
  exit 1
fi
echo "[r331] 全量 28 条验收用例通过！"
