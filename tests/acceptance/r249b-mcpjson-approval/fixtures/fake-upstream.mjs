#!/usr/bin/env node
// r249b 假上游(Anthropic Messages 协议):主请求回一小段正文;起标题 / 数 token 等立刻短回复。只听 127.0.0.1。
// 用户最后一条消息含 R249BHOLD-<标记> 时,主请求先发 message_start,然后扣住,直到 <放行目录>/release-<标记> 文件出现(最多 150 秒)才继续。
// 用法: fake-upstream.mjs <端口> <放行目录> <日志文件>
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const [port, relDir, logFile] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (s) => { try { fs.appendFileSync(logFile, `${Date.now()} ${s}\n`); } catch { /* 忽略 */ } };
let seq = 0;
http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* 忽略 */ }
  const url = req.url || '';
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...msgs].reverse().find((m) => m && m.role === 'user');
  const lastText = lastUser ? (typeof lastUser.content === 'string' ? lastUser.content : (Array.isArray(lastUser.content) ? lastUser.content.map((c) => (c && c.text) || '').join(' ') : '')) : '';
  const isMain = Array.isArray(body.tools) && body.tools.length > 0;
  const id = `msg_r249b_${++seq}`;
  const model = body.model || 'unknown';
  if (/count_tokens/.test(url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 12 })); return; }
  if (!/\/v1\/messages/.test(url)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } })); return; }
  if (body.stream !== true) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: '标题' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } }));
    return;
  }
  let gone = false;
  res.on('close', () => { if (!res.writableEnded) gone = true; });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const ev = (type, data) => { if (!gone) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); };
  ev('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  const hold = isMain ? /R249BHOLD-([A-Za-z0-9]+)/.exec(lastText) : null;
  if (hold) {
    log(`hold-begin ${hold[1]}`);
    const f = path.join(relDir, `release-${hold[1]}`);
    for (let i = 0; i < 750 && !gone && !fs.existsSync(f); i += 1) await sleep(200);
    log(`hold-end ${hold[1]}`);
  }
  const text = isMain ? '好的。' : '标题';
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  ev('content_block_stop', { index: 0 });
  ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } });
  ev('message_stop', {});
  res.end();
}).listen(Number(port), '127.0.0.1', () => log(`listening ${port}`));
process.on('SIGTERM', () => process.exit(0));
