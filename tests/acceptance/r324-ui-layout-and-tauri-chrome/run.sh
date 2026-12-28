#!/usr/bin/env bash
# r324-ui-layout-and-tauri-chrome 黑盒验收测试一键入口
# 用法：
#   bash tests/acceptance/r324-ui-layout-and-tauri-chrome/run.sh [--list | -g "T01"]
#   R324_BROWSER=webkit bash tests/acceptance/r324-ui-layout-and-tauri-chrome/run.sh
#   R324_FORCE_BUILD=1 bash tests/acceptance/r324-ui-layout-and-tauri-chrome/run.sh
# 隔离与端口红线：
#   - 动态探测空闲端口严格限定在 6711-6739，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
#   - 临时 HOME、日志、PID 建在 /private/var/tmp/cgui-r324-runtime-$$，测试输出落主仓 .devflow/pw-results-r324/test-output。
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
OUT_BASE="${R324_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r324/test-output}"
RUN_DIR="/private/var/tmp/cgui-r324-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
HOME_DIR="$ROOT/home"
WS_DIR="$RUN_DIR/r324-demo-workspace"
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
if [ "${R324_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R324] 构建前端产物 (cd client && npx vite build)..."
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

# 写入隔离夹具：主演示会话（含回合工具卡/子代理/单条纯文本回复/代码块/用量）、长会话（260 条）、异常用量会话、零用量会话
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
// 写入本地占位 token 将计价展示钉成按量口径，不发起任何真实网络请求
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
  model: 'claude-opus-4-6',
  env: { ANTHROPIC_AUTH_TOKEN: 'sk-r324-local-billing-pin' },
}) + '\n');
// 损坏的 agent 定义，供设置页环境诊断区块展示样本内容
fs.writeFileSync(path.join(home, '.claude', 'agents', 'r324-broken-agent.md'), 'missing yaml frontmatter\n');

const hash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
const pDir = path.join(home, '.claude', 'projects', hash);
fs.mkdirSync(pDir, { recursive: true });
fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }) + '\n');

const now = Date.now();
const mkBase = (sid) => ({
  parentUuid: null,
  isSidechain: false,
  userType: 'external',
  entrypoint: 'cli',
  cwd: wsPath,
  sessionId: sid,
  version: '2.1.328',
  gitBranch: '',
});

// 1) 主演示会话：超宽标题、回合气泡（Bash 工具卡 + Agent 子代理 + 代码块 + 用量）、单条纯文本助手回复（带用量）
{
  const sid = '11111111-2222-4333-8444-555555550324';
  const base = mkBase(sid);
  const t0 = now - 300_000;
  const ts = (s) => new Date(t0 + s * 1000).toISOString();
  const agentId = 'ar324sub0000001';
  const toolBashId = 'toolu_r324_bash1';
  const toolAgentId = 'toolu_r324_agent1';
  const longTitle = 'R324_MAIN_SESSION 布局与会话头验收主会话 — 这是一段故意超长用于验证标题单行截断且不裁切右侧按钮的示例名称_END_OVERFLOW_CHECK';

  const lines = [
    { type: 'summary', summary: longTitle, leafUuid: 'r324-a3' },
    {
      ...base,
      parentUuid: null,
      type: 'user',
      isMeta: false,
      promptId: 'r324-p1',
      permissionMode: 'default',
      promptSource: 'sdk',
      uuid: 'r324-u1',
      timestamp: ts(1),
      message: { role: 'user', content: 'R324_MAIN_SESSION 布局与会话头验收主会话 — 请运行命令、派发子代理并给出代码示例（这是一段故意超长用于验证标题单行截断且不裁切右侧按钮的示例标题）' },
    },
    {
      ...base,
      parentUuid: 'r324-u1',
      type: 'assistant',
      effort: 'high',
      requestId: 'req_r324_1',
      uuid: 'r324-a1',
      timestamp: ts(5),
      message: {
        id: 'msg_r324_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: '正在执行命令并派发子代理检查。' },
          { type: 'tool_use', id: toolBashId, name: 'Bash', input: { command: 'echo R324_TOOL_OK', description: 'R324 验证命令' } },
          {
            type: 'tool_use',
            id: toolAgentId,
            name: 'Agent',
            input: { description: 'R324 子代理检查', prompt: '请执行 R324 子代理检查任务', subagent_type: 'general-purpose', run_in_background: false },
          },
        ],
        usage: { input_tokens: 1500, output_tokens: 350, cache_read_input_tokens: 6000, cache_creation_input_tokens: 500 },
      },
    },
    {
      ...base,
      parentUuid: 'r324-a1',
      type: 'user',
      uuid: 'r324-tr1',
      timestamp: ts(10),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: toolBashId, content: 'R324_TOOL_OK' },
          { type: 'tool_result', tool_use_id: toolAgentId, content: [{ type: 'text', text: 'R324_SUB_DONE' }] },
        ],
      },
      toolUseResult: { status: 'completed', agentId, agentType: 'general-purpose', content: [{ type: 'text', text: 'R324_SUB_DONE' }] },
    },
    {
      ...base,
      parentUuid: 'r324-tr1',
      type: 'assistant',
      effort: 'high',
      requestId: 'req_r324_2',
      uuid: 'r324-a2',
      timestamp: ts(16),
      message: {
        id: 'msg_r324_2',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'end_turn',
        content: [
          {
            type: 'text',
            text: [
              '第一回合执行完成，以下为代码示例与要点说明：',
              '',
              '```python',
              'def compute_layout_width(viewport: int) -> int:',
              '    return max(720, min(820, viewport))',
              '```',
              '',
              '以上结果用于校验回合气泡底部的用量行、工具卡片与代码块圆角。',
            ].join('\n'),
          },
        ],
        usage: { input_tokens: 1200, output_tokens: 420, cache_read_input_tokens: 7200, cache_creation_input_tokens: 0 },
      },
    },
    {
      ...base,
      parentUuid: 'r324-a2',
      type: 'user',
      isMeta: false,
      promptId: 'r324-p2',
      permissionMode: 'default',
      promptSource: 'sdk',
      uuid: 'r324-u2',
      timestamp: ts(30),
      message: { role: 'user', content: 'R324_USER_MSG_2 第二轮纯文本追问，用于验证单条助手回复底部用量行与用户操作栏。' },
    },
    {
      ...base,
      parentUuid: 'r324-u2',
      type: 'assistant',
      effort: 'high',
      requestId: 'req_r324_3',
      uuid: 'r324-a3',
      timestamp: ts(36),
      message: {
        id: 'msg_r324_3',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'end_turn',
        content: [
          {
            type: 'text',
            text: 'R324_SINGLE_REPLY_TEXT 这是第二轮不含工具调用的单条助手回复，用于核对单条助手消息底部的去线弱化用量行与悬停恢复对比度。',
          },
        ],
        usage: { input_tokens: 800, output_tokens: 200, cache_read_input_tokens: 3200, cache_creation_input_tokens: 0 },
      },
    },
  ];
  fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  // 配套子代理转写文件与 meta
  const subDir = path.join(pDir, sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, `agent-${agentId}.meta.json`), JSON.stringify({
    agentType: 'general-purpose',
    description: 'R324 子代理检查',
    toolUseId: toolAgentId,
  }) + '\n');
  const subBase = { ...base, isSidechain: true, agentId };
  const subLines = [
    {
      ...subBase,
      parentUuid: null,
      type: 'user',
      uuid: 'r324-sub-u1',
      timestamp: ts(6),
      message: { role: 'user', content: '请执行 R324 子代理检查任务' },
    },
    {
      ...subBase,
      parentUuid: 'r324-sub-u1',
      type: 'assistant',
      effort: 'high',
      requestId: 'req_r324_sub1',
      uuid: 'r324-sub-a1',
      timestamp: ts(9),
      message: {
        id: 'msg_r324_sub1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'R324_SUBAGENT_VIEW_BODY 子代理执行完毕，用于验证子代理视图不套用单窗格收窄上限。' }],
        usage: { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 1500, cache_creation_input_tokens: 0 },
      },
    },
  ];
  fs.writeFileSync(path.join(subDir, `agent-${agentId}.jsonl`), subLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// 2) 长会话（130 轮 = 260 条消息）：用于验证弹层内消息总数与悬停提示「已加载 N 条，共 260 条」
{
  const sid = '22222222-3333-4444-8555-666666660324';
  const base = mkBase(sid);
  const t0 = now - 600_000;
  const lines = [{ type: 'summary', summary: 'R324_LONG_SESSION 长会话消息计数验收', leafUuid: 'long-a-130' }];
  let prev = null;
  for (let i = 1; i <= 130; i += 1) {
    const uId = `long-u-${i}`;
    const aId = `long-a-${i}`;
    lines.push({
      ...base,
      parentUuid: prev,
      type: 'user',
      isMeta: false,
      uuid: uId,
      timestamp: new Date(t0 + i * 2000).toISOString(),
      message: { role: 'user', content: i === 1 ? 'R324_LONG_SESSION 长会话第 1 轮提问' : `长会话第 ${i} 轮提问` },
    });
    lines.push({
      ...base,
      parentUuid: uId,
      type: 'assistant',
      uuid: aId,
      timestamp: new Date(t0 + i * 2000 + 500).toISOString(),
      message: {
        id: `msg_long_${i}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: `长会话第 ${i} 轮回复` }],
        usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 },
      },
    });
    prev = aId;
  }
  fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// 3) 异常用量会话（负数 input_tokens）：用于验证标题栏行内直显「用量字段异常」告警
{
  const sid = '33333333-4444-4555-8666-777777770324';
  const base = mkBase(sid);
  const t0 = now - 900_000;
  const lines = [
    { type: 'summary', summary: 'R324_BAD_USAGE_SESSION 用量异常告警验收', leafUuid: 'bad-a-1' },
    {
      ...base,
      parentUuid: null,
      type: 'user',
      isMeta: false,
      uuid: 'bad-u-1',
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { role: 'user', content: 'R324_BAD_USAGE_SESSION 触发用量字段异常告警' },
    },
    {
      ...base,
      parentUuid: 'bad-u-1',
      type: 'assistant',
      uuid: 'bad-a-1',
      timestamp: new Date(t0 + 2000).toISOString(),
      message: {
        id: 'msg_bad_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'R324_BAD_USAGE_REPLY 这条回复带有非法负用量字段。' }],
        usage: { input_tokens: -500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
  ];
  fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// 4) 零用量/无历史 API 调用记录会话（3 行，assistant 无 usage）：用于验证真实会话详情页上下文徽章弹层中最近API命中率为 —
{
  const sid = '44444444-5555-4666-8777-888888880324';
  const base = mkBase(sid);
  const t0 = now - 1_200_000;
  const lines = [
    { type: 'summary', summary: 'R324_ZERO_USAGE_SESSION 零用量会话信息弹层验收', leafUuid: 'zero-a-1' },
    {
      ...base,
      parentUuid: null,
      type: 'user',
      isMeta: false,
      uuid: 'zero-u-1',
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { role: 'user', content: 'R324_ZERO_USAGE_SESSION 无历史 API 用量调用验收' },
    },
    {
      ...base,
      parentUuid: 'zero-u-1',
      type: 'assistant',
      uuid: 'zero-a-1',
      timestamp: new Date(t0 + 2000).toISOString(),
      message: {
        id: 'msg_zero_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'R324_ZERO_USAGE_REPLY 这条回复不含 usage 字段，用于验证无历史调用时最近API命中率显示破折号。' }],
      },
    },
  ];
  fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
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

export R324_BASE_URL="http://127.0.0.1:$BPORT"
export R324_OUTPUT_DIR="$OUT_BASE"
echo "[R324] 隔离实例就绪：$R324_BASE_URL（browser=${R324_BROWSER:-chromium}，output=$OUT_BASE）"

set +e
cd "$WORKTREE"
npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "R324-EXIT $rc"
exit "$rc"
