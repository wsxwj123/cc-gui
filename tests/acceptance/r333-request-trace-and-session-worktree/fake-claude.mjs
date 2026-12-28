#!/usr/bin/env node
// r333 黑盒验收用假 claude CLI：
// 1. 复用 tests/acceptance/fake-workspace-trust.mjs 应答 `claude workspace-trust --json`
// 2. 响应 `--version` / `--help`
// 3. 在 stream-json 会话中：
//    - 若用户输入包含 `R333_HOLD`，保持活跃运行直到收到 interrupt 控制请求或 SIGTERM/SIGINT（用于验证活跃进程占用拦截）
//    - 否则立即流式回复 `R333_FAKE_REPLY` 并按标准路径写入会话 JSONL（用于 UI 一键派生 Worktree 新建会话验证）
import '../fake-workspace-trust.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const argOf = (flag) => {
  const idx = argv.indexOf(flag);
  if (idx >= 0) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq === undefined ? undefined : eq.slice(flag.length + 1);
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
let cwd = process.cwd();
try { cwd = fs.realpathSync.native(cwd); } catch { /* 保留原路径 */ }
const IS_TITLE_GEN = /cgui-title/.test(cwd);

function projectHashOf(realPath) {
  const s = process.platform === 'darwin' ? realPath.normalize('NFC') : realPath;
  const c = s.replace(/[^a-zA-Z0-9]/g, '-');
  if (c.length <= 200) return c;
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return `${c.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

const projDir = path.join(process.env.HOME || '.', '.claude', 'projects', projectHashOf(cwd));
const transcriptPath = path.join(projDir, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const USAGE = { input_tokens: 60, output_tokens: 18, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const stamp = () => new Date().toISOString();
const baseFields = () => ({
  isSidechain: false,
  userType: 'external',
  entrypoint: 'sdk-cli',
  cwd,
  sessionId: sid,
  version: '2.1.358',
  gitBranch: '',
});
const emitStreamEvent = (event) => out({
  type: 'stream_event',
  event,
  session_id: sid,
  parent_tool_use_id: null,
  uuid: crypto.randomUUID(),
});

function appendTranscript(entry, summaryText) {
  if (IS_TITLE_GEN) return;
  try {
    fs.mkdirSync(projDir, { recursive: true });
    if (!fs.existsSync(transcriptPath)) {
      fs.appendFileSync(transcriptPath, `${JSON.stringify({
        type: 'summary',
        summary: summaryText || 'R333 会话',
        leafUuid: crypto.randomUUID(),
      })}\n`);
    }
    fs.appendFileSync(transcriptPath, `${JSON.stringify(entry)}\n`);
  } catch { /* 忽略写盘错误 */ }
}

let lastUuid = null;
try {
  for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj.uuid === 'string' && obj.uuid) lastUuid = obj.uuid;
    } catch { /* 跳过 */ }
  }
} catch { /* 新会话 */ }

let releaseHold = null;

async function runRound(text, uuid) {
  const userUuid = uuid || crypto.randomUUID();
  appendTranscript({
    parentUuid: lastUuid,
    isSidechain: false,
    promptId: crypto.randomUUID(),
    type: 'user',
    message: { role: 'user', content: text },
    uuid: userUuid,
    timestamp: stamp(),
    permissionMode: 'default',
    userType: 'external',
    entrypoint: 'sdk-cli',
    cwd,
    sessionId: sid,
    version: '2.1.358',
    gitBranch: '',
  }, text.slice(0, 60));
  lastUuid = userUuid;

  if (IS_TITLE_GEN) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: `r333_title_${crypto.randomBytes(3).toString('hex')}`,
        role: 'assistant',
        model: MODEL,
        type: 'message',
        content: [{ type: 'text', text: 'R333 标题' }],
        stop_reason: 'end_turn',
        usage: USAGE,
      },
    });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R333 标题', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
    return;
  }

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd,
    model: MODEL,
    tools: [],
    mcp_servers: [],
    permissionMode: 'default',
    capabilities: ['interrupt_cancel_queued_v1'],
    uuid: crypto.randomUUID(),
  });

  const msgId = `r333_fake_${crypto.randomUUID()}`;
  const textUuid = crypto.randomUUID();
  emitStreamEvent({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
  emitStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });

  if (text.includes('R333_HOLD')) {
    emitStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'R333_HOLDING ' } });
    const releaseFile = process.env.R333_HOLD_RELEASE_FILE || '';
    await new Promise((resolve) => {
      let poll = null;
      const done = () => {
        clearTimeout(timer);
        if (poll) clearInterval(poll);
        releaseHold = null;
        resolve();
      };
      const timer = setTimeout(done, 45_000);
      if (releaseFile) {
        poll = setInterval(() => {
          if (fs.existsSync(releaseFile)) done();
        }, 80);
      }
      releaseHold = done;
    });
  }

  const reply = `R333_FAKE_REPLY: ${text.slice(0, 40)}`;
  emitStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } });
  emitStreamEvent({ type: 'content_block_stop', index: 0 });
  const content = [{ type: 'text', text: reply }];
  out({
    type: 'assistant',
    session_id: sid,
    uuid: textUuid,
    parent_tool_use_id: null,
    message: { id: msgId, role: 'assistant', model: MODEL, type: 'message', content, stop_reason: 'end_turn', usage: USAGE },
  });
  appendTranscript({
    parentUuid: lastUuid,
    message: { model: MODEL, id: msgId, type: 'message', role: 'assistant', content, stop_reason: 'end_turn', stop_sequence: null, usage: USAGE },
    requestId: `req_${msgId}`,
    type: 'assistant',
    uuid: textUuid,
    timestamp: stamp(),
    ...baseFields(),
  });
  lastUuid = textUuid;
  emitStreamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
  emitStreamEvent({ type: 'message_stop' });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: reply, duration_ms: 40, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) {
  await runRound(printArg, null);
  process.exit(0);
}

const queue = [];
let running = false;
async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const item = queue.shift();
    await runRound(item.text, item.uuid);
  }
  running = false;
}
const textOf = (c) => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('') : ''));

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    const req = msg.request || {};
    const reply = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
    if (req.subtype === 'interrupt' && releaseHold) releaseHold();
    if (req.subtype === 'cancel_async_message') { reply({ cancelled: false }); return; }
    reply({});
    return;
  }
  if (msg.type !== 'user') return;
  queue.push({ text: textOf(msg.message && msg.message.content), uuid: typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null });
  void pump();
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
