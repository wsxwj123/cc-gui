// r328-domestic-proxy 验收（一）：工具定义兼容性净化（T01–T04）
// 覆盖：元字段/条件关键字剥除、RFC 6901 引用与共享/循环/外部/原型键、联合类型与组合词、
//       array.items/prefixItems、深度/节点预算、幂等性、以及透传代理不做净化不变量。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL, loadIsolatedProxies, startUpstream, sendOnce, httpPost,
} from './lib.mjs';

const proxies = await loadIsolatedProxies();
const oaUp = await startUpstream();
const anUp = await startUpstream();
const extProbe = await startUpstream(); // 外部地址探针：验证 $ref 外部 URL 绝不发请求

const OA_KEY = 'sk-r328-schema-oa-0123456789ABCDEF';
const AN_KEY = 'sk-r328-schema-an-0123456789ABCDEF';

proxies.oaMod.setOpenAIUpstream({ baseURL: `${oaUp.baseURL}/v1`, apiKey: OA_KEY, model: MODEL });
proxies.anMod.setAnthropicUpstream({ baseURL: anUp.baseURL, authToken: AN_KEY });

after(async () => {
  await Promise.all([oaUp.close(), anUp.close(), extProbe.close(), proxies.close()]);
});

const okOaReply = () => JSON.stringify({
  id: 'chatcmpl_schema',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
});

const okAnReply = () => JSON.stringify({
  id: 'msg_schema',
  type: 'message',
  role: 'assistant',
  model: MODEL,
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 2, output_tokens: 1 },
});

async function captureOaTools(tools) {
  oaUp.set((_req, res) => sendOnce(res, 200, okOaReply()));
  const r = await httpPost(proxies.oaPort, {
    body: {
      model: MODEL,
      max_tokens: 64,
      stream: false,
      messages: [{ role: 'user', content: 'use tool' }],
      tools,
    },
  });
  assert.equal(r.status, 200, `代理请求应返回 200，实际 ${r.status}: ${r.text.slice(0, 260)}`);
  assert.equal(oaUp.requests.length, 1, '上游应恰好收到 1 次请求');
  const sent = oaUp.requests[0].json?.tools;
  assert.ok(Array.isArray(sent) && sent.length === tools.length, '转发工具数组长度应一致');
  return sent.map((t) => t.function?.parameters ?? t.input_schema);
}

const FORBIDDEN_KEYS = [
  '$schema', '$id', '$comment', 'examples', 'readOnly', 'writeOnly', 'deprecated',
  'contentMediaType', 'contentEncoding', 'propertyNames', 'patternProperties',
  'unevaluatedProperties', 'dependentRequired', 'dependentSchemas',
  'if', 'then', 'else', 'nullable', 'additionalProperties', '$defs', 'definitions',
];

function assertNoForbiddenKeys(node, label) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((v, i) => assertNoForbiddenKeys(v, `${label}[${i}]`));
    return;
  }
  for (const k of Object.keys(node)) {
    assert.ok(!FORBIDDEN_KEYS.includes(k), `${label}: 不应保留关键字 ${k}`);
    assertNoForbiddenKeys(node[k], `${label}.${k}`);
  }
}

test('T01 工具 Schema 剥除元字段与条件关键字、format/上限/required 清理、顶层归一化与幂等', async () => {
  const manyProps = {};
  for (let i = 0; i < 205; i += 1) manyProps[`p${i}`] = { type: 'string' };
  const manyEnum = Array.from({ length: 105 }, (_, i) => `v${i}`);
  const dirtyParams = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'urn:r328:tool',
    $comment: 'internal',
    examples: [{ ok: true }],
    readOnly: true,
    writeOnly: false,
    deprecated: true,
    contentMediaType: 'application/json',
    contentEncoding: 'utf-8',
    propertyNames: { pattern: '^[a-z]+$' },
    patternProperties: { '^x_': { type: 'string' } },
    unevaluatedProperties: false,
    dependentRequired: { a: ['b'] },
    dependentSchemas: { a: { properties: { b: { type: 'string' } } } },
    if: { properties: { a: { const: 1 } } },
    then: { required: ['b'] },
    else: { required: ['c'] },
    nullable: true,
    additionalProperties: false,
    type: 'object',
    properties: {
      ts: { type: 'string', format: 'date-time', nullable: true, examples: ['2026-01-01T00:00:00Z'] },
      mail: { type: 'string', format: 'email' },
      uid: { type: 'string', format: 'uuid' },
      badFmt: { type: 'string', format: 'hostname-custom-x' },
      nestedNoProps: { type: 'object', additionalProperties: true },
      inferredObj: { properties: { k: { type: 'integer' } } },
      bigEnum: { type: 'string', description: '大枚举字段', enum: manyEnum },
    },
    required: ['ts', 'ts', 'ghost_missing_field', 'mail'],
  };
  const tools = [
    { name: 'dirty_tool', description: 'd', input_schema: dirtyParams },
    { name: 'huge_props', description: 'h', input_schema: { type: 'object', properties: manyProps } },
    { name: 'orphan_only_req', description: 'o', input_schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['missing'] } },
    { name: 'null_root', description: 'n', input_schema: null },
  ];

  const [p1, pHuge, pOrphan, pNull] = await captureOaTools(tools);
  const [p1Again] = await captureOaTools([tools[0]]);
  assert.deepEqual(p1, p1Again, '连续两次净化结果必须完全一致（幂等）');

  assertNoForbiddenKeys(p1, 'dirty_tool');
  assert.equal(p1.type, 'object');
  assert.equal(p1.properties.ts.format, 'date-time');
  assert.equal(p1.properties.mail.format, 'email');
  assert.equal(p1.properties.uid.format, 'uuid');
  assert.equal('format' in p1.properties.badFmt, false, '非法 format 必须剥除');
  assert.deepEqual(p1.properties.nestedNoProps.properties, {}, '嵌套对象缺 properties 须补 {}');
  assert.equal(p1.properties.inferredObj.type, 'object', '含 properties 缺 type 须补 object');
  assert.equal('enum' in p1.properties.bigEnum, false, '超过 100 项的 enum 必须移除');
  assert.equal(p1.properties.bigEnum.type, 'string');
  assert.equal(p1.properties.bigEnum.description, '大枚举字段');
  assert.deepEqual(p1.required, ['ts', 'mail'], 'required 须去重并剔除不在 properties 中的孤儿项');

  assert.ok(Object.keys(pHuge.properties).length <= 200, '单节点 properties 不应超过 200 键');
  assert.equal('required' in pOrphan, false, 'required 滤空后应删除键');
  assert.deepEqual(pNull, { type: 'object', properties: {} }, '顶层 null 输入应归一化为空对象 schema');
});

test('T02 $defs/definitions RFC 6901 展开、共享引用、循环/外部/超长指针/原型保留键安全降级', async () => {
  extProbe.set((_req, res) => sendOnce(res, 200, '{}'));
  const longName = `k_${'a'.repeat(260)}`;
  const defs = {
    Shared: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    'a/b~c': { type: 'string', description: 'escaped-ref' },
    CycleA: { type: 'object', properties: { next: { $ref: '#/$defs/CycleB' } } },
    CycleB: { type: 'object', properties: { back: { $ref: '#/$defs/CycleA' } } },
  };
  const schema = {
    type: 'object',
    $defs: defs,
    definitions: { LegacyDef: { type: 'integer' } },
    properties: {
      first: { $ref: '#/$defs/Shared' },
      second: { $ref: '#/$defs/Shared' },
      escaped: { $ref: '#/$defs/a~1b~0c' },
      legacy: { $ref: '#/definitions/LegacyDef' },
      cycle: { $ref: '#/$defs/CycleA' },
      external: { $ref: `${extProbe.baseURL}/evil.json#/$defs/X` },
      tooLong: { $ref: `#/$defs/${longName}` },
      protoRef: { $ref: '#/$defs/__proto__/bad' },
      ctorRef: { $ref: '#/$defs/constructor' },
      ptRef: { $ref: '#/$defs/prototype' },
    },
  };

  // 使用 JSON 文本直发，确保 __proto__ 作为真实自有 JSON 键送达代理
  oaUp.set((_req, res) => sendOnce(res, 200, okOaReply()));
  const bodyStr = JSON.stringify({
    model: MODEL,
    max_tokens: 64,
    stream: false,
    messages: [{ role: 'user', content: 'refs' }],
    tools: [{ name: 'ref_tool', description: 'refs', input_schema: schema }],
  });
  // 补入字面 "__proto__" 键避免普通对象序列化丢失
  const injectedBody = bodyStr.replace('"$defs":{', '"$defs":{"__proto__":{"bad":{"type":"string"}},');
  const r = await httpPost(proxies.oaPort, { body: injectedBody });
  assert.equal(r.status, 200, `应返回 200，实际 ${r.status}: ${r.text.slice(0, 260)}`);
  assert.equal(extProbe.requests.length, 0, '严禁对外部 $ref 发起任何网络请求');

  const p = oaUp.requests[0].json?.tools?.[0]?.function?.parameters;
  assert.ok(p && typeof p === 'object', '应转发净化后的 parameters');
  assertNoForbiddenKeys(p, 'ref_tool');
  assert.equal(p.properties.first.properties?.id?.type, 'string', '共享引用第 1 处应正常展开');
  assert.equal(p.properties.second.properties?.id?.type, 'string', '共享引用第 2 处不应误判为环');
  assert.equal(p.properties.escaped.description, 'escaped-ref', 'RFC 6901 先 ~1 后 ~0 应正确解码');
  assert.equal(p.properties.legacy.type, 'integer', '#/definitions 引用应正常展开');
  assert.deepEqual(p.properties.cycle.properties?.next?.properties?.back, { type: 'object' }, '真实循环引用应降级为 { type: "object" }');
  assert.deepEqual(p.properties.external, { type: 'object' }, '外部 $ref 应降级为 { type: "object" }');
  assert.deepEqual(p.properties.tooLong, { type: 'object' }, '超过 256 字符指针应降级为 { type: "object" }');
  assert.deepEqual(p.properties.protoRef, { type: 'object' }, '__proto__ 引用应降级为 { type: "object" }');
  assert.deepEqual(p.properties.ctorRef, { type: 'object' }, 'constructor 引用应降级为 { type: "object" }');
  assert.deepEqual(p.properties.ptRef, { type: 'object' }, 'prototype 引用应降级为 { type: "object" }');
});

test('T03 exclusiveMin/Max、const、联合 type、allOf/anyOf/oneOf、array.items/prefixItems 与深度/节点预算', async () => {
  // 构造深度 > 12 的嵌套对象
  let deep = { type: 'string' };
  for (let i = 0; i < 16; i += 1) deep = { type: 'object', properties: { child: deep } };
  // 构造 > 1024 节点的扁平宽对象
  const wideProps = {};
  for (let i = 0; i < 1100; i += 1) wideProps[`f${i}`] = { type: 'string' };

  const manyBranches = Array.from({ length: 18 }, (_, i) => ({ type: 'object', properties: { [`b${i}`]: { type: 'string' } } }));
  const schema = {
    type: 'object',
    properties: {
      numRange: { type: 'number', exclusiveMinimum: 1, exclusiveMaximum: 10 },
      boolEx: { type: 'number', exclusiveMinimum: true, exclusiveMaximum: false, minimum: 2 },
      cNull: { const: null },
      cStr: { const: 'fixed' },
      uType: { type: ['null', 'string', 'integer'], enum: ['ok', 42, null] },
      onlyNullType: { type: ['null'] },
      uAllBadEnum: { type: ['null', 'integer'], enum: ['not-int', null] },
      allObj: {
        allOf: [
          { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
          { type: 'object', properties: { b: { type: 'integer' } }, required: ['b'] },
        ],
      },
      allNonObjSingle: { allOf: [{ type: 'string', minLength: 2 }] },
      allMixed: {
        description: '混合描述',
        allOf: [{ type: 'object', properties: { x: { type: 'boolean' } } }, { type: 'string' }],
      },
      oneSingle: { description: '父级描述', oneOf: [{ type: 'null' }, { type: 'integer' }] },
      onePair: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
      oneAllNull: { oneOf: [{ type: 'null' }, { const: null }] },
      oneTooMany: { description: '超限分支', oneOf: manyBranches },
      arrMissing: { type: 'array' },
      arrBool: { type: 'array', items: true },
      arrTuple: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'integer' }] },
      tooDeep: deep,
    },
  };

  const [p, pWide] = await captureOaTools([
    { name: 'combo_tool', description: 'c', input_schema: schema },
    { name: 'wide_tool', description: 'w', input_schema: { type: 'object', properties: wideProps } },
  ]);
  const props = p.properties;

  assert.equal(props.numRange.minimum, 1, '数值 exclusiveMinimum 应折算写入 minimum');
  assert.equal(props.numRange.maximum, 10, '数值 exclusiveMaximum 应折算写入 maximum');
  assert.equal('exclusiveMinimum' in props.numRange, false);
  assert.equal('exclusiveMaximum' in props.numRange, false);
  assert.equal(props.boolEx.minimum, 2, '布尔型 exclusiveMinimum 移除但不覆写既有 minimum');
  assert.equal('exclusiveMinimum' in props.boolEx, false);

  assert.deepEqual(props.cNull, { type: 'null' }, 'const: null 应输出 { type: "null" }');
  assert.equal(props.cStr.type, 'string');
  assert.deepEqual(props.cStr.enum, ['fixed']);

  assert.equal(props.uType.type, 'string', '联合 type 应收敛为首个非 null 类型');
  assert.deepEqual(props.uType.enum, ['ok'], 'enum 应剔除与收敛后 type 不兼容的元素');
  assert.equal(props.onlyNullType.type, 'null', '全 null 联合 type 应输出 "null"');
  assert.equal(props.uAllBadEnum.type, 'integer');
  assert.equal('enum' in props.uAllBadEnum, false, 'enum 滤空后应移除键');

  assert.equal(props.allObj.type, 'object');
  assert.ok(props.allObj.properties.a && props.allObj.properties.b, 'allOf 对象分支应合并 properties');
  assert.deepEqual(props.allObj.required, ['a', 'b']);
  assert.equal(props.allNonObjSingle.type, 'string', '单非对象 allOf 分支不应强转为 object');
  assert.equal(props.allMixed.description, '混合描述');
  assert.ok(props.allMixed.properties?.x, '混合 allOf 应保留对象属性');

  assert.equal(props.oneSingle.type, 'integer', 'oneOf 过滤 null 后剩 1 项应直接解包');
  assert.equal(props.oneSingle.description, '父级描述', '解包时应继承父级描述');
  assert.equal('oneOf' in props.onePair, false, 'oneOf 2-16 项应统一输出 anyOf');
  assert.equal(props.onePair.anyOf?.length, 2);
  assert.deepEqual(props.oneAllNull, { type: 'string' }, '全 null anyOf/oneOf 应输出 { type: "string" }');
  assert.equal(props.oneTooMany.type, 'object', '超过 16 项 oneOf/anyOf 应退化为 object');
  assert.equal(props.oneTooMany.description, '超限分支');

  assert.deepEqual(props.arrMissing.items, { type: 'string' }, 'array 缺 items 应默认 { type: "string" }');
  assert.deepEqual(props.arrBool.items, { type: 'string' }, 'array 布尔 items 应归一化为对象');
  assert.equal('prefixItems' in props.arrTuple, false, 'prefixItems 应移除');
  assert.equal(props.arrTuple.items?.anyOf?.length, 2, '多元素 prefixItems 应折算至 items.anyOf');

  // 深度 > 12 必定停止下钻降级
  let cur = props.tooDeep;
  let maxDepth = 0;
  while (cur?.properties?.child) {
    maxDepth += 1;
    cur = cur.properties.child;
  }
  assert.ok(maxDepth <= 12, `递归深度应 <= 12 并降级，实际 ${maxDepth}`);
  assert.deepEqual(cur, { type: 'object' }, '超深节点应降级为 { type: "object" }');

  // 节点预算 > 1024 应有界截断
  let nodes = 0;
  const countNodes = (n) => {
    if (!n || typeof n !== 'object') return;
    nodes += 1;
    for (const v of Object.values(n)) countNodes(v);
  };
  countNodes(pWide);
  assert.ok(nodes <= 1050, `单工具节点数应受 1024 预算约束，实际 ${nodes}`);
});

test('T04 [不变量] Anthropic 透传协议代理原样保留工具 Schema，不做净化剥除', async () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    if: { properties: { a: { type: 'string' } } },
    then: { required: ['a'] },
    oneOf: [{ type: 'object', properties: { a: { type: 'string' } } }],
    properties: { a: { type: 'string', format: 'custom-unmodified' } },
  };
  anUp.set((_req, res) => sendOnce(res, 200, okAnReply()));
  const r = await httpPost(proxies.anPort, {
    path: '/v1/messages?beta=true',
    body: {
      model: MODEL,
      max_tokens: 64,
      stream: false,
      messages: [{ role: 'user', content: 'passthrough' }],
      tools: [{ name: 'keep_raw', description: 'raw', input_schema: schema }],
    },
  });
  assert.equal(r.status, 200, `透传代理应返回 200，实际 ${r.status}`);
  const got = anUp.requests[0].json?.tools?.[0]?.input_schema;
  assert.deepEqual(got, schema, '透传协议代理必须原样保留全部 Schema 字段');
});
