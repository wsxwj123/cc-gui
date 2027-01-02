#!/usr/bin/env node
// r398-remote-tunnel-accel 离线假 claude CLI 桩（仅遵循外部 stream-json 公开协议，零内部源码依赖）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R398_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const PID_FILE = process.env.R398_PIDFILE || (CTL ? path.join(CTL, 'cli-pids.log') : '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function readJson(filePath, fallback = null) {
  if (!filePath) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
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
const VERSION = '2.1.358';
const USAGE = { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

if (!interactive) {
  const outFmt = argOf('--output-format') || '';
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      message: { id: `msg_${crypto.randomBytes(4).toString('hex')}`, type: 'message', role: 'assistant', model: curModel, stop_reason: 'end_turn', content: [{ type: 'text', text: 'R398_ONESHOT_OK' }], usage: USAGE },
    });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R398_ONESHOT_OK', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  } else {
    console.log('R398_ONESHOT_OK');
  }
  process.exit(0);
}

function encodeProjectHash(dirPath) {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* ignore */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
}

function transcriptFile() {
  return path.join(CONFIG_DIR, 'projects', encodeProjectHash(process.cwd()), `${sid}.jsonl`);
}

function appendTranscript(entry) {
  if (TITLE_GEN) return;
  const f = transcriptFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, `${JSON.stringify(entry)}\n`);
}

function readLastUuid(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const o = JSON.parse(lines[i]);
      if (o && o.uuid) return o.uuid;
    }
  } catch { /* ignore */ }
  return null;
}

function baseFields() {
  return { sessionId: sid, cwd: process.cwd(), version: VERSION, userType: 'external', isSidechain: false, gitBranch: '', timestamp: new Date().toISOString() };
}

function emitAssistantBlocks(blocks, { stopReason = 'end_turn', parentUuid = null, writeTranscript = true } = {}) {
  const uuid = crypto.randomUUID();
  const msg = {
    id: `msg_${uuid.slice(0, 8)}`,
    type: 'message',
    role: 'assistant',
    model: curModel,
    stop_reason: stopReason,
    content: blocks,
    usage: USAGE,
  };
  out({ type: 'assistant', session_id: sid, uuid, parent_tool_use_id: null, message: msg });
  if (writeTranscript) {
    appendTranscript({ ...baseFields(), type: 'assistant', uuid, parentUuid, message: msg });
  }
  return uuid;
}

function emitToolResult({ toolUseId, isError = false, result = 'OK', parentUuid = null }) {
  const trUuid = crypto.randomUUID();
  const content = [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError, content: result }];
  out({ type: 'user', session_id: sid, uuid: trUuid, message: { role: 'user', content } });
  appendTranscript({ ...baseFields(), type: 'user', uuid: trUuid, parentUuid, message: { role: 'user', content } });
  return trUuid;
}

const pendingHostReqs = new Map();
function askHost(request, timeoutMs = 45_000) {
  const reqId = `r398_${crypto.randomBytes(5).toString('hex')}`;
  out({ type: 'control_request', request_id: reqId, request });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHostReqs.delete(reqId);
      resolve(null);
    }, timeoutMs);
    pendingHostReqs.set(reqId, (resp) => {
      clearTimeout(timer);
      resolve(resp);
    });
  });
}

function loadTurnScript(text) {
  if (!CTL) return null;
  const m = /R398_SCRIPT:([A-Za-z0-9_.-]+)/.exec(String(text || ''));
  if (!m) return null;
  return readJson(path.join(CTL, 'scripts', `${m[1]}.json`), null);
}

let interrupted = false;
const queue = [];
let running = false;

async function runTurn(userText, incomingUuid) {
  if (TITLE_GEN) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    emitAssistantBlocks([{ type: 'text', text: 'R398 会话' }], { writeTranscript: false });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R398 会话', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
    return;
  }

  interrupted = false;
  const prevUuid = readLastUuid(transcriptFile());
  const userUuid = incomingUuid || crypto.randomUUID();
  appendTranscript({ ...baseFields(), type: 'user', uuid: userUuid, parentUuid: prevUuid, message: { role: 'user', content: userText } });

  const scriptObj = loadTurnScript(userText);
  const steps = Array.isArray(scriptObj) ? scriptObj : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : null);

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd: process.cwd(),
    model: curModel,
    tools: ['Bash', 'Read', 'Write', 'Edit', 'Agent'],
    mcp_servers: [],
    permissionMode: curMode,
    uuid: crypto.randomUUID(),
  });

  let lastText = '';
  let lastUuid = userUuid;

  if (steps) {
    for (const s of steps) {
      if (interrupted) break;
      if (s.touchFile && CTL) {
        try { fs.writeFileSync(path.join(CTL, s.touchFile), String(Date.now())); } catch { /* ignore */ }
      } else if (s.waitFile && CTL) {
        const target = path.join(CTL, s.waitFile);
        const deadline = Date.now() + (Number(s.timeoutMs) || 30_000);
        while (!interrupted && !fs.existsSync(target) && Date.now() < deadline) await sleep(35);
      } else if (s.sleep) {
        const end = Date.now() + Number(s.sleep);
        while (!interrupted && Date.now() < end) await sleep(35);
      } else if (s.askPermission) {
        const ap = s.askPermission;
        const toolUseId = ap.toolUseId || `toolu_r398_${crypto.randomBytes(4).toString('hex')}`;
        const toolName = ap.toolName || 'Bash';
        const input = ap.input || { command: 'echo r398' };
        lastUuid = emitAssistantBlocks([{ type: 'tool_use', id: toolUseId, name: toolName, input }], { stopReason: 'tool_use', parentUuid: lastUuid });
        const resp = await askHost({
          subtype: 'can_use_tool',
          tool_name: toolName,
          input,
          tool_use_id: toolUseId,
          permission_suggestions: [],
        }, Number(ap.timeoutMs) || 30_000);
        const allowed = resp?.behavior === 'allow' || resp?.response?.behavior === 'allow';
        lastUuid = emitToolResult({
          toolUseId,
          isError: !allowed,
          result: allowed ? (ap.allowResult || 'ALLOWED') : (ap.denyResult || 'DENIED'),
          parentUuid: lastUuid,
        });
      } else if (typeof s.say === 'string') {
        lastText = s.say;
        lastUuid = emitAssistantBlocks([{ type: 'text', text: lastText }], { parentUuid: lastUuid });
      }
    }
  } else {
    lastText = `R398_REPLY sid=${sid}`;
    lastUuid = emitAssistantBlocks([{ type: 'text', text: lastText }], { parentUuid: lastUuid });
  }

  out({
    type: 'result',
    subtype: interrupted ? 'interrupted' : 'success',
    is_error: false,
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: lastText,
    duration_ms: 20,
    num_turns: 1,
    total_cost_usd: 0,
    usage: USAGE,
  });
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

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.type === 'control_request') {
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
          },
        },
      });
    } else if (req.subtype === 'interrupt') {
      interrupted = true;
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    } else if (req.subtype === 'set_permission_mode') {
      curMode = req.mode || curMode;
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: curMode } } });
    } else {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    }
    return;
  }

  if (msg.type === 'control_response') {
    const reqId = msg.response?.request_id || msg.request_id;
    const cb = reqId ? pendingHostReqs.get(reqId) : null;
    if (cb) {
      pendingHostReqs.delete(reqId);
      cb(msg.response);
    }
    return;
  }

  if (msg.type === 'user') {
    const content = msg.message?.content;
    const text = typeof content === 'string'
      ? content
      : (Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '');
    queue.push({ text, uuid: msg.uuid || crypto.randomUUID() });
    pump();
  }
});

rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
