#!/usr/bin/env bash
# r300-automations 纯黑盒隔离验收套件入口
# 用法：
#   bash tests/acceptance/r300-automations/run.sh               # 全量（后端 23 条 + 前端 3 条）
#   bash tests/acceptance/r300-automations/run.sh --api-only    # 仅跑后端 HTTP/WS 黑盒 23 条
#   bash tests/acceptance/r300-automations/run.sh --ui-only     # 仅跑前端 WebKit 黑盒 3 条（支持透传 Playwright 参数）
set -uo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
OUT_BASE="${R300_OUTPUT_DIR:-/private/var/tmp/pw-results-r300-automations}"
RUN_DIR="/private/var/tmp/cgui-r300-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
WS_ROOT="/private/var/tmp/cgui-r300-ws-$$"
PIDFILE="$RUN_DIR/pids"
VITE_CACHE="$RUN_DIR/vite-cache"
FAKEBIN="$RUN_DIR/fakebin"

MODE="all"
PW_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --api-only) MODE="api" ;;
    --ui-only) MODE="ui" ;;
    *) PW_ARGS+=("$arg") ;;
  esac
done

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

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY="127.0.0.1,localhost"
export no_proxy="127.0.0.1,localhost"

mkdir -p "$RUN_DIR" "$ROOT/home/.claude/projects" "$ROOT/home/.claude-gui" "$ROOT/home/fake-claude" "$WS_ROOT" "$OUT_BASE" "$VITE_CACHE" "$FAKEBIN"
: > "$PIDFILE"

# 构造 PATH 上的假 claude 替身（只说标准 stream-json 与 workspace-trust，不消耗 API 额度）
NODE_BIN="$(command -v node)"
cat > "$FAKEBIN/claude" <<EOF
#!/bin/sh
exec "$NODE_BIN" "$SUITE/helpers/fake-claude.mjs" "\$@"
EOF
chmod 0755 "$FAKEBIN/claude" "$SUITE/helpers/fake-claude.mjs"

# sandbox-exec 配置：严禁连接受保护端口（6677/6689/6710/8788/8789/8798/8799）
SBPROFILE="$RUN_DIR/deny-ports.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  for p in 6677 6689 6710 8788 8789 8798 8799; do
    echo "(deny network-outbound (remote ip \"*:$p\"))"
    echo "(deny network-bind (local ip \"*:$p\"))"
    echo "(deny network-inbound (local ip \"*:$p\"))"
  done
} > "$SBPROFILE"

USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

CUPRE_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"
NOOUT_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/no-outbound.mjs")"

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

API_RC=0
UI_RC=0

# ───────── 第一段：后端 HTTP / WS / 磁盘 / Git Worktree 黑盒（T01–T23）─────────
if [ "$MODE" = "all" ] || [ "$MODE" = "api" ]; then
  echo "=== [r300-automations] 第一段：后端黑盒验收（T01–T23） ==="
  R300_RUN_DIR="$RUN_DIR" \
  R300_WS_ROOT="$WS_ROOT" \
  R300_FAKEBIN="$FAKEBIN" \
  R300_SBPROFILE="$SBPROFILE" \
  R300_USE_SANDBOX="$USE_SANDBOX" \
  R300_CUPRE_URL="$CUPRE_URL" \
  R300_NOOUT_URL="$NOOUT_URL" \
  R300_PIDFILE="$PIDFILE" \
  node "$SUITE/check-api.mjs"
  API_RC=$?
  echo "=== [r300-automations] 第一段退出码: $API_RC ==="
fi

# ───────── 第二段：前端 WebKit 黑盒验收（T24–T26）─────────
if [ "$MODE" = "all" ] || [ "$MODE" = "ui" ]; then
  echo "=== [r300-automations] 第二段：前端 WebKit 黑盒验收（T24–T26） ==="
  BPORT="$(pick_port "" 6830)" || exit 1
  VPORT="$(pick_port "$BPORT" "$((BPORT + 1))")" || exit 1

  UI_HOME="$ROOT/home"
  UI_CTL="$UI_HOME/fake-claude"
  UI_WS_GIT="$WS_ROOT/r300-ui-git-repo"
  UI_WS_PLAIN="$WS_ROOT/r300-ui-plain-ws"
  mkdir -p "$UI_WS_GIT" "$UI_WS_PLAIN"

  # 初始化真实 Git 仓库并做基线提交，同时写入隔离 HOME 信任配置
  git -C "$UI_WS_GIT" init -b main >/dev/null 2>&1
  git -C "$UI_WS_GIT" config user.name "R300 UI"
  git -C "$UI_WS_GIT" config user.email "r300-ui@example.com"
  printf '# R300 UI Git Repo\n' > "$UI_WS_GIT/README.md"
  git -C "$UI_WS_GIT" add README.md >/dev/null 2>&1
  git -C "$UI_WS_GIT" commit -m "init" >/dev/null 2>&1

  APP_VER="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$WORKTREE/package.json")"
  printf '{"releaseNotesSeen":"%s","desktopNotifications":true}\n' "$APP_VER" > "$UI_HOME/.claude-gui/prefs.json"
  printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$UI_HOME/.claude-gui/permission-guide-shown.flag"
  printf '{"model":"claude-sonnet-4-6"}\n' > "$UI_HOME/.claude/settings.json"

  node - "$UI_HOME" "$UI_WS_GIT" "$UI_WS_PLAIN" <<'JS'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const [home, wsGitRaw, wsPlainRaw] = process.argv.slice(2);
const wsGit = fs.realpathSync(wsGitRaw);
const wsPlain = fs.realpathSync(wsPlainRaw);
const projects = {};
for (const wsPath of [wsGit, wsPlain]) {
  const hash = wsPath.replace(/[^a-zA-Z0-9-]/g, '-');
  const pDir = path.join(home, '.claude', 'projects', hash);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }));
  // 写入 1 条占位会话让工作区在左侧栏稳定出现
  const sid = crypto.randomUUID();
  const uUuid = crypto.randomUUID();
  const aUuid = crypto.randomUUID();
  const now = new Date().toISOString();
  const lines = [
    { type: 'summary', summary: `工作区初始化 ${path.basename(wsPath)}`, leafUuid: aUuid },
    { isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sid, version: '2.1.345', parentUuid: null, type: 'user', uuid: uUuid, timestamp: now, message: { role: 'user', content: 'init' } },
    { isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sid, version: '2.1.345', parentUuid: uUuid, type: 'assistant', uuid: aUuid, timestamp: now, message: { id: 'msg_init', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 } } },
  ];
  fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  projects[wsPath] = { hasTrustDialogAccepted: true };
}
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects }, null, 2));
fs.writeFileSync(path.join(home, '.claude-gui', 'workspace-trust.json'), JSON.stringify({ trusted: [wsGit, wsPlain] }, null, 2));
JS

  if [ "$USE_SANDBOX" = 1 ]; then
    HOME="$UI_HOME" USERPROFILE="$UI_HOME" CU_TEST_HOME="$UI_HOME" PORT="$BPORT" \
      PATH="$FAKEBIN:$PATH" CGUI_FAKE_CLAUDE_DIR="$UI_CTL" \
      CGUI_DISABLE_FILE_WATCHER=1 \
      NODE_OPTIONS="--import=$NOOUT_URL --import=$CUPRE_URL" \
      sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js" > "$RUN_DIR/ui-server.log" 2>&1 &
  else
    HOME="$UI_HOME" USERPROFILE="$UI_HOME" CU_TEST_HOME="$UI_HOME" PORT="$BPORT" \
      PATH="$FAKEBIN:$PATH" CGUI_FAKE_CLAUDE_DIR="$UI_CTL" \
      CGUI_DISABLE_FILE_WATCHER=1 \
      NODE_OPTIONS="--import=$NOOUT_URL --import=$CUPRE_URL" \
      node "$WORKTREE/server/index.js" > "$RUN_DIR/ui-server.log" 2>&1 &
  fi
  echo "ui-backend $!" >> "$PIDFILE"

  for _ in $(seq 1 60); do
    curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
    sleep 0.25
  done
  if ! curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null; then
    echo "前端验收隔离后端启动失败，日志如下：" >&2
    tail -n 40 "$RUN_DIR/ui-server.log" >&2 || true
    exit 1
  fi

  (
    cd "$WORKTREE/client"
    ISO_VITE_CACHE="$VITE_CACHE" ISO_BACKEND_PORT="$BPORT" \
      node node_modules/vite/bin/vite.js --config "$SUITE/vite.isolated.config.mjs" \
      --host 127.0.0.1 --port "$VPORT" --strictPort > "$RUN_DIR/vite.log" 2>&1
  ) &
  echo "vite $!" >> "$PIDFILE"

  for _ in $(seq 1 80); do
    curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null && break
    sleep 0.25
  done
  if ! curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null; then
    echo "隔离 Vite 启动失败，日志如下：" >&2
    tail -n 40 "$RUN_DIR/vite.log" >&2 || true
    exit 1
  fi

  if [ "${#PW_ARGS[@]}" -gt 0 ]; then
    R300_BASE_URL="http://127.0.0.1:$VPORT" \
    R300_BACKEND_URL="http://127.0.0.1:$BPORT" \
    R300_UI_HOME="$UI_HOME" \
    R300_UI_CTL="$UI_CTL" \
    R300_UI_WS_GIT="$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$UI_WS_GIT")" \
    R300_UI_WS_PLAIN="$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$UI_WS_PLAIN")" \
    R300_OUTPUT_DIR="$OUT_BASE" \
    npx --prefix "$WORKTREE" playwright test --config="$SUITE/playwright.config.mjs" "${PW_ARGS[@]}"
  else
    R300_BASE_URL="http://127.0.0.1:$VPORT" \
    R300_BACKEND_URL="http://127.0.0.1:$BPORT" \
    R300_UI_HOME="$UI_HOME" \
    R300_UI_CTL="$UI_CTL" \
    R300_UI_WS_GIT="$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$UI_WS_GIT")" \
    R300_UI_WS_PLAIN="$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$UI_WS_PLAIN")" \
    R300_OUTPUT_DIR="$OUT_BASE" \
    npx --prefix "$WORKTREE" playwright test --config="$SUITE/playwright.config.mjs"
  fi
  UI_RC=$?
  echo "=== [r300-automations] 第二段退出码: $UI_RC ==="
fi

if [ "$API_RC" -ne 0 ] || [ "$UI_RC" -ne 0 ]; then
  echo "[r300-automations] 验收汇总：API_RC=$API_RC, UI_RC=$UI_RC" >&2
  exit 1
fi
echo "[r300-automations] 全量验收通过！"
exit 0
