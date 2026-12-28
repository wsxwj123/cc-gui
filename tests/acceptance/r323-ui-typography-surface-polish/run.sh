#!/usr/bin/env bash
# r323-ui-typography-surface-polish 黑盒验收测试一键入口
# 用法：
#   bash tests/acceptance/r323-ui-typography-surface-polish/run.sh [--list | -g "T01"]
#   R323_BROWSER=webkit bash tests/acceptance/r323-ui-typography-surface-polish/run.sh
#   R323_FORCE_BUILD=1 bash tests/acceptance/r323-ui-typography-surface-polish/run.sh
# 隔离与端口红线：
#   - 动态探测空闲端口严格限定在 6711-6739，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
#   - 临时 HOME、日志、PID 与测试产物均写在工作树外（/private/var/tmp 与 .devflow/pw-results-r323），绝不污染 tests/acceptance/。
#   - 收尾只按 PIDFILE 中记录的 PID 终止进程，禁用按端口或进程名批量杀。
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
    */.claude/worktrees/*)
      (cd "$WORKTREE/../../.." && pwd)
      ;;
    *)
      printf '%s\n' "$WORKTREE"
      ;;
  esac
}
MAIN_REPO="$(resolve_main_repo)"
OUT_BASE="${R323_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r323/test-output}"
RUN_DIR="/private/var/tmp/cgui-r323-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
HOME_DIR="$ROOT/home"
WS_DIR="$RUN_DIR/r323-demo-workspace"
PIDFILE="$RUN_DIR/pids"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
is_port_denied() { case "$PROTECTED_PORTS" in *" $1 "*) return 0;; esac; return 1; }
is_port_free() { [ -z "$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true)" ]; }
pick_port() {
  local p
  for p in $(seq 6711 6739); do
    is_port_denied "$p" && continue
    if is_port_free "$p"; then echo "$p"; return 0; fi
  done
  echo "6711-6739 范围内未找到空闲端口" >&2
  return 1
}

if [ "${1:-}" = "--list" ]; then
  cd "$WORKTREE"
  exec npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
fi

# 构建或复用当前工作树 client/dist
if [ "${R323_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R323] 构建前端产物 (cd client && npx vite build)..."
  ( cd "$WORKTREE/client" && npx vite build )
fi
[ -f "$WORKTREE/client/dist/index.html" ] || { echo "client/dist/index.html 不存在" >&2; exit 1; }

BPORT="$(pick_port)"

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset CGUI_TAURI http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

mkdir -p "$HOME_DIR/.claude/projects" "$HOME_DIR/.claude/agents" "$HOME_DIR/.claude-gui" "$WS_DIR" "$RUN_DIR" "$OUT_BASE"
: > "$PIDFILE"

# 写入隔离夹具：项目、含多轮排版/代码块/内嵌 UI 的会话，以及一个损坏 agent 供设置诊断区展示语义告警块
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

// 损坏的 agent 定义，供设置 → 环境诊断区稳定渲染警告/错误语义块（无需运行 claude doctor）
fs.writeFileSync(path.join(home, '.claude', 'agents', 'r323-broken-agent.md'), 'missing yaml frontmatter\n');

const hash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
const pDir = path.join(home, '.claude', 'projects', hash);
fs.mkdirSync(pDir, { recursive: true });
fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }) + '\n');

const sid = '11111111-2222-4333-8444-555555550323';
const base = { parentUuid: null, isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sid, version: '2.1.76', gitBranch: '' };
const baseTs = Date.now() - 120_000;
const longCodeLine = `const veryLongLineForHorizontalScroll = "${'abcdef0123456789'.repeat(16)}";`;

const lines = [
  { type: 'summary', summary: 'R323 排版与表面验收会话', leafUuid: 'a-6' },
];
let prev = null;
for (let i = 1; i <= 6; i += 1) {
  const uId = `u-${i}`;
  const aId = `a-${i}`;
  const uText = i === 1
    ? 'R323_DEMO_SESSION 请展示排版、代码、内嵌界面与长内容滚动样本。'
    : `第 ${i} 轮追问：用于验证对话流纵向滚动、字重对比与选区复制行为。`;
  lines.push({
    ...base,
    parentUuid: prev,
    type: 'user',
    isMeta: false,
    uuid: uId,
    timestamp: new Date(baseTs + i * 3000).toISOString(),
    message: { role: 'user', content: uText },
  });

  const aText = i === 1
    ? [
      '这是正文段落样本，包含 **加粗中文与 Bold Latin**、*斜体文字 Italic*、行内代码 `inline_code_sample()`，以及等宽斜体 *`italic_mono_sample`*。',
      '',
      'R323_SELECT_ANCHOR 这段中文和英文混合文本必须支持拖拽选择、三击选段与右键复制。',
      '',
      '> 引用块示例：用于核查正文排版与浅色/深色主题下文字可读性。',
      '',
      '```python',
      'def format_typography(name: str) -> str:',
      '    return f"hello {name}"',
      longCodeLine,
      '```',
      '',
      '```html',
      '<div class="fixed-dark-sample">Fixed dark code preview block</div>',
      '```',
      '',
      '```cgui-ui',
      '{"type":"card","title":"R323 内嵌卡片","body":[{"type":"text","text":"R323_GENUI_BODY_TEXT 内嵌生成式界面正文"}]}',
      '```',
    ].join('\n')
    : `第 ${i} 轮助手回复：用于撑开消息列表产生真实可滚动区域，并检查不同字体、字重与背景台阶下的阅读体验。`.repeat(5);

  lines.push({
    ...base,
    parentUuid: uId,
    type: 'assistant',
    uuid: aId,
    timestamp: new Date(baseTs + i * 3000 + 1000).toISOString(),
    message: {
      id: `msg-${i}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-4-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: aText }],
      usage: { input_tokens: 1200, output_tokens: 300 },
    },
  });
  prev = aId;
}
fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
JS

SBPROFILE="$RUN_DIR/sandbox.sb"
cat > "$SBPROFILE" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF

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
USE_SANDBOX=0
if command -v sandbox-exec >/dev/null 2>&1 && sandbox-exec -f "$SBPROFILE" /usr/bin/true 2>/dev/null; then
  USE_SANDBOX=1
fi

if [ "$USE_SANDBOX" = 1 ]; then
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    sandbox-exec -f "$SBPROFILE" node --import "$CUPRE_URL" "$WORKTREE/server/index.js" > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
else
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
    HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$BPORT" HOST=127.0.0.1 \
    CGUI_DISABLE_FILE_WATCHER=1 CGUI_OPEN_BROWSER=0 \
    node --import "$CUPRE_URL" "$WORKTREE/server/index.js" > "$RUN_DIR/server.stdout.log" 2> "$RUN_DIR/server.stderr.log" &
fi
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

export R323_BASE_URL="http://127.0.0.1:$BPORT"
export R323_OUTPUT_DIR="$OUT_BASE"
echo "[R323] 隔离实例就绪：$R323_BASE_URL（browser=${R323_BROWSER:-chromium}，output=$OUT_BASE）"

set +e
cd "$WORKTREE"
npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "R323-EXIT $rc"
exit "$rc"
