#!/usr/bin/env node
// r302-sidebar-pin-filter 纯黑盒假 claude CLI（仅通过标准 stream-json / workspace-trust 外部协议交互）
// 支持：
//   [[r302:ok:<tag>]]          立刻回复并结束（用于自动化会话产出等）
//   [[r302:hold:<gate>]]       停在运行态等待 <ctl>/release-<gate>（用于运行中会话 / 进程绿点）
//   [[r302:perm:<gate>]]       先吐一段文字后发 can_use_tool 请求授权，等待宿主响应后再结束（用于待审批授权）
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const argv = process.argv.slice(2);
const argOf = (name) => {
  const idx = argv.indexOf(name);
  if (idx >= 0) return argv[idx + 1];
  const prefix = `${name}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit === undefined ? undefined : hit.slice(prefix.length);
};

let realCwd = process.cwd();
try { realCwd = fs.realpathSync(realCwd); } catch { /* 忽略 */ }

const VERSION_STR = '99.0.0 (Claude Code)';
const VERSION_NUM = '99.0.0';

if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write(`${VERSION_STR}\n`);
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: claude [options]\n');
  process.exit(0);
}

if (argv[0] === 'workspace-trust') {
  let projects = {};
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(process.env.HOME || '.', '.claude.json'), 'utf8'));
    if (obj && typeof obj.projects === 'object' && obj.projects) projects = obj.projects;
  } catch { /* 忽略 */ }
  let trusted = false;
  for (let d = realCwd; ; d = path.dirname(d)) {
    if (projects[d] && projects[d].hasTrustDialogAccepted === true) {
      trusted = true;
      break;
    }
    if (path.dirname(d) === d) break;
  }
  process.stdout.write(`${JSON.stringify({
    trusted,
    directory: realCwd,
    sandbox_limits_files: false,
    may_renew_sign_in: true,
    logout_may_start: true,
  })}\n`);
  process.exit(0);
}

const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const curModel = argOf('--model') || 'claude-sonnet-4-6';
const permMode = argOf('--permission-mode') || 'default';
const persist = !argv.includes('--no-session-persistence') && !/cgui-title/.test(realCwd);

const encodeProjectDir = (p) => p.replace(/[^a-zA-Z0-9-]/g, '-');
const projDir = path.join(process.env.HOME || '.', '.claude', 'projects', encodeProjectDir(realCwd));
const transcript = path.join(projDir, `${sid}.jsonl`);

const uid = () => crypto.randomUUID();
const stamp = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const out = (obj) => {
  try { process.stdout.write(`${JSON.stringify(obj)}\n`); } catch { /* 管道断开 */ }
};

let lastUuid = null;
try {
  for (const line of fs.readFileSync(transcript, 'utf8').split('\n')) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj.uuid === 'string' && obj.uuid) lastUuid = obj.uuid;
    } catch { /* 跳过 */ }
  }
} catch { /* 新会话 */ }

function append(record) {
  if (!persist) return;
  try {
    fs.mkdirSync(projDir, { recursive: true });
    fs.appendFileSync(transcript, `${JSON.stringify(record)}\n`);
  } catch { /* 忽略 */ }
}

const baseFields = () => ({
  isSidechain: false,
  userType: 'external',
  entrypoint: 'sdk-ts',
  cwd: realCwd,
  sessionId: sid,
  version: VERSION_NUM,
  gitBranch: '',
});

const pendingControl = new Map();
function askHost(request, timeoutMs = 60_000) {
  const id = `r302req_${crypto.randomBytes(5).toString('hex')}`;
  out({ type: 'control_request', request_id: id, request });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingControl.delete(id);
      resolve({ timeout: true });
    }, timeoutMs);
    pendingControl.set(id, (resp) => {
      clearTimeout(timer);
      resolve(resp);
    });
  });
}

let interrupted = false;
let interruptResolvers = [];
function triggerInterrupt() {
  interrupted = true;
  const list = interruptResolvers;
  interruptResolvers = [];
  for (const fn of list) fn();
}

process.on('SIGTERM', () => {
  triggerInterrupt();
  setTimeout(() => process.exit(143), 100).unref();
});

async function waitGate(gateName, maxWaitMs = 90_000) {
  const readyFile = path.join(CTL, `entered-${gateName}`);
  const releaseFile = path.join(CTL, `release-${gateName}`);
  try {
    fs.mkdirSync(CTL, { recursive: true });
    fs.writeFileSync(readyFile, JSON.stringify({ pid: process.pid, sid, cwd: realCwd, ts: Date.now() }));
  } catch { /* 忽略 */ }
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (interrupted) return 'interrupted';
    if (fs.existsSync(releaseFile)) return 'released';
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 60);
      interruptResolvers.push(() => { clearTimeout(t); resolve(); });
    });
  }
  return 'timeout';
}

function writeAndEmitTurn(userText, replyText, { isError = false, errors = [] } = {}) {
  const userUuid = uid();
  if (lastUuid === null && !argOf('--resume')) {
    append({ type: 'summary', summary: userText.slice(0, 60) || 'R302 Session', leafUuid: userUuid });
  }
  append({
    ...baseFields(),
    parentUuid: lastUuid,
    type: 'user',
    isMeta: false,
    uuid: userUuid,
    timestamp: stamp(),
    permissionMode: permMode,
    message: { role: 'user', content: userText },
  });
  lastUuid = userUuid;

  const msgId = `msg_${crypto.randomBytes(6).toString('hex')}`;
  const usage = { input_tokens: 16, output_tokens: Math.max(8, Math.ceil(replyText.length / 2)), cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  if (!isError) {
    out({
      type: 'stream_event',
      session_id: sid,
      uuid: uid(),
      event: { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, usage: { input_tokens: 16, output_tokens: 1 } } },
    });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } } });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_stop', index: 0 } });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output_tokens } } });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'message_stop' } });

    const asstUuid = uid();
    const message = {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: curModel,
      content: [{ type: 'text', text: replyText }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage,
    };
    out({ type: 'assistant', session_id: sid, uuid: asstUuid, parent_tool_use_id: null, message });
    append({
      ...baseFields(),
      parentUuid: lastUuid,
      type: 'assistant',
      uuid: asstUuid,
      timestamp: stamp(),
      requestId: `req_${msgId}`,
      message,
    });
    lastUuid = asstUuid;

    const durUuid = uid();
    append({ ...baseFields(), parentUuid: lastUuid, type: 'system', subtype: 'turn_duration', durationMs: 60, isMeta: false, uuid: durUuid, timestamp: stamp() });
    lastUuid = durUuid;
    append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });

    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sid,
      uuid: uid(),
      result: replyText,
      duration_ms: 60,
      num_turns: 1,
      total_cost_usd: 0,
      usage,
    });
  } else {
    out({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      stop_reason: 'end_turn',
      session_id: sid,
      uuid: uid(),
      result: replyText || '',
      duration_ms: 60,
      num_turns: 1,
      total_cost_usd: 0,
      usage,
      errors: errors.length ? errors : ['R302_SIMULATED_ERROR'],
    });
  }
}

async function handleTurn(userText) {
  interrupted = false;

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd: realCwd,
    model: curModel,
    tools: ['Read', 'Write', 'Bash'],
    mcp_servers: [],
    permissionMode: permMode,
    claude_code_version: VERSION_NUM,
    uuid: uid(),
  });

  if (/cgui-title/.test(realCwd)) {
    writeAndEmitTurn(userText, 'R302 自动标题');
    return;
  }

  const m = /\[\[r302:([^\]]+)\]\]/.exec(userText);
  const spec = m ? m[1] : 'ok:default';
  const parts = spec.split(':');
  const cmd = parts[0];

  if (cmd === 'hold') {
    const gate = parts[1] || 'default';
    const userUuid = uid();
    append({
      ...baseFields(),
      parentUuid: lastUuid,
      type: 'user',
      isMeta: false,
      uuid: userUuid,
      timestamp: stamp(),
      permissionMode: permMode,
      message: { role: 'user', content: userText },
    });
    lastUuid = userUuid;

    const msgId = `msg_${crypto.randomBytes(6).toString('hex')}`;
    out({
      type: 'stream_event',
      session_id: sid,
      uuid: uid(),
      event: { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } },
    });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `R302-HOLD-START:${gate} ` } } });
    const outcome = await waitGate(gate);
    if (outcome === 'interrupted') {
      out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_stop', index: 0 } });
      out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'message_stop' } });
      out({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        stop_reason: 'end_turn',
        session_id: sid,
        uuid: uid(),
        result: '',
        duration_ms: 60,
        num_turns: 1,
        total_cost_usd: 0,
        usage: { input_tokens: 10, output_tokens: 5 },
        errors: ['Request interrupted by user'],
      });
      return;
    }
    const finalText = `R302-HOLD-START:${gate} R302-HOLD-DONE:${gate}`;
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `R302-HOLD-DONE:${gate}` } } });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_stop', index: 0 } });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } } });
    out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'message_stop' } });

    const asstUuid = uid();
    const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const message = {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: curModel,
      content: [{ type: 'text', text: finalText }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage,
    };
    out({ type: 'assistant', session_id: sid, uuid: asstUuid, parent_tool_use_id: null, message });
    append({ ...baseFields(), parentUuid: lastUuid, type: 'assistant', uuid: asstUuid, timestamp: stamp(), requestId: `req_${msgId}`, message });
    lastUuid = asstUuid;
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: finalText, duration_ms: 80, num_turns: 1, total_cost_usd: 0, usage });
    return;
  }

  if (cmd === 'perm') {
    const gate = parts[1] || 'perm';
    const readyFile = path.join(CTL, `entered-${gate}`);
    try {
      fs.mkdirSync(CTL, { recursive: true });
      fs.writeFileSync(readyFile, JSON.stringify({ pid: process.pid, sid, cwd: realCwd, ts: Date.now() }));
    } catch { /* 忽略 */ }
    const resp = await askHost({
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      input: { command: `echo r302-perm-${gate}` },
      tool_use_id: `toolu_r302_${crypto.randomBytes(4).toString('hex')}`,
      permission_suggestions: [],
    }, 60_000);
    const behavior = resp?.response?.behavior || resp?.behavior || 'deny';
    writeAndEmitTurn(userText, `R302-PERM-DONE:${gate}:${behavior}`);
    return;
  }

  const marker = parts[1] || 'default';
  await sleep(30);
  writeAndEmitTurn(userText, `R302-OK:${marker}`);
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg !== undefined && !argv.includes('--input-format')) {
  await handleTurn(printArg);
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin });
const queue = [];
let pumping = false;

async function pump() {
  if (pumping) return;
  pumping = true;
  while (queue.length > 0) {
    const next = queue.shift();
    await handleTurn(next);
  }
  pumping = false;
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') {
    const id = msg.response && msg.response.request_id;
    const fn = id && pendingControl.get(id);
    if (fn) {
      pendingControl.delete(id);
      fn(msg.response);
    }
    return;
  }
  if (msg.type === 'control_request') {
    const sub = String(msg.request?.subtype || '');
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    if (/interrupt|stop|cancel/i.test(sub)) {
      triggerInterrupt();
    }
    return;
  }
  if (msg.type === 'user') {
    const c = msg.message && msg.message.content;
    const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('') : '');
    queue.push(text);
    void pump();
  }
});

await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
