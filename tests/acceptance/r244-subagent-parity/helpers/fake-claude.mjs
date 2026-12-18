#!/usr/bin/env node
// r244 假命令行(只说 stream-json)。场景文件 $CGUI_FAKE_CLAUDE_DIR/scenario-<工作目录名>.json:
//   { "form": "sub-running" }  派一个后台子代理:子代理说一句话、调一个 Bash(只有 tool_use,没有结果),然后一直不结束,直到收到停止请求
//   { "form": "main-running" }  主会话自己调一个 Bash(只有 tool_use,没有结果,描述「长命令」),不结束,直到收到停止/中断请求(L11 的孪生主会话)
//   { "form": "normal", "text": "..." }
import '../../fake-workspace-trust.mjs'; // r249c:应答 `workspace-trust --json`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const argv = process.argv.slice(2);
const argOf = (n) => { const i = argv.indexOf(n); if (i >= 0) return argv[i + 1]; const eq = argv.find((a) => a.startsWith(`${n}=`)); return eq === undefined ? undefined : eq.slice(n.length + 1); };
if (argv.includes('--version') || argv.includes('-v')) { console.log('99.0.0 (Claude Code)'); process.exit(0); }
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }

const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const TITLE_GEN = /cgui-title-/.test(cwd);
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[/\\]/g, '-'));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-opus-5';
const VERSION = '2.1.328';
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const append = (line) => { if (TITLE_GEN) return; try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ } };
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
const newMsgId = () => `r244_${crypto.randomBytes(3).toString('hex')}`;
function readScenario() {
  try { const sc = JSON.parse(fs.readFileSync(path.join(CTL, `scenario-${path.basename(cwd)}.json`), 'utf8')); if (sc && typeof sc.form === 'string') return sc; } catch { /* 默认 */ }
  return { form: 'normal', text: '好的' };
}
let lastUuid = null;
function transcriptUser(text) {
  if (lastUuid === null && !argOf('--resume')) {
    append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(), sessionId: sid, content: text });
    append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid });
    append({ type: 'summary', summary: String(text || '').slice(0, 40) || '新会话', leafUuid: crypto.randomUUID() });
  }
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, promptId: 'r244-fake', type: 'user', isMeta: false, message: { role: 'user', content: text }, uuid, timestamp: stamp(), permissionMode: 'default', promptSource: 'sdk', ...baseFields() });
  lastUuid = uuid;
}
function transcriptAssistant(id, content, stop) {
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, message: { model: MODEL, id, type: 'message', role: 'assistant', content, stop_reason: stop, stop_sequence: null, stop_details: null, usage: USAGE }, requestId: `req_${id}`, type: 'assistant', uuid, timestamp: stamp(), effort: 'high', ...baseFields() });
  lastUuid = uuid;
}
function transcriptToolResult(toolUseId, content, toolUseResult) {
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, type: 'user', uuid, timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] }, toolUseResult, ...baseFields() });
  lastUuid = uuid;
}
const emitAssistant = (id, content, stop, parent = null) => out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: parent, message: { id, role: 'assistant', model: MODEL, type: 'message', content, stop_reason: stop, usage: USAGE } });
const emitToolResult = (toolUseId, content, parent = null) => out({ type: 'user', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: parent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] } });
const emitResult = (text) => out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: text, duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });

const T = 'b2c3d4e5f6071b2c';
const U = 'toolu_r244_agent_run';
let stopped = false;
let release = () => {};
const gate = new Promise((r) => { release = r; });

async function runSubRunning() {
  const gap = () => sleep(150);
  const subPrompt = '请执行一下 R244-RUN-PROMPT';
  const input = { description: 'R244 运行中子代理', prompt: subPrompt, subagent_type: 'general-purpose', run_in_background: true };
  out({ type: 'system', subtype: 'task_started', task_id: T, tool_use_id: U, description: input.description, subagent_type: 'general-purpose', task_type: 'local_agent', prompt: subPrompt, session_id: sid, uuid: crypto.randomUUID() });
  await gap();
  const msgId = newMsgId();
  const toolUse = [{ type: 'tool_use', id: U, name: 'Agent', input }];
  emitAssistant(msgId, toolUse, 'tool_use');
  transcriptAssistant(msgId, toolUse, 'tool_use');
  await gap();
  emitToolResult(U, 'Async agent launched successfully.');
  transcriptToolResult(U, 'Async agent launched successfully.', 'Async agent launched successfully.');
  await gap();
  const subDir = path.join(PROJ, sid, 'subagents');
  const subBase = { isSidechain: true, agentId: T, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' };
  const sm1 = newMsgId();
  const SUBTOOL = 'toolu_r244_sub_bash_run';
  const subContent = [{ type: 'text', text: 'R244-RUN-LEAD 我先跑一条命令' }, { type: 'tool_use', id: SUBTOOL, name: 'Bash', input: { command: 'sleep 600 # R244RUNCMD', description: '长命令' } }];
  if (!TITLE_GEN) {
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, `agent-${T}.meta.json`), JSON.stringify({ toolUseId: U, agentType: 'general-purpose', description: input.description }));
    const u0 = crypto.randomUUID(); const a1 = crypto.randomUUID();
    const lines = [
      { ...subBase, parentUuid: null, type: 'user', uuid: u0, timestamp: stamp(), message: { role: 'user', content: subPrompt } },
      { ...subBase, parentUuid: u0, type: 'assistant', uuid: a1, timestamp: stamp(), requestId: `req_${sm1}`, message: { model: MODEL, id: sm1, type: 'message', role: 'assistant', content: subContent, stop_reason: 'tool_use', stop_sequence: null, usage: USAGE } },
    ];
    fs.writeFileSync(path.join(subDir, `agent-${T}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }
  emitAssistant(sm1, subContent, 'tool_use', U);
  await gate; // 一直不结束,直到收到停止请求
  out({ type: 'system', subtype: 'task_updated', task_id: T, patch: { status: 'killed' }, session_id: sid, uuid: crypto.randomUUID() });
  out({ type: 'system', subtype: 'task_notification', task_id: T, tool_use_id: U, status: 'stopped', summary: 'stopped', session_id: sid, uuid: crypto.randomUUID() });
  await sleep(300);
  const mid = newMsgId();
  const done = [{ type: 'text', text: 'R244-MAIN-STOPPED' }];
  emitAssistant(mid, done, 'end_turn');
  transcriptAssistant(mid, done, 'end_turn');
  emitResult('R244-MAIN-STOPPED');
}

async function runMainRunning() {
  const id = newMsgId();
  const content = [{ type: 'text', text: 'R244-TWIN-LEAD 我先跑一条命令' }, { type: 'tool_use', id: 'toolu_r244_twin_bash_run', name: 'Bash', input: { command: 'sleep 600 # R244RUNCMD', description: '长命令' } }];
  emitAssistant(id, content, 'tool_use');
  transcriptAssistant(id, content, 'tool_use');
  await gate; // 一直不结束,直到收到停止 / 中断请求
  const mid = newMsgId();
  const done = [{ type: 'text', text: 'R244-TWIN-STOPPED' }];
  emitAssistant(mid, done, 'end_turn');
  transcriptAssistant(mid, done, 'end_turn');
  emitResult('R244-TWIN-STOPPED');
}

async function runRound(userText) {
  if (TITLE_GEN) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });
    emitAssistant(newMsgId(), [{ type: 'text', text: '短标题' }], 'end_turn');
    emitResult('短标题');
    return;
  }
  const sc = readScenario();
  transcriptUser(userText);
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });
  await sleep(800);
  if (sc.form === 'sub-running') { await runSubRunning(); return; }
  if (sc.form === 'main-running') { await runMainRunning(); return; }
  const id = newMsgId();
  const text = [{ type: 'text', text: sc.text || '好的' }];
  emitAssistant(id, text, 'end_turn');
  transcriptAssistant(id, text, 'end_turn');
  emitResult(sc.text || '好的');
}

if (!fs.existsSync(CTL)) { try { fs.mkdirSync(CTL, { recursive: true }); } catch { /* 忽略 */ } }
const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await runRound(printArg); process.exit(0); }
const queue = [];
let running = false;
async function pump() { if (running) return; running = true; while (queue.length) await runRound(queue.shift()); running = false; }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    const sub = msg.request && msg.request.subtype;
    try { fs.appendFileSync(path.join(CTL, `ctl-log-${path.basename(cwd)}.txt`), `${JSON.stringify(msg.request || {})}\n`); } catch { /* 忽略 */ }
    if (/stop|interrupt/.test(String(sub || ''))) { stopped = true; release(); }
    return;
  }
  if (msg.type !== 'user') return;
  const c = msg.message && msg.message.content;
  queue.push(typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.text || '').join('') : ''));
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
