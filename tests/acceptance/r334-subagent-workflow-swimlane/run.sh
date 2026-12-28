#!/usr/bin/env bash
# r334-subagent-workflow-swimlane 黑盒验收测试一键入口
# 端口段：6771-6799（硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799）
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
OUT_BASE="${R334_OUTPUT_DIR:-$MAIN_REPO/.devflow/pw-results-r334/test-output}"
RUN_DIR="/private/var/tmp/cgui-r334-runtime-$$"
ROOT="$RUN_DIR/runtime-data"
HOME_DIR="$ROOT/home"
WS_DIR="$RUN_DIR/r334-demo-workspace"
PIDFILE="$RUN_DIR/pids"

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8798 8799 "
is_port_denied() { case "$PROTECTED_PORTS" in *" $1 "*) return 0;; esac; return 1; }
is_port_free() { [ -z "$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true)" ]; }
pick_port() {
  local p
  for p in $(seq 6771 6799); do
    is_port_denied "$p" && continue
    if is_port_free "$p"; then echo "$p"; return 0; fi
  done
  echo "6771-6799 范围内未找到空闲端口" >&2
  return 1
}

if [ "${1:-}" = "--list" ]; then
  cd "$WORKTREE"
  exec npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
fi

if [ "${R334_FORCE_BUILD:-0}" = "1" ] || [ ! -f "$WORKTREE/client/dist/index.html" ]; then
  echo "[R334] 构建前端产物 (cd client && npx vite build)..."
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

// 会话 A：含多阶段并行工作流（含排队等待、并行重叠、阶段依赖与阻塞/排队态）+ 2 个普通历史子代理
const sidA = '11111111-2222-4333-8444-555555553341';
const runIdA = 'wf_r334001-aa1';
const wfDirA = path.join(pDir, sidA, 'workflows');
const wfSubDirA = path.join(pDir, sidA, 'subagents', 'workflows', runIdA);
const subDirA = path.join(pDir, sidA, 'subagents');
fs.mkdirSync(wfDirA, { recursive: true });
fs.mkdirSync(wfSubDirA, { recursive: true });
fs.mkdirSync(subDirA, { recursive: true });

const t0 = Date.now() - 180_000;

fs.writeFileSync(path.join(wfDirA, `${runIdA}.json`), JSON.stringify({
  runId: runIdA,
  workflowName: '并行研判流水线',
  status: 'failed',
  summary: '阶段 2 存在待复核项',
  workflowProgress: [
    { type: 'workflow_phase', index: 1, title: '并行调研' },
    { type: 'workflow_phase', index: 2, title: '汇总复核' },
    {
      type: 'workflow_agent', index: 1, label: '前沿调研员', phaseIndex: 1, phaseTitle: '并行调研',
      agentId: 'ag_r334a', agentType: 'researcher', model: 'claude-sonnet-4-6',
      state: 'done', queuedAt: t0, startedAt: t0 + 2000, durationMs: 12000, tokens: 1800, toolCalls: 4,
      lastToolSummary: '检索核心论文 4 篇',
    },
    {
      type: 'workflow_agent', index: 2, label: '竞品分析员', phaseIndex: 1, phaseTitle: '并行调研',
      agentId: 'ag_r334b', agentType: 'analyst', model: 'claude-sonnet-4-6',
      state: 'done', queuedAt: t0, startedAt: t0 + 6000, durationMs: 18000, tokens: 2400, toolCalls: 6,
      lastToolSummary: '对比 5 项指标',
    },
    {
      type: 'workflow_agent', index: 1, label: '报告汇总员', phaseIndex: 2, phaseTitle: '汇总复核',
      agentId: 'ag_r334c', agentType: 'writer', model: 'claude-opus-4-6',
      state: 'done', queuedAt: t0 + 24000, startedAt: t0 + 28000, durationMs: 10000, tokens: 3200, toolCalls: 2,
      lastToolSummary: '输出结构化结论',
    },
    {
      type: 'workflow_agent', index: 2, label: '合规复核员', phaseIndex: 2, phaseTitle: '汇总复核',
      agentId: 'ag_r334d', agentType: 'auditor', model: 'claude-sonnet-4-6',
      state: 'blocked', blocked: true, queuedAt: t0 + 24000, startedAt: t0 + 38000, durationMs: 3000, tokens: 400, toolCalls: 1,
      lastToolSummary: '等待人工放行',
    },
  ],
}, null, 2));

// 写工作流内助手 ag_r334a 的转写，验证泳道行一键跳转子代理详情
const wfSubBase = { isSidechain: true, agentId: 'ag_r334a', sessionId: sidA, cwd: wsPath, userType: 'external', entrypoint: 'sdk-ts', version: '2.1.358', gitBranch: '' };
fs.writeFileSync(path.join(wfSubDirA, 'agent-ag_r334a.jsonl'), [
  { ...wfSubBase, type: 'user', uuid: 'u-wf-a1', parentUuid: null, timestamp: new Date(t0 + 2000).toISOString(), message: { role: 'user', content: '执行前沿文献调研' } },
  { ...wfSubBase, type: 'assistant', uuid: 'a-wf-a1', parentUuid: 'u-wf-a1', timestamp: new Date(t0 + 14000).toISOString(), message: { id: 'msg-wf-a1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'R334_ALPHA_REPORT_OK：已完成 4 篇核心文献对比。' }], stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 900 } } },
].map((l) => JSON.stringify(l)).join('\n') + '\n');
fs.writeFileSync(path.join(wfSubDirA, 'agent-ag_r334a.meta.json'), JSON.stringify({ agentType: 'researcher', spawnDepth: 1 }));

// 写两个普通历史子代理转写与 meta（用于 AgentMonitorPanel 子代理时间线与跳转验证）
function writeOrdinarySubagent(agentId, toolUseId, agentType, desc, prompt, reply, startOffsetMs, endOffsetMs) {
  const b = { isSidechain: true, agentId, sessionId: sidA, cwd: wsPath, userType: 'external', entrypoint: 'sdk-ts', version: '2.1.358', gitBranch: '' };
  fs.writeFileSync(path.join(subDirA, `agent-${agentId}.jsonl`), [
    { ...b, type: 'user', uuid: `u-${agentId}`, parentUuid: null, timestamp: new Date(t0 + startOffsetMs).toISOString(), message: { role: 'user', content: prompt } },
    { ...b, type: 'assistant', uuid: `a-${agentId}`, parentUuid: `u-${agentId}`, timestamp: new Date(t0 + endOffsetMs).toISOString(), message: { id: `msg-${agentId}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', usage: { input_tokens: 300, output_tokens: 200 } } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(subDirA, `agent-${agentId}.meta.json`), JSON.stringify({ agentType, description: desc, toolUseId }));
}

writeOrdinarySubagent('ag_sub3341', 'toolu_sub_r334_1', 'code-reviewer', '代码安全复查', '复查新增模块安全性', 'R334_SUB1_CONTENT_OK：未发现安全问题。', 5000, 22000);
writeOrdinarySubagent('ag_sub3342', 'toolu_sub_r334_2', 'perf-auditor', '渲染性能抽检', '检查渲染耗时与内存占用', 'R334_SUB2_CONTENT_OK：帧率稳定 60fps。', 12000, 34000);

const baseA = { parentUuid: null, isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sidA, version: '2.1.358', gitBranch: '' };
const linesA = [
  { type: 'summary', summary: 'R334_WORKFLOW_SESSION 多阶段并行工作流', leafUuid: 'a-334a-end' },
  { ...baseA, type: 'user', isMeta: false, uuid: 'u-334a-1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'R334_WORKFLOW_SESSION 启动多阶段并行研判并复查' } },
  {
    ...baseA, parentUuid: 'u-334a-1', type: 'assistant', uuid: 'a-334a-1', timestamp: new Date(t0 + 1000).toISOString(),
    message: {
      id: 'msg-334a-1', type: 'message', role: 'assistant', model: 'claude-opus-4-6', stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'toolu_wf_r334_1', name: 'Workflow', input: { name: '并行研判流水线' } },
        { type: 'tool_use', id: 'toolu_sub_r334_1', name: 'Agent', input: { description: '代码安全复查', prompt: '复查新增模块安全性', subagent_type: 'code-reviewer' } },
        { type: 'tool_use', id: 'toolu_sub_r334_2', name: 'Agent', input: { description: '渲染性能抽检', prompt: '检查渲染耗时与内存占用', subagent_type: 'perf-auditor' } },
      ],
      usage: { input_tokens: 400, output_tokens: 150 },
    },
  },
  {
    ...baseA, parentUuid: 'a-334a-1', type: 'user', isMeta: false, uuid: 'u-334a-2', timestamp: new Date(t0 + 42000).toISOString(),
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_wf_r334_1', content: 'Workflow finished.' },
        { type: 'tool_result', tool_use_id: 'toolu_sub_r334_1', content: [{ type: 'text', text: 'R334_SUB1_CONTENT_OK：未发现安全问题。' }] },
        { type: 'tool_result', tool_use_id: 'toolu_sub_r334_2', content: [{ type: 'text', text: 'R334_SUB2_CONTENT_OK：帧率稳定 60fps。' }] },
      ],
    },
    toolUseResult: {
      status: 'failed',
      taskId: 'twf_r334_1',
      taskType: 'local_workflow',
      workflowName: '并行研判流水线',
      runId: runIdA,
      transcriptDir: wfSubDirA,
    },
  },
  {
    ...baseA, parentUuid: 'u-334a-2', type: 'assistant', uuid: 'a-334a-end', timestamp: new Date(t0 + 43000).toISOString(),
    message: {
      id: 'msg-334a-2', type: 'message', role: 'assistant', model: 'claude-opus-4-6', stop_reason: 'end_turn',
      content: [{ type: 'text', text: '多阶段工作流与子代理已执行完毕，可切换泳道视图查看时间线。' }],
      usage: { input_tokens: 500, output_tokens: 120 },
    },
  },
];
fs.writeFileSync(path.join(pDir, `${sidA}.jsonl`), linesA.map((l) => JSON.stringify(l)).join('\n') + '\n');

// 会话 B：缺失时间戳的工作流快照（用于验证无 NaN 降级渲染）
const sidB = '11111111-2222-4333-8444-555555553342';
const runIdB = 'wf_r334002-bb2';
const wfDirB = path.join(pDir, sidB, 'workflows');
const wfSubDirB = path.join(pDir, sidB, 'subagents', 'workflows', runIdB);
fs.mkdirSync(wfDirB, { recursive: true });
fs.mkdirSync(wfSubDirB, { recursive: true });

const tB = Date.now() - 60_000;
fs.writeFileSync(path.join(wfDirB, `${runIdB}.json`), JSON.stringify({
  runId: runIdB,
  workflowName: '无时间戳降级流水线',
  status: 'completed',
  summary: '完成',
  workflowProgress: [
    { type: 'workflow_phase', index: 1, title: '顺序准备' },
    { type: 'workflow_phase', index: 2, title: '收尾归档' },
    { type: 'workflow_agent', index: 1, label: '无时标助手甲', phaseIndex: 1, phaseTitle: '顺序准备', agentId: 'ag_nt1', state: 'done' },
    { type: 'workflow_agent', index: 1, label: '无时标助手乙', phaseIndex: 2, phaseTitle: '收尾归档', agentId: 'ag_nt2', state: 'queued' },
  ],
}, null, 2));

const baseB = { parentUuid: null, isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sidB, version: '2.1.358', gitBranch: '' };
const linesB = [
  { type: 'summary', summary: 'R334_NOTIMESTAMP_SESSION 缺失时间戳降级验证', leafUuid: 'a-334b-end' },
  { ...baseB, type: 'user', isMeta: false, uuid: 'u-334b-1', timestamp: new Date(tB).toISOString(), message: { role: 'user', content: 'R334_NOTIMESTAMP_SESSION 测试缺时间戳降级' } },
  {
    ...baseB, parentUuid: 'u-334b-1', type: 'assistant', uuid: 'a-334b-1', timestamp: new Date(tB + 1000).toISOString(),
    message: {
      id: 'msg-334b-1', type: 'message', role: 'assistant', model: 'claude-opus-4-6', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_wf_r334_2', name: 'Workflow', input: { name: '无时间戳降级流水线' } }],
      usage: { input_tokens: 100, output_tokens: 50 },
    },
  },
  {
    ...baseB, parentUuid: 'a-334b-1', type: 'user', isMeta: false, uuid: 'u-334b-2', timestamp: new Date(tB + 3000).toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_wf_r334_2', content: 'Workflow finished.' }] },
    toolUseResult: {
      status: 'completed',
      taskId: 'twf_r334_2',
      taskType: 'local_workflow',
      workflowName: '无时间戳降级流水线',
      runId: runIdB,
      transcriptDir: wfSubDirB,
    },
  },
  {
    ...baseB, parentUuid: 'u-334b-2', type: 'assistant', uuid: 'a-334b-end', timestamp: new Date(tB + 4000).toISOString(),
    message: {
      id: 'msg-334b-2', type: 'message', role: 'assistant', model: 'claude-opus-4-6', stop_reason: 'end_turn',
      content: [{ type: 'text', text: '无时间戳工作流已结束。' }],
      usage: { input_tokens: 120, output_tokens: 40 },
    },
  },
];
fs.writeFileSync(path.join(pDir, `${sidB}.jsonl`), linesB.map((l) => JSON.stringify(l)).join('\n') + '\n');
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

export R334_BASE_URL="http://127.0.0.1:$BPORT"
export R334_OUTPUT_DIR="$OUT_BASE"
echo "[R334] 隔离实例就绪：$R334_BASE_URL（browser=${R334_BROWSER:-chromium}，output=$OUT_BASE）"

set +e
cd "$WORKTREE"
npx playwright test --config="$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "R334-EXIT $rc"
exit "$rc"
