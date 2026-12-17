#!/usr/bin/env node
// r197 假命令行(搭法照 r140 的桩件,自成一套)。控制文件都放在 <CTL>/ 下:
//   <sid>.slow-ms  这条会话的回合先静默这么多毫秒再开始(写很大的数 = 无限期按住)
//   <sid>.go       出现就立刻放行(无论 slow-ms 还剩多久)
//   <sid>.chunk    放行第二块;<sid>.done 放行回合收尾
//   <sid>.hold-once  (r197 新增)只按住下一个回合,之后的回合不再按住
//   <sid>.auto     (r197 新增)回合不停在 chunk/done 上,自己跑完
//   <sid>.die      (r197 新增)交互式进程启动后静默 N 毫秒(文件内容,默认 4000),然后不吐任何事件就退出码 1 退出;
//                  只生效一次(读到就删),重新拉起的进程不受影响
// 回合分三段:init → assistant(第 1 块)【等 chunk】→ assistant(第 2 块)【等 done】→ 收尾 + result。
// 回合结束后进程不退出(与真实命令行常驻模式一致)。
// r223 起(仿命令行 2.1.334 的自带队列):init 带能力表(msg_lifecycle_v1);带编号的用户消息依次发 command_lifecycle
// (queued 收到即发、started 回合开始、completed 在 result 之后);回合进行中收到的消息排队:默认优先级的先、priority:'later' 的后,
// 同级合成一轮(文字换行拼接);两轮之间留 1 秒空档(让 <sid>.phase = final 来得及被观察到);
// 回合被按住(<sid>.slow-ms / .hold-once)期间进程一条事件都不吐,收到的 queued 事件攒着,放行后再依次补发。
// 新增观察文件 <sid>.stdin.jsonl:命令行从标准输入收到的每条用户消息 { t, uuid, priority, text }。
import '../../fake-workspace-trust.mjs'; // r249c:应答 `workspace-trust --json`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { encodeProjectDir, live } from './fixtures.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) { console.log('99.0.0 (Claude Code)'); process.exit(0); }
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }
if (['mcp', 'plugin', 'config', 'doctor', 'update'].includes(argv[0])) process.exit(0);

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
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
const MODEL = 'claude-sonnet-4-6';
const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const base = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.267', gitBranch: '', timestamp: stamp() });
const append = (line) => { try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ } };
const phaseFile = (suffix) => path.join(CTL, `${sid}.${suffix}`);
const rmQuiet = (p) => { try { fs.unlinkSync(p); } catch { /* 本来就没有 */ } };
const readRaw = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readNum = (p) => { const t = readRaw(p); return t === null ? null : (Number(t.trim()) || 0); };
const slowMsFor = (s) => {
  const per = readNum(path.join(CTL, `${s}.slow-ms`));
  return per === null ? (readNum(path.join(CTL, 'slow-ms')) || 0) : per;
};
// r197:<sid>.hold-once = 只按住"下一个到达闸门的回合"(读到就删),之后的回合(含重新拉起的进程里的)不再被按住。
const waitGate = async (s) => {
  const t0 = Date.now();
  let limit = null;
  if (fs.existsSync(path.join(CTL, `${s}.hold-once`))) { rmQuiet(path.join(CTL, `${s}.hold-once`)); limit = 3_600_000; }
  for (;;) {
    if (fs.existsSync(path.join(CTL, `${s}.go`))) return;
    if (Date.now() - t0 >= (limit === null ? slowMsFor(s) : limit)) return;
    await sleep(60);
  }
};
const writePhase = (suffix, value) => { try { fs.mkdirSync(CTL, { recursive: true }); fs.writeFileSync(phaseFile(suffix), value || String(Date.now())); } catch { /* 忽略 */ } };
const waitFor = async (suffix) => { while (!fs.existsSync(phaseFile(suffix))) await sleep(60); };

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
const oneShot = Boolean(printArg) && !argv.includes('--input-format');

try {
  fs.mkdirSync(CTL, { recursive: true });
  fs.appendFileSync(path.join(CTL, 'argv.log'), `${stamp()} pid=${process.pid} argv=${JSON.stringify(argv)}\n`);
  if (!oneShot) fs.writeFileSync(path.join(CTL, `${sid}.started`), `${stamp()} pid=${process.pid}`);
} catch { /* 忽略 */ }

// r197:启动即死。进程起来后一条事件都不吐,静默一阵就退出(模拟"命令行进程在吐出第一条事件之前就退出")。
if (!oneShot) {
  const dieRaw = readRaw(path.join(CTL, `${sid}.die`));
  if (dieRaw !== null) {
    rmQuiet(path.join(CTL, `${sid}.die`));
    await sleep(Number(dieRaw.trim()) || 4000);
    process.stderr.write('r197 fake claude: 启动即退出\n');
    process.exit(1);
  }
}

const assistantMsg = (text) => ({ id: `msg_r197_${crypto.randomBytes(4).toString('hex')}`, type: 'message', role: 'assistant', model: MODEL,
  content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: USAGE });
const CAPS = ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'msg_lifecycle_v1', 'lifecycle_idle_v1'];
let holding = false;            // 回合被按住(命令行"没初始化完")期间为 true:不吐任何事件
const heldEvents = [];
const emit = (o) => { if (holding) heldEvents.push(o); else out(o); };
const lifecycle = (uuid, state) => { if (uuid) emit({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: crypto.randomUUID(), session_id: sid }); };
const say = (text) => { const msg = assistantMsg(text); out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: msg }); append({ ...base(), type: 'assistant', uuid: crypto.randomUUID(), parentUuid: null, message: msg }); };

async function round(userText, uuids = []) {
  uuids.forEach((u) => lifecycle(u, 'started'));
  append({ type: 'summary', summary: String(userText || '').slice(0, 40) || '新会话', leafUuid: crypto.randomUUID() });
  append({ ...base(), type: 'user', uuid: crypto.randomUUID(), parentUuid: null, message: { role: 'user', content: userText } });
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', claude_code_version: '2.1.267', capabilities: CAPS, uuid: crypto.randomUUID() });
  for (const s of ['chunk', 'done', 'go']) rmQuiet(phaseFile(s));
  say(live.chunk1(sid, userText));
  writePhase('phase', 'chunk1');
  const auto = () => oneShot || fs.existsSync(path.join(CTL, `${sid}.auto`));   // r197:<sid>.auto = 回合不停在 chunk/done 上,自己跑完
  if (!auto()) await waitFor('chunk');
  say(live.chunk2(sid));
  writePhase('phase', 'chunk2');
  if (!auto()) await waitFor('done');
  say(live.final(sid));
  writePhase('phase', 'final');
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(),
    result: 'R197-FINAL', duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  writePhase('phase', 'final');
  uuids.forEach((u) => lifecycle(u, 'completed'));
}

if (oneShot) { await round(printArg); process.exit(0); }

const queue = [];   // { text, uuid, priority }
let running = false;
/** 取下一批:默认优先级的先、later 的后;同级的合成一轮(文字按推入顺序换行拼接)。 */
const nextBatch = () => {
  if (!queue.length) return null;
  const lvl = queue.some((q) => q.priority !== 'later') ? (q) => q.priority !== 'later' : (q) => q.priority === 'later';
  const batch = queue.filter(lvl);
  batch.forEach((q) => queue.splice(queue.indexOf(q), 1));
  return batch;
};
const pump = async () => {
  if (running) return; running = true;
  let first = true;
  for (let batch = nextBatch(); batch; batch = nextBatch()) {
    if (!first) await sleep(1000);   // 两轮之间的空档
    first = false;
    holding = true;
    await waitGate(sid);
    holding = false;
    heldEvents.splice(0).forEach((o) => out(o));
    await round(batch.map((q) => q.text).join('\n'), batch.map((q) => q.uuid).filter(Boolean));
  }
  running = false;
};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') { out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } }); return; }
  if (msg.type !== 'user') return;
  const c = msg.message && msg.message.content;
  const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.text || '').join('') : '');
  const uuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
  const priority = typeof msg.priority === 'string' ? msg.priority : null;
  try { fs.appendFileSync(phaseFile('stdin.jsonl'), `${JSON.stringify({ t: Date.now(), uuid, priority, text })}\n`); } catch { /* 忽略 */ }
  queue.push({ text, uuid, priority });
  void pump();               // 先让 pump 进入"按住"状态(同步),再发 queued:被按住期间 queued 攒在 heldEvents 里
  lifecycle(uuid, 'queued');
});
rl.on('close', () => process.exit(0));
