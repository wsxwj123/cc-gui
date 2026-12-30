#!/usr/bin/env bash
# r364-session-lru-and-full-scrubber 纯黑盒验收测试一键入口（共 23 条：A01–A09 + U01–U14，覆盖 B01–B25）
#
# 用法：
#   bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --list
#   bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh
#   bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --api-only
#   bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --ui-only
#   bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --filter "A01|U02"
#   BROWSER_PROJECT=webkit bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --ui-only
#   BROWSER_PROJECT=both bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --ui-only
#   R364_FORCE_BUILD=1 bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh
#
# 隔离与端口红线：
#   - 独占动态端口段：6861–6899（硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799）
#   - 使用 os.tmpdir() 下独立临时 HOME 与工作区；退出时严格仅按 PIDFILE 回收子进程并清理临时目录
#   - Playwright 产物一律输出至主仓 .devflow/pw-results-r364/test-output，绝不写入 tests/acceptance/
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

API_FILES=(
  "$SUITE/01-api-history-contract.test.mjs"
  "$SUITE/02-api-search-contract.test.mjs"
)
UI_FILES=(
  "$SUITE/03-ui-scrubber-and-lru.spec.mjs"
  "$SUITE/04-ui-auth-invalidation-and-live.spec.mjs"
  "$SUITE/05-ui-jump-anchor-and-search.spec.mjs"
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
    --filter|-g|--grep)
      if [ $# -lt 2 ]; then
        echo "[R364] 参数 $1 需要提供匹配正则" >&2
        exit 2
      fi
      FILTER_PATTERN="$2"
      shift 2
      ;;
    --filter=*)
      FILTER_PATTERN="${1#--filter=}"
      shift
      ;;
    --grep=*)
      FILTER_PATTERN="${1#--grep=}"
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
    echo "[R364] 拒绝非法端口环境变量 ${name}=${val}" >&2
    exit 1
  fi
  case "$PROTECTED_PORTS" in
    *" $val "*)
      echo "[R364] 拒绝受保护端口环境变量 ${name}=${val}" >&2
      exit 1
      ;;
  esac
  if [ "$val" -lt 6861 ] || [ "$val" -gt 6899 ]; then
    echo "[R364] 拒绝越界端口环境变量 ${name}=${val}（仅允许独占区间 6861–6899）" >&2
    exit 1
  fi
}

for env_port_var in PORT CGUI_PORT API_PORT R364_PORT R364_PORT_MIN R364_PORT_MAX CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  check_port_value "$env_port_var" "${!env_port_var:-}"
done

BROWSER_RAW="$(printf '%s' "${BROWSER_PROJECT:-${R364_BROWSER:-chromium}}" | tr '[:upper:]' '[:lower:]')"
case "$BROWSER_RAW" in
  chromium|webkit|both) BROWSER_NAME="$BROWSER_RAW" ;;
  *)
    echo "[R364] 不支持的 BROWSER_PROJECT=${BROWSER_RAW}（仅支持 chromium|webkit|both）" >&2
    exit 2
    ;;
esac

OUT_BASE="${R364_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r364/test-output}"

if [ "$LIST_ONLY" -eq 1 ]; then
  API_COUNT=0
  UI_COUNT=0
  if [ "$RUN_API" -eq 1 ]; then
    for f in "${API_FILES[@]}"; do
      node --check "$f"
    done
    API_OUT="$(node -e '
      const fs = require("node:fs"), path = require("node:path");
      const pat = process.argv[1] ? new RegExp(process.argv[1]) : null;
      const files = process.argv.slice(2);
      const lines = [];
      for (const file of files) {
        const text = fs.readFileSync(file, "utf8");
        const rel = path.basename(file);
        for (const m of text.matchAll(/^test\(\s*([\x27"])(.+?)\1\s*,/gm)) {
          if (!pat || pat.test(m[2])) lines.push(`[API][${rel}] ${m[2]}`);
        }
      }
      for (const l of lines) console.log(l);
      console.log(`__API_COUNT__=${lines.length}`);
    ' "$FILTER_PATTERN" "${API_FILES[@]}")"
    API_COUNT="$(printf '%s\n' "$API_OUT" | sed -n 's/^__API_COUNT__=//p')"
    printf '%s\n' "$API_OUT" | sed '/^__API_COUNT__=/d'
  fi

  if [ "$RUN_UI" -eq 1 ]; then
    for f in "${UI_FILES[@]}"; do
      node --check "$f"
    done
    cd "$WORKTREE"
    PW_ARGS=(--config="$SUITE/playwright.config.mjs" --list)
    if [ -n "$FILTER_PATTERN" ]; then
      PW_ARGS+=(-g "$FILTER_PATTERN")
    fi
    if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then
      PW_ARGS+=("${EXTRA_ARGS[@]}")
    fi
    PW_OUT="$(BROWSER_PROJECT="$BROWSER_NAME" R364_OUTPUT_DIR="$OUT_BASE" npx playwright test "${PW_ARGS[@]}")"
    UI_LIST_OUT="$(node -e '
      const raw = process.argv[1] || "";
      const items = [];
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/^\s*\[([^\]]+)\]\s*›\s*([^:]+):\d+:\d+\s*›\s*(.+)$/);
        if (m) items.push(`[UI][${m[1].trim()}][${m[2].trim()}] ${m[3].trim()}`);
      }
      for (const l of items) console.log(l);
      console.log(`__UI_COUNT__=${items.length}`);
    ' "$PW_OUT")"
    UI_COUNT="$(printf '%s\n' "$UI_LIST_OUT" | sed -n 's/^__UI_COUNT__=//p')"
    printf '%s\n' "$UI_LIST_OUT" | sed '/^__UI_COUNT__=/d'
  fi

  TOTAL=$((API_COUNT + UI_COUNT))
  echo "Total: ${TOTAL} acceptance cases (API: ${API_COUNT}, UI: ${UI_COUNT}, browser: ${BROWSER_NAME})"
  exit 0
fi

TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r364-run-XXXXXX")"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "[R364] 临时隔离目录不合规: $RUN_ROOT" >&2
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
  chmod -R u+rwx "$RUN_ROOT" 2>/dev/null || true
  node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export R364_RUN_ROOT="$RUN_ROOT"
export R364_PIDFILE="$PIDFILE"
export R364_OUTPUT_DIR="$OUT_BASE"
export BROWSER_PROJECT="$BROWSER_NAME"
export R364_BROWSER="$BROWSER_NAME"

if [ "$RUN_UI" -eq 1 ]; then
  if [ "${R364_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
    echo "[R364] 构建前端产物 (cd client && npx vite build)..."
    ( cd "$WORKTREE/client" && npx vite build )
  fi
  [ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R364] client/dist/index.html 不存在" >&2; exit 1; }
fi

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

cd "$WORKTREE"
OVERALL_RC=0
MATCHED_ANY=0

if [ "$RUN_API" -eq 1 ]; then
  MATCHED_API_FILES=()
  for f in "${API_FILES[@]}"; do
    if [ -z "$FILTER_PATTERN" ] || matches_file "$FILTER_PATTERN" "$f"; then
      MATCHED_API_FILES+=("$f")
    fi
  done
  if [ "${#MATCHED_API_FILES[@]}" -gt 0 ]; then
    MATCHED_ANY=1
    echo "[R364] 运行 API 验收测试（${#MATCHED_API_FILES[@]} 个文件）..."
    NODE_ARGS=(--test --test-concurrency=1)
    if [ -n "$FILTER_PATTERN" ]; then
      NODE_ARGS+=(--test-name-pattern="$FILTER_PATTERN")
    fi
    set +e
    node "${NODE_ARGS[@]}" "${MATCHED_API_FILES[@]}"
    rc=$?
    set -e
    [ "$rc" -ne 0 ] && OVERALL_RC="$rc"
  fi
fi

if [ "$RUN_UI" -eq 1 ]; then
  MATCHED_UI_FILES=()
  for f in "${UI_FILES[@]}"; do
    if [ -z "$FILTER_PATTERN" ] || matches_file "$FILTER_PATTERN" "$f"; then
      MATCHED_UI_FILES+=("$f")
    fi
  done
  if [ "${#MATCHED_UI_FILES[@]}" -gt 0 ]; then
    MATCHED_ANY=1
    echo "[R364] 运行 UI 验收测试（browser=${BROWSER_NAME}，${#MATCHED_UI_FILES[@]} 个文件）..."
    PW_ARGS=(--config="$SUITE/playwright.config.mjs" --output="$OUT_BASE")
    if [ -n "$FILTER_PATTERN" ]; then
      PW_ARGS+=(-g "$FILTER_PATTERN")
    fi
    if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then
      PW_ARGS+=("${EXTRA_ARGS[@]}")
    fi
    set +e
    npx playwright test "${PW_ARGS[@]}"
    rc=$?
    set -e
    [ "$rc" -ne 0 ] && OVERALL_RC="$rc"
  fi
fi

if [ "$MATCHED_ANY" -eq 0 ]; then
  echo "[R364] 未匹配到任何验收用例（filter=${FILTER_PATTERN}）" >&2
  exit 1
fi

echo "R364-EXIT $OVERALL_RC"
exit "$OVERALL_RC"
