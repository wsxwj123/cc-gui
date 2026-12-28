#!/usr/bin/env node
// r325 纯黑盒假 Claude CLI（遵循 stream-json 协议，不导入任何产品源码）
// 控制文件目录：<CGUI_FAKE_CLAUDE_DIR>
//   <sid>.scenario.json  下轮剧本（读到即删）：
//     { delayMs?: number, steps?: [
//         { t: 'bg-bash', toolId, taskId, command, description, output? },
//         { t: 'agent', toolId, taskId, description, subagentType, output? },
//         { t: 'text', text }
//       ], reply?: string }
//   <sid>.inject.json    运行中随时注入新任务（轮询读到即删）：同 steps 数组，用于测试 0 -> >0 自展
//   <sid>.complete       完成当前运行中任务（轮询读到即删）
//   <sid>.kill           收到即优雅退出
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) { console.log('2.1.358 (Claude Code)'); process.exit(0); }
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }
if (['mcp', 'plugin', 'config', 'doctor', 'update'].includes(argv[0])) process.exit(0);

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const TASKS_ROOT = process.env.R325_TASKS_ROOT || path.join(CTL, 'tasks');
const argOf = (name) => {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1];
  const p = argv.find((a) => a.startsWith(`${name}=`));
  return p ? p.slice(name.length + 1) : undefined;
};
const encodeProjectDir = (p) => String(p || '').replace(/[^a-zA-Z0-9]/g, '-');
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const projDir = path.join(process.env.HOME || '.', '.claude', 'projects', encodeProjectDir(cwd));
const transcriptPath = path.join(projDir, `${sid}.jsonl`);
let currentModel = argOf('--model') || 'claude-opus-4-6';
let currentEffort = argOf('--effort') || '';
const USAGE = { input_tokens: 1200, output_tokens: 240, cache_read_input_tokens: 6000, cache_creation_input_tokens: 0 };

const stamp = () => new Date().toISOString();
const out = (o) => process.stdout.write(`${JSON.stringify({ session_id: sid, uuid: crypto.randomUUID(), ...o })}\n`);
const baseLine = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.358', gitBranch: '', timestamp: stamp() });
const appendTranscript = (line) => {
  try { fs.mkdirSync(projDir, { recursive: true }); fs.appendFileSync(transcriptPath, `${JSON.stringify(line)}\n`); } catch {}
};
const ctlPath = (suffix) => path.join(CTL, `${sid}.${suffix}`);
const readRaw = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const rmQuiet = (p) => { try { fs.unlinkSync(p); } catch {} };
const logEvent = (ev) => {
  try {
    fs.mkdirSync(CTL, { recursive: true });
    fs.appendFileSync(ctlPath('events.jsonl'), `${JSON.stringify({ ts: Date.now(), sid, ...ev })}\n`);
  } catch {}
};
const writeTaskState = (taskId, status) => {
  try { fs.writeFileSync(ctlPath(`task-${taskId}`), status); } catch {}
};

const oneShot = Boolean(argv.includes('-p')) && !argv.includes('--input-format');
const cleanupOwnStarted = () => {
  try {
    const raw = readRaw(ctlPath('started'));
    if (raw && raw.includes(`pid=${process.pid}`)) rmQuiet(ctlPath('started'));
  } catch {}
};
try {
  fs.mkdirSync(CTL, { recursive: true });
  if (!oneShot) {
    // 清除早于本进程启动的陈旧 .kill 文件，避免上个用例残留误杀新启进程
    rmQuiet(ctlPath('kill'));
    fs.writeFileSync(ctlPath('started'), `${stamp()} pid=${process.pid}`);
  }
} catch {}

if (oneShot) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'R325_ONESHOT_OK', session_id: sid }));
  process.exit(0);
}

const tasks = new Map();
let tail = Promise.resolve();
const chain = (fn) => { tail = tail.then(fn).catch(() => {}); return tail; };
const outFileOf = (taskId) => path.join(TASKS_ROOT, encodeProjectDir(cwd), sid, 'tasks', `${taskId}.output`);
const writeTaskOut = (taskId, text) => {
  try {
    const p = outFileOf(taskId);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  } catch {}
};

const runningBgList = () => [...tasks.values()]
  .filter((t) => t.status === 'running')
  .map((t) => ({ task_id: t.taskId, task_type: t.type, description: t.description }));

const sysEvent = (subtype, extra = {}) => out({ type: 'system', subtype, ...extra });
const CAPS = ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'msg_lifecycle_v1', 'lifecycle_idle_v1'];
const lifecycle = (uuid, state) => { if (uuid) out({ type: 'command_lifecycle', command_uuid: uuid, state }); };
const respond = (requestId, response) => out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
const respondError = (requestId, error) => out({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error } });

const assistantBlocks = (blocks, stopReason) => {
  const id = `msg_r325_${crypto.randomBytes(4).toString('hex')}`;
  const msg = { id, type: 'message', role: 'assistant', model: currentModel, content: blocks, stop_reason: stopReason, usage: USAGE };
  out({ type: 'assistant', parent_tool_use_id: null, message: msg });
  appendTranscript({ ...baseLine(), type: 'assistant', uuid: crypto.randomUUID(), parentUuid: null, requestId: `req_${id}`, message: { ...msg, stop_sequence: null } });
};
const say = (text) => assistantBlocks([{ type: 'text', text }], 'end_turn');
const toolUse = (toolId, name, input) => assistantBlocks([{ type: 'tool_use', id: toolId, name, input }], 'tool_use');
const toolResult = (toolId, content) => {
  const message = { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: false, content }] };
  out({ type: 'user', parent_tool_use_id: null, message });
  appendTranscript({ ...baseLine(), type: 'user', uuid: crypto.randomUUID(), parentUuid: null, isMeta: false, message });
};

function writeSubagentTranscript(taskId, toolId, description, subagentType) {
  try {
    const subDir = path.join(projDir, sid, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, `agent-${taskId}.meta.json`), JSON.stringify({
      agentType: subagentType || 'general-purpose',
      description,
      toolUseId: toolId,
    }) + '\n');
    const sb = { ...baseLine(), isSidechain: true, agentId: taskId };
    const lines = [
      { ...sb, type: 'user', uuid: `u-${taskId}`, parentUuid: null, message: { role: 'user', content: `执行子任务: ${description}` } },
      { ...sb, type: 'assistant', uuid: `a-${taskId}`, parentUuid: `u-${taskId}`, message: { id: `msg-${taskId}`, type: 'message', role: 'assistant', model: currentModel, content: [{ type: 'text', text: `R325_LIVE_SUBAGENT_DETAIL ${taskId} ${description}` }], stop_reason: 'end_turn', usage: { input_tokens: 300, output_tokens: 120 } } },
    ];
    fs.writeFileSync(path.join(subDir, `agent-${taskId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  } catch {}
}

function runStep(st) {
  if (!st || typeof st !== 'object') return;
  if (st.t === 'text') {
    say(st.text || '');
    return;
  }
  if (st.t === 'bg-bash') {
    const outFile = outFileOf(st.taskId);
    const t = { taskId: st.taskId, toolId: st.toolId, type: 'local_bash', description: st.description || '后台命令', status: 'running', outFile };
    tasks.set(st.taskId, t);
    toolUse(st.toolId, 'Bash', { command: st.command || 'echo r325', description: t.description, run_in_background: true });
    writeTaskState(st.taskId, 'running');
    writeTaskOut(st.taskId, st.output || `R325_BGLOG_${st.taskId}\nline-2: running ok\n`);
    sysEvent('task_started', { task_id: st.taskId, tool_use_id: st.toolId, description: t.description, task_type: 'local_bash', output_file: outFile });
    sysEvent('background_tasks_changed', { tasks: runningBgList() });
    toolResult(st.toolId, `Command running in background with ID: ${st.taskId}. Output is being written to: ${outFile}.`);
    return;
  }
  if (st.t === 'agent') {
    const outFile = outFileOf(st.taskId);
    const subType = st.subagentType || 'general-purpose';
    const t = { taskId: st.taskId, toolId: st.toolId, type: 'local_agent', description: st.description || '后台子智能体', status: 'running', outFile };
    tasks.set(st.taskId, t);
    writeSubagentTranscript(st.taskId, st.toolId, t.description, subType);
    toolUse(st.toolId, 'Agent', { description: t.description, prompt: `执行 ${t.description}`, subagent_type: subType, run_in_background: true });
    writeTaskState(st.taskId, 'running');
    writeTaskOut(st.taskId, st.output || `R325_AGENTLOG_${st.taskId}\n`);
    sysEvent('task_started', { task_id: st.taskId, tool_use_id: st.toolId, description: t.description, task_type: 'local_agent', subagent_type: subType, output_file: outFile });
    sysEvent('background_tasks_changed', { tasks: runningBgList() });
    toolResult(st.toolId, `Async agent launched successfully.\nagentId: ${st.taskId}\nOutput is being written to: ${outFile}.`);
  }
}

function readJsonConsume(suffix) {
  const p = ctlPath(suffix);
  const raw = readRaw(p);
  if (raw === null) return null;
  rmQuiet(p);
  try { return JSON.parse(raw); } catch { return null; }
}

async function handleUserTurn(text, uuids = []) {
  uuids.forEach((u) => lifecycle(u, 'started'));
  logEvent({ ev: 'turn-start', text, model: currentModel, effort: currentEffort });
  appendTranscript({ ...baseLine(), type: 'user', uuid: crypto.randomUUID(), parentUuid: null, message: { role: 'user', content: text } });
  sysEvent('init', { cwd, model: currentModel, tools: [], mcp_servers: [], permissionMode: 'default', claude_code_version: '2.1.358', capabilities: CAPS });
  const sc = readJsonConsume('scenario.json') || {};
  if (sc.delayMs > 0) {
    await new Promise((r) => setTimeout(r, sc.delayMs));
  }
  for (const st of (sc.steps || [])) runStep(st);
  say(sc.reply || `R325-REPLY ${text}`);
  out({ type: 'result', subtype: 'success', is_error: false, result: 'R325-OK', duration_ms: 800, num_turns: 1, total_cost_usd: 0.01, usage: USAGE });
  uuids.forEach((u) => lifecycle(u, 'completed'));
  logEvent({ ev: 'turn-end', model: currentModel, effort: currentEffort });
}

function handleControl(msg) {
  const req = msg.request || {};
  const subtype = req.subtype || '';
  logEvent({ ev: 'control-request', subtype, req });
  if (subtype === 'initialize') {
    respond(msg.request_id, {
      commands: [],
      output_style: 'default',
      available_output_styles: ['default'],
      models: [
        { value: 'claude-opus-4-6', displayName: 'Opus 4.6', description: 'Most capable', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
        { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: 'Balanced', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
        { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: 'Fast', supportsEffort: false, supportedEffortLevels: [] },
      ],
    });
    return;
  }
  if (subtype === 'set_model') {
    if (req.model) currentModel = String(req.model);
    respond(msg.request_id, { model: currentModel });
    return;
  }
  if (subtype === 'set_effort' || subtype === 'set_thinking_effort') {
    currentEffort = String(req.effort || '');
    respond(msg.request_id, { effort: currentEffort });
    return;
  }
  if (subtype === 'stop_task') {
    const taskId = req.task_id;
    const t = tasks.get(taskId);
    if (t && t.status === 'running') {
      t.status = 'stopped';
      writeTaskState(taskId, 'stopped');
      sysEvent('task_notification', { task_id: t.taskId, tool_use_id: t.toolId, status: 'stopped', output_file: t.outFile, summary: `Task "${t.description}" was stopped` });
      sysEvent('background_tasks_changed', { tasks: runningBgList() });
      respond(msg.request_id, {});
      return;
    }
    respondError(msg.request_id, `No running task found with ID: ${taskId}`);
    return;
  }
  if (subtype === 'interrupt') {
    respond(msg.request_id, {});
    return;
  }
  respond(msg.request_id, {});
}

// 后台轮询注入/完成/退出控制文件
const pollTimer = setInterval(() => {
  if (readRaw(ctlPath('kill')) !== null) {
    rmQuiet(ctlPath('kill'));
    cleanupOwnStarted();
    clearInterval(pollTimer);
    process.exit(0);
  }
  const inj = readJsonConsume('inject.json');
  if (inj && Array.isArray(inj.steps)) {
    for (const st of inj.steps) runStep(st);
  }
  if (readRaw(ctlPath('complete')) !== null) {
    rmQuiet(ctlPath('complete'));
    for (const t of tasks.values()) {
      if (t.status !== 'running') continue;
      t.status = 'completed';
      writeTaskState(t.taskId, 'completed');
      sysEvent('task_notification', { task_id: t.taskId, tool_use_id: t.toolId, status: 'completed', output_file: t.outFile, summary: `Task "${t.description}" completed` });
    }
    sysEvent('background_tasks_changed', { tasks: runningBgList() });
  }
}, 120);
pollTimer.unref();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  if (msg.type === 'control_request') {
    handleControl(msg);
    return;
  }
  if (msg.type === 'user') {
    const content = msg.message?.content;
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
        : '';
    const uuids = msg.uuid ? [msg.uuid] : [];
    chain(() => handleUserTurn(text, uuids));
  }
});
rl.on('close', () => {
  clearInterval(pollTimer);
  cleanupOwnStarted();
  setTimeout(() => process.exit(0), 200).unref();
});
process.on('SIGTERM', () => {
  clearInterval(pollTimer);
  cleanupOwnStarted();
  process.exit(0);
});
