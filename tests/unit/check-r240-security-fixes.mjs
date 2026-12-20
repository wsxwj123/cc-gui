#!/usr/bin/env node
// r240 安全审计修复的白盒单测(.devflow/SECURITY-r240-upstream-errors.md 重要 1、2 与裁判建议 1)。
//   · 重要 1:Anthropic 格式代理流式请求的首个事件是标准 error 时,data 打码、message 按出口定稿;没有凭证时字节不变。
//   · 重要 2:定稿与摘要先截 64K 码元窗口;OpenAI 转换代理非流式 2xx 正文最多读 16MB;A16 聚合按剩余额度切片。
//   · 裁判建议 1 与第 6 条:Anthropic 格式代理按首字符当成流、正文却没有 data: 或 event: 行时按第 3 类报错;
//     只有注释行用固定文案(与 OpenAI 转换代理一致),没有任何流格式行的纯文本用原文做摘要。
//   · 任务文件安全审计修复第 5 条:OpenAI 转换代理判断「是不是流」的正则只在一行内回溯(大量换行时耗时线性)。
//   · 安全复审修复(任务文件末尾一节):逐行解析的失败上限、只扫新片段、行缓冲上限、流里任何位置的报错块打码、
//     原样转发前的文本检查、stringify 与出口的兜底。
// 只连本机回环上的假中转;看不见的字符一律用 String.fromCharCode 构造。
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  cleanMessageText, finalizeMessage, summarizeUpstreamBody, SUMMARY_NO_TEXT, SUMMARY_NO_DATA_LINES, UNRECOGNIZED_PREFIX,
} from '../../server/utils/upstream-errors.js';
import { startOpenAIProxy, setOpenAIUpstream } from '../../server/services/openai-proxy.js';
import { redactSseBlock, startAnthropicProxy, setAnthropicUpstream } from '../../server/services/anthropic-proxy.js';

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
const SSE_CT = 'text/event-stream';

// 假中转:按 reply 回状态、Content-Type 与分块正文(块是 Buffer 或字符串,块间隔 5ms)
let reply = null;
const upstream = http.createServer((req, res) => {
  req.resume();
  res.on('error', () => {}); // 代理超出上限后取消读取,之后的写入会失败
  req.on('end', async () => {
    res.writeHead(reply.status ?? 200, { 'content-type': reply.ct ?? 'text/event-stream' });
    // gap 为 'tick' 时块间只让出一轮事件循环(代理在同一进程里,能逐块读到,块数多时不拖慢用例)
    for (const c of reply.chunks) { res.write(c); await new Promise((r) => (reply.gap === 'tick' ? setImmediate(r) : setTimeout(r, 5))); }
    res.end();
  });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
setAnthropicUpstream({ baseURL: `http://127.0.0.1:${upstream.address().port}`, authToken: KEY });
const proxyPort = await startAnthropicProxy(0);
setOpenAIUpstream({ baseURL: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: KEY, model: 'test-model' });
const openaiPort = await startOpenAIProxy(0);
const post = async (stream, chunks, ct, port = proxyPort, gap, status) => {
  reply = { chunks, ct, gap, status };
  const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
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

  // (h) 逐块函数本身:没有凭证、没有 data 行、正常块(模型输出里有凭证)→ null 原样;多行 data 合并后打码
  const L1 = (x) => Buffer.from(x, 'utf8').toString('latin1');
  const delta = (t) => ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } }).trim();
  for (const x of [': only comment', 'event: x', 'data: not json', errEv('fine').trim(), `: key ${KEY}`, delta(KEY)]) {
    assert.equal(redactSseBlock(L1(x), [KEY]), null, `(h) 原样:${JSON.stringify(x.slice(0, 30))}`);
  }
  const multi = `event: error\ndata: {"type":"error",\ndata: "error":{"type":"api_error","message":"${KEY}"}}`;
  assert.deepEqual(redactSseBlock(L1(multi), [KEY]), { block: 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"***"}}' }, '(h) 多行 data'); ok();
}

// ── 重要 2:有界窗口、16MB 上限、A16 切片 ──────────────────────────────────────
{
  // (a) 定稿与摘要先截 64K 码元窗口再清理、打码:窗口之后的文字不参与
  const pad = ch(1).repeat(70000);
  assert.equal(finalizeMessage(pad + 'visible', [KEY]), '', '(a) 定稿:窗口外不参与');
  assert.equal(summarizeUpstreamBody(pad + 'visible', [KEY]), SUMMARY_NO_TEXT, '(a) 摘要:窗口外不参与'); ok();

  // (b) 切口落在凭证里:残段不少于 8 字被遮,不足 8 字不构成连续 8 字
  for (const keep of [5, 7, 8, 12, 30]) {
    const msg = ch(1).repeat(65536 - keep) + KEY + ' tail';
    const f = finalizeMessage(msg, [KEY]);
    assert.equal(f, keep >= 8 ? '***' : KEY.slice(0, keep), `(b) 定稿 残段 ${keep}`);
    noWindows(f, KEY, `(b) 定稿 残段 ${keep}`);
    noWindows(summarizeUpstreamBody(msg, [KEY]), KEY, `(b) 摘要 残段 ${keep}`);
  }
  ok();

  // (c) 窗口不留半个代理对
  assert.equal(finalizeMessage(ch(1).repeat(65535) + String.fromCodePoint(0x1f600) + 'tail', []), '', '(c)'); ok();

  // (d) 16MB 正文:结果与只看开头 64K 相同,且不做整段扫描(改前约 1.7 秒)
  const big = 'a'.repeat(300) + KEY + ' ' + 'b c '.repeat(4 * 1024 * 1024);
  const t0 = Date.now();
  const f = finalizeMessage(big, [KEY]);
  const sm = summarizeUpstreamBody(big, [KEY]);
  const ms = Date.now() - t0;
  assert.equal(f, finalizeMessage(big.slice(0, 65536), [KEY])); assert.equal(sm, summarizeUpstreamBody(big.slice(0, 65536), [KEY]));
  noWindows(f + sm, KEY, '(d)');
  assert.ok(ms < 500, `(d) 16MB 定稿 + 摘要应在 500ms 内,实际 ${ms}ms`); ok();

  // (e) OpenAI 转换代理非流式 2xx 正文超过 16MB:第 3 类 502 + 别重试,摘要取开头
  const mb = Buffer.alloc(1024 * 1024, 'a');
  const r1 = await post(false, Array.from({ length: 17 }, () => mb), 'application/json', openaiPort);
  const b1 = JSON.parse(r1.buf.toString('utf8'));
  assert.equal(r1.status, 502, `(e) 状态 ${r1.status}`); assert.equal(r1.retry, 'false');
  assert.ok(b1.error.message.startsWith(UNRECOGNIZED_PREFIX + 'aaa'), `(e) message:${b1.error.message.slice(0, 60)}`); ok();

  // (f) 解码与 .text() 相同:带 BOM 的正常回复照常转换
  const reply1 = JSON.stringify({ id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  const r2 = await post(false, [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(reply1)])], 'application/json', openaiPort);
  const b2 = JSON.parse(r2.buf.toString('utf8'));
  assert.equal(r2.status, 200); assert.equal(b2.type, 'message'); assert.equal(b2.content[0].text, 'hi', '(f) BOM'); ok();

  // (g) A16:单行不认识的内容超过 64K 码元时只留到额度(切片后不再是完整 JSON,摘要改取原文开头,与流式路径一致)
  const line = `data: {"msg":"M1","pad":"${'x'.repeat(70000)}"}\n\n`;
  const r3 = await post(false, [line], 'text/event-stream', openaiPort);
  const m3 = JSON.parse(r3.buf.toString('utf8')).error.message;
  assert.equal(r3.status, 502); assert.equal(r3.retry, 'false');
  assert.ok(m3.startsWith(UNRECOGNIZED_PREFIX + 'data: {"msg":"M1"'), `(g) message:${m3.slice(0, 80)}`); ok();
}

// ── 裁判建议 1:首字符是 e、d、: 却没有 data: / event: 行 ─────────────────────────────
{
  const SSE = 'text/event-stream';
  const msgOf = (r) => JSON.parse(r.buf.toString('utf8')).error.message;
  for (const stream of [true, false]) {
    const L = `(stream=${stream})`;
    const r1 = await post(stream, ['error code: 1015'], 'text/plain');
    assert.equal(r1.status, 502, `${L} 状态 ${r1.status}`); assert.equal(r1.retry, 'false', `${L} 别重试`);
    assert.equal(msgOf(r1), UNRECOGNIZED_PREFIX + 'error code: 1015', `${L} 原话`);
    assert.equal(msgOf(await post(stream, [`denied: key ${KEY}`], 'text/plain')), UNRECOGNIZED_PREFIX + 'denied: key ***', `${L} 原话打码`);
    const r3 = await post(stream, [': keepalive\n\n'], SSE);
    assert.equal(r3.status, 502); assert.equal(r3.retry, 'false');
    assert.equal(msgOf(r3), UNRECOGNIZED_PREFIX + SUMMARY_NO_DATA_LINES, `${L} 只有注释:固定文案`);
    assert.equal(msgOf(await post(stream, ['  : ping\r\n\r\n: ping\r\n\r\n'], SSE)), UNRECOGNIZED_PREFIX + SUMMARY_NO_DATA_LINES, `${L} 行首带空白、CRLF 的注释`);
  }
  ok();
  // 只有 event: 行、没有 data: 行:流式请求仍用固定文案;非流式请求收到不带错误的流照旧原样透传
  assert.equal(msgOf(await post(true, ['event: ping\n\n'], SSE)), UNRECOGNIZED_PREFIX + SUMMARY_NO_DATA_LINES, '只有 event 行');
  const r5 = await post(false, [PING], SSE);
  assert.equal(r5.status, 200); assert.ok(r5.buf.equals(Buffer.from(PING)), '非流式正常流原样透传'); ok();
  // 判断有没有 data: / event: 行只在一行内回溯(改前的写法 6 万个换行约 1.7 秒,且随长度平方增长)
  let t0 = Date.now();
  const r6 = await post(true, ['d' + '\n'.repeat(60000)], 'text/plain');
  assert.equal(msgOf(r6), UNRECOGNIZED_PREFIX + 'd'); assert.ok(Date.now() - t0 < 1000, `流式 6 万换行耗时 ${Date.now() - t0}ms`);
  t0 = Date.now();
  const r7 = await post(false, ['d' + '\n'.repeat(2 * 1024 * 1024)], 'text/plain');
  assert.equal(msgOf(r7), UNRECOGNIZED_PREFIX + 'd'); assert.ok(Date.now() - t0 < 1500, `非流式 2M 换行耗时 ${Date.now() - t0}ms`); ok();
}

// ── 第 5 条:OpenAI 转换代理判断行首 data: 的正则 ───────────────────────────────────
{
  const msgOf = (r) => JSON.parse(r.buf.toString('utf8')).error.message;
  // 改前的写法 6 万个换行约 1.7 秒(随长度平方增长);400 万个换行应仍在 2 秒内
  for (const [count, limit] of [[60000, 1000], [4 * 1024 * 1024, 2000]]) {
    const t0 = Date.now();
    const r = await post(false, ['x' + '\n'.repeat(count)], 'text/plain', openaiPort);
    const ms = Date.now() - t0;
    assert.equal(r.status, 502); assert.equal(r.retry, 'false'); assert.equal(msgOf(r), UNRECOGNIZED_PREFIX + 'x', `${count} 个换行`);
    assert.ok(ms < limit, `${count} 个换行耗时 ${ms}ms,应在 ${limit}ms 内`);
  }
  ok();
  // 等价性:行首带空格、制表符的 data: 行仍按流处理(非流式请求走 A16 合成回复)
  const chunk = JSON.stringify({ id: 'c9', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] });
  const r2 = await post(false, [`noise\r\n \t data: ${chunk}\n\ndata: [DONE]\n\n`], 'text/plain', openaiPort);
  const b2 = JSON.parse(r2.buf.toString('utf8'));
  assert.equal(r2.status, 200); assert.equal(b2.type, 'message'); assert.equal(b2.content[0].text, 'hi', '行首带空白的 data: 行'); ok();
}

// ── 复审第 1 条:三条逐行解析路径的失败上限(16MB 构造正文:首行 data: x,其后全是 a)────────────────
const errMsg = (r) => JSON.parse(r.buf.toString('utf8')).error.message;
{
  const body = 'data: x\n' + 'a\n'.repeat(8 * 1024 * 1024 - 4);
  assert.equal(body.length, 16 * 1024 * 1024);
  for (const [label, stream, port] of [['A16 聚合', false, openaiPort], ['整段回放', true, openaiPort], ['Anthropic 非流式', false, proxyPort]]) {
    const t0 = Date.now();
    const r = await post(stream, [body], 'text/plain', port);
    const ms = Date.now() - t0;
    assert.equal(r.status, 502, `${label} 状态`); assert.equal(r.retry, 'false', `${label} 别重试`);
    assert.ok(errMsg(r).startsWith(UNRECOGNIZED_PREFIX + 'data: x a a'), `${label}:${errMsg(r).slice(0, 60)}`);
    assert.ok(ms < 1000, `${label} 耗时 ${ms}ms,应在 1 秒内`);
  }
  ok();
  // 已见错误块按错误报:错误块在前、其后是大量解析失败的行
  const withErr = 'data: {"error":{"message":"余额不足 Z"}}\n' + 'data: x\n'.repeat(5000);
  for (const [stream, port] of [[false, openaiPort], [true, openaiPort]]) {
    const r = await post(stream, [withErr], 'text/plain', port);
    assert.equal(r.status, 429, `错误块在前(stream=${stream})`); assert.ok(errMsg(r).includes('余额不足 Z')); ok();
  }
  // 见过认得的数据块之后解析失败到上限:按截断的流收尾,照给已收到的内容
  const chunkLine = (t) => 'data: ' + JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: t }, finish_reason: null }] }) + '\n';
  const truncated = chunkLine('前半') + 'data: x\n'.repeat(3000) + chunkLine('后半');
  const r1 = await post(false, [truncated], 'text/plain', openaiPort);
  assert.equal(r1.status, 200); assert.equal(JSON.parse(r1.buf.toString('utf8')).content[0].text, '前半', 'A16 截断'); ok();
  const r2 = await post(true, [truncated], 'text/plain', openaiPort);
  const t2 = r2.buf.toString('utf8');
  // R240-11 第 5 条:见过数据块后解析失败到上限不再按正常 end_turn 收尾,改写 SSE error 事件(已收到内容保留,后续不再处理)。
  assert.equal(r2.status, 200); assert.ok(t2.includes('前半') && !t2.includes('后半'), '回放截断:已收到内容保留,后续不再处理');
  assert.ok(!t2.includes('message_stop') && !t2.includes('"stop_reason":"end_turn"'), '回放截断不再按正常收尾');
  const errAt = t2.lastIndexOf('event: error\ndata: ');
  assert.ok(errAt >= 0, '回放截断写 SSE error 事件');
  const errEv = JSON.parse(t2.slice(errAt).split('\n')[1].slice(6));
  assert.equal(errEv.type, 'error'); assert.equal(errEv.error?.message, '上游流解析失败次数过多,回复不完整,已中止'); ok();
}

// ── 复审第 2 条(R240-4):等首字符、首个事件时只扫新到的片段 ─────────────────────────────
{
  const spaces = Array.from({ length: 1024 }, () => Buffer.alloc(16 * 1024, ' ')); // 16MB 空白,分 1024 块
  for (const stream of [false, true]) {
    const t0 = Date.now();
    const r = await post(stream, spaces, 'text/plain', proxyPort, 'tick');
    const ms = Date.now() - t0;
    assert.equal(r.status, 502); assert.equal(errMsg(r), UNRECOGNIZED_PREFIX + '响应体为空', `16MB 空白(stream=${stream})`);
    assert.ok(ms < 1000, `16MB 空白分 1024 块(stream=${stream})耗时 ${ms}ms,应在 1 秒内`);
  }
  ok();
  // 首个事件逐字节到达、块边界被拆开:照样认出并原样透传
  const evs = ev('message_start', { type: 'message_start', message: { id: 'm1' } }) + PING;
  const r1 = await post(true, [...Buffer.from(evs, 'utf8')].map((x) => Buffer.from([x])), SSE_CT, proxyPort, 'tick');
  assert.equal(r1.status, 200); assert.ok(r1.buf.equals(Buffer.from(evs, 'utf8')), '逐字节到达原样透传'); ok();
  // 单独 \r 断行的首个事件:照样认出(命令行三种行尾都认)
  const crOnly = 'event: ping\rdata: {"type":"ping"}\r\r' + PING;
  const r2 = await post(true, [crOnly], SSE_CT);
  assert.equal(r2.status, 200); assert.ok(r2.buf.equals(Buffer.from(crOnly, 'utf8')), '单独 \\r 断行原样透传'); ok();
}

// ── 复审第 3 条(R240-7):OpenAI 流式转换的行缓冲 ──────────────────────────────────────
{
  // (a) 600 万字的一行不带换行,分 4KB 小块到达:不从头反复查找换行,超过上限丢弃这一行;没见过数据块 → 第 3 类
  const long = 'data: ' + 'x'.repeat(6 * 1024 * 1024);
  const pieces = [];
  for (let i = 0; i < long.length; i += 4096) pieces.push(long.slice(i, i + 4096));
  const t0 = Date.now();
  const r = await post(true, pieces, SSE_CT, openaiPort, 'tick');
  const ms = Date.now() - t0;
  assert.equal(r.status, 502); assert.equal(r.retry, 'false');
  assert.ok(errMsg(r).startsWith(UNRECOGNIZED_PREFIX + 'data: xxx'), errMsg(r).slice(0, 60));
  assert.ok(ms < 1000, `超长行耗时 ${ms}ms,应在 1 秒内`); ok();
  // (b) 正常块之间夹一行超长内容:丢弃那一行,前后的内容照常转换;按 64KB 小块到达(行被拆开也能拼齐)
  const line = (t) => 'data: ' + JSON.stringify({ id: 'c2', choices: [{ index: 0, delta: { content: t }, finish_reason: null }] }) + '\n\n';
  const body = line('前') + 'data: ' + 'y'.repeat(5 * 1024 * 1024) + '\n\n' + line('后') + 'data: [DONE]\n\n';
  const parts = [];
  for (let i = 0; i < body.length; i += 65536) parts.push(body.slice(i, i + 65536));
  const r2 = await post(true, parts, SSE_CT, openaiPort, 'tick');
  const t2 = r2.buf.toString('utf8');
  assert.equal(r2.status, 200);
  const texts = t2.split('\n').filter((l) => l.startsWith('data:') && l.includes('text_delta')).map((l) => JSON.parse(l.slice(5)).delta.text);
  assert.deepEqual(texts, ['前', '后'], '超长行前后的内容'); assert.ok(t2.includes('message_stop')); ok();
}

// ── 复审第 4 条(R240-8):透传时流里任何位置的报错块都打码 ─────────────────────────────
{
  const START = ev('message_start', { type: 'message_start', message: { id: 'm2' } });
  const delta = (t) => ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } }).trim();
  // (a) 先 ping、再 error,分两次到达:前面的块原样,报错块打码、type 不变
  const r1 = await post(true, [START + PING, errEv(`bad key ${KEY}`)]);
  const t1 = r1.buf.toString('utf8');
  assert.equal(r1.status, 200); assert.ok(t1.startsWith(START + PING), '(a) 前面的块原样');
  const tail1 = t1.slice((START + PING).length);
  assert.ok(tail1.startsWith('event: error\ndata: '), tail1.slice(0, 40));
  assert.equal(firstData(tail1).error.message, 'bad key ***'); assert.equal(firstData(tail1).error.type, 'overloaded_error');
  noWindows(t1, KEY, '(a)'); ok();
  // (b) 报错块被拆在两次读取里:拼齐再判
  const e2 = Buffer.from(START + errEv(KEY) + PING, 'utf8');
  const r2 = await post(true, [e2.subarray(0, START.length + 30), e2.subarray(START.length + 30)]);
  const t2 = r2.buf.toString('utf8');
  noWindows(t2, KEY, '(b)'); assert.ok(t2.includes('"message":"***"') && t2.endsWith(PING), '(b) 拼齐后打码、之后的块原样'); ok();
  // (c) 正常块里有凭证(模型输出里用户自己贴的 Key)、流中途的报错块不含凭证:字节都不变
  const normal = START + delta(`你的 Key 是 ${KEY}`) + '\n\n' + errEv('忙') + PING;
  const r3 = await post(true, [normal]);
  assert.ok(r3.buf.equals(Buffer.from(normal, 'utf8')), '(c) 字节不变'); ok();
}

// ── 复审第 5 条(R240-6):原样转发前的文本检查(逐值打码看不到的写法)──────────────────────────
{
  const deep = '['.repeat(5000) + ']'.repeat(5000);
  const sseErr = (data, name = 'error') => `event: ${name}\ndata: ${data}\n\n`;
  const streamCases = [
    ['嵌套 5000 层', sseErr(`{"type":"error","error":{"type":"api_error","message":"${KEY}","deep":${deep}}}`)],
    ['Key 在键名里', sseErr(`{"type":"error","error":{"type":"api_error","message":"m","${KEY}":1}}`)],
    ['同名键覆盖', sseErr(`{"type":"error","error":{"type":"api_error","message":"${KEY}","message":"fine"}}`)],
    ['event: error 配其它 type', sseErr(`{"type":"overloaded","message":"bad ${KEY}"}`)],
    ['单独 \\r 断行', `event: error\rdata: {"type":"error","error":{"type":"api_error","message":"${KEY}"}}\r\r`],
  ];
  for (const [label, body] of streamCases) {
    const r = await post(true, [body + PING]);
    const t = r.buf.toString('utf8');
    assert.equal(r.status, 200, `流式 ${label} 状态`); assert.ok(t.includes('event: error'), `流式 ${label}:仍是报错事件 ${t.slice(0, 80)}`);
    noWindows(t, KEY, `流式 ${label}`);
  }
  ok();
  // 非 2xx 标准错误 JSON:原字节转发前查到凭证就改走统一出口(保留它自己的 type)
  const errCases = [
    ['Key 在键名里', `{"type":"error","error":{"type":"invalid_request_error","message":"m","${KEY}":1}}`, 'm'],
    ['同名键覆盖', `{"type":"error","error":{"type":"invalid_request_error","message":"${KEY}","message":"fine"}}`, 'fine'],
    ['嵌套 5000 层', `{"type":"error","error":{"type":"invalid_request_error","message":"${KEY}","deep":${deep}}}`, '***'],
  ];
  for (const [label, body, msg] of errCases) {
    const r = await post(false, [body], 'application/json', proxyPort, undefined, 400);
    const b = JSON.parse(r.buf.toString('utf8'));
    assert.equal(r.status, 400, `400 ${label}`); assert.equal(b.error.type, 'invalid_request_error'); assert.equal(b.error.message, msg, `400 ${label}`);
    noWindows(r.buf.toString('utf8'), KEY, `400 ${label}`);
  }
  ok();
  // 超长事件块(超过 1MB 原样转发):开头 128K 里有凭证就改走统一出口
  const big = `event: error\ndata: {"type":"error","error":{"type":"api_error","message":"${KEY} ${'x'.repeat(1536 * 1024)}"}}\n\n`;
  const r1 = await post(true, [ev('message_start', { type: 'message_start', message: { id: 'm3' } }), big]);
  const t1 = r1.buf.toString('utf8');
  assert.ok(t1.length < 64 * 1024 && t1.includes('event: error'), `超长块:${t1.length}`); noWindows(t1, KEY, '超长块'); ok();
  // 超 16MB 的 JSON 原样透传前:开头有凭证 → 第 3 类;没有 → 原样
  const pad = 'y'.repeat(16 * 1024 * 1024 + 10);
  const r2 = await post(false, [`{"type":"message","note":"${KEY}","pad":"${pad}"}`], 'application/json');
  assert.equal(r2.status, 502); noWindows(r2.buf.toString('utf8'), KEY, '超 16MB JSON');
  const plain = `{"type":"message","pad":"${pad}"}`;
  const r3 = await post(false, [plain], 'application/json');
  assert.equal(r3.status, 200); assert.ok(r3.buf.equals(Buffer.from(plain, 'utf8')), '超 16MB 无凭证原样'); ok();
}

// ── 复审第 6 条(R240-5):报错对象序列化失败给固定文案;出口出错也一定结束响应 ──────────────────────
{
  const { extractUpstreamError, sendOkBodyError, MESSAGE_UNPROCESSABLE } = await import('../../server/utils/upstream-errors.js');
  const { streamOpenAIToAnthropic } = await import('../../server/services/openai-proxy.js');
  const cyclic = { code: 'x' }; cyclic.self = cyclic;
  for (const e of [{ code: 1n }, cyclic]) assert.equal(extractUpstreamError({ error: e }).message, MESSAGE_UNPROCESSABLE);
  const fakeRes = () => ({
    headersSent: false, writableEnded: false, status: 0, headers: {}, body: '',
    writeHead(s, h) { this.status = s; this.headers = h; this.headersSent = true; },
    write(c) { this.body += c; return true; },
    end(c) { if (c) this.body += c; this.writableEnded = true; },
  });
  const r0 = fakeRes();
  sendOkBodyError(r0, { error: { code: 1n } }, { secrets: [KEY], startedAt: Date.now() });
  assert.ok(r0.writableEnded && r0.status >= 400 && JSON.parse(r0.body).error.message.includes(MESSAGE_UNPROCESSABLE), r0.body); ok();
  // 出口中途抛异常(注入:读 ctx.secrets 时抛):data 行里的报错块(经 handleChunk)、裸行报错块(直接调用)都结束响应
  for (const [label, line] of [['data 行', 'data: {"error":{"message":"x"}}\n'], ['裸行', '{"error":{"message":"x"}}\n']]) {
    const listeners = {};
    const fakeUp = { on(ev, cb) { listeners[ev] = cb; return fakeUp; } };
    const res = fakeRes();
    const ctx = { get secrets() { throw new Error('注入的异常'); }, startedAt: Date.now() };
    streamOpenAIToAnthropic(fakeUp, res, 'test-model', ctx);
    try { listeners.data(Buffer.from(line)); } catch (err) { assert.equal(err.message, '注入的异常'); }
    assert.ok(res.writableEnded, `${label}:响应已结束`); assert.equal(res.status, 502, label);
    assert.equal(res.headers['x-should-retry'], 'false'); assert.equal(JSON.parse(res.body).error.message, MESSAGE_UNPROCESSABLE);
    listeners.end(); // 之后的结束事件不再写任何东西
    assert.equal(JSON.parse(res.body).error.message, MESSAGE_UNPROCESSABLE);
  }
  ok();
}

// ── 复审第 4 条补充:整段写成 \uXXXX 转义的凭证(命令行显示时还原)────────────────────────────
{
  const esc = [...KEY].map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const START = ev('message_start', { type: 'message_start', message: { id: 'm4' } });
  const r1 = await post(true, [START + PING + `event: error\ndata: {"type":"error","error":{"type":"api_error","message":"bad ${esc}"}}\n\n`]);
  const tail = r1.buf.toString('utf8').slice((START + PING).length);
  const d = firstData(tail);
  assert.equal(d.error.message, 'bad ***', tail.slice(0, 120)); noWindows(JSON.stringify(d), KEY, '转义凭证'); ok();
  // 键名里转义写法的凭证(逐值打码看不到):400 错误体走统一出口
  const r2 = await post(false, [`{"type":"error","error":{"type":"invalid_request_error","message":"m","${esc}":1}}`], 'application/json', proxyPort, undefined, 400);
  const b2 = JSON.parse(r2.buf.toString('utf8'));
  assert.equal(r2.status, 400); assert.equal(b2.error.message, 'm'); noWindows(JSON.stringify(b2), KEY, '键名转义凭证'); ok();
}

console.log(`check-r240-security-fixes: ${n} assertion groups passed`);
upstream.close();
process.exit(0);
