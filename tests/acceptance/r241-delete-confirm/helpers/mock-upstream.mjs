#!/usr/bin/env node
// r241 本地假模型接口(只给真 CLI 用;自包含,不 import 任何产品代码)。只监听 127.0.0.1。
// 用法: node mock-upstream.mjs <port> <dir>
// 路径里的 /lane/<名字> 前缀会被剥掉。<dir>/ctl.json(每个请求重读):
//   scripts: { "<标记>": [{ name, input }, …] }  最近一条用户文字含该标记时,按本条之后已收到的工具结果个数依次发工具调用
//   text:    脚本发完后的收尾文字(默认 R241-DONE)
// <dir>/requests.jsonl:每个主请求记一行 { n, at, toolResults:[{id,text,is_error}] }(只记本假接口发出的工具调用 toolu_r241_ 的结果)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const [port, dir] = process.argv.slice(2);
if (!port || !dir) { console.error('用法: node mock-upstream.mjs <port> <dir>'); process.exit(2); }
fs.mkdirSync(dir, { recursive: true });
let seq = 0;
const ctlOf = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'ctl.json'), 'utf8')); } catch { return {}; } };
const json = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

function reply(res, body, blocks, stopReason = 'end_turn') {
  const base = { id: `msg_r241_${seq}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  if (body.stream !== true) return json(res, 200, { ...base, content: blocks, stop_reason: stopReason, usage: { input_tokens: 10, output_tokens: 5 } });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const ev = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  ev('message_start', { type: 'message_start', message: base });
  blocks.forEach((b, i) => {
    if (b.type === 'text') {
      ev('content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } });
    } else {
      ev('content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      ev('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    }
    ev('content_block_stop', { type: 'content_block_stop', index: i });
  });
  ev('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } });
  ev('message_stop', { type: 'message_stop' });
  res.end();
}

http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    seq += 1;
    let p = (req.url || '/').split('?')[0];
    const m = /^\/lane\/[A-Za-z0-9_.-]+(\/.*)?$/.exec(p);
    if (m) p = m[1] || '/';
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    if (p.endsWith('/models')) return json(res, 200, { object: 'list', data: [{ id: 'r241-chat', type: 'model', object: 'model', display_name: 'r241-chat' }], has_more: false });
    if (p.endsWith('/count_tokens')) return json(res, 200, { input_tokens: 100 });
    if (!p.endsWith('/messages')) return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'r241 mock: not found' } });
    const ctl = ctlOf();
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const sysStr = typeof body.system === 'string' ? body.system : JSON.stringify(body.system || '');
    try { fs.appendFileSync(path.join(dir, 'all.jsonl'), `${JSON.stringify({ n: seq, p, tools: Array.isArray(body.tools) ? body.tools.length : 0, classifier: JSON.stringify(msgs).includes('<transcript>') || sysStr.includes('<transcript>'), model: body.model })}\n`); } catch { /* */ }
    if (JSON.stringify(msgs).includes('<transcript>') || sysStr.includes('<transcript>')) {
      return reply(res, body, [{ type: 'text', text: ctlOf().classifier === 'allow' ? '<block>no</block>' : '<block>yes</block><reason>r241 mock classifier: block</reason>' }]);
    }
    const isMain = Array.isArray(body.tools) && body.tools.length > 0;
    let lastUserText = ''; let lastUserIdx = -1; const toolResults = [];
    msgs.forEach((mm, idx) => {
      const blocks = typeof mm.content === 'string' ? [{ type: 'text', text: mm.content }] : (Array.isArray(mm.content) ? mm.content : []);
      for (const b of blocks) {
        if (!b) continue;
        if (mm.role === 'user' && b.type === 'text' && typeof b.text === 'string' && !b.text.startsWith('<system-reminder>')) { lastUserText = b.text; lastUserIdx = idx; }
        if (b.type === 'tool_result' && String(b.tool_use_id || '').startsWith('toolu_r241_')) {
          const text = typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? b.content.map((c) => (c && c.text) || '').join('') : '');
          toolResults.push({ id: b.tool_use_id, idx, text: text.slice(0, 4000), is_error: Boolean(b.is_error) });
        }
      }
    });
    if (isMain) { try { fs.appendFileSync(path.join(dir, 'requests.jsonl'), `${JSON.stringify({ n: seq, at: Date.now(), toolResults })}\n`); } catch { /* */ } }
    const scripts = ctl.scripts && typeof ctl.scripts === 'object' ? ctl.scripts : {};
    const key = Object.keys(scripts).find((k) => lastUserText.includes(k));
    if (isMain && key) {
      const steps = Array.isArray(scripts[key]) ? scripts[key] : [];
      const n = toolResults.filter((t) => t.idx > lastUserIdx).length;
      if (n < steps.length) return reply(res, body, [{ type: 'tool_use', id: `toolu_r241_${seq}`, name: steps[n].name, input: steps[n].input || {} }], 'tool_use');
    }
    return reply(res, body, [{ type: 'text', text: isMain ? (ctl.text || 'R241-DONE') : 'ok' }]);
  });
}).listen(Number(port), '127.0.0.1', () => console.log(`[r241] 假模型接口就绪 127.0.0.1:${port} pid ${process.pid}`));
