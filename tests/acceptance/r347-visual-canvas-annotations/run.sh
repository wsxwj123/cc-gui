#!/usr/bin/env bash
# r347-visual-canvas-annotations 纯黑盒验收测试一键入口（精确 29 条：T01–T29 对应 B01–B29）
#
# 用法：
#   bash tests/acceptance/r347-visual-canvas-annotations/run.sh --list
#   R347_BROWSER=webkit bash tests/acceptance/r347-visual-canvas-annotations/run.sh --list
#   bash tests/acceptance/r347-visual-canvas-annotations/run.sh
#   bash tests/acceptance/r347-visual-canvas-annotations/run.sh --api-only
#   bash tests/acceptance/r347-visual-canvas-annotations/run.sh --ui-only
#   R347_SKIP_BUILD=1 R347_BROWSER=webkit bash tests/acceptance/r347-visual-canvas-annotations/run.sh --ui-only
#   bash tests/acceptance/r347-visual-canvas-annotations/run.sh --filter T17
#
# 隔离硬红线：
#   - 独占槽位 2 端口段 6741–6769，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799 及其他槽位
#   - 临时 HOME / 工作区 / 日志 / PID 使用 mktemp -d 隔离，退出时按自身记录 PID 精准回收并清理
#   - Playwright 产物输出至主仓 .devflow/pw-results-r347，绝不污染 tests/acceptance/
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
PW_OUT_DIR="${R347_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r347}"
BROWSER_NAME="$(printf '%s' "${R347_BROWSER:-chromium}" | tr '[:upper:]' '[:lower:]')"
case "$BROWSER_NAME" in
  chromium|webkit) ;;
  *)
    echo "[R347] 不支持的 R347_BROWSER=${BROWSER_NAME}（仅支持 chromium 或 webkit）" >&2
    exit 2
    ;;
esac
export R347_BROWSER="$BROWSER_NAME"
export R347_OUTPUT_DIR="$PW_OUT_DIR"

API_FILES=(
  "$SUITE/01-api-local-html-preview.test.mjs"
)
UI_FILES=(
  "$SUITE/02-ui-toolbar-selection-and-chips.spec.mjs"
  "$SUITE/03-ui-hosts-drawing-and-send-flow.spec.mjs"
  "$SUITE/04-ui-edit-roundtrip-all-entries-and-reload.spec.mjs"
  "$SUITE/05-ui-security-isolation-and-masking.spec.mjs"
  "$SUITE/06-ui-code-diff-markdown-and-responsive.spec.mjs"
)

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
        echo "[R347] --filter 需要提供匹配模式" >&2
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

# 硬拦截受保护端口环境变量（绝不触碰装机版 6677 或默认代理端口）
PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
for env_port_var in PORT CGUI_PORT API_PORT R347_PORT CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*)
        echo "[R347] 拒绝受保护端口环境变量 ${env_port_var}=${val}" >&2
        exit 1
        ;;
    esac
  fi
done

if [ "$LIST_ONLY" -eq 1 ]; then
  cd "$WORKTREE"
  API_COUNT=0
  UI_COUNT=0
  if [ "$RUN_API" -eq 1 ]; then
    API_OUT="$(node -e '
      const fs = require("node:fs"), path = require("node:path");
      const pat = process.argv[1];
      const re = pat ? new RegExp(pat) : null;
      const files = process.argv.slice(2);
      let count = 0;
      for (const file of files) {
        const text = fs.readFileSync(file, "utf8");
        const rel = path.basename(file);
        for (const m of text.matchAll(/^test\(\s*([\x27"])(.+?)\1\s*,/gm)) {
          if (re && !re.test(m[2])) continue;
          count += 1;
          console.log(`  [api] ${rel} › ${m[2]}`);
        }
      }
      console.log(`__API_COUNT__=${count}`);
    ' "$FILTER_PATTERN" "${API_FILES[@]}")" || exit 1
    API_COUNT="$(printf '%s\n' "$API_OUT" | sed -n 's/^__API_COUNT__=//p' | tail -n 1)"
    printf '%s\n' "$API_OUT" | grep -v '^__API_COUNT__=' || true
  fi

  if [ "$RUN_UI" -eq 1 ]; then
    PW_LIST_CMD=(npx playwright test --config="$SUITE/playwright.config.mjs" --list)
    [ -n "$FILTER_PATTERN" ] && PW_LIST_CMD+=("--grep" "$FILTER_PATTERN")
    PW_OUT="$("${PW_LIST_CMD[@]}" 2>&1)"
    PW_RC=$?
    if [ "$PW_RC" -ne 0 ]; then
      if [ -n "$FILTER_PATTERN" ] && printf '%s\n' "$PW_OUT" | grep -qi "No tests found"; then
        UI_COUNT=0
      else
        printf '%s\n' "$PW_OUT" >&2
        exit "$PW_RC"
      fi
    else
      printf '%s\n' "$PW_OUT" | grep -E '^\s+\[(chromium|webkit)\]' || true
      UI_COUNT="$(printf '%s\n' "$PW_OUT" | grep -cE '^\s+\[(chromium|webkit)\]' || true)"
    fi
  fi

  TOTAL=$((API_COUNT + UI_COUNT))
  echo "Total: ${TOTAL} acceptance cases (API: ${API_COUNT}, UI: ${UI_COUNT}, browser: ${BROWSER_NAME})"
  if [ -n "$FILTER_PATTERN" ] && [ "$TOTAL" -eq 0 ]; then
    echo "[R347] 未匹配到任何验收用例 (filter=$FILTER_PATTERN)" >&2
    exit 1
  fi
  exit 0
fi

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r347-run-XXXXXX")"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "[R347] 临时隔离目录不合规: $RUN_ROOT" >&2
  exit 1
fi
mkdir -p "$RUN_ROOT/tmp" "$PW_OUT_DIR"
PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

# 保留宿主 Playwright 浏览器缓存路径，避免子进程 HOME 隔离影响 Chromium / WebKit 查找
HOST_HOME="${HOME:-}"
export R347_HOST_HOME="$HOST_HOME"
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -n "$HOST_HOME" ]; then
  if [ -d "$HOST_HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/Library/Caches/ms-playwright"
  elif [ -d "$HOST_HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/.cache/ms-playwright"
  fi
fi

# 清理可能干扰测试的宿主代理与敏感环境变量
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
export R347_RUN_ROOT="$RUN_ROOT"
export R347_PIDFILE="$PIDFILE"

cd "$WORKTREE"
OVERALL_RC=0
MATCHED_ANY=0

matches_file() {
  local pat="$1"
  shift
  node -e '
    const fs = require("node:fs");
    const re = new RegExp(process.argv[1]);
    for (const file of process.argv.slice(2)) {
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/^test\(\s*([\x27"])(.+?)\1\s*,/gm)) {
        if (re.test(m[2])) process.exit(0);
      }
    }
    process.exit(1);
  ' "$pat" "$@"
}

if [ "$RUN_API" -eq 1 ]; then
  MATCHED_API_FILES=()
  for f in "${API_FILES[@]}"; do
    if [ -z "$FILTER_PATTERN" ] || matches_file "$FILTER_PATTERN" "$f"; then
      MATCHED_API_FILES+=("$f")
    fi
  done
  if [ "${#MATCHED_API_FILES[@]}" -gt 0 ]; then
    MATCHED_ANY=1
    echo "[R347] 运行后端 HTTP / 本地 HTML 隔离预览与安全边界验收测试..."
    NODE_CMD=(node --test --test-force-exit --test-concurrency=1)
    [ -n "$FILTER_PATTERN" ] && NODE_CMD+=("--test-name-pattern=$FILTER_PATTERN")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && NODE_CMD+=("${EXTRA_ARGS[@]}")
    "${NODE_CMD[@]}" "${MATCHED_API_FILES[@]}" || OVERALL_RC=$?
  fi
fi

if [ "$RUN_UI" -eq 1 ]; then
  MATCHED_UI=0
  for f in "${UI_FILES[@]}"; do
    if [ -z "$FILTER_PATTERN" ] || matches_file "$FILTER_PATTERN" "$f"; then
      MATCHED_UI=1
      break
    fi
  done
  if [ "$MATCHED_UI" -eq 1 ]; then
    MATCHED_ANY=1
    if [ "${R347_SKIP_BUILD:-0}" != "1" ]; then
      if [ "${R347_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
        echo "[R347] 构建前端静态产物 (cd client && npx vite build)..."
        ( cd "$WORKTREE/client" && npx vite build ) || exit 1
      fi
    fi
    if [ ! -f "$WORKTREE/client/dist/index.html" ]; then
      echo "[R347] 缺少前端构建产物 client/dist/index.html（如需跳过构建请确认产物已提前生成）" >&2
      exit 1
    fi
    echo "[R347] 运行 Playwright (${BROWSER_NAME}) 端到端 UI 验收测试（产物输出：$PW_OUT_DIR）..."
    PW_CMD=(npx playwright test --config="$SUITE/playwright.config.mjs")
    [ -n "$FILTER_PATTERN" ] && PW_CMD+=("--grep" "$FILTER_PATTERN")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && PW_CMD+=("${EXTRA_ARGS[@]}")
    "${PW_CMD[@]}" || OVERALL_RC=$?
  fi
fi

if [ "$MATCHED_ANY" -eq 0 ]; then
  echo "[R347] 未匹配到任何验收用例 (filter=$FILTER_PATTERN)" >&2
  exit 1
fi

exit "$OVERALL_RC"
