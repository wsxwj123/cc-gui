#!/usr/bin/env bash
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

LIST_ONLY=0
FILTER_PATTERN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --list|-l) LIST_ONLY=1; shift ;;
    --filter) FILTER_PATTERN="${2:-}"; shift 2 ;;
    --filter=*) FILTER_PATTERN="${1#--filter=}"; shift ;;
    *) shift ;;
  esac
done

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
for var_name in PORT CGUI_PORT API_PORT R351_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT; do
  val="${!var_name:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*)
        echo "[R351] 拒绝受保护端口 ${var_name}=${val}（槽位 3 独占 6771–6799）" >&2
        exit 1
        ;;
    esac
    if [ "$val" -ge 6711 ] && [ "$val" -le 6769 ]; then
      echo "[R351] 拒绝槽位 1/2 端口 ${var_name}=${val}（槽位 3 独占 6771–6799）" >&2
      exit 1
    fi
  fi
done

BROWSER_NAME="${R351_BROWSER:-chromium}"
OUT_BASE="${R351_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r351}"

if [ "$LIST_ONLY" -eq 1 ]; then
  cd "$WORKTREE"
  PW_ARGS=(--config="$SUITE/playwright.config.mjs" --list)
  [ -n "$FILTER_PATTERN" ] && PW_ARGS+=(-g "$FILTER_PATTERN")
  R351_BROWSER="$BROWSER_NAME" R351_OUTPUT_DIR="$OUT_BASE" npx playwright test "${PW_ARGS[@]}"
  exit 0
fi

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r351-run-XXXXXX")"
mkdir -p "$RUN_ROOT/home/.claude/projects" "$RUN_ROOT/home/.claude-gui" "$RUN_ROOT/workspace" "$OUT_BASE"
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
  local pid i alive
  if [ -f "$PIDFILE" ]; then
    while read -r pid; do
      [ -n "${pid:-}" ] && { kill -- "-$pid" 2>/dev/null || true; kill "$pid" 2>/dev/null || true; }
    done < "$PIDFILE"
    for i in 1 2 3 4 5 6; do
      alive=0
      while read -r pid; do
        [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null && alive=1
      done < "$PIDFILE"
      [ "$alive" = 0 ] && break
      sleep 0.2
    done
    while read -r pid; do
      [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null && { kill -9 -- "-$pid" 2>/dev/null || true; kill -9 "$pid" 2>/dev/null || true; }
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "${R351_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R351] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi

# 探测槽位 3 空闲端口（6771–6799）并准备种子会话
SEED_OUT="$(node -e '
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const runRoot = process.argv[1];
const home = path.join(runRoot, "home");
const ws = fs.realpathSync(path.join(runRoot, "workspace"));
const hash = ws.replace(/[/\\]/g, "-");
const projDir = path.join(home, ".claude", "projects", hash);
fs.mkdirSync(projDir, { recursive: true });
const sid = "a3510001-0000-4000-8000-000000000001";
const uId = crypto.randomUUID(), aId = crypto.randomUUID();
const base = { isSidechain: false, userType: "external", entrypoint: "cli", cwd: ws, sessionId: sid, version: "2.1.358", gitBranch: "" };
const lines = [
  { type: "summary", summary: "R351 AskUserQuestion 测试会话", leafUuid: aId },
  { ...base, parentUuid: null, type: "user", isMeta: false, message: { role: "user", content: "请向我提问以确认配置" }, uuid: uId, timestamp: "2026-12-29T09:00:00.000Z" },
  { ...base, parentUuid: uId, type: "assistant", uuid: aId, timestamp: "2026-12-29T09:00:02.000Z", message: { model: "claude-sonnet-4-6", id: "msg_r351", type: "message", role: "assistant", content: [{ type: "text", text: "好的，正在收集配置选项。" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 8 } } },
  { type: "custom-title", customTitle: "R351 AskUserQuestion 测试会话", sessionId: sid },
];
fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ env: {} }, null, 2));
fs.writeFileSync(path.join(home, ".claude-gui", "workspace-trust.json"), JSON.stringify({ ccGui: [ws] }, null, 2));
fs.writeFileSync(path.join(home, ".claude-gui", "prefs.json"), JSON.stringify({ onboardingCompleted: true, onboardingDismissed: true }, null, 2));

async function pickPort() {
  for (let p = 6771; p <= 6799; p++) {
    const ok = await new Promise((res) => {
      const s = net.createServer();
      s.once("error", () => res(false));
      s.once("listening", () => s.close(() => res(true)));
      s.listen(p, "127.0.0.1");
    });
    if (ok) return p;
  }
  throw new Error("no free port in 6771-6799");
}
pickPort().then((port) => {
  console.log(`PORT=${port}`);
  console.log(`SID=${sid}`);
  console.log(`HASH=${hash}`);
  console.log(`WS=${ws}`);
});
' "$RUN_ROOT")"

eval "$SEED_OUT"
export R351_BASE_URL="http://127.0.0.1:${PORT}"
export R351_SID="$SID"
export R351_HASH="$HASH"
export R351_BROWSER="$BROWSER_NAME"
export R351_OUTPUT_DIR="$OUT_BASE"

# 启动隔离后端服务（使用隔离 HOME）
(
  export HOME="$RUN_ROOT/home"
  export USERPROFILE="$RUN_ROOT/home"
  export PORT="$PORT"
  export CGUI_PORT="$PORT"
  exec node "$WORKTREE/server/index.js" > "$RUN_ROOT/server.log" 2>&1
) &
SRV_PID=$!
echo "$SRV_PID" >> "$PIDFILE"

for i in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    curl -sf -m 2 -X POST "http://127.0.0.1:${PORT}/api/onboarding/dismiss" -H "Content-Type: application/json" -d '{"mode":"dismiss"}' >/dev/null 2>&1 || true
    break
  fi
  if ! kill -0 "$SRV_PID" 2>/dev/null; then
    echo "[R351] 隔离后端启动失败：" >&2
    cat "$RUN_ROOT/server.log" >&2 || true
    exit 1
  fi
  sleep 0.25
done

cd "$WORKTREE"
PW_ARGS=(--config="$SUITE/playwright.config.mjs")
[ -n "$FILTER_PATTERN" ] && PW_ARGS+=(-g "$FILTER_PATTERN")
npx playwright test "${PW_ARGS[@]}"
