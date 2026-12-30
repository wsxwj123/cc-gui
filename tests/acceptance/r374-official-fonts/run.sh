#!/usr/bin/env bash
# r374-official-fonts 纯黑盒 Playwright 验收测试一键入口（T01–T14，完整覆盖 B01–B14）
#
# 用法：
#   bash tests/acceptance/r374-official-fonts/run.sh [--list | -g "T01"]
#   PLAYWRIGHT_PROJECT=chromium bash tests/acceptance/r374-official-fonts/run.sh
#   PLAYWRIGHT_PROJECT=webkit   bash tests/acceptance/r374-official-fonts/run.sh
#   PLAYWRIGHT_PROJECT=both     bash tests/acceptance/r374-official-fonts/run.sh
#   BROWSER_PROJECT=webkit      bash tests/acceptance/r374-official-fonts/run.sh
#   R374_FORCE_BUILD=1          bash tests/acceptance/r374-official-fonts/run.sh
#
# 隔离与端口红线：
#   - 独占端口段 6750–6759，硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
#   - 临时 HOME、夹具工作区、日志、PID 与 Playwright 产物均写入系统临时目录，绝不污染 tests/acceptance/。
#   - 收尾仅按 PIDFILE 中记录的 PID 精确终止进程，禁用按端口或进程名批量杀。
set -euo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
check_port_env() {
  local name="$1" val="$2"
  [ -z "$val" ] && return 0
  if ! [[ "$val" =~ ^[0-9]+$ ]]; then
    echo "[R374] 拒绝非法端口环境变量 ${name}=${val}" >&2
    exit 1
  fi
  case "$PROTECTED_PORTS" in
    *" $val "*)
      echo "[R374] 拒绝受保护端口 ${name}=${val}" >&2
      exit 1
      ;;
  esac
  if [ "$val" -lt 6750 ] || [ "$val" -gt 6759 ]; then
    echo "[R374] 拒绝越界端口 ${name}=${val}（仅允许 6750–6759）" >&2
    exit 1
  fi
}

for v in PORT CGUI_PORT API_PORT R374_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT; do
  check_port_env "$v" "${!v:-}"
done

PW_PROJECT="$(printf '%s' "${PLAYWRIGHT_PROJECT:-${BROWSER_PROJECT:-chromium}}" | tr '[:upper:]' '[:lower:]')"
case "$PW_PROJECT" in
  chromium|webkit|both) ;;
  *)
    echo "[R374] 不支持的 PLAYWRIGHT_PROJECT/BROWSER_PROJECT=${PW_PROJECT}（仅支持 chromium|webkit|both）" >&2
    exit 2
    ;;
esac

if [ "${1:-}" = "--list" ] || [ "${1:-}" = "-l" ]; then
  cd "$WORKTREE"
  exec env PLAYWRIGHT_PROJECT="$PW_PROJECT" npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
fi

is_port_denied() {
  case "$PROTECTED_PORTS" in *" $1 "*) return 0 ;; esac
  return 1
}
is_port_free() {
  [ -z "$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true)" ]
}
pick_port() {
  local p
  for p in $(seq 6750 6759); do
    is_port_denied "$p" && continue
    if is_port_free "$p"; then
      echo "$p"
      return 0
    fi
  done
  echo "[R374] 6750–6759 范围内未找到空闲端口" >&2
  return 1
}

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("node:fs"),os=require("node:os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi

RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r374-run-XXXXXX")"
HOME_DIR="$RUN_ROOT/home"
WS_DIR="$RUN_ROOT/r374-demo-workspace"
OUT_BASE="${R374_OUTPUT_DIR:-$RUN_ROOT/pw-output}"
PIDFILE="$RUN_ROOT/pids.$$"
mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude-gui" "$WS_DIR" "$RUN_ROOT/tmp" "$OUT_BASE"
: > "$PIDFILE"

HOST_HOME="${HOME:-}"
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -n "$HOST_HOME" ]; then
  if [ -d "$HOST_HOME/Library/Caches/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/Library/Caches/ms-playwright"
  elif [ -d "$HOST_HOME/.cache/ms-playwright" ]; then
    export PLAYWRIGHT_BROWSERS_PATH="$HOST_HOME/.cache/ms-playwright"
  fi
fi

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\|CGUI_GEMINI_\|GEMINI_PROXY_\|OPENAI_API_KEY\|TUNNEL_TOKEN\|TUNNEL_HOSTNAME\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy NODE_USE_ENV_PROXY
export NO_PROXY="127.0.0.1,localhost,::1"
export no_proxy="127.0.0.1,localhost,::1"
export TMPDIR="$RUN_ROOT/tmp"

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
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
        kill -9 "$pid" 2>/dev/null || true
      fi
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("node:fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "${R374_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R374] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "[R374] client/dist/index.html 不存在" >&2; exit 1; }

if [ -n "${R374_PORT:-}" ]; then
  is_port_free "$R374_PORT" || { echo "[R374] 指定端口 $R374_PORT 已被占用" >&2; exit 1; }
  BPORT="$R374_PORT"
else
  BPORT="$(pick_port)"
fi

# 写入隔离演示项目与会话夹具（含正文、斜体、加粗、行内代码、等宽斜体、代码块及 Bash 工具输出）
node - "$WORKTREE" "$HOME_DIR" "$WS_DIR" <<'JS'
const fs = require('node:fs');
const path = require('node:path');

const worktree = process.argv[2];
const home = process.argv[3];
const wsPath = fs.realpathSync(process.argv[4]);
const pkgVer = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')).version;

fs.writeFileSync(path.join(home, '.claude-gui', 'prefs.json'), JSON.stringify({ releaseNotesSeen: pkgVer, onboarding: { dismissed: true, completed: true } }) + '\n');
fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), new Date().toISOString() + '\n');
fs.writeFileSync(path.join(home, '.claude-gui', 'workspace-trust.json'), JSON.stringify({ trusted: [wsPath] }) + '\n');
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [wsPath]: { hasTrustDialogAccepted: true } } }, null, 2) + '\n');
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-opus-4-6' }) + '\n');

const hash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
const pDir = path.join(home, '.claude', 'projects', hash);
fs.mkdirSync(pDir, { recursive: true });
fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }) + '\n');

const sid = '11111111-2222-4333-8444-555555550374';
const base = { parentUuid: null, isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sid, version: '2.1.76', gitBranch: '' };
const baseTs = Date.now() - 90_000;
const toolId = 'toolu_r374_bash_ligature';

const lines = [
  { type: 'summary', summary: 'R374 官方字体验收会话', leafUuid: 'a-2' },
  {
    ...base,
    parentUuid: null,
    type: 'user',
    isMeta: false,
    uuid: 'u-1',
    timestamp: new Date(baseTs + 1000).toISOString(),
    message: { role: 'user', content: 'R374_DEMO_SESSION 请输出中英文混排、连字对比与代码工具样本。' },
  },
  {
    ...base,
    parentUuid: 'u-1',
    type: 'assistant',
    uuid: 'a-1',
    timestamp: new Date(baseTs + 2000).toISOString(),
    message: {
      id: 'msg-r374-1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-4-6',
      stop_reason: 'tool_use',
      content: [
        {
          type: 'text',
          text: [
            'R374_PROSE_SAMPLE 这是中英文混排正文样本：fi fl ffi office -> == != ===，包含 **加粗 Bold**、*斜体 Italic*。',
            '',
            '行内代码样本：`inline_code_sample(a === b && c != d)`，等宽斜体样本：*`italic_mono_sample`*。',
            '',
            '```javascript',
            'const eq = (a, b) => a === b && a !== 0;',
            'export const arrow = (x) => (x >= 10 ? x <= 20 : false);',
            '```',
          ].join('\n'),
        },
        {
          type: 'tool_use',
          id: toolId,
          name: 'Bash',
          input: { command: 'printf "R374_TOOL_OUT a === b && c != d -> ok\\n"' },
        },
      ],
      usage: { input_tokens: 900, output_tokens: 200 },
    },
  },
  {
    ...base,
    parentUuid: 'a-1',
    type: 'user',
    isMeta: false,
    uuid: 'u-2',
    timestamp: new Date(baseTs + 3000).toISOString(),
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolId,
          content: 'R374_TOOL_OUT a === b && c != d -> ok\n',
        },
      ],
    },
  },
  {
    ...base,
    parentUuid: 'u-2',
    type: 'assistant',
    uuid: 'a-2',
    timestamp: new Date(baseTs + 4000).toISOString(),
    message: {
      id: 'msg-r374-2',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-4-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'R374_DONE_SAMPLE 工具执行完成，界面与正文跟随所选字体，代码与终端保持独立等宽。' }],
      usage: { input_tokens: 1100, output_tokens: 120 },
    },
  },
];

fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
JS

SBPROFILE="$RUN_ROOT/sandbox.sb"
cat > "$SBPROFILE" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$BPORT"))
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
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    sandbox-exec -f "$SBPROFILE" node --import "$CUPRE_URL" "$WORKTREE/server/index.js" > "$RUN_ROOT/server.stdout.log" 2> "$RUN_ROOT/server.stderr.log" &
else
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    node --import "$CUPRE_URL" "$WORKTREE/server/index.js" > "$RUN_ROOT/server.stdout.log" 2> "$RUN_ROOT/server.stderr.log" &
fi
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  perl -e 'select(undef,undef,undef,0.25)'
done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null || {
  echo "[R374] 后端启动失败（端口 $BPORT）" >&2
  tail -n 30 "$RUN_ROOT/server.stderr.log" >&2 || true
  exit 1
}

export R374_BASE_URL="http://127.0.0.1:$BPORT"
export R374_OUTPUT_DIR="$OUT_BASE"
export PLAYWRIGHT_PROJECT="$PW_PROJECT"
echo "[R374] 隔离实例就绪：$R374_BASE_URL（project=${PW_PROJECT}，output=${OUT_BASE}）"

set +e
cd "$WORKTREE"
npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "R374-EXIT $rc"
exit "$rc"
