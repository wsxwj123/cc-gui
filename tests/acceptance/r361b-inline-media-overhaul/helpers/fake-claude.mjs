#!/usr/bin/env node
// r361b-inline-media-overhaul 离线假 claude CLI 桩（仅遵循外部 stream-json 公开协议，零源码导入）
// 支持：
//   - toolBegin / toolEnd（测试工具执行中未返回时不提前发无效探测）
//   - toolCall（自动完成 tool_use -> 可选实时写盘 -> tool_result）
//   - writePng（在指定步骤真实写入合法 PNG 文件，支持流式期先缺失后就绪的瞬态恢复验证）
//   - thinking / sayStream / say / touchFile / waitFile / sleep
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';

const argv = process.argv.slice(2);
const CTL = process.env.R361B_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const PID_FILE = process.env.R361B_PIDFILE || (CTL ? path.join(CTL, 'cli-pids.log') : '');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function readJson(filePath, fallback = null) {
  if (!filePath) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function appendLog(obj) {
  if (!LOG_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...obj })}\n`);
  } catch { /* ignore */ }
}

function recordPid(label, pid) {
  if (!PID_FILE || !pid) return;
  try { fs.appendFileSync(PID_FILE, `${label} ${pid}\n`); } catch { /* ignore */ }
}

function argOf(flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] !== undefined) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function makeSolidPng(width = 64, height = 48, rgb = [0x25, 0x63, 0xeb]) {
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0, 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(height * rowLen);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowLen;
    raw[off] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[off + 1 + x * 3] = rgb[0] & 0xff;
      raw[off + 2 + x * 3] = rgb[1] & 0xff;
      raw[off + 3 + x * 3] = rgb[2] & 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function writeDiskSpec(spec) {
  if (!spec || !spec.path) return;
  fs.mkdirSync(path.dirname(spec.path), { recursive: true });
  if (typeof spec.base64 === 'string') {
    fs.writeFileSync(spec.path, Buffer.from(spec.base64, 'base64'));
  } else if (typeof spec.text === 'string') {
    fs.writeFileSync(spec.path, spec.text, 'utf8');
  } else {
    fs.writeFileSync(spec.path, makeSolidPng(spec.width || 64, spec.height || 48, spec.rgb || [0x10, 0xb9, 0x81]));
  }
}

recordPid('fake-claude', process.pid);

if (argv[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* ignore */ }
  const cj = readJson(path.join(HOME, '.claude.json'), {});
  const projects = (cj && typeof cj.projects === 'object' && cj.projects) || {};
  let trusted = false;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (projects[d] && projects[d].hasTrustDialogAccepted === true) { trusted = true; break; }
    const up = path.dirname(d);
    if (up === d) break;
  }
  out({ trusted, directory: cwd, sandbox_limits_files: false, may_renew_sign_in: true, logout_may_start: true });
  process.exit(0);
}

if (argv.includes('--version') || argv.includes('-v')) {
  console.log('2.1.358 (Claude Code)');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}
if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argOf('--input-format')) {
  process.exit(0);
}

const hasPrintFlag = argv.includes('-p') || argv.includes('--print') || argv.some((a) => a.startsWith('-p=') || a.startsWith('--print='));
const interactive = Boolean(argOf('--input-format')) || !hasPrintFlag;
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const TITLE_GEN = /cgui-title/.test(process.cwd());
let curMode = argOf('--permission-mode') || 'default';
let curModel = argOf('--model') || 'claude-sonnet-4-6';
let curEffort = argOf('--effort') || 'medium';
const VERSION = '2.1.358';
const USAGE = { input_tokens: 140, output_tokens: 60, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 };

if (!interactive) {
  let stdinText = '';
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) stdinText += chunk.toString('utf8');
  }
  const replyText = 'R361B_ONESHOT_OK';
  const outFmt = argOf('--output-format') || '';
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: { id: `msg_r361b_p_${crypto.randomBytes(3).toString('hex')}`, type: 'message', role: 'assistant', model: curModel, content: [{ type: 'text', text: replyText }], stop_reason: 'end_turn', usage: USAGE },
    });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: replyText, duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  } else {
    process.stdout.write(`${replyText}\n`);
  }
  process.exit(0);
}

function projectHashOf(cwdPath) {
  let real = cwdPath;
  try { real = fs.realpathSync(cwdPath); } catch { /* ignore */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
}

function transcriptFile() {
  const dir = path.join(CONFIG_DIR, 'projects', projectHashOf(process.cwd()));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${sid}.jsonl`);
}

function readLastUuid(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj.uuid === 'string') return obj.uuid;
    }
  } catch { /* ignore */ }
  return null;
}

function appendTranscript(entry) {
  if (TITLE_GEN) return;
  try { fs.appendFileSync(transcriptFile(), `${JSON.stringify(entry)}\n`); } catch { /* ignore */ }
}

function baseFields() {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* ignore */ }
  return {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'sdk-ts',
    cwd,
    sessionId: sid,
    version: VERSION,
    gitBranch: '',
    timestamp: new Date().toISOString(),
  };
}

function emitAssistantBlocks(content, { stopReason = 'end_turn', parentUuid = null, writeTranscript = true } = {}) {
  const msgUuid = crypto.randomUUID();
  const message = {
    id: `msg_r361b_${crypto.randomBytes(4).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: USAGE,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  if (writeTranscript) {
    appendTranscript({
      ...baseFields(),
      type: 'assistant',
      uuid: msgUuid,
      parentUuid: parentUuid || readLastUuid(transcriptFile()),
      effort: curEffort,
      message,
    });
  }
  return msgUuid;
}

function emitToolResult({ toolUseId, isError = false, result = 'OK', parentUuid = null }) {
  const trUuid = crypto.randomUUID();
  const content = [{ type: 'tool_result', tool_use_id: toolUseId, is_error: Boolean(isError), content: result }];
  out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content } });
  appendTranscript({
    ...baseFields(),
    type: 'user',
    uuid: trUuid,
    parentUuid: parentUuid || readLastUuid(transcriptFile()),
    message: { role: 'user', content },
  });
  return trUuid;
}

function emitStreamEvent(event) {
  out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID() });
}

function emitLifecycle(uuid, state) {
  if (!uuid || TITLE_GEN) return;
  out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: crypto.randomUUID(), session_id: sid });
}

function loadTurnScript(text) {
  if (!CTL) return null;
  const m = /R361B_SCRIPT:([A-Za-z0-9_.-]+)/.exec(String(text || ''));
  if (!m) return null;
  return readJson(path.join(CTL, 'scripts', `${m[1]}.json`), null);
}

let interrupted = false;
let turnCounter = 0;
const queue = [];
let running = false;

async function runTurn(userText, incomingUuid) {
  if (TITLE_GEN) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    emitAssistantBlocks([{ type: 'text', text: 'R361B 流式会话' }], { writeTranscript: false });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R361B 流式会话', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
    return;
  }

  interrupted = false;
  turnCounter += 1;
  emitLifecycle(incomingUuid, 'started');

  const prevUuid = readLastUuid(transcriptFile());
  const userUuid = incomingUuid || crypto.randomUUID();
  appendTranscript({
    ...baseFields(),
    type: 'user',
    uuid: userUuid,
    parentUuid: prevUuid,
    message: { role: 'user', content: userText },
  });

  const scriptObj = loadTurnScript(userText);
  const steps = Array.isArray(scriptObj)
    ? scriptObj
    : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : null);

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd: process.cwd(),
    model: curModel,
    tools: ['Bash', 'Read', 'Write', 'Edit', 'SendUserFile', 'Agent'],
    mcp_servers: [],
    permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
    uuid: crypto.randomUUID(),
  });

  appendLog({ kind: 'turn_start', sid, turn: turnCounter, text: String(userText).slice(0, 200) });

  let lastText = '';
  let lastUuid = userUuid;

  if (steps) {
    for (const s of steps) {
      if (interrupted) break;
      if (s.touchFile && CTL) {
        try { fs.writeFileSync(path.join(CTL, s.touchFile), JSON.stringify({ pid: process.pid, sid, turn: turnCounter })); } catch { /* ignore */ }
      } else if (s.waitFile && CTL) {
        const target = path.join(CTL, s.waitFile);
        const deadline = Date.now() + (Number(s.timeoutMs) || 45_000);
        while (!interrupted && !fs.existsSync(target) && Date.now() < deadline) await sleep(35);
      } else if (s.sleep) {
        const end = Date.now() + Number(s.sleep);
        while (!interrupted && Date.now() < end) await sleep(35);
      } else if (s.writePng) {
        writeDiskSpec(s.writePng);
      } else if (typeof s.thinking === 'string') {
        lastUuid = emitAssistantBlocks([{ type: 'thinking', thinking: s.thinking }], { stopReason: 'tool_use', parentUuid: lastUuid });
      } else if (s.toolBegin) {
        const tb = s.toolBegin;
        const toolId = tb.id || `toolu_r361b_${crypto.randomBytes(4).toString('hex')}`;
        lastUuid = emitAssistantBlocks(
          [{ type: 'tool_use', id: toolId, name: tb.name || 'Write', input: tb.input || {} }],
          { stopReason: 'tool_use', parentUuid: lastUuid },
        );
      } else if (s.toolEnd) {
        const te = s.toolEnd;
        if (te.writePng) writeDiskSpec(te.writePng);
        lastUuid = emitToolResult({
          toolUseId: te.id,
          isError: Boolean(te.isError),
          result: te.result ?? 'OK',
          parentUuid: lastUuid,
        });
      } else if (s.toolCall) {
        const tc = s.toolCall;
        const toolId = tc.id || `toolu_r361b_${crypto.randomBytes(4).toString('hex')}`;
        lastUuid = emitAssistantBlocks(
          [{ type: 'tool_use', id: toolId, name: tc.name || 'Write', input: tc.input || {} }],
          { stopReason: 'tool_use', parentUuid: lastUuid },
        );
        if (tc.delayBeforeResultMs) await sleep(tc.delayBeforeResultMs);
        if (tc.writePng) writeDiskSpec(tc.writePng);
        lastUuid = emitToolResult({
          toolUseId: toolId,
          isError: Boolean(tc.isError),
          result: tc.result ?? 'OK',
          parentUuid: lastUuid,
        });
      } else if (s.sayStream && Array.isArray(s.sayStream.chunks)) {
        const msgId = `msg_r361b_stream_${crypto.randomBytes(3).toString('hex')}`;
        emitStreamEvent({
          type: 'message_start',
          message: { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, stop_sequence: null, usage: USAGE },
        });
        emitStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        let body = '';
        for (const piece of s.sayStream.chunks) {
          if (interrupted) break;
          body += piece;
          emitStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
          if (s.sayStream.intervalMs) await sleep(s.sayStream.intervalMs);
        }
        emitStreamEvent({ type: 'content_block_stop', index: 0 });
        lastText = body;
        lastUuid = emitAssistantBlocks([{ type: 'text', text: body }], { parentUuid: lastUuid });
        emitStreamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
        emitStreamEvent({ type: 'message_stop' });
      } else if (typeof s.say === 'string') {
        lastText = s.say.replace(/\{\{SID\}\}/g, sid);
        lastUuid = emitAssistantBlocks([{ type: 'text', text: lastText }], { parentUuid: lastUuid });
      }
    }
  } else {
    lastText = `R361B_REPLY sid=${sid} msg=${String(userText).slice(0, 100)}`;
    lastUuid = emitAssistantBlocks([{ type: 'text', text: lastText }], { parentUuid: lastUuid });
  }

  out({
    type: 'result',
    subtype: interrupted ? 'interrupted' : 'success',
    is_error: false,
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: lastText,
    duration_ms: 40,
    num_turns: 1,
    total_cost_usd: 0.001,
    usage: USAGE,
  });
  emitLifecycle(incomingUuid, interrupted ? 'cancelled' : 'completed');
  appendLog({ kind: 'turn_done', sid, turn: turnCounter, interrupted });
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length > 0) {
      const item = queue.shift();
      await runTurn(item.text, item.uuid);
    }
  } finally {
    running = false;
  }
}

function handleControlRequest(msg) {
  const req = msg.request || {};
  if (req.subtype === 'initialize') {
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          commands: [],
          output_style: 'default',
          available_output_styles: ['default'],
          claude_code_version: VERSION,
          current_permission_mode: curMode,
          session_state: 'idle',
          capabilities: ['ui_surface_v1', 'msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
          work_in_flight: { background_tasks: 0, session_crons: 0, session_cron_list: [], busy: false },
          settings_applied: true,
          mcp_servers_applied: true,
        },
      },
    });
    return;
  }
  if (req.subtype === 'set_permission_mode') {
    if (typeof req.mode === 'string' && req.mode) curMode = req.mode;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: curMode, permission_mode: curMode } } });
    return;
  }
  if (req.subtype === 'set_model') {
    if (typeof req.model === 'string' && req.model) curModel = req.model;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { model: curModel } } });
    return;
  }
  if (req.subtype === 'apply_flag_settings') {
    if (req.settings && typeof req.settings.effortLevel === 'string') curEffort = req.settings.effortLevel;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (req.subtype === 'interrupt') {
    interrupted = true;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') return handleControlRequest(msg);
  if (msg.type === 'control_response') return;
  if (msg.type === 'user') {
    const content = msg.message && msg.message.content;
    const text = typeof content === 'string'
      ? content
      : (Array.isArray(content) ? content.map((b) => (b && b.text) || '').join('') : '');
    const msgUuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
    emitLifecycle(msgUuid, 'queued');
    queue.push({ text, uuid: msgUuid });
    void pump();
  }
});
rl.on('close', () => process.exit(0));
