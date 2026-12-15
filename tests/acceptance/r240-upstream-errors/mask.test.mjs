// r240 凭证打码用例 B14-B15:两个代理都测。服务商把「这次请求实际发出的凭证」回显进错误文字,返回体里不许出现凭证的连续 8 字。
import test from 'node:test';
import assert from 'node:assert/strict';
import { P, MODEL, startUpstream, send, credsOf, oaPost, anPost, oaChunk, dataLine, parseSse, SSE, assertErr, assertNoWindows } from './lib.mjs';

const oaMod = await import(new URL('../../../server/services/openai-proxy.js', import.meta.url).href);
const anMod = await import(new URL('../../../server/services/anthropic-proxy.js', import.meta.url).href);
const oaUp = await startUpstream(P.oaUp);
const anUp = await startUpstream(P.anUp);
assert.equal(Number(await oaMod.startOpenAIProxy(P.oaProxy)), P.oaProxy);
assert.equal(Number(await anMod.startAnthropicProxy(P.anProxy)), P.anProxy);
const T = { timeout: 120000 };
const KEY = 'sk-fake-test+ab/CD=0123456789abcdefABCDEF';
assert.ok(KEY.length >= 40);

const targets = [
  { name: 'OpenAI 转换代理', up: oaUp, call: oaPost, config: (k) => oaMod.setOpenAIUpstream({ baseURL: `http://127.0.0.1:${P.oaUp}/v1`, apiKey: k, model: MODEL }) },
  { name: 'Anthropic 格式代理', up: anUp, call: anPost, config: (k) => anMod.setAnthropicUpstream({ baseURL: `http://127.0.0.1:${P.anUp}`, authToken: k }) },
];
// 回显处理器:build(echo) 返回 [status, body, contentType];echo 是这次请求实际收到的凭证拼接
const echoHandler = (build, seen) => (req, res, rec) => {
  const creds = credsOf(rec); seen.creds = creds;
  const [status, body, ct] = build(creds.join(' / '));
  send(res, status, body, ct);
};
const jsonErr = (message, extra = {}) => JSON.stringify({ error: { message, ...extra } });
const parsedTexts = (r) => {
  const out = [r.text];
  if (r.json) out.push(JSON.stringify(r.json));
  for (const e of parseSse(r.text)) out.push(JSON.stringify(e.data));
  return out.join('\n');
};

test('B14 服务商回显凭证:各类错误路径的返回体都不含凭证连续 8 字,状态码与头与不回显时相同', T, async () => {
  const scenarios = [
    ['HTTP 400', false, (e) => [400, jsonErr(`bad request ${e}`), 'application/json']],
    ['HTTP 401', false, (e) => [401, jsonErr(`invalid key ${e}`), 'application/json']],
    ['HTTP 500', false, (e) => [500, jsonErr(`internal error ${e}`), 'application/json']],
    ['200 带 error(流式请求)', true, (e) => [200, jsonErr(`余额不足 ${e}`, { code: 'insufficient_quota' }), 'application/json']],
    ['200 带 error(非流式请求)', false, (e) => [200, jsonErr(`参数错误 ${e}`), 'application/json']],
    ['流里的 error 数据行', false, (e) => [200, dataLine({ error: { message: `流中出错 ${e}` } }), SSE]],
    ['流中途的 error 数据行', true, (e) => [200, oaChunk({ content: '开头' }) + dataLine({ error: { message: `流中出错 ${e}` } }), SSE]],
    ['200 不是回复', false, (e) => [200, `<html><title>网关</title><body>echo ${e}</body></html>`, 'text/html']],
    ['超限改写的 400', false, (e) => [400, jsonErr(`prompt is too long: 250000 tokens > 200000 maximum. context_length_exceeded ${e}`, { type: 'invalid_request_error', code: 'context_length_exceeded' }), 'application/json']],
  ];
  for (const t of targets) {
    t.config(KEY);
    for (const [label, stream, build] of scenarios) {
      const L = `B14 ${t.name} ${label}`;
      const seen = {};
      t.up.set(echoHandler((e) => build(e), seen));
      const r = await t.call(stream, { headers: { 'x-api-key': KEY } });
      assert.ok(seen.creds?.some((c) => c.length >= 8), `${L}:夹具自检:服务商应收到凭证,实际 ${JSON.stringify(seen.creds)}`);
      // 对照:同一路径但不回显(echo 换成固定无害文字),状态码与头应一致
      t.up.set(echoHandler(() => build('NOECHO'), {}));
      const plain = await t.call(stream, { headers: { 'x-api-key': KEY } });
      assert.equal(r.status, plain.status, `${L}:状态码应与不回显时相同(${plain.status}),实际 ${r.status}`);
      assert.equal(r.headers.get('x-should-retry'), plain.headers.get('x-should-retry'), `${L}:x-should-retry 应与不回显时相同`);
      const all = parsedTexts(r);
      for (const c of seen.creds) assertNoWindows(all, c, L);
      if (/application\/json/.test(r.headers.get('content-type') ?? '')) assert.ok(r.json, `${L}:体仍应能解析为 JSON,实际 ${r.text.slice(0, 200)}`);
      else if (/event-stream/.test(r.headers.get('content-type') ?? '')) assert.ok(parseSse(r.text).some((e) => e.event === 'error' || e.data?.type === 'error'), `${L}:SSE 里应有 error 事件,实际 ${r.text.slice(0, 200)}`);
    }
  }
});

test('B15 打码边界:长文字、跨 256KB、嵌套转义、不误伤普通词、短 Key', T, async () => {
  for (const t of targets) {
    t.config(KEY);
    const key = () => KEY;
    let L = `B15 ${t.name} 495 个 x 加 Key`;
    let seen = {};
    t.up.set(echoHandler((e) => [400, jsonErr('x'.repeat(495) + e), 'application/json'], seen));
    let r = await t.call(false, { headers: { 'x-api-key': KEY } });
    for (const c of seen.creds ?? [key()]) assertNoWindows(parsedTexts(r), c, L);
    assert.ok(r.json, `${L}:体仍应能解析为 JSON`);

    L = `B15 ${t.name} Key 跨在响应体第 256KB 处`;
    seen = {};
    t.up.set((req, res, rec) => {
      const creds = credsOf(rec); seen.creds = creds;
      send(res, 500, ' '.repeat(262144 - 20) + creds.join(' ') + ' tail', 'text/html');
    });
    r = await t.call(false, { headers: { 'x-api-key': KEY } });
    for (const c of seen.creds ?? [key()]) assertNoWindows(parsedTexts(r), c, L);

    L = `B15 ${t.name} Key 在嵌套 JSON 深层且含 / 写成 \\/`;
    seen = {};
    t.up.set((req, res, rec) => {
      const creds = credsOf(rec); seen.creds = creds;
      const esc = creds[0].replace(/\//g, '\\/');
      send(res, 400, `{"error":{"message":"fail"},"debug":{"a":{"b":{"c":{"d":"${esc}"}}}}}`, 'application/json');
    });
    r = await t.call(false, { headers: { 'x-api-key': KEY } });
    for (const c of seen.creds ?? [key()]) { assertNoWindows(parsedTexts(r), c, L); assertNoWindows(r.text, c.replace(/\//g, '\\/'), L); }

    for (const [status, msg] of [[429, 'Too many requests'], [500, 'Out of disk']]) {
      L = `B15 ${t.name} 普通词「${msg}」原样保留`;
      t.up.set((req, res) => send(res, status, jsonErr(msg), 'application/json'));
      assertErr(await t.call(false, { headers: { 'x-api-key': KEY } }), { status, retry: null, exact: msg }, L);
    }

    L = `B15 ${t.name} 6 字短 Key 被回显`;
    t.config('Zx9!qW');
    t.up.set((req, res, rec) => send(res, 400, jsonErr(`bad key ${credsOf(rec).join(' ')}`), 'application/json'));
    seen = {};
    r = await t.call(false, { headers: { 'x-api-key': 'Zx9!qW' } });
    assert.ok(!parsedTexts(r).includes('Zx9!qW'), `${L}:返回体不应含这 6 字,实际 ${r.text.slice(0, 200)}`);

    L = `B15 ${t.name} 3 字 Key 不处理`;
    t.config('abc');
    t.up.set((req, res) => send(res, 400, jsonErr('invalid key abc here'), 'application/json'));
    assertErr(await t.call(false, { headers: { 'x-api-key': 'abc' } }), { status: 400, retry: null, exact: 'invalid key abc here' }, L);
  }
});
