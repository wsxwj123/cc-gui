#!/usr/bin/env node
// r246 假命令行(只说 stream-json)。按用户消息文字里的指令词选形态(无状态,命令行被应用重启也不受影响):
//   [[err]]    无助手消息;一条 isMeta 用户事件 + result:error_during_execution / is_error:true / errors:["[ede_diagnostic] ..."](页面画 ❌ 报错块)
//   [[empty]]  同上的用户事件,result:success / is_error:false / result:""(页面画 ⚠️ 空回复提示)
//   [[hang]]   先输出一条半截助手文字 R246PARTIAL,然后不结束,直到收到 interrupt / stop 控制请求;
//              收到后:会话记录追加用户行「[Request interrupted by user]」,标准输出同样给一条用户事件,再给 result(error_during_execution / is_error:true)
//   [[tool]]   助手文字 + Bash 工具调用(没有结果),不结束,直到收到 interrupt;收到后:工具结果行 + 用户行「[Request interrupted by user for tool use]」+ result(同上)
//   /clear     conversation_reset → system background_tasks_changed → system init(新会话编号)→ result(success,result 空串);无助手文字;另起新编号的记录文件
//   /compact   system compact_boundary → result(success, 空串)
//   其他       一条助手文字(R246OK ...)+ result(success)
// 工作目录名含 cgui-title- 的调用是应用起标题用的,立刻回一个短标题。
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

let sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const TITLE_GEN = /cgui-title-/.test(cwd);
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[/\\]/g, '-'));
const MODEL = 'claude-opus-5';
const VERSION = '2.1.341';
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const META_TEXT = '[Your previous response had no visible output. Please continue and produce a user-visible response.]';
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const append = (line) => { if (TITLE_GEN) return; try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(path.join(PROJ, `${sid}.jsonl`), `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ } };
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
const newMsgId = () => `r246_${crypto.randomBytes(3).toString('hex')}`;
let lastUuid = null;
function transcriptUser(content, isMeta = false) {
  if (lastUuid === null && !argOf('--resume') && typeof content === 'string') append({ type: 'summary', summary: content.slice(0, 40) || '新会话', leafUuid: crypto.randomUUID() });
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, promptId: 'r246-fake', type: 'user', isMeta, message: { role: 'user', content }, uuid, timestamp: stamp(), permissionMode: 'default', ...baseFields() });
  lastUuid = uuid;
}
function transcriptAssistant(id, content, stop) {
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, message: { model: MODEL, id, type: 'message', role: 'assistant', content, stop_reason: stop, stop_sequence: null, stop_details: null, usage: USAGE }, requestId: `req_${id}`, type: 'assistant', uuid, timestamp: stamp(), effort: 'high', ...baseFields() });
  lastUuid = uuid;
}
function transcriptToolResult(toolUseId, text) {
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, type: 'user', uuid, timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true, content: text }] }, toolUseResult: `Error: ${text}`, ...baseFields() });
  lastUuid = uuid;
}
const emitAssistant = (id, content, stop) => out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { id, role: 'assistant', model: MODEL, type: 'message', content, stop_reason: stop, usage: USAGE } });
const emitInit = () => out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });
const emitSuccess = (text) => out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: text, duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });
const emitErrResult = (errors) => out({ type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: 'end_turn', terminal_reason: 'completed', session_id: sid, uuid: crypto.randomUUID(), duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE, errors });
const emitUserText = (text) => out({ type: 'user', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } });

let gate = null; // 等待 interrupt 的闸
const waitInterrupt = () => new Promise((r) => { gate = r; });

async function runRound(text) {
  if (TITLE_GEN) { emitInit(); emitAssistant(newMsgId(), [{ type: 'text', text: '短标题' }], 'end_turn'); emitSuccess('短标题'); return; }
  const t = String(text || '');
  if (t.trim() === '/clear') {
    const oldSid = sid; const nsid = crypto.randomUUID();
    out({ type: 'conversation_reset', session_id: oldSid, new_conversation_id: nsid, uuid: nsid, trigger: 'clear', user_message_uuid: crypto.randomUUID(), timestamp: stamp() });
    out({ type: 'system', subtype: 'background_tasks_changed', session_id: oldSid, uuid: crypto.randomUUID(), tasks: [] });
    sid = nsid; lastUuid = null;
    emitInit();
    emitSuccess('');
    return;
  }
  transcriptUser(t);
  emitInit();
  if (t.trim() === '/compact') { out({ type: 'system', subtype: 'compact_boundary', session_id: sid, uuid: crypto.randomUUID(), compact_metadata: { trigger: 'manual', pre_tokens: 1000 } }); emitSuccess(''); return; }
  await sleep(700);
  if (t.includes('[[err]]') || t.includes('[[empty]]')) {
    emitUserText(META_TEXT); transcriptUser(META_TEXT, true);
    if (t.includes('[[err]]')) emitErrResult(['[ede_diagnostic] result_type=assistant last_content_type=none stop_reason=end_turn']); else emitSuccess('');
    return;
  }
  if (t.includes('[[hang]]') || t.includes('[[tool]]')) {
    const tool = t.includes('[[tool]]');
    const id = newMsgId(); const toolId = `toolu_r246_${crypto.randomBytes(4).toString('hex')}`;
    const content = [{ type: 'text', text: 'R246PARTIAL 这是被停之前已经输出的半截回复' }];
    if (tool) content.push({ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'sleep 600 # R246CMD', description: '长命令' } });
    emitAssistant(id, content, tool ? 'tool_use' : null);
    transcriptAssistant(id, content, tool ? 'tool_use' : null);
    await waitInterrupt();
    const itext = tool ? '[Request interrupted by user for tool use]' : '[Request interrupted by user]';
    if (tool) transcriptToolResult(toolId, "The user doesn't want to proceed with this tool use. The tool use was rejected.");
    transcriptUser([{ type: 'text', text: itext }]);
    emitUserText(itext);
    emitErrResult([]);
    return;
  }
  const id = newMsgId();
  const body = [{ type: 'text', text: `R246OK 收到 ${crypto.randomBytes(2).toString('hex')}` }];
  emitAssistant(id, body, 'end_turn'); transcriptAssistant(id, body, 'end_turn');
  emitSuccess(body[0].text);
}

if (!fs.existsSync(CTL)) { try { fs.mkdirSync(CTL, { recursive: true }); } catch { /* 忽略 */ } }
const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await runRound(printArg); process.exit(0); }
const queue = []; let running = false;
async function pump() { if (running) return; running = true; while (queue.length) await runRound(queue.shift()); running = false; }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    const sub = msg.request && msg.request.subtype;
    if (/stop|interrupt/.test(String(sub || '')) && gate) { const g = gate; gate = null; g(); }
    return;
  }
  if (msg.type !== 'user') return;
  const c = msg.message && msg.message.content;
  queue.push(typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.text || '').join('') : ''));
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
