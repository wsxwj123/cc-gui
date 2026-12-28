// r328-domestic-proxy 验收（三）：Ollama 原生 /api/chat 与 options.num_ctx 透传（T11–T14）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  SSE_CT, loadIsolatedProxies, startUpstream, startIsolatedServer,
  sendOnce, writeChunk, httpPost, assertErrorEnvelope,
} from './lib.mjs';

const proxies = await loadIsolatedProxies();
const up = await startUpstream();
const srv = await startIsolatedServer({ tag: 'ollama' });

const OLLAMA_KEY = 'sk-r328-ollama-key-0123456789';

after(async () => {
  await Promise.all([up.close(), srv.stop(), proxies.close()]);
});

const callOa = (body, stream = false) => httpPost(proxies.oaPort, {
  body: {
    model: 'qwen2.5:7b',
    max_tokens: 128,
    stream,
    messages: [{ role: 'user', content: 'hi' }],
    ...body,
  },
});

test('T11 Ollama /ollama 路径识别、拼装 /api/chat、注入 options.num_ctx、原生响应与多轮 tool_name', async () => {
  // 依次验证末尾 /v1/chat/completions 与 /v1 均剥离后拼 /api/chat
  for (const suffix of ['/ollama/v1/chat/completions', '/ollama/v1']) {
    proxies.oaMod.setOpenAIUpstream({
      baseURL: `${up.baseURL}${suffix}`,
      apiKey: OLLAMA_KEY,
      model: 'qwen2.5:7b',
    });
    up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
      model: 'qwen2.5:7b',
      message: {
        role: 'assistant',
        thinking: '原生思考',
        content: '原生回答',
        tool_calls: [{ function: { name: 'get_weather', arguments: { city: '北京' } } }],
      },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 11,
      eval_count: 7,
    })));
    const r = await callOa({
      options: { temperature: 0.2 },
      messages: [
        { role: 'user', content: '北京天气' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_prev', name: 'lookup_city', input: { q: 'BJ' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_prev', content: '101010100' }],
        },
      ],
    }, false);
    assert.equal(r.status, 200, `suffix=${suffix}: 应返回 200，实际 ${r.status}: ${r.text.slice(0, 260)}`);
    assert.equal(up.requests.length, 1);
    assert.equal(up.requests[0].url, '/ollama/api/chat', `suffix=${suffix}: 应规范转发至 /ollama/api/chat`);
    const sent = up.requests[0].json;
    assert.equal(sent?.options?.temperature, 0.2, '应保留已有 options 字段');
    assert.ok(Number.isInteger(sent?.options?.num_ctx) && sent.options.num_ctx >= 4096, `应自动注入 options.num_ctx，实际 ${JSON.stringify(sent?.options)}`);
    const toolMsg = sent?.messages?.find((m) => m.role === 'tool');
    assert.equal(toolMsg?.tool_name, 'lookup_city', '多轮 tool_result 应回传 tool_name');

    const content = r.json?.content || [];
    assert.ok(content.some((b) => b.type === 'thinking' && b.thinking === '原生思考'), '应转换 thinking 块');
    assert.ok(content.some((b) => b.type === 'text' && b.text === '原生回答'), '应转换 text 块');
    const tu = content.find((b) => b.type === 'tool_use');
    assert.ok(tu && typeof tu.id === 'string' && tu.id.length > 0, '缺失 id 的原生 tool_call 应补齐唯一标识');
    assert.equal(r.json?.usage?.input_tokens, 11);
    assert.equal(r.json?.usage?.output_tokens, 7);
  }

  // 流式 NDJSON 原生响应转换
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson', connection: 'close' });
    await writeChunk(res, `${JSON.stringify({ model: 'qwen2.5:7b', message: { role: 'assistant', thinking: '思' }, done: false })}\n`);
    await writeChunk(res, `${JSON.stringify({ model: 'qwen2.5:7b', message: { role: 'assistant', content: '答' }, done: false })}\n`);
    await writeChunk(res, `${JSON.stringify({ model: 'qwen2.5:7b', done: true, done_reason: 'stop', prompt_eval_count: 3, eval_count: 2 })}\n`);
    res.end();
  });
  const rSt = await callOa({}, true);
  assert.equal(rSt.status, 200);
  assert.ok(rSt.text.includes('思') && rSt.text.includes('答'), '流式原生响应应同时产出思考与正文');
});

test('T12 Ollama num_ctx 优先级、显式值保留、去 [1m] 留 :tag 与非法配置回落默认 32768', async () => {
  proxies.oaMod.setOpenAIUpstream({
    baseURL: `${up.baseURL}/ollama/v1`,
    apiKey: OLLAMA_KEY,
    model: 'qwen2.5:7b',
    contextWindow: 0, // 非法配置一律跳过回落，绝不钳位成 4096
  });
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    model: 'qwen2.5:7b',
    message: { role: 'assistant', content: 'ok' },
    done: true,
    done_reason: 'stop',
  })));

  // 1) 请求体显式携带合法正整数 options.num_ctx -> 原样保留
  await callOa({ options: { num_ctx: 65536 } }, false);
  assert.equal(up.requests[0].url, '/ollama/api/chat');
  assert.equal(up.requests[0].json?.options?.num_ctx, 65536, '显式传入的 options.num_ctx 不得被覆写');

  // 2) 未传显式值且 contextWindow=0 -> 跳过 0 回落默认 32768（非 4096）
  up.clear();
  await callOa({ model: 'custom-local-model:7b[1m]' }, false);
  assert.equal(up.requests[0].url, '/ollama/api/chat');
  assert.equal(up.requests[0].json?.options?.num_ctx, 32768, `未命中规则且配置为 0 时应回落 32768（绝非 4096），实际 ${up.requests[0].json?.options?.num_ctx}`);
  assert.ok(up.requests[0].json?.model?.includes(':7b') && !up.requests[0].json?.model?.includes('[1m]'), '查询/透传时应剥离 [1m] 且保留 :tag');
});

test('T13 Ollama 400/422 参数剥离重试、端点非 JSON 404 回退 /v1、模型 JSON 404 直返不回退', async () => {
  proxies.oaMod.setOpenAIUpstream({
    baseURL: `${up.baseURL}/ollama/v1`,
    apiKey: OLLAMA_KEY,
    model: 'qwen2.5:7b',
  });

  // (a) 自动注入 num_ctx 遇 400/422 不识别 options/num_ctx -> 剥离后同 Key 重试一次成功
  let attempt = 0;
  up.set((_req, res) => {
    attempt += 1;
    if (attempt === 1) {
      return sendOnce(res, 400, JSON.stringify({ error: 'unknown field "options.num_ctx"' }));
    }
    return sendOnce(res, 200, JSON.stringify({
      model: 'qwen2.5:7b',
      message: { role: 'assistant', content: '剥离后成功' },
      done: true,
      done_reason: 'stop',
    }));
  });
  const rStrip = await callOa({}, false);
  assert.equal(rStrip.status, 200, `400 不识别 options/num_ctx 应自动剥离重试成功，实际 ${rStrip.status}`);
  assert.equal(up.requests.length, 2, '应恰好发起 2 次上游请求');
  assert.equal('num_ctx' in (up.requests[1].json?.options || {}), false, '重试请求应已剥离 num_ctx');

  // (a2) 用户显式传入 options.num_ctx 时不做自动剥离
  attempt = 0;
  up.set((_req, res) => sendOnce(res, 400, JSON.stringify({ error: 'unknown field "options.num_ctx"' })));
  const rExplicit = await callOa({ options: { num_ctx: 16384 } }, false);
  assert.equal(rExplicit.status, 400, '显式传入的 options.num_ctx 报错不应被静默剥离');
  assert.equal(up.requests.length, 1, '显式传入值时不应重试');

  // (b) 端点路径不存在（非 JSON 404）-> 回退 /v1/chat/completions 且不注 options.num_ctx
  up.set((req, res) => {
    if (req.url === '/ollama/api/chat') {
      return sendOnce(res, 404, '404 page not found', 'text/plain');
    }
    return sendOnce(res, 200, JSON.stringify({
      id: 'chatcmpl_fb',
      choices: [{ index: 0, message: { role: 'assistant', content: '回退v1成功' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    }));
  });
  const rFb = await callOa({}, false);
  assert.equal(rFb.status, 200, `非 JSON 404 应回退 /v1 成功，实际 ${rFb.status}: ${rFb.text.slice(0, 260)}`);
  assert.equal(up.requests.length, 2);
  assert.equal(up.requests[0].url, '/ollama/api/chat');
  assert.equal(up.requests[1].url, '/ollama/v1/chat/completions');
  assert.equal('options' in (up.requests[1].json || {}), false, '回退 /v1 时严禁附加 options.num_ctx');

  // (c) 模型不存在（JSON 404）-> 直接归 model_not_found_or_denied，不回退 /v1
  up.set((_req, res) => sendOnce(res, 404, JSON.stringify({ error: "model 'no-such:99b' not found" })));
  const rNoModel = await callOa({}, false);
  assertErrorEnvelope(rNoModel, {
    status: 404,
    category: 'model_not_found_or_denied',
  }, 'T13(c) 模型不存在 JSON 404');
  assert.equal(up.requests.length, 1, '模型不存在 JSON 404 严禁回退 /v1');
});

test('T14 Ollama 仍禁云元数据与非回环私网；通用 OpenAI 兼容端点不触发 /api/chat 注入', async () => {
  // 1) 通过公开创建接口验证 providerKind: "ollama" 不豁免安全地址校验
  for (const unsafeUrl of ['http://169.254.169.254/latest/meta-data', 'http://10.0.0.1:11434/v1']) {
    const r = await srv.api('POST', '/api/custom-providers', {
      name: 'Unsafe Ollama',
      type: 'openai',
      providerKind: 'ollama',
      baseURL: unsafeUrl,
      apiKey: OLLAMA_KEY,
      models: ['qwen2.5:7b'],
    });
    assert.ok(r.status >= 400 && r.status < 500, `providerKind="ollama" 访问 ${unsafeUrl} 必须被拒，实际 HTTP ${r.status}: ${r.text.slice(0, 200)}`);
  }

  // 2) 通用 OpenAI 兼容端点（无 /ollama 段、无 11434、无 providerKind）不转换且不注 options.num_ctx
  proxies.oaMod.setOpenAIUpstream({
    baseURL: `${up.baseURL}/v1`,
    apiKey: OLLAMA_KEY,
    model: 'gpt-compatible',
  });
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    id: 'chatcmpl_gen',
    choices: [{ index: 0, message: { role: 'assistant', content: 'gen' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })));
  const rGen = await callOa({ model: 'gpt-compatible' }, false);
  assert.equal(rGen.status, 200);
  assert.equal(up.requests[0].url, '/v1/chat/completions', '通用端点不应转 /api/chat');
  assert.equal('options' in (up.requests[0].json || {}), false, '通用端点不应注入 options.num_ctx');
});
