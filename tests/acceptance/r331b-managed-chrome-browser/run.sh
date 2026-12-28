#!/usr/bin/env bash
# r331b-managed-chrome-browser 纯黑盒验收测试一键入口（共 28 条：T01–T28）
#
# 用法：
#   bash tests/acceptance/r331b-managed-chrome-browser/run.sh --list
#   R331B_BROWSER=webkit bash tests/acceptance/r331b-managed-chrome-browser/run.sh --list
#   bash tests/acceptance/r331b-managed-chrome-browser/run.sh
#   bash tests/acceptance/r331b-managed-chrome-browser/run.sh --api-only
#   bash tests/acceptance/r331b-managed-chrome-browser/run.sh --ui-only
#   bash tests/acceptance/r331b-managed-chrome-browser/run.sh --filter T05
#   R331B_FORCE_BUILD=1 R331B_BROWSER=webkit bash tests/acceptance/r331b-managed-chrome-browser/run.sh --ui-only
#
# 隔离硬红线：
#   - 独占端口段 6711–6739，硬拒 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
#   - 隔离临时目录 /private/var/tmp/cgui-r331b-runtime-$$，EXIT/INT/TERM 按记录 PID 精准回收并清理
#   - Playwright outputDir 固定写至主仓 .devflow/pw-results-r331b/test-output
set -uo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

API_FILES=(
  "$SUITE/01-api-gates-and-input.test.mjs"
  "$SUITE/02-api-runtime-and-import.test.mjs"
  "$SUITE/03-api-browser-lifecycle.test.mjs"
  "$SUITE/04-api-annotations-and-sse.test.mjs"
)
UI_FILE="$SUITE/05-ui-managed-browser.spec.mjs"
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
        echo "[r331b] --filter 需要提供匹配模式" >&2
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

# 校验浏览器选项
BROWSER="${R331B_BROWSER:-chromium}"
case "$(printf '%s' "$BROWSER" | tr '[:upper:]' '[:lower:]')" in
  chromium|webkit) ;;
  *)
    echo "[r331b] 不支持的 R331B_BROWSER=${BROWSER}（仅支持 chromium 或 webkit）" >&2
    exit 2
    ;;
esac

# 硬拒受保护端口环境变量
PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
for env_port_var in PORT CGUI_PORT API_PORT R331B_PORT CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*)
        echo "[r331b] 拒绝受保护端口环境变量 ${env_port_var}=${val}" >&2
        exit 1
        ;;
    esac
  fi
done

list_api_tests() {
  node - "${API_FILES[@]}" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
let count = 0;
for (const file of process.argv.slice(2)) {
  const rel = path.basename(file);
  const text = fs.readFileSync(file, 'utf8');
  const re = /^\s*test\(\s*(['"`])((?:\\.|(?!\1).)*)\1/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    count += 1;
    console.log(`  [${rel}] ${m[2]}`);
  }
}
console.log(`  (API cases: ${count})`);
JS
}

if [ "$LIST_ONLY" -eq 1 ]; then
  echo "r331b-managed-chrome-browser 验收用例清单（browser=${BROWSER}，共 28 条）："
  if [ "$MODE" != "ui" ]; then
    echo "── 后端 API / 安全 / 状态机 / 外部桩（T01–T22）──"
    if [ -n "$FILTER" ]; then
      list_api_tests | grep -E "$FILTER" || true
    else
      list_api_tests
    fi
  fi
  if [ "$MODE" != "api" ]; then
    echo "── Playwright 真实浏览器 UI E2E（T23–T28，engine=${BROWSER}）──"
    cd "$WORKTREE"
    PW_ARGS=(--config="$UI_CONFIG" --list)
    if [ -n "$FILTER" ]; then PW_ARGS+=(-g "$FILTER"); fi
    if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then PW_ARGS+=("${EXTRA_ARGS[@]}"); fi
    R331B_BROWSER="$BROWSER" npx playwright test "${PW_ARGS[@]}"
  fi
  exit 0
fi

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi

RUN_ROOT="$TMPBASE/cgui-r331b-runtime-$$"
if [ -L "$RUN_ROOT" ]; then
  echo "[r331b] 临时隔离目录为符号链接，拒绝使用: $RUN_ROOT" >&2
  exit 1
fi
rm -rf "$RUN_ROOT" 2>/dev/null || true
mkdir -p "$RUN_ROOT/tmp"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "[r331b] 临时隔离目录创建失败或不合规: $RUN_ROOT" >&2
  exit 1
fi

PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

# 保留宿主 Playwright 浏览器缓存路径与真实宿主 HOME 只读路径（供 sandbox-exec 显式拒访）
HOST_HOME="${HOME:-}"
export R331B_HOST_HOME="$HOST_HOME"
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -n "$HOST_HOME" ]; then
  if [ -d "$HOST_HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/Library/Caches/ms-playwright"
  elif [ -d "$HOST_HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/.cache/ms-playwright"
  fi
fi

# 清理可能干扰测试的宿主环境变量与代理配置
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
export R331B_RUN_ROOT="$RUN_ROOT"
export R331B_PIDFILE="$PIDFILE"
export R331B_BROWSER="$BROWSER"

cd "$WORKTREE"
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

API_RC=0
UI_RC=0
MATCHED_ANY=0

if [ "$RUN_API" -eq 1 ]; then
  MATCHED_API_FILES=()
  for f in "${API_FILES[@]}"; do
    if [ -z "$FILTER" ] || matches_file "$FILTER" "$f"; then
      MATCHED_API_FILES+=("$f")
    fi
  done
  if [ "${#MATCHED_API_FILES[@]}" -gt 0 ]; then
    MATCHED_ANY=1
    echo "=== [r331b] 第一段：后端 API / 安全 / 状态机 / 外部桩黑盒验收 ==="
    NODE_CMD=(node --test --test-force-exit --test-concurrency=1)
    [ -n "$FILTER" ] && NODE_CMD+=("--test-name-pattern=$FILTER")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && NODE_CMD+=("${EXTRA_ARGS[@]}")
    "${NODE_CMD[@]}" "${MATCHED_API_FILES[@]}" || API_RC=$?
    echo "=== [r331b] 第一段退出码: $API_RC ==="
  fi
fi

if [ "$RUN_UI" -eq 1 ]; then
  SHOULD_RUN_UI=1
  if [ -n "$FILTER" ] && ! matches_file "$FILTER" "$UI_FILE"; then
    SHOULD_RUN_UI=0
  fi
  if [ "$SHOULD_RUN_UI" -eq 1 ]; then
    MATCHED_ANY=1
    if [ "${R331B_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
      echo "=== [r331b] 构建前端静态产物 (cd client && npx vite build) ==="
      ( cd "$WORKTREE/client" && npx vite build ) || exit 1
    fi
    echo "=== [r331b] 第二段：Playwright (${BROWSER}) UI E2E 黑盒验收 ==="
    PW_CMD=(npx playwright test --config="$UI_CONFIG")
    [ -n "$FILTER" ] && PW_CMD+=(-g "$FILTER")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && PW_CMD+=("${EXTRA_ARGS[@]}")
    R331B_BROWSER="$BROWSER" "${PW_CMD[@]}" || UI_RC=$?
    echo "=== [r331b] 第二段退出码: $UI_RC ==="
  fi
fi

if [ "$MATCHED_ANY" -eq 0 ]; then
  echo "[r331b] 未匹配到任何验收用例 (filter=${FILTER}, mode=${MODE})" >&2
  exit 1
fi

if [ "$API_RC" -ne 0 ] || [ "$UI_RC" -ne 0 ]; then
  echo "[r331b] 验收未通过：API_RC=${API_RC}, UI_RC=${UI_RC}" >&2
  exit 1
fi
echo "[r331b] 全量验收通过！"
