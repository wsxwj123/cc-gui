#!/usr/bin/env node
// r373-fork-worktree-choice 纯黑盒验收假 Claude CLI 桩
// 遵循 Claude Code stream-json 公开协议，零项目内部模块导入：
// - 支持 workspace-trust（严格读取隔离 HOME/.claude.json 信任树）
// - 支持 --version / --help / 非交互子命令
// - 支持交互 stream-json：
//   - 若用户输入包含 R373_HOLD，保持运行直到收到 interrupt 控制请求、release 文件出现或 SIGTERM
//   - 否则立即回复 R373_FAKE_REPLY:<cwd>:<sid> 并记录调用参数（含 --resume / --session-id / cwd）到 <R373_CTL_DIR>/cli.jsonl
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R373_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const RELEASE_FILE = process.env.R373_HOLD_RELEASE_FILE || '';
const PID_FILE = process.env.R373_PIDFILE || '';

const out = (obj) => {
  try { process.stdout.write(`${JSON.stringify(obj)}\n`); } catch { /* 管道断开 */ }
};

function appendLog(obj) {
  if (!LOG_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...obj })}\n`);
  } catch { /* 忽略 */ }
}

function readJson(filePath, fallback = null) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function argOf(flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] !== undefined) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

function realCwdOf(p = process.cwd()) {
  try { return fs.realpathSync(p); } catch { return p; }
}

function projectHashOf(realPath) {
  const s = process.platform === 'darwin' ? realPath.normalize('NFC') : realPath;
  const c = s.replace(/[^a-zA-Z0-9]/g, '-');
  if (c.length <= 200) return c;
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return `${c.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

if (PID_FILE) {
  try { fs.appendFileSync(PID_FILE, `fake-claude-r373 ${process.pid}\n`); } catch { /* 忽略 */ }
}

const cwd = realCwdOf();
const isTitleGen = /cgui-title/.test(cwd);

// 1. workspace-trust（严格基于 ~/.claude.json 信任树）
if (argv[0] === 'workspace-trust') {
  const cj = readJson(path.join(HOME, '.claude.json'), {}) || {};
  const projects = (cj && typeof cj.projects === 'object' && cj.projects) || {};
  let trusted = false;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (projects[d] && projects[d].hasTrustDialogAccepted === true) {
      trusted = true;
      break;
    }
    const up = path.dirname(d);
    if (up === d) break;
  }
  out({
    trusted,
    directory: cwd,
    sandbox_limits_files: false,
    may_renew_sign_in: true,
    logout_may_start: true,
  });
  process.exit(0);
}

// 2. --version / --help
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('2.1.358 (Claude Code)\n');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: claude [options]\n');
  process.exit(0);
}

// 3. 非交互子命令
if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  appendLog({ kind: 'subcmd', argv, cwd });
  process.exit(0);
}

const resumeSid = argOf('--resume');
const sid = argOf('--session-id') || resumeSid || crypto.randomUUID();
const MODEL = argOf('--model') || 'claude-sonnet-4-6';
let curMode = argOf('--permission-mode') || 'default';
const projDir = path.join(CONFIG_DIR, 'projects', projectHashOf(cwd));
const transcriptPath = path.join(projDir, `${sid}.jsonl`);
const USAGE = { input_tokens: 60, output_tokens: 18, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

appendLog({ kind: 'spawn', argv, cwd, sid, resumeSid: resumeSid || null });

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

function readLastUuidAndContext() {
  let lastUuid = null;
  let hasHistory = false;
  let firstUserSnippet = '';
  try {
    for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj.uuid === 'string' && obj.uuid) lastUuid = obj.uuid;
        if (obj?.type === 'user' && !firstUserSnippet) {
          hasHistory = true;
          const ct = obj.message?.content;
          firstUserSnippet = typeof ct === 'string'
            ? ct.slice(0, 60)
            : (Array.isArray(ct) ? ct.filter((b) => b?.type === 'text').map((b) => b.text).join('').slice(0, 60) : '');
        }
      } catch { /* 跳过 */ }
    }
  } catch { /* 新会话 */ }
  return { lastUuid, hasHistory, firstUserSnippet };
}

function appendTranscript(entry, summaryText) {
  if (isTitleGen) return;
  try {
    fs.mkdirSync(projDir, { recursive: true });
    if (!fs.existsSync(transcriptPath)) {
      fs.appendFileSync(transcriptPath, `${JSON.stringify({
        type: 'summary',
        summary: summaryText || 'R373 会话',
        leafUuid: crypto.randomUUID(),
      })}\n`);
    }
    fs.appendFileSync(transcriptPath, `${JSON.stringify(entry)}\n`);
  } catch { /* 忽略写盘错误 */ }
}

let { lastUuid, hasHistory, firstUserSnippet } = readLastUuidAndContext();
let releaseHold = null;

function extractPromptText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
  return '';
}

async function runRound(text, uuid) {
  const userUuid = uuid || crypto.randomUUID();
  const promptText = String(text || '');
  appendLog({ kind: 'user_turn', sid, resumeSid: resumeSid || null, cwd, hasHistory, firstUserSnippet, promptText });

  if (promptText.includes('R373_WRITE_FILE:')) {
    const rel = promptText.split('R373_WRITE_FILE:')[1].trim().split(/\s+/)[0];
    const target = path.resolve(cwd, rel);
    if (target.startsWith(`${cwd}${path.sep}`)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `written-by-r373-fake-claude:${sid}\n`);
    }
  }

  appendTranscript({
    parentUuid: lastUuid,
    isSidechain: false,
    promptId: crypto.randomUUID(),
    type: 'user',
    message: { role: 'user', content: promptText },
    uuid: userUuid,
    timestamp: stamp(),
    permissionMode: 'default',
    userType: 'external',
    entrypoint: 'sdk-cli',
    cwd,
    sessionId: sid,
    version: '2.1.358',
    gitBranch: '',
  }, promptText.slice(0, 60));
  lastUuid = userUuid;

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd,
    model: MODEL,
    tools: [],
    mcp_servers: [],
    permissionMode: 'default',
    uuid: crypto.randomUUID(),
  });

  if (isTitleGen) {
    const reply = '分叉会话测试标题';
    out({
      type: 'assistant',
      session_id: sid,
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      message: { id: `msg_${crypto.randomBytes(6).toString('hex')}`, type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', usage: USAGE },
    });
    out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 10, duration_api_ms: 10, num_turns: 1, result: reply, session_id: sid, total_cost_usd: 0, usage: USAGE, uuid: crypto.randomUUID() });
    return;
  }

  if (promptText.includes('R373_HOLD')) {
    emitStreamEvent({ type: 'message_start', message: { id: `msg_${crypto.randomBytes(6).toString('hex')}`, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: USAGE } });
    emitStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    emitStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'R373_HOLDING_ACTIVE' } });
    await new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (timer) clearInterval(timer);
        releaseHold = null;
        resolve();
      };
      releaseHold = done;
      if (RELEASE_FILE) {
        timer = setInterval(() => {
          if (fs.existsSync(RELEASE_FILE)) done();
        }, 100);
      }
    });
    const holdReply = 'R373_HOLD_RELEASED';
    const asstUuid = crypto.randomUUID();
    appendTranscript({
      parentUuid: lastUuid,
      ...baseFields(),
      type: 'assistant',
      uuid: asstUuid,
      timestamp: stamp(),
      message: { id: `msg_${crypto.randomBytes(6).toString('hex')}`, type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: holdReply }], stop_reason: 'end_turn', usage: USAGE },
    });
    lastUuid = asstUuid;
    emitStreamEvent({ type: 'content_block_stop', index: 0 });
    emitStreamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
    emitStreamEvent({ type: 'message_stop' });
    out({ type: 'assistant', session_id: sid, parent_tool_use_id: null, uuid: asstUuid, message: { id: `msg_${asstUuid.slice(0, 8)}`, type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: holdReply }], stop_reason: 'end_turn', usage: USAGE } });
    out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 50, duration_api_ms: 50, num_turns: 1, result: holdReply, session_id: sid, total_cost_usd: 0, usage: USAGE, uuid: crypto.randomUUID() });
    return;
  }

  const reply = `R373_FAKE_REPLY sid=${sid} resume=${resumeSid || 'none'} ctx=${firstUserSnippet || 'none'} cwd=${cwd}`;
  const asstUuid = crypto.randomUUID();
  appendTranscript({
    parentUuid: lastUuid,
    ...baseFields(),
    type: 'assistant',
    uuid: asstUuid,
    timestamp: stamp(),
    message: { id: `msg_${crypto.randomBytes(6).toString('hex')}`, type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', usage: USAGE },
  });
  lastUuid = asstUuid;
  out({ type: 'assistant', session_id: sid, parent_tool_use_id: null, uuid: asstUuid, message: { id: `msg_${asstUuid.slice(0, 8)}`, type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', usage: USAGE } });
  out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 20, duration_api_ms: 20, num_turns: 1, result: reply, session_id: sid, total_cost_usd: 0, usage: USAGE, uuid: crypto.randomUUID() });
}

// -p 非交互单轮打印模式（如原生 claude --resume <id> -p "..."）
if (argv.includes('-p') || argv.includes('--print')) {
  const pIdx = argv.indexOf('-p') >= 0 ? argv.indexOf('-p') : argv.indexOf('--print');
  const prompt = argv[pIdx + 1] && !argv[pIdx + 1].startsWith('-') ? argv[pIdx + 1] : '';
  await runRound(prompt, null);
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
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
            models: [{ value: MODEL, displayName: MODEL }],
            account: {},
            can_use_tool: true,
            claude_code_version: '2.1.358',
            current_permission_mode: curMode,
            session_state: 'idle',
            capabilities: ['ui_surface_v1', 'interrupt_cancel_queued_v1'],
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
    if (req.subtype === 'interrupt') {
      appendLog({ kind: 'interrupt', sid, cwd });
      if (releaseHold) releaseHold();
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      return;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type === 'user') {
    const text = extractPromptText(msg.message?.content);
    runRound(text, msg.uuid || null).catch((err) => {
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [String(err?.message || err)], session_id: sid, uuid: crypto.randomUUID() });
    });
  }
});

rl.on('close', () => {
  if (releaseHold) releaseHold();
  process.exit(0);
});

process.on('SIGTERM', () => {
  if (releaseHold) releaseHold();
  process.exit(0);
});
