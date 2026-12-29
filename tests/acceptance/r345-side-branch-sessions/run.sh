#!/usr/bin/env bash
# r345-side-branch-sessions 纯黑盒验收测试一键入口（共 28 条：T01–T28，严格对应 B01–B28）
#
# 用法：
#   bash tests/acceptance/r345-side-branch-sessions/run.sh --list
#   R345_BROWSER=webkit bash tests/acceptance/r345-side-branch-sessions/run.sh --list
#   bash tests/acceptance/r345-side-branch-sessions/run.sh
#   bash tests/acceptance/r345-side-branch-sessions/run.sh --api-only
#   bash tests/acceptance/r345-side-branch-sessions/run.sh --ui-only
#   bash tests/acceptance/r345-side-branch-sessions/run.sh --filter T05
#
# 隔离：
#   - 独占端口段 6711–6739，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799
#   - Playwright 产物默认输出到主仓 .devflow/pw-results-r345/（严禁写入 tests/acceptance/）
#   - EXIT / INT / TERM 按 PIDFILE 精确回收本轮拉起的子进程并清理临时运行目录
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
  "$SUITE/01-api-lifecycle-and-fork.test.mjs"
  "$SUITE/02-api-permissions-tools-and-xsession.test.mjs"
  "$SUITE/03-api-security-gates.test.mjs"
)
UI_FILES=(
  "$SUITE/04-ui-entries-and-sidebar.spec.mjs"
  "$SUITE/05-ui-monitor-and-split.spec.mjs"
  "$SUITE/06-ui-bringback-sync-and-compat.spec.mjs"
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
        echo "[R345] --filter 需要提供匹配模式" >&2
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

# 硬拦截受保护端口环境变量（含 --list 模式，确保受保护端口冒烟零副作用即刻拒绝）
PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
for env_port_var in PORT CGUI_PORT API_PORT R345_PORT CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*)
        echo "[R345] 拒绝受保护端口环境变量 ${env_port_var}=${val}（独占区间 6711–6739）" >&2
        exit 1
        ;;
    esac
  fi
done

BROWSER_NAME="${R345_BROWSER:-chromium}"
OUT_BASE="${R345_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r345/test-output}"

if [ "$LIST_ONLY" -eq 1 ]; then
  API_COUNT=0
  UI_COUNT=0
  if [ "$RUN_API" -eq 1 ]; then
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
    cd "$WORKTREE"
    PW_ARGS=(--config="$SUITE/playwright.config.mjs" --list)
    if [ -n "$FILTER_PATTERN" ]; then
      PW_ARGS+=(-g "$FILTER_PATTERN")
    fi
    PW_OUT="$(R345_BROWSER="$BROWSER_NAME" R345_OUTPUT_DIR="$OUT_BASE" npx playwright test "${PW_ARGS[@]}")"
    UI_LIST_OUT="$(node -e '
      const raw = process.argv[1] || "";
      const items = [];
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/^\s*\[[^\]]+\]\s*›\s*([^:]+):\d+:\d+\s*›\s*(.+)$/);
        if (m) items.push(`[UI][${m[1].trim()}] ${m[2].trim()}`);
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

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r345-run-XXXXXX")"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "[R345] 临时隔离目录不合规: $RUN_ROOT" >&2
  exit 1
fi
mkdir -p "$RUN_ROOT/tmp" "$OUT_BASE"
PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

# 保留宿主 Playwright 浏览器缓存路径，防止 HOME 隔离找不到浏览器二进制
HOST_HOME="${HOME:-}"
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -n "$HOST_HOME" ]; then
  if [ -d "$HOST_HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/Library/Caches/ms-playwright"
  elif [ -d "$HOST_HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/.cache/ms-playwright"
  fi
fi

# 剥离可能干扰测试的宿主代理与敏感凭据环境变量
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
export R345_RUN_ROOT="$RUN_ROOT"
export R345_PIDFILE="$PIDFILE"
export R345_OUTPUT_DIR="$OUT_BASE"
export R345_BROWSER="$BROWSER_NAME"

if [ "$RUN_UI" -eq 1 ]; then
  if [ "${R345_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
    echo "[R345] 构建前端产物 (cd client && npx vite build)..."
    ( cd "$WORKTREE/client" && npx vite build )
  fi
  [ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R345] client/dist/index.html 不存在" >&2; exit 1; }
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
    echo "[R345] 运行 API 验收测试（${#MATCHED_API_FILES[@]} 个文件）..."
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
    echo "[R345] 运行 UI 验收测试（browser=${BROWSER_NAME}，${#MATCHED_UI_FILES[@]} 个文件）..."
    PW_ARGS=(--config="$SUITE/playwright.config.mjs")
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
  echo "[R345] 未匹配到任何验收用例（filter=${FILTER_PATTERN}）" >&2
  exit 1
fi

echo "R345-EXIT $OVERALL_RC"
exit "$OVERALL_RC"
