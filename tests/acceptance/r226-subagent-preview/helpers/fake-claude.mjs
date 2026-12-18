#!/usr/bin/env node
// r226 复现用假命令行(由 r183b 套件的假命令行改来,只说 stream-json)。
// 场景文件 $CGUI_FAKE_CLAUDE_DIR/scenario-<工作目录名>.json:
//   { "form": "main-img" }  主代理自己读图:Read 工具 → 工具结果是图片块 → 正文里写图片路径(独立一行 + markdown 图片)
//   { "form": "sub-img" | "sub-mcp" | "sub-bash" | "sub-text" }  派一个子代理,子代理调一个工具(见 subSpec)、说一段正文(事件都带 parent_tool_use_id),并写好子代理记录文件
//   { "form": "normal", "text": "..." }
// 图片文件:工作目录下 r226-shot.png(不存在就写一个 1x1 的 PNG)。
import '../../fake-workspace-trust.mjs'; // r249c:应答 `workspace-trust --json`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { makeBigPng } from './png.mjs';

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  return eq === undefined ? undefined : eq.slice(n.length + 1);
};

if (argv.includes('--version') || argv.includes('-v')) { console.log('99.0.0 (Claude Code)'); process.exit(0); }
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }

const TURN_DELAY_MS = 1200;
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const TITLE_GEN = /cgui-title-/.test(cwd);
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[/\\]/g, '-'));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const VERSION = '2.1.322';
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const IMG = path.join(cwd, 'r226-shot.png');
const NOTE = path.join(cwd, 'r226-note.txt');
const BIG_PNG_B64 = makeBigPng();

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const append = (line) => {
  if (TITLE_GEN) return;
  try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ }
};
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
const newMsgId = () => `r226_${crypto.randomBytes(3).toString('hex')}`;
const imageResultContent = () => [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } }];
const replyText = (who) => `${who} R226-TEXT\n\n${IMG}\n\n![shot](${IMG})\n`;

function ensureImage() {
  try { if (!fs.existsSync(IMG)) fs.writeFileSync(IMG, Buffer.from(PNG_B64, 'base64')); } catch { /* 忽略 */ }
}

function readScenario() {
  try {
    const sc = JSON.parse(fs.readFileSync(path.join(CTL, `scenario-${path.basename(cwd)}.json`), 'utf8'));
    if (sc && typeof sc.form === 'string') return sc;
  } catch { /* 读不到就用默认 */ }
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
  append({ parentUuid: lastUuid, promptId: 'r226-fake', type: 'user', isMeta: false, message: { role: 'user', content: text }, uuid, timestamp: stamp(), permissionMode: 'default', promptSource: 'sdk', ...baseFields() });
  lastUuid = uuid;
}
function transcriptAssistant(id, content, stopReason) {
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, message: { model: MODEL, id, type: 'message', role: 'assistant', content, stop_reason: stopReason, stop_sequence: null, stop_details: null, usage: USAGE }, requestId: `req_${id}`, type: 'assistant', uuid, timestamp: stamp(), effort: 'high', ...baseFields() });
  lastUuid = uuid;
}
function transcriptToolResult(toolUseId, content, toolUseResult) {
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, type: 'user', uuid, timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] }, toolUseResult, ...baseFields() });
  lastUuid = uuid;
}
function emitAssistant(id, content, stopReason, parent = null) {
  out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: parent, message: { id, role: 'assistant', model: MODEL, type: 'message', content, stop_reason: stopReason, usage: USAGE } });
}
function emitToolResult(toolUseId, content, parent = null) {
  out({ type: 'user', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: parent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] } });
}
function emitResult(text) {
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: text, duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

async function runMainImg() {
  ensureImage();
  const readId = `toolu_r226_main_read_${crypto.randomBytes(3).toString('hex')}`;
  const m1 = newMsgId();
  const toolUse = [{ type: 'tool_use', id: readId, name: 'Read', input: { file_path: IMG } }];
  emitAssistant(m1, toolUse, 'tool_use');
  transcriptAssistant(m1, toolUse, 'tool_use');
  await sleep(200);
  emitToolResult(readId, imageResultContent());
  transcriptToolResult(readId, imageResultContent(), { type: 'image', file: { base64: PNG_B64, type: 'image/png', originalSize: 70 } });
  await sleep(200);
  const m2 = newMsgId();
  const text = [{ type: 'text', text: replyText('主代理') }];
  emitAssistant(m2, text, 'end_turn');
  transcriptAssistant(m2, text, 'end_turn');
  emitResult('主代理 R226-TEXT');
}

// 子代理形态(sub-<kind>):子代理调一个工具、拿到结果、说一段正文;实时事件与子代理记录文件的内容一致。
//   img  Read 读图片,结果 = 一个图片块;正文三段(文字 / 独立一行的图片路径 / markdown 图片)
//   mcp  mcp__demo__screenshot,结果 = [文字块「截图完成 R226MCP」, 图片块]
//   bash Bash,结果 = 字符串「已保存截图\ndata:image/png;base64,<20x20 PNG 的 base64>」
//   text Read 读文本文件,结果 = 字符串「第一行R226\n第二行R226\n第三行R226」
function subSpec(kind) {
  const plain = [{ type: 'text', text: '子代理 R226-TEXT 完成' }];
  if (kind === 'mcp') {
    const content = [{ type: 'text', text: '截图完成 R226MCP' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: BIG_PNG_B64 } }];
    return { name: 'mcp__demo__screenshot', input: {}, content, toolUseResult: content, body: plain };
  }
  if (kind === 'bash') {
    const stdout = `已保存截图\ndata:image/png;base64,${BIG_PNG_B64}`;
    return { name: 'Bash', input: { command: 'screencapture-demo --out shot.png', description: '截图' }, content: stdout, toolUseResult: { stdout, stderr: '', interrupted: false, isImage: false }, body: plain };
  }
  if (kind === 'text') {
    const txt = '第一行R226\n第二行R226\n第三行R226';
    try { fs.writeFileSync(NOTE, txt); } catch { /* 忽略 */ }
    return { name: 'Read', input: { file_path: NOTE }, content: txt, toolUseResult: { type: 'text', file: { filePath: NOTE, content: txt, numLines: 3, startLine: 1, totalLines: 3 } }, body: plain };
  }
  ensureImage();
  return {
    name: 'Read', input: { file_path: IMG }, content: imageResultContent(),
    toolUseResult: { type: 'image', file: { base64: PNG_B64, type: 'image/png', originalSize: 70 } },
    body: [{ type: 'text', text: replyText('子代理') }],
  };
}

async function runSub(kind) {
  const spec = subSpec(kind);
  const T = 'b2c3d4e5f6071b2c';
  const U = `toolu_r226_agent_${crypto.randomBytes(3).toString('hex')}`;
  const SUBTOOL = `toolu_r226_sub_tool_${crypto.randomBytes(3).toString('hex')}`;
  const subPrompt = '请执行一下 R226-PROMPT';
  const input = { description: 'R226 子代理', prompt: subPrompt, subagent_type: 'general-purpose' };
  const gap = () => sleep(150);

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

  // 子代理记录文件
  const subDir = path.join(PROJ, sid, 'subagents');
  const subBase = { isSidechain: true, agentId: T, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' };
  const sm1 = newMsgId();
  const sm2 = newMsgId();
  const subToolUse = [{ type: 'tool_use', id: SUBTOOL, name: spec.name, input: spec.input }];
  if (!TITLE_GEN) {
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, `agent-${T}.meta.json`), JSON.stringify({ toolUseId: U, agentType: 'general-purpose' }));
    const u0 = crypto.randomUUID(); const a1 = crypto.randomUUID(); const u2 = crypto.randomUUID(); const a3 = crypto.randomUUID();
    const subLines = [
      { ...subBase, parentUuid: null, type: 'user', uuid: u0, timestamp: stamp(), message: { role: 'user', content: subPrompt } },
      { ...subBase, parentUuid: u0, type: 'assistant', uuid: a1, timestamp: stamp(), requestId: `req_${sm1}`, message: { model: MODEL, id: sm1, type: 'message', role: 'assistant', content: subToolUse, stop_reason: 'tool_use', stop_sequence: null, usage: USAGE } },
      { ...subBase, parentUuid: a1, type: 'user', uuid: u2, timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: SUBTOOL, content: spec.content }] }, toolUseResult: spec.toolUseResult },
      { ...subBase, parentUuid: u2, type: 'assistant', uuid: a3, timestamp: stamp(), requestId: `req_${sm2}`, message: { model: MODEL, id: sm2, type: 'message', role: 'assistant', content: spec.body, stop_reason: 'end_turn', stop_sequence: null, usage: USAGE } },
    ];
    fs.writeFileSync(path.join(subDir, `agent-${T}.jsonl`), `${subLines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }
  await gap();

  // 子代理的三条消息(带 parent_tool_use_id)
  emitAssistant(sm1, subToolUse, 'tool_use', U);
  await gap();
  emitToolResult(SUBTOOL, spec.content, U);
  await gap();
  emitAssistant(sm2, spec.body, 'end_turn', U);
  await gap();
  out({ type: 'system', subtype: 'task_updated', task_id: T, patch: { status: 'completed' }, session_id: sid, uuid: crypto.randomUUID() });
  await gap();
  out({ type: 'system', subtype: 'task_notification', task_id: T, tool_use_id: U, status: 'completed', summary: 'done', session_id: sid, uuid: crypto.randomUUID() });
  await sleep(600);
  const mid = newMsgId();
  const done = [{ type: 'text', text: 'R226-MAIN-DONE' }];
  emitAssistant(mid, done, 'end_turn');
  transcriptAssistant(mid, done, 'end_turn');
  emitResult('R226-MAIN-DONE');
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
  await sleep(TURN_DELAY_MS);
  if (sc.form === 'main-img') { await runMainImg(); return; }
  if (/^sub-(img|mcp|bash|text)$/.test(sc.form)) { await runSub(sc.form.slice(4)); return; }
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
async function pump() {
  if (running) return;
  running = true;
  while (queue.length) await runRound(queue.shift());
  running = false;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type !== 'user') return;
  const c = msg.message && msg.message.content;
  queue.push(typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.text || '').join('') : ''));
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
