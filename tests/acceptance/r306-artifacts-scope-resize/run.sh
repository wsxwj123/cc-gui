#!/usr/bin/env bash
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
OUT_BASE="${R306_OUTPUT_DIR:-/private/var/tmp/pw-results-r306-artifacts-scope-resize}"
RUN_DIR="/private/var/tmp/cgui-r306-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
WS_ROOT="/private/var/tmp/cgui-r306-ws-$$"
FAKEBIN="$RUN_DIR/fakebin"
PIDFILE="$RUN_DIR/pids"
VITE_CACHE="$RUN_DIR/vite-cache"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
is_port_denied() { case "$PROTECTED_PORTS" in *" $1 "*) return 0;; esac; return 1; }
is_port_free() { [ -z "$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true)" ]; }
pick_port() {
  local used="$1" start="$2" p
  for p in $(seq "$start" 6999); do
    is_port_denied "$p" && continue
    case " $used " in *" $p "*) continue;; esac
    if is_port_free "$p"; then echo "$p"; return 0; fi
  done
  echo "6700-6999 范围内未找到空闲端口" >&2
  return 1
}

BPORT="$(pick_port "" 6880)"
VPORT="$(pick_port "$BPORT" "$((BPORT + 1))")"

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy

mkdir -p "$ROOT/home/.claude/projects" "$ROOT/home/.claude/plans" "$ROOT/home/.claude/agents" "$ROOT/home/.claude/commands" \
  "$ROOT/home/.claude-gui" "$ROOT/home/Downloads" "$ROOT/home/.ssh" "$WS_ROOT" "$FAKEBIN" "$RUN_DIR" "$OUT_BASE" "$VITE_CACHE"
: > "$PIDFILE"

APP_VER="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$WORKTREE/package.json")"
printf '{"releaseNotesSeen":"%s"}\n' "$APP_VER" > "$ROOT/home/.claude-gui/prefs.json"
printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$ROOT/home/.claude-gui/permission-guide-shown.flag"
printf '{"model":"claude-sonnet-4-6","secretSentinel":"R306_SETTINGS_DO_NOT_TOUCH"}\n' > "$ROOT/home/.claude/settings.json"
printf '# Global Claude Config Sentinel\nR306_GLOBAL_CLAUDE_MD\n' > "$ROOT/home/.claude/CLAUDE.md"
printf '# Global Agent Sentinel\nR306_GLOBAL_AGENT_MD\n' > "$ROOT/home/.claude/agents/a.md"
printf 'Host secret-box\n  IdentityFile ~/.ssh/id_ed25519\n' > "$ROOT/home/.ssh/config"

# 最小化隔离 claude 垫片（仅响应版本与帮助，不触发真实 CLI 调用）
cat > "$FAKEBIN/claude" <<'SH'
#!/bin/sh
case "${1:-}" in
  --version|-v) echo "2.1.341 (Claude Code)"; exit 0 ;;
  --help|-h) echo "Usage: claude [options]"; exit 0 ;;
esac
exit 0
SH
chmod +x "$FAKEBIN/claude"

# 预置默认受信任演示工作区，避免首页出现工作区信任拦截弹窗
node - "$ROOT" "$WS_ROOT" <<'JS'
const fs = require('fs');
const path = require('path');
const root = process.argv[2];
const wsRoot = process.argv[3];
const home = path.join(root, 'home');
const wsPath = path.join(wsRoot, 'r306-bootstrap-ws');
fs.mkdirSync(wsPath, { recursive: true });
const realWs = fs.realpathSync(wsPath);
const hash = realWs.replace(/[^a-zA-Z0-9]/g, '-');
const pDir = path.join(home, '.claude', 'projects', hash);
fs.mkdirSync(pDir, { recursive: true });
fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: realWs, addedAt: Date.now() }));
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [realWs]: { hasTrustDialogAccepted: true } } }, null, 2));
fs.writeFileSync(path.join(home, '.claude-gui', 'workspace-trust.json'), JSON.stringify({ trusted: [realWs] }, null, 2));
JS

SBPROFILE="$RUN_DIR/deny-ports.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  for p in 6677 6689 6710 8788 8789 8798 8799; do
    echo "(deny network-outbound (remote ip \"*:$p\"))"
  done
} > "$SBPROFILE"

USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

cleanup() {
  if [ -f "$PIDFILE" ]; then
    while read -r _ pid; do
      [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    sleep 0.5
    while read -r _ pid; do
      [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("fs").rmSync(p, { recursive: true, force: true }); } catch {} }' "$WS_ROOT" "$RUN_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "$USE_SANDBOX" = 1 ]; then
  PATH="$FAKEBIN:$PATH" HOME="$ROOT/home" USERPROFILE="$ROOT/home" PORT="$BPORT" \
    CGUI_DISABLE_FILE_WATCHER=1 \
    sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js" > "$RUN_DIR/server.log" 2>&1 &
else
  PATH="$FAKEBIN:$PATH" HOME="$ROOT/home" USERPROFILE="$ROOT/home" PORT="$BPORT" \
    CGUI_DISABLE_FILE_WATCHER=1 \
    node "$WORKTREE/server/index.js" > "$RUN_DIR/server.log" 2>&1 &
fi
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 40); do
  curl -sf "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  sleep 0.25
done
curl -sf "http://127.0.0.1:$BPORT/api/health" >/dev/null || { echo "后端启动失败"; tail -n 30 "$RUN_DIR/server.log"; exit 1; }

export R306_API_BASE="http://127.0.0.1:$BPORT"
export R306_HOME="$ROOT/home"
export R306_WS_ROOT="$WS_ROOT"

echo "=== [1/2] API 黑盒测试（8 条：行为 1–8） ==="
API_RC=0
node "$SUITE/check-api.mjs" || API_RC=$?

if [ "${R306_API_ONLY:-0}" = "1" ]; then
  exit "$API_RC"
fi

(
  cd "$WORKTREE/client"
  ISO_VITE_CACHE="$VITE_CACHE" ISO_BACKEND_PORT="$BPORT" node node_modules/vite/bin/vite.js --config "$SUITE/vite.isolated.config.mjs" --host 127.0.0.1 --port "$VPORT" --strictPort > "$RUN_DIR/vite.log" 2>&1
) &
echo "vite $!" >> "$PIDFILE"

for _ in $(seq 1 40); do
  curl -sf "http://127.0.0.1:$VPORT/" >/dev/null && break
  sleep 0.25
done
curl -sf "http://127.0.0.1:$VPORT/" >/dev/null || { echo "Vite 启动失败"; tail -n 30 "$RUN_DIR/vite.log"; exit 1; }

export R306_BASE_URL="http://127.0.0.1:$VPORT"
echo "=== [2/2] UI 端到端黑盒测试（WebKit，10 条：行为 9–18） ==="
UI_RC=0
cd "$WORKTREE"
npx playwright test --config="$SUITE/playwright.config.mjs" "$@" || UI_RC=$?

if [ "$API_RC" -ne 0 ] || [ "$UI_RC" -ne 0 ]; then
  exit 1
fi
