#!/usr/bin/env node
// r231 假命令行:按真实命令行 2.1.341 的 stream-json 协议事实模仿"后台命令 / 子代理任务 + stop_task"。
// 所有控制文件放在 <CTL>/ 下,<sid> = 会话编号:
//   <sid>.scenario.json    下一个由用户消息起的回合的剧本(读到就删):{ steps: [...] }
//        步骤:{t:'text', text}
//              {t:'bg-bash', toolId, taskId, command, description}   模型用 run_in_background 起的 Bash(立刻在后台,输出文件写 R231-OUT-<taskId>)
//              {t:'agent', toolId, taskId, description, subagentType}   后台子代理任务(task_type 为 local_agent)
//        剧本走完后:回复 R231-REPLY <用户原文>,再发 result。
//   <sid>.stop-mode        收到 stop_task 后的反应:空/normal = 先发 stopped 的 task_notification、再回 success(中间不开新一轮);
//                          silent = 既不回应也不发通知;error:<原因> = 回 error 应答(不发通知)
//   <sid>.taskdone         出现就让这个会话里在跑的后台命令"跑完":发 status 为 completed 的 task_notification(读到就删;不开新一轮)
//   <sid>.kill             出现就让本进程退出(用例收尾用)
// 假命令行写出的观察文件:
//   <sid>.started          pid
//   <sid>.control.jsonl    收到的每一条 control_request(ev:'control-request', subtype, task_id, request_id, ts),以及 stop_task 的处理结果(ev:'stop-task-result')
//   all-control-requests.jsonl  同上,但所有会话汇总、每行带 sid(用于断言"没有任何命令行收到 stop_task")
//   <sid>.task-<taskId>    任务状态:running | completed | stopped
// 输出文件位置:<R231_TASKS_ROOT>/<工作区换算>/<会话编号>/tasks/<任务编号>.output(与 fixtures.mjs 的 outPathOf 一致)。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { encodeProjectDir } from './fixtures.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) { console.log('2.1.341 (Claude Code)'); process.exit(0); }
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }
if (['mcp', 'plugin', 'config', 'doctor', 'update'].includes(argv[0])) process.exit(0);

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const TASKS_ROOT = process.env.R231_TASKS_ROOT || path.join(CTL, 'tasks-fallback');
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1];
  const prefixed = argv.find((a) => a.startsWith(`${n}=`));
  return prefixed ? prefixed.slice(n.length + 1) : undefined;
};
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', encodeProjectDir(cwd));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const out = (o) => process.stdout.write(`${JSON.stringify({ session_id: sid, uuid: crypto.randomUUID(), ...o })}\n`);
const stamp = () => new Date().toISOString();
const base = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.341', gitBranch: '', timestamp: stamp() });
const append = (line) => { try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ } };
const f = (suffix) => path.join(CTL, `${sid}.${suffix}`);
const rmQuiet = (p) => { try { fs.unlinkSync(p); } catch { /* 本来就没有 */ } };
const readRaw = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const clog = (o) => {
  try {
    fs.mkdirSync(CTL, { recursive: true });
    const rec = { ts: Date.now(), ...o };
    fs.appendFileSync(f('control.jsonl'), `${JSON.stringify(rec)}\n`);
    if (o.ev === 'control-request' || o.ev === 'stop-task-result') fs.appendFileSync(path.join(CTL, 'all-control-requests.jsonl'), `${JSON.stringify({ sid, ...rec })}\n`);
  } catch { /* 忽略 */ }
};
const writeTask = (taskId, status) => { try { fs.writeFileSync(f(`task-${taskId}`), status); } catch { /* 忽略 */ } };

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
const oneShot = Boolean(printArg) && !argv.includes('--input-format');

try {
  fs.mkdirSync(CTL, { recursive: true });
  fs.appendFileSync(path.join(CTL, 'argv.log'), `${stamp()} pid=${process.pid} argv=${JSON.stringify(argv)}\n`);
  if (!oneShot) fs.writeFileSync(f('started'), `${stamp()} pid=${process.pid}`);
} catch { /* 忽略 */ }

// ---------------------------------------------------------------- 状态
const tasks = new Map();   // taskId → { taskId, toolId, type, description, status, outFile }
let busy = false;
let stdinClosed = false;
let tail = Promise.resolve();
const chain = (fn) => { tail = tail.then(fn).catch((e) => { process.stderr.write(`${String((e && e.stack) || e)}\n`); }); return tail; };

// ---------------------------------------------------------------- 事件构造
const assistantBlocks = (blocks, stop) => {
  const id = `msg_r231_${crypto.randomBytes(4).toString('hex')}`;
  const msg = { id, type: 'message', role: 'assistant', model: MODEL, content: blocks, stop_reason: stop, usage: USAGE };
  out({ type: 'assistant', parent_tool_use_id: null, message: msg });
  append({ ...base(), type: 'assistant', uuid: crypto.randomUUID(), parentUuid: null, requestId: `req_${id}`, message: { ...msg, stop_sequence: null } });
};
const say = (text) => assistantBlocks([{ type: 'text', text }], 'end_turn');
const toolUse = (toolId, name, input) => assistantBlocks([{ type: 'tool_use', id: toolId, name, input }], 'tool_use');
const toolResult = (toolId, content) => {
  const message = { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: false, content }] };
  out({ type: 'user', parent_tool_use_id: null, message });
  append({ ...base(), type: 'user', uuid: crypto.randomUUID(), parentUuid: null, isMeta: false, message });
};
const sysEvent = (subtype, extra) => out({ type: 'system', subtype, ...extra });
const CAPS = ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'msg_lifecycle_v1', 'lifecycle_idle_v1'];
const lifecycle = (uuid, state) => { if (uuid) out({ type: 'command_lifecycle', command_uuid: uuid, state }); };
const initEvent = () => sysEvent('init', { cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', claude_code_version: '2.1.341', capabilities: CAPS });
const runningBgList = () => [...tasks.values()].filter((t) => t.status === 'running')
  .map((t) => ({ task_id: t.taskId, task_type: t.type, description: t.description }));
const respond = (requestId, response) => out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
const respondError = (requestId, error) => out({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error } });
const outFileOf = (taskId) => path.join(TASKS_ROOT, encodeProjectDir(cwd), sid, 'tasks', `${taskId}.output`);
const writeOut = (taskId, text) => { try { const p = outFileOf(taskId); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); } catch { /* 忽略 */ } };

// ---------------------------------------------------------------- 停止与结束通知
const notify = (t, status, summary) => sysEvent('task_notification', {
  task_id: t.taskId, tool_use_id: t.toolId, status, output_file: t.outFile, summary,
});

function handleStopTask(msg) {
  const taskId = msg.request && msg.request.task_id;
  const mode = (readRaw(f('stop-mode')) || 'normal').trim() || 'normal';
  const t = tasks.get(taskId);
  clog({ ev: 'stop-task-result', taskId, mode, known: Boolean(t), taskStatus: t ? t.status : null });
  if (mode === 'silent') return;                                   // 不回应、不发通知
  if (mode.startsWith('error:')) { respondError(msg.request_id, mode.slice('error:'.length) || 'stop failed'); return; }
  if (t && t.status === 'running') {
    t.status = 'stopped';
    writeTask(taskId, 'stopped');
    notify(t, 'stopped', `Task "${t.description}" was stopped`);     // 先发结束通知
    respond(msg.request_id, {});                                     // 再回成功应答;两条之间不开新的一轮
    return;
  }
  respondError(msg.request_id, `No running task found with ID: ${taskId}`);
}

function completeBashTasks() {
  for (const t of tasks.values()) {
    if (t.status !== 'running' || t.type !== 'local_bash') continue;
    t.status = 'completed';
    writeTask(t.taskId, 'completed');
    notify(t, 'completed', `Background command "${t.description}" completed (exit code 0)`);
    sysEvent('background_tasks_changed', { tasks: runningBgList() });
    clog({ ev: 'task-completed', taskId: t.taskId });
  }
}

// ---------------------------------------------------------------- 回合
const readScenario = () => {
  const raw = readRaw(f('scenario.json'));
  if (raw === null) return { steps: [] };
  rmQuiet(f('scenario.json'));
  try { return JSON.parse(raw); } catch { return { steps: [] }; }
};

function runStep(st) {
  if (st.t === 'text') { say(st.text); return; }
  if (st.t === 'bg-bash') {
    const t = { taskId: st.taskId, toolId: st.toolId, type: 'local_bash', description: st.description || '', status: 'running', outFile: outFileOf(st.taskId) };
    tasks.set(st.taskId, t);
    toolUse(st.toolId, 'Bash', { command: st.command, description: st.description || '', run_in_background: true });
    writeTask(st.taskId, 'running');
    writeOut(st.taskId, `R231-OUT-${st.taskId}\n`);
    sysEvent('task_started', { task_id: st.taskId, tool_use_id: st.toolId, description: t.description, task_type: 'local_bash' });
    sysEvent('background_tasks_changed', { tasks: runningBgList() });
    toolResult(st.toolId, `Command running in background with ID: ${st.taskId}. Output is being written to: ${t.outFile}. You will be notified when it completes. To check interim output, use Read on that file path.`);
    return;
  }
  if (st.t === 'agent') {
    const t = { taskId: st.taskId, toolId: st.toolId, type: 'local_agent', description: st.description || '', status: 'running', outFile: outFileOf(st.taskId) };
    tasks.set(st.taskId, t);
    toolUse(st.toolId, 'Agent', { description: st.description || '', prompt: 'R231 子代理任务', subagent_type: st.subagentType || 'general-purpose', run_in_background: true });
    writeTask(st.taskId, 'running');
    writeOut(st.taskId, `R231-AGENT-OUT-${st.taskId}\n`);
    sysEvent('task_started', { task_id: st.taskId, tool_use_id: st.toolId, description: t.description, task_type: 'local_agent', subagent_type: st.subagentType || 'general-purpose' });
    sysEvent('background_tasks_changed', { tasks: runningBgList() });
    toolResult(st.toolId, `Async agent launched successfully.\nagentId: ${st.taskId}\nThe agent is working in the background. You will be notified automatically when it completes.`);
  }
}

async function userTurn(userText, uuids = []) {
  uuids.forEach((u) => lifecycle(u, 'started'));
  busy = true;
  clog({ ev: 'turn-start', text: userText });
  append({ type: 'summary', summary: String(userText || '').slice(0, 40) || '新会话', leafUuid: crypto.randomUUID() });
  append({ ...base(), type: 'user', uuid: crypto.randomUUID(), parentUuid: null, message: { role: 'user', content: userText } });
  initEvent();
  for (const st of (readScenario().steps || [])) runStep(st);
  say(`R231-REPLY ${userText}`);
  out({ type: 'result', subtype: 'success', is_error: false, result: 'R231-FINAL', duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  uuids.forEach((u) => lifecycle(u, 'completed'));
  clog({ ev: 'turn-end' });
  busy = false;
}

if (oneShot) {
  say(`R231-REPLY ${printArg}`);
  out({ type: 'result', subtype: 'success', is_error: false, result: 'R231-FINAL', duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  process.exit(0);
}

setInterval(() => {
  if (fs.existsSync(f('kill'))) process.exit(0);
  if (fs.existsSync(f('taskdone'))) { rmQuiet(f('taskdone')); completeBashTasks(); }
  if (stdinClosed && !busy && ![...tasks.values()].some((t) => t.status === 'running')) process.exit(0);
}, 100);

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    const req = msg.request || {};
    clog({ ev: 'control-request', subtype: req.subtype || null, task_id: req.task_id || null, request_id: msg.request_id || null });
    if (req.subtype === 'stop_task') { handleStopTask(msg); return; }
    respond(msg.request_id, {});   // initialize / interrupt / 其它:一律回成功
    return;
  }
  if (msg.type !== 'user') return;
  const c = msg.message && msg.message.content;
  const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.text || '').join('') : '');
  const uuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
  lifecycle(uuid, 'queued');
  chain(() => userTurn(text, uuid ? [uuid] : []));
});
rl.on('close', () => { stdinClosed = true; });
