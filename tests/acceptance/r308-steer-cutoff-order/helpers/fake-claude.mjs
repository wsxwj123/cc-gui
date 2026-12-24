#!/usr/bin/env node
// r308-steer-cutoff-order 假 claude 命令行:按真实 CLI 2.1.334 stream-json 协议模拟回合中途并入折叠落盘。
import '../../fake-workspace-trust.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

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

const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const WS = path.basename(cwd);
const TITLE_GEN = /cgui-title/.test(cwd) || (argv.includes('-p') && !argv.includes('--input-format'));
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[/\\]/g, '-'));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const VERSION = '2.1.334';
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const evt = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const append = (line) => {
  if (TITLE_GEN) return;
  try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ }
};
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
const setStage = (stage) => { try { fs.writeFileSync(path.join(CTL, `status-${WS}.json`), `${JSON.stringify({ stage, t: Date.now() })}\n`); } catch { /* 忽略 */ } };
const readScript = () => { try { return JSON.parse(fs.readFileSync(path.join(CTL, `script-${WS}.json`), 'utf8')); } catch { return { mode: 'steer1' }; } };

let lastUuid = null;
function loadLastUuid() {
  lastUuid = null;
  try {
    const ls = fs.readFileSync(TRANSCRIPT, 'utf8').split('\n').filter(Boolean);
    for (let i = ls.length - 1; i >= 0 && lastUuid === null; i -= 1) {
      try { const o = JSON.parse(ls[i]); if (o.uuid) lastUuid = o.uuid; } catch { /* 跳过坏行 */ }
    }
  } catch { /* 文件还没有 */ }
}
function transcriptUser(text, uuid = crypto.randomUUID()) {
  append({
    parentUuid: lastUuid, promptId: 'r308-fake', type: 'user', isMeta: false,
    message: { role: 'user', content: text }, uuid, timestamp: stamp(), permissionMode: 'default', promptSource: 'sdk', ...baseFields(),
  });
  lastUuid = uuid;
}
function transcriptAssistant(id, blocks, stopReason, uuid) {
  append({
    parentUuid: lastUuid,
    message: { model: MODEL, id, type: 'message', role: 'assistant', content: blocks, stop_reason: stopReason, stop_sequence: null, stop_details: null, usage: USAGE },
    requestId: `req_${id}`, type: 'assistant', uuid, timestamp: stamp(), effort: 'high', ...baseFields(),
  });
  lastUuid = uuid;
}
function transcriptToolResult(toolUseId, content, isError = false) {
  const uuid = crypto.randomUUID();
  append({
    parentUuid: lastUuid, promptId: 'r308-fake', type: 'user', isMeta: false,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(isError ? { is_error: true } : {}) }] },
    uuid, timestamp: stamp(), toolUseResult: content, ...baseFields(),
  });
  lastUuid = uuid;
}
const emitAssistant = (id, blocks, stopReason, uuid) => out({ type: 'assistant', session_id: sid, uuid, parent_tool_use_id: null, message: { id, role: 'assistant', model: MODEL, type: 'message', content: blocks, stop_reason: stopReason, usage: USAGE } });
const emitToolResult = (toolUseId, content, isError = false) => out({ type: 'user', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(isError ? { is_error: true } : {}) }] } });
const emitInit = () => out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'], uuid: crypto.randomUUID() });
const lifecycle = (uuid, state) => { if (uuid) out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: crypto.randomUUID(), session_id: sid }); };
const messageStart = (msgId) => evt({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
const resultOk = () => out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: '', duration_ms: 800, num_turns: 1, total_cost_usd: 0, usage: USAGE });

let interrupted = false;
let roundActive = false;
let steerCount = 0;
const pendingSteers = [];
let foldedThisRound = [];

class StopCut extends Error {}

function checkStop() {
  if (interrupted) throw new StopCut('stopped');
}

async function waitUntil(pred, timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    checkStop();
    if (pred()) return;
    if (Date.now() >= end) return;
    await sleep(40);
  }
}

function foldPending() {
  for (const s of pendingSteers.splice(0)) {
    const deliveryId = crypto.randomUUID();
    append({ type: 'queue-operation', operation: 'remove', timestamp: stamp(), sessionId: sid, content: s.content, reason: 'absorbed_mid_turn', commandUuid: s.uuid, deliveryId });
    const uuid = crypto.randomUUID();
    append({
      parentUuid: lastUuid, isSidechain: false,
      attachment: { type: 'queued_command', prompt: s.content, source_uuid: s.uuid, delivery_id: deliveryId, commandMode: 'prompt', timestamp: s.ts },
      type: 'attachment', uuid, timestamp: s.ts, userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId: sid, version: VERSION, gitBranch: '',
    });
    lastUuid = uuid;
    lifecycle(s.uuid, 'started');
    foldedThisRound.push(s.uuid);
  }
}

async function streamTextBlock(msgId, index, text) {
  const uuid = crypto.randomUUID();
  evt({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
  const parts = text.match(/.{1,10}/g) || [text];
  for (const part of parts) {
    checkStop();
    evt({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: part } });
    await sleep(30);
  }
  evt({ type: 'content_block_stop', index });
  const blocks = [{ type: 'text', text }];
  emitAssistant(msgId, blocks, null, uuid);
  transcriptAssistant(msgId, blocks, null, uuid);
}

async function runTool(msgId, index, n, tag, waitFn) {
  const toolId = `toolu_r308_${n}_${tag}`;
  const input = { command: `echo r308 ${n}`, description: `R308TOOL-${n}` };
  const uuid = crypto.randomUUID();
  evt({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: toolId, name: 'Bash', input: {} } });
  evt({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
  evt({ type: 'content_block_stop', index });
  const blocks = [{ type: 'tool_use', id: toolId, name: 'Bash', input }];
  emitAssistant(msgId, blocks, 'tool_use', uuid);
  transcriptAssistant(msgId, blocks, 'tool_use', uuid);
  evt({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: USAGE });
  evt({ type: 'message_stop' });
  setStage(`tool${n}-sent`);
  try {
    await waitFn();
  } catch (e) {
    if (e instanceof StopCut) {
      const msg = '[Request interrupted by user for tool use]';
      emitToolResult(toolId, msg, true);
      transcriptToolResult(toolId, msg, true);
      throw e;
    }
    throw e;
  }
  emitToolResult(toolId, `（假 CLI）R308 输出 ${n}`);
  transcriptToolResult(toolId, `（假 CLI）R308 输出 ${n}`);
  foldPending();
  setStage(`tool${n}-returned`);
}

async function runRound(userText, userUuid) {
  if (TITLE_GEN) {
    emitInit();
    emitAssistant('r308_title', [{ type: 'text', text: '短标题' }], 'end_turn', crypto.randomUUID());
    resultOk();
    return;
  }
  const sc = readScript();
  const mode = sc.mode || 'steer1';
  interrupted = false;
  steerCount = 0;
  foldedThisRound = [];
  roundActive = true;
  loadLastUuid();
  append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(), sessionId: sid, content: userText });
  lifecycle(userUuid, 'started');
  append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid });
  transcriptUser(userText, userUuid || undefined);
  emitInit();
  await sleep(400);

  const tag = crypto.randomBytes(3).toString('hex');
  const releaseFile = path.join(CTL, `release-${WS}`);

  try {
    // 第 1 段正文 + 工具 1
    const m1 = `r308_m1_${tag}`;
    messageStart(m1);
    await streamTextBlock(m1, 0, 'R308-P0 第一段回复正文。');
    await runTool(m1, 1, 1, tag, async () => {
      if (mode === 'hold-tool1') {
        await waitUntil(() => fs.existsSync(releaseFile));
      } else {
        await waitUntil(() => steerCount >= 1);
        await sleep(300);
      }
    });

    if (mode === 'hold-tool1') {
      const mEnd = `r308_end_${tag}`;
      messageStart(mEnd);
      await streamTextBlock(mEnd, 0, 'R308-END 终段收尾正文。');
      evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
      evt({ type: 'message_stop' });
      resultOk();
      lifecycle(userUuid, 'completed');
      setStage('done');
      return;
    }

    // 第 2 段正文 + 工具 2
    const m2 = `r308_m2_${tag}`;
    messageStart(m2);
    await streamTextBlock(m2, 0, 'R308-P1 收到第一条并入后的回复正文。');
    await runTool(m2, 1, 2, tag, async () => {
      if (mode === 'steer2') {
        await waitUntil(() => steerCount >= 2);
        await sleep(300);
      } else {
        await waitUntil(() => fs.existsSync(releaseFile));
      }
    });

    if (mode === 'steer2') {
      const m3 = `r308_m3_${tag}`;
      messageStart(m3);
      await streamTextBlock(m3, 0, 'R308-P2 收到第二条并入后的回复正文。');
      await runTool(m3, 1, 3, tag, async () => {
        await waitUntil(() => fs.existsSync(releaseFile));
      });
    }

    // 终段正文
    const mFinal = `r308_final_${tag}`;
    messageStart(mFinal);
    await streamTextBlock(mFinal, 0, 'R308-END 整轮最终收尾正文。');
    evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
    evt({ type: 'message_stop' });
    resultOk();
    for (const id of foldedThisRound) lifecycle(id, 'completed');
    lifecycle(userUuid, 'completed');
    setStage('done');
  } catch (e) {
    if (e instanceof StopCut) {
      resultOk();
      for (const id of foldedThisRound) lifecycle(id, 'completed');
      lifecycle(userUuid, 'completed');
      setStage('stopped');
    } else {
      throw e;
    }
  } finally {
    roundActive = false;
  }
}

if (!fs.existsSync(CTL)) { try { fs.mkdirSync(CTL, { recursive: true }); } catch { /* 忽略 */ } }

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await runRound(printArg, null); process.exit(0); }

const mainQueue = [];
let pumping = false;
async function pump() {
  if (pumping) return;
  pumping = true;
  while (mainQueue.length) {
    const item = mainQueue.shift();
    await runRound(item.content, item.uuid);
  }
  pumping = false;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    const sub = msg.request?.subtype;
    if (sub === 'interrupt') {
      interrupted = true;
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      return;
    }
    if (sub === 'cancel_async_message') {
      const target = msg.request?.message_uuid;
      const idx = pendingSteers.findIndex((s) => s.uuid === target);
      if (idx >= 0) {
        pendingSteers.splice(idx, 1);
        lifecycle(target, 'cancelled');
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { cancelled: true } } });
      } else {
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { cancelled: false } } });
      }
      return;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type !== 'user') return;
  const c = msg.message && msg.message.content;
  const content = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.text || '').join('') : '');
  const uuid = msg.uuid || crypto.randomUUID();
  if (roundActive) {
    append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(), sessionId: sid, content, commandUuid: uuid });
    lifecycle(uuid, 'queued');
    pendingSteers.push({ uuid, content, ts: stamp() });
    steerCount += 1;
    return;
  }
  mainQueue.push({ content, uuid });
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
