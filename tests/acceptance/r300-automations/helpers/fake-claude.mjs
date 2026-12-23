#!/usr/bin/env node
// r300-automations 纯黑盒假 claude CLI（仅通过标准 stream-json / workspace-trust 协议与宿主交互，零内部模块依赖）。
// 按 prompt 中的 [[r300:<cmd>]] 指令执行受控场景，避免消耗真实 API 额度，同时跑通真实后端、真实 Git Worktree 与真实前端页面。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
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

function logCall(extra = {}) {
  try {
    fs.mkdirSync(CTL, { recursive: true });
    fs.appendFileSync(path.join(CTL, 'calls.jsonl'), `${JSON.stringify({
      ts: Date.now(),
      pid: process.pid,
      cwd: realCwd,
      argv,
      ...extra,
    })}\n`);
  } catch { /* 忽略 */ }
}

const VERSION_STR = process.env.R300_FAKE_CLI_VERSION || '99.0.0 (Claude Code)';
const VERSION_NUM = VERSION_STR.split(/\s+/)[0] || '99.0.0';

if (argv.includes('--version') || argv.includes('-v')) {
  logCall({ kind: 'version' });
  process.stdout.write(`${VERSION_STR}\n`);
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: claude [options]\n');
  process.exit(0);
}

// 只读 workspace-trust --json 应答（与真实 CLI 2.1.341+ 外协议一致）
if (argv[0] === 'workspace-trust') {
  logCall({ kind: 'workspace-trust' });
  let projects = {};
  try {
    const raw = fs.readFileSync(path.join(process.env.HOME || '.', '.claude.json'), 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj.projects === 'object' && obj.projects) projects = obj.projects;
  } catch { /* 无记录即未信任 */ }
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

logCall({ kind: 'session' });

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
function askHost(request, timeoutMs = 15_000) {
  const id = `r300req_${crypto.randomBytes(5).toString('hex')}`;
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

let ignoreInterrupt = false;
let interrupted = false;
let interruptResolvers = [];
function triggerInterrupt() {
  if (ignoreInterrupt) return;
  interrupted = true;
  const list = interruptResolvers;
  interruptResolvers = [];
  for (const fn of list) fn();
}

process.on('SIGTERM', () => {
  if (ignoreInterrupt) {
    // 专门以非零码退出，验证超时/强杀绝不误判为 failed
    process.exit(1);
  }
  triggerInterrupt();
  setTimeout(() => process.exit(143), 120).unref();
});

async function waitGate(gateName, maxWaitMs = 120_000) {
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
    append({ type: 'summary', summary: userText.slice(0, 60) || 'R300 Automation', leafUuid: userUuid });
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
  const usage = { input_tokens: 20, output_tokens: Math.max(10, Math.ceil(replyText.length / 2)), cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  if (!isError) {
    out({
      type: 'stream_event',
      session_id: sid,
      uuid: uid(),
      event: { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 1 } } },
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
    append({ ...baseFields(), parentUuid: lastUuid, type: 'system', subtype: 'turn_duration', durationMs: 80, isMeta: false, uuid: durUuid, timestamp: stamp() });
    lastUuid = durUuid;
    append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });

    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sid,
      uuid: uid(),
      result: replyText,
      duration_ms: 80,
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
      duration_ms: 80,
      num_turns: 1,
      total_cost_usd: 0,
      usage,
      errors: errors.length ? errors : ['R300_SIMULATED_ERROR'],
    });
  }
}

async function handleTurn(userText) {
  interrupted = false;
  ignoreInterrupt = false;

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd: realCwd,
    model: curModel,
    tools: ['Read', 'Write', 'Bash', 'AskUserQuestion', 'ExitPlanMode'],
    mcp_servers: [],
    permissionMode: permMode,
    claude_code_version: VERSION_NUM,
    uuid: uid(),
  });

  if (/cgui-title/.test(realCwd)) {
    writeAndEmitTurn(userText, 'R300 自动标题');
    return;
  }

  const m = /\[\[r300:([^\]]+)\]\]/.exec(userText);
  const spec = m ? m[1] : 'ok:default';
  const parts = spec.split(':');
  const cmd = parts[0];

  if (cmd === 'fail') {
    await sleep(60);
    writeAndEmitTurn(userText, '', { isError: true, errors: ['R300_SIMULATED_FAILURE'] });
    return;
  }

  if (cmd === 'sleep') {
    const ms = Math.max(50, Math.min(120_000, Number(parts[1]) || 500));
    await sleep(ms);
    if (interrupted) {
      writeAndEmitTurn(userText, '', { isError: true, errors: ['interrupted'] });
      return;
    }
    writeAndEmitTurn(userText, `R300-SLEEP-DONE:${parts[2] || ms}`);
    return;
  }

  if (cmd === 'hold' || cmd === 'hold-ignore-interrupt') {
    const gate = parts[1] || 'default';
    if (cmd === 'hold-ignore-interrupt') ignoreInterrupt = true;
    const outcome = await waitGate(gate);
    if (outcome === 'interrupted') {
      writeAndEmitTurn(userText, '', { isError: true, errors: ['Request interrupted by user'] });
      return;
    }
    writeAndEmitTurn(userText, `R300-HOLD-DONE:${gate}`);
    return;
  }

  if (cmd === 'wt-clean') {
    await sleep(60);
    writeAndEmitTurn(userText, `R300-WT-CLEAN:${parts[1] || 'ok'}`);
    return;
  }

  if (cmd === 'wt-dirty') {
    const file = parts[1] || 'r300-dirty.txt';
    const marker = parts[2] || 'dirty';
    fs.writeFileSync(path.join(realCwd, file), `dirty-${marker}-${Date.now()}\n`);
    writeAndEmitTurn(userText, `R300-WT-DIRTY:${marker}`);
    return;
  }

  if (cmd === 'wt-commit') {
    const file = parts[1] || 'r300-commit.txt';
    const marker = parts[2] || 'commit';
    fs.writeFileSync(path.join(realCwd, file), `commit-${marker}-${Date.now()}\n`);
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'R300 Bot',
      GIT_AUTHOR_EMAIL: 'r300@example.com',
      GIT_COMMITTER_NAME: 'R300 Bot',
      GIT_COMMITTER_EMAIL: 'r300@example.com',
    };
    const r1 = spawnSync('git', ['-C', realCwd, 'add', file], { env: gitEnv, encoding: 'utf8' });
    const r2 = spawnSync('git', ['-C', realCwd, 'commit', '-m', `r300: ${marker}`], { env: gitEnv, encoding: 'utf8' });
    if (r1.status !== 0 || r2.status !== 0) {
      writeAndEmitTurn(userText, '', { isError: true, errors: [`git commit failed: ${r1.stderr} ${r2.stderr}`] });
      return;
    }
    writeAndEmitTurn(userText, `R300-WT-COMMIT:${marker}`);
    return;
  }

  if (cmd === 'headless-ask') {
    const count = Math.max(1, Math.min(12, Number(parts[1]) || 9));
    const templates = [
      { tool_name: 'Write', input: { file_path: path.join(realCwd, 'should-not-exist.txt'), content: 'blocked' } },
      { tool_name: 'Bash', input: { command: 'rm -rf /tmp/r300-never-run' } },
      { tool_name: 'AskUserQuestion', input: { questions: [{ question: '需要人工确认吗？', header: '确认', options: [{ label: '是', description: '继续' }] }] } },
      { tool_name: 'ExitPlanMode', input: { plan: 'test plan' } },
    ];
    const logFile = path.join(CTL, 'headless-responses.jsonl');
    let deniedCount = 0;
    for (let i = 0; i < count; i += 1) {
      const tpl = templates[i % templates.length];
      const toolUseId = `toolu_r300_${i}_${crypto.randomBytes(3).toString('hex')}`;
      const resp = await askHost({
        subtype: 'can_use_tool',
        tool_name: tpl.tool_name,
        input: tpl.input,
        tool_use_id: toolUseId,
        permission_suggestions: [],
      }, 10_000);
      const behavior = resp?.response?.behavior || resp?.behavior || (resp?.timeout ? 'timeout' : 'unknown');
      const message = resp?.response?.message || resp?.message || '';
      if (behavior === 'deny') deniedCount += 1;
      try {
        fs.appendFileSync(logFile, `${JSON.stringify({ idx: i + 1, tool: tpl.tool_name, behavior, message, raw: resp })}\n`);
      } catch { /* 忽略 */ }
    }
    writeAndEmitTurn(userText, `R300-HEADLESS-DONE:asked=${count},denied=${deniedCount}`);
    return;
  }

  if (cmd === 'secret-tail') {
    const head = 'HEAD sk-ant-api03-SECRET11111111111111111111 MID Bearer eyJhbGciOiJIUzI1NiJ9.SECRET222222222222 ';
    const padLen = Math.max(10, 392 - head.length);
    const pad = 'A'.repeat(padLen);
    // 在偏移 ~392 字符（跨越 400 字符截断边界）放置敏感 URL 凭据与尾部 sk- 密钥
    const tail = 'https://admin:SuperSecretPass99@internal.example.com/repo END sk-live-TAILSECRET999999999999';
    writeAndEmitTurn(userText, `${head}${pad}${tail}`);
    return;
  }

  if (cmd === 'long-reply') {
    const marker = parts[1] || 'NOTIFY';
    const text = `${marker} ` + '这是一段用于验证后台系统桌面通知正文长度截断限制的自动化执行结果摘要内容。'.repeat(6);
    writeAndEmitTurn(userText, text);
    return;
  }

  const marker = parts[1] || 'default';
  await sleep(40);
  writeAndEmitTurn(userText, `R300-OK:${marker}`);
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
