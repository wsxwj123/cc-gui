#!/usr/bin/env bash
# r377-control-push-updates 纯黑盒验收测试一键入口（共 22 条：API T01–T12 + UI T13–T22）
#
# 用法：
#   bash tests/acceptance/r377-control-push-updates/run.sh
#   bash tests/acceptance/r377-control-push-updates/run.sh --api-only
#   bash tests/acceptance/r377-control-push-updates/run.sh --ui-only
#   bash tests/acceptance/r377-control-push-updates/run.sh --list
#   PLAYWRIGHT_PROJECT=webkit bash tests/acceptance/r377-control-push-updates/run.sh --ui-only
#   BROWSER_PROJECT=both      bash tests/acceptance/r377-control-push-updates/run.sh --ui-only
#   R377_FORCE_BUILD=1        bash tests/acceptance/r377-control-push-updates/run.sh --ui-only
#
# 端口与清理隔离：
#   - 独占端口段 6800–6809
#   - 硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799
#   - 所有临时 HOME、日志与 Playwright 产物写入系统临时目录（严禁污染 tests/acceptance/）
#   - 退出按 R377_PIDFILE 精确回收子进程并清理临时目录
set -euo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
API_FILE="$SUITE/01-api-control-feed.test.mjs"
UI_FILE="$SUITE/02-ui-control-feed.spec.mjs"

LIST_ONLY=0
RUN_API=1
RUN_UI=1
FILTER_PATTERN=""

while [ $# -gt 0 ]; do
  case "$1" in
    --list|-l) LIST_ONLY=1; shift ;;
    --api-only) RUN_API=1; RUN_UI=0; shift ;;
    --ui-only) RUN_API=0; RUN_UI=1; shift ;;
    --filter)
      [ $# -ge 2 ] || { echo "[R377] --filter 需要提供匹配模式" >&2; exit 2; }
      FILTER_PATTERN="$2"; shift 2 ;;
    --filter=*) FILTER_PATTERN="${1#--filter=}"; shift ;;
    *) echo "[R377] 未知参数: $1" >&2; exit 2 ;;
  esac
done

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
check_port() {
  local name="$1" val="$2"
  [ -z "$val" ] && return 0
  if ! [[ "$val" =~ ^[0-9]+$ ]]; then
    echo "[R377] 拒绝非法端口环境变量 ${name}=${val}" >&2
    exit 1
  fi
  case "$PROTECTED_PORTS" in
    *" $val "*)
      echo "[R377] 拒绝受保护端口 ${name}=${val}" >&2
      exit 1
      ;;
  esac
  if [ "$val" -lt 6800 ] || [ "$val" -gt 6809 ]; then
    echo "[R377] 拒绝越界端口 ${name}=${val}（仅允许 6800–6809）" >&2
    exit 1
  fi
}

for v in PORT CGUI_PORT API_PORT R377_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT; do
  check_port "$v" "${!v:-}"
done

PW_PROJECT="$(printf '%s' "${PLAYWRIGHT_PROJECT:-${BROWSER_PROJECT:-${R377_BROWSER:-chromium}}}" | tr '[:upper:]' '[:lower:]')"
case "$PW_PROJECT" in
  chromium|webkit|both) ;;
  *)
    echo "[R377] 不支持的 PLAYWRIGHT_PROJECT/BROWSER_PROJECT=${PW_PROJECT}（仅支持 chromium|webkit|both）" >&2
    exit 2
    ;;
esac

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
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
    PW_ARGS=(--config="$SUITE/playwright.config.mjs" --list)
    [ -n "$FILTER_PATTERN" ] && PW_ARGS+=(-g "$FILTER_PATTERN")
    PW_OUT="$(PLAYWRIGHT_PROJECT="$PW_PROJECT" npx playwright test "${PW_ARGS[@]}")"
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

RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r377-run-XXXXXX")"
OUT_BASE="${R377_OUTPUT_DIR:-$RUN_ROOT/pw-output}"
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
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy NODE_USE_ENV_PROXY CGUI_TAURI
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
export R377_RUN_ROOT="$RUN_ROOT"
export R377_PIDFILE="$PIDFILE"
export R377_OUTPUT_DIR="$OUT_BASE"
export PLAYWRIGHT_PROJECT="$PW_PROJECT"

if [ "$RUN_UI" -eq 1 ]; then
  if [ "${R377_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
    echo "[R377] 构建前端产物 (cd client && npx vite build)..."
    ( cd "$WORKTREE/client" && npx vite build )
  fi
  [ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R377] client/dist/index.html 不存在" >&2; exit 1; }
fi

cd "$WORKTREE"
OVERALL_RC=0

if [ "$RUN_API" -eq 1 ]; then
  echo "[R377] 运行 API 验收测试..."
  NODE_ARGS=(--test --test-concurrency=1)
  [ -n "$FILTER_PATTERN" ] && NODE_ARGS+=(--test-name-pattern="$FILTER_PATTERN")
  set +e
  node "${NODE_ARGS[@]}" "$API_FILE"
  rc=$?
  set -e
  [ "$rc" -ne 0 ] && OVERALL_RC="$rc"
fi

if [ "$RUN_UI" -eq 1 ]; then
  echo "[R377] 运行 UI 验收测试（project=${PW_PROJECT}）..."
  PW_ARGS=(--config="$SUITE/playwright.config.mjs")
  [ -n "$FILTER_PATTERN" ] && PW_ARGS+=(-g "$FILTER_PATTERN")
  set +e
  npx playwright test "${PW_ARGS[@]}"
  rc=$?
  set -e
  [ "$rc" -ne 0 ] && OVERALL_RC="$rc"
fi

echo "R377-EXIT $OVERALL_RC"
exit "$OVERALL_RC"
