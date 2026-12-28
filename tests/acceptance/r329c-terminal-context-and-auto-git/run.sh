#!/usr/bin/env bash
# r329c-terminal-context-and-auto-git 黑盒验收测试一键入口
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
OUT_BASE="${R329C_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r329c/test-output}"
RUN_DIR="/private/var/tmp/cgui-r329c-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
HOME_DIR="$ROOT/home"
WS_DIR="$RUN_DIR/r329c-base-workspace"
NEW_DIR="$RUN_DIR/r329c-new-auto-git"
EMPTY_DIR="$RUN_DIR/r329c-existing-empty"
NONEMPTY_DIR="$RUN_DIR/r329c-existing-nonempty"
EXISTING_GIT_DIR="$RUN_DIR/r329c-existing-git-repo"
API_NEW_DIR="$RUN_DIR/r329c-api-new-git"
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

if [ "${R329C_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R329C] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "client/dist/index.html 不存在" >&2; exit 1; }

BPORT="$(pick_port)"
OAPORT="$(pick_port)"
for p in $(seq $((BPORT + 1)) 6769); do
  is_port_denied "$p" && continue
  if is_port_free "$p"; then OAPORT="$p"; break; fi
done
ANPORT="$OAPORT"
for p in $(seq $((OAPORT + 1)) 6769); do
  is_port_denied "$p" && continue
  if is_port_free "$p"; then ANPORT="$p"; break; fi
done
GMPORT="$ANPORT"
for p in $(seq $((ANPORT + 1)) 6769); do
  is_port_denied "$p" && continue
  if is_port_free "$p"; then GMPORT="$p"; break; fi
done

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude-gui" "$WS_DIR" "$EMPTY_DIR" "$NONEMPTY_DIR" "$EXISTING_GIT_DIR" "$RUN_DIR" "$OUT_BASE"
: > "$PIDFILE"

printf 'hello existing file\n' > "$NONEMPTY_DIR/hello.txt"
(
  cd "$EXISTING_GIT_DIR"
  git init -q
  git config user.email "r329c@example.com"
  git config user.name "R329C Test"
  printf 'initial repo\n' > README.md
  git add README.md
  git commit -q -m "initial"
)

node - "$WORKTREE" "$HOME_DIR" "$WS_DIR" "$NEW_DIR" "$EMPTY_DIR" "$NONEMPTY_DIR" "$EXISTING_GIT_DIR" "$API_NEW_DIR" <<'JS'
const fs = require('node:fs');
const path = require('node:path');

const worktree = process.argv[2];
const home = process.argv[3];
const wsPath = fs.realpathSync(process.argv[4]);
const newPath = process.argv[5];
const emptyPath = fs.realpathSync(process.argv[6]);
const nonEmptyPath = fs.realpathSync(process.argv[7]);
const existingGitPath = fs.realpathSync(process.argv[8]);
const apiNewPath = process.argv[9];
const pkgVer = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')).version;

const trusted = [wsPath, newPath, emptyPath, nonEmptyPath, existingGitPath, apiNewPath];
const projectsMap = {};
for (const p of trusted) projectsMap[p] = { hasTrustDialogAccepted: true };

fs.writeFileSync(path.join(home, '.claude-gui', 'prefs.json'), JSON.stringify({ releaseNotesSeen: pkgVer, onboardingCompleted: true, onboardingDismissed: true }) + '\n');
fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), new Date().toISOString() + '\n');
fs.writeFileSync(path.join(home, '.claude-gui', 'workspace-trust.json'), JSON.stringify({ trusted }) + '\n');
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: projectsMap }, null, 2) + '\n');
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-opus-4-6', env: { ANTHROPIC_API_KEY: 'sk-ant-r329c-dummy' } }) + '\n');

const hash = wsPath.replace(/[^A-Za-z0-9]/g, '-');
const projDir = path.join(home, '.claude', 'projects', hash);
fs.mkdirSync(projDir, { recursive: true });
fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }, null, 2) + '\n');

const sid = '11111111-1111-4111-8111-111111111329';
const nowIso = new Date().toISOString();
const base = { parentUuid: null, isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sid, version: '2.1.76', gitBranch: '' };
fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), [
  JSON.stringify({ type: 'summary', summary: 'r329c 测试会话', leafUuid: 'a1' }),
  JSON.stringify({ ...base, type: 'user', isMeta: false, uuid: 'u1', timestamp: nowIso, message: { role: 'user', content: 'r329c 测试会话' } }),
  JSON.stringify({ ...base, type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: nowIso, message: { id: 'msg-a1', type: 'message', role: 'assistant', model: 'claude-opus-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: '准备就绪。' }], usage: { input_tokens: 100, output_tokens: 40 } } }),
].join('\n') + '\n');
JS

cleanup() {
  if [ -f "$PIDFILE" ]; then
    while IFS= read -r pid; do
      [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    sleep 0.2
    while IFS= read -r pid; do
      [ -n "$pid" ] && kill -9 "$pid" 2>/dev/null || true
    done < "$PIDFILE"
  fi
  rm -rf "$RUN_DIR"
}
trap cleanup EXIT

HOME="$HOME_DIR" \
PORT="$BPORT" \
HOST="127.0.0.1" \
OPENAI_PROXY_PORT="$OAPORT" \
ANTHROPIC_PROXY_PORT="$ANPORT" \
CGUI_GEMINI_PROXY_PORT="$GMPORT" \
CGUI_DISABLE_FILE_WATCHER="1" \
CGUI_OPEN_BROWSER="0" \
DISABLE_AUTOUPDATER="1" \
node "$WORKTREE/server/index.js" > "$RUN_DIR/server.log" 2>&1 &
SPID=$!
echo "$SPID" >> "$PIDFILE"

READY=0
for _ in $(seq 1 80); do
  if curl -fsS "http://127.0.0.1:$BPORT/api/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  if ! kill -0 "$SPID" 2>/dev/null; then
    cat "$RUN_DIR/server.log" >&2 || true
    echo "隔离后端启动失败" >&2
    exit 1
  fi
  sleep 0.2
done
[ "$READY" = "1" ] || { cat "$RUN_DIR/server.log" >&2 || true; echo "隔离后端超时未就绪" >&2; exit 1; }

echo "[R329C] 隔离实例就绪：http://127.0.0.1:$BPORT（browser=${R329C_BROWSER:-chromium}）"
set +e
(
  cd "$WORKTREE"
  R329C_BASE_URL="http://127.0.0.1:$BPORT" \
  R329C_OUTPUT_DIR="$OUT_BASE" \
  R329C_WS_DIR="$WS_DIR" \
  R329C_NEW_DIR="$NEW_DIR" \
  R329C_EMPTY_DIR="$EMPTY_DIR" \
  R329C_NONEMPTY_DIR="$NONEMPTY_DIR" \
  R329C_EXISTING_GIT_DIR="$EXISTING_GIT_DIR" \
  R329C_API_NEW_DIR="$API_NEW_DIR" \
  npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
)
CODE=$?
set -e
echo "R329C-EXIT $CODE"
exit "$CODE"
