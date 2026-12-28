// r328-domestic-proxy 验收（四）：上游 14 类错误分类与诊断响应头 + r309/单 Key 相邻回归（T15–T19）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL, SSE_CT, loadIsolatedProxies, startUpstream, sendOnce, writeChunk,
  httpPost, oaData, oaChunk, assertErrorEnvelope, assertNoSecretWindows, assertNoAnsiControl,
} from './lib.mjs';

const proxies = await loadIsolatedProxies();
const oaUp = await startUpstream();
const anUp = await startUpstream();
const redirUp = await startUpstream();

const OA_KEY = 'sk-r328-err-oa-SECRETKEY0123456789';
const AN_KEY = 'sk-r328-err-an-SECRETKEY0123456789';

proxies.oaMod.setOpenAIUpstream({ baseURL: `${oaUp.baseURL}/v1`, apiKey: OA_KEY, model: MODEL });
proxies.anMod.setAnthropicUpstream({ baseURL: anUp.baseURL, authToken: AN_KEY });

after(async () => {
  await Promise.all([oaUp.close(), anUp.close(), redirUp.close(), proxies.close()]);
});

const callOa = (stream = false, path = '/v1/messages') => httpPost(proxies.oaPort, {
  path,
  body: { model: MODEL, max_tokens: 64, stream, messages: [{ role: 'user', content: 'hi' }] },
});
const callAn = (stream = false, path = '/v1/messages?beta=true') => httpPost(proxies.anPort, {
  path,
  body: { model: MODEL, max_tokens: 64, stream, messages: [{ role: 'user', content: 'hi' }] },
});

const withHeadersTimeout = async (ms, fn) => {
  const prev = process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS;
  if (ms === undefined) delete process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS;
  else process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS = String(ms);
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS;
    else process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS = prev;
  }
};

test('T15 错误分类（鉴权与权限桶）：401/200 鉴权、400 回显不误判、403 JSON vs WAF/HTML 与 cf-ray', async () => {
  // 401 -> auth_invalid
  oaUp.set((_req, res) => sendOnce(res, 401, JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key' } })));
  assertErrorEnvelope(await callOa(false), { status: 401, category: 'auth_invalid' }, '401');

  // 200 精确鉴权码 -> auth_invalid
  oaUp.set((_req, res) => sendOnce(res, 200, JSON.stringify({ error: { code: 'authentication_error', message: 'bad' } })));
  assertErrorEnvelope(await callOa(false), { category: 'auth_invalid' }, '200 authentication_error');

  // 400 回显 invalid_api_key 不得误判为 auth_invalid
  oaUp.set((_req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: 'prompt mentions invalid_api_key literal' } })));
  assertErrorEnvelope(await callOa(false), { status: 400, category: 'bad_request' }, '400 echo invalid_api_key');

  // 403 JSON（含 +json 与 charset 参数，且仅带 cf-ray 不判质询）-> auth_forbidden
  oaUp.set((_req, res) => sendOnce(
    res, 403, JSON.stringify({ error: { message: 'forbidden' } }),
    'application/problem+json; charset=utf-8', { 'cf-ray': '8a1b2c3d-SJC' },
  ));
  assertErrorEnvelope(await callOa(false), { status: 403, category: 'auth_forbidden' }, '403 +json + cf-ray');

  // 403 HTML / cf-mitigated: challenge -> gateway_transient
  oaUp.set((_req, res) => sendOnce(res, 403, '<!doctype html><html>challenge __cf_chl</html>', 'text/html'));
  assertErrorEnvelope(await callOa(false), { status: 403, category: 'gateway_transient' }, '403 HTML');

  oaUp.set((_req, res) => sendOnce(res, 403, JSON.stringify({ error: 'blocked' }), 'application/json', { 'cf-mitigated': 'challenge' }));
  assertErrorEnvelope(await callOa(false), { status: 403, category: 'gateway_transient' }, '403 cf-mitigated');
});

test('T16 错误分类（额度/内容安全含 1301/超限/工具/模型）：402 映射 429、429 禁改写超限', async () => {
  // 402 -> 对外 429 + x-should-retry: false + quota_exhausted
  oaUp.set((_req, res) => sendOnce(res, 402, JSON.stringify({ error: { message: 'Payment required' } })));
  assertErrorEnvelope(await callOa(false), { status: 429, category: 'quota_exhausted', retry: 'false' }, '402');

  // 429 insufficient_quota -> quota_exhausted
  oaUp.set((_req, res) => sendOnce(res, 429, JSON.stringify({ error: { code: 'insufficient_quota', message: 'quota empty' } })));
  assertErrorEnvelope(await callOa(false), { status: 429, category: 'quota_exhausted', retry: 'false' }, '429 quota');

  // 智谱 1301 结构化码 -> content_safety；非结构化文案偶然含 1301 不误判
  oaUp.set((_req, res) => sendOnce(res, 400, JSON.stringify({ error: { code: '1301', message: 'sensitive input' } })));
  assertErrorEnvelope(await callOa(false), { status: 400, category: 'content_safety' }, '400 zhipu 1301');

  oaUp.set((_req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: 'line 1301 syntax issue' } })));
  assertErrorEnvelope(await callOa(false), { status: 400, category: 'bad_request' }, '400 plain 1301 text');

  // 400 内容安全词组 -> content_safety
  oaUp.set((_req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: '触发内容安全审核' } })));
  assertErrorEnvelope(await callOa(false), { status: 400, category: 'content_safety' }, '400 内容安全');

  // 400 上下文超限 -> context_overflow + prompt is too long:
  oaUp.set((_req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: 'maximum context length exceeded' } })));
  const ovMsg = assertErrorEnvelope(await callOa(false), { status: 400, category: 'context_overflow' }, '400 context_overflow');
  assert.ok(ovMsg.startsWith('prompt is too long: '), `超限消息须以 prompt is too long: 开头，实际: ${ovMsg}`);

  // 429 含 "too many tokens" -> rate_limited + subkind=tpm，绝不改写为 prompt is too long:
  oaUp.set((_req, res) => sendOnce(res, 429, JSON.stringify({ error: { message: 'too many tokens per minute' } })));
  const tpmMsg = assertErrorEnvelope(await callOa(false), { status: 429, category: 'rate_limited', subkind: 'tpm' }, '429 tpm');
  assert.ok(!tpmMsg.startsWith('prompt is too long:'), '429 绝不得改写为上下文超限文案');

  // 400 tool_unsupported
  oaUp.set((_req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: 'tools are not supported by this model' } })));
  assertErrorEnvelope(await callOa(false), { status: 400, category: 'tool_unsupported' }, '400 tool_unsupported');

  // 404 / 模型未开通 -> model_not_found_or_denied
  oaUp.set((_req, res) => sendOnce(res, 404, JSON.stringify({ error: { code: 'model_not_found', message: 'not found' } })));
  assertErrorEnvelope(await callOa(false), { status: 404, category: 'model_not_found_or_denied' }, '404 model_not_found');

  oaUp.set((_req, res) => sendOnce(res, 403, JSON.stringify({ error: { message: '该模型未开通，请先申请' } })));
  assertErrorEnvelope(await callOa(false), { status: 403, category: 'model_not_found_or_denied' }, '403 模型未开通');
});

test('T17 错误分类（限流子型/网关/网络/unknown/headers_timeout）与脱敏、截断 500、禁重定向', async () => {
  // rate_limited subkind: rpm / concurrency / generic
  oaUp.set((_req, res) => sendOnce(res, 429, JSON.stringify({ error: { message: 'requests per minute limit reached' } })));
  assertErrorEnvelope(await callOa(false), { status: 429, category: 'rate_limited', subkind: 'rpm' }, '429 rpm');

  oaUp.set((_req, res) => sendOnce(res, 429, JSON.stringify({ error: { message: 'concurrency limit exceeded' } })));
  assertErrorEnvelope(await callOa(false), { status: 429, category: 'rate_limited', subkind: 'concurrency' }, '429 concurrency');

  // 503 -> gateway_transient
  oaUp.set((_req, res) => sendOnce(res, 503, JSON.stringify({ error: { message: 'service unavailable' } })));
  assertErrorEnvelope(await callOa(false), { status: 503, category: 'gateway_transient' }, '503');

  // 200 非预期形态 -> 502 + unknown + x-should-retry: false
  oaUp.set((_req, res) => sendOnce(res, 200, JSON.stringify({ weird: true })));
  assertErrorEnvelope(await callOa(false), { status: 502, category: 'unknown', retry: 'false' }, '200 unknown');

  // 响应头超时 -> headers_timeout
  await withHeadersTimeout('150', async () => {
    oaUp.set(() => { /* 挂起 */ });
    const rTo = await callOa(false);
    assertErrorEnvelope(rTo, { status: 502, category: 'headers_timeout', retry: 'false' }, 'headers_timeout');
    oaUp.closeAllSockets();
  });

  // 连接中途重置 -> network_non_retryable
  oaUp.set((req) => { setTimeout(() => { try { req.socket.destroy(); } catch {} }, 10); });
  const rNet = await callOa(false);
  assertErrorEnvelope(rNet, { status: 502, category: 'network_non_retryable' }, 'network reset');

  // ANSI 剥离 + 密钥打码 + 截断 <= 500 码点
  const noisy = `\u001b[31mbad\u001b[0m key=${OA_KEY} ${'长'.repeat(800)}`;
  oaUp.set((_req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: noisy } })));
  const rSan = await callOa(false);
  const sanMsg = assertErrorEnvelope(rSan, { status: 400, category: 'bad_request' }, 'sanitize');
  assertNoAnsiControl(sanMsg, 'sanitize');
  assertNoSecretWindows(sanMsg, OA_KEY, 'sanitize');
  assert.ok([...sanMsg].length <= 500, `错误文本应截断至 <= 500 码点，实际 ${[...sanMsg].length}`);

  // 禁自动跟随 302 重定向
  redirUp.set((_req, res) => sendOnce(res, 200, '{"should":"not-reach"}'));
  oaUp.set((_req, res) => sendOnce(res, 302, '', 'text/plain', { location: `${redirUp.baseURL}/stolen` }));
  await callOa(false);
  assert.equal(redirUp.requests.length, 0, '代理严禁自动跟随重定向');
});

test('T18 [相邻回归 · 对标 r309] 两路代理响应头超时默认 300000ms、清晰超时文案且无二次鉴权探测', async () => {
  for (const [name, mod] of [['openai-proxy', proxies.oaMod], ['anthropic-proxy', proxies.anMod]]) {
    assert.equal(mod.DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, 300000, `${name}: 默认超时常量应为 300000`);
  }
  await withHeadersTimeout('200', async () => {
    for (const [name, up, fn] of [['openai', oaUp, () => callOa(false)], ['anthropic', anUp, () => callAn(false)]]) {
      up.set(() => { /* 挂起 */ });
      const r = await fn();
      assert.equal(r.status, 502, `${name}: 超时应返 502`);
      assert.equal(r.headers['x-should-retry'], 'false', `${name}: 超时应带 x-should-retry: false`);
      assert.equal(r.json?.error?.message, 'upstream fetch failed: upstream headers timeout (200ms)', `${name}: 超时文案应保持兼容`);
      assert.equal(up.requests.length, 1, `${name}: 响应头超时不应触发二次 auth-probe 探测`);
      up.closeAllSockets();
    }
  });
});

test('T19 [相邻回归] 两路代理单 Key 正常非流式与流式转发均返回 200 且内容完整', async () => {
  oaUp.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    id: 'cmpl_ok_oa',
    choices: [{ index: 0, message: { role: 'assistant', content: 'OA正常' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  })));
  const rOa = await callOa(false);
  assert.equal(rOa.status, 200);
  assert.deepEqual(rOa.json?.content, [{ type: 'text', text: 'OA正常' }]);

  oaUp.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, oaChunk({ content: 'OA流' }));
    await writeChunk(res, oaChunk({}, 'stop'));
    await writeChunk(res, oaData('[DONE]'));
    res.end();
  });
  const rOaSt = await callOa(true);
  assert.equal(rOaSt.status, 200);
  assert.ok(rOaSt.text.includes('OA流'));

  const anBody = JSON.stringify({
    id: 'msg_ok_an',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content: [{ type: 'text', text: 'AN正常' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 2, output_tokens: 3 },
  });
  anUp.set((_req, res) => sendOnce(res, 200, anBody));
  const rAn = await callAn(false);
  assert.equal(rAn.status, 200);
  assert.equal(rAn.text, anBody);
});
