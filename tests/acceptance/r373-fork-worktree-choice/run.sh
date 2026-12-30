#!/usr/bin/env bash
# r373-fork-worktree-choice 纯黑盒验收测试一键入口（共 23 条：API 16 + UI 7）
#
# 用法：
#   bash tests/acceptance/r373-fork-worktree-choice/run.sh
#   bash tests/acceptance/r373-fork-worktree-choice/run.sh --api-only
#   bash tests/acceptance/r373-fork-worktree-choice/run.sh --ui-only
#   bash tests/acceptance/r373-fork-worktree-choice/run.sh --list
#   bash tests/acceptance/r373-fork-worktree-choice/run.sh --filter R373-A01
#   PLAYWRIGHT_PROJECT=webkit bash tests/acceptance/r373-fork-worktree-choice/run.sh --ui-only
#   PLAYWRIGHT_PROJECT=both   bash tests/acceptance/r373-fork-worktree-choice/run.sh --ui-only
#
# 端口与隔离红线：
#   - 独占端口段 6780–6789
#   - 硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
#   - 临时 HOME/CLAUDE_CONFIG_DIR/日志/PID 写入系统临时目录；Playwright 产物指向主仓 .devflow/pw-results-r373
#   - 严禁在 tests/acceptance/ 残留临时文件；收尾仅按 PIDFILE 精确停服
set -euo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
API_FILE="$SUITE/01-api-fork-worktree.test.mjs"
UI_FILE="$SUITE/02-ui-fork-worktree.spec.mjs"
DEFAULT_PW_OUT="/Users/wsxwj/Desktop/claude/claude gui/.devflow/pw-results-r373"

LIST_ONLY=0
RUN_API=1
RUN_UI=1
FILTER_PATTERN=""
EXTRA_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --list|-l) LIST_ONLY=1; shift ;;
    --api-only) RUN_API=1; RUN_UI=0; shift ;;
    --ui-only) RUN_API=0; RUN_UI=1; shift ;;
    --filter)
      if [ $# -lt 2 ]; then
        echo "[R373] --filter 需要提供匹配模式" >&2
        exit 2
      fi
      FILTER_PATTERN="$2"
      shift 2
      ;;
    --filter=*) FILTER_PATTERN="${1#--filter=}"; shift ;;
    *) EXTRA_ARGS+=("$1"); shift ;;
  esac
done

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
check_port() {
  local name="$1" val="$2"
  [ -z "$val" ] && return 0
  if ! [[ "$val" =~ ^[0-9]+$ ]]; then
    echo "[R373] 拒绝非法端口环境变量 ${name}=${val}" >&2
    exit 1
  fi
  case "$PROTECTED_PORTS" in
    *" $val "*)
      echo "[R373] 拒绝受保护端口 ${name}=${val}" >&2
      exit 1
      ;;
  esac
  if [ "$val" -lt 6780 ] || [ "$val" -gt 6789 ]; then
    echo "[R373] 拒绝越界端口 ${name}=${val}（仅允许 6780–6789）" >&2
    exit 1
  fi
}

for v in PORT CGUI_PORT API_PORT R373_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  check_port "$v" "${!v:-}"
done

PW_PROJECT="$(printf '%s' "${PLAYWRIGHT_PROJECT:-${BROWSER_PROJECT:-${R373_BROWSER:-chromium}}}" | tr '[:upper:]' '[:lower:]')"
case "$PW_PROJECT" in
  chromium|webkit|both) ;;
  *)
    echo "[R373] 不支持的 PLAYWRIGHT_PROJECT=${PW_PROJECT}（仅支持 chromium|webkit|both）" >&2
    exit 2
    ;;
esac

OUT_BASE="${R373_OUTPUT_DIR:-$DEFAULT_PW_OUT}"
TMPBASE_DIR="/private/var/tmp"
if [ ! -d "$TMPBASE_DIR" ] || [ ! -w "$TMPBASE_DIR" ]; then
  TMPBASE_DIR="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi

if [ "$LIST_ONLY" -eq 1 ]; then
  API_COUNT=0
  UI_COUNT=0
  if [ "$RUN_API" -eq 1 ]; then
    API_OUT="$(node -e '
      const fs = require("node:fs");
      const pat = process.argv[1] ? new RegExp(process.argv[1]) : null;
      const text = fs.readFileSync(process.argv[2], "utf8");
      const hits = [];
      for (const m of text.matchAll(/^test\(\s*([\x27"])(.+?)\1\s*,/gm)) {
        if (!pat || pat.test(m[2])) hits.push(`[API] ${m[2]}`);
      }
      hits.forEach((h) => console.log(h));
      console.log(`__COUNT__=${hits.length}`);
    ' "$FILTER_PATTERN" "$API_FILE")"
    API_COUNT="$(printf '%s\n' "$API_OUT" | sed -n 's/^__COUNT__=//p')"
    printf '%s\n' "$API_OUT" | sed '/^__COUNT__=/d'
  fi
  if [ "$RUN_UI" -eq 1 ]; then
    cd "$WORKTREE"
    PW_ARGS=(--config="$SUITE/playwright.config.mjs" --list --output="$OUT_BASE")
    [ -n "$FILTER_PATTERN" ] && PW_ARGS+=(-g "$FILTER_PATTERN")
    PW_OUT="$(PLAYWRIGHT_PROJECT="$PW_PROJECT" R373_OUTPUT_DIR="$OUT_BASE" npx playwright test "${PW_ARGS[@]}")"
    UI_OUT="$(node -e '
      const raw = process.argv[1] || "";
      const hits = [];
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/^\s*\[([^\]]+)\]\s*›\s*[^:]+:\d+:\d+\s*›\s*(.+)$/);
        if (m) hits.push(`[UI][${m[1].trim()}] ${m[2].trim()}`);
      }
      hits.forEach((h) => console.log(h));
      console.log(`__COUNT__=${hits.length}`);
    ' "$PW_OUT")"
    UI_COUNT="$(printf '%s\n' "$UI_OUT" | sed -n 's/^__COUNT__=//p')"
    printf '%s\n' "$UI_OUT" | sed '/^__COUNT__=/d'
  fi
  echo "Total: $((API_COUNT + UI_COUNT)) acceptance cases (API: ${API_COUNT}, UI: ${UI_COUNT}, project: ${PW_PROJECT})"
  exit 0
fi

RUN_ROOT="$(mktemp -d "$TMPBASE_DIR/cgui-r373-run-XXXXXX")"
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

for v in $(env | sed -n 's/^\(\(ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\|CGUI_GEMINI_\|GEMINI_PROXY_\|OPENAI_API_KEY\|TUNNEL_TOKEN\|TUNNEL_HOSTNAME\)[A-Za-z0-9_]*\)=.*/\1/p'); do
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
export R373_RUN_ROOT="$RUN_ROOT"
export R373_PIDFILE="$PIDFILE"
export R373_OUTPUT_DIR="$OUT_BASE"
export PLAYWRIGHT_PROJECT="$PW_PROJECT"

if [ "$RUN_UI" -eq 1 ]; then
  if [ "${R373_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
    echo "[R373] 构建前端产物 (cd client && npx vite build)..."
    ( cd "$WORKTREE/client" && npx vite build )
  fi
  [ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R373] client/dist/index.html 不存在" >&2; exit 1; }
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
  if [ -z "$FILTER_PATTERN" ] || matches_file "$FILTER_PATTERN" "$API_FILE"; then
    MATCHED_ANY=1
    echo "[R373] 运行 API 验收测试..."
    NODE_ARGS=(--test --test-concurrency=1)
    [ -n "$FILTER_PATTERN" ] && NODE_ARGS+=(--test-name-pattern="$FILTER_PATTERN")
    set +e
    node "${NODE_ARGS[@]}" "$API_FILE"
    rc=$?
    set -e
    [ "$rc" -ne 0 ] && OVERALL_RC="$rc"
  fi
fi

if [ "$RUN_UI" -eq 1 ]; then
  if [ -z "$FILTER_PATTERN" ] || matches_file "$FILTER_PATTERN" "$UI_FILE"; then
    MATCHED_ANY=1
    echo "[R373] 运行 UI 验收测试（project=${PW_PROJECT}）..."
    PW_ARGS=(--config="$SUITE/playwright.config.mjs" --output="$OUT_BASE")
    [ -n "$FILTER_PATTERN" ] && PW_ARGS+=(-g "$FILTER_PATTERN")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && PW_ARGS+=("${EXTRA_ARGS[@]}")
    set +e
    npx playwright test "${PW_ARGS[@]}"
    rc=$?
    set -e
    [ "$rc" -ne 0 ] && OVERALL_RC="$rc"
  fi
fi

if [ "$MATCHED_ANY" -eq 0 ]; then
  echo "[R373] 未匹配到任何验收用例（filter=${FILTER_PATTERN}）" >&2
  exit 1
fi

echo "R373-EXIT $OVERALL_RC"
exit "$OVERALL_RC"
