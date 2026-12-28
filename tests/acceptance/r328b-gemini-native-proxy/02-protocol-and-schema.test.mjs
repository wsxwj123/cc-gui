// r328b-gemini-native-proxy 验收（二）：双向协议转换、多模态、工具 Schema、工具配对、SSE、惰性写头与思考配置（T07–T13）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  SSE_CT,
  startUpstream,
  startIsolatedServer,
  activateGeminiProvider,
  sendOnce,
  writeChunk,
  gemResponse,
  gemSse,
  httpPost,
  reconstructSse,
  assertErrorEnvelope,
} from './lib.mjs';

const up = await startUpstream();
const trap = await startUpstream();
const srv = await startIsolatedServer({ tag: 'protocol' });

after(async () => {
  await Promise.all([up.close(), trap.close(), srv.stop()]);
});

const okGem = (text = 'ok') => (_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([{ text }])));

test('T07 双向协议主路径：系统指令、首条 assistant 前置 user、相邻同角色合并、生成参数、tool_choice 4 种形态与流式/非流式文本', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T07 Proto',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T07-proto-000111222333',
    models: ['gemini-2.5-flash'],
  });

  up.set(okGem('主路径响应'));
  const r = await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-flash[1m]',
      system: [{ type: 'text', text: '系统规则一' }, { type: 'text', text: '   ' }, { type: 'text', text: '系统规则二' }],
      max_tokens: 512,
      temperature: 0.4,
      top_p: 0.85,
      top_k: 32,
      stop_sequences: ['STOP1', '', 'STOP2', 'STOP3', 'STOP4', 'STOP5', 'STOP6_DROPPED'],
      tools: [{ name: 'lookup', description: '查数据', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
      tool_choice: { type: 'tool', name: 'lookup' },
      stream: false,
      messages: [
        { role: 'assistant', content: '先开场的助手消息' },
        { role: 'user', content: '用户一' },
        { role: 'user', content: [{ type: 'text', text: '' }, { type: 'text', text: '用户二' }] },
      ],
    },
  });
  assert.equal(r.status, 200, `应返回 200，实际 ${r.status}: ${r.text}`);
  assert.equal(up.requests.length, 1);
  assert.equal(up.requests[0].url, '/v1beta/models/gemini-2.5-flash:generateContent');
  const sent = up.requests[0].json;

  // 系统指令过滤空块
  const sysTexts = (sent?.systemInstruction?.parts || []).map((p) => p.text);
  assert.deepEqual(sysTexts, ['系统规则一', '系统规则二'], 'systemInstruction 应过滤空块并按序保留');

  // 首条非空消息为 assistant 时自动前置占位 user；相邻 user 合并 parts
  assert.equal(sent?.contents?.[0]?.role, 'user', '首条为 model 时必须自动前置占位 user');
  assert.equal(sent?.contents?.[1]?.role, 'model');
  assert.equal(sent?.contents?.[2]?.role, 'user');
  const mergedUserTexts = (sent?.contents?.[2]?.parts || []).map((p) => p.text).join('|');
  assert.ok(mergedUserTexts.includes('用户一') && mergedUserTexts.includes('用户二'), '相邻同角色消息应合并 parts');

  // 生成参数映射与 stopSequences 最多 5 条非空串
  assert.equal(sent?.generationConfig?.maxOutputTokens, 512);
  assert.equal(sent?.generationConfig?.temperature, 0.4);
  assert.equal(sent?.generationConfig?.topP, 0.85);
  assert.equal(sent?.generationConfig?.topK, 32);
  assert.deepEqual(sent?.generationConfig?.stopSequences, ['STOP1', 'STOP2', 'STOP3', 'STOP4', 'STOP5']);

  // tool_choice={type:'tool',name} -> ANY + allowedFunctionNames
  assert.deepEqual(sent?.toolConfig?.functionCallingConfig, {
    mode: 'ANY',
    allowedFunctionNames: ['lookup'],
  });
  assert.equal(r.json?.model, 'gemini-2.5-flash[1m]', 'message.model 须回填客户端原始模型名');
  assert.equal(r.json?.stop_reason, 'end_turn');
  assert.equal(r.json?.content?.[0]?.text, '主路径响应');

  // 其余 3 种 tool_choice 形态与空 system 省略
  for (const [choice, expectedMode] of [
    [{ type: 'auto' }, 'AUTO'],
    [{ type: 'any' }, 'ANY'],
    [{ type: 'none' }, 'NONE'],
  ]) {
    up.clear();
    const rc = await httpPost(proxyPort, {
      body: {
        model: 'gemini-2.5-flash',
        system: '   ',
        max_tokens: 32,
        stream: false,
        tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
        tool_choice: choice,
        messages: [{ role: 'user', content: 'tc' }],
      },
    });
    assert.equal(rc.status, 200);
    assert.equal(up.requests[0].json?.systemInstruction, undefined, '空 system 应省略 systemInstruction');
    assert.equal(up.requests[0].json?.toolConfig?.functionCallingConfig?.mode, expectedMode);
  }

  // 流式文本请求发往 :streamGenerateContent?alt=sse
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, gemSse(gemResponse([{ text: '你好，' }], { finishReason: undefined, usageMetadata: { promptTokenCount: 12 } })));
    await writeChunk(res, gemSse(gemResponse([{ text: '世界' }], { finishReason: 'STOP', usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 } })));
    res.end();
  });
  const rs = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash[1m]', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(rs.status, 200);
  assert.equal(up.requests[0].url, '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
  const parsed = reconstructSse(rs.text);
  assert.equal(parsed.messageStart?.message?.model, 'gemini-2.5-flash[1m]');
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.blocks[0].type, 'text');
  assert.equal(parsed.blocks[0].text, '你好，世界');
  assert.equal(parsed.messageDelta?.delta?.stop_reason, 'end_turn');
  assert.ok(parsed.messageStop, '有效流末尾必须发送 message_stop');
});

test('T08 多模态图片与 PDF inlineData（含 tool_result 内嵌）及非白名单格式/外部 URL 拒绝代拉取并降级文本占位', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T08 Multimodal',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T08-mm-000111222333',
    models: ['gemini-2.5-flash'],
  });
  trap.set((_req, res) => sendOnce(res, 200, 'TRAP', 'text/plain'));
  up.set(okGem('已看图'));

  const b64Png = Buffer.from('fake-png').toString('base64');
  const b64Jpg = Buffer.from('fake-jpg').toString('base64');
  const b64Pdf = Buffer.from('%PDF-1.4').toString('base64');
  const b64ToolImg = Buffer.from('fake-webp').toString('base64');

  const r = await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-flash',
      max_tokens: 32,
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64Png } },
            { type: 'image', source: { type: 'base64', media_type: 'IMAGE/JPEG; charset=utf-8', data: b64Jpg } },
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64Pdf } },
            { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') } },
            { type: 'image', source: { type: 'url', url: `${trap.baseURL}/remote.png` } },
            { type: 'document', source: { type: 'url', url: `${trap.baseURL}/remote.pdf` } },
            { type: 'document', source: { type: 'base64', media_type: 'text/plain', data: Buffer.from('hello').toString('base64') } },
          ],
        },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_mm', name: 'capture', input: {} }] },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu_mm',
            content: [
              { type: 'text', text: '截图结果' },
              { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: b64ToolImg } },
              { type: 'image', source: { type: 'url', url: `${trap.baseURL}/tool-remote.png` } },
              { type: 'image', source: { type: 'base64', media_type: 'image/bmp', data: Buffer.from('BM').toString('base64') } },
            ],
          }],
        },
      ],
    },
  });
  assert.equal(r.status, 200, `多模态请求应返回 200，实际 ${r.status}: ${r.text}`);
  assert.equal(trap.requests.length, 0, '严禁代拉取任何外部 url 图片或文档');

  const contents = up.requests[0].json?.contents || [];
  const u0Parts = contents[0]?.parts || [];
  const u0Inline = u0Parts.filter((p) => p.inlineData);
  assert.equal(u0Inline.length, 3, `首条 user 应仅转换 3 个白名单 inlineData（png/jpeg/pdf），实际 ${JSON.stringify(u0Inline)}`);
  assert.deepEqual(
    u0Inline.map((p) => [p.inlineData.mimeType.toLowerCase(), p.inlineData.data]),
    [['image/png', b64Png], ['image/jpeg', b64Jpg], ['application/pdf', b64Pdf]],
  );
  const u0Texts = u0Parts.filter((p) => typeof p.text === 'string' && p.text.trim().length > 0);
  assert.ok(u0Texts.length >= 1, '非白名单图片/文档与外部 URL 应降级为纯文本占位说明');

  // tool_result 内嵌白名单 webp 附加为同一 user 消息的 inlineData，非白名单 bmp / url 降级文本
  const lastUserParts = contents[contents.length - 1]?.parts || [];
  const trInline = lastUserParts.filter((p) => p.inlineData);
  assert.equal(trInline.length, 1, `tool_result 内嵌仅白名单 webp 转 inlineData，实际 ${JSON.stringify(trInline)}`);
  assert.equal(trInline[0].inlineData.mimeType.toLowerCase(), 'image/webp');
  assert.equal(trInline[0].inlineData.data, b64ToolImg);
});

test('T09 工具 Schema 18 字段白名单投影：$defs/RFC6901/循环/原型键/外部$ref、oneOf→anyOf、数组type与nullable下沉、超16支、缺items、顶层空properties与超深度截断', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T09 Schema',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T09-schema-000111222333',
    models: ['gemini-2.5-flash'],
  });
  trap.set((_req, res) => sendOnce(res, 200, JSON.stringify({ type: 'string' })));
  up.set(okGem('schema-ok'));

  // 构造深度 16 层嵌套节点验证超深度 (>12) 确定降级为 { type: "OBJECT" }
  let deepNode = { type: 'object', description: 'leaf', properties: { v: { type: 'string' } } };
  for (let i = 15; i >= 1; i -= 1) {
    deepNode = { type: 'object', description: `lvl-${i}`, properties: { next: deepNode }, required: ['next'] };
  }

  // 构造 17 支 anyOf 验证超 16 支确定降级为 { type: "OBJECT" }
  const over16Branches = Array.from({ length: 17 }, (_, i) => ({ type: 'string', description: `b${i}` }));

  // 构造含 __proto__ 原型键的 raw schema
  const protoProps = Object.create(null);
  protoProps['__proto__'] = { type: 'string' };
  protoProps.constructor = { type: 'string' };
  protoProps.prototype = { type: 'string' };
  protoProps.safe = { type: 'string' };

  const r = await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-flash',
      max_tokens: 32,
      stream: false,
      tools: [
        {
          name: 'complex_tool',
          description: '综合边界工具',
          input_schema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            title: 'ShouldStripTitle',
            additionalProperties: false,
            $defs: {
              'a/b~c': { type: 'string', format: 'date-time', minLength: 3, examples: ['2025-01-01T00:00:00Z'] },
              cycle: { type: 'object', description: 'cyclic', properties: { self: { $ref: '#/$defs/cycle' } } },
            },
            definitions: {
              sharedObj: { type: 'object', properties: { k: { type: 'integer', format: 'int64', minimum: 1 } } },
            },
            type: 'object',
            properties: {
              refEscaped: { $ref: '#/$defs/a~1b~0c' },
              refShared1: { $ref: '#/definitions/sharedObj' },
              refShared2: { $ref: '#/definitions/sharedObj' },
              refCycle: { $ref: '#/$defs/cycle' },
              refExternal: { $ref: `${trap.baseURL}/external-schema.json`, description: 'ext' },
              allOfField: {
                allOf: [
                  { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
                  { type: 'object', properties: { b: { type: 'number', format: 'double' } }, required: ['b'] },
                ],
              },
              oneOfField: {
                description: 'oneOf转anyOf',
                oneOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }],
              },
              nestedNullableAnyOf: {
                description: '嵌套nullable下沉',
                nullable: true,
                anyOf: [
                  { anyOf: [{ type: 'string' }, { type: 'boolean' }] },
                  { type: 'integer' },
                ],
              },
              arrayTypeField: {
                type: ['string', 'integer', 'null'],
                minLength: 2,
                pattern: '^[a-z]+$',
                minimum: 10,
                default: 'strip-me',
              },
              onlyNullField: { type: 'null' },
              over16AnyOf: { description: '超16支', anyOf: over16Branches },
              badFormatStr: { type: 'string', format: 'email' },
              nonStrEnum: { type: 'integer', enum: [1, 2, 3], description: '等级' },
              bigStrEnum: { type: 'string', enum: Array.from({ length: 105 }, (_, i) => `v${i}`) },
              inferredObj: { properties: { x: { type: 'boolean' } } },
              inferredArr: { items: { type: 'number' } },
              inferredStrEnum: { enum: ['red', 'blue'] },
              arrNoItems: { type: 'array' },
              nestedEmptyObj: { type: 'object', properties: {} },
              deepField: deepNode,
              protoHost: { type: 'object', properties: protoProps },
            },
            required: ['refEscaped', 'refEscaped', 'ghost_not_in_props'],
          },
        },
        {
          name: 'empty_params_tool',
          description: '顶层空参数工具',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      messages: [{ role: 'user', content: 'check schema' }],
    },
  });
  assert.equal(r.status, 200, `Schema 投影请求应返回 200，实际 ${r.status}: ${r.text}`);
  assert.equal(trap.requests.length, 0, '严禁拉取外部 $ref URL');

  const decls = up.requests[0].json?.tools?.[0]?.functionDeclarations || [];
  const complex = decls.find((d) => d.name === 'complex_tool');
  const emptyTool = decls.find((d) => d.name === 'empty_params_tool');
  assert.ok(complex && emptyTool, '应保留全部工具声明');
  assert.equal('parameters' in emptyTool, false, '顶层空 properties 工具必须省略 parameters 字段');

  const ALLOWED_KEYS = new Set([
    'type', 'format', 'description', 'nullable', 'enum', 'items', 'properties', 'required',
    'anyOf', 'minItems', 'maxItems', 'minimum', 'maximum', 'minLength', 'maxLength',
    'pattern', 'minProperties', 'maxProperties',
  ]);
  const checkNode = (node, pth = '$') => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    for (const k of Object.keys(node)) {
      assert.ok(ALLOWED_KEYS.has(k), `节点 ${pth} 包含白名单外字段 ${k}`);
    }
    if (Array.isArray(node.anyOf)) {
      assert.equal('nullable' in node, false, `anyOf 容器 ${pth} 同级不得保留 nullable`);
      for (let i = 0; i < node.anyOf.length; i += 1) checkNode(node.anyOf[i], `${pth}.anyOf[${i}]`);
    }
    if (node.items) checkNode(node.items, `${pth}.items`);
    if (node.properties) {
      for (const [pk, pv] of Object.entries(node.properties)) checkNode(pv, `${pth}.properties.${pk}`);
    }
  };
  checkNode(complex.parameters);

  const props = complex.parameters.properties;
  // RFC 6901 ~1 / ~0 展开 & format 合法保留
  assert.equal(props.refEscaped.type, 'STRING');
  assert.equal(props.refEscaped.format, 'date-time');
  assert.equal(props.refEscaped.minLength, 3);
  // 共享引用两次均完整展开
  assert.equal(props.refShared1.type, 'OBJECT');
  assert.equal(props.refShared2.properties?.k?.type, 'INTEGER');
  assert.equal(props.refShared2.properties?.k?.format, 'int64');
  // allOf 合并
  assert.equal(props.allOfField.properties?.a?.type, 'STRING');
  assert.equal(props.allOfField.properties?.b?.type, 'NUMBER');
  assert.equal(props.allOfField.properties?.b?.format, 'double');
  // oneOf -> anyOf 且 null 分支产生 nullable 下沉叶子
  assert.ok(Array.isArray(props.oneOfField.anyOf) && props.oneOfField.anyOf.length === 2);
  assert.ok(props.oneOfField.anyOf.every((b) => b.nullable === true), 'oneOf 过滤 null 后须将 nullable:true 下沉至全部叶子分支');
  // 嵌套 anyOf nullable 下沉至全部叶子且容器无 nullable
  const collectLeaves = (n) => (Array.isArray(n.anyOf) ? n.anyOf.flatMap(collectLeaves) : [n]);
  const nestedLeaves = collectLeaves(props.nestedNullableAnyOf);
  assert.ok(nestedLeaves.length >= 3 && nestedLeaves.every((b) => b.nullable === true), '嵌套 anyOf 叶子均应携带 nullable:true');
  // 数组 type 拆解 + 约束按类型分发 + nullable 下沉
  assert.ok(Array.isArray(props.arrayTypeField.anyOf) && props.arrayTypeField.anyOf.length === 2);
  const strBranch = props.arrayTypeField.anyOf.find((b) => b.type === 'STRING');
  const intBranch = props.arrayTypeField.anyOf.find((b) => b.type === 'INTEGER');
  assert.equal(strBranch?.nullable, true);
  assert.equal(strBranch?.minLength, 2);
  assert.equal(strBranch?.pattern, '^[a-z]+$');
  assert.equal(intBranch?.nullable, true);
  assert.equal(intBranch?.minimum, 10);
  assert.equal(intBranch?.minLength, undefined, 'STRING 约束不得落入 INTEGER 分支');
  // 单一 type:"null"
  assert.deepEqual(props.onlyNullField, { type: 'STRING', nullable: true });
  // 超 16 支降级
  assert.equal(props.over16AnyOf.type, 'OBJECT');
  assert.equal(props.over16AnyOf.anyOf, undefined);
  assert.equal(props.over16AnyOf.description, '超16支');
  // 非法 format 剥除 / 非 STRING enum 转摘要 / STRING enum 上限 100
  assert.equal(props.badFormatStr.format, undefined, 'STRING.format="email" 应被剥除');
  assert.equal(props.nonStrEnum.enum, undefined, '非 STRING 类型的 enum 应移除');
  assert.match(String(props.nonStrEnum.description || ''), /1.*2.*3/, '非 STRING enum 移除后应在 description 保留摘要');
  assert.equal(props.bigStrEnum.enum?.length, 100, 'STRING enum 上限应截断至 100 项');
  // 缺省 type 推断 & ARRAY 缺 items 补齐 & 嵌套空 OBJECT 移除空 properties
  assert.equal(props.inferredObj.type, 'OBJECT');
  assert.equal(props.inferredArr.type, 'ARRAY');
  assert.equal(props.inferredStrEnum.type, 'STRING');
  assert.deepEqual(props.arrNoItems.items, { type: 'STRING' });
  assert.equal('properties' in props.nestedEmptyObj, false, '嵌套空 OBJECT 应移除空 properties');
  // required 去重与悬空过滤
  assert.deepEqual(complex.parameters.required, ['refEscaped']);
  // 超深度截断（深度超过 12 时子节点降级为 { type: "OBJECT" } 无 properties/required）
  let cur = props.deepField;
  let depth = 0;
  while (cur?.properties?.next && depth < 20) {
    cur = cur.properties.next;
    depth += 1;
  }
  assert.ok(depth <= 12, `深层嵌套应在深度 <= 12 处截断，实际展开深度 ${depth}`);
  assert.equal(cur.type, 'OBJECT');
  assert.equal(cur.properties, undefined);
  assert.equal(cur.required, undefined);
});

test('T10 多轮 functionCall/functionResponse 对称 id、无参 args 归一、重排置顶、未消费补桩与错轮/重复/孤立 tool_result 降级文本', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T10 ToolPair',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T10-pair-000111222333',
    models: ['gemini-2.5-flash'],
  });

  // 第 1 轮：上游返回 2 个工具调用（其一缺 args，其一 args=null），finishReason='STOP' -> 仍须输出 stop_reason='tool_use' 与唯一 id
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([
    { functionCall: { name: 'tool_a' } },
    { functionCall: { name: 'tool_b', args: null } },
  ], { finishReason: 'STOP' }))));
  const r1 = await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-flash',
      max_tokens: 64,
      stream: false,
      tools: [
        { name: 'tool_a', input_schema: { type: 'object', properties: {} } },
        { name: 'tool_b', input_schema: { type: 'object', properties: {} } },
        { name: 'tool_old', input_schema: { type: 'object', properties: {} } },
      ],
      messages: [{ role: 'user', content: 'run tools' }],
    },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.json?.stop_reason, 'tool_use', '含工具调用时 stop_reason 恒为 tool_use');
  const tus = (r1.json?.content || []).filter((b) => b.type === 'tool_use');
  assert.equal(tus.length, 2);
  assert.ok(tus[0].id && tus[1].id && tus[0].id !== tus[1].id, '工具调用必须生成全局唯一 id');
  assert.deepEqual(tus[0].input, {}, '缺 args 必须归一 {}');
  assert.deepEqual(tus[1].input, {}, 'args:null 必须归一 {}');

  // 第 2 轮：包含早一轮工具调用 + 紧邻轮次 3 个工具调用（tu_1, tu_2, tu_3），
  // 紧邻 user 传入：倒序仅给 tu_3(is_error:true) 和 tu_1、漏掉 tu_2、重复 tu_1、错轮迟到 tu_old、孤立 tu_orphan
  up.set(okGem('多轮配对完成'));
  const r2 = await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-flash',
      max_tokens: 64,
      stream: false,
      messages: [
        { role: 'user', content: 'turn0' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_old', name: 'tool_old', input: { k: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_old', content: 'old-ok' }] },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_1', name: 'tool_a', input: { step: 1 } },
            { type: 'tool_use', id: 'tu_2', name: 'tool_b', input: {} },
            { type: 'tool_use', id: 'tu_3', name: 'tool_a', input: { step: 3 } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: '附带用户说明' },
            { type: 'tool_result', tool_use_id: 'tu_3', is_error: true, content: 'boom-err' },
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'res-1-first' },
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'res-1-duplicate' },
            { type: 'tool_result', tool_use_id: 'tu_old', content: 'late-from-old-turn' },
            { type: 'tool_result', tool_use_id: 'tu_orphan', content: 'orphan-never-called' },
          ],
        },
      ],
    },
  });
  assert.equal(r2.status, 200);
  const contents = up.requests[0].json?.contents || [];
  const lastModel = contents[contents.length - 2];
  const lastUser = contents[contents.length - 1];
  const fcs = (lastModel?.parts || []).filter((p) => p.functionCall);
  const frs = (lastUser?.parts || []).filter((p) => p.functionResponse);
  const tailTexts = (lastUser?.parts || []).filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n');

  // functionResponse 仅 3 条且置顶按前序 tool_use 顺序（tu_1, tu_2 补桩, tu_3）排列
  assert.equal(frs.length, 3, `紧邻 user 应恰好发出 3 条 functionResponse（含 tu_2 补桩），实际 ${JSON.stringify(frs)}`);
  assert.deepEqual(
    lastUser.parts.slice(0, 3).map((p) => Boolean(p.functionResponse)),
    [true, true, true],
    'functionResponse 应按前序 tool_use 顺序置顶排列',
  );
  assert.deepEqual(frs.map((p) => p.functionResponse.name), ['tool_a', 'tool_b', 'tool_a']);
  assert.deepEqual(
    fcs.map((p) => p.functionCall.id),
    frs.map((p) => p.functionResponse.id),
    'functionCall.id 与 functionResponse.id 必须严格对称',
  );
  assert.deepEqual(frs[0].functionResponse.response, { output: 'res-1-first' });
  assert.equal(typeof frs[1].functionResponse.response, 'object', '未消费 tu_2 应补齐对象形态占位 functionResponse');
  assert.deepEqual(frs[2].functionResponse.response, { error: 'boom-err', is_error: true });

  // 重复/错轮/孤立 tool_result 降级为普通文本
  assert.ok(tailTexts.includes('res-1-duplicate'), '重复同 ID tool_result 应降级为普通文本');
  assert.ok(tailTexts.includes('late-from-old-turn'), '错轮迟到 tool_result 应降级为普通文本');
  assert.ok(tailTexts.includes('orphan-never-called'), '孤立 tool_result 应降级为普通文本');
});

test('T11 SSE 鲁棒解析（跨分片 UTF-8、\\r\\n/\\r/多行 data:/心跳/[DONE]/扩展 part 忽略）与 usageMetadata 字段级累计覆盖', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T11 SSE',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T11-sse-000111222333',
    models: ['gemini-2.5-flash'],
  });

  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    // 心跳注释 + 空行
    await writeChunk(res, ': keep-alive\r\n\r\n');
    // 帧 1：多字节 UTF-8 跨分片 + CRLF + 冒号无空格 + 扩展 part 忽略 + 初始 usageMetadata
    const frame1Json = JSON.stringify(gemResponse([
      { executableCode: { language: 'PYTHON', code: 'print(1)' } },
      { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1' } },
      { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
      { text: '跨片汉字测试' },
    ], {
      finishReason: undefined,
      usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 30 },
    }));
    const rawFrame1 = Buffer.from(`data:${frame1Json}\r\n\r\n`, 'utf8');
    // 精确把中文字符 UTF-8 字节从中间劈开分两段写入
    const splitAt = rawFrame1.indexOf(Buffer.from('汉', 'utf8')) + 1;
    await writeChunk(res, rawFrame1.subarray(0, splitAt));
    await writeChunk(res, rawFrame1.subarray(splitAt));

    // 帧 2：同事件多行 data: 拼接 + CR 换行 + 省略 promptTokenCount（按缩进换行拆在合法 JSON 结构边界，\n 拼接后仍为合法 JSON）
    const frame2Obj = gemResponse([{ text: '第二段' }], {
      finishReason: undefined,
      usageMetadata: { candidatesTokenCount: 10, thoughtsTokenCount: 5 },
    });
    const f2Lines = JSON.stringify(frame2Obj, null, 2).split('\n');
    await writeChunk(res, `${f2Lines.map((line) => `data: ${line}`).join('\r')}\r\r`);

    // 帧 3：末帧 cachedContentTokenCount=null 不破坏已有 30，最终 candidates+thoughts = 25+15 = 40
    await writeChunk(res, gemSse(gemResponse([{ text: '尾段' }], {
      finishReason: 'STOP',
      usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: null, candidatesTokenCount: 25, thoughtsTokenCount: 15 },
    })));
    await writeChunk(res, 'data: [DONE]\n\n');
    res.end();
  });

  const r = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'sse' }] },
  });
  assert.equal(r.status, 200, `SSE 应返回 200，实际 ${r.status}: ${r.text}`);
  const parsed = reconstructSse(r.text);
  assert.equal(parsed.errorEvents.length, 0);
  assert.ok(parsed.messageStart && parsed.messageDelta && parsed.messageStop, '应含完整 message_start/message_delta/message_stop');
  assert.deepEqual(parsed.order, parsed.order.map((_, i) => i), '内容块序号必须从 0 严格连续');
  const fullText = parsed.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
  assert.equal(fullText, '跨片汉字测试第二段尾段');
  assert.ok(!fullText.includes('\uFFFD'), '跨分片 UTF-8 解码不得出现替换字符乱码');

  // 用量字段级累计覆盖校验
  assert.equal(parsed.messageStart.message?.usage?.input_tokens, 70, '写头时 input_tokens = 100 - 30 = 70');
  assert.equal(parsed.messageStart.message?.usage?.cache_read_input_tokens, 30);
  assert.equal(parsed.messageStart.message?.usage?.output_tokens, 0);
  assert.equal(parsed.messageDelta.usage?.input_tokens, 70);
  assert.equal(parsed.messageDelta.usage?.cache_read_input_tokens, 30, '末帧 null 不得覆盖已有有效缓存计数');
  assert.equal(parsed.messageDelta.usage?.output_tokens, 40, 'output_tokens = 25 + 15 = 40（覆盖而非逐帧叠加）');
  assert.equal(parsed.messageDelta.usage?.cache_creation_input_tokens, 0);
});

test('T12 惰性写头门槛：未写头安全拦截 400/空回复非 200/损坏工具参数 502 禁回显；已写头拦截收尾 end_turn、致命错误 event:error 且无 message_stop、MAX_TOKENS', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T12 LazyHeader',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T12-lazy-000111222333',
    models: ['gemini-2.5-flash'],
  });

  // (a) 流式未写头即遇 promptFeedback.blockReason=SAFETY -> 返回 HTTP 400 content_safety（绝非空壳 200 SSE）
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, gemSse(gemResponse(null, { promptFeedback: { blockReason: 'SAFETY' } })));
    res.end();
  });
  const rSafety = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'blocked' }] },
  });
  assertErrorEnvelope(rSafety, {
    status: 400,
    errType: 'invalid_request_error',
    retry: 'false',
    category: 'content_safety',
  }, '未写头安全拦截');

  // (b) 流式仅收到心跳与纯空白内容后结束 -> 未写头错误（非 200）
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, ': ping\n\n');
    await writeChunk(res, gemSse(gemResponse([{ text: '' }], { finishReason: 'STOP' })));
    res.end();
  });
  const rEmptyStream = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'empty' }] },
  });
  assert.ok(rEmptyStream.status !== 200, `无实质内容的空流不得返回 200，实际 ${rEmptyStream.status}: ${rEmptyStream.text}`);
  assert.equal(rEmptyStream.json?.type, 'error');

  // (c) 未写头损坏工具参数（含不可回显敏感标记）及 MALFORMED_FUNCTION_CALL -> 502 invalid_tool_args 且严禁回显原文
  const badRawSentinel = 'RAW_BROKEN_ARG_SENTINEL_DO_NOT_ECHO';
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([
    { functionCall: { name: 'edit', args: `{broken:::${badRawSentinel}` } },
  ], { finishReason: 'STOP' }))));
  const rBadArgs = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'bad args' }] },
  });
  assertErrorEnvelope(rBadArgs, {
    status: 502,
    errType: 'api_error',
    retry: 'false',
    category: 'invalid_tool_args',
  }, '损坏工具参数');
  assert.ok(!rBadArgs.text.includes(badRawSentinel), '严禁在错误响应中回显损坏工具参数原文');

  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([], { finishReason: 'MALFORMED_FUNCTION_CALL' }))));
  const rMalformed = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'malformed' }] },
  });
  assertErrorEnvelope(rMalformed, {
    status: 502,
    errType: 'api_error',
    retry: 'false',
    category: 'invalid_tool_args',
  }, 'MALFORMED_FUNCTION_CALL');

  // (d) 已写头后遇安全拦截（RECITATION）-> 保持 200 并以 end_turn 收尾
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, gemSse(gemResponse([{ text: '前半段正文' }], { finishReason: undefined })));
    await writeChunk(res, gemSse(gemResponse([{ text: '' }], { finishReason: 'RECITATION' })));
    res.end();
  });
  const rMidSafety = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'mid safety' }] },
  });
  assert.equal(rMidSafety.status, 200);
  const parsedMid = reconstructSse(rMidSafety.text);
  assert.equal(parsedMid.messageDelta?.delta?.stop_reason, 'end_turn');
  assert.ok(parsedMid.messageStop);

  // (e) 已写头后遇致命错误（MALFORMED_FUNCTION_CALL）-> 输出 event:error 且不发 message_stop
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, gemSse(gemResponse([{ text: '已写出头部' }], { finishReason: undefined })));
    await writeChunk(res, gemSse(gemResponse([], { finishReason: 'MALFORMED_FUNCTION_CALL' })));
    res.end();
  });
  const rMidErr = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'mid err' }] },
  });
  assert.equal(rMidErr.status, 200);
  const parsedErr = reconstructSse(rMidErr.text);
  assert.ok(parsedErr.errorEvents.length >= 1, `已写头致命错误必须输出 event: error，实际事件=${JSON.stringify(parsedErr.events.map((e) => e.event))}`);
  assert.equal(parsedErr.errorEvents[0]?.type, 'error');
  assert.equal(parsedErr.errorEvents[0]?.error?.type, 'api_error');
  assert.equal(parsedErr.messageStop, null, '已写头致命错误后绝不得发送 message_stop');

  // (f) MAX_TOKENS -> stop_reason="max_tokens"
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([{ text: '截断' }], { finishReason: 'MAX_TOKENS' }))));
  const rMax = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 8, stream: false, messages: [{ role: 'user', content: 'max' }] },
  });
  assert.equal(rMax.status, 200);
  assert.equal(rMax.json?.stop_reason, 'max_tokens');
});

test('T13 思考配置精确映射：Gemini 3+ 档位、Gemini 2.5 预算与 maxOutputTokens 强钳位、显式关闭与强度读取优先级', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T13 ThinkingCfg',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T13-think-000111222333',
    models: ['gemini-3-pro', 'gemini-2.5-pro', 'gemini-2.0-flash'],
  });
  up.set(okGem('ok'));

  const sendAndGetThinking = async (body) => {
    up.clear();
    const r = await httpPost(proxyPort, {
      body: { max_tokens: 4096, stream: false, messages: [{ role: 'user', content: 't' }], ...body },
    });
    assert.equal(r.status, 200, `请求失败: ${r.status} ${r.text}`);
    return up.requests[0].json?.generationConfig?.thinkingConfig;
  };

  // Gemini 3+ 档位模型
  assert.deepEqual(await sendAndGetThinking({ model: 'gemini-3-pro' }), { includeThoughts: true });
  // 优先级 effort > reasoning_effort > thinking.effort > output_config.effort
  assert.deepEqual(
    await sendAndGetThinking({
      model: 'gemini-3-pro',
      effort: 'low',
      reasoning_effort: 'high',
      thinking: { type: 'enabled', effort: 'high' },
      output_config: { effort: 'high' },
    }),
    { thinkingLevel: 'low', includeThoughts: true },
  );
  assert.deepEqual(
    await sendAndGetThinking({ model: 'gemini-3-pro', reasoning_effort: 'xhigh' }),
    { thinkingLevel: 'high', includeThoughts: true },
  );
  assert.deepEqual(
    await sendAndGetThinking({ model: 'gemini-3-pro', thinking: { type: 'enabled', budget_tokens: 4096 } }),
    { thinkingLevel: 'medium', includeThoughts: true },
  );
  // 显式关闭判定优先
  assert.deepEqual(
    await sendAndGetThinking({ model: 'gemini-3-pro', effort: 'high', thinking: { type: 'disabled' } }),
    { thinkingLevel: 'minimal' },
  );
  assert.deepEqual(
    await sendAndGetThinking({ model: 'gemini-3-pro', effort: 'none' }),
    { thinkingLevel: 'minimal' },
  );

  // Gemini 2.5 预算模型
  assert.deepEqual(await sendAndGetThinking({ model: 'gemini-2.5-pro' }), { includeThoughts: true });
  assert.deepEqual(
    await sendAndGetThinking({ model: 'gemini-2.5-pro', max_tokens: 65536, effort: 'high' }),
    { thinkingBudget: 16384, includeThoughts: true },
  );
  assert.deepEqual(
    await sendAndGetThinking({ model: 'gemini-2.5-pro', max_tokens: 65536, thinking: { type: 'enabled', budget_tokens: 50000 } }),
    { thinkingBudget: 32768, includeThoughts: true },
  );
  // 当 max_tokens=1000 时强钳位严格 < maxOutputTokens
  const clamped = await sendAndGetThinking({
    model: 'gemini-2.5-pro',
    max_tokens: 1000,
    thinking: { type: 'enabled', budget_tokens: 8000 },
  });
  assert.equal(clamped?.includeThoughts, true);
  assert.ok(Number.isInteger(clamped?.thinkingBudget) && clamped.thinkingBudget >= 128 && clamped.thinkingBudget < 1000, `thinkingBudget 须严格 < 1000，实际 ${JSON.stringify(clamped)}`);
  // 当 max_tokens <= 128 时省略 thinkingBudget
  const tinyMax = await sendAndGetThinking({
    model: 'gemini-2.5-pro',
    max_tokens: 128,
    thinking: { type: 'enabled', budget_tokens: 2048 },
  });
  assert.equal(tinyMax?.thinkingBudget, undefined, `maxOutputTokens<=128 时应省略 thinkingBudget，实际 ${JSON.stringify(tinyMax)}`);
  // 2.5 显式关闭 -> thinkingBudget: 0
  assert.deepEqual(
    await sendAndGetThinking({ model: 'gemini-2.5-pro', thinking: { type: 'disabled' } }),
    { thinkingBudget: 0 },
  );

  // 其他型号未传思考参数时不发 thinkingConfig
  assert.equal(await sendAndGetThinking({ model: 'gemini-2.0-flash' }), undefined);
});
