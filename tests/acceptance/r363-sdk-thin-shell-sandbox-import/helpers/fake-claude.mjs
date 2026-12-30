#!/usr/bin/env node
// r363-sdk-thin-shell-sandbox-import 离线假 claude CLI 桩（仅遵循外部 stream-json 公开协议）
// 零项目源码导入；支持：
//   - prompt_suggestion（回合结束后吐出预测建议）
//   - thinking_tokens（流式思考阶段估算 token，支持乱序、高频与非法非有限值）
//   - tool_use_summary（stdout 输出并同步追加写入会话 .jsonl，与真实 CLI 行为一致）
//   - task_started / task_progress（支持省略 tool_use_id 仅带 task_id）/ task_notification
//   - session_state_changed（running / requires_action / idle）
//   - ignoreTerm（忽略 SIGTERM/interrupt 模拟 8s 未退进程忙与预算超时）与 crashExit（模拟进程异常崩溃）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R363_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const CFG_FILE = CTL ? path.join(CTL, 'config.json') : '';
const PID_FILE = process.env.R363_PIDFILE || (CTL ? path.join(CTL, 'cli-pids.log') : '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (obj) => {
  try { process.stdout.write(`${JSON.stringify(obj)}\n`); } catch { /* 管道关闭 */ }
};

function readJson(filePath, fallback = null) {
  if (!filePath) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function appendLog(obj) {
  if (!LOG_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...obj })}\n`);
  } catch { /* 忽略 */ }
}

function recordPid(label, pid) {
  if (!PID_FILE || !pid) return;
  try { fs.appendFileSync(PID_FILE, `${label} ${pid}\n`); } catch { /* 忽略 */ }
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
  try { cwd = fs.realpathSync(cwd); } catch { /* 忽略 */ }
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
  const c = readJson(CFG_FILE, {}) || {};
  console.log(c.version || '2.1.358 (Claude Code)');
  process.exit(0);
}

if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}

if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argOf('--input-format')) {
  appendLog({ kind: 'subcmd', argv });
  if (argv[0] === 'doctor') process.stdout.write('Claude Code doctor OK\n');
  process.exit(0);
}

const hasPrintFlag = argv.includes('-p') || argv.includes('--print') || argv.some((a) => a.startsWith('-p=') || a.startsWith('--print='));
const interactive = Boolean(argOf('--input-format')) || !hasPrintFlag;
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let curMode = argOf('--permission-mode') || 'default';
let curModel = argOf('--model') || 'claude-sonnet-4-6';
let curEffort = argOf('--effort') || 'medium';

if (!interactive) {
  if (!process.stdin.isTTY) {
    for await (const _chunk of process.stdin) { /* 消费 stdin */ }
  }
  const replyText = 'R363_ONESHOT_OK';
  const outFmt = argOf('--output-format') || '';
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: `msg_r363_p_${crypto.randomBytes(4).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        model: curModel,
        content: [{ type: 'text', text: replyText }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 24, output_tokens: 16 },
      },
    });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: replyText, duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 24, output_tokens: 16 } });
  } else if (outFmt === 'json') {
    out({ type: 'result', subtype: 'success', is_error: false, result: replyText });
  } else {
    process.stdout.write(`${replyText}\n`);
  }
  process.exit(0);
}

const usage = { input_tokens: 1280, output_tokens: 340, cache_read_input_tokens: 4200, cache_creation_input_tokens: 0 };

function projectHashOf(cwdPath) {
  let real = cwdPath;
  try { real = fs.realpathSync(cwdPath); } catch { /* 忽略 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
}

function projectDir() {
  const hash = projectHashOf(process.cwd());
  const dir = path.join(CONFIG_DIR, 'projects', hash);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function transcriptFile() {
  return path.join(projectDir(), `${sid}.jsonl`);
}

function readLastUuid(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj.uuid === 'string') return obj.uuid;
    }
  } catch { /* 忽略 */ }
  return null;
}

function appendTranscript(entry) {
  try {
    fs.appendFileSync(transcriptFile(), `${JSON.stringify(entry)}\n`);
  } catch { /* 忽略 */ }
}

function baseFields() {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* 忽略 */ }
  return {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'sdk-ts',
    cwd,
    sessionId: sid,
    version: '2.1.358',
    gitBranch: '',
    timestamp: new Date().toISOString(),
  };
}

function emitAssistantBlocks(content, { stopReason = 'end_turn', parentUuid = null, skipTranscript = false } = {}) {
  const msgUuid = crypto.randomUUID();
  const message = {
    id: `msg_r363_${crypto.randomBytes(4).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  if (!skipTranscript) {
    appendTranscript({ ...baseFields(), type: 'assistant', uuid: msgUuid, parentUuid: parentUuid || readLastUuid(transcriptFile()), effort: curEffort, message });
  }
  return msgUuid;
}

const pendingHostReqs = new Map();
let reqSeq = 0;
let interrupted = false;
let ignoreTermActive = false;
let turnCounter = 0;

function enableIgnoreTerm() {
  if (ignoreTermActive) return;
  ignoreTermActive = true;
  process.on('SIGTERM', () => {
    appendLog({ kind: 'sigterm_ignored', sid });
  });
  process.on('SIGINT', () => {
    appendLog({ kind: 'sigint_ignored', sid });
  });
}

function sendHostControl(request, timeoutMs = 45_000) {
  reqSeq += 1;
  const reqId = `r363_cli_${reqSeq}_${crypto.randomBytes(3).toString('hex')}`;
  out({ type: 'control_request', request_id: reqId, request });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHostReqs.delete(reqId);
      resolve({ subtype: 'timeout' });
    }, timeoutMs);
    pendingHostReqs.set(reqId, (resp) => {
      clearTimeout(timer);
      resolve(resp);
    });
  });
}

function handleControlResponse(msg) {
  const resp = msg && typeof msg.response === 'object' ? msg.response : null;
  const reqId = resp?.request_id || msg?.request_id;
  if (!reqId) return;
  const fn = pendingHostReqs.get(reqId);
  if (!fn) return;
  pendingHostReqs.delete(reqId);
  fn(resp || {});
}

async function askCanUseTool(toolName, toolInput, toolUseId) {
  const resp = await sendHostControl({
    subtype: 'can_use_tool',
    tool_name: toolName,
    input: toolInput,
    tool_use_id: toolUseId,
    permission_suggestions: [],
  });
  const body = resp?.response || resp || {};
  if (body.behavior === 'allow' || body.decision === 'allow') {
    return { behavior: 'allow', updatedInput: body.updatedInput || toolInput };
  }
  return { behavior: 'deny', message: body.message || 'User denied tool' };
}

function loadTurnScript(text) {
  if (!CTL) return null;
  const tagMatch = /R363_SCRIPT:([A-Za-z0-9_.-]+)/.exec(String(text || ''));
  if (tagMatch) {
    const s = readJson(path.join(CTL, 'scripts', `${tagMatch[1]}.json`), null);
    if (s) return s;
  }
  const bySid = readJson(path.join(CTL, 'rules', `${sid}.json`), null);
  if (bySid) return bySid;
  return null;
}

const queue = [];
let running = false;

function emitLifecycle(uuid, state) {
  if (!uuid) return;
  out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: crypto.randomUUID(), session_id: sid });
}

function emitSessionState(state) {
  out({
    type: 'system',
    subtype: 'session_state_changed',
    state,
    uuid: crypto.randomUUID(),
    session_id: sid,
  });
}

function emitThinkingTokens(estimatedTokens, deltaTokens = undefined) {
  const payload = {
    type: 'system',
    subtype: 'thinking_tokens',
    estimated_tokens: estimatedTokens,
    uuid: crypto.randomUUID(),
    session_id: sid,
  };
  if (deltaTokens !== undefined) payload.estimated_tokens_delta = deltaTokens;
  out(payload);
}

async function waitCtlFile(relName, maxWait = 45_000, ignoreInterrupt = false) {
  if (!CTL || !relName) return;
  const target = path.join(CTL, relName);
  const t0 = Date.now();
  while ((ignoreInterrupt || !interrupted) && !fs.existsSync(target) && Date.now() - t0 < maxWait) {
    await sleep(30);
  }
}

function touchCtlFile(relName) {
  if (!CTL || !relName) return;
  try {
    const p = path.join(CTL, relName);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ pid: process.pid, sid, turn: turnCounter }));
  } catch { /* 忽略 */ }
}

async function runStreamSequence(spec, parentUuid, { skipTranscript = false } = {}) {
  const msgId = `msg_r363_s_${crypto.randomBytes(4).toString('hex')}`;
  const se = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID() });

  se({
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: curModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 180, output_tokens: 1 },
    },
  });

  const blocks = Array.isArray(spec) ? spec : (Array.isArray(spec?.blocks) ? spec.blocks : []);
  const finalContent = [];
  let blockIdx = 0;
  let lastText = '';

  for (const blk of blocks) {
    if (interrupted && !ignoreTermActive) break;
    if (blk.type === 'thinking') {
      const idx = blockIdx;
      blockIdx += 1;
      se({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '' } });
      let accThinking = '';
      for (const act of (blk.actions || [])) {
        if (interrupted && !ignoreTermActive) break;
        if (typeof act === 'string') {
          accThinking += act;
          se({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: act } });
          continue;
        }
        if (typeof act.thinking === 'string' && act.thinking.length > 0) {
          accThinking += act.thinking;
          se({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: act.thinking } });
        }
        if ('estimated_tokens' in act) {
          emitThinkingTokens(act.estimated_tokens, act.estimated_tokens_delta);
        }
        if (act.sessionState) emitSessionState(act.sessionState);
        if (act.touchFile) touchCtlFile(act.touchFile);
        if (act.waitFile) await waitCtlFile(act.waitFile, Number(act.timeoutMs) || 35_000, ignoreTermActive);
        if (act.sleepMs) {
          const end = Date.now() + Number(act.sleepMs);
          while ((ignoreTermActive || !interrupted) && Date.now() < end) await sleep(20);
        }
      }
      se({ type: 'content_block_stop', index: idx });
      finalContent.push({ type: 'thinking', thinking: accThinking, signature: `sig_r363_${idx}` });
    } else if (blk.type === 'text') {
      const idx = blockIdx;
      blockIdx += 1;
      se({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } });
      let accText = '';
      for (const ch of (blk.chunks || [])) {
        if (interrupted && !ignoreTermActive) break;
        if (typeof ch === 'string') {
          accText += ch;
          se({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: ch } });
          continue;
        }
        if (typeof ch.text === 'string' && ch.text.length > 0) {
          accText += ch.text;
          se({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: ch.text } });
        }
        if (ch.touchFile) touchCtlFile(ch.touchFile);
        if (ch.waitFile) await waitCtlFile(ch.waitFile, Number(ch.timeoutMs) || 35_000, ignoreTermActive);
        if (ch.sleepMs) {
          const end = Date.now() + Number(ch.sleepMs);
          while ((ignoreTermActive || !interrupted) && Date.now() < end) await sleep(20);
        }
      }
      se({ type: 'content_block_stop', index: idx });
      lastText = accText;
      finalContent.push({ type: 'text', text: accText });
    }
  }

  se({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 120 } });
  se({ type: 'message_stop' });

  const msgUuid = crypto.randomUUID();
  const message = {
    id: msgId,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content: finalContent,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  if (!skipTranscript) {
    appendTranscript({ ...baseFields(), type: 'assistant', uuid: msgUuid, parentUuid: parentUuid || readLastUuid(transcriptFile()), effort: curEffort, message });
  }
  return { msgUuid, lastText };
}

async function runStepList(steps, state) {
  for (const s of steps) {
    if (interrupted && !ignoreTermActive) break;
    if (s.ignoreTerm) {
      enableIgnoreTerm();
    } else if (s.crashExit) {
      const cfg = typeof s.crashExit === 'object' ? s.crashExit : {};
      if (cfg.delayMs) await sleep(Number(cfg.delayMs));
      if (cfg.touchFile) touchCtlFile(cfg.touchFile);
      process.exit(Number.isInteger(cfg.code) ? cfg.code : 1);
    } else if (s.touchFile) {
      touchCtlFile(s.touchFile);
    } else if (s.waitFile) {
      await waitCtlFile(s.waitFile, Number(s.timeoutMs) || 45_000, ignoreTermActive);
    } else if (s.sleep) {
      const end = Date.now() + Number(s.sleep);
      while ((ignoreTermActive || !interrupted) && Date.now() < end) await sleep(25);
    } else if (s.sessionState) {
      emitSessionState(s.sessionState);
    } else if ('thinkingTokens' in s) {
      const t = s.thinkingTokens;
      if (t && typeof t === 'object') {
        emitThinkingTokens(t.estimated_tokens, t.estimated_tokens_delta);
      } else {
        emitThinkingTokens(t);
      }
    } else if (s.streamSequence) {
      const r = await runStreamSequence(s.streamSequence, state.lastUuid, { skipTranscript: state.skipTranscript });
      state.lastUuid = r.msgUuid;
      if (r.lastText) state.lastText = r.lastText;
    } else if (Array.isArray(s.streamText)) {
      const r = await runStreamSequence([{ type: 'text', chunks: s.streamText }], state.lastUuid, { skipTranscript: state.skipTranscript });
      state.lastUuid = r.msgUuid;
      state.lastText = r.lastText;
    } else if (typeof s.thinking === 'string') {
      state.lastUuid = emitAssistantBlocks([{ type: 'thinking', thinking: s.thinking }], { stopReason: 'tool_use', parentUuid: state.lastUuid, skipTranscript: state.skipTranscript });
    } else if (s.toolUseSummary) {
      const sum = s.toolUseSummary;
      const sumUuid = crypto.randomUUID();
      const record = {
        type: 'tool_use_summary',
        summary: String(sum.summary ?? ''),
        preceding_tool_use_ids: Array.isArray(sum.preceding_tool_use_ids) ? sum.preceding_tool_use_ids : [],
        uuid: sumUuid,
        session_id: sid,
      };
      out(record);
      if (!state.skipTranscript && sum.writeTranscript !== false) {
        appendTranscript({
          ...baseFields(),
          type: 'tool_use_summary',
          uuid: sumUuid,
          parentUuid: state.lastUuid || readLastUuid(transcriptFile()),
          summary: record.summary,
          preceding_tool_use_ids: record.preceding_tool_use_ids,
          precedingToolUseIds: record.preceding_tool_use_ids,
        });
      }
    } else if (s.startSubagent) {
      const a = s.startSubagent;
      const toolUseId = a.toolUseId || `toolu_r363_sub_${crypto.randomBytes(3).toString('hex')}`;
      const agentId = a.agentId || `agent_r363_${crypto.randomBytes(3).toString('hex')}`;
      const desc = a.description || 'R363 调研子代理';
      const prompt = a.prompt || '核查代码并回报';
      state.lastUuid = emitAssistantBlocks(
        [{ type: 'tool_use', id: toolUseId, name: 'Agent', input: { subagent_type: a.subagentType || 'Explore', description: desc, prompt, run_in_background: a.runInBackground !== false } }],
        { stopReason: 'tool_use', parentUuid: state.lastUuid, skipTranscript: state.skipTranscript },
      );
      out({
        type: 'system',
        subtype: 'task_started',
        task_id: agentId,
        tool_use_id: toolUseId,
        description: desc,
        task_type: 'local_agent',
        subagent_type: a.subagentType || 'Explore',
        uuid: crypto.randomUUID(),
        session_id: sid,
      });
      if (a.emitLaunchedResult !== false) {
        const trUuid = crypto.randomUUID();
        const trContent = a.resultText || `Async agent launched. agentId: ${agentId}`;
        out({
          type: 'user',
          session_id: sid,
          uuid: trUuid,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: false, content: trContent }] },
          toolUseResult: { status: 'async_launched', agentId },
        });
        if (!state.skipTranscript) {
          appendTranscript({
            ...baseFields(),
            type: 'user',
            uuid: trUuid,
            parentUuid: state.lastUuid,
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: false, content: trContent }] },
            toolUseResult: { status: 'async_launched', agentId },
          });
        }
        state.lastUuid = trUuid;
      }
      if (a.writeTranscript) {
        const subDir = path.join(projectDir(), sid, 'subagents');
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(path.join(subDir, `agent-${agentId}.jsonl`), `${JSON.stringify({
          isSidechain: true,
          agentId,
          sessionId: sid,
          cwd: process.cwd(),
          type: 'user',
          uuid: crypto.randomUUID(),
          parentUuid: null,
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: prompt },
        })}\n`);
        fs.writeFileSync(path.join(subDir, `agent-${agentId}.meta.json`), JSON.stringify({
          agentType: a.subagentType || 'Explore',
          description: desc,
          toolUseId,
        }));
      }
    } else if (s.taskProgress) {
      const p = s.taskProgress;
      const ev = {
        type: 'system',
        subtype: 'task_progress',
        task_id: p.taskId || p.task_id,
        uuid: crypto.randomUUID(),
        session_id: sid,
      };
      if (p.toolUseId !== undefined) ev.tool_use_id = p.toolUseId;
      else if (p.tool_use_id !== undefined) ev.tool_use_id = p.tool_use_id;
      if (p.description !== undefined) ev.description = p.description;
      if (p.summary !== undefined) ev.summary = p.summary;
      if (p.lastToolName !== undefined) ev.last_tool_name = p.lastToolName;
      else if (p.last_tool_name !== undefined) ev.last_tool_name = p.last_tool_name;
      if (p.usage !== undefined) ev.usage = p.usage;
      out(ev);
    } else if (s.completeSubagent) {
      const c = s.completeSubagent;
      out({
        type: 'system',
        subtype: 'task_notification',
        task_id: c.taskId || c.task_id,
        ...(c.toolUseId ? { tool_use_id: c.toolUseId } : {}),
        status: c.status || 'completed',
        summary: c.summary || 'subagent done',
        uuid: crypto.randomUUID(),
        session_id: sid,
      });
    } else if (s.systemEvent) {
      out({ type: 'system', session_id: sid, uuid: crypto.randomUUID(), ...s.systemEvent });
    } else if (s.promptSuggestion) {
      out({
        type: 'prompt_suggestion',
        suggestion: String(s.promptSuggestion),
        uuid: crypto.randomUUID(),
        session_id: sid,
      });
    } else if (s.toolCall) {
      const tc = s.toolCall;
      const toolId = tc.id || `toolu_r363_${crypto.randomBytes(4).toString('hex')}`;
      const toolName = tc.name || 'Bash';
      const toolInput = tc.input || {};
      state.lastUuid = emitAssistantBlocks(
        [{ type: 'tool_use', id: toolId, name: toolName, input: toolInput }],
        { stopReason: 'tool_use', parentUuid: state.lastUuid, skipTranscript: state.skipTranscript },
      );
      if (tc.requireApproval === true) {
        emitSessionState('requires_action');
      }
      const decision = tc.requireApproval === false
        ? { behavior: 'allow', updatedInput: toolInput }
        : await askCanUseTool(toolName, toolInput, toolId);
      if (tc.requireApproval === true) {
        emitSessionState('running');
      }
      const trUuid = crypto.randomUUID();
      const trContent = decision.behavior === 'allow'
        ? (tc.result ?? `TOOL_OK:${toolName}`)
        : `TOOL_DENIED:${decision.message}`;
      out({
        type: 'user',
        session_id: sid,
        uuid: trUuid,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: decision.behavior !== 'allow', content: trContent }] },
      });
      if (!state.skipTranscript) {
        appendTranscript({
          ...baseFields(),
          type: 'user',
          uuid: trUuid,
          parentUuid: state.lastUuid,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: decision.behavior !== 'allow', content: trContent }] },
        });
      }
      state.lastUuid = trUuid;
    } else if (typeof s.say === 'string') {
      state.lastText = s.say.replace(/\{\{SID\}\}/g, sid);
      state.lastUuid = emitAssistantBlocks([{ type: 'text', text: state.lastText }], { parentUuid: state.lastUuid, skipTranscript: state.skipTranscript });
    } else if (s.rawEmit) {
      out({ session_id: sid, uuid: crypto.randomUUID(), ...s.rawEmit });
    }
  }
}

async function runTurn(userText, incomingUuid) {
  interrupted = false;
  turnCounter += 1;
  emitLifecycle(incomingUuid, 'started');

  const scriptObj = loadTurnScript(userText);
  const steps = Array.isArray(scriptObj)
    ? scriptObj
    : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : null);
  const skipTranscript = Boolean(scriptObj && !Array.isArray(scriptObj) && scriptObj.skipTranscript);
  const autoSessionState = scriptObj && !Array.isArray(scriptObj) ? scriptObj.autoSessionState : false;

  const prevUuid = readLastUuid(transcriptFile());
  const userUuid = incomingUuid || crypto.randomUUID();
  if (!skipTranscript) {
    appendTranscript({
      ...baseFields(),
      type: 'user',
      uuid: userUuid,
      parentUuid: prevUuid,
      message: { role: 'user', content: userText },
    });
  }

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd: process.cwd(),
    model: curModel,
    tools: ['Bash', 'Read', 'Write', 'Edit', 'Agent'],
    mcp_servers: [],
    permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
    uuid: crypto.randomUUID(),
  });
  if (autoSessionState) emitSessionState('running');

  appendLog({ kind: 'turn_start', sid, turn: turnCounter, model: curModel, mode: curMode, text: String(userText).slice(0, 300) });

  const state = { lastText: '', lastUuid: userUuid, skipTranscript };

  if (steps) {
    await runStepList(steps, state);
  } else {
    state.lastText = `R363_REPLY sid=${sid} msg=${String(userText).slice(0, 100)}`;
    state.lastUuid = emitAssistantBlocks([{ type: 'text', text: state.lastText }], { parentUuid: state.lastUuid, skipTranscript });
  }

  out({
    type: 'result',
    subtype: interrupted ? 'interrupted' : 'success',
    is_error: false,
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: state.lastText,
    duration_ms: 180,
    num_turns: 1,
    total_cost_usd: 0.0082,
    usage,
  });

  if (scriptObj && !Array.isArray(scriptObj)) {
    if (typeof scriptObj.promptSuggestion === 'string' && !interrupted) {
      await sleep(Number(scriptObj.promptSuggestionDelayMs) || 120);
      out({
        type: 'prompt_suggestion',
        suggestion: scriptObj.promptSuggestion,
        uuid: crypto.randomUUID(),
        session_id: sid,
      });
    }
    if (Array.isArray(scriptObj.postResult) && !interrupted) {
      await runStepList(scriptObj.postResult, state);
    }
  }
  if (autoSessionState) emitSessionState('idle');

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
  const c = readJson(CFG_FILE, {}) || {};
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
          claude_code_version: String(c.version || '2.1.358').split(' ')[0],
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
    if (!ignoreTermActive) interrupted = true;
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
  if (msg.type === 'control_response') return handleControlResponse(msg);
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
rl.on('close', () => {
  if (ignoreTermActive) {
    // 忽略 stdin 关闭以模拟 8s 拒退进程（收尾由测试按 PID SIGKILL 回收）
    const keep = setInterval(() => {}, 30_000);
    setTimeout(() => { clearInterval(keep); process.exit(0); }, 20_000);
    return;
  }
  process.exit(0);
});
