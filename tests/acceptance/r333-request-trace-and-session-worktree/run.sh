#!/usr/bin/env bash
# r333-request-trace-and-session-worktree 纯黑盒验收测试一键入口（共 22 条：T01–T22）
#
# 用法：
#   bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh --list
#   bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh
#   bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh --api-only
#   bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh --ui-only
#   bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh --filter T05
#
# 隔离：独占端口段 6741–6769，硬拒 6677/6689/6710/8788/8789/8790/8798/8799；
#       所有临时 HOME、Git 夹具、日志、PID 文件与 Playwright 输出均落在 /private/var/tmp/cgui-r333-*；
#       退出时按 PID 精确清理子进程并移除临时目录，tests/acceptance/ 内零残留。
set -uo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

API_FILES=(
  "$SUITE/01-request-traces.test.mjs"
  "$SUITE/02-session-worktree.test.mjs"
)
UI_FILE="$SUITE/ui.spec.mjs"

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
        echo "--filter 需要提供匹配模式" >&2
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

list_cases() {
  node -e '
    const fs = require("fs"), path = require("path");
    const files = process.argv.slice(1);
    let count = 0;
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.basename(file);
      for (const m of text.matchAll(/^test\(\s*([\x27"])(.+?)\1\s*,/gm)) {
        count += 1;
        console.log(`${String(count).padStart(2, "0")}. [${rel}] ${m[2]}`);
      }
    }
    console.log(`Total: ${count} acceptance cases`);
  ' "$@"
}

if [ "$LIST_ONLY" -eq 1 ]; then
  LIST_FILES=()
  [ "$RUN_API" -eq 1 ] && LIST_FILES+=("${API_FILES[@]}")
  [ "$RUN_UI" -eq 1 ] && LIST_FILES+=("$UI_FILE")
  list_cases "${LIST_FILES[@]}"
  exit 0
fi

# 前置拦截受保护端口环境变量
PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
for env_port_var in PORT CGUI_PORT API_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*) echo "拒绝受保护端口 $env_port_var=$val" >&2; exit 1 ;;
    esac
  fi
done

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r333-run-XXXXXX")"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "临时隔离目录不合规: $RUN_ROOT" >&2
  exit 1
fi
mkdir -p "$RUN_ROOT/tmp" "$RUN_ROOT/pw-out"
PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

# 清理可能干扰测试的宿主代理与敏感环境变量
for v in $(env | sed -n 's/^\(\(ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\|CGUI_GEMINI_\|GEMINI_PROXY_\|OPENAI_API_KEY\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS CGUI_TAURI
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
  node -e 'for (const p of process.argv.slice(1)) { try { require("fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export TMPDIR="$RUN_ROOT/tmp"
export R333_RUN_ROOT="$RUN_ROOT"
export R333_PIDFILE="$PIDFILE"
export R333_OUTPUT_DIR="$RUN_ROOT/pw-out"

cd "$WORKTREE"
OVERALL_RC=0

matches_file() {
  local pat="$1"
  shift
  node -e '
    const fs = require("fs");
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
    echo "[R333] 运行 API / 安全 / 跨平台验收测试..."
    NODE_CMD=(node --test --test-force-exit --test-concurrency=1)
    [ -n "$FILTER_PATTERN" ] && NODE_CMD+=("--test-name-pattern=$FILTER_PATTERN")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && NODE_CMD+=("${EXTRA_ARGS[@]}")
    "${NODE_CMD[@]}" "${MATCHED_API_FILES[@]}" || OVERALL_RC=$?
  fi
fi

if [ "$RUN_UI" -eq 1 ]; then
  SHOULD_RUN_UI=1
  if [ -n "$FILTER_PATTERN" ] && ! matches_file "$FILTER_PATTERN" "$UI_FILE"; then
    SHOULD_RUN_UI=0
  fi
  if [ "$SHOULD_RUN_UI" -eq 1 ]; then
    if [ "${R333_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
      echo "[R333] 构建前端静态产物 (cd client && npx vite build)..."
      ( cd "$WORKTREE/client" && npx vite build ) || exit 1
    fi
    echo "[R333] 运行 Playwright Chromium 交互 UI 验收测试..."
    PW_CMD=(npx playwright test --config="$SUITE/playwright.config.mjs")
    [ -n "$FILTER_PATTERN" ] && PW_CMD+=("--grep" "$FILTER_PATTERN")
    [ "${#EXTRA_ARGS[@]}" -gt 0 ] && PW_CMD+=("${EXTRA_ARGS[@]}")
    "${PW_CMD[@]}" || OVERALL_RC=$?
  fi
fi

exit "$OVERALL_RC"
