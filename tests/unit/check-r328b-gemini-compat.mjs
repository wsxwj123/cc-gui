#!/usr/bin/env node
// r328b 白盒单元测试：覆盖 gemini-compat.js 核心纯逻辑与 anthropic-proxy 思考签名剥离。
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import {
  applyModelTurnSignatures,
  buildGeminiEndpointURL,
  buildGeminiRequestHeaders,
  buildGeminiThinkingConfig,
  buildGeminiTools,
  classifyGemini400Degrade,
  computeOriginHash,
  computePrevUserDigest,
  createGeminiUsageAccumulator,
  extractGeminiUpstreamError,
  finalizeGeminiAnthropicUsage,
  generateGeminiToolUseId,
  hasQueryOrHashInBaseURL,
  isOfficialGeminiHost,
  makeFcSigKey,
  makeTextSigKey,
  makeThoughtSigKey,
  makeTurnTailSigKey,
  MAX_INLINE_DATA_CHARS,
  measureAndCheckInlineData,
  normalizeGeminiBaseURL,
  sanitizeGeminiToolSchema,
  SKIP_THOUGHT_SIGNATURE_VALIDATOR,
  ThoughtSignatureStore,
  anthropicToGeminiRequest,
  updateGeminiUsageAccumulator,
  validateGeminiBareModel,
} from '../../server/utils/gemini-compat.js';
import {
  isThinkingSignature400,
  normalizeMessagesForCompat,
  stripAllThinkingFromAnthropicBody,
} from '../../server/services/anthropic-proxy.js';

// 1. URL / 官方域 / query/hash / bareModel 校验
assert.equal(hasQueryOrHashInBaseURL('https://generativelanguage.googleapis.com/v1beta?key=abc'), true);
assert.equal(hasQueryOrHashInBaseURL('https://example.com/v1beta?'), true);
assert.equal(hasQueryOrHashInBaseURL('https://example.com/v1beta#frag'), true);
assert.equal(hasQueryOrHashInBaseURL('https://generativelanguage.googleapis.com/v1beta'), false);

assert.equal(isOfficialGeminiHost('https://generativelanguage.googleapis.com/v1beta'), true);
assert.equal(isOfficialGeminiHost('https://Generativelanguage.GoogleAPIs.com.:443/v1beta'), true);
assert.equal(isOfficialGeminiHost('https://generativelanguage.googleapis.com.../v1beta'), true);
assert.equal(isOfficialGeminiHost('https://googleapis.com./v1beta'), true);
assert.equal(isOfficialGeminiHost('https://notgoogleapis.com/v1beta'), false);
assert.equal(isOfficialGeminiHost('https://relay.example.com/googleapis.com'), false);

assert.equal(normalizeGeminiBaseURL('https://relay.example.com/'), 'https://relay.example.com/v1beta');
assert.equal(normalizeGeminiBaseURL('https://relay.example.com/custom/v1'), 'https://relay.example.com/custom/v1');
assert.equal(normalizeGeminiBaseURL('https://relay.example.com/v1alpha2/'), 'https://relay.example.com/v1alpha2');
assert.equal(normalizeGeminiBaseURL('https://relay.example.com/v2beta1'), 'https://relay.example.com/v2beta1');

assert.deepEqual(validateGeminiBareModel('gemini-2.5-flash[1m]'), { ok: true, bareModel: 'gemini-2.5-flash' });
assert.deepEqual(validateGeminiBareModel('models/gemini-3-pro:exp'), { ok: true, bareModel: 'gemini-3-pro:exp' });
for (const bad of ['', '../secret', 'a/b', 'a\\b', 'a?x=1', 'a#h', 'a%20b', 'a b', 'a\nb', '-bad', 'a..b', 'x'.repeat(129)]) {
  assert.equal(validateGeminiBareModel(bad).ok, false, `非法模型名应被拒绝: ${JSON.stringify(bad)}`);
}
assert.equal(
  buildGeminiEndpointURL('https://relay.example.com', 'gemini-2.5:flash', 'streamGenerateContent'),
  'https://relay.example.com/v1beta/models/gemini-2.5%3Aflash:streamGenerateContent?alt=sse',
);

const hOff = buildGeminiRequestHeaders({ stream: true, authMode: 'x-goog-api-key', apiKey: 'k1', disableCompression: true });
assert.equal(hOff['x-goog-api-key'], 'k1');
assert.equal(hOff.Authorization, undefined);
assert.equal(hOff.Accept, 'text/event-stream');
assert.equal(hOff['Accept-Encoding'], 'identity');

// 2. 18 字段白名单 Schema 投影
{
  const raw = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Root',
    additionalProperties: false,
    type: 'object',
    properties: {
      __proto__: { type: 'string' },
      unionField: {
        type: ['ARRAY', 'string', 'null', 'array'],
        items: { type: 'integer', format: 'int32', minimum: 0 },
        minItems: 1,
        minLength: 2,
        enum: ['a', 'b'],
        description: '联合字段',
      },
      inferredObj: {
        properties: { inner: { type: 'string', format: 'uri', maxLength: 10 } },
        required: ['inner', 'dangling'],
      },
      inferredArr: { items: { type: 'number', format: 'double' } },
      inferredStr: { enum: ['x', 'y'] },
      numEnum: { type: 'integer', enum: [1, 2, 3], description: '等级' },
      nullableUnion: {
        nullable: true,
        anyOf: [
          { type: 'null' },
          { anyOf: [{ type: 'string' }, { type: 'number' }] },
        ],
        description: '嵌套可空',
      },
      emptyObj: { type: 'object', properties: {} },
    },
    required: ['unionField', 'missingProp', 'unionField'],
  };
  const proj = sanitizeGeminiToolSchema(raw);
  const proj2 = sanitizeGeminiToolSchema(proj);
  assert.deepEqual(proj, proj2, 'Schema 投影必须幂等');
  assert.equal('$schema' in proj, false);
  assert.equal('additionalProperties' in proj, false);
  assert.equal('title' in proj, false);
  assert.deepEqual(proj.required, ['unionField']);

  const u = proj.properties.unionField;
  assert.ok(Array.isArray(u.anyOf) && u.anyOf.length === 2);
  assert.equal('nullable' in u, false, 'anyOf 容器不得保留 nullable');
  const arrBranch = u.anyOf.find((b) => b.type === 'ARRAY');
  const strBranch = u.anyOf.find((b) => b.type === 'STRING');
  assert.equal(arrBranch.nullable, true);
  assert.equal(arrBranch.minItems, 1);
  assert.deepEqual(arrBranch.items, { type: 'INTEGER', format: 'int32', minimum: 0 });
  assert.equal('minLength' in arrBranch, false);
  assert.equal(strBranch.nullable, true);
  assert.equal(strBranch.minLength, 2);
  assert.deepEqual(strBranch.enum, ['a', 'b']);
  assert.equal('items' in strBranch, false);

  assert.equal(proj.properties.inferredObj.type, 'OBJECT');
  assert.deepEqual(proj.properties.inferredObj.required, ['inner']);
  assert.equal('format' in proj.properties.inferredObj.properties.inner, false);
  assert.equal(proj.properties.inferredArr.type, 'ARRAY');
  assert.equal(proj.properties.inferredStr.type, 'STRING');
  assert.equal('enum' in proj.properties.numEnum, false);
  assert.match(proj.properties.numEnum.description, /1, 2, 3/);

  const nu = proj.properties.nullableUnion;
  assert.equal('nullable' in nu, false);
  assert.equal(nu.anyOf[0].nullable, true);
  assert.equal(nu.anyOf[1].nullable, true);
  assert.equal('properties' in proj.properties.emptyObj, false);

  // 超深度 12 降级
  let deep = { type: 'string' };
  for (let i = 0; i < 16; i += 1) deep = { type: 'object', properties: { n: deep } };
  const deepProj = sanitizeGeminiToolSchema(deep);
  let cur = deepProj;
  let depth = 0;
  while (cur.properties?.n) { cur = cur.properties.n; depth += 1; }
  assert.ok(depth <= 13, `超深 Schema 应在 depth=12 处截断降级，实际=${depth}`);

  // 顶层无 properties 或空 properties 省略 parameters
  const tools = buildGeminiTools([
    { name: 'noArgs', input_schema: { type: 'object', properties: {} } },
    { name: 'nonObj', input_schema: { type: 'string' } },
    { name: 'withArgs', input_schema: { type: 'object', properties: { a: { type: 'string' } } } },
  ]);
  assert.equal('parameters' in tools[0].functionDeclarations[0], false);
  assert.equal('parameters' in tools[0].functionDeclarations[1], false);
  assert.ok(tools[0].functionDeclarations[2].parameters);
}

// 3. computePrevUserDigest（含 inlineData 全量 SHA-256 防同文件头碰撞）
{
  const head = 'A'.repeat(256);
  const d1 = computePrevUserDigest({ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: head + '1' } }] });
  const d2 = computePrevUserDigest({ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: head + '2' } }] });
  assert.notEqual(d1, d2, 'inlineData 同头不同尾必须产生不同 digest');
  assert.equal(computePrevUserDigest(null), '');
}

// 4. ThoughtSignatureStore + 四级尾签名不覆写挂靠 + 哨兵 + LRU 淘汰 + Map 原型安全
{
  const store = new ThoughtSignatureStore({ maxEntries: 3, ttlMs: 1000, maxValueBytes: 128 });
  const originHash = computeOriginHash('https://relay.example.com/v1beta');
  const id1 = generateGeminiToolUseId();
  const id2 = generateGeminiToolUseId();
  assert.match(id1, /^toolu_g_[0-9a-f]{16}$/);
  assert.notEqual(id1, id2);

  // 原型键安全
  assert.equal(store.set('__proto__:x', 'sig'), false);
  const written = applyModelTurnSignatures({
    prevUserDigest: 'u1',
    toolCalls: [{ id: id1, sig: 'fc-sig-1' }],
    textBlocks: [{ text: 'hello', sig: '' }],
    thinkingBlocks: [{ text: 'think', sig: '' }],
    trailingSigs: ['tail-to-text', 'tail-to-turn'],
  }, store, originHash, 100);
  assert.equal(written, 3);
  assert.equal(store.get(makeFcSigKey(originHash, id1), 200), 'fc-sig-1');
  assert.equal(store.get(makeTextSigKey(originHash, 'u1', 'hello'), 200), 'tail-to-text');
  assert.equal(store.get(makeTurnTailSigKey(originHash, 'u1', [id1]), 200), 'tail-to-turn');
  assert.equal(store.get(makeThoughtSigKey(originHash, 'u1', 'think'), 200), null);

  // 序列化超上限 LRU 淘汰
  const s2 = new ThoughtSignatureStore({ maxEntries: 100, ttlMs: 10000, maxValueBytes: 1024 });
  for (let i = 0; i < 10; i += 1) s2.set(`fc:h:id${i}`, 'S'.repeat(50), 100 + i);
  const compact = s2.serialize(300, 200);
  assert.ok(Buffer.byteLength(compact, 'utf8') <= 300);
  const loaded = new ThoughtSignatureStore({ maxEntries: 100, ttlMs: 10000, maxValueBytes: 1024 });
  assert.equal(loaded.loadFromObject(JSON.parse(compact), 200), true);
  assert.equal(loaded.get('fc:h:id0', 200), null, '最旧条目应被淘汰');
  assert.equal(loaded.get('fc:h:id9', 200), 'S'.repeat(50), '最新条目应保留');
}

// 5. 错轮 / 重复 / 孤立 tool_result 降级与紧邻 consumedIds 补桩 + 哨兵注入 + 图片白名单
{
  const reqRes = anthropicToGeminiRequest({
    model: 'gemini-2.5-pro',
    messages: [
      { role: 'user', content: 'start' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'no-sig-thinking' },
          { type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'a' } },
          { type: 'tool_use', id: 'tu_2', name: 'Grep', input: { q: 'x' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_2', content: [{ type: 'text', text: 'ok2' }, { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'PHN2Zz4=' } }] },
          { type: 'tool_result', tool_use_id: 'tu_2', content: 'dup2' },
          { type: 'tool_result', tool_use_id: 'orphan', content: 'bad' },
          { type: 'image', source: { type: 'url', url: 'https://evil.test/x.png' } },
        ],
      },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'late1' }] },
    ],
  }, { bareModel: 'gemini-2.5-pro', originHash: 'origA', sigStore: new ThoughtSignatureStore() });

  const contents = reqRes.request.contents;
  assert.equal(contents[1].parts.some((p) => p.thought), false, '无签名 thinking 必须省略');
  assert.equal(contents[1].parts[0].thoughtSignature, SKIP_THOUGHT_SIGNATURE_VALIDATOR, '全无真签名时首个 fc 注入哨兵');
  assert.equal(contents[2].parts[0].functionResponse.name, 'Read', '缺失 tu_1 必须按顺序补桩置顶');
  assert.equal(contents[2].parts[0].functionResponse.response.output, '(tool result fed via system context)');
  assert.equal(contents[2].parts[1].functionResponse.name, 'Grep');
  assert.equal(contents[2].parts.filter((p) => p.functionResponse).length, 2, '重复/孤立 tool_result 不得生成 functionResponse');
  assert.ok(contents[2].parts.some((p) => typeof p.text === 'string' && p.text.includes('dup2')));
  assert.ok(contents[2].parts.some((p) => typeof p.text === 'string' && p.text.includes('orphan')));
  assert.ok(contents[2].parts.some((p) => typeof p.text === 'string' && p.text.includes('图片链接已忽略')));
  assert.equal(contents[4].parts.filter((p) => p.functionResponse).length, 0, '迟到错轮 tool_result 必须降级为文本');
  assert.ok(contents[4].parts.some((p) => typeof p.text === 'string' && p.text.includes('late1')));

  // 内联体积超 16 MiB 拦截
  const huge = anthropicToGeminiRequest({
    model: 'gemini-2.5-pro',
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(MAX_INLINE_DATA_CHARS + 1) } }] }],
  });
  assert.equal(huge.error, 'INLINE_DATA_TOO_LARGE');
}

// 6. thinkingConfig 分代映射 & 5 能力位优先级判定
{
  assert.deepEqual(buildGeminiThinkingConfig({ thinking: { type: 'enabled' } }, 'gemini-2.5-pro', 4096).config, { includeThoughts: true });
  assert.deepEqual(buildGeminiThinkingConfig({ thinking: { type: 'enabled' } }, 'gemini-3-pro', 4096).config, { includeThoughts: true });
  assert.deepEqual(buildGeminiThinkingConfig({ effort: 'high' }, 'gemini-2.5-pro', 1024).config, { thinkingBudget: 1023, includeThoughts: true });
  assert.deepEqual(buildGeminiThinkingConfig({ effort: 'high' }, 'gemini-2.5-pro', 128).config, { includeThoughts: true });
  assert.deepEqual(buildGeminiThinkingConfig({ thinking: { type: 'disabled' } }, 'gemini-2.5-pro', 1024).config, { thinkingBudget: 0 });
  assert.equal(buildGeminiThinkingConfig({ thinking: { type: 'disabled' } }, 'gemini-2.5-pro', 1024, { noZeroThinkingBudget: true }).config, undefined);
  assert.deepEqual(buildGeminiThinkingConfig({ thinking: { type: 'disabled' } }, 'gemini-3-flash', 1024).config, { thinkingLevel: 'minimal' });
  assert.equal(buildGeminiThinkingConfig({ thinking: { type: 'disabled' } }, 'gemini-3-flash', 1024, { noMinimalThinkingLevel: true }).config, undefined);
  assert.equal(buildGeminiThinkingConfig({ effort: 'minimal' }, 'gemini-3-flash', 1024, { noMinimalThinkingLevel: true }).config, undefined);
  assert.deepEqual(buildGeminiThinkingConfig({ effort: 'xhigh' }, 'gemini-3-flash', 1024).config, { thinkingLevel: 'high', includeThoughts: true });

  assert.equal(classifyGemini400Degrade('Invalid thinking_budget', { sentZeroThinkingBudget: true, sentThinkingConfig: true }, {}), 'noZeroThinkingBudget');
  assert.equal(classifyGemini400Degrade('minimal not allowed', { sentMinimalThinkingLevel: true, sentThinkingConfig: true }, {}), 'noMinimalThinkingLevel');
  assert.equal(classifyGemini400Degrade('Unknown name "id" at function_call', { sentFunctionCallId: true }, {}), 'stripFunctionCallId');
  assert.equal(classifyGemini400Degrade('thoughtSignature unsupported', { sentThoughtSignature: true }, {}), 'stripThoughtSignature');
  assert.equal(classifyGemini400Degrade('Thinking is not supported', { sentThinkingConfig: true }, {}), 'noThinkingConfig');
}

// 7. usageMetadata 累计覆盖与错误前置归一
{
  const acc = createGeminiUsageAccumulator();
  updateGeminiUsageAccumulator(acc, { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 10, thoughtsTokenCount: 5 });
  updateGeminiUsageAccumulator(acc, { promptTokenCount: null, candidatesTokenCount: -1, thoughtsTokenCount: 12 });
  const u = finalizeGeminiAnthropicUsage(acc);
  assert.equal(u.input_tokens, 60);
  assert.equal(u.cache_read_input_tokens, 40);
  assert.equal(u.output_tokens, 22);
  assert.equal(u.cache_creation_input_tokens, 0);

  const e401 = extractGeminiUpstreamError({
    error: { code: 400, status: 'INVALID_ARGUMENT', message: 'bad', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] },
  }, 400);
  assert.equal(e401.effectiveStatus, 401);
  assert.deepEqual(e401.codes, ['invalid_api_key']);

  const e429 = extractGeminiUpstreamError([{
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'limit',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '2.1s' },
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel' }] },
      ],
    },
  }], 429);
  assert.equal(e429.retryAfterSec, 3);
  assert.equal(e429.isDailyQuota, true);
  assert.deepEqual(e429.codes, ['quota_exceeded']);

  // 自然语言含 PerDay 但 quotaId 不含时不得误判日配额
  const e429NotDaily = extractGeminiUpstreamError({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'PerDay mentioned in text',
      details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'RequestsPerMinute', description: 'PerDay hint' }] }],
    },
  }, 429);
  assert.equal(e429NotDaily.isDailyQuota, false);

  // SSE 内嵌错误（httpStatus=null）：采用 error.code 作为 baseStatus
  const eEmbedded = extractGeminiUpstreamError({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'rate limited',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '4.2s' }],
    },
  }, null);
  assert.equal(eEmbedded.effectiveStatus, 429);
  assert.equal(eEmbedded.embeddedCode, 429);
  assert.equal(eEmbedded.retryAfterSec, 5);

  // r350: 退化 JSON 不得判为有效结构化错误，embeddedCode 仅接受 400-599 整数
  for (const raw of ['{"error":{}}', '{"error":{"message":"   "}}', '{"error":{"status":"   "}}', '{}']) {
    const eBad = extractGeminiUpstreamError(raw, 500);
    assert.equal(eBad.hasStructuredError, false, `退化 JSON 应为 hasStructuredError=false: ${raw}`);
    assert.equal(eBad.embeddedCode, null);
  }
  const e500 = extractGeminiUpstreamError({ error: { code: 500, message: 'boom' } }, null);
  assert.equal(e500.hasStructuredError, true);
  assert.equal(e500.embeddedCode, 500);
  assert.equal(e500.effectiveStatus, 500);
  const eNoCode = extractGeminiUpstreamError({ error: { message: 'boom without code' } }, null);
  assert.equal(eNoCode.hasStructuredError, true);
  assert.equal(eNoCode.embeddedCode, null);
  assert.equal(eNoCode.effectiveStatus, 502);
  const eStrCode = extractGeminiUpstreamError({ error: { code: 'insufficient_balance', type: 'billing_error', message: 'empty' } }, 500);
  assert.deepEqual(eStrCode.codes, ['insufficient_balance', 'billing_error']);
  assert.equal(eStrCode.embeddedCode, null);
  assert.equal(eStrCode.hasStructuredError, true);
  const eStrOnlyCode = extractGeminiUpstreamError({ error: { code: 'insufficient_balance' } }, 500);
  assert.equal(eStrOnlyCode.hasStructuredError, true);
  const eStrHttpCode = extractGeminiUpstreamError({ error: { code: '500', message: 'boom' } }, null);
  assert.equal(eStrHttpCode.hasStructuredError, true);
  assert.equal(eStrHttpCode.embeddedCode, 500);
  assert.equal(eStrHttpCode.effectiveStatus, 500);

  // systemInstruction 数组保留独立 text parts
  const sysReq = anthropicToGeminiRequest({
    model: 'gemini-2.5-flash',
    system: [{ type: 'text', text: '规则一' }, { type: 'text', text: '   ' }, { type: 'text', text: '规则二' }],
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(sysReq.request.systemInstruction.parts, [{ text: '规则一' }, { text: '规则二' }]);
}

// 8. r350: anthropic-proxy 预处理保留非空 thinking（含 signature: '' 与 undefined）+ 反应式 400 双语序自愈
{
  const norm = JSON.parse(normalizeMessagesForCompat(Buffer.from(JSON.stringify({
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'empty-sig', signature: '' }] },
      { role: 'user', content: 'follow' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'no-sig-field' }, { type: 'text', text: 'ok' }] },
    ],
  }))).toString('utf8')).messages;
  assert.equal(norm.length, 4, '预处理阶段不得静态删除非空 thinking(即使 signature 为空串)');
  assert.equal(norm[1].content.some((b) => b.type === 'thinking' && b.thinking === 'empty-sig' && b.signature === ''), true, 'signature: "" 非空 thinking 必须保留');
  assert.equal(norm[3].content.some((b) => b.type === 'thinking' && b.thinking === 'no-sig-field'), true, '无 signature 字段非空 thinking 必须保留');

  // 双语序思考签名 400 判定（含点号路径、empty signature、redacted_thinking 与 HMAC/JWT 等反例）
  for (const pos of [
    'signature cannot be empty in thinking',
    'empty signature in thinking block',
    'messages.1.content.0.thinking.signature: Field required',
    'redacted_thinking signature invalid',
    'Invalid `signature` in `thinking` block',
    'thinking block signature mismatch',
  ]) {
    assert.equal(isThinkingSignature400(pos), true, `应命中思考签名 400: ${pos}`);
  }
  for (const neg of [
    'HMAC signature invalid',
    'JWT signature missing',
    'webhook signature required',
    'missing api_key signature',
    'signature cannot be empty',
    'thinking mode requires budget_tokens',
    'thinking signature\nmissing',
  ]) {
    assert.equal(isThinkingSignature400(neg), false, `不得误伤非思考签名 400: ${neg}`);
  }
  assert.equal(isThinkingSignature400('first line ok\nredacted_thinking signature invalid'), true);

  const stripped = stripAllThinkingFromAnthropicBody(Buffer.from(JSON.stringify({
    thinking: { type: 'enabled', budget_tokens: 1024 },
    messages: [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 'foreign' }, { type: 'redacted_thinking', data: 'r' }] },
      { role: 'user', content: 'b' },
    ],
  })));
  assert.equal(stripped.changed, true);
  assert.equal(stripped.empty, false);
  const sParsed = JSON.parse(stripped.body.toString('utf8'));
  assert.deepEqual(sParsed.thinking, { type: 'enabled', budget_tokens: 1024 }, '剥离历史思考块时须保留顶层 thinking 开关');
  assert.equal(sParsed.messages.length, 1);
  assert.equal(sParsed.messages[0].role, 'user');

  const allEmpty = stripAllThinkingFromAnthropicBody(Buffer.from(JSON.stringify({
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'only' }, { type: 'redacted_thinking', data: 'x' }] }],
  })));
  assert.equal(allEmpty.empty, true);
}

// 9. R2 返修回归断言：无工具轮次 turn: 尾签名还原、嵌套 tool_result 不递归放大、多字节 UTF-8 超限、O(N) 序列化、256 工具上限与 16384 节点预算
{
  const nowTs = Date.now();
  const sigStore = new ThoughtSignatureStore({ maxEntries: 3000, ttlMs: 60_000, maxValueBytes: 1024 });
  const originHash = computeOriginHash('https://relay.example.com/v1beta');
  const prevDigest = computePrevUserDigest({ role: 'user', parts: [{ text: 'u-no-tool' }] });
  applyModelTurnSignatures({
    prevUserDigest: prevDigest,
    toolCalls: [],
    textBlocks: [{ text: '已有文本', sig: 'sig-text-1' }],
    thinkingBlocks: [],
    trailingSigs: ['sig-tail-no-tool'],
  }, sigStore, originHash, nowTs);
  const reqNoTool = anthropicToGeminiRequest({
    model: 'gemini-2.5-flash',
    messages: [
      { role: 'user', content: 'u-no-tool' },
      { role: 'assistant', content: '已有文本' },
      { role: 'user', content: '继续' },
    ],
  }, { bareModel: 'gemini-2.5-flash', originHash, sigStore });
  const modelParts = reqNoTool.request.contents[1].parts;
  assert.equal(modelParts[0].thoughtSignature, 'sig-text-1');
  assert.deepEqual(modelParts[1], { text: '', thoughtSignature: 'sig-tail-no-tool' }, '无工具轮次必须还原 turn: 尾签名');

  // 嵌套 tool_result 不递归放大：仅展开 1 层，深层嵌套被忽略不误触发或栈溢出
  const nestedIgnored = measureAndCheckInlineData([{
    role: 'user',
    content: [{
      type: 'tool_result',
      tool_use_id: 't1',
      content: [{
        type: 'tool_result',
        tool_use_id: 't2',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(MAX_INLINE_DATA_CHARS + 1) } }],
      }],
    }],
  }]);
  assert.equal(nestedIgnored, null, '嵌套 tool_result 不应再递归展开');

  // 多字节 UTF-8 字节计量：字符数 < 16 MiB 但 UTF-8 字节数 > 16 MiB 时必须拦截
  const mbData = '中'.repeat(Math.floor(MAX_INLINE_DATA_CHARS / 2)); // ~8M chars, ~24M UTF-8 bytes
  const mbErr = measureAndCheckInlineData([{
    role: 'user',
    content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: mbData } }],
  }]);
  assert.equal(mbErr?.error, 'INLINE_DATA_TOO_LARGE', '多字节 UTF-8 超 16 MiB 字节上限必须拦截');

  // 大索引 O(N) serialize 正确裁剪且不阻塞
  const bigStore = new ThoughtSignatureStore({ maxEntries: 3000, ttlMs: 10000, maxValueBytes: 2048 });
  for (let i = 0; i < 2000; i += 1) bigStore.set(`fc:h:k${i}`, 'S'.repeat(200), 100 + i);
  const bigOut = bigStore.serialize(50_000, 500);
  assert.ok(Buffer.byteLength(bigOut, 'utf8') <= 50_000);
  const bigParsed = JSON.parse(bigOut);
  assert.ok(bigParsed.entries.length > 0 && bigParsed.entries[bigParsed.entries.length - 1][0] === 'fc:h:k1999');

  // buildGeminiTools 256 工具上限与 16384 总节点预算
  const manyTools = Array.from({ length: 280 }, (_, i) => ({
    name: `t_${i}`,
    input_schema: { type: 'object', properties: { p: { type: 'string' } } },
  }));
  assert.equal(buildGeminiTools(manyTools)[0].functionDeclarations.length, 256);

  const budgetTools = Array.from({ length: 200 }, (_, i) => ({
    name: `b_${i}`,
    input_schema: {
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: 120 }, (__, j) => [`k${j}`, { type: 'string' }])),
    },
  }));
  const builtBudget = buildGeminiTools(budgetTools)[0].functionDeclarations;
  assert.equal(builtBudget.length, 200);
  assert.equal('parameters' in builtBudget[builtBudget.length - 1], false, '超出 16384 节点总预算后应降级省略 parameters');
}

// 13. R3 files.js 路径守卫回归：fail-closed、祖先目录删除拦截、工作区文件不误拦、Windows 长前缀与 8.3 短名
{
  const { isProtectedHomePath, precheckProtectedLexical } = await import('../../server/routes/files.js');

  const fakeHome = '/Users/alice';
  const neverResolve = () => new Promise(() => {});

  // realpathFn 超时必须 fail-closed（返回 true）
  assert.equal(
    await isProtectedHomePath('/tmp/workspace/readme.md', null, {
      home: fakeHome,
      realpathFn: neverResolve,
      timeoutMs: 20,
      isWin: false,
    }),
    true,
    'home realpath 超时必须 fail-closed 返回 true',
  );
  assert.equal(
    await isProtectedHomePath('/tmp/workspace/readme.md', null, {
      home: fakeHome,
      realpathFn: async (p) => {
        if (p === fakeHome) return fakeHome;
        return neverResolve();
      },
      timeoutMs: 20,
      isWin: false,
    }),
    true,
    '目标路径 realpath 超时必须 fail-closed 返回 true',
  );

  const echoReal = async (p) => p;

  // includeAncestors: true 拦截受保护文件的祖先目录与顶层敏感目录
  for (const anc of [
    `${fakeHome}/.claude-gui`,
    `${fakeHome}/.claude`,
    `${fakeHome}/.ssh`,
    `${fakeHome}/.gnupg`,
    `${fakeHome}/.aws`,
  ]) {
    assert.equal(
      Boolean(precheckProtectedLexical(anc, { includeAncestors: true, home: fakeHome, isWin: false })),
      true,
      `词法预检应拦截祖先目录删除: ${anc}`,
    );
    assert.equal(
      await isProtectedHomePath(anc, null, {
        includeAncestors: true,
        home: fakeHome,
        realpathFn: echoReal,
        isWin: false,
      }),
      true,
      `规范路径守卫应拦截祖先目录删除: ${anc}`,
    );
  }

  // 敏感目录内文件在普通读写也应拦截
  for (const sec of [
    `${fakeHome}/.ssh/id_rsa`,
    `${fakeHome}/.aws/credentials`,
    `${fakeHome}/.gnupg/secring.gpg`,
    `${fakeHome}/.claude-gui/network.json`,
  ]) {
    assert.equal(
      Boolean(precheckProtectedLexical(sec, { home: fakeHome, isWin: false })),
      true,
      `应拦截敏感路径: ${sec}`,
    );
  }

  // 工作区内的 .env、*.key、*.pem 及 POSIX 含冒号 / con 文件名不得误拦
  for (const okPath of [
    `${fakeHome}/projects/app/.env`,
    `${fakeHome}/projects/app/app.key`,
    `${fakeHome}/projects/app/cert.pem`,
    `${fakeHome}/projects/app/note:1.txt`,
    `${fakeHome}/projects/app/con`,
    '/tmp/workspace/.env',
  ]) {
    assert.equal(
      precheckProtectedLexical(okPath, { home: fakeHome, isWin: false }),
      null,
      `词法预检不得误拦正常文件: ${okPath}`,
    );
    assert.equal(
      await isProtectedHomePath(okPath, null, {
        home: fakeHome,
        realpathFn: echoReal,
        isWin: false,
      }),
      false,
      `规范路径守卫不得误拦正常文件: ${okPath}`,
    );
  }

  // 非 Windows 仍拦截明确 NTFS ADS
  assert.equal(
    Boolean(precheckProtectedLexical('/tmp/workspace/file.txt::$DATA', { home: fakeHome, isWin: false })),
    true,
    '非 Windows 仍应拦截明确 NTFS ADS',
  );

  // Windows \\?\ 长前缀与 8.3 短名展开后仍拦截受保护文件
  const winHomeLong = 'C:\\Users\\Administrator';
  const winHomeShort = 'C:\\Users\\ADMINI~1';
  const winReal = async (p) => {
    const clean = String(p).replace(/^\\\\\?\\/, '');
    if (/ADMINI~1/i.test(clean)) return `\\\\?\\${clean.replace(/ADMINI~1/i, 'Administrator')}`;
    return `\\\\?\\${clean}`;
  };
  assert.equal(
    Boolean(precheckProtectedLexical('\\\\?\\C:\\Users\\Administrator\\.claude-gui\\network.json', { home: winHomeLong, isWin: true })),
    true,
    'Windows \\\\?\\ 长前缀敏感路径应在词法预检命中',
  );
  assert.equal(
    await isProtectedHomePath(`${winHomeShort}\\.claude-gui\\network.json`, null, {
      home: winHomeLong,
      realpathFn: winReal,
      isWin: true,
    }),
    true,
    'Windows 8.3 短名展开且带 \\\\?\\ 前缀后仍应命中受保护路径',
  );
  assert.equal(
    Boolean(precheckProtectedLexical('\\\\?\\UNC\\evil\\share\\a', { home: winHomeLong, isWin: true })),
    true,
    'Windows UNC 长路径必须在词法预检拦截',
  );
  assert.equal(
    precheckProtectedLexical('\\\\?\\C:\\Users\\Administrator\\projects\\app\\.env', { home: winHomeLong, isWin: true }),
    null,
    'Windows 本地 \\\\?\\ 长前缀工作区 .env 词法预检不得误拦',
  );
  assert.equal(
    await isProtectedHomePath('\\\\?\\C:\\Users\\Administrator\\projects\\app\\.env', null, {
      home: winHomeLong,
      realpathFn: winReal,
      isWin: true,
    }),
    false,
    'Windows 工作区 .env 不得误拦',
  );

  // R4: includeAncestors: true 覆盖 $HOME 自身、其上级祖先目录及软链 $HOME 自身/父目录
  const symHome = '/var/folders/alice-link';
  const realHome = '/private/var/folders/alice-real';
  const symHomeRealFn = async (p) => {
    if (p === symHome) return realHome;
    if (p.startsWith(`${symHome}/`)) return `${realHome}${p.slice(symHome.length)}`;
    return p;
  };
  for (const homeAnc of [symHome, realHome, '/private/var/folders', '/private/var', '/private', '/']) {
    assert.equal(
      await isProtectedHomePath(homeAnc, null, {
        includeAncestors: true,
        home: symHome,
        realpathFn: symHomeRealFn,
        isWin: false,
      }),
      true,
      `includeAncestors 应拦截软链 $HOME 自身或其父目录: ${homeAnc}`,
    );
  }
  assert.equal(
    await isProtectedHomePath('/tmp/other-workspace', null, {
      includeAncestors: true,
      home: symHome,
      realpathFn: symHomeRealFn,
      isWin: false,
    }),
    false,
    'includeAncestors 不得误拦无关工作区',
  );

  // R4: resolveBestEffortRealpath 共享总 deadline（每步 35ms 延时、总预算 50ms -> 超时 fail-closed）
  let slowCalls = 0;
  assert.equal(
    await isProtectedHomePath('/tmp/a/b/c/d/e/f.txt', null, {
      home: fakeHome,
      realpathFn: async (p) => {
        if (p === fakeHome) return fakeHome;
        slowCalls += 1;
        await new Promise((r) => setTimeout(r, 35));
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
      timeoutMs: 50,
      isWin: false,
    }),
    true,
    '逐级 realpath 共享总 deadline 超时后必须 fail-closed 返回 true',
  );
  assert.ok(slowCalls >= 1 && slowCalls <= 3, `共享总 deadline 应及时止损 (实际调用 ${slowCalls} 次)`);

  // R4: isRuntimeDirPath 纯内存判定（含祖先目录）
  const { isRuntimeDirPath } = await import('../../server/services/session-artifacts.js');
  const { RUNTIME_DIR } = await import('../../server/computer-use/cu-common.js');
  if (typeof RUNTIME_DIR === 'string' && RUNTIME_DIR) {
    assert.equal(isRuntimeDirPath(RUNTIME_DIR, { includeAncestors: false }), true, '运行目录自身应拦截');
    assert.equal(isRuntimeDirPath(`${RUNTIME_DIR}/sub/file.sock`, { includeAncestors: false }), true, '运行目录子路径应拦截');
    const rtParent = dirname(RUNTIME_DIR);
    if (rtParent && rtParent !== RUNTIME_DIR) {
      assert.equal(isRuntimeDirPath(rtParent, { includeAncestors: true }), true, 'includeAncestors 应拦截运行目录父目录');
    }
  }

  // R4 终审: macOS /var <-> /private/var 与 /tmp <-> /private/tmp 别名展开及祖先目录 + Windows 尾点/尾空格剥除
  const macVarRt = '/var/folders/xx/cu-runtime';
  assert.equal(
    isRuntimeDirPath('/private/var/folders/xx/cu-runtime/panel-token', { platform: 'darwin', runtimeDir: macVarRt }),
    true,
    'macOS /var 与 /private/var 别名下的运行目录子文件应被拦截',
  );
  assert.equal(
    isRuntimeDirPath('/private/var/folders/xx', { includeAncestors: true, platform: 'darwin', runtimeDir: macVarRt }),
    true,
    'macOS includeAncestors 应拦截 /private/var 别名下的运行目录父目录',
  );
  assert.equal(
    isRuntimeDirPath('/private/tmp/cgui-rt/grants.json', { platform: 'darwin', runtimeDir: '/tmp/cgui-rt' }),
    true,
    'macOS /tmp 与 /private/tmp 别名下的运行目录子文件应被拦截',
  );
  assert.equal(
    isRuntimeDirPath('C:\\Users\\Alice\\.claude-gui. \\cu-runtime \\grants.json', {
      isWin: true,
      runtimeDir: 'C:\\Users\\Alice\\.claude-gui\\cu-runtime',
    }),
    true,
    'Windows 运行目录判定应剥除分段尾点与尾空格',
  );
}

console.log('check-r328b-gemini-compat: all passed');
