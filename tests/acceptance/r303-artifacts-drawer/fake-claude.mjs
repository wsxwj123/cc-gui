#!/usr/bin/env node
// r303-artifacts-drawer 黑盒流式 CLI 垫片：只按公开 stream-json 协议收发事件，不碰任何内部实现。
// 用于 B-14(a) 流式未闭合 JSX 代码块与后半段才出现标题的无缝接管验证。
// 控制文件：$R303_FAKE_CTL_DIR/stream-scenario.json
//   { part1: string, part2: string, gateFile: string, statusFile: string, gateTimeoutMs?: number }
import '../fake-workspace-trust.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.R303_FAKE_CTL_DIR || path.join(process.env.HOME || '.', 'fake-claude-r303');
const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  return eq === undefined ? undefined : eq.slice(n.length + 1);
};

if (argv.includes('--version') || argv.includes('-v')) {
  console.log('2.1.341 (Claude Code)');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}

const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const TITLE_GEN = /cgui-title-/.test(cwd);
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const VERSION = '2.1.341';
const USAGE = { input_tokens: 120, output_tokens: 48, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: VERSION, gitBranch: 'main' });
const evt = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID() });

function readLastUuid() {
  try {
    const lines = fs.readFileSync(TRANSCRIPT, 'utf8').trim().split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const obj = JSON.parse(lines[i]);
      if (obj && obj.uuid) return obj.uuid;
    }
  } catch {}
  return null;
}

function appendLine(line) {
  if (TITLE_GEN) return;
  fs.mkdirSync(PROJ, { recursive: true });
  fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`);
}

let lastUuid = readLastUuid();
let interruptRequested = false;

function readScenario() {
  try {
    return JSON.parse(fs.readFileSync(path.join(CTL, 'stream-scenario.json'), 'utf8'));
  } catch {
    return {
      part1: '流式回复开始：\n\n```jsx\nexport default function Halfway() {\n  return <div>流式未闭合片段',
      part2: '</div>;\n}\n```\n',
      gateFile: '',
      statusFile: '',
      gateTimeoutMs: 12_000,
    };
  }
}

function writeStatus(statusFile, patch) {
  if (!statusFile || TITLE_GEN) return;
  try {
    fs.mkdirSync(path.dirname(statusFile), { recursive: true });
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(statusFile, 'utf8')); } catch {}
    const tmp = `${statusFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ ...cur, ...patch }));
    fs.renameSync(tmp, statusFile);
  } catch {}
}

async function runTitleRound() {
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });
  const id = `r303_title_${crypto.randomBytes(3).toString('hex')}`;
  out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { id, role: 'assistant', model: MODEL, type: 'message', content: [{ type: 'text', text: 'R303 流式标题' }], stop_reason: 'end_turn', usage: USAGE } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R303 流式标题', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

async function runRound(userText) {
  if (TITLE_GEN) { await runTitleRound(); return; }
  const sc = readScenario();
  interruptRequested = false;

  if (lastUuid === null && !argOf('--resume')) {
    appendLine({ type: 'summary', summary: String(userText || 'R303 流式会话').slice(0, 60), leafUuid: crypto.randomUUID() });
  }
  const uId = crypto.randomUUID();
  appendLine({
    ...baseFields(),
    parentUuid: lastUuid,
    promptId: `p-${uId.slice(0, 8)}`,
    type: 'user',
    isMeta: false,
    message: { role: 'user', content: userText },
    uuid: uId,
    timestamp: stamp(),
    permissionMode: 'default',
    promptSource: 'sdk',
  });
  lastUuid = uId;

  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });

  const msgId = `msg_r303_stream_${crypto.randomBytes(4).toString('hex')}`;
  evt({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
  evt({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });

  const part1 = String(sc.part1 || '');
  const step = 28;
  for (let i = 0; i < part1.length && !interruptRequested; i += step) {
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part1.slice(i, i + step) } });
    await sleep(15);
  }
  writeStatus(sc.statusFile, { stage: 'part1_sent', part1At: Date.now(), sid });

  // 等待测试放行 gateFile（超时后自动放行，避免进程挂死）
  const deadline = Date.now() + Number(sc.gateTimeoutMs || 15_000);
  while (sc.gateFile && !fs.existsSync(sc.gateFile) && !interruptRequested && Date.now() < deadline) {
    await sleep(50);
  }

  const part2 = String(sc.part2 || '');
  for (let i = 0; i < part2.length && !interruptRequested; i += step) {
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part2.slice(i, i + step) } });
    await sleep(15);
  }

  const fullText = `${part1}${part2}`;
  evt({ type: 'content_block_stop', index: 0 });
  const content = [{ type: 'text', text: fullText }];
  const aId = crypto.randomUUID();
  out({ type: 'assistant', session_id: sid, uuid: aId, parent_tool_use_id: null, message: { id: msgId, role: 'assistant', model: MODEL, type: 'message', content, stop_reason: 'end_turn', usage: USAGE } });
  appendLine({
    ...baseFields(),
    parentUuid: lastUuid,
    type: 'assistant',
    uuid: aId,
    timestamp: stamp(),
    requestId: `req_${msgId}`,
    message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content, stop_reason: 'end_turn', stop_sequence: null, usage: USAGE },
  });
  lastUuid = aId;

  evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
  evt({ type: 'message_stop' });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: fullText, duration_ms: 200, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  writeStatus(sc.statusFile, { stage: 'done', doneAt: Date.now(), sid });
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) {
  await runRound(printArg);
  process.exit(0);
}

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
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    if (msg.request && msg.request.subtype === 'interrupt') interruptRequested = true;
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
