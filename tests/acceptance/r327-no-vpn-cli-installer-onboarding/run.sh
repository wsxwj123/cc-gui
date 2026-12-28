#!/usr/bin/env bash
# r327-no-vpn-cli-installer-onboarding 黑盒验收测试一键入口（28 条：T01–T28）
#
# 用法：
#   bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh
#   bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh --list
#   bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh --filter T02
#   bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh --api-only
#   bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh --ui-only
#   bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh --test-name-pattern=T08
#
# 隔离：
#   - 独占端口段 6771–6799，硬拒 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
#   - 所有临时 HOME / USERPROFILE / 日志 / PID / Playwright 产物置于 /private/var/tmp/cgui-r327-*
#   - 全程纯离线本地可控 HTTPS 桩模拟 3 家国内源 + npmjs + 官方通道（零公网外呼）
set -uo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
for env_port_var in PORT API_PORT R327_PORT CGUI_TEST_API_PORT ANTHROPIC_PROXY_PORT OPENAI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*) echo "拒绝受保护端口 $env_port_var=$val" >&2; exit 1 ;;
    esac
  fi
done

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi

API_FILES=(
  "$SUITE/01-api-installer-main.test.mjs"
  "$SUITE/02-api-installer-security.test.mjs"
  "$SUITE/03-api-onboarding-and-regression.test.mjs"
)
UI_CONFIG="$SUITE/playwright.config.mjs"

MODE="all"
FILTER=""
LIST_ONLY=0
EXTRA_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --list)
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
      FILTER="${2:-}"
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
for (const file of process.argv.slice(2)) {
  const rel = file.split('/tests/acceptance/')[1] || file;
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
  echo "r327-no-vpn-cli-installer-onboarding 用例清单："
  if [ "$MODE" != "ui" ]; then
    echo "── 后端 API / 安全 / 回归（T01–T23）──"
    if [ -n "$FILTER" ]; then
      list_api_tests | grep -F "$FILTER" || true
    else
      list_api_tests
    fi
  fi
  if [ "$MODE" != "api" ]; then
    echo "── 浏览器 UI 交互核查（T24–T28）──"
    cd "$WORKTREE"
    PW_ARGS=(--config="$UI_CONFIG" --list)
    if [ -n "$FILTER" ]; then PW_ARGS+=(-g "$FILTER"); fi
    if [ ${#EXTRA_ARGS[@]} -gt 0 ]; then PW_ARGS+=("${EXTRA_ARGS[@]}"); fi
    R327_PW_OUTPUT_DIR="$TMPBASE/cgui-r327-pw-list-$$" npx playwright test "${PW_ARGS[@]}"
  fi
  exit 0
fi

RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r327-run-XXXXXX")"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "临时隔离目录不合规: $RUN_ROOT" >&2
  exit 1
fi
mkdir -p "$RUN_ROOT/home/.claude" "$RUN_ROOT/home/.claude-gui" "$RUN_ROOT/tmp" "$RUN_ROOT/pw-results"
PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

# 清理干扰环境变量与宿主代理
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
  node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

HOST_HOME="$HOME"
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
  if [ -d "$HOST_HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/Library/Caches/ms-playwright"
  elif [ -d "$HOST_HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/.cache/ms-playwright"
  fi
fi

export HOME="$RUN_ROOT/home"
export USERPROFILE="$RUN_ROOT/home"
export TMPDIR="$RUN_ROOT/tmp"
export R327_RUN_ROOT="$RUN_ROOT"
export R327_PIDFILE="$PIDFILE"
export R327_PW_OUTPUT_DIR="$RUN_ROOT/pw-results"

# 判断 --filter 命中哪个阶段，避免空跑 0 用例报退出码异常
RUN_API=0
RUN_UI=0
if [ "$MODE" = "api" ] || [ "$MODE" = "all" ]; then RUN_API=1; fi
if [ "$MODE" = "ui" ] || [ "$MODE" = "all" ]; then RUN_UI=1; fi

HAS_EXPLICIT_FILE=0
for arg in "${EXTRA_ARGS[@]:-}"; do
  case "$arg" in
    *.test.mjs|*.spec.mjs) HAS_EXPLICIT_FILE=1 ;;
  esac
done

if [ -n "$FILTER" ]; then
  if [ "$RUN_API" -eq 1 ]; then
    if ! list_api_tests | grep -qE "$FILTER"; then RUN_API=0; fi
  fi
  if [ "$RUN_UI" -eq 1 ]; then
    if ! grep -qE "test\('.*$FILTER" "$SUITE/04-ui-onboarding.spec.mjs"; then RUN_UI=0; fi
  fi
fi

API_RC=0
UI_RC=0
cd "$WORKTREE"

if [ "$RUN_API" -eq 1 ]; then
  echo "=== [r327] 第一段：后端 API / 安全 / 回归黑盒验收 ==="
  NODE_ARGS=(--test --test-force-exit --test-concurrency=1)
  if [ -n "$FILTER" ]; then NODE_ARGS+=("--test-name-pattern=$FILTER"); fi
  if [ ${#EXTRA_ARGS[@]} -gt 0 ]; then NODE_ARGS+=("${EXTRA_ARGS[@]}"); fi
  if [ "$HAS_EXPLICIT_FILE" -eq 1 ]; then
    node "${NODE_ARGS[@]}"
  else
    node "${NODE_ARGS[@]}" "${API_FILES[@]}"
  fi
  API_RC=$?
  echo "=== [r327] 第一段退出码: $API_RC ==="
fi

if [ "$RUN_UI" -eq 1 ]; then
  if [ "${R327_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
    echo "=== [r327] 构建前端产物 (cd client && npx vite build) ==="
    ( cd "$WORKTREE/client" && npx vite build ) || exit 1
  fi
  echo "=== [r327] 第二段：浏览器 UI 交互黑盒验收 ==="
  PW_ARGS=(--config="$UI_CONFIG")
  if [ -n "$FILTER" ]; then PW_ARGS+=(-g "$FILTER"); fi
  if [ ${#EXTRA_ARGS[@]} -gt 0 ]; then PW_ARGS+=("${EXTRA_ARGS[@]}"); fi
  npx playwright test "${PW_ARGS[@]}"
  UI_RC=$?
  echo "=== [r327] 第二段退出码: $UI_RC ==="
fi

if [ "$RUN_API" -eq 0 ] && [ "$RUN_UI" -eq 0 ]; then
  echo "[r327] 未匹配到任何测试用例（filter=$FILTER, mode=$MODE）" >&2
  exit 1
fi

if [ "$API_RC" -ne 0 ] || [ "$UI_RC" -ne 0 ]; then
  echo "[r327] 验收未通过：API_RC=$API_RC, UI_RC=$UI_RC" >&2
  exit 1
fi
echo "[r327] 全量验收通过！"
