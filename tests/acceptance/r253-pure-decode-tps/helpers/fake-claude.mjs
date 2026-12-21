#!/usr/bin/env node
// r253-pure-decode-tps 控时流式假 claude CLI（只说 stream-json，无任何产品源码依赖）。
// 根据用户消息里的 [[r253:<cmd>]] 指令执行对应的控时流式、工具调用、OpenAI 代理透传、子代理穿插、重试、中断或排队场景。
import '../../fake-workspace-trust.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  return eq === undefined ? undefined : eq.slice(n.length + 1);
};

if (argv.includes('--version') || argv.includes('-v')) { console.log('99.0.0 (Claude Code)'); process.exit(0); }
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }

const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const TITLE_GEN = /cgui-title/.test(cwd);
const encodeProjectDir = (p) => p.replace(/[^a-zA-Z0-9-]/g, '-');
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', encodeProjectDir(cwd));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const VERSION = '2.1.345';
let curModel = argOf('--model') || 'claude-sonnet-4-6';

const uid = () => crypto.randomUUID();
const stamp = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const out = (o) => { try { process.stdout.write(`${JSON.stringify(o)}\n`); } catch { /* 管道断开 */ } };
const append = (line) => {
  if (TITLE_GEN) return;
  try {
    fs.mkdirSync(PROJ, { recursive: true });
    fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`);
  } catch { /* 忽略 */ }
};
const baseFields = () => ({
  isSidechain: false,
  userType: 'external',
  entrypoint: 'sdk-ts',
  cwd,
  sessionId: sid,
  version: VERSION,
  gitBranch: '',
});

const CAPS = [
  'interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'interrupt_send_now_v1',
  'interrupt_requeue_taken_v1', 'msg_lifecycle_v1', 'request_marker_lists_v1',
  'lifecycle_idle_v1',
];

let lastUuid = null;
try {
  for (const line of fs.readFileSync(TRANSCRIPT, 'utf8').split('\n')) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj.uuid === 'string' && obj.uuid) lastUuid = obj.uuid;
    } catch { /* 跳过 */ }
  }
} catch { /* 新会话 */ }

const makeUsage = (outputTokens, { input = 120, cacheRead = 5120, cacheCreate = 340 } = {}) => ({
  input_tokens: input,
  output_tokens: outputTokens,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheCreate,
});

const emitInit = () => out({
  type: 'system', subtype: 'init', session_id: sid, cwd, model: curModel,
  tools: ['Bash'], mcp_servers: [], permissionMode: 'default',
  claude_code_version: VERSION, capabilities: CAPS, uuid: uid(),
});

const emitStatusReq = (uuids) => out({
  type: 'system', subtype: 'status', status: 'requesting',
  session_id: sid, uuid: uid(), user_message_uuids: uuids, written_at: stamp(),
});

const emitLifecycle = (uuid, state) => {
  if (uuid) out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: uid(), session_id: sid });
};

const emitStream = (event, parentToolUseId = null) => out({
  type: 'stream_event', event, session_id: sid, parent_tool_use_id: parentToolUseId, uuid: uid(),
});

function writeUserRecord(content, userUuid = uid(), extra = {}) {
  if (lastUuid === null && !argOf('--resume') && typeof content === 'string') {
    append({ type: 'summary', summary: content.slice(0, 40) || 'R253 会话', leafUuid: userUuid });
  }
  append({
    ...baseFields(),
    parentUuid: lastUuid,
    promptId: `p-${uid().slice(0, 8)}`,
    type: 'user',
    isMeta: false,
    message: { role: 'user', content },
    uuid: userUuid,
    timestamp: stamp(),
    permissionMode: 'default',
    promptSource: 'sdk',
    ...extra,
  });
  lastUuid = userUuid;
  return userUuid;
}

function emitAndWriteAssistant({ msgId, content, stopReason, usage, asstUuid = uid(), parentToolUseId = null, writeDisk = true }) {
  const message = {
    id: msgId,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: asstUuid, parent_tool_use_id: parentToolUseId, message });
  if (writeDisk && !parentToolUseId) {
    append({
      ...baseFields(),
      parentUuid: lastUuid,
      type: 'assistant',
      uuid: asstUuid,
      timestamp: stamp(),
      effort: 'high',
      requestId: `req_${msgId}`,
      message,
    });
    lastUuid = asstUuid;
  }
  return asstUuid;
}

function emitAndWriteToolResult(toolUseId, text) {
  const trUuid = uid();
  const content = [{ type: 'tool_result', tool_use_id: toolUseId, content: text, is_error: false }];
  out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content } });
  append({
    ...baseFields(),
    parentUuid: lastUuid,
    type: 'user',
    isMeta: false,
    uuid: trUuid,
    timestamp: stamp(),
    message: { role: 'user', content },
    toolUseResult: { stdout: text, stderr: '', interrupted: false },
  });
  lastUuid = trUuid;
  return trUuid;
}

function writeTurnDuration(durationMs) {
  const dUuid = uid();
  append({
    ...baseFields(),
    parentUuid: lastUuid,
    type: 'system',
    subtype: 'turn_duration',
    durationMs: Math.round(durationMs),
    isMeta: false,
    uuid: dUuid,
    timestamp: stamp(),
  });
  lastUuid = dUuid;
}

function emitSuccessResult({ text, durationMs, numTurns = 1, usage }) {
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sid,
    uuid: uid(),
    result: text,
    duration_ms: Math.round(durationMs),
    num_turns: numTurns,
    total_cost_usd: 0.0025,
    usage,
  });
}

function emitErrorResult({ errors = ['upstream_error'], durationMs = 200, usage = makeUsage(0) }) {
  out({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    stop_reason: 'end_turn',
    session_id: sid,
    uuid: uid(),
    result: '',
    duration_ms: Math.round(durationMs),
    num_turns: 1,
    total_cost_usd: 0,
    usage,
    errors,
  });
}

/** 标准单步文本流式推送，支持自定义 TTFT、解码耗时、chunk 数、outputTokens、文本内容和固定 message.id。 */
async function streamTextStep({
  msgId = `msg_${uid().slice(0, 12)}`,
  ttftMs = 300,
  decodeMs = 1000,
  chunks = 5,
  outputTokens = 100,
  textPrefix = 'R253-REPLY',
  chunkText = null,
  usageOpts = {},
  onBetweenChunks = null,
}) {
  const initUsage = makeUsage(1, usageOpts);
  const finalUsage = makeUsage(outputTokens, usageOpts);
  emitStream({
    type: 'message_start',
    message: { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, stop_sequence: null, usage: initUsage },
  });
  if (ttftMs > 0) await sleep(ttftMs);
  emitStream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  let fullText = '';
  const n = Math.max(1, chunks);
  const stepGap = n > 1 ? decodeMs / (n - 1) : decodeMs;
  for (let i = 0; i < n; i += 1) {
    const piece = chunkText ? chunkText(i, n) : `${i === 0 ? `${textPrefix} ` : ''}片段${i + 1}。`;
    fullText += piece;
    emitStream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
    if (onBetweenChunks) await onBetweenChunks(i, n);
    if (i < n - 1 && stepGap > 0) await sleep(stepGap);
  }
  if (n === 1 && decodeMs > 0) await sleep(decodeMs);
  emitStream({ type: 'content_block_stop', index: 0 });
  emitStream({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens } });
  emitStream({ type: 'message_stop' });
  const asstUuid = emitAndWriteAssistant({
    msgId,
    content: [{ type: 'text', text: fullText }],
    stopReason: 'end_turn',
    usage: finalUsage,
  });
  return { msgId, asstUuid, text: fullText, usage: finalUsage };
}

/** 标准工具调用步流式推送（推送 input_json_delta）。 */
async function streamToolStep({
  msgId = `msg_${uid().slice(0, 12)}`,
  toolId = `toolu_${crypto.randomBytes(6).toString('hex')}`,
  toolName = 'Bash',
  ttftMs = 300,
  decodeMs = 700,
  chunks = 4,
  outputTokens = 50,
  cmdText = 'echo r253-tool-ok',
}) {
  const initUsage = makeUsage(1);
  const finalUsage = makeUsage(outputTokens);
  const fullJson = JSON.stringify({ command: cmdText, description: 'R253 控时工具步骤' });
  const parts = [];
  const n = Math.max(1, chunks);
  const per = Math.max(1, Math.ceil(fullJson.length / n));
  for (let i = 0; i < fullJson.length; i += per) parts.push(fullJson.slice(i, i + per));
  emitStream({
    type: 'message_start',
    message: { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, stop_sequence: null, usage: initUsage },
  });
  if (ttftMs > 0) await sleep(ttftMs);
  emitStream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolId, name: toolName, input: {} } });
  const gap = parts.length > 1 ? decodeMs / (parts.length - 1) : decodeMs;
  for (let i = 0; i < parts.length; i += 1) {
    emitStream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: parts[i] } });
    if (i < parts.length - 1 && gap > 0) await sleep(gap);
  }
  if (parts.length === 1 && decodeMs > 0) await sleep(decodeMs);
  emitStream({ type: 'content_block_stop', index: 0 });
  emitStream({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: outputTokens } });
  emitStream({ type: 'message_stop' });
  const input = JSON.parse(fullJson);
  const asstUuid = emitAndWriteAssistant({
    msgId,
    content: [{ type: 'tool_use', id: toolId, name: toolName, input }],
    stopReason: 'tool_use',
    usage: finalUsage,
  });
  return { msgId, toolId, asstUuid, usage: finalUsage };
}

function readSettingsEnv() {
  try {
    const raw = fs.readFileSync(path.join(process.env.HOME || '.', '.claude', 'settings.json'), 'utf8');
    const obj = JSON.parse(raw);
    return (obj && typeof obj.env === 'object' && obj.env) ? obj.env : {};
  } catch {
    return {};
  }
}

const DENIED_PROXY_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);

/** 经隔离后端的进程内 OpenAI 兼容转换代理（ANTHROPIC_BASE_URL）真实发起流式请求，并把代理 SSE 实时转发为 stream_event。 */
async function runViaOpenAIProxy({ withTool = false, promptText }) {
  const senv = readSettingsEnv();
  const base = process.env.ANTHROPIC_BASE_URL || senv.ANTHROPIC_BASE_URL;
  if (!base) {
    throw new Error('ANTHROPIC_BASE_URL 未配置，无法调用进程内 OpenAI 兼容转换代理');
  }
  const parsed = new URL(base);
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
    throw new Error(`拒绝访问非回环代理地址: ${base}`);
  }
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (DENIED_PROXY_PORTS.has(port)) {
    throw new Error(`拒绝访问受保护端口的代理地址: ${base}`);
  }
  const cleanBase = base.replace(/\/+$/, '');
  const endpoint = cleanBase.endsWith('/v1') ? `${cleanBase}/messages` : `${cleanBase}/v1/messages`;
  const apiKey = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || senv.ANTHROPIC_API_KEY || senv.ANTHROPIC_AUTH_TOKEN || 'sk-fake-r253';
  const body = {
    model: curModel,
    max_tokens: 1024,
    stream: true,
    messages: [{ role: 'user', content: promptText }],
  };
  if (withTool) {
    body.tools = [{
      name: 'run_check',
      description: 'Run a diagnostic command',
      input_schema: {
        type: 'object',
        properties: { cmd: { type: 'string' }, note: { type: 'string' } },
        required: ['cmd'],
      },
    }];
  }
  const t0 = Date.now();
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      'x-api-key': apiKey,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`OpenAI proxy HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let msgId = `msg_oa_${uid().slice(0, 10)}`;
  let stopReason = 'end_turn';
  let usage = makeUsage(0);
  const blocksByIndex = new Map();

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataLines = frame.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
      if (!dataLines.length) continue;
      const raw = dataLines.join('\n');
      if (raw === '[DONE]') continue;
      let ev;
      try { ev = JSON.parse(raw); } catch { continue; }
      emitStream(ev);
      if (ev.type === 'message_start' && ev.message) {
        if (ev.message.id) msgId = ev.message.id;
        if (ev.message.usage) usage = { ...usage, ...ev.message.usage };
      } else if (ev.type === 'content_block_start' && ev.content_block) {
        const b = ev.content_block;
        if (b.type === 'text') blocksByIndex.set(ev.index, { type: 'text', text: b.text || '' });
        else if (b.type === 'thinking') blocksByIndex.set(ev.index, { type: 'thinking', thinking: b.thinking || '' });
        else if (b.type === 'tool_use') blocksByIndex.set(ev.index, { type: 'tool_use', id: b.id, name: b.name, _rawJson: '' });
      } else if (ev.type === 'content_block_delta' && ev.delta) {
        const cur = blocksByIndex.get(ev.index);
        if (cur) {
          if (ev.delta.type === 'text_delta') cur.text += ev.delta.text || '';
          else if (ev.delta.type === 'thinking_delta') cur.thinking += ev.delta.thinking || '';
          else if (ev.delta.type === 'input_json_delta') cur._rawJson += ev.delta.partial_json || '';
        }
      } else if (ev.type === 'message_delta') {
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        if (ev.usage) usage = { ...usage, ...ev.usage };
      }
    }
  }

  const content = [...blocksByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, b]) => {
      if (b.type === 'tool_use') {
        let input = {};
        try { input = JSON.parse(b._rawJson || '{}'); } catch { input = {}; }
        return { type: 'tool_use', id: b.id, name: b.name, input };
      }
      return b;
    });
  if (!content.length) content.push({ type: 'text', text: 'R253-OA-EMPTY' });
  emitAndWriteAssistant({ msgId, content, stopReason, usage });
  const dur = Date.now() - t0;
  writeTurnDuration(dur);
  append({ type: 'last-prompt', lastPrompt: promptText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
  emitSuccessResult({
    text: content.filter((b) => b.type === 'text').map((b) => b.text).join('') || 'tool_done',
    durationMs: dur,
    usage,
  });
}

let interruptGate = null;
const waitInterrupt = () => new Promise((r) => { interruptGate = r; });

async function runRound(item) {
  const userText = String(item.text || '');
  const userUuid = item.uuid || uid();
  if (TITLE_GEN) {
    emitInit();
    const u = makeUsage(12);
    emitAndWriteAssistant({ msgId: `msg_title_${uid().slice(0, 6)}`, content: [{ type: 'text', text: 'R253 标题' }], stopReason: 'end_turn', usage: u, writeDisk: false });
    emitSuccessResult({ text: 'R253 标题', durationMs: 20, usage: u });
    return;
  }

  emitLifecycle(item.uuid, 'started');
  const trimmed = userText.trim();
  if (trimmed === '/compact') {
    writeUserRecord(userText, userUuid);
    emitInit();
    out({ type: 'system', subtype: 'compact_boundary', session_id: sid, uuid: uid(), compact_metadata: { trigger: 'manual', pre_tokens: 1200 } });
    emitSuccessResult({ text: '', durationMs: 80, usage: makeUsage(0, { input: 0, cacheRead: 0, cacheCreate: 0 }) });
    emitLifecycle(item.uuid, 'completed');
    return;
  }

  writeUserRecord(userText, userUuid);
  emitInit();
  emitStatusReq([userUuid]);

  const m = /\[\[r253:([^\]]+)\]\]/.exec(userText);
  const spec = m ? m[1] : 'default';
  const tStart = Date.now();

  try {
    if (spec === 'single-stream') {
      // 行为 1: 1500ms TTFT + 1000ms 纯解码吐 100 tok (~100 tok/s vs 全请求 ~40 tok/s)
      const r = await streamTextStep({ ttftMs: 1500, decodeMs: 1000, chunks: 5, outputTokens: 100, textPrefix: 'R253-T01' });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else if (spec === 'thinking-then-text') {
      // 行为 2: 800ms TTFT + 800ms thinking_delta + 400ms text_delta, 总 120 tok (~100 tok/s)
      const msgId = `msg_${uid().slice(0, 12)}`;
      const finalUsage = makeUsage(120);
      emitStream({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, stop_sequence: null, usage: makeUsage(1) } });
      await sleep(800);
      emitStream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
      let thinkText = '';
      for (let i = 0; i < 4; i += 1) {
        const p = `思考段${i + 1}。`;
        thinkText += p;
        emitStream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: p } });
        if (i < 3) await sleep(266);
      }
      emitStream({ type: 'content_block_stop', index: 0 });
      emitStream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
      let bodyText = '';
      for (let i = 0; i < 3; i += 1) {
        const p = i === 0 ? 'R253-T02 正文开始。' : `正文段${i + 1}。`;
        bodyText += p;
        emitStream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: p } });
        if (i < 2) await sleep(200);
      }
      emitStream({ type: 'content_block_stop', index: 1 });
      emitStream({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 120 } });
      emitStream({ type: 'message_stop' });
      emitAndWriteAssistant({
        msgId,
        content: [{ type: 'thinking', thinking: thinkText, signature: 'r253-sig' }, { type: 'text', text: bodyText }],
        stopReason: 'end_turn',
        usage: finalUsage,
      });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: bodyText, durationMs: dur, usage: finalUsage });
    } else if (spec === 'tool-multi-step') {
      // 行为 3: 步1调工具(300ms TTFT + 700ms 50tok) -> 工具等待 2500ms -> 步2流式(300ms TTFT + 1300ms 200tok)
      const s1 = await streamToolStep({ ttftMs: 300, decodeMs: 700, chunks: 4, outputTokens: 50 });
      await sleep(2500);
      emitAndWriteToolResult(s1.toolId, 'r253 tool output ok');
      const s2 = await streamTextStep({ ttftMs: 300, decodeMs: 1300, chunks: 6, outputTokens: 200, textPrefix: 'R253-T03' });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: s2.text, durationMs: dur, numTurns: 2, usage: makeUsage(250) });
    } else if (spec === 'mixed-tier') {
      // 行为 4: 步1极短全请求(1400ms TTFT + 80ms 10tok) + 步2长流式(200ms TTFT + 1000ms 200tok)
      const s1 = await streamToolStep({ ttftMs: 1400, decodeMs: 80, chunks: 2, outputTokens: 10 });
      await sleep(100);
      emitAndWriteToolResult(s1.toolId, 'quick tool ok');
      const s2 = await streamTextStep({ ttftMs: 200, decodeMs: 1000, chunks: 5, outputTokens: 200, textPrefix: 'R253-T04' });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: s2.text, durationMs: dur, numTurns: 2, usage: makeUsage(210) });
    } else if (spec === 'short-whole') {
      // 行为 5: 极短回复(900ms TTFT + 120ms 解码 5 tok -> 全请求 ~4.9 tok/s)
      const r = await streamTextStep({ ttftMs: 900, decodeMs: 120, chunks: 2, outputTokens: 5, textPrefix: 'R253-T05' });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else if (spec === 'buffered-burst') {
      // 行为 6: 等待 3500ms 后 120ms 内突吐 600 tok (120/3620 = 3.3% < 6%, < 1500ms, >= 500 tok)
      const r = await streamTextStep({ ttftMs: 3500, decodeMs: 120, chunks: 6, outputTokens: 600, textPrefix: 'R253-T06' });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else if (spec === 'fast-true-stream') {
      // 行为 7: 1000ms TTFT + 1600ms 均匀流式吐 600 tok (~375 tok/s, 不触发缓冲突吐)
      const r = await streamTextStep({ ttftMs: 1000, decodeMs: 1600, chunks: 8, outputTokens: 600, textPrefix: 'R253-T07' });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else if (spec === 'openai-lazy') {
      await runViaOpenAIProxy({ withTool: false, promptText: userText });
    } else if (spec === 'openai-tool') {
      await runViaOpenAIProxy({ withTool: true, promptText: userText });
    } else if (spec === 'non-stream-split') {
      // 行为 10: 非流式 + 同 msgId 多块拆条(thinking 40 tok + text 100 tok，共耗时 1200ms)
      await sleep(1200);
      const msgId = `msg_split_${uid().slice(0, 8)}`;
      const u1 = makeUsage(40);
      const u2 = makeUsage(100);
      emitAndWriteAssistant({ msgId, content: [{ type: 'thinking', thinking: '非流式思考块。', signature: 'r253-sig' }], stopReason: null, usage: u1 });
      emitAndWriteAssistant({ msgId, content: [{ type: 'text', text: 'R253-T10 非流式正文块。' }], stopReason: 'end_turn', usage: u2 });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: 'R253-T10 非流式正文块。', durationMs: dur, usage: u2 });
    } else if (spec === 'subagent-mix') {
      // 行为 11a: 主流式期间大量穿插带 parent_tool_use_id 的子代理流式事件(5000 tok)
      const subParent = 'toolu_r253_subagent_1';
      let subSeq = 0;
      const r = await streamTextStep({
        ttftMs: 300,
        decodeMs: 1000,
        chunks: 5,
        outputTokens: 100,
        textPrefix: 'R253-T11A',
        onBetweenChunks: async (i) => {
          subSeq += 1;
          const smid = `msg_sub_${subSeq}`;
          emitStream({ type: 'message_start', message: { id: smid, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, usage: makeUsage(1) } }, subParent);
          emitStream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, subParent);
          emitStream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `子代理噪声${i}` } }, subParent);
          emitStream({ type: 'content_block_stop', index: 0 }, subParent);
          emitStream({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1000 } }, subParent);
          emitStream({ type: 'message_stop' }, subParent);
          emitAndWriteAssistant({ msgId: smid, content: [{ type: 'text', text: `子代理噪声${i}` }], stopReason: 'end_turn', usage: makeUsage(1000), parentToolUseId: subParent, writeDisk: false });
        },
      });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else if (spec === 'retry-discard') {
      // 行为 11b: 先发半截失败请求(1500ms) + api_retry，再发成功请求(400ms TTFT + 1000ms 100tok)
      const failId = `msg_fail_${uid().slice(0, 8)}`;
      emitStream({ type: 'message_start', message: { id: failId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, usage: makeUsage(1) } });
      await sleep(1500);
      emitStream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      emitStream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '半截失败' } });
      out({ type: 'system', subtype: 'api_retry', session_id: sid, uuid: uid(), attempt: 1, error: 'overloaded_error', retry_delay_ms: 50 });
      await sleep(50);
      const r = await streamTextStep({ ttftMs: 400, decodeMs: 1000, chunks: 5, outputTokens: 100, textPrefix: 'R253-T11B' });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else if (spec === 'multi-result-settle') {
      // 行为 12: 带工具耗时的多步流式回合 + 收尾去抖窗内续跑产生两段 result
      const sumStepUsage = (steps) => makeUsage(
        steps.reduce((acc, s) => acc + (s.usage?.output_tokens || 0), 0),
        {
          input: steps.reduce((acc, s) => acc + (s.usage?.input_tokens || 0), 0),
          cacheRead: steps.reduce((acc, s) => acc + (s.usage?.cache_read_input_tokens || 0), 0),
          cacheCreate: steps.reduce((acc, s) => acc + (s.usage?.cache_creation_input_tokens || 0), 0),
        },
      );
      const s1 = await streamToolStep({ ttftMs: 250, decodeMs: 500, chunks: 4, outputTokens: 60 });
      await sleep(1400);
      emitAndWriteToolResult(s1.toolId, 'r253 t12 tool result');
      const s2 = await streamTextStep({ ttftMs: 250, decodeMs: 800, chunks: 5, outputTokens: 120, textPrefix: 'R253-T12-P1' });
      const dur1 = Date.now() - tStart;
      writeTurnDuration(dur1);
      emitSuccessResult({ text: s2.text, durationMs: dur1, numTurns: 2, usage: sumStepUsage([s1, s2]) });
      // 在收尾去抖窗内续跑第二段
      await sleep(120);
      const tSeg2 = Date.now();
      const s3 = await streamTextStep({ ttftMs: 200, decodeMs: 600, chunks: 4, outputTokens: 80, textPrefix: 'R253-T12-P2' });
      const dur2 = Date.now() - tSeg2;
      writeTurnDuration(dur2);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: `${s2.text}\n${s3.text}`, durationMs: dur2, numTurns: 3, usage: sumStepUsage([s1, s2, s3]) });
    } else if (spec === 'skip-duration-turn') {
      // 行为 15: 正常生成旁路，但故意不写 turn_duration 行，交由测试后续追加系统耗时记录
      const r = await streamTextStep({ ttftMs: 300, decodeMs: 700, chunks: 4, outputTokens: 80, textPrefix: 'R253-T15-R1' });
      const dur = Date.now() - tStart;
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else if (spec === 'hang-zero-output') {
      // 行为 16a: 未产出有效输出 token 时被中断
      const msgId = `msg_hang_${uid().slice(0, 8)}`;
      emitStream({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: curModel, content: [], stop_reason: null, usage: makeUsage(0) } });
      await waitInterrupt();
      const itext = '[Request interrupted by user]';
      writeUserRecord([{ type: 'text', text: itext }]);
      out({ type: 'user', session_id: sid, uuid: uid(), parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: itext }] } });
      emitErrorResult({ errors: [], durationMs: Date.now() - tStart, usage: makeUsage(0) });
    } else if (spec === 'upstream-error') {
      // 行为 16b: 上游报错无有效输出
      await sleep(200);
      emitErrorResult({ errors: ['[r253_err] upstream overloaded'], durationMs: 200, usage: makeUsage(0) });
    } else if (spec === 'secret-check') {
      // 行为 18: 回复正文带敏感标记用于断言旁路文件绝不落盘正文/路径/密钥
      const r = await streamTextStep({
        ttftMs: 300,
        decodeMs: 700,
        chunks: 4,
        outputTokens: 70,
        textPrefix: 'R253_SECRET_REPLY_BODY_8822',
      });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else if (spec === 'live-long') {
      // 行为 25a: 持续 ~3.2s 的单步长流式输出（每 200ms 推一段较长文本，供流式状态行持续刷新速率）
      const r = await streamTextStep({
        ttftMs: 250,
        decodeMs: 3200,
        chunks: 16,
        outputTokens: 320,
        textPrefix: 'R253-LIVE-LONG',
        chunkText: (i) => ` [chunk-${String(i + 1).padStart(2, '0')}] The quick brown fox jumps over the lazy dog repeatedly to produce steady streaming tokens.`,
      });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else if (spec === 'live-tool-strip') {
      // 行为 25b: 步1调工具(600ms 60tok) -> 工具等待 3000ms -> 步2流式(2400ms 360tok)
      const s1 = await streamToolStep({ ttftMs: 200, decodeMs: 600, chunks: 4, outputTokens: 60 });
      await sleep(3000);
      emitAndWriteToolResult(s1.toolId, 'r253 live tool ok');
      const s2 = await streamTextStep({
        ttftMs: 200,
        decodeMs: 2400,
        chunks: 12,
        outputTokens: 360,
        textPrefix: 'R253-LIVE-STEP2',
        chunkText: (i) => ` [step2-${String(i + 1).padStart(2, '0')}] Detailed streaming output block after tool execution completed cleanly with steady cadence.`,
      });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: s2.text, durationMs: dur, numTurns: 2, usage: makeUsage(420) });
    } else if (spec.startsWith('custom:')) {
      // 参数化: custom:<ttftMs>:<decodeMs>:<outputTokens>[:<fixedMsgId>]
      const parts = spec.split(':');
      const ttftMs = Number(parts[1] || 300);
      const decodeMs = Number(parts[2] || 800);
      const outputTokens = Number(parts[3] || 100);
      const fixedMsgId = parts[4] || `msg_${uid().slice(0, 12)}`;
      const r = await streamTextStep({
        msgId: fixedMsgId,
        ttftMs,
        decodeMs,
        chunks: Math.max(2, Math.min(8, Math.round(decodeMs / 200))),
        outputTokens,
        textPrefix: `R253-CUSTOM-${outputTokens}`,
      });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    } else {
      const r = await streamTextStep({ ttftMs: 300, decodeMs: 700, chunks: 4, outputTokens: 80, textPrefix: 'R253-DEFAULT' });
      const dur = Date.now() - tStart;
      writeTurnDuration(dur);
      append({ type: 'last-prompt', lastPrompt: userText.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
      emitSuccessResult({ text: r.text, durationMs: dur, usage: r.usage });
    }
  } catch (err) {
    emitErrorResult({ errors: [String(err?.message || err)], durationMs: Date.now() - tStart, usage: makeUsage(0) });
  } finally {
    emitLifecycle(item.uuid, 'completed');
  }
}

try { fs.mkdirSync(CTL, { recursive: true }); } catch { /* 忽略 */ }

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) {
  await runRound({ text: printArg, uuid: uid() });
  process.exit(0);
}

const queue = [];
let running = false;
async function pump() {
  if (running) return;
  running = true;
  while (queue.length > 0) {
    const next = queue.shift();
    await runRound(next);
  }
  running = false;
}

process.on('SIGTERM', () => process.exit(0));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    const req = msg.request || {};
    if (req.subtype === 'set_model' && req.model) curModel = req.model;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    if (/stop|interrupt/.test(String(req.subtype || '')) && interruptGate) {
      const g = interruptGate;
      interruptGate = null;
      g();
    }
    return;
  }
  if (msg.type !== 'user') return;
  const c = msg.message && msg.message.content;
  const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('') : '');
  const itemUuid = msg.uuid || uid();
  queue.push({ text, uuid: itemUuid, priority: msg.priority || null });
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
