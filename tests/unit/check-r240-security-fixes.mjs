#!/usr/bin/env node
// r240 安全审计修复的白盒单测(.devflow/SECURITY-r240-upstream-errors.md 重要 1、2 与裁判建议 1)。
//   · 重要 1:Anthropic 格式代理流式请求的首个事件是标准 error 时,data 打码、message 按出口定稿;没有凭证时字节不变。
// 只连本机回环上的假中转;看不见的字符一律用 String.fromCharCode 构造。
import assert from 'node:assert/strict';
import http from 'node:http';
import { cleanMessageText } from '../../server/utils/upstream-errors.js';
import { redactFirstErrorEvent, startAnthropicProxy, setAnthropicUpstream } from '../../server/services/anthropic-proxy.js';

let n = 0;
const ok = () => { n++; };
const ch = (...codes) => String.fromCharCode(...codes);
const KEY = 'sk-fake-test+ab/CD=0123456789abcdefABCDEF';
const noWindows = (text, secret, label) => {
  for (let i = 0; i + 8 <= secret.length; i++) assert.ok(!text.includes(secret.slice(i, i + 8)), `${label}:出现了凭证片段 ${i}`);
};
const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const errEv = (message, extra = {}) => ev('error', { type: 'error', error: { type: 'overloaded_error', message, ...extra } });
const PING = ev('ping', { type: 'ping' });

// 假中转:按 reply 回状态、Content-Type 与分块正文(块是 Buffer 或字符串,块间隔 5ms)
let reply = null;
const upstream = http.createServer((req, res) => {
  req.resume();
  req.on('end', async () => {
    res.writeHead(reply.status ?? 200, { 'content-type': reply.ct ?? 'text/event-stream' });
    for (const c of reply.chunks) { res.write(c); await new Promise((r) => setTimeout(r, 5)); }
    res.end();
  });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
setAnthropicUpstream({ baseURL: `http://127.0.0.1:${upstream.address().port}`, authToken: KEY });
const proxyPort = await startAnthropicProxy(0);
const post = async (stream, chunks, ct) => {
  reply = { chunks, ct };
  const r = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'k', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-test', max_tokens: 16, stream, messages: [{ role: 'user', content: 'hi' }] }),
  });
  return { status: r.status, retry: r.headers.get('x-should-retry'), buf: Buffer.from(await r.arrayBuffer()) };
};
// 代理回的首个事件的 data(JSON)
const firstData = (text) => JSON.parse(text.split(/\r?\n/).find((l) => l.startsWith('data:')).slice(5).trim());

// ── 重要 1:首个事件是标准 error ────────────────────────────────────────────────
{
  // (a) message 回显凭证:打码,type 与 error.type 不变,event 行保留,后面的事件字节不变
  const r = await post(true, [errEv(`invalid key ${KEY} rejected`) + PING]);
  const text = r.buf.toString('utf8');
  assert.equal(r.status, 200, '(a) 仍是 200 流');
  assert.ok(text.startsWith('event: error\ndata: '), `(a) event 行保留:${text.slice(0, 60)}`);
  const d = firstData(text);
  assert.equal(d.type, 'error'); assert.equal(d.error.type, 'overloaded_error', '(a) type 不变');
  assert.equal(d.error.message, 'invalid key *** rejected', '(a) message 打码');
  noWindows(text, KEY, '(a)');
  assert.ok(text.endsWith(`\n\n${PING}`), '(a) 之后的事件原样'); ok();

  // (b) 没有凭证:字节与中转发出的完全一致(含控制字符与超过 500 码点的 message 也不改)
  const raw = errEv(`忙${ch(27)}[31m` + 'x'.repeat(800)) + PING;
  const r2 = await post(true, [raw]);
  assert.ok(r2.buf.equals(Buffer.from(raw, 'utf8')), '(b) 没有凭证时字节不变'); ok();

  // (c) 凭证每 4 字被控制字符隔开(原文里没有连续 8 字):按出口顺序清理后打码,写出的 message 已清理
  const split = KEY.match(/.{1,4}/g).join(ch(1));
  const r3 = await post(true, [errEv(`k=${split}`) + PING]);
  const m3 = firstData(r3.buf.toString('utf8')).error.message;
  assert.ok(m3.includes('***'), `(c) 清理后打码:${m3}`);
  assert.equal(m3, cleanMessageText(m3), '(c) message 已清理');
  noWindows(m3, KEY, '(c)'); ok();

  // (d) 凭证在 message 以外的字段:逐值打码
  const r4 = await post(true, [errEv('busy', { detail: `token ${KEY}` }) + PING]);
  const d4 = firstData(r4.buf.toString('utf8'));
  assert.equal(d4.error.message, 'busy'); assert.equal(d4.error.detail, 'token ***');
  noWindows(r4.buf.toString('utf8'), KEY, '(d)'); ok();

  // (e) 中文字符的字节被拆在两块里(事件内与之后的事件各一处):打码后的文字完整,之后的字节原样
  const evBytes = Buffer.from(errEv(`错误 ${KEY} 结束`), 'utf8');
  const tail = Buffer.from(ev('ping', { type: 'ping', note: '尾巴' }), 'utf8');
  const cutA = evBytes.indexOf(Buffer.from('误', 'utf8')) + 1; // 拆在「误」的第 1、2 字节之间
  const cutB = tail.indexOf(Buffer.from('巴', 'utf8')) + 2;
  const r5 = await post(true, [evBytes.subarray(0, cutA), Buffer.concat([evBytes.subarray(cutA), tail.subarray(0, cutB)]), tail.subarray(cutB)]);
  assert.equal(firstData(r5.buf.toString('utf8')).error.message, '错误 *** 结束', '(e) 多字节字符完整');
  assert.ok(r5.buf.subarray(r5.buf.length - tail.length).equals(tail), '(e) 之后的字节原样'); ok();

  // (f) CRLF 行尾、首个事件前有注释块
  const crlf = `: hello\r\n\r\nevent: error\r\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: KEY } })}\r\n\r\n`;
  const r6 = await post(true, [crlf + PING]);
  const t6 = r6.buf.toString('utf8');
  assert.ok(t6.startsWith(': hello\r\n\r\nevent: error\n'), `(f) 注释块与 event 行保留:${JSON.stringify(t6.slice(0, 40))}`);
  assert.equal(firstData(t6).error.message, '***'); assert.equal(firstData(t6).error.type, 'api_error');
  assert.ok(t6.endsWith(`\r\n\r\n${PING}`), '(f) 之后的字节原样'); ok();

  // (g) 正文带 BOM:BOM 字节保留,首个事件照样打码
  const r7 = await post(true, [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(errEv(KEY) + PING, 'utf8')])]);
  assert.ok(r7.buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), '(g) BOM 保留');
  noWindows(r7.buf.toString('utf8'), KEY, '(g)'); ok();

  // (h) 函数本身:没有 data 行、data 不是 JSON、首个事件没有凭证 → 原 Buffer;多行 data 合并后打码
  for (const s of [': only comment\n\n', 'event: x\n\n', 'data: not json\n\n', errEv('fine') + errEv(KEY)]) {
    const b = Buffer.from(s, 'utf8');
    assert.equal(redactFirstErrorEvent(b, [KEY]), b, `(h) 原样返回:${JSON.stringify(s.slice(0, 30))}`);
  }
  const multi = Buffer.from(`event: error\ndata: {"type":"error",\ndata: "error":{"type":"api_error","message":"${KEY}"}}\n\n`, 'utf8');
  const out = redactFirstErrorEvent(multi, [KEY]).toString('utf8');
  assert.equal(out, 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"***"}}\n\n', '(h) 多行 data'); ok();
}

console.log(`check-r240-security-fixes: ${n} assertion groups passed`);
upstream.close();
process.exit(0);
