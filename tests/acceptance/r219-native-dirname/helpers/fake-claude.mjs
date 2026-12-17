#!/usr/bin/env node
// r219 的假命令行:只说 stream-json,按真实命令行的规则把会话记录写进 projects/N(工作目录)/<会话编号>.jsonl:
//   N = 先取真实路径(解开符号链接)→ macOS 上 NFC → 非字母数字换 '-' → 超过 200 字符取前 200 + '-' + 校验码;
//   每行记录的 cwd = 真实路径。(本文件自带一份规则实现,不引用产品代码;与 nname.mjs 同一规则。)
// 一条标准输入用户消息 { type:'user', message:{role:'user',content} } → 写 user 行 → 吐 system/init、assistant、result → 写 assistant 行。
// 页面起标题那次调用(工作目录含 cgui-title):立刻回短标题,不写会话记录。
import '../../fake-workspace-trust.mjs'; // r249c:应答 `workspace-trust --json`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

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
let cwd = process.cwd();
try { cwd = fs.realpathSync.native(cwd); } catch { /* 取不到就用原值 */ }
const TITLE_GEN = /cgui-title/.test(cwd);
function nameOfReal(real) {
  const s = process.platform === 'darwin' ? real.normalize('NFC') : real;
  const c = s.replace(/[^a-zA-Z0-9]/g, '-');
  if (c.length <= 200) return c;
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return `${c.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', nameOfReal(cwd));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const stamp = () => new Date().toISOString();
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId: sid, version: '2.1.331', gitBranch: '' });
const evt = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID() });
const append = (line) => {
  if (TITLE_GEN) return;
  try {
    fs.mkdirSync(PROJ, { recursive: true });
    // 新文件先写一行 summary:没有它会话列表接口不列出这条会话(实测,与目录名无关)。
    if (!fs.existsSync(TRANSCRIPT)) fs.appendFileSync(TRANSCRIPT, `${JSON.stringify({ type: 'summary', summary: 'R219SUM-fake', leafUuid: crypto.randomUUID() })}\n`);
    fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`);
  } catch { /* 忽略 */ }
};

let lastUuid = null;
try {
  for (const l of fs.readFileSync(TRANSCRIPT, 'utf8').split('\n')) {
    try { const o = JSON.parse(l); if (o && typeof o.uuid === 'string' && o.uuid) lastUuid = o.uuid; } catch { /* 跳过坏行 */ }
  }
} catch { /* 新会话 */ }

async function runRound(text, uuid) {
  const u = uuid || crypto.randomUUID();
  append({ parentUuid: lastUuid, isSidechain: false, promptId: crypto.randomUUID(), type: 'user', message: { role: 'user', content: text }, uuid: u, timestamp: stamp(), permissionMode: 'default', userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId: sid, version: '2.1.331', gitBranch: '' });
  lastUuid = u;
  if (TITLE_GEN) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });
    out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { id: `r219_title_${crypto.randomBytes(3).toString('hex')}`, role: 'assistant', model: MODEL, type: 'message', content: [{ type: 'text', text: '短标题' }], stop_reason: 'end_turn', usage: USAGE } });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: '短标题', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
    return;
  }
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', capabilities: ['interrupt_cancel_queued_v1'], uuid: crypto.randomUUID() });
  const id = `r219_fake_${crypto.randomUUID()}`;
  const textUuid = crypto.randomUUID();
  evt({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
  evt({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  const body = 'R219REPLY 回复。';
  evt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: body } });
  evt({ type: 'content_block_stop', index: 0 });
  const content = [{ type: 'text', text: body }];
  out({ type: 'assistant', session_id: sid, uuid: textUuid, parent_tool_use_id: null, message: { id, role: 'assistant', model: MODEL, type: 'message', content, stop_reason: 'end_turn', usage: USAGE } });
  append({ parentUuid: lastUuid, message: { model: MODEL, id, type: 'message', role: 'assistant', content, stop_reason: 'end_turn', stop_sequence: null, usage: USAGE }, requestId: `req_${id}`, type: 'assistant', uuid: textUuid, timestamp: stamp(), ...baseFields() });
  lastUuid = textUuid;
  evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
  evt({ type: 'message_stop' });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: body, duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await runRound(printArg, null); process.exit(0); }

const queue = [];
let running = false;
async function pump() {
  if (running) return;
  running = true;
  while (queue.length) { const q = queue.shift(); await runRound(q.text, q.uuid); }
  running = false;
}
const textOf = (c) => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('') : ''));

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    const req = msg.request || {};
    const reply = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
    if (req.subtype === 'cancel_async_message') { reply({ cancelled: false }); return; }
    reply({});
    return;
  }
  if (msg.type !== 'user') return;
  queue.push({ text: textOf(msg.message && msg.message.content), uuid: typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null });
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
