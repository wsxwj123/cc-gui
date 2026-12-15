// r240 OpenAI 转换代理用例 B1-B10(含真实命令行车道)。只经代理的 HTTP 口与公开的启动/配置函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  P, MODEL, startUpstream, send, replyWith, post, msgBody, oaPost, parseSse, dataLine, oaChunk, SSE, sleep,
  assertErr, UNRECOGNIZED, installDnsFailure, makeSelfSignedCert, runCli,
} from './lib.mjs';

const mod = await import(new URL('../../../server/services/openai-proxy.js', import.meta.url).href);
const up = await startUpstream(P.oaUp);
const KEY = 'sk-fake-r240-openai-0123456789abcdef';
const useUp = (baseURL = `http://127.0.0.1:${P.oaUp}/v1`) => mod.setOpenAIUpstream({ baseURL, apiKey: KEY, model: MODEL });
useUp();
assert.equal(Number(await mod.startOpenAIProxy(P.oaProxy)), P.oaProxy, '代理应监听 7751');
const T = { timeout: 150000 };
const errBody = (message, extra = {}) => JSON.stringify({ error: { message, ...extra } });
const USAGE = { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 };

function streamToolUse(text) {
  const ev = parseSse(text);
  const start = ev.find((e) => e.event === 'content_block_start' && e.data?.content_block?.type === 'tool_use');
  assert.ok(start, `流式结果里应有 tool_use 块,实际事件 ${JSON.stringify(ev.map((e) => e.event))}`);
  const json = ev.filter((e) => e.event === 'content_block_delta' && e.data.index === start.data.index && e.data.delta?.type === 'input_json_delta').map((e) => e.data.delta.partial_json).join('');
  return { name: start.data.content_block.name, input: JSON.parse(json) };
}
const stopReasonOfStream = (text) => parseSse(text).find((e) => e.event === 'message_delta')?.data?.delta?.stop_reason;

test('B1 非流式请求收到流式文本:合成完整回复(文字/思考+工具调用,三种 Content-Type)', T, async () => {
  const textStream = oaChunk({ content: '甲' }) + oaChunk({ content: '乙' }) + oaChunk({}, 'stop', { usage: USAGE }) + dataLine('[DONE]');
  for (const ct of [SSE, 'text/plain', 'application/json']) {
    up.set(replyWith(200, textStream, ct)); useUp();
    const r = await oaPost(false);
    assert.equal(r.status, 200, `ct=${ct}:应 200,实际 ${r.status},体 ${r.text.slice(0, 200)}`);
    assert.ok(r.json, `ct=${ct}:体应是 JSON,实际 ${r.text.slice(0, 200)}`);
    assert.deepEqual(r.json.content, [{ type: 'text', text: '甲乙' }], `ct=${ct}:content 应恰为一个 text 块「甲乙」`);
    assert.equal(r.json.stop_reason, 'end_turn', `ct=${ct}:stop_reason`);
    assert.equal(r.json.usage?.output_tokens, 7, `ct=${ct}:output_tokens 应为服务商给的 7`);
  }
  const toolStream = oaChunk({ reasoning_content: '推理一' }) + oaChunk({ reasoning_content: '推理二' })
    + oaChunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] })
    + oaChunk({ tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] })
    + oaChunk({ tool_calls: [{ index: 0, function: { arguments: 'ty":"北' } }] })
    + oaChunk({ tool_calls: [{ index: 0, function: { arguments: '京"}' } }] })
    + oaChunk({}, 'tool_calls', { usage: USAGE }) + dataLine('[DONE]');
  up.set(replyWith(200, toolStream, SSE)); useUp();
  const viaStream = streamToolUse((await oaPost(true)).text);
  const r = await oaPost(false);
  assert.equal(r.status, 200, `思考+工具:应 200,实际 ${r.status},体 ${r.text.slice(0, 200)}`);
  assert.deepEqual((r.json?.content ?? []).map((b) => b.type), ['thinking', 'tool_use'], '思考+工具:content 应依次为 thinking、tool_use');
  assert.ok(String(r.json.content[0].thinking).includes('推理一推理二'), 'thinking 块应含「推理一推理二」');
  assert.equal(r.json.content[1].name, viaStream.name, 'tool_use 的 name 应与流式请求一致');
  assert.deepEqual(r.json.content[1].input, viaStream.input, 'tool_use 的 input 应与流式请求一致');
  assert.deepEqual(viaStream.input, { city: '北京' }, '流式请求自身的 input 应是 {city:北京}(夹具自检)');
});

test('B2 非流式请求遇到流里只有 error 或只有注释行:按原因分类报错', T, async () => {
  up.set(replyWith(200, dataLine({ error: { message: '余额不足 X' } }), SSE)); useUp();
  assertErr(await oaPost(false), { status: 429, retry: 'false', includes: ['余额不足 X'] }, 'B2 余额不足');
  up.set(replyWith(200, dataLine({ error: { message: '参数错误 Y' } }), SSE));
  assertErr(await oaPost(false), { status: 502, retry: 'false', includes: ['参数错误 Y'] }, 'B2 参数错误');
  up.set(replyWith(200, ': ping\n\n', SSE));
  assertErr(await oaPost(false), { status: 502, retry: 'false', prefix: UNRECOGNIZED }, 'B2 只有注释行');
});

test('B3 非流式请求遇到空流/无结束标记/正文含 error 字样:与流式一致或原样当文字', T, async () => {
  const emptyStream = oaChunk({}, 'stop') + dataLine('[DONE]');
  up.set(replyWith(200, emptyStream, SSE)); useUp();
  const viaStream = await oaPost(true);
  const r = await oaPost(false);
  assert.equal(r.status, 200, `空流:应 200,实际 ${r.status},体 ${r.text.slice(0, 200)}`);
  assert.deepEqual(r.json?.content, [], '空流:content 应为空数组');
  assert.ok(!parseSse(viaStream.text).some((e) => e.event === 'content_block_start'), '空流:流式请求结果也不应有内容块(夹具自检)');
  assert.equal(r.json.stop_reason, stopReasonOfStream(viaStream.text), '空流:stop_reason 应与流式请求一致');
  up.set(replyWith(200, oaChunk({ content: '甲' }), SSE));
  const r2 = await oaPost(false);
  assert.equal(r2.status, 200, `无结束标记:应 200,实际 ${r2.status},体 ${r2.text.slice(0, 200)}`);
  assert.deepEqual(r2.json?.content, [{ type: 'text', text: '甲' }], '无结束标记:content 应为「甲」');
  assert.equal(r2.json.stop_reason, 'end_turn', '无结束标记:stop_reason 应为 end_turn');
  const sample = '{"error":1} 是示例';
  up.set(replyWith(200, oaChunk({ content: sample }) + oaChunk({}, 'stop') + dataLine('[DONE]'), SSE));
  const r3 = await oaPost(false);
  assert.equal(r3.status, 200, `正文含 error 字样:应 200,实际 ${r3.status},体 ${r3.text.slice(0, 200)}`);
  assert.deepEqual(r3.json?.content, [{ type: 'text', text: sample }], '正文含 error 字样:应按正常文字处理');
});

test('B4 真实命令行:流中途出错、非流式重试回同样的流,最终显示原因而非空白', T, async () => {
  const body = oaChunk({ content: '开头' }) + dataLine({ error: { message: '中途出错 M' } });
  up.set((req, res) => { res.writeHead(200, { 'content-type': SSE, connection: 'close' }); res.write(body); res.end(); }); useUp();
  const c = await runCli({ proxyPort: P.oaProxy, maxRetries: 2 });
  assert.ok(c.result, `命令行应给出 result 事件,退出码 ${c.code},stderr:${c.stderr.slice(0, 300)}`);
  assert.ok(c.resultText.includes('中途出错 M'), `result 应含「中途出错 M」,实际:${JSON.stringify(c.resultText.slice(0, 300))};退出码 ${c.code};stderr:${c.stderr.slice(0, 300)};事件 ${JSON.stringify(c.events.map((e) => e.type + (e.subtype ? ':' + e.subtype : '')))}`);
});

test('B5 200 带余额不足:代理回 429+false;真实命令行不重试且 10 秒内显示原因', T, async () => {
  up.set(replyWith(200, errBody('余额不足 X', { code: 'insufficient_quota' }))); useUp();
  for (const stream of [true, false]) assertErr(await oaPost(stream), { status: 429, retry: 'false', includes: ['余额不足 X'], errType: 'rate_limit_error' }, `B5 stream=${stream}`);
  const c = await runCli({ proxyPort: P.oaProxy, maxRetries: 5 });
  assert.ok(c.resultText.includes('余额不足 X'), `result 应含「余额不足 X」,实际:${JSON.stringify(c.resultText.slice(0, 300))}`);
  assert.equal(c.retries, 0, `api_retry 事件应为 0 个,实际 ${c.retries}`);
  assert.ok(c.resultMs !== null && c.resultMs <= 10000, `从发出到 result 应不超过 10 秒,实际 ${c.resultMs}ms`);
});

test('B6 200 带参数错误:代理回 502+false;真实命令行服务商只收到 1 次', T, async () => {
  up.set(replyWith(200, errBody('参数错误 G', { type: 'invalid_request_error' }))); useUp();
  for (const stream of [true, false]) assertErr(await oaPost(stream), { status: 502, retry: 'false', includes: ['参数错误 G'] }, `B6 stream=${stream}`);
  up.clear();
  const c = await runCli({ proxyPort: P.oaProxy, maxRetries: 5 });
  assert.equal(up.requests.length, 1, `服务商应共收到 1 次,实际 ${up.requests.length}`);
  assert.ok(c.resultText.includes('参数错误 G'), `result 应含「参数错误 G」,实际:${JSON.stringify(c.resultText.slice(0, 300))}`);
  assert.ok(c.resultMs !== null && c.resultMs <= 10000, `不超过 10 秒,实际 ${c.resultMs}ms`);
});

test('B7 状态码映射表:200 带数字码、HTTP 4xx/429、额度类', T, async () => {
  useUp();
  const rows = [
    ['200 code=503', 200, errBody('原因-503', { code: 503 }), 503, null],
    ['200 code="503"', 200, errBody('原因-503s', { code: '503' }), 503, null],
    ['200 code=429', 200, errBody('原因-429', { code: 429 }), 429, null],
    ['200 code=402', 200, errBody('原因-402', { code: 402 }), 429, 'false'],
    ['HTTP 400', 400, errBody('原因-400'), 400, null],
    ['HTTP 404', 404, errBody('原因-404'), 404, null],
    ['HTTP 413', 413, errBody('原因-413'), 413, null],
    ['HTTP 422', 422, errBody('原因-422'), 422, null],
    ['HTTP 429', 429, errBody('原因-429h'), 429, null],
    ['HTTP 400 余额不足', 400, errBody('账户余额不足,请充值'), 429, 'false'],
  ];
  for (const [label, status, body, wantStatus, wantRetry] of rows) {
    up.set(replyWith(status, body));
    const m = JSON.parse(body).error.message;
    assertErr(await oaPost(false), { status: wantStatus, retry: wantRetry, includes: [m] }, `B7 ${label}`);
  }
});

test('B8 HTTP 500 与 11 秒后才回的 504:代理自己不重试;超过 10 秒的错误加 false;真实命令行次数', T, async () => {
  up.set(replyWith(500, errBody('服务器内部错误 E', { type: 'server_error' }))); useUp();
  assertErr(await oaPost(false), { status: 500, retry: null, includes: ['服务器内部错误 E'] }, 'B8 直接调用 500');
  assert.equal(up.requests.length, 1, `直接调用代理一次,服务商应只收到 1 次,实际 ${up.requests.length}`);
  up.clear();
  const c = await runCli({ proxyPort: P.oaProxy, maxRetries: 5 });
  assert.equal(up.requests.length, 6, `真实命令行:服务商应共收到 6 次(1+5),实际 ${up.requests.length}`);
  assert.ok(c.resultText.includes('服务器内部错误 E'), `result 应含 E,实际:${JSON.stringify(c.resultText.slice(0, 300))}`);
  assert.ok(c.resultMs !== null && c.resultMs <= 60000, `不超过 60 秒,实际 ${c.resultMs}ms`);
  up.set(async (req, res) => { await sleep(11000); send(res, 504, errBody('网关超时 T')); });
  assertErr(await oaPost(false), { status: 504, retry: 'false', includes: ['网关超时 T'] }, 'B8 11 秒后 504');
  up.clear();
  const c2 = await runCli({ proxyPort: P.oaProxy, maxRetries: 5 });
  assert.equal(up.requests.length, 1, `真实命令行遇慢 504:服务商应共收到 1 次,实际 ${up.requests.length}`);
  assert.ok(c2.resultText.includes('网关超时 T'), `result 应含 T,实际:${JSON.stringify(c2.resultText.slice(0, 300))}`);
});

test('B9 连不上:连接被拒不加 false;解析失败、证书错误、收到请求后断开加 false', T, async () => {
  const FF = 'upstream fetch failed';
  useUp(`http://127.0.0.1:${P.dead}/v1`);
  assertErr(await oaPost(false), { status: 502, retry: null, prefix: FF }, 'B9 连接被拒');
  const dnsState = installDnsFailure('no-such-host.r240.invalid');
  useUp(`http://no-such-host.r240.invalid:${P.oaUp}/v1`);
  assertErr(await oaPost(false), { status: 502, retry: 'false', prefix: FF }, 'B9 域名解析失败');
  assert.ok(dnsState.hits > 0, '夹具自检:代理应经 dns.lookup 解析该域名(注入的错误应被触发)');
  const tlsUp = await startUpstream(P.tlsUp, { tls: makeSelfSignedCert() });
  tlsUp.set(replyWith(200, '{}'));
  useUp(`https://127.0.0.1:${P.tlsUp}/v1`);
  assertErr(await oaPost(false), { status: 502, retry: 'false', prefix: FF }, 'B9 证书错误');
  assert.equal(tlsUp.requests.length, 0, '证书错误时请求不应到达服务商');
  tlsUp.close();
  up.set((req, res) => { req.socket.destroy(); }); useUp();
  assertErr(await oaPost(false), { status: 502, retry: 'false', prefix: FF }, 'B9 收到请求后断开');
  assert.equal(up.requests.length, 1, '服务商应收到了那次请求');
});

test('B10 调用方在服务商回复前断开:1 秒内服务商那端的连接被关闭', T, async () => {
  for (const stream of [true, false]) {
    up.set(() => { /* 收下不回 */ }); useUp();
    const ac = new AbortController();
    const pending = fetch(`http://127.0.0.1:${P.oaProxy}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k' }, body: JSON.stringify(msgBody({ stream })), signal: ac.signal }).catch(() => null);
    for (let i = 0; i < 50 && up.requests.length === 0; i++) await sleep(100);
    assert.equal(up.requests.length, 1, `stream=${stream}:服务商应收到请求`);
    const rec = up.requests[0]; const t0 = Date.now();
    ac.abort(); await pending;
    for (let i = 0; i < 40 && rec.closedAt === null; i++) await sleep(50);
    assert.ok(rec.closedAt !== null && rec.closedAt - t0 <= 1000, `stream=${stream}:断开后 1 秒内服务商应观察到连接被关,实际 ${rec.closedAt === null ? '未关闭' : rec.closedAt - t0 + 'ms'}`);
  }
});
