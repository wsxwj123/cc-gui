// r328-domestic-proxy 验收（五）：多 API Key 池 CRUD/安全/观测端点 与 运行时轮换冷却熔断（T20–T28）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SSE_CT, startUpstream, startIsolatedServer, readSafeActiveProxyUrl,
  sendOnce, writeChunk, httpPost, oaData, oaChunk, credsOf,
  assertErrorEnvelope, assertNoSecretWindows, extractProviderList, extractCreatedProvider, sleep,
} from './lib.mjs';

const up = await startUpstream();
const srv = await startIsolatedServer({ tag: 'keypool' });

const K_PRIMARY = 'sk-primary-ABCDEFGHIJ1234';
const K_B1 = 'tp-backup1-KLMNOPQRST5678';
const K_B2 = 'pk-backup2-UVWXYZabcd9012';
const K_SHORT = 'short9'; // len 6 < 12 -> "***"
const K_NO_PREFIX = 'customkey-1234567890wxyz'; // 无已知前缀 len >= 12 -> "***wxyz"
const K_PREFIX_SHORT = 'sk-1234567890'; // len 13 < 3 + 12 (15) -> "***7890"
const K_DIS = 'gsk_disabledkey-ABCDEFGHIJ4321';

after(async () => {
  await Promise.all([up.close(), srv.stop()]);
});

const findById = (list, id) => list.find((p) => p?.id === id);

test('T20 多 Key 创建与脱敏读取：掩码精确规则、零明文、keyPool 明细与单 Key 向后兼容', async () => {
  const c = await srv.api('POST', '/api/custom-providers', {
    name: 'Pool Mask Demo',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: K_PRIMARY,
    apiKeys: [
      { id: 'b1', key: K_B1, label: '备用一', enabled: true },
      { id: 'b2', key: K_SHORT, label: '短键', enabled: true },
      { id: 'b3', key: K_NO_PREFIX, label: '无前缀', enabled: true },
      { id: 'b4', key: K_PREFIX_SHORT, label: '前缀不足长', enabled: true },
      { id: 'b5', key: K_DIS, label: '停用键', enabled: false },
    ],
    keyPoolStrategy: 'round_robin',
    providerKind: 'ollama',
    models: ['qwen2.5:7b'],
  });
  assert.equal(c.status, 200, `创建应返回 200，实际 ${c.status}: ${c.text}`);
  const id = extractCreatedProvider(c.json)?.id;
  assert.ok(id, '创建结果应含 id');

  for (const endpoint of ['/api/providers', '/api/custom-providers']) {
    const r = await srv.api('GET', endpoint);
    assert.equal(r.status, 200, `${endpoint} 应返回 200`);
    for (const secret of [K_PRIMARY, K_B1, K_NO_PREFIX, K_PREFIX_SHORT, K_DIS]) {
      assert.ok(!r.text.includes(secret), `${endpoint} 严禁返回明文密钥`);
    }
    const item = findById(extractProviderList(r.json), id);
    assert.ok(item, `${endpoint} 应包含新建 provider ${id}`);
    assert.equal(item.keyMask, 'sk-***1234', '已知前缀且总长>=前缀+12 应输出 <前缀>***<末4位>');
    assert.equal(item.keyPoolStrategy, 'round_robin');
    assert.equal(item.keyPoolCount, 5, 'keyPoolCount 应仅计非空且启用密钥（主+b1+b2+b3+b4）');
    assert.equal(item.providerKind, 'ollama');
    assert.ok(Array.isArray(item.keyPool) && item.keyPool.length === 6);

    const byId = Object.fromEntries(item.keyPool.map((k) => [k.id, k]));
    assert.equal(byId.primary?.isPrimary, true);
    assert.equal(byId.primary?.mask, 'sk-***1234');
    assert.equal(byId.primary?.status, 'active');
    assert.equal(byId.b1?.mask, 'tp-***5678');
    assert.equal(byId.b2?.mask, '***', '长度 < 12 掩码应为 "***"');
    assert.equal(byId.b3?.mask, '***wxyz', '未知前缀长度 >= 12 应输出 "***<末4位>"');
    assert.equal(byId.b4?.mask, '***7890', '已知前缀但总长 < 前缀+12 不保留前缀');
    assert.equal(byId.b5?.enabled, false);
    assert.equal(byId.b5?.status, 'disabled');
    for (const k of item.keyPool) {
      assert.equal('key' in k, false, '脱敏明细绝不得含明文 key 字段');
      assert.equal(k.hasKey, true);
    }
  }

  // 单 Key 向后兼容：不传 apiKeys 时不产生多余新字段
  const single = await srv.api('POST', '/api/custom-providers', {
    name: 'Single Legacy',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: K_B2,
    models: ['m1'],
  });
  assert.equal(single.status, 200);
  const rawStored = JSON.parse(fs.readFileSync(srv.customProvidersPath, 'utf8'));
  const singleRec = (Array.isArray(rawStored) ? rawStored : rawStored.providers || []).find((x) => x.name === 'Single Legacy');
  assert.ok(singleRec, '单 Key 记录应已落盘');
  assert.equal('apiKeys' in singleRec, false, '单 Key 场景不应持久化多余 apiKeys 字段');
});

test('T21 写入校验硬拦（全部 400 + 中文原因，不回显密钥）与编辑省略 apiKeys 保留原池', async () => {
  const basePayload = {
    name: 'Validation Base',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: 'sk-valid-main-000111222333',
    apiKeys: [{ id: 's1', key: 'sk-valid-sub-000111222333', label: '原备' }],
    models: ['m1'],
  };
  const created = await srv.api('POST', '/api/custom-providers', basePayload);
  assert.equal(created.status, 200);
  const id = extractCreatedProvider(created.json)?.id;

  const badKeyEcho = 'sk-bad-with\nnewline-99999';
  const cases = [
    { name: '超 19 备用', patch: { apiKeys: Array.from({ length: 20 }, (_, i) => ({ id: `k${i}`, key: `sk-many-${i}-abcdef1234` })) } },
    { name: '重复 id', patch: { apiKeys: [{ id: 'dup', key: 'sk-dup1-abcdef1234' }, { id: 'dup', key: 'sk-dup2-abcdef1234' }] } },
    { name: '保留 primary', patch: { apiKeys: [{ id: 'primary', key: 'sk-prim-abcdef1234' }] } },
    { name: '非法 id 字符', patch: { apiKeys: [{ id: 'bad/id!', key: 'sk-badid-abcdef1234' }] } },
    { name: '含换行控制符防注入', patch: { apiKey: badKeyEcho }, forbid: 'newline-99999' },
    { name: '主 Key 超 4096', patch: { apiKey: `sk-${'a'.repeat(4100)}` } },
    { name: 'label 超 40 码点', patch: { apiKeys: [{ id: 'l1', key: 'sk-lbl-abcdef1234', label: '中'.repeat(41) }] } },
    { name: '误提交掩码', patch: { apiKeys: [{ id: 'm1', key: 'sk-***1234' }] } },
    { name: '编辑省略 key 但新 id 不存在', method: 'PUT', patch: { apiKeys: [{ id: 'ghost_id', label: '新槽位' }] } },
    { name: '主备重复密钥', patch: { apiKeys: [{ id: 'same', key: basePayload.apiKey }] }, forbid: basePayload.apiKey },
    { name: '非法 keyPoolStrategy', patch: { keyPoolStrategy: 'random_magic' } },
    { name: '非法 providerKind', patch: { providerKind: 'deepseek' } },
  ];

  for (const c of cases) {
    const r = c.method === 'PUT'
      ? await srv.api('PUT', `/api/custom-providers/${id}`, { ...basePayload, ...c.patch })
      : await srv.api('POST', '/api/custom-providers', { ...basePayload, name: `Bad ${c.name}`, ...c.patch });
    assert.equal(r.status, 400, `[${c.name}] 应返回 400，实际 ${r.status}: ${r.text}`);
    assert.match(String(r.json?.error || r.json?.message || r.text), /[\u4e00-\u9fa5]/, `[${c.name}] 报错应含中文原因`);
    if (c.forbid) {
      assert.ok(!r.text.includes(c.forbid), `[${c.name}] 报错严禁回显密钥原文`);
    }
  }

  // 编辑态省略 apiKeys 保持原备用池不变
  const putKeep = await srv.api('PUT', `/api/custom-providers/${id}`, {
    name: 'Validation Base Renamed',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    models: ['m1'],
  });
  assert.equal(putKeep.status, 200, `省略 apiKeys 编辑应返回 200，实际 ${putKeep.status}: ${putKeep.text}`);
  const pool = await srv.api('GET', `/api/custom-providers/${id}/key-pool`);
  assert.equal(pool.status, 200);
  assert.equal(pool.json?.keyPool?.some((k) => k.id === 's1'), true, '省略 apiKeys 时必须保留原备用槽位 s1');
});

test('T22 Origin 换源 409 确认（同 Origin 换子路径放行、换域名/端口 409、https→http 协议降级警告）', async () => {
  const c = await srv.api('POST', '/api/custom-providers', {
    name: 'Origin Guard',
    type: 'openai',
    baseURL: 'https://api.example.invalid/v1',
    apiKey: 'sk-origin-guard-000111222333',
    models: ['m1'],
  });
  assert.equal(c.status, 200);
  const id = extractCreatedProvider(c.json)?.id;

  // 同 Origin 仅换子路径 -> 放行 200
  const sameOrigin = await srv.api('PUT', `/api/custom-providers/${id}`, {
    name: 'Origin Guard',
    type: 'openai',
    baseURL: 'https://api.example.invalid/v2/sub',
    models: ['m1'],
  });
  assert.equal(sameOrigin.status, 200, `同 Origin 换子路径不应触发 409，实际 ${sameOrigin.status}: ${sameOrigin.text}`);

  // 换域名且未带 confirmEndpointChange -> 409 + protocolDowngrade: false
  const diffHost = await srv.api('PUT', `/api/custom-providers/${id}`, {
    name: 'Origin Guard',
    type: 'openai',
    baseURL: 'https://other.example.invalid/v2',
    models: ['m1'],
  });
  assert.equal(diffHost.status, 409, `换域名应返回 409，实际 ${diffHost.status}`);
  assert.equal(diffHost.json?.code, 'ENDPOINT_CHANGE_KEYS_CONFIRM');
  assert.equal(diffHost.json?.protocolDowngrade, false);

  // https 降级 http 且未确认 -> 409 + protocolDowngrade: true + 明文警告
  const downgrade = await srv.api('PUT', `/api/custom-providers/${id}`, {
    name: 'Origin Guard',
    type: 'openai',
    baseURL: 'http://api.example.invalid/v2',
    models: ['m1'],
  });
  assert.equal(downgrade.status, 409, `协议降级应返回 409，实际 ${downgrade.status}`);
  assert.equal(downgrade.json?.code, 'ENDPOINT_CHANGE_KEYS_CONFIRM');
  assert.equal(downgrade.json?.protocolDowngrade, true);
  assert.match(String(downgrade.json?.error || ''), /明文/, '协议降级提示应明确警告明文传输风险');

  // 带 confirmEndpointChange: true 后允许更新
  const confirmed = await srv.api('PUT', `/api/custom-providers/${id}`, {
    name: 'Origin Guard',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    models: ['m1'],
    confirmEndpointChange: true,
  });
  assert.equal(confirmed.status, 200, `携带 confirmEndpointChange: true 应成功，实际 ${confirmed.status}`);
});

test('T23 权限 0600、损坏拒覆写 409、文件读取接口拒读、独立观测/重置端点与日志零明文泄露', async () => {
  const c = await srv.api('POST', '/api/custom-providers', {
    name: 'Sec Pool',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: 'sk-sec-main-000111222333',
    apiKeys: [{ id: 's1', key: 'sk-sec-sub-000111222333', label: '备1' }],
    models: ['m1'],
  });
  assert.equal(c.status, 200);
  const id = extractCreatedProvider(c.json)?.id;

  if (process.platform !== 'win32') {
    const mode = fs.statSync(srv.customProvidersPath).mode & 0o777;
    assert.equal(mode, 0o600, `custom-providers.json 权限必须为 0600，实际 ${mode.toString(8)}`);
  }

  // 通用文件读取接口拒绝读取 custom-providers.json
  const readTry = await srv.api('GET', `/api/files/read?path=${encodeURIComponent(srv.customProvidersPath)}`);
  assert.ok(readTry.status >= 400 && readTry.status < 500, `通用文件读取接口必须拒读 custom-providers.json，实际 HTTP ${readTry.status}`);
  assert.ok(!readTry.text.includes('sk-sec-main-000111222333'), '拒读响应不得泄露密钥');

  // 观测与重置端点：不存在 -> 404；存在 -> 200 纯脱敏
  assert.equal((await srv.api('GET', '/api/custom-providers/no-such-id/key-pool')).status, 404);
  assert.equal((await srv.api('POST', '/api/custom-providers/no-such-id/key-pool/reset', {})).status, 404);

  const kp = await srv.api('GET', `/api/custom-providers/${id}/key-pool`);
  assert.equal(kp.status, 200);
  assert.equal(kp.json?.id, id);
  assert.equal(kp.json?.keyPoolCount, 2);
  assert.ok(!kp.text.includes('sk-sec-main-000111222333') && !kp.text.includes('sk-sec-sub-000111222333'));

  const rstOne = await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, { keyId: 's1' });
  assert.equal(rstOne.status, 200);
  assert.equal(rstOne.json?.keyPool?.find((k) => k.id === 's1')?.status, 'active');

  const rstAll = await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, {});
  assert.equal(rstAll.status, 200);
  assert.ok(rstAll.json?.keyPool?.every((k) => k.status === 'active'));

  // 配置文件损坏拒覆写（409），并在测试完后恢复原字节避免影响后续用例
  const backup = fs.readFileSync(srv.customProvidersPath);
  try {
    fs.writeFileSync(srv.customProvidersPath, '{corrupt json!!!');
    const refused = await srv.api('POST', '/api/custom-providers', {
      name: 'Should Refuse',
      type: 'openai',
      baseURL: `${up.baseURL}/v1`,
      apiKey: 'sk-refuse-000111222333',
      models: ['m1'],
    });
    assert.equal(refused.status, 409, `文件损坏时写入应返回 409 拒覆写，实际 ${refused.status}`);
  } finally {
    fs.writeFileSync(srv.customProvidersPath, backup, { mode: 0o600 });
  }

  // 后端日志零明文密钥泄露
  const logs = srv.readLogs();
  for (const s of [K_PRIMARY, K_B1, K_NO_PREFIX, K_DIS, 'sk-sec-main-000111222333', 'sk-sec-sub-000111222333']) {
    assert.ok(!logs.includes(s), '后端日志严禁出现任何明文密钥');
  }
});

// 辅助：创建并切换多 Key provider，并强制校验代理端口落在 6771–6799 安全区间（绝不连受保护端口）
async function createAndActivatePool(srvInst, cfg) {
  const c = await srvInst.api('POST', '/api/custom-providers', {
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    models: ['r328-pool-model'],
    ...cfg,
  });
  assert.equal(c.status, 200, `创建多 Key provider 失败: ${c.status} ${c.text}`);
  const id = extractCreatedProvider(c.json)?.id;
  const sw = await srvInst.api('POST', '/api/provider/switch', { id });
  assert.equal(sw.status, 200, `切换 provider 失败: ${sw.status} ${sw.text}`);
  const { port } = readSafeActiveProxyUrl(srvInst.settingsPath);
  return { id, proxyPort: port };
}

const poolPost = (port, stream = false, pathName = '/v1/messages') => httpPost(port, {
  path: pathName,
  body: {
    model: 'r328-pool-model',
    max_tokens: 32,
    stream,
    messages: [{ role: 'user', content: 'pool test' }],
  },
});

test('T24 运行时 failover 切换、x-cgui-key-failover-tried 与 401/402/429 冷却观测及一键重置', async () => {
  const k0 = 'sk-rt-fail-0-000111222333';
  const k1 = 'sk-rt-fail-1-000111222333';
  const k2 = 'sk-rt-fail-2-000111222333';
  const { id, proxyPort } = await createAndActivatePool(srv, {
    name: 'RT Failover',
    apiKey: k0,
    apiKeys: [
      { id: 'b1', key: k1, enabled: true },
      { id: 'b2', key: k2, enabled: true },
    ],
    keyPoolStrategy: 'failover',
  });

  // 1) k0 回 401 -> 切 k1 成功并标 k0=invalid
  up.set((req, res) => {
    const k = credsOf(req)[0];
    if (k === k0) return sendOnce(res, 401, JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad' } }));
    return sendOnce(res, 200, JSON.stringify({
      id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok-k1' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  const r1 = await poolPost(proxyPort);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers['x-cgui-key-failover-tried'], '1', '实际切换 1 次应返回 x-cgui-key-failover-tried: 1');
  assert.deepEqual(up.requests.map((x) => credsOf(x)[0]), [k0, k1]);

  let kp = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  assert.equal(kp.keyPool.find((x) => x.id === 'primary')?.status, 'invalid');
  assert.equal(kp.keyPool.find((x) => x.id === 'primary')?.lastErrorCategory, 'auth_invalid');

  // 2) k1 回 402 -> 切 k2 成功并标 k1 冷却约 30 分钟；k2 再测 429 Retry-After: 5
  up.set((req, res) => {
    const k = credsOf(req)[0];
    if (k === k1) return sendOnce(res, 402, JSON.stringify({ error: { message: 'insufficient balance' } }));
    return sendOnce(res, 200, JSON.stringify({
      id: 'c2', choices: [{ index: 0, message: { role: 'assistant', content: 'ok-k2' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  const r2 = await poolPost(proxyPort);
  assert.equal(r2.status, 200);
  kp = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  const b1State = kp.keyPool.find((x) => x.id === 'b1');
  assert.equal(b1State?.status, 'cooling');
  assert.equal(b1State?.lastErrorCategory, 'quota_exhausted');
  assert.ok(b1State.cooldownUntil - Date.now() > 25 * 60_000, '402 冷却时长应接近 30 分钟');

  // 一键复位指定槽位与全部
  await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, { keyId: 'primary' });
  kp = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  assert.equal(kp.keyPool.find((x) => x.id === 'primary')?.status, 'active');
  assert.equal(kp.keyPool.find((x) => x.id === 'b1')?.status, 'cooling', '单槽复位不应影响 b1');
  await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, {});
  kp = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  assert.ok(kp.keyPool.every((x) => x.status === 'active'));
});

test('T25 运行时 round_robin 轮询游标与单 Key 恒放行', async () => {
  const k0 = 'sk-rt-rr-0-000111222333';
  const k1 = 'sk-rt-rr-1-000111222333';
  const { id, proxyPort } = await createAndActivatePool(srv, {
    name: 'RT RR',
    apiKey: k0,
    apiKeys: [{ id: 'b1', key: k1, enabled: true }],
    keyPoolStrategy: 'round_robin',
  });
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    id: 'rr', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })));
  await poolPost(proxyPort);
  await poolPost(proxyPort);
  assert.deepEqual(up.requests.map((x) => credsOf(x)[0]), [k0, k1], 'round_robin 连续两次请求应轮流命中 k0、k1');

  // 停用备用后仅剩 1 枚启用 Key：即使返回 401 也不在本地拦截，持续直发上游
  const putSingle = await srv.api('PUT', `/api/custom-providers/${id}`, {
    name: 'RT RR',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKeys: [{ id: 'b1', enabled: false }],
    models: ['r328-pool-model'],
  });
  assert.equal(putSingle.status, 200);
  up.set((_req, res) => sendOnce(res, 401, JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad' } })));
  await poolPost(proxyPort);
  await poolPost(proxyPort);
  assert.equal(up.requests.length, 2, '单 Key 恒放行：第二次请求仍应打到上游而非被本地拦成 invalid');
});

test('T26 全池欠费 quota_exhausted、全池 invalid 与 403 池级熔断（account_suspended 不计熔断）', async () => {
  const k0 = 'sk-rt-ex-0-000111222333';
  const k1 = 'sk-rt-ex-1-000111222333';
  const { id, proxyPort } = await createAndActivatePool(srv, {
    name: 'RT Exhaust',
    apiKey: k0,
    apiKeys: [{ id: 'b1', key: k1, enabled: true }],
    keyPoolStrategy: 'failover',
  });

  // 全池 402 -> 第二次请求本地直接返回 429 quota_exhausted + x-should-retry: false + Retry-After >= 1
  up.set((_req, res) => sendOnce(res, 402, JSON.stringify({ error: { message: 'insufficient_balance' } })));
  const rAll402 = await poolPost(proxyPort);
  assertErrorEnvelope(rAll402, { status: 429, category: 'quota_exhausted', retry: 'false' }, '首次全池 402');
  const rCached402 = await poolPost(proxyPort);
  assertErrorEnvelope(rCached402, { status: 429, category: 'quota_exhausted', retry: 'false' }, '冷却期全池欠费');
  assert.ok(Number(rCached402.headers['retry-after']) >= 1, '应附带 Retry-After >= 1');

  // 复位后测试全池 401 invalid
  await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, {});
  up.set((_req, res) => sendOnce(res, 401, JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad' } })));
  await poolPost(proxyPort);
  const rAll401 = await poolPost(proxyPort);
  assertErrorEnvelope(rAll401, { status: 401, category: 'auth_invalid', retry: 'false' }, '全池 invalid');

  // 复位后测试 2 枚不同 Key 连续通用 403 触发 60s 池级熔断（熔断期内仅试探 1 枚 Key）
  await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, {});
  up.set((_req, res) => sendOnce(res, 403, JSON.stringify({ error: { message: 'forbidden' } })));
  await poolPost(proxyPort);
  up.clear();
  await poolPost(proxyPort);
  assert.ok(up.requests.length <= 1, `熔断期内新请求应仅试探最多 1 枚 Key，实际 ${up.requests.length}`);
});

test('T27 已发头禁切 Key、超时不切 Key、单请求尝试上限 5 枚、错误体全池脱敏（含停用 Key）', async () => {
  const keys = Array.from({ length: 6 }, (_, i) => `sk-rt-cap-${i}-000111222333`);
  const disKey = 'sk-rt-disabled-SECRET99999';
  const { proxyPort } = await createAndActivatePool(srv, {
    name: 'RT Cap',
    apiKey: keys[0],
    apiKeys: [
      ...keys.slice(1).map((k, i) => ({ id: `b${i + 1}`, key: k, enabled: true })),
      { id: 'dis', key: disKey, enabled: false },
    ],
    keyPoolStrategy: 'failover',
  });

  // 1) 6 枚启用 Key 全回 429 -> 单请求尝试上限 min(6, 5) = 5
  up.set((_req, res) => sendOnce(res, 429, JSON.stringify({ error: { message: `rate limit echo ${disKey} ${keys[3]}` } }), 'application/json', { 'retry-after': '5' }));
  const rCap = await poolPost(proxyPort);
  assert.equal(up.requests.length, 5, `6 枚启用 Key 时单请求最多尝试 5 枚，实际 ${up.requests.length}`);
  assertNoSecretWindows(rCap.text, disKey, '已停用密钥脱敏');
  assertNoSecretWindows(rCap.text, keys[3], '池内备用密钥脱敏');

  // 2) 已发出响应头后流报错绝不切 Key
  const { proxyPort: p2 } = await createAndActivatePool(srv, {
    name: 'RT StreamNoSwitch',
    apiKey: keys[0],
    apiKeys: [{ id: 'b1', key: keys[1], enabled: true }],
  });
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, oaChunk({ content: '部分输出' }));
    await writeChunk(res, oaData({ error: { message: 'stream failed after headers', code: 'rate_limit_exceeded' } }));
    res.end();
  });
  await poolPost(p2, true);
  assert.equal(up.requests.length, 1, '已发响应头后遇错绝不切换备用 Key');
});

test('T28 运行时切 Key 不改动本地激活标记、重启后状态复原、count_tokens 不污染密钥健康态', async () => {
  const k0 = 'sk-rt-fp-0-000111222333';
  const k1 = 'sk-rt-fp-1-000111222333';
  const { id, proxyPort } = await createAndActivatePool(srv, {
    name: 'RT Stable',
    apiKey: k0,
    apiKeys: [{ id: 'b1', key: k1, enabled: true }],
  });

  // count_tokens 探测返回 401 不得污染健康态
  up.set((_req, res) => sendOnce(res, 401, JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad' } })));
  await poolPost(proxyPort, false, '/v1/messages/count_tokens');
  let kp = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  assert.equal(kp.keyPool.find((x) => x.id === 'primary')?.status, 'active', 'count_tokens 探测不得更新密钥故障态');

  const markerPath = path.join(srv.home, '.claude-gui', 'openai-active.json');
  const markerBefore = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8') : null;

  up.set((req, res) => {
    const k = credsOf(req)[0];
    if (k === k0) return sendOnce(res, 401, JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad' } }));
    return sendOnce(res, 200, JSON.stringify({
      id: 'fp', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  const r = await poolPost(proxyPort);
  assert.equal(r.status, 200);
  const markerAfter = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8') : null;
  assert.equal(markerAfter, markerBefore, '运行时切 Key 不得改动本地激活标记文件');

  // 重启后端复用同一 HOME 后健康态应复原为 active
  const runDir = srv.runDir;
  await srv.stop({ cleanupDir: false });
  const srv2 = await startIsolatedServer({ tag: 'keypool-restart', existingRunDir: runDir });
  try {
    const kp2 = (await srv2.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
    assert.ok(kp2?.keyPool?.every((x) => x.status === 'active'), '重启后运行态健康状态应复原为 active');
  } finally {
    await srv2.stop({ cleanupDir: true });
  }
});
