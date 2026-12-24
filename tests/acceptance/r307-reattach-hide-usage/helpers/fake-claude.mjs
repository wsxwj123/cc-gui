#!/usr/bin/env node
// r307-reattach-hide-usage 的假 claude 命令行:只说 stream-json,不碰实现内部。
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

const TURN_DELAY_MS = 1000;
const STEP_MS = 650;
const sid = argOf('--session-id') || argOf('--resume') || process.env.SF_SESSION_ID || crypto.randomUUID();
const cwd = process.cwd();
const WS = path.basename(cwd);
const TITLE_GEN = /cgui-title/.test(cwd) || (argv.includes('-p') && !argv.includes('--input-format'));
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[/\\]/g, '-'));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const VERSION = '2.1.322';
const USAGE = { input_tokens: 185, output_tokens: 64, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const append = (line) => {
  if (TITLE_GEN) return;
  try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ }
};
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
const setStage = (stage) => { try { fs.writeFileSync(path.join(CTL, `status-${WS}.json`), `${JSON.stringify({ stage, t: Date.now() })}\n`); } catch { /* 忽略 */ } };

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
function transcriptQueueAndUser(text) {
  append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(), sessionId: sid, content: text });
  append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid });
  const uuid = crypto.randomUUID();
  append({
    parentUuid: lastUuid, promptId: 'r307-fake', type: 'user', isMeta: false,
    message: { role: 'user', content: text }, uuid, timestamp: stamp(), permissionMode: 'default', promptSource: 'sdk', ...baseFields(),
  });
  lastUuid = uuid;
}
function transcriptAssistant(id, blocks, stopReason) {
  const uuid = crypto.randomUUID();
  append({
    parentUuid: lastUuid,
    message: { model: MODEL, id, type: 'message', role: 'assistant', content: blocks, stop_reason: stopReason, stop_sequence: null, stop_details: null, usage: USAGE },
    requestId: `req_${id}`, type: 'assistant', uuid, timestamp: stamp(), effort: 'high', ...baseFields(),
  });
  lastUuid = uuid;
}
function transcriptToolResult(toolUseId, content, isError) {
  const uuid = crypto.randomUUID();
  append({
    parentUuid: lastUuid, promptId: 'r307-fake', type: 'user', isMeta: false,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(isError ? { is_error: true } : {}) }] },
    uuid, timestamp: stamp(), toolUseResult: content, ...baseFields(),
  });
  lastUuid = uuid;
}
const emitAssistant = (id, blocks, stopReason) => out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { id, role: 'assistant', model: MODEL, type: 'message', content: blocks, stop_reason: stopReason, usage: USAGE } });
const emitToolResult = (toolUseId, content, isError) => out({ type: 'user', session_id: sid, uuid: crypto.randomUUID(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(isError ? { is_error: true } : {}) }] } });
const emitResult = () => out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: '', duration_ms: 1500, num_turns: 1, total_cost_usd: 0, usage: USAGE });
const emitInit = () => out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });

let interrupted = false;
async function waitReleaseOrStop() {
  for (;;) {
    if (interrupted) return 'stopped';
    if (fs.existsSync(path.join(CTL, `release-${WS}`))) return 'released';
    await sleep(60);
  }
}

async function runRound(userText) {
  if (TITLE_GEN) {
    emitInit();
    emitAssistant('r307_title', [{ type: 'text', text: '短标题' }], 'end_turn');
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: '短标题', duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });
    return;
  }
  interrupted = false;
  loadLastUuid();
  transcriptQueueAndUser(userText);
  emitInit();
  await sleep(TURN_DELAY_MS);

  const tag = crypto.randomBytes(3).toString('hex');
  for (const n of [1, 2, 3]) {
    const id = `r307_${n}_${tag}`;
    const toolId = `toolu_r307_${n}_${tag}`;
    const blocks = [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: `echo r307 ${n}`, description: `R307TOOL-${n}` } }];
    emitAssistant(id, blocks, 'tool_use');
    transcriptAssistant(id, blocks, 'tool_use');
    if (n === 3) {
      setStage('tool3-sent');
      const how = await waitReleaseOrStop();
      if (how === 'stopped') {
        const msg = '[Request interrupted by user for tool use]';
        emitToolResult(toolId, msg, true);
        transcriptToolResult(toolId, msg, true);
        emitResult();
        setStage('stopped');
        return;
      }
    }
    emitToolResult(toolId, `（假 CLI）R307 输出 ${n}`, false);
    transcriptToolResult(toolId, `（假 CLI）R307 输出 ${n}`, false);
    if (n < 3) setStage(`tool${n}-returned`);
    await sleep(STEP_MS);
  }
  const doneBlocks = [{ type: 'text', text: 'R307DONE' }];
  emitAssistant(`r307_done_${tag}`, doneBlocks, 'end_turn');
  transcriptAssistant(`r307_done_${tag}`, doneBlocks, 'end_turn');
  emitResult();
  setStage('done');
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
    if (msg.request && msg.request.subtype === 'interrupt') interrupted = true;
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
