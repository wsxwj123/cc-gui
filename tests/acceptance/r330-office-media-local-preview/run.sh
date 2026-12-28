#!/usr/bin/env bash
# r330-office-media-local-preview 纯黑盒验收测试一键入口
# 用法：
#   bash tests/acceptance/r330-office-media-local-preview/run.sh [--list] [--api-only] [--ui-only] [--filter <regex>]
# 隔离与端口红线：
#   - 独占端口段：6711–6739（动态探测空闲端口，硬拒 6677/6689/6710/8788/8789/8790/8798/8799）。
#   - 所有临时 HOME、夹具目录、Playwright --output、日志与 PIDFILE 均放在 /private/var/tmp/cgui-r330-*（非 macOS 回落系统临时目录）。
#   - 退出时严格按 PIDFILE 逐个终止进程并彻底清理临时目录，tests/acceptance/ 下绝对零残留。
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

MODE="all"
LIST_ONLY=0
FILTER=""
EXTRA_PW_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --list)
      LIST_ONLY=1
      shift
      ;;
    --api-only)
      MODE="api"
      shift
      ;;
    --ui-only)
      MODE="ui"
      shift
      ;;
    --filter|-g|--grep)
      [ $# -ge 2 ] || { echo "参数 $1 缺少过滤正则" >&2; exit 2; }
      FILTER="$2"
      shift 2
      ;;
    --filter=*)
      FILTER="${1#--filter=}"
      shift
      ;;
    --grep=*)
      FILTER="${1#--grep=}"
      shift
      ;;
    *)
      EXTRA_PW_ARGS+=("$1")
      shift
      ;;
  esac
done

# --list 模式：不启动任何服务，直接列出全部匹配用例
if [ "$LIST_ONLY" = "1" ]; then
  if [ "$MODE" = "all" ] || [ "$MODE" = "api" ]; then
    echo "=== API 黑盒验收用例（check-api.mjs） ==="
    if [ -n "$FILTER" ]; then
      node "$SUITE/check-api.mjs" --list --filter "$FILTER"
    else
      node "$SUITE/check-api.mjs" --list
    fi
  fi
  if [ "$MODE" = "all" ] || [ "$MODE" = "ui" ]; then
    echo "=== Playwright UI 黑盒验收用例（r330-office-media.spec.mjs） ==="
    cd "$WORKTREE"
    PW_ARGS=(--config="$SUITE/playwright.config.mjs" --list)
    if [ -n "$FILTER" ]; then
      PW_ARGS+=(-g "$FILTER")
    fi
    if [ "${#EXTRA_PW_ARGS[@]}" -gt 0 ]; then
      PW_ARGS+=("${EXTRA_PW_ARGS[@]}")
    fi
    npx playwright test "${PW_ARGS[@]}"
  fi
  exit 0
fi

# 端口探测（独占 6711–6739，硬拒受保护端口）
PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
is_port_denied() { case "$PROTECTED_PORTS" in *" $1 "*) return 0;; esac; return 1; }
is_port_free() {
  if command -v lsof >/dev/null 2>&1; then
    [ -z "$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true)" ]
  else
    node -e 'const net=require("node:net");const s=net.createServer();s.once("error",()=>process.exit(1));s.listen(Number(process.argv[1]),"127.0.0.1",()=>{s.close(()=>process.exit(0));});' "$1"
  fi
}
pick_port() {
  local p
  for p in $(seq 6711 6739); do
    is_port_denied "$p" && continue
    if is_port_free "$p"; then echo "$p"; return 0; fi
  done
  echo "[R330] 6711–6739 范围内未找到空闲端口" >&2
  return 1
}

# 需要跑 UI 时按需构建当前工作树前端产物
if [ "$MODE" = "all" ] || [ "$MODE" = "ui" ]; then
  if [ "${R330_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
    echo "[R330] 构建前端产物 (cd client && npx vite build)..."
    ( cd "$WORKTREE/client" && npx vite build )
  fi
  [ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R330] client/dist/index.html 不存在" >&2; exit 1; }
fi

BPORT="$(pick_port)"

# 清理宿主机可能泄漏到后端的代理/模型环境变量
for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

# 所有临时文件严格落 /private/var/tmp/cgui-r330-*（非 macOS 回落系统临时目录）
if [ "$(uname -s)" = "Darwin" ] && [ -d /private/var/tmp ]; then
  TMP_BASE="/private/var/tmp"
else
  TMP_BASE="$(node -e 'console.log(require("node:os").tmpdir())')"
fi
RUN_DIR="$TMP_BASE/cgui-r330-runtime-$$"
HOME_DIR="$RUN_DIR/home"
WS_DIR="$RUN_DIR/workspace"
PW_OUT="$RUN_DIR/pw-output"
PIDFILE="$RUN_DIR/pids"

mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude-gui" "$WS_DIR" "$PW_OUT"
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
      perl -e 'select(undef,undef,undef,0.25)'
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

# 预置隔离 HOME 与工作区基础文件、演示会话
node --input-type=module - "$WORKTREE" "$HOME_DIR" "$WS_DIR" "$SUITE/fixtures.mjs" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [worktree, homeDir, wsDir, fixturesFile] = process.argv.slice(2);
const { populateWorkspaceSamples, seedDemoSession } = await import(pathToFileURL(fixturesFile).href);
const pkgVer = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')).version;

fs.writeFileSync(path.join(homeDir, '.claude-gui', 'prefs.json'), JSON.stringify({ releaseNotesSeen: pkgVer }) + '\n');
fs.writeFileSync(path.join(homeDir, '.claude-gui', 'permission-guide-shown.flag'), new Date().toISOString() + '\n');
fs.writeFileSync(path.join(homeDir, '.claude-gui', 'network.json'), JSON.stringify({ host: '127.0.0.1' }) + '\n');
fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-sonnet-4-6' }) + '\n');

const realWs = fs.realpathSync(wsDir);
populateWorkspaceSamples(realWs);
seedDemoSession({ homeDir, wsPath: realWs });
JS

# macOS 沙盒：禁止全部外网与受保护端口，允许回环端口以便 XXE/外链探针真实捕获违规请求
SBPROFILE="$RUN_DIR/sandbox.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  echo '(deny network-outbound (remote ip "*:*"))'
  echo '(allow network-outbound (remote ip "localhost:*"))'
  for p in 6677 6689 6710 8788 8789 8790 8798 8799; do
    echo "(deny network-outbound (remote ip \"*:$p\"))"
  done
  echo '(deny process-exec (literal "/usr/bin/security"))'
} > "$SBPROFILE"

USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

if [ "$USE_SANDBOX" = 1 ]; then
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js" > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
else
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    node "$WORKTREE/server/index.js" > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
fi
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.25)'
done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null || {
  echo "[R330] 隔离后端启动失败（端口 $BPORT）" >&2
  tail -n 30 "$RUN_DIR/server.stderr.log" >&2 || true
  exit 1
}

REAL_HOME="$(node -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "$HOME_DIR")"
REAL_WS="$(node -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "$WS_DIR")"

export R330_BASE_URL="http://127.0.0.1:$BPORT"
export R330_HOME="$REAL_HOME"
export R330_WS_DIR="$REAL_WS"
export R330_RUN_DIR="$RUN_DIR"
export R330_OUTPUT_DIR="$PW_OUT"

echo "[R330] 隔离实例就绪：$R330_BASE_URL（mode=$MODE，browser=${R330_BROWSER:-chromium}，tmp=$RUN_DIR）"

API_RC=0
UI_RC=0

if [ "$MODE" = "all" ] || [ "$MODE" = "api" ]; then
  echo "=== [1/2] API 黑盒验收（18 条：A01–A18） ==="
  set +e
  if [ -n "$FILTER" ]; then
    node "$SUITE/check-api.mjs" --filter "$FILTER"
  else
    node "$SUITE/check-api.mjs"
  fi
  API_RC=$?
  set -e
fi

if [ "$MODE" = "all" ] || [ "$MODE" = "ui" ]; then
  echo "=== [2/2] Playwright Chromium UI 黑盒验收（10 条：U01–U10） ==="
  set +e
  cd "$WORKTREE"
  PW_ARGS=(--config="$SUITE/playwright.config.mjs" --output="$PW_OUT")
  if [ -n "$FILTER" ]; then
    PW_ARGS+=(-g "$FILTER")
  fi
  if [ "${#EXTRA_PW_ARGS[@]}" -gt 0 ]; then
    PW_ARGS+=("${EXTRA_PW_ARGS[@]}")
  fi
  npx playwright test "${PW_ARGS[@]}"
  UI_RC=$?
  set -e
fi

echo "[R330] 退出码汇总：API_RC=$API_RC UI_RC=$UI_RC"
if [ "$API_RC" -ne 0 ] || [ "$UI_RC" -ne 0 ]; then
  exit 1
fi
exit 0
