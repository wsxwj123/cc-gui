// 假上游(Anthropic Messages 协议),在测试进程里起,只听 127.0.0.1:7762。
// 记录每个请求:种类(side 旁问 / main 主回合 / other 标题等)、模型、逐条消息的文字、开始/结束/被客户端断开的时刻。
// 回复由请求里的暗号决定:
//   旁问:E500 -> 500(x-should-retry:false);R529 -> 同暗号前两次 529、第三次成功;HANG -> 挂起不回;其余 -> 短正文 BTWOK<序号>
//   主回合:SLOW10 -> 10 段 [S0]..[S9],每 1 秒一段;BASH7 -> 先调 Bash(sleep 7)、拿到结果后再回正文;其余 -> MAINREPLY<序号>
import http from 'node:http';

export const SIDE_MARK = 'This is a side question'; // 命令行原生旁问的标记;另起一次性命令行的旧做法用 [旁问] 包裹,也算旁问请求
const flat = (c) => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b?.type === 'text' ? b.text : b?.type === 'tool_result' ? (typeof b.content === 'string' ? b.content : JSON.stringify(b.content || '')) : b?.type === 'tool_use' ? `[tool_use ${b.name}]` : '')).join('\n') : ''));
const lastIsToolResult = (ms) => { const m = ms[ms.length - 1]; return Array.isArray(m?.content) && m.content.some((b) => b?.type === 'tool_result'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function startUpstream(port) {
  const records = [];
  const attempts = new Map(); // R529 暗号 -> 已收到次数
  let seq = 0; let mainSeq = 0; let sideSeq = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* 忽略 */ }
    const url = req.url || '';
    if (/count_tokens/.test(url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 12 })); return; }
    if (!/\/v1\/messages/.test(url)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } })); return; }
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const texts = msgs.map((m) => ({ role: m.role, text: flat(m.content) }));
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && !lastIsToolResult([m]));
    const lastText = flat(msgs[msgs.length - 1]?.content);
    const side = lastText.includes(SIDE_MARK) || lastText.includes('[旁问]');
    const kind = side ? 'side' : (Array.isArray(body.tools) && body.tools.length > 0 ? 'main' : 'other');
    const rec = { id: ++seq, kind, nativeMark: side && lastText.includes(SIDE_MARK), model: body.model, texts, lastText, userText: flat(lastUser?.content), t0: Date.now(), reply: null, status: 200, finishedAt: 0, abortedAt: 0, toolResultTurn: kind === 'main' && lastIsToolResult(msgs) };
    records.push(rec);
    res.on('close', () => { if (!res.writableFinished) rec.abortedAt = Date.now(); });
    const id = `msg_r235_${rec.id}`; const model = body.model || 'unknown';
    const head = () => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const start = () => { head(); ev('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }); };
    const finish = (stop = 'end_turn') => { ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 3 } }); ev('message_stop', {}); res.end(); rec.finishedAt = Date.now(); };
    const textOnly = async (parts, gapMs = 0) => {
      rec.reply = parts.join(''); start(); ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      for (let i = 0; i < parts.length; i += 1) { if (i && gapMs) await sleep(gapMs); if (res.destroyed) return; ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: parts[i] } }); }
      ev('content_block_stop', { index: 0 }); finish();
    };
    const fail = (status, type, message, extra = {}) => { rec.status = status; res.writeHead(status, { 'content-type': 'application/json', ...extra }); res.end(JSON.stringify({ type: 'error', error: { type, message } })); rec.finishedAt = Date.now(); };
    if (body.stream !== true) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: '取样标题' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } })); return; }
    if (kind === 'side') {
      const q = rec.lastText;
      if (q.includes('E500')) return fail(500, 'api_error', 'r235 upstream boom', { 'x-should-retry': 'false' });
      if (q.includes('R529')) { const key = (q.match(/R529[A-Z0-9]*/) || ['R529'])[0]; const n = (attempts.get(key) || 0) + 1; attempts.set(key, n); if (n <= 2) return fail(529, 'overloaded_error', 'r235 overloaded', { 'retry-after': '1' }); }
      if (q.includes('HANG')) { head(); res.write(': hang\n\n'); return; }
      sideSeq += 1; return textOnly([`旁问回答BTWOK${sideSeq}`]);
    }
    if (kind === 'main') {
      const u = rec.userText;
      if (u.includes('SLOW10')) return textOnly(Array.from({ length: 10 }, (_, i) => `[S${i}]`), 1000);
      if (u.includes('BASH7')) {
        if (rec.toolResultTurn) return textOnly(['BASH7FINAL']);
        rec.reply = 'tool:Bash'; start();
        ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_r235_${rec.id}`, name: 'Bash', input: {} } });
        ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'sleep 7; echo BASH7DONE', description: 'r235 sleep' }) } });
        ev('content_block_stop', { index: 0 }); return finish('tool_use');
      }
      mainSeq += 1; return textOnly([`MAINREPLY${mainSeq}`]);
    }
    return textOnly(['取样标题']);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({
      records,
      sides: (tag) => records.filter((r) => r.kind === 'side' && r.lastText.includes(tag)),
      mains: (tag) => records.filter((r) => r.kind === 'main' && r.texts.some((t) => t.text.includes(tag))),
      stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
    }));
  });
}
