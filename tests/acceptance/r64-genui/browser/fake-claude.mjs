#!/usr/bin/env node
// 假 claude CLI。**只**用于浏览器验收测试:让"回合开始 / 边写边发 / 回合结束"可控,
// 从而能测排队、流式渲染、状态存活。它不碰 CC-GUI 的任何实现,只说 stream-json。
//
// 遥控信号(目录由 CGUI_FAKE_CLAUDE_DIR 指定,测试往里放文件):
//   script.txt  本回合模型要"写"出来的正文(可含 ```cgui-ui 围栏)
//   hold        存在时:正文写完后**不结束回合**(会话保持忙),删掉才收尾
//   started     本文件被调起过一次就会写(用来把"实现没接上"和"断言失败"分开)
//   chunk       每次吐多少个字符(整数,默认 40)。几十 KB 的正文按默认值要吐几分钟
//   tools.json  正文之后再发的工具调用 [{name,input,result,ask}];ask:true 时发出调用后
//               先向宿主要一次权限(control_request can_use_tool),等到答复或超时再发结果
//
// 协议形态刻意"多发一点":partial 事件与整条 assistant 快照都发,
// 免得因为 CC-GUI 只认其中一种就整批测试失败。
import '../../fake-workspace-trust.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const argv = process.argv.slice(2);
const argOf = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

// 自报一个高于任何真实上游的版本号:版本比较永不判定"有新版",
// 「🎉 发现新版本」那层 z-200 弹窗就不会异步弹出来砸中在飞的点击。
// (它只由内存 state 门控,没有可预置的存储位,所以只能从比较的输入端掐。)
if (argv.includes('--version') || argv.includes('-v')) { console.log('99.0.0 (Claude Code)'); process.exit(0); }

const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try { fs.mkdirSync(CTL, { recursive: true }); fs.writeFileSync(path.join(CTL, 'started'), String(Date.now())); } catch { /* 忽略 */ }

const projDir = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[/\\]/g, '-'));
const transcript = path.join(projDir, `${sid}.jsonl`);
// 带 --no-session-persistence 时真 CLI 不写会话记录。宿主给会话起标题就是这样调的,cwd 是用完即删的临时目录;
// 照写的话侧栏会多出一个指向已删目录的工作区,后面的用例点「新建」可能点进它,发消息报「工作目录不存在」。
const persist = !argv.includes('--no-session-persistence');
function append(line) {
  if (!persist) return;
  try { fs.mkdirSync(projDir, { recursive: true }); fs.appendFileSync(transcript, JSON.stringify(line) + '\n'); } catch { /* 忽略 */ }
}
const stamp = () => new Date().toISOString();

// 向宿主要答复(权限请求)。答复由下方 stdin 的 'line' 监听按 request_id 送回;超时按没答复处理。
const pending = new Map();
function askHost(request, timeoutMs) {
  const id = `r64req_${crypto.randomBytes(5).toString('hex')}`;
  out({ type: 'control_request', request_id: id, request });
  return new Promise((resolve) => {
    const t = setTimeout(() => { pending.delete(id); resolve(null); }, timeoutMs);
    pending.set(id, (resp) => { clearTimeout(t); resolve(resp); });
  });
}

async function turn(userText) {
  const uUuid = crypto.randomUUID();
  // 真 CLI 的 transcript 在首个 user 之前压着一摞元数据行,所以任何真会话都 ≥3 行;
  // 产品侧据此把"少于 3 行"当空会话滤掉(server/services/session-reader.js)。
  // 假 CLI 原来每回合只写 user+assistant 两行,于是造出来的会话进不了侧栏,
  // 刷新后所有历史断言全超时。补一条元数据行,把仿真度补齐(不是放宽产品的防御)。
  append({ type: 'summary', summary: (userText || '').slice(0, 40) || '新会话', leafUuid: uUuid });
  append({ type: 'user', uuid: uUuid, parentUuid: null, sessionId: sid, cwd, timestamp: stamp(),
    message: { role: 'user', content: [{ type: 'text', text: userText }] } });

  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: 'claude-sonnet-4-6',
    tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });

  let text = 'ok';
  try { text = fs.readFileSync(path.join(CTL, 'script.txt'), 'utf8'); } catch { /* 用默认 */ }

  const msgId = 'msg_' + crypto.randomBytes(8).toString('hex');
  out({ type: 'stream_event', session_id: sid, uuid: crypto.randomUUID(),
    event: { type: 'message_start', message: { id: msgId, role: 'assistant', model: 'claude-sonnet-4-6', content: [], usage: { input_tokens: 10, output_tokens: 0 } } } });
  out({ type: 'stream_event', session_id: sid, uuid: crypto.randomUUID(),
    event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });

  // 逐块吐字:让"流式期"是真的流式(每块之间留出渲染时间)
  let CH = 40;
  try { const n = parseInt(fs.readFileSync(path.join(CTL, 'chunk'), 'utf8'), 10); if (n > 0) CH = n; } catch { /* 用默认 */ }
  let acc = '';
  for (let i = 0; i < text.length; i += CH) {
    const piece = text.slice(i, i + CH);
    acc += piece;
    out({ type: 'stream_event', session_id: sid, uuid: crypto.randomUUID(),
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } } });
    out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null,
      message: { id: msgId, role: 'assistant', model: 'claude-sonnet-4-6', type: 'message',
        content: [{ type: 'text', text: acc }], stop_reason: null, usage: { input_tokens: 10, output_tokens: i / CH } } });
    await sleep(60);
  }
  out({ type: 'stream_event', session_id: sid, uuid: crypto.randomUUID(), event: { type: 'content_block_stop', index: 0 } });

  // 工具结果卡片 / 子代理结果:测"只读面"的围栏用(tools.json 由测试放进遥控目录)
  let tools = [];
  try { tools = JSON.parse(fs.readFileSync(path.join(CTL, 'tools.json'), 'utf8')); } catch { /* 没有就不发 */ }
  for (const t of tools) {
    const tuid = 'toolu_' + crypto.randomBytes(8).toString('hex');
    out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(),
      message: { id: msgId, role: 'assistant', type: 'message', model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id: tuid, name: t.name || 'Task', input: t.input || {} }], stop_reason: 'tool_use' } });
    append({ ...{ isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.227' },
      type: 'assistant', uuid: crypto.randomUUID(), parentUuid: uUuid, timestamp: stamp(),
      message: { id: msgId, role: 'assistant', model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id: tuid, name: t.name || 'Task', input: t.input || {} }] } });
    await sleep(80);
    if (t.ask) {
      await askHost({ subtype: 'can_use_tool', tool_name: t.name || 'Task', input: t.input || {},
        tool_use_id: tuid, permission_suggestions: [] }, 45_000);
    }
    out({ type: 'user', session_id: sid, uuid: crypto.randomUUID(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tuid, content: t.result || '' }] } });
    append({ ...{ isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.227' },
      type: 'user', uuid: crypto.randomUUID(), parentUuid: uUuid, timestamp: stamp(),
      toolUseResult: t.result || '',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tuid, content: t.result || '' }] } });
    await sleep(80);
  }

  // hold:回合不结束,会话保持"忙"
  while (fs.existsSync(path.join(CTL, 'hold'))) await sleep(80);

  out({ type: 'stream_event', session_id: sid, uuid: crypto.randomUUID(),
    event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: text.length } } });
  append({ type: 'assistant', uuid: crypto.randomUUID(), parentUuid: uUuid, sessionId: sid, cwd, timestamp: stamp(),
    message: { id: msgId, role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text }] } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(),
    result: text, duration_ms: 100, num_turns: 1, total_cost_usd: 0,
    usage: { input_tokens: 10, output_tokens: text.length, cache_read_input_tokens: 0 } });
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await turn(printArg); process.exit(0); }

const rl = readline.createInterface({ input: process.stdin });
// 回合进行中下面的 for await 停在 turn() 里,读不到宿主对权限请求的答复;另挂一个监听专收答复。
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type !== 'control_response') return;
  const id = msg.response && msg.response.request_id;
  const fn = id && pending.get(id);
  if (fn) { pending.delete(id); fn(msg.response); }
});
for await (const line of rl) {
  if (!line.trim()) continue;
  let msg; try { msg = JSON.parse(line); } catch { continue; }
  if (msg.type === 'control_request') { out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } }); continue; }
  if (msg.type !== 'user') continue;
  const c = msg.message && msg.message.content;
  const txt = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.text || '').join('') : '');
  await turn(txt);
}
process.exit(0);
