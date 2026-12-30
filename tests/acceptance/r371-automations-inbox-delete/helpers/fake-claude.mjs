#!/usr/bin/env node
// r371-automations-inbox-delete 纯黑盒假 claude CLI（支持 SDK initialize 协议 + [[r300:*]] 受控工作树/阻塞指令）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';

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
try { realCwd = fs.realpathSync(realCwd); } catch { /* 保留原值 */ }

const VERSION_NUM = '2.1.358';
const VERSION_STR = `${VERSION_NUM} (Claude Code)`;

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
let curMode = argOf('--permission-mode') || 'default';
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

async function waitGate(gateName, maxWaitMs = 120_000) {
  const readyFile = path.join(CTL, `entered-${gateName}`);
  const releaseFile = path.join(CTL, `release-${gateName}`);
  fs.mkdirSync(CTL, { recursive: true });
  fs.writeFileSync(readyFile, JSON.stringify({ pid: process.pid, sid, cwd: realCwd, ts: Date.now() }));
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (interrupted) return 'interrupted';
    if (fs.existsSync(releaseFile)) return 'released';
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 50);
      interruptResolvers.push(() => { clearTimeout(t); resolve(); });
    });
  }
  return 'timeout';
}

function emitTurn(userText, replyText, { isError = false, errors = [] } = {}) {
  const userUuid = uid();
  if (lastUuid === null && !argOf('--resume')) {
    append({ type: 'summary', summary: userText.slice(0, 60) || 'R371 Automation', leafUuid: userUuid });
  }
  append({
    ...baseFields(),
    parentUuid: lastUuid,
    type: 'user',
    isMeta: false,
    uuid: userUuid,
    timestamp: stamp(),
    permissionMode: curMode,
    message: { role: 'user', content: userText },
  });
  lastUuid = userUuid;

  const msgId = `msg_${crypto.randomBytes(6).toString('hex')}`;
  const usage = { input_tokens: 20, output_tokens: Math.max(10, Math.ceil(replyText.length / 2)), cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  if (isError) {
    out({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      stop_reason: 'end_turn',
      session_id: sid,
      uuid: uid(),
      result: replyText || '',
      duration_ms: 40,
      num_turns: 1,
      total_cost_usd: 0,
      usage,
      errors: errors.length ? errors : ['R371_SIMULATED_ERROR'],
    });
    return;
  }

  out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 1 } } } });
  out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } } });
  out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'content_block_stop', index: 0 } });
  out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output_tokens } } });
  out({ type: 'stream_event', session_id: sid, uuid: uid(), event: { type: 'message_stop' } });

  const asstUuid = uid();
  const message = { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [{ type: 'text', text: replyText }], stop_reason: 'end_turn', stop_sequence: null, usage };
  out({ type: 'assistant', session_id: sid, uuid: asstUuid, parent_tool_use_id: null, message });
  append({ ...baseFields(), parentUuid: lastUuid, type: 'assistant', uuid: asstUuid, timestamp: stamp(), requestId: `req_${msgId}`, message });
  lastUuid = asstUuid;

  const durUuid = uid();
  append({ ...baseFields(), parentUuid: lastUuid, type: 'system', subtype: 'turn_duration', durationMs: 40, isMeta: false, uuid: durUuid, timestamp: stamp() });
  lastUuid = durUuid;
  append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });

  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: replyText, duration_ms: 40, num_turns: 1, total_cost_usd: 0, usage });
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
    permissionMode: curMode,
    claude_code_version: VERSION_NUM,
    uuid: uid(),
  });

  if (/cgui-title/.test(realCwd)) {
    emitTurn(userText, 'R371 自动标题');
    return;
  }

  const m = /\[\[r300:([^\]]+)\]\]/.exec(userText);
  const parts = (m ? m[1] : 'ok:default').split(':');
  const cmd = parts[0];

  if (cmd === 'hold') {
    const gate = parts[1] || 'default';
    const outcome = await waitGate(gate);
    if (outcome === 'interrupted') {
      emitTurn(userText, '', { isError: true, errors: ['Request interrupted by user'] });
      return;
    }
    emitTurn(userText, `R300-HOLD-DONE:${gate}`);
    return;
  }

  if (cmd === 'wt-dirty') {
    const file = parts[1] || 'r371-dirty.txt';
    const marker = parts[2] || 'dirty';
    fs.writeFileSync(path.join(realCwd, file), `dirty-${marker}-${Date.now()}\n`);
    emitTurn(userText, `R300-WT-DIRTY:${marker}`);
    return;
  }

  if (cmd === 'wt-commit') {
    const file = parts[1] || 'r371-commit.txt';
    const marker = parts[2] || 'commit';
    fs.writeFileSync(path.join(realCwd, file), `commit-${marker}-${Date.now()}\n`);
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'R371 Bot',
      GIT_AUTHOR_EMAIL: 'r371@local.test',
      GIT_COMMITTER_NAME: 'R371 Bot',
      GIT_COMMITTER_EMAIL: 'r371@local.test',
    };
    const r1 = spawnSync('git', ['-C', realCwd, 'add', file], { env: gitEnv, encoding: 'utf8' });
    const r2 = spawnSync('git', ['-C', realCwd, 'commit', '-m', `r371: ${marker}`], { env: gitEnv, encoding: 'utf8' });
    if (r1.status !== 0 || r2.status !== 0) {
      emitTurn(userText, '', { isError: true, errors: [`git commit failed: ${r1.stderr} ${r2.stderr}`] });
      return;
    }
    emitTurn(userText, `R300-WT-COMMIT:${marker}`);
    return;
  }

  await sleep(30);
  emitTurn(userText, `R300-OK:${parts[1] || 'default'}`);
}

const rl = readline.createInterface({ input: process.stdin });
const queue = [];
let pumping = false;

async function pump() {
  if (pumping) return;
  pumping = true;
  while (queue.length > 0) {
    await handleTurn(queue.shift());
  }
  pumping = false;
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    const req = msg.request || {};
    const sub = String(req.subtype || '');
    if (sub === 'initialize') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            commands: [],
            output_style: 'default',
            available_output_styles: ['default'],
            claude_code_version: VERSION_NUM,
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
    if (sub === 'set_permission_mode' && typeof req.mode === 'string' && req.mode) {
      curMode = req.mode;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    if (/interrupt|stop|cancel/i.test(sub)) triggerInterrupt();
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
