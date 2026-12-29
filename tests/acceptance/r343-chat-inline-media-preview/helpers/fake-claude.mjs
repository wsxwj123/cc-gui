#!/usr/bin/env node
// r343-chat-inline-media-preview 离线假 claude CLI（仅供 T24 流式零闪烁验收，不联网、不导入项目源码）
import '../../fake-workspace-trust.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  return eq === undefined ? undefined : eq.slice(n.length + 1);
};

if (argv.includes('--version') || argv.includes('-v')) {
  console.log('99.0.0 (Claude Code)');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}

const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const TITLE_GEN = /cgui-title/.test(cwd);
const HOME = process.env.HOME || '.';
const PROJ = path.join(HOME, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const VERSION = '2.1.358';
const USAGE = { input_tokens: 120, output_tokens: 48, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
const evt = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID() });
const lifecycle = (state, commandUuid) => out({ type: 'command_lifecycle', command_uuid: commandUuid, state, uuid: crypto.randomUUID(), session_id: sid });

const append = (line) => {
  if (TITLE_GEN) return;
  try {
    fs.mkdirSync(PROJ, { recursive: true });
    fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`);
  } catch { /* ignore */ }
};

let lastUuid = null;
try {
  for (const l of fs.readFileSync(TRANSCRIPT, 'utf8').split('\n')) {
    try {
      const o = JSON.parse(l);
      if (o && typeof o.uuid === 'string' && o.uuid && ['user', 'assistant', 'system', 'attachment', 'progress'].includes(o.type)) {
        lastUuid = o.uuid;
      }
    } catch { /* ignore */ }
  }
} catch { /* new session */ }

let interruptRequested = false;

function emitAssistant(id, content, stopReason, uuid) {
  out({
    type: 'assistant',
    session_id: sid,
    uuid,
    parent_tool_use_id: null,
    message: { id, role: 'assistant', model: MODEL, type: 'message', content, stop_reason: stopReason, usage: USAGE },
  });
}

function transcriptUser(content, userUuid) {
  if (lastUuid === null && !argOf('--resume')) {
    const label = typeof content === 'string' ? content.slice(0, 40) : '新会话';
    append({ type: 'summary', summary: label, leafUuid: crypto.randomUUID() });
    append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(), sessionId: sid, content: label });
    append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid });
  }
  const uuid = (typeof userUuid === 'string' && userUuid) ? userUuid : crypto.randomUUID();
  append({
    parentUuid: lastUuid,
    type: 'user',
    isMeta: false,
    message: { role: 'user', content },
    uuid,
    timestamp: stamp(),
    permissionMode: 'default',
    ...baseFields(),
  });
  lastUuid = uuid;
}

function transcriptAssistant(id, content, stopReason, uuid) {
  append({
    parentUuid: lastUuid,
    type: 'assistant',
    uuid,
    timestamp: stamp(),
    message: { model: MODEL, id, type: 'message', role: 'assistant', content, stop_reason: stopReason, stop_sequence: null, usage: USAGE },
    ...baseFields(),
  });
  lastUuid = uuid;
}

async function runTitleRound() {
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });
  emitAssistant(`r343_title_${crypto.randomBytes(3).toString('hex')}`, [{ type: 'text', text: 'R343 流式会话' }], 'end_turn', crypto.randomUUID());
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R343 流式会话', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

async function runStreamRound({ content, uuid }) {
  if (TITLE_GEN) { await runTitleRound(); return; }
  interruptRequested = false;
  if (uuid) lifecycle('started', uuid);
  transcriptUser(content, uuid);

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd,
    model: MODEL,
    tools: ['Bash'],
    mcp_servers: [],
    permissionMode: 'default',
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
    uuid: crypto.randomUUID(),
  });

  const targetImg = path.join(cwd, 'out', 'stream-gen.png');
  const toolId = `toolu_r343_stream_${crypto.randomBytes(3).toString('hex')}`;
  const msg1Id = `msg_r343_tool_${crypto.randomBytes(3).toString('hex')}`;
  const toolUseUuid = crypto.randomUUID();

  // 1) 流式执行工具生成工作区图片 stream-gen.png
  const toolBlocks = [
    {
      type: 'tool_use',
      id: toolId,
      name: 'Bash',
      input: { command: `python3 render_stream.py --out "${targetImg}"` },
    },
  ];
  emitAssistant(msg1Id, toolBlocks, 'tool_use', toolUseUuid);
  transcriptAssistant(msg1Id, toolBlocks, 'tool_use', toolUseUuid);
  await sleep(120);

  const trUuid = crypto.randomUUID();
  const trContent = [{ type: 'tool_result', tool_use_id: toolId, is_error: false, content: `Saved image: ${targetImg}` }];
  out({
    type: 'user',
    session_id: sid,
    uuid: trUuid,
    parent_tool_use_id: null,
    message: { role: 'user', content: trContent },
  });
  append({
    parentUuid: lastUuid,
    type: 'user',
    isMeta: false,
    uuid: trUuid,
    timestamp: stamp(),
    message: { role: 'user', content: trContent },
    ...baseFields(),
  });
  lastUuid = trUuid;
  await sleep(120);

  // 2) 分片流式输出正文：故意把独立路径拆成多个碎片，测试流式末行防闪烁与定稿切换无重复探测
  const msg2Id = `msg_r343_txt_${crypto.randomBytes(3).toString('hex')}`;
  const textUuid = crypto.randomUUID();
  evt({ type: 'message_start', message: { id: msg2Id, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
  evt({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });

  const chunks = [
    '流式渲染已完成，结果见下方预览：\n\n',
    '![流式生成结果](./out/stream',
    '-gen.png)\n\n',
    '独立行渐进输出测试：\n',
    targetImg.slice(0, Math.floor(targetImg.length / 2)),
    targetImg.slice(Math.floor(targetImg.length / 2)),
    '\n\nR343_STREAM_FINAL_DONE',
  ];

  let body = '';
  for (const piece of chunks) {
    if (interruptRequested) break;
    body += piece;
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
    await sleep(110);
  }

  evt({ type: 'content_block_stop', index: 0 });
  const textContent = [{ type: 'text', text: body }];
  emitAssistant(msg2Id, textContent, 'end_turn', textUuid);
  transcriptAssistant(msg2Id, textContent, 'end_turn', textUuid);
  evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
  evt({ type: 'message_stop' });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: body, duration_ms: 400, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  if (uuid) lifecycle('completed', uuid);
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) {
  await runStreamRound({ content: printArg, uuid: null });
  process.exit(0);
}

const queue = [];
let running = false;
async function pump() {
  if (running) return;
  running = true;
  while (queue.length) await runStreamRound(queue.shift());
  running = false;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    const sub = msg.request?.subtype;
    if (sub === 'interrupt') interruptRequested = true;
    if (sub === 'initialize') {
      const initResp = {
        commands: [{ name: 'compact', description: 'Compact', builtin: true }],
        agents: [{ name: 'Explore', description: 'Explore' }],
        output_style: 'default',
        available_output_styles: ['default'],
        claude_code_version: VERSION,
        current_permission_mode: argOf('--permission-mode') || 'default',
        session_state: 'idle',
        capabilities: ['ui_surface_v1', 'msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
        work_in_flight: { background_tasks: 0, session_crons: 0, session_cron_list: [], busy: false },
        settings_applied: true,
        mcp_servers_applied: true,
      };
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: initResp } });
      return;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type !== 'user') return;
  const content = msg.message?.content ?? '';
  const uuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
  if (uuid && !TITLE_GEN) lifecycle('queued', uuid);
  queue.push({ content, uuid });
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
