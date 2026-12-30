#!/usr/bin/env node
// r364-session-lru-and-full-scrubber 离线假 claude CLI 桩（仅遵循外部 stream-json 公开协议，零源码导入）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R364_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const PID_FILE = process.env.R364_PIDFILE || (CTL ? path.join(CTL, 'cli-pids.log') : '');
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
  const replyText = 'R364_ONESHOT_OK';
  const outFmt = argOf('--output-format') || '';
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: { id: `msg_r364_p_${crypto.randomBytes(3).toString('hex')}`, type: 'message', role: 'assistant', model: curModel, content: [{ type: 'text', text: replyText }], stop_reason: 'end_turn', usage: USAGE },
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
    id: `msg_r364_${crypto.randomBytes(4).toString('hex')}`,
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

function emitStreamEvent(event) {
  out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID() });
}

function emitLifecycle(uuid, state) {
  if (!uuid || TITLE_GEN) return;
  out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: crypto.randomUUID(), session_id: sid });
}

function loadTurnScript(text) {
  if (!CTL) return null;
  const m = /R364_SCRIPT:([A-Za-z0-9_.-]+)/.exec(String(text || ''));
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
    emitAssistantBlocks([{ type: 'text', text: 'R364 会话标题' }], { writeTranscript: false });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R364 会话标题', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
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
    tools: ['Bash', 'Read', 'Write', 'Edit'],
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
      } else if (s.sayStream && Array.isArray(s.sayStream.chunks)) {
        const msgId = `msg_r364_stream_${crypto.randomBytes(3).toString('hex')}`;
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
    lastText = `R364_REPLY sid=${sid} msg=${String(userText).slice(0, 120)}`;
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
