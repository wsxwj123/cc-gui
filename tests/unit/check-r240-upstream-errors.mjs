#!/usr/bin/env node
// r240:server/utils/upstream-errors.js 白盒单测(两个本机代理共用的上游报错处理)。
//   · 格式表(方案 2.1)每一行;归类表(方案 2.3)每一行,含额度类与 10 秒时限;error.type 与状态码互相对应。
//   · 打码(方案第 5 节):8 字片段、JSON 转义靠先解析、短 Key、普通词不误伤;清理与按码点截断;顺序为先打码后截断。
//   · 唯一出口:JSON 与 SSE 两种写法;连不上的各种类;读错误体的上限。
// 不起任何服务、不连网络。看不见的字符一律用 String.fromCharCode 构造。
import assert from 'node:assert/strict';
import {
  extractUpstreamError, reasonFromBodyText, classifyUpstreamError, errorTypeForStatus, statusForErrorType,
  redactSecrets, parseJsonRedacted, cleanMessageText, truncateCodePoints, finalizeMessage, summarizeUpstreamBody,
  sendUpstreamError, fetchFailureKind, fetchFailureNoRetry, readCapped, httpCodeOf, SUMMARY_EMPTY, SUMMARY_NO_TEXT, SLOW_ERROR_MS,
} from '../../server/utils/upstream-errors.js';

let n = 0;
const ok = () => { n++; };
const ch = (...codes) => String.fromCharCode(...codes);
const KEY = 'sk-fake-test+ab/CD=0123456789abcdefABCDEF';
const noWindows = (text, secret, label) => {
  for (let i = 0; i + 8 <= secret.length; i++) assert.ok(!text.includes(secret.slice(i, i + 8)), `${label}:出现了凭证片段 ${i}`);
};

// ── 格式表 ────────────────────────────────────────────────────────────────────
{
  const a = extractUpstreamError({ type: 'error', error: { type: 'overloaded_error', message: '忙' } });
  assert.deepEqual(a, { format: 'anthropic', codeStatus: null, message: '忙', codes: ['overloaded_error'] }); ok();
  const o1 = extractUpstreamError({ error: { message: '余额不足 X', code: 'insufficient_quota', type: 'x_type' } });
  assert.deepEqual(o1, { format: 'openai', codeStatus: null, message: '余额不足 X', codes: ['insufficient_quota', 'x_type'] }); ok();
  assert.equal(extractUpstreamError({ error: { message: 'm', code: 503 } }).codeStatus, 503); ok();
  assert.equal(extractUpstreamError({ error: { message: 'm', code: '503' } }).codeStatus, 503, '整数字符串'); ok();
  assert.equal(extractUpstreamError({ error: { message: 'm', status: 429 } }).codeStatus, 429, 'error.status'); ok();
  assert.equal(extractUpstreamError({ error: { message: 'm', code: 40001 } }).codeStatus, null, '超出 400-599 不算'); ok();
  assert.equal(extractUpstreamError({ error: { message: 'm', code: 399 } }).codeStatus, null); ok();
  assert.equal(extractUpstreamError({ error: { code: 1 } }).message, '{"code":1}', '没有 message 用整个 error 对象'); ok();
  assert.deepEqual(extractUpstreamError({ error: '字符串错误' }), { format: 'string', codeStatus: null, message: '字符串错误', codes: [] }); ok();
  const r1 = extractUpstreamError({ code: 40001, msg: '余额不足 A' });
  assert.deepEqual(r1, { format: 'relay', codeStatus: null, message: '余额不足 A', codes: [] }); ok();
  assert.equal(extractUpstreamError({ code: 503, message: 'busy' }).codeStatus, 503); ok();
  assert.equal(extractUpstreamError({ status: '429', error_msg: 'limited' }).message, 'limited'); ok();
  assert.equal(extractUpstreamError({ msg: '先', message: '后', error_msg: '再后' }).message, '先', 'msg → message → error_msg'); ok();
  assert.deepEqual(extractUpstreamError({ code: 'quota_exceeded', msg: 'q' }).codes, ['quota_exceeded'], '非数字 code 进 codes'); ok();
  const d = extractUpstreamError({ detail: '详情', status_code: 422 });
  assert.equal(d.format, 'detail'); assert.equal(d.codeStatus, 422); assert.equal(d.message, '详情'); ok();
  assert.equal(extractUpstreamError({ id: 'x', choices: [] }), null, '都不像'); ok();
  assert.equal(extractUpstreamError([1]), null); ok();
  // 文字体:JSON 走格式表;HTML 去标签;纯文本摘要
  assert.equal(reasonFromBodyText('{"error":{"message":"原因-400"}}').message, '原因-400'); ok();
  const h = reasonFromBodyText('<html><title>502 Bad Gateway</title><p>原因 D</p></html>');
  assert.equal(h.format, 'text'); assert.equal(h.message, '502 Bad Gateway 原因 D'); ok();
  assert.equal(reasonFromBodyText('').message, SUMMARY_EMPTY); ok();
  assert.equal(httpCodeOf(' 500 '), 500); assert.equal(httpCodeOf('5e2'), null); assert.equal(httpCodeOf(500.5), null); ok();
}

// ── 归类表 ────────────────────────────────────────────────────────────────────
{
  const now = 1_000_000;
  const c = (args) => classifyUpstreamError({ startedAt: now - 100, now, ...args });
  assert.deepEqual(c({ status: 401, message: '余额不足' }), { status: 401, noRetry: true }, '鉴权先于额度'); ok();
  assert.deepEqual(c({ status: 403 }), { status: 403, noRetry: true }); ok();
  assert.deepEqual(c({ status: 402 }), { status: 429, noRetry: true }, 'HTTP 402'); ok();
  for (const code of ['insufficient_quota', 'insufficient_balance', 'quota_exceeded', 'billing_hard_limit_reached', 'payment_required', 'INSUFFICIENT_QUOTA']) {
    assert.deepEqual(c({ status: 400, codes: [code] }), { status: 429, noRetry: true }, code); ok();
  }
  for (const msg of ['账户余额不足,请充值', '已欠费', 'Insufficient Balance', 'Your credit balance is too low']) {
    assert.deepEqual(c({ status: 500, message: msg }), { status: 429, noRetry: true }, msg); ok();
  }
  assert.deepEqual(c({ status: 429, message: 'Too many requests' }), { status: 429, noRetry: false }, '其余 429 不加'); ok();
  for (const s of [400, 404, 413, 422, 408, 409, 500, 502, 503, 504, 529]) {
    assert.deepEqual(c({ status: s, message: 'x' }), { status: s, noRetry: false }, `HTTP ${s} 原状态不加`); ok();
  }
  assert.deepEqual(c({ status: 502, message: '参数错误 G', notReply: true }), { status: 502, noRetry: true }, '200 带 error 无数字码'); ok();
  assert.deepEqual(c({ status: 502, message: '余额不足 A', notReply: true }), { status: 429, noRetry: true }, '200 不是回复命中额度'); ok();
  const slow = { startedAt: now - SLOW_ERROR_MS - 1, now };
  assert.deepEqual(classifyUpstreamError({ status: 504, ...slow }), { status: 504, noRetry: true }, '超过 10 秒加 false'); ok();
  assert.deepEqual(classifyUpstreamError({ status: 429, ...slow }), { status: 429, noRetry: true }); ok();
  assert.deepEqual(classifyUpstreamError({ status: 500, startedAt: now - SLOW_ERROR_MS, now }), { status: 500, noRetry: false }, '恰好 10 秒不算超过'); ok();
  assert.deepEqual(classifyUpstreamError({ status: 500 }), { status: 500, noRetry: false }, '没有开始时间不按时限'); ok();
}

// ── error.type 与状态码 ──────────────────────────────────────────────────────
{
  const want = { 400: 'invalid_request_error', 422: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error', 529: 'overloaded_error', 500: 'api_error', 502: 'api_error', 408: 'api_error' };
  for (const [s, t] of Object.entries(want)) { assert.equal(errorTypeForStatus(Number(s)), t, `状态 ${s}`); ok(); }
  const back = { overloaded_error: 529, rate_limit_error: 429, invalid_request_error: 400, authentication_error: 401, permission_error: 403, not_found_error: 404, request_too_large: 413, api_error: 500, whatever: 500 };
  for (const [t, s] of Object.entries(back)) { assert.equal(statusForErrorType(t), s, t); ok(); }
}

// ── 打码 ──────────────────────────────────────────────────────────────────────
{
  assert.equal(redactSecrets(`key ${KEY} end`, [KEY]), 'key *** end'); ok();
  // 前后用 Key 里没有的 # 与 !,免得与 Key 相邻字符拼出新的 8 字片段
  assert.equal(redactSecrets(`#${KEY.slice(5, 13)}!`, KEY), '#***!', '任意连续 8 字片段'); ok();
  assert.equal(redactSecrets(`#${KEY.slice(5, 12)}!`, KEY), `#${KEY.slice(5, 12)}!`, '7 字片段不遮'); ok();
  assert.equal(redactSecrets('abcdefghijklmnop', 'AbCdEfGhIjKlMnOp'), 'abcdefghijklmnop', '区分大小写'); ok();
  assert.equal(redactSecrets('t1 AAAAAAAAAA t2 BBBBBBBBBB', ['AAAAAAAAAA', 'BBBBBBBBBB', '', null]), 't1 *** t2 ***', '多个凭证'); ok();
  for (const plain of ['Too many requests', 'Out of disk', 'tasks', 'disk']) {
    assert.equal(redactSecrets(plain, [KEY, 'sk-unit-short-key-xyz']), plain, `普通词「${plain}」不误伤`); ok();
  }
  assert.equal(redactSecrets('bad key Zx9!qW here', ['Zx9!qW']), 'bad key *** here', '6 字短 Key 整串遮'); ok();
  assert.equal(redactSecrets('abc1234 abc1234', 'abc1234'), '*** ***', '7 字短 Key'); ok();
  assert.equal(redactSecrets('invalid key abc here', ['abc']), 'invalid key abc here', '3 字不处理'); ok();
  assert.equal(redactSecrets('abc', undefined), 'abc'); ok();
  // JSON 转义:先解析再逐值打码,序列化后仍能解析
  const escaped = `{"error":{"message":"fail"},"debug":{"a":{"b":{"c":{"d":"${KEY.replace(/\//g, '\\/')}"}}}}}`;
  const p = parseJsonRedacted(escaped, [KEY]);
  assert.ok(p && p.changed); const out = JSON.stringify(p.value);
  noWindows(out, KEY, 'JSON 深层转义'); assert.equal(p.value.error.message, 'fail'); ok();
  const same = parseJsonRedacted('{"type":"error","error":{"type":"api_error","message":"x"}}', [KEY]);
  assert.equal(same.changed, false, '没有凭证时不算改动'); ok();
  assert.equal(parseJsonRedacted('<html>', [KEY]), null); ok();
}

// ── 清理、截断与定稿顺序 ───────────────────────────────────────────────────────
{
  const dirty = 'a' + ch(0x1B) + '[31mb' + ch(0x0D) + ch(0x0A) + 'c' + ch(0x09) + 'd' + ch(0x7F) + ch(0x85) + ch(0x200B) + ch(0x202E) + ch(0x2066) + ch(0xFEFF) + 'e';
  assert.equal(cleanMessageText(dirty), 'a[31mb' + ch(0x0A) + 'c' + ch(0x09) + 'de', '保留换行与制表符,删其余'); ok();
  const emoji = ch(0xD83D, 0xDE00);
  const t = truncateCodePoints(emoji.repeat(600), 500);
  assert.equal(Array.from(t).length, 500); assert.equal(t.length, 1000, '不切开代理对'); ok();
  assert.equal(truncateCodePoints('短', 500), '短'); ok();
  const longMsg = 'x'.repeat(495) + KEY;
  const fin = finalizeMessage(longMsg, [KEY]);
  noWindows(fin, KEY, '495 个 x 加 Key'); assert.ok(Array.from(fin).length <= 500); ok();
  const split = finalizeMessage('key=' + KEY.slice(0, 16) + ch(0x01) + KEY.slice(16) + ' end', [KEY]);
  assert.equal(split, 'key=*** end', '先清理再打码:夹在中间的控制字符不让 Key 漏出'); ok();
  assert.equal(finalizeMessage('context_length_exceeded', [], (s) => 'prompt is too long: ' + s), 'prompt is too long: context_length_exceeded', 'rewrite 在打码之后'); ok();
  // 摘要:先打码后截断,Key 跨在第 300 码点也不漏
  const s = summarizeUpstreamBody('a'.repeat(290) + KEY + 'b'.repeat(300), [KEY]);
  noWindows(s, KEY, '摘要跨截断点'); assert.ok(s.includes('***')); ok();
  const big = ' '.repeat(262124) + KEY + ' tail';
  // 安全审计重要 2 起:清理、打码之前先截 64K 码元窗口(取代原来的「取消 64K 预截断、整体打码」),窗口外的内容不参与
  const sb = summarizeUpstreamBody(big, KEY);
  assert.equal(sb, SUMMARY_NO_TEXT, '64K 窗口:窗口外的内容不参与'); noWindows(sb, KEY, '64K 窗口'); ok();
}

// ── 唯一出口 ──────────────────────────────────────────────────────────────────
{
  const fakeRes = (headersSent = false) => ({ headersSent, head: null, chunks: [], ended: false,
    writeHead(status, headers) { this.head = { status, headers }; this.headersSent = true; },
    write(c) { this.chunks.push(String(c)); }, end(c) { if (c !== undefined) this.chunks.push(String(c)); this.ended = true; } });
  const r = fakeRes();
  sendUpstreamError(r, { status: 429, message: `余额不足 ${KEY}`, noRetry: true, secrets: [KEY], headers: { 'Cache-Control': 'no-cache' } });
  assert.equal(r.head.status, 429); assert.equal(r.head.headers['x-should-retry'], 'false'); assert.equal(r.head.headers['Content-Type'], 'application/json');
  assert.equal(r.head.headers['Cache-Control'], 'no-cache');
  const body = JSON.parse(r.chunks.join(''));
  assert.deepEqual(body, { type: 'error', error: { type: 'rate_limit_error', message: '余额不足 ***' } }); ok();
  const r2 = fakeRes();
  sendUpstreamError(r2, { status: 500, message: 'boom' });
  assert.equal(r2.head.headers['x-should-retry'], undefined, '不加时没有这个头'); ok();
  const r3 = fakeRes();
  sendUpstreamError(r3, { status: 500, message: 'x', type: 'overloaded_error' });
  assert.equal(JSON.parse(r3.chunks.join('')).error.type, 'overloaded_error', '显式 type 优先'); ok();
  const r4 = fakeRes(true);
  sendUpstreamError(r4, { status: 502, message: `中途出错 ${KEY}`, secrets: KEY });
  const sseText = r4.chunks.join('');
  assert.ok(sseText.startsWith('event: error\ndata: ') && sseText.endsWith('\n\n') && r4.ended && r4.head === null, '已发头时写 SSE error 事件');
  assert.equal(JSON.parse(sseText.split('data: ')[1]).error.message, '中途出错 ***'); ok();
  const broken = { headersSent: false, writeHead() { throw new Error('socket closed'); } };
  sendUpstreamError(broken, { status: 500, message: 'x' }); ok(); // 调用方已断开:不抛
}

// ── 连不上的种类 ──────────────────────────────────────────────────────────────
{
  const fe = (code, extra = {}) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }), ...extra });
  const cases = [
    [fe('ENOTFOUND'), 'dns', true], [fe('DEPTH_ZERO_SELF_SIGNED_CERT'), 'cert', true], [fe('CERT_HAS_EXPIRED'), 'cert', true],
    [fe('ERR_TLS_CERT_ALTNAME_INVALID'), 'cert', true], [fe('UNABLE_TO_VERIFY_LEAF_SIGNATURE'), 'cert', true],
    [fe('ECONNREFUSED'), 'connect', false], [fe('UND_ERR_CONNECT_TIMEOUT'), 'connect', false], [fe('EAI_AGAIN'), 'connect', false],
    [Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'connect' }) }), 'connect', false],
    [Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'read' }) }), 'reset', true],
    [fe('UND_ERR_SOCKET'), 'closed', true], [fe('ECONNRESET'), 'reset', true], [fe('EPIPE'), 'reset', true], [new TypeError('fetch failed'), 'reset', true],
    [new DOMException('aborted', 'AbortError'), 'abort', false],
    [Object.assign(new TypeError('fetch failed'), { cause: { errors: [{ code: 'ECONNREFUSED' }, { code: 'ECONNREFUSED' }] } }), 'connect', false],
  ];
  for (const [err, kind, noRetry] of cases) {
    assert.equal(fetchFailureKind(err), kind, `${err.cause?.code ?? err.name}`);
    assert.equal(fetchFailureNoRetry(kind), noRetry, kind); ok();
  }
}

// ── 读错误体的上限 ────────────────────────────────────────────────────────────
{
  // 逐次 pull 交出一段;到 failAt 那一段改为报错(start 里 error 会丢掉已排队的数据,所以用 pull)
  const streamOf = (parts, failAt = -1) => {
    let i = 0;
    return new ReadableStream({
      pull(c) {
        if (i === failAt) { c.error(new Error('broken')); return; }
        if (i >= parts.length) { c.close(); return; }
        c.enqueue(new TextEncoder().encode(parts[i++]));
      },
    });
  };
  const a = await readCapped(streamOf(['ab', 'cd']), 10);
  assert.equal(a.buf.toString(), 'abcd'); assert.equal(a.overflow, false); assert.equal(a.failed, false); ok();
  const b = await readCapped(streamOf(['abcdef', 'ghijkl']), 8);
  assert.equal(b.buf.toString(), 'abcdefgh'); assert.equal(b.overflow, true, '超出上限截到上限'); ok();
  const c = await readCapped(streamOf(['ab', 'x'], 1), 8);
  assert.equal(c.failed, true); assert.equal(c.buf.toString(), 'ab'); ok();
  const d = await readCapped(null, 8);
  assert.equal(d.buf.length, 0); ok();
}

console.log(`check-r240-upstream-errors: ${n} assertions groups passed`);
