// r240 Anthropic 格式代理用例 B11-B13(含真实命令行车道)。只经代理的 HTTP 口与公开的启动/配置函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { P, MODEL, startUpstream, replyWith, anPost, SSE, assertErr, UNRECOGNIZED, runCli } from './lib.mjs';

const mod = await import(new URL('../../../server/services/anthropic-proxy.js', import.meta.url).href);
const up = await startUpstream(P.anUp);
const KEY = 'tok-fake-r240-anthropic-0123456789abcdef';
mod.setAnthropicUpstream({ baseURL: `http://127.0.0.1:${P.anUp}`, authToken: KEY });
assert.equal(Number(await mod.startAnthropicProxy(P.anProxy)), P.anProxy, '代理应监听 7752');
const T = { timeout: 150000 };

const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const NORMAL_SSE = ev('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } } })
  + ev('ping', { type: 'ping' })
  + ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  + ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } })
  + ev('content_block_stop', { type: 'content_block_stop', index: 0 })
  + ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } })
  + ev('message_stop', { type: 'message_stop' });
const NORMAL_MESSAGE = JSON.stringify({ id: 'msg_2', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: '你好' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } });
const OVERLOADED = ev('error', { type: 'error', error: { type: 'overloaded_error', message: '忙' } });

test('B11 中转 200 但回的是 code/msg 格式或无 type 的 error 行:按额度/其它分类报错并带原话', T, async () => {
  up.set(replyWith(200, '{"code":40001,"msg":"余额不足 A"}', 'application/json'));
  assertErr(await anPost(true), { status: 429, retry: 'false', exact: `${UNRECOGNIZED}余额不足 A` }, 'B11 余额不足');
  up.set(replyWith(200, '{"code":40001,"msg":"参数不对 B"}', 'application/json'));
  assertErr(await anPost(true), { status: 502, retry: 'false', includes: ['参数不对 B'], prefix: UNRECOGNIZED }, 'B11 参数不对');
  up.set(replyWith(200, 'data: {"error":{"message":"原因 C"}}\n\n', SSE));
  assertErr(await anPost(true), { status: 502, retry: 'false', includes: ['原因 C'] }, 'B11 首个数据行 error 无 type');
  up.set(replyWith(200, '{"code":40001,"msg":"余额不足 A"}', 'application/json'));
  const c = await runCli({ proxyPort: P.anProxy, maxRetries: 5 });
  assert.ok(c.resultText.includes('余额不足 A'), `真实命令行:result 应含「余额不足 A」,实际:${JSON.stringify(c.resultText.slice(0, 300))}`);
  assert.ok(!c.resultText.includes('empty or malformed'), `真实命令行:result 不应含 empty or malformed,实际:${JSON.stringify(c.resultText.slice(0, 300))}`);
  assert.ok(c.resultMs !== null && c.resultMs <= 10000, `真实命令行:不超过 10 秒,实际 ${c.resultMs}ms`);
});

test('B12 中转回 HTML/空体/204/网关页/标准错误 JSON:去标签、带原因、状态与头按表', T, async () => {
  const html = '<html><head><title>502 Bad Gateway</title></head><body><center><h1>网关错误</h1></center><p>原因 D</p></body></html>';
  up.set(replyWith(200, html, 'text/html'));
  assertErr(await anPost(true), { status: 502, retry: 'false', includes: ['502 Bad Gateway', '原因 D'], excludes: ['<'] }, 'B12 200 HTML');
  up.set(replyWith(200, '', 'application/json'));
  assertErr(await anPost(true), { status: 502, retry: 'false', includes: ['响应体为空'] }, 'B12 200 空体');
  up.set(replyWith(204, '', null));
  assertErr(await anPost(true), { status: 502, retry: 'false', includes: ['响应体为空'] }, 'B12 204');
  up.set(replyWith(502, html, 'text/html'));
  assertErr(await anPost(true), { status: 502, retry: null, includes: ['502 Bad Gateway', '原因 D'], excludes: ['<'] }, 'B12 HTTP 502 网关页');
  const std = '{"type":"error","error":{"type":"api_error","message":"中转内部错误"}}';
  up.set(replyWith(500, std, 'application/json'));
  const r = await anPost(true);
  assertErr(r, { status: 500, retry: null, includes: ['中转内部错误'], errType: 'api_error' }, 'B12 HTTP 500 标准 JSON');
  assert.deepEqual(r.json, JSON.parse(std), 'B12 HTTP 500:体应与中转原 JSON 一致');
});

test('B13a 正常回复(流式/非流式/Content-Type 标错/流式请求收到非流式 Message)字节与中转发出的完全一致', T, async () => {
  const same = (r, body, label) => {
    assert.equal(r.status, 200, `${label}:应 200,实际 ${r.status},体 ${r.text.slice(0, 200)}`);
    assert.ok(r.buf.equals(Buffer.from(body, 'utf8')), `${label}:调用方收到的字节应与中转发出的完全一致,实际 ${r.text.slice(0, 200)}`);
  };
  up.set(replyWith(200, NORMAL_SSE, SSE)); same(await anPost(true), NORMAL_SSE, 'B13 正常 SSE(含 ping)');
  up.set(replyWith(200, NORMAL_MESSAGE, 'application/json')); same(await anPost(false), NORMAL_MESSAGE, 'B13 正常非流式 Message');
  for (const ct of ['application/json', 'text/plain', null]) {
    up.set(replyWith(200, NORMAL_SSE, ct)); same(await anPost(true), NORMAL_SSE, `B13 SSE 正文标成 ${ct}`);
  }
  up.set(replyWith(200, NORMAL_MESSAGE, 'application/json')); same(await anPost(true), NORMAL_MESSAGE, 'B13 流式请求收到非流式 Message');
});

test('B13b 中转首个事件是标准 error:流式请求原样透传,非流式请求改成 529 不加 false', T, async () => {
  up.set(replyWith(200, OVERLOADED, SSE));
  const r = await anPost(true);
  assert.equal(r.status, 200, `B13 流式请求 + 首个事件 error:应 200,实际 ${r.status},体 ${r.text.slice(0, 200)}`);
  assert.ok(r.buf.equals(Buffer.from(OVERLOADED, 'utf8')), `B13 流式请求 + 首个事件 error:字节应与中转发出的一致,实际 ${r.text.slice(0, 200)}`);
  up.set(replyWith(200, OVERLOADED, SSE));
  assertErr(await anPost(false), { status: 529, retry: null, exact: '忙', errType: 'overloaded_error' }, 'B13 非流式请求 + 首个事件 error');
});
