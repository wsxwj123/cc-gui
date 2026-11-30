#!/usr/bin/env node
// r146 假 claude CLI:由 r140 的桩件复制而来(**r140 / r118 原目录只读**)。r146 只改了一处:错误注入的
// result 改成真实 CLI 的「API 错误」形态(见下方 errText 处)。以下是 r140 原注释:
// r140 假 claude CLI(由 r118 的桩件复制而来,**r118 原目录只读**)。
// 原有行为一字不动,只加三样 r140 需要的"按会话"控制能力(契约 §2 要求):
//   1) 按会话的慢启动/闸门:<CTL>/<sid>.slow-ms 覆盖全局 slow-ms;<CTL>/<sid>.go 可提前放行。
//      —— "A 先不产出(憋住)、B 保持连接中" 必须能分别控制,全局 slow-ms 做不到。
//   2) 按会话的用量注入:<CTL>/<sid>.usage(JSON)覆盖上报的 token 用量(探超窗横幅)。
//   3) 按会话的错误注入:<CTL>/<sid>.error(文本)让本回合以 error result 收场(探错误提示)。
// 没放这些控制文件时,与 r118 桩件逐字等价。
//
// 回合切三段:init → assistant(第 1 块)【等 <sid>.chunk】→ assistant(第 2 块)【等 <sid>.done】→ 收尾 + result
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { encodeProjectDir, live } from './fixtures.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) { console.log('99.0.0 (Claude Code)'); process.exit(0); }
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }
// 子命令(mcp list / plugin list):不是回合,立刻空手退出,别挂在 stdin 上
if (['mcp', 'plugin', 'config', 'doctor', 'update'].includes(argv[0])) process.exit(0);

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
// 实测宿主两种写法都会用:`--resume <sid>` 与 `--resume=<sid>`
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1];
  const prefixed = argv.find((a) => a.startsWith(`${n}=`));
  return prefixed ? prefixed.slice(n.length + 1) : undefined;
};
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', encodeProjectDir(cwd));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
// r217 起(改法甲,跟上真实命令行 2.1.331 的原生回退与撤回;本文件在 r146 / r146b / r146c 三套里各有一份,内容相同):
//   · 每条记录都带 parentUuid、串成一条链,跨进程也接得上:lastUuid 启动时取会话文件里最后一条带编号记录(user / assistant / system / attachment / progress);
//     带 --resume-session-at=<编号> 启动(回退点冷启动)时取该编号。续接后写的第一条记录 parentUuid 就是它。
//   · 带续接参数启动(校验进程)照常应答 initialize;一条消息都没收到就关输入时正常退出(下面 rl.on('close') 本来就是)。本假命令行不做续接参数的校验(其余行为不改)。
//   · control_request:cancel_async_message → 还在排队(队列里、尚未开始)时 {cancelled:true} 且不写提问行,否则 {cancelled:false};
//     带 cancel_queued 的 interrupt → 取消全部排队消息,应答 {still_queued:[],cancelled:[…]};其余请求照旧回成功(应答体改为 {})。
//   · 不输出 command_lifecycle 事件(本假命令行原本就没有),所以服务端账本里这里发出的消息没有终态:回退提交时对它们逐条撤回会各等最多 1.5 秒(并行)。
//   · message.id 全局唯一(UUID)。
let lastUuid = null;
try {
  for (const l of fs.readFileSync(TRANSCRIPT, 'utf8').split('\n')) {
    try { const o = JSON.parse(l); if (o && typeof o.uuid === 'string' && o.uuid && ['user', 'assistant', 'system', 'attachment', 'progress'].includes(o.type)) lastUuid = o.uuid; } catch { /* 跳过坏行 */ }
  }
} catch { /* 新会话 */ }
if (argOf('--resume-session-at') !== undefined) lastUuid = argOf('--resume-session-at');
const MODEL = 'claude-sonnet-4-6';
const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const base = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.267', gitBranch: '', timestamp: stamp() });
const append = (line) => { try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ } };
const phaseFile = (suffix) => path.join(CTL, `${sid}.${suffix}`);
const readRaw = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readNum = (p) => { const t = readRaw(p); return t === null ? null : (Number(t.trim()) || 0); };
// 慢启动开关:控制文件 <CTL>/slow-ms 里写着毫秒数(测试在发消息前放/删)。
// 真实用户机器上挂了很多 MCP,会话进程要十几秒才吐第一条事件 —— 这段"已收到请求但界面上什么都还没吐"
// 的窗口在秒开的桩上不存在,靠这个开关造出来。只作用于交互式回合(不含标题生成那类 -p 调用)。
// r140:先看 <sid>.slow-ms(按会话),没有再退回全局 slow-ms。
const slowMsFor = (s) => {
  const per = readNum(path.join(CTL, `${s}.slow-ms`));
  return per === null ? (readNum(path.join(CTL, 'slow-ms')) || 0) : per;
};
// r140:闸门。慢启动毫秒数没到之前,只要出现 <sid>.go 就立刻放行(可以无限期憋住再精确放行)。
const waitGate = async (s) => {
  const limit = slowMsFor(s);
  const t0 = Date.now();
  for (;;) {
    if (fs.existsSync(path.join(CTL, `${s}.go`))) return;
    if (Date.now() - t0 >= limit) return;
    await sleep(60);
  }
};
const usageNow = () => { const raw = readRaw(path.join(CTL, `${sid}.usage`)); if (!raw) return USAGE; try { return { ...USAGE, ...JSON.parse(raw) }; } catch { return USAGE; } };
const writePhase = (suffix, value) => { try { fs.mkdirSync(CTL, { recursive: true }); fs.writeFileSync(phaseFile(suffix), value || String(Date.now())); } catch { /* 忽略 */ } };
const waitFor = async (suffix) => { while (!fs.existsSync(phaseFile(suffix))) await sleep(60); };
try {
  fs.mkdirSync(CTL, { recursive: true });
  fs.appendFileSync(path.join(CTL, 'argv.log'), `${stamp()} pid=${process.pid} argv=${JSON.stringify(argv)}\n`);
  fs.writeFileSync(path.join(CTL, `${sid}.started`), `${stamp()} pid=${process.pid}`);
} catch { /* 忽略 */ }

const assistantMsg = (text) => ({ id: `msg_r118_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: MODEL,
  content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: usageNow() });
const say = (text) => {
  const msg = assistantMsg(text);
  out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: msg });
  const u = crypto.randomUUID();
  append({ ...base(), type: 'assistant', uuid: u, parentUuid: lastUuid, message: msg });
  lastUuid = u;
};

async function round(userText, userUuid) {
  append({ type: 'summary', summary: String(userText || '').slice(0, 40) || '新会话', leafUuid: crypto.randomUUID() });
  // r216:标准输入消息带非空字符串 uuid 时,提问行沿用它(照真实命令行 2.1.331);没有时随机
  const userRowUuid = (typeof userUuid === 'string' && userUuid) ? userUuid : crypto.randomUUID();
  append({ ...base(), type: 'user', uuid: userRowUuid, parentUuid: lastUuid, message: { role: 'user', content: userText } });
  lastUuid = userRowUuid;
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', capabilities: ['interrupt_cancel_queued_v1'], uuid: crypto.randomUUID() });

  try { fs.unlinkSync(phaseFile('chunk')); fs.unlinkSync(phaseFile('done')); fs.unlinkSync(phaseFile('go')); } catch { /* 本来就没有 */ }
  say(live.chunk1(sid, userText));
  writePhase('phase', 'chunk1');
  await waitFor('chunk');                       // 切走/切回就发生在这段停住里
  say(live.chunk2(sid));
  writePhase('phase', 'chunk2');
  await waitFor('done');
  say(live.final(sid));
  writePhase('phase', 'final');
  // r140:错误注入 —— 有 <sid>.error 就以 error result 收场(文本原样带给宿主,用来探"错误提示挂哪了")
  const errText = readRaw(path.join(CTL, `${sid}.error`));
  if (errText && errText.trim()) {
    // r146:真实 CLI 的 API 错误(签名失效 / 1M 额度被拒等)是 subtype=success + is_error=true + 文案在 result 里
    // (App.jsx 提取 msg 的注释写明了这个形态)。r140 原来的 error_during_execution 形态缺 errors 数组,
    // 服务端 SDK 引擎处理它时自己先崩("reading 'map'"),报错文案根本到不了界面,探不到自动重发。
    out({ type: 'result', subtype: 'success', is_error: true, api_error_status: 400, session_id: sid, uuid: crypto.randomUUID(),
      result: errText.trim(), duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: usageNow() });
    writePhase('phase', 'error');
    return;
  }
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(),
    result: 'R118-FINAL', duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: usageNow() });
  writePhase('phase', 'final');
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await round(printArg); process.exit(0); }

// stdin 不能挡在回合里(控制请求要随时能答),用"回调 + 队列"
const queue = [];
let running = false;
const pump = async () => { if (running) return; running = true; while (queue.length) { await waitGate(sid); const it = queue.shift(); if (it) await round(it.text, it.uuid); } running = false; };
// r217:控制请求。排队 = 还在 queue 里的消息(含慢启动闸门前憋着的那条),已开始处理的不算。
function onControl(msg) {
  const req = msg.request || {};
  let response = {};
  if (req.subtype === 'cancel_async_message') {
    const i = queue.findIndex((q) => q.uuid && q.uuid === req.message_uuid);
    if (i >= 0) { queue.splice(i, 1); response = { cancelled: true }; } else response = { cancelled: false };
  } else if (req.subtype === 'interrupt' && req.cancel_queued === true) {
    const cancelled = queue.map((q) => q.uuid).filter(Boolean);
    queue.length = 0;
    response = { still_queued: [], cancelled };
  }
  out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') { onControl(msg); return; }
  if (msg.type !== 'user') return;
  const c = msg.message && msg.message.content;
  queue.push({ text: typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.text || '').join('') : ''), uuid: msg.uuid });
  void pump();
});
rl.on('close', () => process.exit(0));
