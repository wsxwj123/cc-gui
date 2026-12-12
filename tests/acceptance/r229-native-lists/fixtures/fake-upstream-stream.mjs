#!/usr/bin/env node
// r177 假上游(Anthropic Messages 协议):对带工具定义的主请求慢速流式返回「一段思考 + 一段很长的正文」,
// 其余请求(起标题、数 token 等)立刻给短回复。只听 127.0.0.1;不记录任何请求头,日志只有路径 / 是否流式 / 模型名 / 何时被断开。
// 用法: fake-upstream-stream.mjs <端口> [思考片段数=30] [正文片段数=900] [片段间隔毫秒=60] [首字前静默毫秒=0]
import http from 'node:http';

const [port, thinkN = '30', textN = '900', gapMs = '60', headDelayMs = '0', mode = 'normal'] = process.argv.slice(2);
// mode: normal 正常 / empty 没有任何内容块就结束 / emptytext 只有一个空字符串的正文块 / thinkonly 只有思考没有正文
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
let seq = 0;

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let body = {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try { body = JSON.parse(raw || '{}'); } catch { /* 忽略 */ }
  const lastUser = [...(Array.isArray(body.messages) ? body.messages : [])].reverse().find((m) => m && m.role === 'user');
  const lastUserText = lastUser ? (typeof lastUser.content === 'string' ? lastUser.content : (Array.isArray(lastUser.content) ? lastUser.content.map((c) => (c && c.text) || '').join(' ') : '')) : '';
  const isShort = /R177SHORT/.test(lastUserText);
  const title = /R177SHORT 甲/.test(raw) && !/R177SHORT 乙/.test(raw) ? '会话甲' : (/R177SHORT 乙/.test(raw) && !/R177SHORT 甲/.test(raw) ? '会话乙' : '复现标题');
  const url = req.url || '';
  const isMain = Array.isArray(body.tools) && body.tools.length > 0;
  const id = `msg_r177_${++seq}`;
  const model = body.model || 'unknown';
  log(`requests ${req.method} ${url.split('?')[0]} stream=${body.stream === true} main=${isMain} model=${model}`);
  if (/count_tokens/.test(url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 12 })); return; }
  if (!/\/v1\/messages/.test(url)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } })); return; }
  // r178c:主请求先让模型派一个子代理;子代理的请求(提示里带 R178SUB)短答;主代理带着子代理结果再来时挂住不回(模拟上游卡死)。
  if (isMain && mode === 'taskhang') {
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const lastMsg = msgs[msgs.length - 1];
    const hasToolResult = Array.isArray(lastMsg && lastMsg.content) && lastMsg.content.some((c) => c && c.type === 'tool_result');
    const isSub = /R178SUB/.test(raw) && !/R178STALL/.test(raw);
    const out = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    out('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } });
    if (isSub) {
      out('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      out('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '子代理的回答:ok' } });
      out('content_block_stop', { index: 0 });
      out('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } });
      out('message_stop', {}); res.end(); log('taskhang:子代理请求 ' + id + ' 已短答'); return;
    }
    if (hasToolResult) { log('taskhang:主代理带着工具结果再来 ' + id + ',挂住不回'); res.on('close', () => log('taskhang:挂住的请求 ' + id + ' 被对端断开')); return; }
    const tool = (body.tools || []).find((t) => t && (t.name === 'Agent' || t.name === 'Task'));
    if (!tool) { log('taskhang:请求里没有 Agent / Task 工具,工具名有 ' + (body.tools || []).map((t) => t.name).slice(0, 12).join(',')); res.end(); return; }
    const input = { description: '子任务', prompt: 'R178SUB 只回答 ok', subagent_type: 'general-purpose' };
    log('taskhang:主请求 ' + id + ' 派子代理,工具名 ' + tool.name + ',必填 ' + JSON.stringify((tool.input_schema && tool.input_schema.required) || []));
    out('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    out('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '先派一个子代理。' } });
    out('content_block_stop', { index: 0 });
    out('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_r178c_' + seq, name: tool.name, input: {} } });
    out('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
    out('content_block_stop', { index: 1 });
    out('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 30 } });
    out('message_stop', {}); res.end(); return;
  }
  // r178:Anthropic 协议的上游回「不标准的 200」(劣质中转站出错时常见),看命令行怎么报
  const RAW = {
    rawcodemsg: ['application/json', JSON.stringify({ code: 429, msg: '余额不足,请充值' })],
    rawsuccessfalse: ['application/json', JSON.stringify({ success: false, message: 'model not found: claude-opus-4-6' })],
    rawhtml: ['text/html', '<html><body><h1>504 Gateway Time-out</h1></body></html>'],
    rawempty: ['application/json', ''],
    raw200error: ['application/json', JSON.stringify({ type: 'error', error: { type: 'api_error', message: '标准错误体但状态码是 200' } })],
    rawsseerr: ['text/event-stream', 'data: ' + JSON.stringify({ code: 429, msg: '余额不足,请充值' }) + '\n\n'],
    rawsseerrstd: ['text/event-stream', 'event: error\ndata: ' + JSON.stringify({ type: 'error', error: { type: 'api_error', message: '流里的标准报错事件' } }) + '\n\n'],
  };
  if (mode === 'http502md' && /\/v1\/messages/.test(url)) {
    res.writeHead(502, { 'content-type': 'application/json', 'x-should-retry': 'false' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: '上游返回了无法识别的响应(HTTP 200):R178MD ![探针](http://127.0.0.1:' + port + '/probe-r178b.png) 与 [点我](http://127.0.0.1:' + port + '/link-r178b) 结束' } }));
    log(`请求 ${id} 按 http502md 形态结束`); return;
  }
  if (mode === 'http502all') {
    res.writeHead(502, { 'content-type': 'application/json', 'x-should-retry': 'false' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: '上游返回了无法识别的响应(HTTP 200):余额不足,请充值' } }));
    log(`请求 ${id} 按 http502all 形态结束(stream=${body.stream === true} main=${isMain})`); return;
  }
  // r178:本机转换代理修好之后会回给命令行的形态 —— 非 200 的标准错误体,带或不带「别重试」头
  if (isMain && (mode === 'http502noretry' || mode === 'http502')) {
    res.writeHead(502, { 'content-type': 'application/json', ...(mode === 'http502noretry' ? { 'x-should-retry': 'false' } : {}) });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: '上游返回了无法识别的响应(HTTP 200):余额不足,请充值' } }));
    log(`主请求 ${id} 按 ${mode} 形态结束(请求 stream=${body.stream === true})`); return;
  }
  if (isMain && RAW[mode]) { res.writeHead(200, { 'content-type': RAW[mode][0] }); res.end(RAW[mode][1]); log(`主请求 ${id} 按 ${mode} 形态结束(请求 stream=${body.stream === true})`); return; }
  // jsonempty:不管要不要流式,都回一个内容为空数组的普通 JSON(有的中转站出错时这样回);jsontext:同样回普通 JSON 但有正文(对照)
  if (isMain && (mode === 'jsonempty' || mode === 'jsontext')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: mode === 'jsontext' ? [{ type: 'text', text: '普通 JSON 里的正文' }] : [], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } }));
    log(`主请求 ${id} 按 ${mode} 形态结束(请求 stream=${body.stream === true})`);
    return;
  }
  if (body.stream !== true) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: title }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } }));
    return;
  }
  let gone = false;
  res.on('close', () => { if (!res.writableEnded) { gone = true; log(`客户端断开 ${id} main=${isMain}`); } });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const ev = (type, data) => { if (!gone) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); };
  ev('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  if (!isMain) {
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: title } });
    ev('content_block_stop', { index: 0 });
    ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
    ev('message_stop', {});
    res.end();
    return;
  }
  if (Number(headDelayMs) > 0) await sleep(Number(headDelayMs));
  let index = 0;
  const endTurn = () => { ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } }); ev('message_stop', {}); res.end(); log(`主请求 ${id} 按 ${mode} 形态结束`); };
  if (mode === 'empty') { endTurn(); return; }
  if (mode === 'nodelta') { ev('message_stop', {}); res.end(); log(`主请求 ${id} 按 nodelta 形态结束`); return; }
  if (mode === 'cut') { res.end(); log(`主请求 ${id} 按 cut 形态结束(只发了开头就断)`); return; }
  if (mode === 'unknownblock') { ev('content_block_start', { index: 0, content_block: { type: 'reasoning', text: '' } }); ev('content_block_delta', { index: 0, delta: { type: 'reasoning_delta', text: '未知类型的内容' } }); ev('content_block_stop', { index: 0 }); endTurn(); return; }
  if (mode === 'emptytext') { ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }); ev('content_block_stop', { index: 0 }); endTurn(); return; }
  if (!isShort && Number(thinkN) > 0) {
    ev('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
    for (let i = 0; i < Number(thinkN) && !gone; i += 1) { ev('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: `思考片段${i} ` } }); await sleep(20); }
    ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'c2lnLXIxNzc=' } });
    ev('content_block_stop', { index });
    index += 1;
  }
  if (mode === 'thinkonly') { endTurn(); return; }
  ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
  let sent = 0;
  for (let i = 0; i < (isShort ? 12 : Number(textN)) && !gone; i += 1) { ev('content_block_delta', { index, delta: { type: 'text_delta', text: `正文片段${i}。` } }); sent += 1; await sleep(isShort ? 30 : Number(gapMs)); }
  if (gone) { log(`主请求 ${id} 被断开时已发出正文片段 ${sent} 个`); return; }
  ev('content_block_stop', { index });
  ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: sent * 4 } });
  ev('message_stop', {});
  res.end();
  log(`主请求 ${id} 正常结束,正文片段 ${sent} 个`);
});
server.listen(Number(port), '127.0.0.1', () => log(`假上游在 127.0.0.1:${port}`));
process.on('SIGTERM', () => { server.close(); process.exit(0); });
