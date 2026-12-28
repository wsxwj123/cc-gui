#!/usr/bin/env bash
# r325b-html-replica-ui-and-settings 纯黑盒验收测试一键入口（共 22 条：T01–T22，覆盖 B01–B26）
# 用法：
#   bash tests/acceptance/r325b-html-replica-ui-and-settings/run.sh --list
#   bash tests/acceptance/r325b-html-replica-ui-and-settings/run.sh [--filter "T01|T06" | -g "B20"]
#   R325B_BROWSER=webkit bash tests/acceptance/r325b-html-replica-ui-and-settings/run.sh
#   R325B_FORCE_BUILD=1 bash tests/acceptance/r325b-html-replica-ui-and-settings/run.sh
# 隔离与端口红线：
#   - 仅探测并使用 6711-6739 端口段，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
#   - 独立临时 HOME、工作区、日志与 PIDFILE 全部落在 /private/var/tmp/cgui-r325b-runtime-$$。
#   - Playwright 输出目录固定为 $MAIN_REPO/.devflow/pw-results-r325b/test-output，严禁污染 tests/acceptance/。
#   - EXIT/INT/TERM trap 仅按 PIDFILE 精准终止本脚本启动的进程并清理本次临时目录。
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
OUT_BASE="${R325B_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r325b/test-output}"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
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
  if [ -n "${R325B_PORT:-}" ]; then
    if is_port_denied "$R325B_PORT" || ! is_port_in_range "$R325B_PORT"; then
      echo "[R325B] 拒绝非法或受保护端口 R325B_PORT=$R325B_PORT（仅允许 6711-6739 且非受保护端口）" >&2
      return 1
    fi
    if ! is_port_free "$R325B_PORT"; then
      echo "[R325B] 指定端口 R325B_PORT=$R325B_PORT 已被占用" >&2
      return 1
    fi
    echo "$R325B_PORT"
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
  echo "[R325B] 6711-6739 范围内未找到空闲端口" >&2
  return 1
}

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
        echo "[R325B] --filter 需要提供匹配表达式" >&2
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
  mkdir -p "$OUT_BASE"
  cd "$WORKTREE"
  exec env R325B_OUTPUT_DIR="$OUT_BASE" \
    npx playwright test --config="$SUITE/playwright.config.mjs" "${PW_ARGS[@]}"
fi

BPORT="$(pick_port)"
if is_port_denied "$BPORT" || ! is_port_in_range "$BPORT"; then
  echo "[R325B] 端口守卫拦截：非法端口 $BPORT" >&2
  exit 1
fi

if [ "${R325B_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R325B] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R325B] client/dist/index.html 不存在" >&2; exit 1; }

RUN_DIR="/private/var/tmp/cgui-r325b-runtime-$$"
HOME_DIR="$RUN_DIR/home"
WS_ROOT="$RUN_DIR/workspaces"
PIDFILE="$RUN_DIR/pids"
MANIFEST="$RUN_DIR/manifest.json"

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude/agents" "$HOME_DIR/.claude-gui" \
  "$WS_ROOT" "$OUT_BASE"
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
  case "$RUN_DIR" in
    /private/var/tmp/cgui-r325b-runtime-*)
      node -e '
        const fs = require("node:fs");
        for (const p of process.argv.slice(1)) {
          for (let attempt = 0; attempt < 5; attempt += 1) {
            try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
            if (!fs.existsSync(p)) break;
            try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120); } catch {}
          }
        }
      ' "$RUN_DIR" 2>/dev/null || true
      ;;
  esac
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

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

PRELOAD_ARGS=()
if [ -f "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" ]; then
  CUPRE_URL="$(node -e 'console.log(require("node:url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"
  PRELOAD_ARGS=(--import "$CUPRE_URL")
fi

USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

if [ "$USE_SANDBOX" = 1 ]; then
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    sandbox-exec -f "$SBPROFILE" node "${PRELOAD_ARGS[@]}" "$WORKTREE/server/index.js" \
    > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
else
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    node "${PRELOAD_ARGS[@]}" "$WORKTREE/server/index.js" \
    > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
fi
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.25)'
done
curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null || {
  echo "[R325B] 隔离后端启动失败（端口 $BPORT）" >&2
  tail -n 30 "$RUN_DIR/server.stderr.log" >&2 || true
  exit 1
}

# 经公开接口关闭首启开箱向导，避免向导弹窗干扰测试
curl -sf -m 2 --noproxy '*' -X POST "http://127.0.0.1:$BPORT/api/onboarding/dismiss" \
  -H 'Content-Type: application/json' -d '{"mode":"dismiss"}' >/dev/null || true

export R325B_BASE_URL="http://127.0.0.1:$BPORT"
export R325B_OUTPUT_DIR="$OUT_BASE"
export R325B_HOME="$HOME_DIR"
export R325B_WS_ROOT="$WS_ROOT"
export R325B_MANIFEST="$MANIFEST"

# 通过公开 /api/workspace-trust 接口登记测试工作区信任
node - "$R325B_BASE_URL" "$MANIFEST" <<'JS'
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
})().catch((e) => { console.error('[R325B] workspace-trust 预登记失败:', e); process.exit(1); });
JS

echo "[R325B] 隔离实例就绪：$R325B_BASE_URL（browser=${R325B_BROWSER:-chromium}，output=$OUT_BASE）"

set +e
cd "$WORKTREE"
if [ "${#PW_ARGS[@]}" -gt 0 ]; then
  npx playwright test --config="$SUITE/playwright.config.mjs" "${PW_ARGS[@]}"
else
  npx playwright test --config="$SUITE/playwright.config.mjs"
fi
rc=$?
echo "R325B-EXIT $rc"
exit "$rc"
