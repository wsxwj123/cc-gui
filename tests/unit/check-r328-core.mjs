// r328 核心纯模块白盒单元测试：覆盖 openai-compat.js、api-key-pool.js 与 upstream-errors.js 新增诊断接口。
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  sanitizeToolSchema,
  repairToolArgumentsJson,
  MAX_TOOL_ARGS_UNITS,
  createThinkTagParser,
  splitThinkTags,
  isOllamaUpstream,
  normalizeOllamaChatUrl,
  resolveOllamaNumCtx,
  isOllamaModelNotFound404,
  shouldStripOllamaNumCtx,
} from '../../server/utils/openai-compat.js';
import {
  ApiKeyPool,
  maskApiKey,
  cleanPoolKey,
  cleanKeyLabel,
  computePoolCredHash,
  normalizeEndpointOrigin,
} from '../../server/utils/api-key-pool.js';
import {
  UPSTREAM_ERROR_CATEGORIES,
  parseRetryAfterMs,
  classifyUpstreamError,
  diagnoseUpstreamError,
  isMeaningfulStructuredError,
  reasonFromBodyText,
  sendOkBodyError,
  SLOW_ERROR_MS,
} from '../../server/utils/upstream-errors.js';
import { requestTraceStore } from '../../server/utils/request-trace.js';
import {
  setOpenAIUpstream, startOpenAIProxy, stopOpenAIProxy, streamOpenAIToAnthropic, streamOllamaToAnthropic,
} from '../../server/services/openai-proxy.js';
import {
  setAnthropicUpstream, startAnthropicProxy, stopAnthropicProxy,
} from '../../server/services/anthropic-proxy.js';
import {
  setGeminiUpstream, startGeminiProxy, stopGeminiProxy,
} from '../../server/services/gemini-proxy.js';

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

ok('sanitizeToolSchema 幂等、RFC 6901、原型键过滤与共享 $defs', () => {
  const input = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $defs: {
      'a/b~c': { type: 'string', format: 'uuid', deprecated: true },
      loop: { $ref: '#/$defs/loop' },
    },
    type: 'object',
    properties: {
      first: { $ref: '#/$defs/a~1b~0c' },
      second: { $ref: '#/$defs/a~1b~0c' },
      badLoop: { $ref: '#/$defs/loop' },
      proto: { $ref: '#/$defs/__proto__/x' },
      nu: { const: null },
      ex: { type: 'number', exclusiveMinimum: 5 },
      boolEx: { type: 'number', exclusiveMinimum: true },
      tup: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'integer' }] },
      mixedType: { type: ['string', 'null'], enum: ['ok', null, 123] },
    },
    required: ['first', 'orphan', 'first'],
    additionalProperties: false,
  };
  const snapshot = JSON.stringify(input);
  const once = sanitizeToolSchema(input);
  assert.equal(JSON.stringify(input), snapshot, '纯函数不得突变入参');
  assert.deepEqual(once.required, ['first']);
  assert.equal(once.additionalProperties, undefined);
  assert.equal(once.$defs, undefined);
  assert.deepEqual(once.properties.first, { type: 'string', format: 'uuid' });
  assert.deepEqual(once.properties.second, { type: 'string', format: 'uuid' });
  assert.deepEqual(once.properties.badLoop, { type: 'object' });
  assert.deepEqual(once.properties.proto, { type: 'object' });
  assert.deepEqual(once.properties.nu, { type: 'null' });
  assert.equal(once.properties.ex.minimum, 5);
  assert.equal(once.properties.boolEx.minimum, undefined);
  assert.deepEqual(once.properties.tup.items, { anyOf: [{ type: 'string' }, { type: 'integer' }] });
  assert.deepEqual(once.properties.mixedType, { type: 'string', enum: ['ok'] });
  const idempotentInput = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: { a: { type: 'string', format: 'uuid' }, b: { type: 'object' } },
    required: ['a', 'a', 'orphan'],
  };
  const id1 = sanitizeToolSchema(idempotentInput);
  assert.deepEqual(sanitizeToolSchema(id1), id1, '常规净化结果必须幂等');
});

ok('repairToolArgumentsJson 严格失败闭合与 2 层解包上限', () => {
  assert.deepEqual(repairToolArgumentsJson('  '), { ok: true, value: {}, repaired: true, method: 'empty', error: null });
  assert.equal(repairToolArgumentsJson('{"a":1}', { finishReason: 'length' }).ok, false);
  assert.equal(repairToolArgumentsJson('', { streamAborted: true }).ok, false);
  assert.equal(repairToolArgumentsJson('{"a":1,,}').ok, false);
  assert.equal(repairToolArgumentsJson('{"a":1}}').ok, false);
  assert.equal(repairToolArgumentsJson('{"a":1}{"a":1}').ok, false);
  assert.equal(repairToolArgumentsJson('{"a":1}{"b":2}').ok, false);
  assert.equal(repairToolArgumentsJson('prefix {"a":1}').ok, false);
  assert.equal(repairToolArgumentsJson(JSON.stringify('   ')).error, 'tool_args_empty_after_unwrap');
  assert.equal(repairToolArgumentsJson('```json\n  \n```').error, 'tool_args_empty_after_unwrap');
  assert.deepEqual(repairToolArgumentsJson('```json\n' + JSON.stringify('{"k":1,}') + '\n```').value, { k: 1 });
  assert.deepEqual(repairToolArgumentsJson(JSON.stringify('```\n{"k":2,}\n```')).value, { k: 2 });
  assert.equal(repairToolArgumentsJson(JSON.stringify(JSON.stringify(JSON.stringify('{"k":3}')))).ok, false);
  assert.equal(repairToolArgumentsJson('{"a":"' + 'x'.repeat(256 * 1024) + '"}').error, 'tool_args_too_large');
});

ok('createThinkTagParser 流式任意切分一致、代码围栏保护、</think> 复位行首', () => {
  const sample = '前<think>  \n</think><THINK>思考</Think></think>```js\n<think>字面</think>\n```\n`<think>行内</think>`\n\n<think>真实</think>后';
  const expected = splitThinkTags(sample);
  const p = createThinkTagParser();
  const out = [];
  for (const ch of sample) {
    for (const ev of p.push(ch)) {
      const prev = out[out.length - 1];
      if (prev && prev.type === ev.type) prev.text += ev.text;
      else out.push({ ...ev });
    }
  }
  for (const ev of p.flush()) {
    const prev = out[out.length - 1];
    if (prev && prev.type === ev.type) prev.text += ev.text;
    else out.push({ ...ev });
  }
  assert.deepEqual(out, expected);
  assert.equal(expected.filter((x) => x.type === 'thinking').map((x) => x.text).join('|'), '思考|真实');
});

ok('Ollama 识别、URL 规范化、num_ctx 优先级、404 区分与 400/422 剥离', () => {
  assert.equal(isOllamaUpstream({ baseURL: 'http://127.0.0.1:11434/v1' }), true);
  assert.equal(isOllamaUpstream({ baseURL: 'http://[::1]/ollama/v1' }), true);
  assert.equal(isOllamaUpstream({ baseURL: 'https://api.example.com/v1', providerKind: 'ollama' }), true);
  assert.equal(isOllamaUpstream({ baseURL: 'https://api.openai.com/v1' }), false);
  assert.equal(normalizeOllamaChatUrl('http://127.0.0.1:11434/v1/chat/completions'), 'http://127.0.0.1:11434/api/chat');
  assert.equal(normalizeOllamaChatUrl('http://127.0.0.1:11434/api/chat'), 'http://127.0.0.1:11434/api/chat');
  assert.equal(resolveOllamaNumCtx('qwen3:32b[1m]', { contextWindow: 0 }, {}, () => 16384), 16384);
  assert.equal(resolveOllamaNumCtx('custom:7b', { contextWindow: -1 }, {}, () => null), 32768);
  assert.equal(resolveOllamaNumCtx('custom:7b', { contextWindow: 50000 }, { num_ctx: 65536 }, () => 8192), 65536);
  assert.equal(isOllamaModelNotFound404('{"error":"model \'x\' not found, try pulling it first"}', 'application/json'), true);
  assert.equal(isOllamaModelNotFound404('404 page not found', 'text/plain'), false);
  assert.equal(shouldStripOllamaNumCtx(400, 'unknown parameter options.num_ctx'), true);
  assert.equal(shouldStripOllamaNumCtx(400, 'invalid options supplied'), false);
});

ok('parseRetryAfterMs 与 diagnoseUpstreamError 14 类边界', () => {
  assert.equal(UPSTREAM_ERROR_CATEGORIES.length, 14);
  assert.equal(parseRetryAfterMs('5'), 5000);
  assert.equal(parseRetryAfterMs('0'), 1000);
  assert.equal(parseRetryAfterMs('9999'), 600000);
  assert.equal(parseRetryAfterMs('+5'), null);
  assert.equal(parseRetryAfterMs('1e2'), null);
  assert.equal(parseRetryAfterMs('1.5'), null);
  assert.equal(diagnoseUpstreamError({ status: 502, fetchKind: 'reset' }).category, 'network_non_retryable');
  assert.equal(diagnoseUpstreamError({ status: 502, fetchKind: 'connect' }).category, 'gateway_transient');
  assert.equal(diagnoseUpstreamError({ status: 502, headersTimeout: true }).category, 'headers_timeout');
  assert.equal(diagnoseUpstreamError({ status: 400, codes: ['1301'] }).category, 'content_safety');
  assert.equal(diagnoseUpstreamError({ status: 400, message: 'error 1301' }).category, 'bad_request');
  assert.equal(diagnoseUpstreamError({ status: 400, message: 'invalid_api_key echoed' }).category, 'bad_request');
  assert.equal(diagnoseUpstreamError({ status: 403, contentType: 'application/problem+json', message: 'denied' }).category, 'auth_forbidden');
  assert.equal(diagnoseUpstreamError({ status: 403, contentType: 'text/html', message: 'denied' }).category, 'gateway_transient');
  assert.equal(diagnoseUpstreamError({ status: 403, contentType: 'application/json', headers: { 'cf-mitigated': 'challenge' } }).category, 'gateway_transient');
  assert.equal(diagnoseUpstreamError({ status: 403, contentType: 'application/json', headers: { 'cf-ray': 'abc' }, message: 'denied' }).category, 'auth_forbidden');
  assert.equal(diagnoseUpstreamError({ status: 403, codes: ['account_suspended'] }).isAccountSuspended, true);
  assert.equal(diagnoseUpstreamError({ status: 429, message: 'too many tokens per minute' }).subKind, 'tpm');
  assert.equal(diagnoseUpstreamError({ status: 429, message: 'too many tokens per minute' }).category, 'rate_limited');
});

ok('ApiKeyPool epoch 防覆盖、403 熔断、掩码与 Origin 比较', () => {
  assert.equal(maskApiKey(''), '');
  assert.equal(maskApiKey('short12345'), '***');
  assert.equal(maskApiKey('sk-1234567890ab'), 'sk-***90ab');
  assert.equal(cleanPoolKey('Bearer sk-1234567890abcdef').value, 'sk-1234567890abcdef');
  assert.equal(cleanPoolKey('sk-123 456').ok, false);
  assert.equal(cleanPoolKey('sk-***abcd').ok, false);
  assert.equal(cleanKeyLabel('a'.repeat(41)).ok, false);
  assert.equal(computePoolCredHash(['k2', 'k1']), computePoolCredHash(['k1', 'k2']));
  assert.equal(normalizeEndpointOrigin('https://EXAMPLE.com:443/v1').origin, normalizeEndpointOrigin('https://example.com/v2').origin);

  const pool = new ApiKeyPool({
    primaryKey: 'sk-primary-111122223333',
    apiKeys: [
      { id: 'b1', key: 'sk-backup-111122223333', enabled: true },
      { id: 'b2', key: 'sk-backup-444455556666', enabled: true },
    ],
    strategy: 'failover',
  });
  const first = pool.pick({ now: 1000 });
  assert.equal(first.id, 'primary');
  pool.markFailure('primary', { category: 'auth_forbidden', keyStateHint: 'cooling', now: 1000 });
  // 并发慢请求持旧 epoch 尝试 markSuccess，不得覆盖新故障态
  assert.equal(pool.markSuccess('primary', first.epoch), false);
  assert.equal(pool.getSnapshot(1500).find((s) => s.id === 'primary').status, 'cooling');
  // 60s 内第 2 枚不同 Key 撞通用 403 -> 触发池级熔断
  const res2 = pool.markFailure('b1', { category: 'auth_forbidden', keyStateHint: 'cooling', now: 2000 });
  assert.equal(res2.breakerOpen, true);
  // b2 成功立即清空熔断
  const b2 = pool.pick({ now: 2500 });
  assert.equal(b2.id, 'b2');
  assert.equal(pool.markSuccess('b2', b2.epoch), true);
  assert.equal(pool.isForbiddenBreakerOpen(2600), false);
});

// ── R1 裁判 + 安全审计打回修复专项白盒回归 ──────────────────────────────────────
function startFakeHttp(handlerFn) {
  let handler = handlerFn;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => handler(req, res, body));
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({
      port: srv.address().port,
      set(fn) { handler = fn; },
      close: () => new Promise((r) => srv.close(() => r())),
    }));
  });
}

async function runAsync(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

ok('R1-3 无数字 codeStatus 的 200+error 归 unknown（status 502, noRetry true）', () => {
  const d = diagnoseUpstreamError({ status: 200, codeStatus: null, message: 'generic upstream failure' });
  assert.equal(d.category, 'unknown');
  assert.equal(d.status, 502);
  assert.equal(d.noRetry, true);
  assert.equal(d.failoverable, false);
  const d503 = diagnoseUpstreamError({ status: 200, codeStatus: 503, message: 'busy' });
  assert.equal(d503.category, 'gateway_transient');
  assert.equal(d503.status, 503);
});

ok('R1-顺手3 超 32 字符闭合围栏正确关闭围栏', () => {
  const openFence = '```';
  const closeFence = '`'.repeat(40);
  const txt = `${openFence}js\n<think>字面</think>\n${closeFence}\n<think>真实</think>尾`;
  const segs = splitThinkTags(txt);
  assert.equal(segs.filter((s) => s.type === 'thinking').map((s) => s.text).join('|'), '真实');
  assert.ok(segs.filter((s) => s.type === 'text').map((s) => s.text).join('').includes('<think>字面</think>'));
});

await runAsync('R1-1 低 headersTimeout (500ms) 多 Key 切换不挂死且返回成功', async () => {
  const prev = process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS;
  process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS = '500';
  const k0 = 'sk-r1-lowto-0-000111222333';
  const k1 = 'sk-r1-lowto-1-000111222333';
  const up = await startFakeHttp((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth.includes(k0)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
  });
  const oaPort = await startOpenAIProxy(0);
  try {
    setOpenAIUpstream({ baseURL: `http://127.0.0.1:${up.port}/v1`, apiKey: k0, apiKeys: [{ id: 'b1', key: k1, enabled: true }], model: 'm1' });
    const r = await fetch(`http://127.0.0.1:${oaPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-cgui-key-failover-tried'), '1');
  } finally {
    if (prev === undefined) delete process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS;
    else process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS = prev;
    await stopOpenAIProxy();
    await up.close();
  }
});

await runAsync('R1-2 Anthropic 代理 1301 / tool_unsupported / 400 余额 / 403 WAF 与 diagnose 一致', async () => {
  const up = await startFakeHttp(() => {});
  const anPort = await startAnthropicProxy(0);
  try {
    setAnthropicUpstream({ baseURL: `http://127.0.0.1:${up.port}`, authToken: 'sk-r1-an-000111222333' });
    const post = () => fetch(`http://127.0.0.1:${anPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });

    up.set((_q, res) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { code: '1301', message: 'blocked' } })); });
    let r = await post();
    assert.equal(r.status, 400);
    assert.equal(r.headers.get('x-cgui-error-category'), 'content_safety');
    assert.equal(r.headers.get('x-should-retry'), 'false');

    up.set((_q, res) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'tools are not supported' } })); });
    r = await post();
    assert.equal(r.status, 400);
    assert.equal(r.headers.get('x-cgui-error-category'), 'tool_unsupported');
    assert.equal(r.headers.get('x-should-retry'), 'false');

    up.set((_q, res) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: '账户余额不足' } })); });
    r = await post();
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('x-cgui-error-category'), 'quota_exhausted');
    assert.equal(r.headers.get('x-should-retry'), 'false');

    up.set((_q, res) => { res.writeHead(403, { 'Content-Type': 'text/html' }); res.end('<html>Just a moment</html>'); });
    r = await post();
    assert.equal(r.status, 403);
    assert.equal(r.headers.get('x-cgui-error-category'), 'gateway_transient');
    assert.equal(r.headers.get('x-should-retry'), null);
  } finally {
    await stopAnthropicProxy();
    await up.close();
  }
});

await runAsync('R1-4/5/6 流中 256 KiB 早停、混合正文+坏工具不调 onSuccess、未写头断连必 settle', async () => {
  const makeStreamMock = () => {
    const ls = {};
    let stopped = false;
    return {
      isStopped: () => stopped,
      emit: (ev, v) => ls[ev]?.(v),
      stream: { on(ev, cb) { ls[ev] = cb; return this; }, stop() { stopped = true; } },
    };
  };
  const makeResMock = () => {
    let body = '';
    const res = {
      statusCode: 0,
      headers: {},
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(s, h) { res.statusCode = s; res.headers = h || {}; res.headersSent = true; },
      write(chunk) { body += String(chunk); },
      end(chunk) { if (chunk) body += String(chunk); res.writableEnded = true; },
      getBody: () => body,
    };
    return res;
  };

  // (5) 流中 256 KiB 早停
  {
    const up = makeStreamMock();
    const res = makeResMock();
    let failedCalled = 0;
    streamOpenAIToAnthropic(up.stream, res, 'm1', {
      secrets: [], startedAt: Date.now(), hasTools: true, onStreamFailed: () => { failedCalled += 1; },
    });
    const half = 'x'.repeat(MAX_TOOL_ARGS_UNITS / 2 + 10);
    up.emit('data', Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'big_fn', arguments: half } }] } }] })}\n`));
    up.emit('data', Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: half } }] } }] })}\n`));
    assert.equal(up.isStopped(), true, '超 256 KiB 应立即中止上游流');
    assert.equal(failedCalled, 1);
    assert.equal(res.statusCode, 502);
    assert.equal(res.headers['x-cgui-error-category'], 'invalid_tool_args');
  }

  // (6) 混合前置正文 + 损坏工具调用，hasTools=true 时绝不调 onSuccess
  {
    const up = makeStreamMock();
    const res = makeResMock();
    let successCalled = 0;
    streamOpenAIToAnthropic(up.stream, res, 'm1', {
      secrets: [], startedAt: Date.now(), hasTools: true, onSuccess: () => { successCalled += 1; },
    });
    up.emit('data', Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '前置正文' } }] })}\n`));
    up.emit('data', Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'bad_fn', arguments: '{"x":' } }], }, finish_reason: 'tool_calls' }] })}\n`));
    up.emit('data', Buffer.from('data: [DONE]\n'));
    up.emit('end');
    assert.equal(successCalled, 0, '混合正文+坏工具流绝不得调用 onSuccess');
    assert.ok(res.getBody().includes('event: error') && !res.getBody().includes('message_stop'));
  }

  // (4) 未写头断连触发 onStreamFailed
  {
    const up = makeStreamMock();
    const res = makeResMock();
    let onCloseCb = null;
    let failedCalled = 0;
    streamOpenAIToAnthropic(up.stream, res, 'm1', {
      secrets: [], startedAt: Date.now(), setOnClientClose: (fn) => { onCloseCb = fn; }, onStreamFailed: () => { failedCalled += 1; },
    });
    onCloseCb?.();
    assert.equal(failedCalled, 1);
  }
});

await runAsync('R1-8 错标 text/plain SSE 回放分支支持首事件 200+error 切 Key', async () => {
  const k0 = 'sk-r1-replay-0-000111222333';
  const k1 = 'sk-r1-replay-1-000111222333';
  const up = await startFakeHttp((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth.includes(k0)) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('data: {"error":{"code":429,"message":"rate limit"}}\n\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"choices":[{"index":0,"delta":{"content":"ok-replay"}}]}\n\ndata: [DONE]\n\n');
  });
  const oaPort = await startOpenAIProxy(0);
  try {
    setOpenAIUpstream({ baseURL: `http://127.0.0.1:${up.port}/v1`, apiKey: k0, apiKeys: [{ id: 'b1', key: k1, enabled: true }], model: 'm1' });
    const r = await fetch(`http://127.0.0.1:${oaPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-cgui-key-failover-tried'), '1');
    assert.ok(text.includes('ok-replay'));
  } finally {
    await stopOpenAIProxy();
    await up.close();
  }
});

await runAsync('R2-1 200+error (code:403) 与 Anthropic SSE permission_error 归 auth_forbidden 并切 Key', async () => {
  const d403 = diagnoseUpstreamError({ status: 200, codeStatus: 403, message: 'denied', contentType: 'text/event-stream' });
  assert.equal(d403.category, 'auth_forbidden');
  assert.equal(d403.status, 403);
  assert.equal(d403.noRetry, true);
  assert.equal(d403.failoverable, true);

  const k0 = 'sk-r2-sse403-0-000111222333';
  const k1 = 'sk-r2-sse403-1-000111222333';
  const up = await startFakeHttp((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth.includes(k0)) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('event: error\ndata: {"type":"error","error":{"type":"permission_error","message":"forbidden key"}}\n\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok","usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
  const anPort = await startAnthropicProxy(0);
  try {
    setAnthropicUpstream({ baseURL: `http://127.0.0.1:${up.port}`, authToken: k0, apiKeys: [{ id: 'b1', key: k1, enabled: true }] });
    const r = await fetch(`http://127.0.0.1:${anPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-cgui-key-failover-tried'), '1');
    assert.ok(text.includes('msg_ok'));
  } finally {
    await stopAnthropicProxy();
    await up.close();
  }
});

await runAsync('R2-2 streamOllamaToAnthropic 超长无换行流触发 PARSE_FAIL_MAX 早停与 onStreamFailed', async () => {
  const ls = {};
  let stopped = false;
  let failedCalled = 0;
  let body = '';
  const res = {
    statusCode: 0, headers: {}, headersSent: false, writableEnded: false, destroyed: false,
    writeHead(s, h) { res.statusCode = s; res.headers = h || {}; res.headersSent = true; },
    write(c) { body += String(c); },
    end(c) { if (c) body += String(c); res.writableEnded = true; },
  };
  streamOllamaToAnthropic(
    { on(ev, cb) { ls[ev] = cb; return this; }, stop() { stopped = true; } },
    res,
    'm1',
    { secrets: [], startedAt: Date.now(), onStreamFailed: () => { failedCalled += 1; } },
  );
  // 连续投喂超长无换行分片（每片 > 4 MiB）直至触发 PARSE_FAIL_MAX
  const chunk = Buffer.alloc(4 * 1024 * 1024 + 16, 0x61);
  for (let i = 0; i < 1200 && !stopped; i += 1) {
    ls.data(chunk);
  }
  assert.equal(stopped, true, '超长无换行流达到 PARSE_FAIL_MAX 后必须立即中止');
  assert.equal(failedCalled, 1, '超长无换行早停必须调用 onStreamFailed');
  assert.equal(res.statusCode, 502);
  assert.equal(res.headers['x-should-retry'], 'false');
  assert.ok(body.includes('解析失败次数过多'));
});

ok('R2-顺手2/3 对象型工具参数超 256 KiB 拒收与 CRLF 含空格空行复位反引号', () => {
  const bigObj = { pad: 'z'.repeat(MAX_TOOL_ARGS_UNITS + 10) };
  assert.equal(repairToolArgumentsJson(bigObj).ok, false);
  assert.equal(repairToolArgumentsJson(bigObj).error, 'tool_args_too_large');
  const crlf = '正文 `未闭合\r\n   \r\n<think>应识别</think>尾';
  const segs = splitThinkTags(crlf);
  assert.equal(segs.filter((s) => s.type === 'thinking').map((s) => s.text).join('|'), '应识别');
});

ok('r350 HTTP 500 归 gateway_transient、10000 vs 10001ms 边界、15s 额度 500 与退化 JSON 拦截', () => {
  assert.equal(SLOW_ERROR_MS, 10_000);
  const now = 5_000_000;
  const dExact = diagnoseUpstreamError({ status: 500, message: 'boom', startedAt: now - SLOW_ERROR_MS, now });
  assert.equal(dExact.category, 'gateway_transient');
  assert.equal(dExact.status, 500);
  assert.equal(dExact.noRetry, false, '恰好 10000ms 不应标 noRetry');
  assert.equal(dExact.failoverable, false);
  assert.equal(dExact.keyStateHint, null);

  const dOver = diagnoseUpstreamError({ status: 500, message: 'boom', startedAt: now - SLOW_ERROR_MS - 1, now });
  assert.equal(dOver.category, 'gateway_transient');
  assert.equal(dOver.status, 500);
  assert.equal(dOver.noRetry, true, '10001ms 必须标 noRetry');
  assert.equal(dOver.failoverable, false);

  const d200 = diagnoseUpstreamError({ status: 200, codeStatus: 500, message: 'boom', startedAt: now - 200, now });
  assert.equal(d200.category, 'gateway_transient');
  assert.equal(d200.status, 500);
  assert.equal(d200.noRetry, false);

  const dQuotaCode = diagnoseUpstreamError({
    status: 500, codes: ['insufficient_balance'], message: 'balance empty', startedAt: now - 15_000, now,
  });
  assert.equal(dQuotaCode.category, 'quota_exhausted');
  assert.equal(dQuotaCode.status, 429);
  assert.equal(dQuotaCode.noRetry, true);
  assert.equal(dQuotaCode.failoverable, false, '15s 额度 500 不应切 Key');

  const dQuotaMsg = diagnoseUpstreamError({
    status: 500, message: 'Insufficient Balance', startedAt: now - 15_000, now,
  });
  assert.equal(dQuotaMsg.category, 'quota_exhausted');
  assert.equal(dQuotaMsg.status, 429);
  assert.equal(dQuotaMsg.noRetry, true);
  assert.equal(dQuotaMsg.failoverable, false);

  const dQuotaSnake = diagnoseUpstreamError({
    status: 500, message: 'insufficient_balance: account depleted', startedAt: now - 15_000, now,
  });
  assert.equal(dQuotaSnake.category, 'quota_exhausted');
  assert.equal(dQuotaSnake.status, 429);
  assert.equal(dQuotaSnake.noRetry, true);
  assert.equal(dQuotaSnake.failoverable, false);

  const dCreditSvc = diagnoseUpstreamError({
    status: 500, message: 'Internal error while querying credit balance service', startedAt: now - 200, now,
  });
  assert.equal(dCreditSvc.category, 'gateway_transient');
  assert.equal(dCreditSvc.status, 500);
  assert.equal(dCreditSvc.failoverable, false, '普通 500 含裸词 credit balance 不得误杀为额度耗尽并切 Key');
  assert.equal(dCreditSvc.noRetry, false);
  const dCreditSvc200 = diagnoseUpstreamError({
    status: 200, codeStatus: 500, message: 'Internal error while querying credit balance service', startedAt: now - 15_000, now,
  });
  assert.equal(dCreditSvc200.category, 'gateway_transient');
  assert.equal(dCreditSvc200.status, 500);
  assert.equal(dCreditSvc200.failoverable, false);
  assert.equal(dCreditSvc200.noRetry, true);

  // R2: classifyUpstreamError 与 diagnoseUpstreamError / sendOkBodyError 在 400/500 额度桶上完全一致
  assert.deepEqual(
    classifyUpstreamError({ status: 500, message: 'Internal error while querying credit balance service', startedAt: now - 200, now }),
    { status: 500, noRetry: false },
  );
  assert.deepEqual(
    classifyUpstreamError({ status: 500, message: 'insufficient_balance', startedAt: now - 200, now }),
    { status: 429, noRetry: true },
  );
  for (const qm of ['credit_balance_too_low', 'quota exhausted', 'credits depleted']) {
    assert.deepEqual(classifyUpstreamError({ status: 500, message: qm, startedAt: now - 200, now }), { status: 429, noRetry: true }, qm);
  }
  const fakeOkRes = {
    statusCode: 0, headers: {}, headersSent: false, body: '',
    writeHead(s, h) { this.statusCode = s; this.headers = h || {}; this.headersSent = true; },
    end(c) { if (c) this.body += String(c); },
  };
  sendOkBodyError(fakeOkRes, { error: { code: 500, message: 'Internal error while querying credit balance service' } }, { secrets: [], startedAt: Date.now() });
  assert.equal(fakeOkRes.statusCode, 500);
  assert.equal(fakeOkRes.headers['x-cgui-error-category'], 'gateway_transient');
  assert.equal(fakeOkRes.headers['x-should-retry'], undefined);

  assert.equal(isMeaningfulStructuredError({ format: 'openai', message: '{"status":500}', codes: [] }, { error: { status: 500 } }), true);
  assert.equal(isMeaningfulStructuredError({ format: 'openai', message: '{"status":500}', codes: [] }), true);
  assert.equal(isMeaningfulStructuredError({ format: 'openai', message: '{"code":1}', codes: [] }, { error: { code: 1 } }), false);
  assert.equal(isMeaningfulStructuredError({ format: 'openai', message: '{"code":500}', codes: [] }, { error: { code: 500 } }), true);

  for (const bad of ['{}', '{"foo":"bar"}', '{"error":""}', '{"error":"   "}', '{"error":null}', '{"error":{}}', '{"error":{"message":"   "}}', '{"detail":""}', '{"detail":"   "}']) {
    const r = reasonFromBodyText(bad, []);
    assert.equal(r.format, 'text', `退化 JSON 应降回 text: ${bad}`);
    assert.equal(isMeaningfulStructuredError(r), false, `退化 JSON 不得判为结构化错误: ${bad}`);
  }
  assert.equal(isMeaningfulStructuredError({ format: 'openai', message: '{}', codes: [] }), false);
  assert.equal(isMeaningfulStructuredError({ format: 'openai', message: 'x', codes: [] }, { error: { message: '   ' } }), false);
  assert.equal(isMeaningfulStructuredError({ format: 'anthropic', message: 'x', codes: [] }, { type: 'error', error: { message: '   ' } }), false);
  assert.equal(isMeaningfulStructuredError({ format: 'detail', message: '   ', codes: [] }, { detail: '   ' }), false);
  for (const good of ['{"error":{"code":500}}', '{"error":{"type":"api_error"}}', '{"error":{"message":"boom"}}', '{"detail":"bad"}']) {
    assert.notEqual(reasonFromBodyText(good, []).format, 'text', `有效错误 JSON 应保留结构化格式: ${good}`);
  }
});

await runAsync('r350 gemini-proxy preStreamError 200+code:500 与无码 200+error 准确区分', async () => {
  const up = await startFakeHttp(() => {});
  const gPort = await startGeminiProxy(0);
  try {
    setGeminiUpstream({ baseURL: `http://127.0.0.1:${up.port}/v1beta`, apiKey: 'sk-r350-gem-000111222333' });
    const post = () => fetch(`http://127.0.0.1:${gPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });

    up.set((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"error":{"code":500,"message":"boom"}}\n\n');
    });
    let r = await post();
    assert.equal(r.status, 500);
    assert.equal(r.headers.get('x-cgui-error-category'), 'gateway_transient');
    assert.equal(r.headers.get('x-should-retry'), null);

    up.set((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"error":{"message":"no code"}}\n\n');
    });
    r = await post();
    assert.equal(r.status, 502);
    assert.equal(r.headers.get('x-cgui-error-category'), 'unknown');
    assert.equal(r.headers.get('x-should-retry'), 'false');

    up.set((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"error":{"code":400,"status":"RESOURCE_EXHAUSTED","message":"quota hit"}}\n\n');
    });
    r = await post();
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('x-cgui-error-category'), 'rate_limited');

    up.set((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"error":{"code":400,"status":"INVALID_ARGUMENT","message":"blocked","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"API_KEY_IP_ADDRESS_BLOCKED"}]}}\n\n');
    });
    r = await post();
    assert.equal(r.status, 403);
    assert.equal(r.headers.get('x-cgui-error-category'), 'auth_forbidden');

    up.set((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"error":{"code":"500","message":"boom"}}\n\n');
    });
    r = await post();
    assert.equal(r.status, 500);
    assert.equal(r.headers.get('x-cgui-error-category'), 'gateway_transient');

    // R2: 流中途 parsed.error（started === true）与 preStreamError 统一口径
    up.set((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n');
      res.end('data: {"error":{"message":"no code mid"}}\n\n');
    });
    r = await post();
    await r.text();
    let lastTrace = requestTraceStore.query({ limit: 1 }).traces[0];
    assert.equal(lastTrace.httpStatus, 502);
    assert.equal(lastTrace.errorCategory, 'unknown');

    up.set((_q, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n');
      res.end('data: {"error":{"code":500,"message":"mid boom"}}\n\n');
    });
    r = await post();
    await r.text();
    lastTrace = requestTraceStore.query({ limit: 1 }).traces[0];
    assert.equal(lastTrace.httpStatus, 500);
    assert.equal(lastTrace.errorCategory, 'gateway_transient');
  } finally {
    await stopGeminiProxy();
    await up.close();
  }
});

console.log(`Summary: ${passed} passed, 0 failed`);
