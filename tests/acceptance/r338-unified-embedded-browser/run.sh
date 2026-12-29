#!/usr/bin/env bash
# r338-unified-embedded-browser 纯黑盒验收测试一键入口（共 28 条：T01–T28）
#
# 用法：
#   bash tests/acceptance/r338-unified-embedded-browser/run.sh --list
#   R338_BROWSER=webkit bash tests/acceptance/r338-unified-embedded-browser/run.sh --list
#   bash tests/acceptance/r338-unified-embedded-browser/run.sh
#   bash tests/acceptance/r338-unified-embedded-browser/run.sh --api-only
#   bash tests/acceptance/r338-unified-embedded-browser/run.sh --ui-only
#   R338_BROWSER=webkit bash tests/acceptance/r338-unified-embedded-browser/run.sh --ui-only
#   R338_FORCE_BUILD=1 bash tests/acceptance/r338-unified-embedded-browser/run.sh --filter T20
#
# 隔离硬红线：
#   - 独占端口段 6741–6769，硬拒 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
#   - 使用 mktemp -d 创建隔离临时目录与临时 HOME，绝不读写宿主机 ~/.claude、~/.claude-gui 或本机 Chrome/Edge 用户数据
#   - 退出时按自己记录的 PID 精准回收子进程并删除临时目录，禁止按端口或进程名批量杀
#   - Playwright 产物输出至主仓 .devflow/pw-results-r338/test-output，绝不污染 tests/acceptance/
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
PW_OUT_DIR="${R338_PW_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r338/test-output}"

API_FILES=(
  "$SUITE/01-api-security-and-url-boundaries.test.mjs"
  "$SUITE/02-api-lock-recovery-and-lifecycle.test.mjs"
  "$SUITE/03-ws-canvas-auth-and-streaming.test.mjs"
  "$SUITE/04-api-switch-mode-and-concurrency.test.mjs"
)
UI_FILES=(
  "$SUITE/05-ui-unified-browser-and-canvas.spec.mjs"
  "$SUITE/06-ui-canvas-annotations-and-events.spec.mjs"
)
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
        echo "[r338] --filter 需要提供匹配模式" >&2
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

BROWSER="${R338_BROWSER:-chromium}"
case "$(printf '%s' "$BROWSER" | tr '[:upper:]' '[:lower:]')" in
  chromium|webkit) ;;
  *)
    echo "[r338] 不支持的 R338_BROWSER=${BROWSER}（仅支持 chromium 或 webkit）" >&2
    exit 2
    ;;
esac

# 硬拒受保护端口环境变量
PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
for env_port_var in PORT CGUI_PORT API_PORT R338_PORT CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*)
        echo "[r338] 拒绝受保护端口环境变量 ${env_port_var}=${val}" >&2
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
console.log(`  (API/WS cases: ${count})`);
JS
}

if [ "$LIST_ONLY" -eq 1 ]; then
  echo "r338-unified-embedded-browser 验收用例清单（browser=${BROWSER}，共 28 条）："
  if [ "$MODE" != "ui" ]; then
    echo "── 第一段：后端 HTTP / WebSocket / 锁自愈 / 模式切换黑盒契约（T01–T17）──"
    if [ -n "$FILTER" ]; then
      list_api_tests | grep -E "$FILTER" || true
    else
      list_api_tests
    fi
  fi
  if [ "$MODE" != "api" ]; then
    echo "── 第二段：Playwright (${BROWSER}) UI E2E 黑盒验收（T18–T28）──"
    cd "$WORKTREE"
    mkdir -p "$PW_OUT_DIR"
    PW_ARGS=(--config="$UI_CONFIG" --output="$PW_OUT_DIR" --list)
    if [ -n "$FILTER" ]; then PW_ARGS+=(-g "$FILTER"); fi
    if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then PW_ARGS+=("${EXTRA_ARGS[@]}"); fi
    R338_BROWSER="$BROWSER" R338_PW_OUTPUT_DIR="$PW_OUT_DIR" npx playwright test "${PW_ARGS[@]}"
  fi
  exit 0
fi

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi

RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r338-runtime-XXXXXX")"
if [ -z "$RUN_ROOT" ] || [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "[r338] mktemp -d 隔离临时目录创建失败或不合规: $RUN_ROOT" >&2
  exit 1
fi
mkdir -p "$RUN_ROOT/home/.claude/projects" "$RUN_ROOT/home/.claude-gui" "$RUN_ROOT/tmp" "$PW_OUT_DIR"

PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

# 保留宿主 Playwright 浏览器缓存路径与只读宿主 HOME（供隔离边界断言校验）
HOST_HOME="${HOME:-}"
export R338_HOST_HOME="$HOST_HOME"
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -n "$HOST_HOME" ]; then
  if [ -d "$HOST_HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/Library/Caches/ms-playwright"
  elif [ -d "$HOST_HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/.cache/ms-playwright"
  fi
fi

# 清理宿主机代理与敏感环境变量
for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\|CGUI_GEMINI_\|GEMINI_PROXY_\|OPENAI_API_KEY\|TUNNEL_TOKEN\)[A-Za-z0-9_]*\)=.*/\1/p'); do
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

export HOME="$RUN_ROOT/home"
export USERPROFILE="$RUN_ROOT/home"
export TMPDIR="$RUN_ROOT/tmp"
export R338_RUN_ROOT="$RUN_ROOT"
export R338_PIDFILE="$PIDFILE"
export R338_BROWSER="$BROWSER"
export R338_PW_OUTPUT_DIR="$PW_OUT_DIR"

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
    echo "=== [r338] 第一段：后端 HTTP / WebSocket / 锁自愈 / 模式切换黑盒验收 ==="
    NODE_CMD=(node --test --test-force-exit --test-concurrency=1)
    [ -n "$FILTER" ] && NODE_CMD+=("--test-name-pattern=$FILTER")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && NODE_CMD+=("${EXTRA_ARGS[@]}")
    "${NODE_CMD[@]}" "${MATCHED_API_FILES[@]}" || API_RC=$?
    echo "=== [r338] 第一段退出码: $API_RC ==="
  fi
fi

if [ "$RUN_UI" -eq 1 ]; then
  MATCHED_UI_FILES=()
  for f in "${UI_FILES[@]}"; do
    if [ -z "$FILTER" ] || matches_file "$FILTER" "$f"; then
      MATCHED_UI_FILES+=("$f")
    fi
  done
  if [ "${#MATCHED_UI_FILES[@]}" -gt 0 ]; then
    MATCHED_ANY=1
    if [ "${R338_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
      echo "=== [r338] 构建前端静态产物 (cd client && npx vite build) ==="
      ( cd "$WORKTREE/client" && npx vite build ) || exit 1
    fi
    [ -f "$WORKTREE/client/dist/index.html" ] || { echo "[r338] 缺少 client/dist/index.html" >&2; exit 1; }
    echo "=== [r338] 第二段：Playwright (${BROWSER}) UI E2E 黑盒验收 ==="
    PW_CMD=(npx playwright test --config="$UI_CONFIG" --output="$PW_OUT_DIR")
    [ -n "$FILTER" ] && PW_CMD+=(-g "$FILTER")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && PW_CMD+=("${EXTRA_ARGS[@]}")
    R338_BROWSER="$BROWSER" R338_PW_OUTPUT_DIR="$PW_OUT_DIR" "${PW_CMD[@]}" || UI_RC=$?
    echo "=== [r338] 第二段退出码: $UI_RC ==="
  fi
fi

if [ "$MATCHED_ANY" -eq 0 ]; then
  echo "[r338] 未匹配到任何验收用例 (filter=${FILTER}, mode=${MODE})" >&2
  exit 1
fi

if [ "$API_RC" -ne 0 ] || [ "$UI_RC" -ne 0 ]; then
  echo "[r338] 验收未通过：API_RC=${API_RC}, UI_RC=${UI_RC}" >&2
  exit 1
fi
echo "[r338] 全量 28 条黑盒验收用例通过！"
