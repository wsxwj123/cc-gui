#!/usr/bin/env bash
# r341-layered-turn-scrubber 黑盒验收测试一键入口
# 端口段：6741-6769（硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799）
set -euo pipefail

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
OUT_BASE="${R341_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r341/test-output}"
RUN_DIR="/private/var/tmp/cgui-r341-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
HOME_DIR="$ROOT/home"
WS_DIR="$RUN_DIR/r341-workspace"
PIDFILE="$RUN_DIR/pids"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
is_port_denied() { case "$PROTECTED_PORTS" in *" $1 "*) return 0;; esac; return 1; }
is_port_free() { [ -z "$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true)" ]; }
pick_port() {
  local p
  for p in $(seq 6741 6769); do
    is_port_denied "$p" && continue
    if is_port_free "$p"; then echo "$p"; return 0; fi
  done
  echo "6741-6769 范围内未找到空闲端口" >&2
  return 1
}

if [ "${1:-}" = "--list" ]; then
  cd "$WORKTREE"
  exec npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
fi

if [ "${R341_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R341] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "client/dist/index.html 不存在" >&2; exit 1; }

BPORT="$(pick_port)"
for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude-gui" "$WS_DIR" "$RUN_DIR" "$OUT_BASE"
: > "$PIDFILE"

node - "$WORKTREE" "$HOME_DIR" "$WS_DIR" <<'JS'
const fs = require('node:fs');
const path = require('node:path');

const worktree = process.argv[2];
const home = process.argv[3];
const wsPath = fs.realpathSync(process.argv[4]);
const pkgVer = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')).version;

fs.writeFileSync(path.join(home, '.claude-gui', 'prefs.json'), JSON.stringify({ releaseNotesSeen: pkgVer }) + '\n');
fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), new Date().toISOString() + '\n');
fs.writeFileSync(path.join(home, '.claude-gui', 'workspace-trust.json'), JSON.stringify({ trusted: [wsPath] }) + '\n');
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [wsPath]: { hasTrustDialogAccepted: true } } }, null, 2) + '\n');
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-opus-4-6' }) + '\n');

const hash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
const pDir = path.join(home, '.claude', 'projects', hash);
fs.mkdirSync(pDir, { recursive: true });
fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }) + '\n');

function writeSession(sid, count, prefix) {
  const base = { sessionId: sid, cwd: wsPath, version: '2.1.358', userType: 'external', isSidechain: false };
  const lines = [];
  let parent = null;
  const t0 = new Date('2026-12-23T03:00:00.000Z').getTime();
  for (let i = 1; i <= count; i += 1) {
    const uId = `u-${prefix}-${i}`;
    const aId = `a-${prefix}-${i}`;
    lines.push({
      ...base,
      parentUuid: parent,
      type: 'user',
      uuid: uId,
      timestamp: new Date(t0 + i * 180_000).toISOString(),
      message: { role: 'user', content: `${prefix}提问第${i}轮：检查媒体控制与自动化第 ${i} 步` },
    });
    lines.push({
      ...base,
      parentUuid: uId,
      type: 'assistant',
      uuid: aId,
      timestamp: new Date(t0 + i * 180_000 + 4000).toISOString(),
      message: {
        id: `msg-${prefix}-${i}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: `助手第${i}轮详细回复摘要：已核实第 ${i} 项媒体播控、自动化状态及端口边界。` }],
        usage: { input_tokens: 300, output_tokens: 80 },
      },
    });
    parent = aId;
  }
  fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// 45 轮长会话（触发圆点 + 远端短线条带分组）与 4 轮短会话（全部圆点）
writeSession('11111111-2222-4333-8444-555555553411', 45, '长会话刻度');
writeSession('11111111-2222-4333-8444-555555553412', 4, '短会话刻度');
JS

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
      perl -e 'select(undef,undef,undef,0.3)'
    done
    while read -r _name pid; do
      [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true }); } catch {} }' "$RUN_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

CUPRE_URL="$(node -e 'console.log(require("node:url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"
env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
  HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
  CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
  node --import "$CUPRE_URL" "$WORKTREE/server/index.js" > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.25)'
done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null || {
  echo "后端启动失败（端口 $BPORT）" >&2
  tail -n 30 "$RUN_DIR/server.stderr.log" >&2 || true
  exit 1
}

export R341_BASE_URL="http://127.0.0.1:$BPORT"
export R341_OUTPUT_DIR="$OUT_BASE"
echo "[R341] 隔离实例就绪：$R341_BASE_URL（browser=${R341_BROWSER:-chromium}）"

set +e
cd "$WORKTREE"
npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "R341-EXIT $rc"
exit "$rc"
