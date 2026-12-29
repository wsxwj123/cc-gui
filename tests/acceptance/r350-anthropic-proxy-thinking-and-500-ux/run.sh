#!/usr/bin/env bash
# r350-anthropic-proxy-thinking-and-500-ux 纯黑盒验收测试入口（16 条：B01–B16）
#
# 用法：
#   bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --list
#   bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh
#   bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --api-only
#   bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --ui-only
#   R350_BROWSER=webkit bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --ui-only
#   R350_FORCE_BUILD=1 bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --ui-only
#   bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --filter B08
#
# 隔离：
#   - 槽位 3 独占端口段：6771–6799
#   - 硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799 及槽位 1（6711–6739）、槽位 2（6741–6769）
#   - 临时 HOME / 工作区 / 日志 / PID 使用 mktemp -d 隔离，退出时按记录 PID 精准清理
#   - Playwright 产物输出至主仓 .devflow/pw-results-r350，绝不写入 tests/acceptance/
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
PW_OUT_DIR="${R350_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r350}"
BROWSER_NAME="$(printf '%s' "${R350_BROWSER:-chromium}" | tr '[:upper:]' '[:lower:]')"
if [ "$BROWSER_NAME" != "webkit" ]; then
  BROWSER_NAME="chromium"
fi
export R350_BROWSER="$BROWSER_NAME"
export R350_OUTPUT_DIR="$PW_OUT_DIR"

API_FILES=(
  "$SUITE/01-anthropic-thinking.test.mjs"
  "$SUITE/02-proxy-500-and-keypool.test.mjs"
)
UI_FILES=(
  "$SUITE/03-error-attribution-ui.spec.mjs"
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
        echo "[R350] --filter 需要提供匹配模式" >&2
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

# 硬拦截受保护端口与槽位 1/2 端口环境变量
PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
check_port_env() {
  local name="$1" val="$2"
  [ -z "$val" ] && return 0
  case "$PROTECTED_PORTS" in
    *" $val "*)
      echo "[R350] 拒绝受保护端口环境变量 ${name}=${val}" >&2
      exit 1
      ;;
  esac
  if [[ "$val" =~ ^[0-9]+$ ]]; then
    if [ "$val" -ge 6711 ] && [ "$val" -le 6739 ]; then
      echo "[R350] 拒绝槽位 1 端口环境变量 ${name}=${val}" >&2
      exit 1
    fi
    if [ "$val" -ge 6741 ] && [ "$val" -le 6769 ]; then
      echo "[R350] 拒绝槽位 2 端口环境变量 ${name}=${val}" >&2
      exit 1
    fi
  fi
}

for env_port_var in PORT CGUI_PORT API_PORT R350_PORT CGUI_TEST_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  check_port_env "$env_port_var" "${!env_port_var:-}"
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
    echo "[R350] 未匹配到任何验收用例 (filter=$FILTER_PATTERN)" >&2
    exit 1
  fi
  exit 0
fi

# 在覆写隔离 HOME 前记录 Playwright 浏览器缓存路径（仅指向浏览器二进制目录，不触碰宿主 .claude/.claude-gui）
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
  if [ -n "${HOME:-}" ] && [ -d "$HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOME/Library/Caches/ms-playwright"
  elif [ -n "${HOME:-}" ] && [ -d "$HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"
  fi
fi

# 清理干扰环境变量与宿主代理
for v in $(env | sed -n 's/^\(\(ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\|CGUI_GEMINI_\|GEMINI_PROXY_\|OPENAI_API_KEY\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED CGUI_TAURI
export NO_PROXY="127.0.0.1,localhost,::1"
export no_proxy="127.0.0.1,localhost,::1"

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r350-run-XXXXXX")"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "[R350] 临时隔离目录不合规: $RUN_ROOT" >&2
  exit 1
fi
UI_WS_DIR=""
mkdir -p "$RUN_ROOT/home/.claude" "$RUN_ROOT/home/.claude-gui" "$RUN_ROOT/tmp" "$PW_OUT_DIR"
PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

cleanup() {
  local _name pid i alive
  if [ -f "$PIDFILE" ]; then
    while read -r _name pid; do
      [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    for i in 1 2 3 4 5 6 7 8 9 10; do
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
  node -e 'for (const p of process.argv.slice(1)) { if (p) try { require("node:fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_ROOT" "$UI_WS_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

is_port_free() {
  node -e 'const net=require("node:net");const s=net.createServer();s.once("error",()=>process.exit(1));s.listen(Number(process.argv[1]),"127.0.0.1",()=>{s.close(()=>process.exit(0));});' "$1"
}
pick_slot3_port() {
  local skip="${1:-}" p
  for p in $(seq 6771 6799); do
    case "$skip" in *" $p "*) continue ;; esac
    if is_port_free "$p"; then echo "$p"; return 0; fi
  done
  echo "[R350] 槽位 3 端口段 6771–6799 内无空闲端口" >&2
  return 1
}

cd "$WORKTREE"
export HOME="$RUN_ROOT/home"
export USERPROFILE="$RUN_ROOT/home"
export TMPDIR="$RUN_ROOT/tmp"
export R350_RUN_ROOT="$RUN_ROOT"
export R350_PIDFILE="$PIDFILE"
export R350_WORKTREE="$WORKTREE"

OVERALL_RC=0

if [ "$RUN_API" -eq 1 ]; then
  echo "=== [R350 API] 代理黑盒验收（B01–B11） ==="
  API_ARGS=(--test --test-force-exit --test-concurrency=1)
  [ -n "$FILTER_PATTERN" ] && API_ARGS+=("--test-name-pattern=$FILTER_PATTERN")
  if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then
    API_ARGS+=("${EXTRA_ARGS[@]}")
  fi
  node "${API_ARGS[@]}" "${API_FILES[@]}"
  API_RC=$?
  [ "$API_RC" -ne 0 ] && OVERALL_RC=$API_RC
fi

if [ "$RUN_UI" -eq 1 ]; then
  if [ "${R350_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
    echo "=== [R350 UI] 构建前端产物 (cd client && npx vite build) ==="
    ( cd "$WORKTREE/client" && npx vite build ) || exit 1
  fi
  [ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R350] client/dist/index.html 不存在" >&2; exit 1; }

  echo "=== [R350 UI] 启动隔离后端并执行 Playwright（B12–B16, browser=$BROWSER_NAME） ==="
  UI_HOME="$RUN_ROOT/ui-home"
  mkdir -p "$UI_HOME/.claude/projects" "$UI_HOME/.claude-gui"
  UI_WS_DIR="$(node -e 'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");process.stdout.write(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),"cgui-r350-ws-")))')"
  MANIFEST_FILE="$RUN_ROOT/ui-manifest.json"
  node "$SUITE/helpers/ui-fixtures.mjs" "$UI_HOME" "$UI_WS_DIR" "$MANIFEST_FILE" || exit 1

  UI_PORT="$(pick_slot3_port "")" || exit 1
  OA_PORT="$(pick_slot3_port " $UI_PORT ")" || exit 1
  AN_PORT="$(pick_slot3_port " $UI_PORT $OA_PORT ")" || exit 1
  GM_PORT="$(pick_slot3_port " $UI_PORT $OA_PORT $AN_PORT ")" || exit 1

  SBPROFILE="$RUN_ROOT/ui-sandbox.sb"
  USE_SANDBOX=0
  if command -v sandbox-exec >/dev/null 2>&1; then
    {
      echo '(version 1)'
      echo '(allow default)'
      for p in 6677 6689 6710 8788 8789 8790 8798 8799; do
        echo "(deny network-outbound (remote ip \"*:$p\"))"
      done
      for p in $(seq 6711 6739) $(seq 6741 6769); do
        echo "(deny network-outbound (remote ip \"*:$p\"))"
      done
    } > "$SBPROFILE"
    if sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
      USE_SANDBOX=1
    fi
  fi

  if [ "$USE_SANDBOX" -eq 1 ]; then
    HOME="$UI_HOME" USERPROFILE="$UI_HOME" PORT="$UI_PORT" HOST=127.0.0.1 \
      OPENAI_PROXY_PORT="$OA_PORT" ANTHROPIC_PROXY_PORT="$AN_PORT" CGUI_GEMINI_PROXY_PORT="$GM_PORT" \
      CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
      sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js" > "$RUN_ROOT/ui-server.log" 2>&1 &
  else
    HOME="$UI_HOME" USERPROFILE="$UI_HOME" PORT="$UI_PORT" HOST=127.0.0.1 \
      OPENAI_PROXY_PORT="$OA_PORT" ANTHROPIC_PROXY_PORT="$AN_PORT" CGUI_GEMINI_PROXY_PORT="$GM_PORT" \
      CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
      node "$WORKTREE/server/index.js" > "$RUN_ROOT/ui-server.log" 2>&1 &
  fi
  UI_PID=$!
  echo "ui-backend $UI_PID" >> "$PIDFILE"

  for _ in $(seq 1 60); do
    curl -sf -m 2 "http://127.0.0.1:$UI_PORT/api/health" >/dev/null && break
    sleep 0.25
  done
  if ! curl -sf -m 2 "http://127.0.0.1:$UI_PORT/api/health" >/dev/null; then
    echo "[R350] UI 隔离后端启动失败 (端口 $UI_PORT)" >&2
    tail -n 30 "$RUN_ROOT/ui-server.log" >&2 || true
    exit 1
  fi
  curl -sf -m 2 -X POST "http://127.0.0.1:$UI_PORT/api/onboarding/dismiss" \
    -H 'Content-Type: application/json' -d '{"mode":"dismiss"}' >/dev/null || true

  export R350_BASE_URL="http://127.0.0.1:$UI_PORT"
  export R350_MANIFEST="$MANIFEST_FILE"

  PW_ARGS=(--config="$SUITE/playwright.config.mjs")
  [ -n "$FILTER_PATTERN" ] && PW_ARGS+=("--grep" "$FILTER_PATTERN")
  if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then
    PW_ARGS+=("${EXTRA_ARGS[@]}")
  fi
  npx playwright test "${PW_ARGS[@]}"
  UI_RC=$?
  [ "$UI_RC" -ne 0 ] && OVERALL_RC=$UI_RC
fi

exit "$OVERALL_RC"
