#!/usr/bin/env bash
# r343-chat-inline-media-preview 纯黑盒验收测试一键入口
# 用法：
#   bash tests/acceptance/r343-chat-inline-media-preview/run.sh [--list] [--api-only] [--ui-only] [--filter <regex>]
# 隔离与端口红线：
#   - 独占端口段：6741–6769（动态探测空闲端口，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799）。
#   - 临时 HOME、工作区、fakebin 与 PIDFILE 一律在 mktemp -d 中创建，退出时严格按 PIDFILE 精准清理并删除临时目录。
#   - Playwright 测试产物一律输出至主仓 .devflow/pw-results-r343，绝不写入 tests/acceptance/。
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
OUT_BASE="${R343_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r343}"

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
      [ $# -ge 2 ] || { echo "[R343] 参数 $1 缺少过滤正则" >&2; exit 2; }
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

list_api_tests() {
  node --check "$SUITE/api-inline-media.test.mjs"
  node - "$SUITE/api-inline-media.test.mjs" "$FILTER" <<'JS'
const fs = require('node:fs');
const [file, filter] = process.argv.slice(2);
const src = fs.readFileSync(file, 'utf8');
const re = /\btest\(\s*(['"`])((?:\\.|(?!\1).)+)\1/g;
const filterRe = filter ? new RegExp(filter, 'i') : null;
const names = [];
let m;
while ((m = re.exec(src)) !== null) {
  const name = m[2];
  if (!filterRe || filterRe.test(name)) names.push(name);
}
for (const n of names) console.log(`  [API] ${n}`);
console.log(`Total API tests: ${names.length}`);
JS
}

# --list 模式：不启动任何后端服务，仅收集校验全部匹配用例
if [ "$LIST_ONLY" = "1" ]; then
  if [ "$MODE" = "all" ] || [ "$MODE" = "api" ]; then
    echo "=== [API] HTTP 与安全契约测试（api-inline-media.test.mjs） ==="
    list_api_tests
  fi
  if [ "$MODE" = "all" ] || [ "$MODE" = "ui" ]; then
    echo "=== [UI] Playwright 端到端测试（*.spec.mjs） ==="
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

# 端口探测（独占 6741–6769，硬拒受保护端口）
PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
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
  for p in $(seq 6741 6769); do
    is_port_denied "$p" && continue
    if is_port_free "$p"; then echo "$p"; return 0; fi
  done
  echo "[R343] 6741–6769 范围内未找到空闲端口" >&2
  return 1
}

# 需要跑 UI 时按需构建当前工作树前端产物
if [ "$MODE" = "all" ] || [ "$MODE" = "ui" ]; then
  if [ "${R343_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
    echo "[R343] 构建前端产物 (cd client && npx vite build)..."
    ( cd "$WORKTREE/client" && npx vite build )
  fi
  [ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R343] client/dist/index.html 不存在" >&2; exit 1; }
fi

BPORT="$(pick_port)"

# 清理宿主机可能透传的代理、模型或桌面控制环境变量
for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_DIR="$(mktemp -d "$TMPBASE/cgui-r343-runtime.XXXXXX")"
HOME_DIR="$RUN_DIR/home"
ISO_TMP_DIR="$RUN_DIR/tmp"
FAKEBIN_DIR="$RUN_DIR/fakebin"
MANIFEST_FILE="$RUN_DIR/manifest.json"
PIDFILE="$RUN_DIR/pids"

mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude-gui" "$ISO_TMP_DIR" "$FAKEBIN_DIR" "$OUT_BASE"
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
  # 先恢复可能由只读/无权限夹具改过权限的目录，再彻底删除 RUN_DIR
  chmod -R u+rwx "$RUN_DIR" 2>/dev/null || true
  node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true }); } catch {} }' "$RUN_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 准备离线 fake claude shim（仅用于 B24 流式零闪烁验收，不联网）
NODE_BIN="$(command -v node)"
cat > "$FAKEBIN_DIR/claude" <<SHIM
#!/bin/sh
exec "$NODE_BIN" "$SUITE/helpers/fake-claude.mjs" "\$@"
SHIM
chmod 0755 "$FAKEBIN_DIR/claude"

# 生成隔离临时 HOME、测试工作区、19 类合法与恶意媒体样本、软链矩阵及预置历史会话
node "$SUITE/helpers/setup-fixtures.mjs" "$WORKTREE" "$RUN_DIR" "$HOME_DIR" "$MANIFEST_FILE" "$BPORT"

# macOS 沙盒：禁止外网出站与受保护端口，仅允许本机隔离端口通信
SBPROFILE="$RUN_DIR/sandbox.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  echo '(deny network-outbound (remote ip "*:*"))'
  echo "(allow network-outbound (remote ip \"localhost:$BPORT\"))"
  for p in 6677 6689 6710 8788 8789 8798 8799; do
    echo "(deny network-outbound (remote ip \"*:$p\"))"
  done
  echo '(deny process-exec (literal "/usr/bin/security"))'
} > "$SBPROFILE"

CUPRE_URL="$(node -e 'console.log(require("node:url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"
USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

if [ "$USE_SANDBOX" = 1 ]; then
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" TMPDIR="$ISO_TMP_DIR" TEMP="$ISO_TMP_DIR" TMP="$ISO_TMP_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    PATH="$FAKEBIN_DIR:$PATH" CGUI_FAKE_CLAUDE_DIR="$RUN_DIR/fake-claude" \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    sandbox-exec -f "$SBPROFILE" node --import "$CUPRE_URL" "$WORKTREE/server/index.js" > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
else
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" TMPDIR="$ISO_TMP_DIR" TEMP="$ISO_TMP_DIR" TMP="$ISO_TMP_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    PATH="$FAKEBIN_DIR:$PATH" CGUI_FAKE_CLAUDE_DIR="$RUN_DIR/fake-claude" \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    node --import "$CUPRE_URL" "$WORKTREE/server/index.js" > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
fi
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.25)'
done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null || {
  echo "[R343] 隔离后端启动失败（端口 $BPORT）" >&2
  tail -n 30 "$RUN_DIR/server.stderr.log" >&2 || true
  exit 1
}

# 经公开接口关闭首启开箱向导
curl -sf -m 2 -X POST "http://127.0.0.1:$BPORT/api/onboarding/dismiss" \
  -H 'Content-Type: application/json' -d '{"mode":"dismiss"}' >/dev/null || true

export R343_BASE_URL="http://127.0.0.1:$BPORT"
export R343_OUTPUT_DIR="$OUT_BASE"
export R343_MANIFEST="$MANIFEST_FILE"

# 经公开 HTTP 接口登记生图保存目录、上传测试附件，并补写外部目录会话夹具
node "$SUITE/helpers/seed-post-boot.mjs" "$R343_BASE_URL" "$MANIFEST_FILE"

echo "[R343] 隔离实例就绪：$R343_BASE_URL（mode=$MODE，browser=${R343_BROWSER:-chromium}，output=$OUT_BASE）"

API_RC=0
UI_RC=0

if [ "$MODE" = "all" ] || [ "$MODE" = "api" ]; then
  echo "=== [1/2] 后端 HTTP 与安全契约测试（T17–T23，7 条） ==="
  set +e
  API_ARGS=(--test)
  if [ -n "$FILTER" ]; then
    API_ARGS+=(--test-name-pattern="$FILTER")
  fi
  API_ARGS+=("$SUITE/api-inline-media.test.mjs")
  node "${API_ARGS[@]}"
  API_RC=$?
  set -e
fi

if [ "$MODE" = "all" ] || [ "$MODE" = "ui" ]; then
  echo "=== [2/2] Playwright UI 端到端测试（T01–T16、T24–T25，18 条） ==="
  set +e
  cd "$WORKTREE"
  PW_ARGS=(--config="$SUITE/playwright.config.mjs" --output="$OUT_BASE")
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

echo "[R343] 退出码汇总：API_RC=$API_RC UI_RC=$UI_RC"
if [ "$API_RC" -ne 0 ] || [ "$UI_RC" -ne 0 ]; then
  exit 1
fi
exit 0
