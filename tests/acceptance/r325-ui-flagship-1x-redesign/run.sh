#!/usr/bin/env bash
# r325-ui-flagship-1x-redesign 纯黑盒验收测试一键入口
# 用法：
#   bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh --list
#   bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh [--filter "T01|T06" | -g "B22"]
#   R325_BROWSER=webkit bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh
#   R325_FORCE_BUILD=1 bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh
# 隔离与端口红线：
#   - 仅探测并使用 6711-6739 端口段，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799。
#   - 临时 HOME / USERPROFILE、日志、PID、假 CLI 与 Playwright --output 全部落在 /private/var/tmp/cgui-r325-*。
#   - EXIT/INT/TERM trap 仅按记录 PID 精准回收子进程并清理本次临时目录，严禁留产物于 tests/acceptance/。
set -euo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
is_port_denied() {
  case "$PROTECTED_PORTS" in
    *" $1 "*) return 0 ;;
  esac
  return 1
}
is_port_in_range() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$1" -ge 6711 ] && [ "$1" -le 6739 ]
}
is_port_free() {
  [ -z "$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true)" ]
}
pick_port() {
  if [ -n "${R325_PORT:-}" ]; then
    if is_port_denied "$R325_PORT" || ! is_port_in_range "$R325_PORT"; then
      echo "[R325] 拒绝非法或受保护端口 R325_PORT=$R325_PORT（仅允许 6711-6739 且非受保护端口）" >&2
      return 1
    fi
    if ! is_port_free "$R325_PORT"; then
      echo "[R325] 指定端口 R325_PORT=$R325_PORT 已被占用" >&2
      return 1
    fi
    echo "$R325_PORT"
    return 0
  fi
  local p
  for p in $(seq 6711 6739); do
    is_port_denied "$p" && continue
    if is_port_free "$p"; then
      echo "$p"
      return 0
    fi
  done
  echo "[R325] 6711-6739 范围内未找到空闲端口" >&2
  return 1
}

# 解析参数：支持 --list、--filter <pat> / --filter=<pat>，其余原样透传给 Playwright
LIST_ONLY=0
PW_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --list)
      LIST_ONLY=1
      PW_ARGS+=("--list")
      shift
      ;;
    --filter)
      if [ $# -lt 2 ]; then
        echo "[R325] --filter 需要提供匹配表达式" >&2
        exit 2
      fi
      PW_ARGS+=("-g" "$2")
      shift 2
      ;;
    --filter=*)
      PW_ARGS+=("-g" "${1#--filter=}")
      shift
      ;;
    *)
      PW_ARGS+=("$1")
      shift
      ;;
  esac
done

if [ "$LIST_ONLY" = "1" ]; then
  cd "$WORKTREE"
  exec env R325_OUTPUT_DIR="/private/var/tmp/cgui-r325-list-$$" \
    npx playwright test --config="$SUITE/playwright.config.mjs" "${PW_ARGS[@]}"
fi

BPORT="$(pick_port)"
if is_port_denied "$BPORT" || ! is_port_in_range "$BPORT"; then
  echo "[R325] 端口守卫拦截：非法端口 $BPORT" >&2
  exit 1
fi

# 构建或复用当前工作树 client/dist
if [ "${R325_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R325] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R325] client/dist/index.html 不存在" >&2; exit 1; }

RUN_DIR="/private/var/tmp/cgui-r325-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
HOME_DIR="$ROOT/home"
WS_ROOT="$RUN_DIR/workspaces"
FAKEBIN="$RUN_DIR/fakebin"
FAKE_CTL="$RUN_DIR/fake-ctl"
OUT_BASE="$RUN_DIR/pw-output"
PIDFILE="$RUN_DIR/pids"
MANIFEST="$RUN_DIR/manifest.json"
UID_NUM="$(id -u)"
TASKS_ROOT="/tmp/claude-$UID_NUM/cgui-r325-$$"

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude/agents" "$HOME_DIR/.claude-gui" \
  "$WS_ROOT" "$FAKEBIN" "$FAKE_CTL" "$OUT_BASE" "$TASKS_ROOT"
: > "$PIDFILE"

# 构造假 claude 可执行入口（写在临时目录，绝不污染工作树）
cat > "$FAKEBIN/claude" <<EOF
#!/usr/bin/env bash
exec node "$SUITE/helpers/fake-claude.mjs" "\$@"
EOF
chmod +x "$FAKEBIN/claude"

cleanup() {
  local _name pid i alive st fpid
  # 1) 优雅停止假 CLI 进程（仅按假 CLI 登记的 PID）
  if [ -d "$FAKE_CTL" ]; then
    for st in "$FAKE_CTL"/*.started; do
      [ -e "$st" ] || continue
      touch "${st%.started}.kill" 2>/dev/null || true
    done
    perl -e 'select(undef,undef,undef,0.4)'
    for st in "$FAKE_CTL"/*.started; do
      [ -e "$st" ] || continue
      fpid="$(sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' "$st" 2>/dev/null || true)"
      if [ -n "${fpid:-}" ] && kill -0 "$fpid" 2>/dev/null; then
        kill "$fpid" 2>/dev/null || true
      fi
    done
  fi
  # 2) 按 PIDFILE 精准终止本脚本启动的后端进程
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
  # 3) 清理临时目录（强校验前缀）
  case "$RUN_DIR" in
    /private/var/tmp/cgui-r325-*)
      node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true }); } catch {} }' "$RUN_DIR" 2>/dev/null || true
      ;;
  esac
  case "$TASKS_ROOT" in
    "/tmp/claude-$UID_NUM/cgui-r325-"*)
      node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true }); } catch {} }' "$TASKS_ROOT" 2>/dev/null || true
      ;;
  esac
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 生成隔离数据夹具
node "$SUITE/helpers/fixtures.mjs" "$WORKTREE" "$HOME_DIR" "$WS_ROOT" "$MANIFEST"

SBPROFILE="$RUN_DIR/sandbox.sb"
cat > "$SBPROFILE" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(allow network-outbound (remote ip "127.0.0.1:$BPORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF

CUPRE_URL="$(node -e 'console.log(require("node:url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"
USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

if [ "$USE_SANDBOX" = 1 ]; then
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    PATH="$FAKEBIN:$PATH" CGUI_FAKE_CLAUDE_DIR="$FAKE_CTL" R325_TASKS_ROOT="$TASKS_ROOT" \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    sandbox-exec -f "$SBPROFILE" node --import "$CUPRE_URL" "$WORKTREE/server/index.js" \
    > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
else
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    PATH="$FAKEBIN:$PATH" CGUI_FAKE_CLAUDE_DIR="$FAKE_CTL" R325_TASKS_ROOT="$TASKS_ROOT" \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    node --import "$CUPRE_URL" "$WORKTREE/server/index.js" \
    > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
fi
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.25)'
done
curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null || {
  echo "[R325] 隔离后端启动失败（端口 $BPORT）" >&2
  tail -n 30 "$RUN_DIR/server.stderr.log" >&2 || true
  exit 1
}

export R325_BASE_URL="http://127.0.0.1:$BPORT"
export R325_OUTPUT_DIR="$OUT_BASE"
export R325_HOME="$HOME_DIR"
export R325_WS_ROOT="$WS_ROOT"
export R325_FAKE_CTL="$FAKE_CTL"
export R325_MANIFEST="$MANIFEST"
export R325_TASKS_ROOT="$TASKS_ROOT"

# 通过公开 /api/workspace-trust 接口登记隔离工作区信任（不弹信任确认框）
node - "$R325_BASE_URL" "$MANIFEST" <<'JS'
const fs = require('node:fs');
const [base, manifestPath] = process.argv.slice(2);
const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
(async () => {
  for (const ws of Object.values(m.workspaces)) {
    const g = await fetch(`${base}/api/workspace-trust?cwd=${encodeURIComponent(ws.wsPath)}`);
    const gb = await g.json().catch(() => null);
    if (g.status === 200 && gb && gb.root) {
      await fetch(`${base}/api/workspace-trust`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: ws.wsPath, expectRoot: gb.root }),
      });
    }
  }
})().catch((e) => { console.error('[R325] workspace-trust 预登记失败:', e); process.exit(1); });
JS

echo "[R325] 隔离实例就绪：$R325_BASE_URL（browser=${R325_BROWSER:-chromium}，output=$OUT_BASE）"

set +e
cd "$WORKTREE"
if [ "${#PW_ARGS[@]}" -gt 0 ]; then
  npx playwright test --config="$SUITE/playwright.config.mjs" "${PW_ARGS[@]}"
else
  npx playwright test --config="$SUITE/playwright.config.mjs"
fi
rc=$?
echo "R325-EXIT $rc"
exit "$rc"
