// 假上游(Anthropic Messages 协议),在测试进程里起,只听 127.0.0.1。
// 只记录主请求(带工具定义的那种)里 messages 的结构:角色、内容块种类、调用/结果编号、文字里的 SPK 标记。不记录请求头与其他文字。
// 回一段很短的流式正文 SPKREPLY;其余请求(标题生成等)立刻给短回复。
import http from 'node:http';

const markersOf = (s) => [...new Set(String(s || '').match(/SPK[A-Z0-9]+/g) || [])];
export function summarize(messages) {
  return (Array.isArray(messages) ? messages : []).map((m) => {
    const c = m?.content;
    if (typeof c === 'string') return { role: m.role, blocks: ['text'], markers: markersOf(c) };
    const arr = Array.isArray(c) ? c : [];
    const blocks = arr.map((b) => (b?.type === 'tool_use' ? `tool_use:${b.id}` : b?.type === 'tool_result' ? `tool_result:${b.tool_use_id}${b.is_error ? '(error)' : ''}` : String(b?.type)));
    const txt = arr.map((b) => (b?.type === 'text' ? b.text : b?.type === 'tool_result' ? (typeof b.content === 'string' ? b.content : JSON.stringify(b.content || '')) : '')).join(' ');
    return { role: m.role, blocks, markers: markersOf(txt) };
  });
}

export function startUpstream(port) {
  const records = []; // 每条主请求一项:summarize(messages)
  let seq = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* 忽略 */ }
    const url = req.url || ''; const isMain = Array.isArray(body.tools) && body.tools.length > 0; const id = `msg_r215_${++seq}`; const model = body.model || 'unknown';
    if (/count_tokens/.test(url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 12 })); return; }
    if (!/\/v1\/messages/.test(url)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } })); return; }
    if (isMain) records.push(summarize(body.messages));
    if (body.stream !== true) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: '取样标题' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: isMain ? 'SPKREPLY' : '取样标题' } });
    ev('content_block_stop', { index: 0 });
    ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
    ev('message_stop', {});
    res.end();
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve({ records, stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) })); });
}
