// r376-session-provider-isolation 黑盒验收（一）：绑定 CRUD、参数校验、状态机、损坏恢复与非本机门禁（T01–T14）
// 严格依据 .devflow/r376-session-provider-isolation-接口.md §2 与 §5，零内部源码导入，零私有文件名猜测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LAN_IP,
  OFFICIAL_ID,
  assertErrorEnvelope,
  assertNoSecrets,
  assertNoStack,
  extractCreatedProvider,
  extractProviderList,
  httpRaw,
  newUuid,
  rawTcpRequest,
  snapshotDirFiles,
  startIsolatedServer,
  startMockUpstream,
  tunnelHeaders,
} from './helpers/harness.mjs';

const SECRET_A1 = 'sk-r376-api-alpha-PRIMARY-99887766';
const SECRET_A2 = 'sk-r376-api-alpha-BACKUP1-55443322';
const SECRET_B1 = 'sk-r376-api-beta-PRIMARY-11223344';

function hasAnyBindingLeak(obj, secrets = []) {
  const forbiddenKeys = new Set([
    'providerBinding',
    'sessionProvider',
    'providerFp',
    'binding',
    'sessionProviderBinding',
    'effectiveProvider',
  ]);
  const hits = [];
  const walk = (v, p = '$') => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      v.forEach((item, i) => walk(item, `${p}[${i}]`));
      return;
    }
    for (const [k, val] of Object.entries(v)) {
      if (forbiddenKeys.has(k)) hits.push(`${p}.${k}`);
      if (typeof val === 'string') {
        for (const s of secrets) {
          if (s && val.includes(s)) hits.push(`${p}.${k}:SECRET_LEAK`);
        }
      } else {
        walk(val, `${p}.${k}`);
      }
    }
  };
  walk(obj);
  return hits;
}

function diffAddedOrChanged(before, after, ignoreNames = new Set()) {
  const changed = [];
  const added = [];
  for (const [rel, meta] of after.entries()) {
    const base = path.basename(rel);
    if (ignoreNames.has(base) || rel.endsWith('.log')) continue;
    const prev = before.get(rel);
    if (!prev) added.push({ rel, ...meta });
    else if (prev.size !== meta.size || prev.mtimeMs !== meta.mtimeMs) changed.push({ rel, ...meta });
  }
  return { added, changed };
}

test('T01 [§2.1] 默认未绑定态结构与 providerFp 跨重启稳定（不含明文密钥）', async () => {
  const srv = await startIsolatedServer({ tag: 't01' });
  const up = await startMockUpstream('t01-g');
  try {
    const ws = srv.createWorkspace('t01-ws');
    const sess = srv.seedSession(ws, { title: 'T01默认未绑定会话' });
    const draftId = `draft-${newUuid()}`;

    const c = await srv.createCustomProvider({
      name: 'R376 Global T01',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A1,
      models: ['r376-t01-model'],
      defaultModel: 'r376-t01-model',
    });
    assert.equal(c.status, 200, `创建服务商应返 200: ${c.text}`);
    const pid = extractCreatedProvider(c.json)?.id;
    const sw = await srv.api('POST', '/api/provider/switch', { id: pid });
    assert.equal(sw.status, 200, `切换全局服务商应返 200: ${sw.text}`);

    const r1 = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assert.equal(r1.status, 200, `查询未绑定会话应返 200: ${r1.text}`);
    assert.equal(r1.json?.ok, true);
    assert.equal(r1.json?.mode, 'global');
    assert.equal(r1.json?.binding, null);
    assert.equal(r1.json?.effective?.providerId, pid);
    assert.equal(typeof r1.json?.effective?.name, 'string');
    assert.equal(r1.json?.effective?.available, true);
    assert.equal(typeof r1.json?.effective?.providerFp, 'string');
    assert.ok(r1.json.effective.providerFp.length >= 6 && r1.json.effective.providerFp.length <= 128, 'providerFp 须为短摘要');
    assertNoSecrets(r1.text, [SECRET_A1], 'T01 GET 响应');

    const rDraft = await srv.api('GET', `/api/sessions/${draftId}/provider?draft=true`);
    assert.equal(rDraft.status, 200, `查询未绑定草稿应返 200: ${rDraft.text}`);
    assert.equal(rDraft.json?.mode, 'global');
    assert.equal(rDraft.json?.binding, null);
    assert.equal(rDraft.json?.effective?.providerFp, r1.json.effective.providerFp);

    const fpBefore = r1.json.effective.providerFp;
    await srv.restart();
    const r2 = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assert.equal(r2.status, 200, `重启后查询应返 200: ${r2.text}`);
    assert.equal(r2.json?.effective?.providerFp, fpBefore, 'providerFp 跨重启必须稳定不变');
    assertNoSecrets(r2.text, [SECRET_A1], 'T01 重启后 GET 响应');
  } finally {
    await up.close();
    await srv.stop();
  }
});

test('T02 [§2.1] providerFp 多密钥顺序与重复项无关，实际增删密钥必变且零明文', async () => {
  const srv = await startIsolatedServer({ tag: 't02' });
  const up = await startMockUpstream('t02-up');
  try {
    const ws = srv.createWorkspace('t02-ws');
    const sess = srv.seedSession(ws, { title: 'T02多密钥指纹' });

    const created = await srv.createCustomProvider({
      name: 'R376 Pool FP',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A1,
      apiKeys: [{ id: 'b1', key: SECRET_A2, label: '备1', enabled: true }],
      models: ['r376-fp-m1'],
      defaultModel: 'r376-fp-m1',
    });
    assert.equal(created.status, 200, `创建多密钥服务商失败: ${created.text}`);
    const pid = extractCreatedProvider(created.json)?.id;

    const b1 = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: pid, model: 'r376-fp-m1' });
    assert.equal(b1.status, 200, `绑定多密钥服务商应返 200: ${b1.text}`);
    const fpInitial = b1.json?.effective?.providerFp;
    assert.ok(fpInitial, '须返回 effective.providerFp');
    assertNoSecrets(b1.text, [SECRET_A1, SECRET_A2], 'T02 初始绑定响应');

    // 交换主备顺序（同一组有效密钥）→ 指纹须不变
    const swapped = await srv.api('PUT', `/api/custom-providers/${pid}`, {
      name: 'R376 Pool FP',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A2,
      apiKeys: [{ id: 'b1', key: SECRET_A1, label: '原主', enabled: true }],
      models: ['r376-fp-m1'],
      defaultModel: 'r376-fp-m1',
    });
    assert.equal(swapped.status, 200, `仅交换密钥顺序应返 200: ${swapped.text}`);
    const afterSwap = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assert.equal(afterSwap.status, 200);
    assert.equal(afterSwap.json?.effective?.available, true, '仅交换多密钥顺序不应导致失效');
    assert.equal(afterSwap.json?.effective?.providerFp, fpInitial, '仅调整多密钥顺序不得改变 providerFp');

    // 实际新增一枚有效密钥 → 原指纹失效，重新授权绑定后 providerFp 必变
    const addedKey = await srv.api('PUT', `/api/custom-providers/${pid}`, {
      name: 'R376 Pool FP',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A2,
      apiKeys: [
        { id: 'b1', key: SECRET_A1, label: '原主', enabled: true },
        { id: 'b2', key: SECRET_B1, label: '新备', enabled: true },
      ],
      models: ['r376-fp-m1'],
      defaultModel: 'r376-fp-m1',
    });
    assert.equal(addedKey.status, 200);
    const rebind = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: pid, model: 'r376-fp-m1' });
    assert.equal(rebind.status, 200);
    const fpAfterAdd = rebind.json?.effective?.providerFp;
    assert.notEqual(fpAfterAdd, fpInitial, '实际新增有效密钥后 providerFp 必须改变');
    assertNoSecrets(rebind.text, [SECRET_A1, SECRET_A2, SECRET_B1], 'T02 增密重绑响应');
  } finally {
    await up.close();
    await srv.stop();
  }
});

test('T03 [§2.2/§5.1] 绑定第三方、模型默认/回退、恢复全局与零全局污染', async () => {
  const srv = await startIsolatedServer({ tag: 't03' });
  const up = await startMockUpstream('t03-up');
  try {
    const ws = srv.createWorkspace('t03-ws');
    const sessA = srv.seedSession(ws, { title: 'T03会话A' });
    const sessB = srv.seedSession(ws, { title: 'T03会话B' });

    const c = await srv.createCustomProvider({
      name: 'R376 Provider X',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A1,
      models: ['r376-m-first', 'r376-m-default'],
      defaultModel: 'r376-m-default',
    });
    assert.equal(c.status, 200);
    const px = extractCreatedProvider(c.json)?.id;

    const settingsBefore = fs.readFileSync(srv.settingsPath);

    // 省略 model → 选用 defaultModel
    const putA = await srv.api('PUT', `/api/sessions/${sessA.sid}/provider`, { providerId: px });
    assert.equal(putA.status, 200, `绑定应返 200: ${putA.text}`);
    assert.equal(putA.json?.ok, true);
    assert.equal(putA.json?.mode, 'session');
    assert.equal(putA.json?.binding?.providerId, px);
    assert.equal(putA.json?.effective?.providerId, px);
    assert.equal(putA.json?.effective?.model, 'r376-m-default');
    assert.equal(typeof putA.json?.binding?.updatedAt, 'number');
    assert.equal(putA.json?.rebuildsProcess, false, '冷会话绑定应返回 rebuildsProcess: false');

    // 未绑定会话 B 不受影响
    const getB = await srv.api('GET', `/api/sessions/${sessB.sid}/provider`);
    assert.equal(getB.status, 200);
    assert.equal(getB.json?.mode, 'global');
    assert.equal(getB.json?.binding, null);

    // 无 defaultModel 时传 model: null → 回退首个模型
    const c2 = await srv.createCustomProvider({
      name: 'R376 Provider Fallback',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_B1,
      models: ['r376-fb-first', 'r376-fb-second'],
    });
    assert.equal(c2.status, 200);
    const pf = extractCreatedProvider(c2.json)?.id;
    const putFb = await srv.api('PUT', `/api/sessions/${sessA.sid}/provider`, { providerId: pf, model: null });
    assert.equal(putFb.status, 200, `无默认模型传 model:null 应回退首个模型: ${putFb.text}`);
    assert.equal(putFb.json?.effective?.model, 'r376-fb-first');

    // 恢复跟随全局
    const clrA = await srv.api('PUT', `/api/sessions/${sessA.sid}/provider`, { providerId: null });
    assert.equal(clrA.status, 200);
    assert.equal(clrA.json?.mode, 'global');
    assert.equal(clrA.json?.binding, null);

    const settingsAfter = fs.readFileSync(srv.settingsPath);
    assert.deepEqual(settingsAfter, settingsBefore, '绑定/修改/清除单会话配置后全局 settings.json 必须逐字节不变');
  } finally {
    await up.close();
    await srv.stop();
  }
});

test('T04 [§2.2/§5.8] GET/PUT 参数组合与非法输入边界全返 400 INVALID_PROVIDER_BINDING', async () => {
  const srv = await startIsolatedServer({ tag: 't04' });
  const up = await startMockUpstream('t04-up');
  try {
    const ws = srv.createWorkspace('t04-ws');
    const sess = srv.seedSession(ws, { title: 'T04参数校验' });
    const c = await srv.createCustomProvider({
      name: 'R376 Valid P',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A1,
      models: ['r376-allowed-m1', 'r376-allowed-m2'],
      defaultModel: 'r376-allowed-m1',
    });
    assert.equal(c.status, 200);
    const pid = extractCreatedProvider(c.json)?.id;

    // 非法 sessionId
    for (const badSid of ['../etc', 'bad space', 'a;b', 'id%20x']) {
      const g = await srv.api('GET', `/api/sessions/${badSid}/provider`);
      assert.ok([400, 404].includes(g.status), `非法 sid=${badSid} GET 应拒绝: ${g.status} ${g.text}`);
      if (g.status === 400) assert.equal(g.json?.code, 'INVALID_PROVIDER_BINDING');
    }

    // PUT 非法请求体组合
    const badBodies = [
      [{}, '省略 providerId'],
      [{ providerId: '' }, '空串 providerId'],
      [{ providerId: 123 }, '非串 providerId'],
      [{ providerId: pid, draft: 'true' }, 'draft 非布尔'],
      [{ providerId: null, model: 'r376-allowed-m1' }, 'providerId:null 配非空 model'],
      [{ providerId: pid, model: '' }, 'model 为空串'],
      [{ providerId: pid, model: 42 }, 'model 非字符串'],
      [{ providerId: pid, model: 'not-in-provider-list' }, 'model 不在非空模型列表内'],
      [{ providerId: pid, model: 'bad model with space\n' }, 'model 格式非法'],
    ];
    for (const [body, label] of badBodies) {
      const r = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, body);
      assertErrorEnvelope(r, 400, 'INVALID_PROVIDER_BINDING', `T04 ${label}`);
    }

    // 模型列表与默认模型均为空的第三方服务商 → 409 SESSION_PROVIDER_UNAVAILABLE
    const cNoModel = await srv.createCustomProvider({
      name: 'R376 No Models',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_B1,
      models: [],
    });
    if (cNoModel.status === 200) {
      const emptyPid = extractCreatedProvider(cNoModel.json)?.id;
      const rEmpty = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: emptyPid });
      assertErrorEnvelope(rEmpty, 409, 'SESSION_PROVIDER_UNAVAILABLE', '无模型且无默认模型第三方');
    }
  } finally {
    await up.close();
    await srv.stop();
  }
});

test('T05 [§2.2] PROVIDER_NOT_FOUND(404) 与官方绑定先判支持性再判登录态(409)', async () => {
  const srv = await startIsolatedServer({ tag: 't05' });
  const up = await startMockUpstream('t05-up');
  try {
    const ws = srv.createWorkspace('t05-ws');
    const sess = srv.seedSession(ws, { title: 'T05官方顺序判定' });

    // 1) 不存在的服务商 → 404 PROVIDER_NOT_FOUND
    const miss = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: 'nonexistent-provider-r376' });
    assertErrorEnvelope(miss, 404, 'PROVIDER_NOT_FOUND', '不存在的服务商');

    // 2) 全局官方且本机无官方登录态 → OFFICIAL_AUTH_MISSING
    const listRes = await srv.api('GET', '/api/providers');
    assert.equal(listRes.status, 200);
    const hasOfficial = extractProviderList(listRes.json).some((p) => p?.id === OFFICIAL_ID);
    assert.equal(hasOfficial, true, `GET /api/providers 须包含 ${OFFICIAL_ID}`);

    const offNoAuth = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: OFFICIAL_ID });
    assertErrorEnvelope(offNoAuth, 409, 'OFFICIAL_AUTH_MISSING', '全局官方无登录态绑定官方');

    // 3) 切换全局为第三方后（仍无官方登录态）：须先判支持性返 OFFICIAL_ISOLATION_UNSUPPORTED
    const c = await srv.createCustomProvider({
      name: 'R376 Global ThirdParty',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A1,
      models: ['r376-tp-m1'],
      defaultModel: 'r376-tp-m1',
    });
    assert.equal(c.status, 200);
    const tpId = extractCreatedProvider(c.json)?.id;
    const sw = await srv.api('POST', '/api/provider/switch', { id: tpId });
    assert.equal(sw.status, 200);

    const offUnsupported = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: OFFICIAL_ID });
    assertErrorEnvelope(offUnsupported, 409, 'OFFICIAL_ISOLATION_UNSUPPORTED', '全局第三方绑定官方优先判支持性');
  } finally {
    await up.close();
    await srv.stop();
  }
});

test('T06 [§2.2/§5.8] 服务商配置不完整或地址未过安全校验返回 409 SESSION_PROVIDER_UNAVAILABLE 且零凭据泄露', async () => {
  const srv = await startIsolatedServer({ tag: 't06' });
  try {
    const ws = srv.createWorkspace('t06-ws');
    const sess = srv.seedSession(ws, { title: 'T06坏配置服务商' });

    const credUrl = 'https://baduser:badpass-SECRET-999@api.example.invalid/v1';
    const metaUrl = 'http://169.254.169.254/latest/meta-data';
    const cpPath = path.join(srv.configDir, 'custom-providers.json');
    const badEntries = [
      { id: 'r376-bad-cred', name: 'Bad Cred URL', type: 'anthropic', baseURL: credUrl, apiKey: SECRET_A1, models: ['m1'] },
      { id: 'r376-bad-meta', name: 'Bad Metadata URL', type: 'anthropic', baseURL: metaUrl, apiKey: SECRET_B1, models: ['m1'] },
      { id: 'r376-bad-empty', name: 'Bad Empty URL', type: 'anthropic', baseURL: '', apiKey: SECRET_A2, models: ['m1'] },
    ];
    fs.writeFileSync(cpPath, `${JSON.stringify(badEntries, null, 2)}\n`, { mode: 0o600 });

    for (const item of badEntries) {
      const r = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: item.id, model: 'm1' });
      assertErrorEnvelope(r, 409, 'SESSION_PROVIDER_UNAVAILABLE', `T06 ${item.id}`);
      assertNoSecrets(r.text, [SECRET_A1, SECRET_A2, SECRET_B1, 'badpass-SECRET-999', credUrl], `T06 ${item.id} 错误体`);
      assertNoStack(r.text, `T06 ${item.id}`);
    }
  } finally {
    await srv.stop();
  }
});

test('T07 [§2.2/§5.3] rebuildsProcess 状态机（冷/草稿/同值 false；空闲改绑/恢复全局/失效重绑 true）', async () => {
  const srv = await startIsolatedServer({ tag: 't07' });
  const up = await startMockUpstream('t07-up');
  try {
    const ws = srv.createWorkspace('t07-ws');
    const sess = srv.seedSession(ws, { title: 'T07重建判定' });
    const draftId = `draft-${newUuid()}`;

    const c1 = await srv.createCustomProvider({
      name: 'R376 RP1',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A1,
      models: ['r376-rp1'],
      defaultModel: 'r376-rp1',
    });
    const c2 = await srv.createCustomProvider({
      name: 'R376 RP2',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_B1,
      models: ['r376-rp2'],
      defaultModel: 'r376-rp2',
    });
    const p1 = extractCreatedProvider(c1.json)?.id;
    const p2 = extractCreatedProvider(c2.json)?.id;

    // 1) 草稿 → false
    const dPut = await srv.api('PUT', `/api/sessions/${draftId}/provider`, { providerId: p1, draft: true });
    assert.equal(dPut.status, 200);
    assert.equal(dPut.json?.rebuildsProcess, false, '草稿绑定 rebuildsProcess 须为 false');

    // 2) 冷会话首次绑定 → false
    const coldPut = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: p1 });
    assert.equal(coldPut.status, 200);
    assert.equal(coldPut.json?.rebuildsProcess, false, '冷会话绑定 rebuildsProcess 须为 false');

    // 3) 未失效同值重复提交 → false
    const dupPut = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: p1 });
    assert.equal(dupPut.status, 200);
    assert.equal(dupPut.json?.rebuildsProcess, false, '未失效同值重复提交 rebuildsProcess 须为 false');

    // 4) 启动一次会话回合使其进入活跃/空闲执行环境
    const chatRes = await srv.api('POST', '/api/chat', {
      sessionId: sess.sid,
      cwd: ws.cwd,
      prompt: 'R376_CALL_UPSTREAM t07-warmup',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assert.equal(chatRes.status, 200, `预热回合应返 200: ${chatRes.text}`);
    if (chatRes.json?.pid) {
      await srv.readSseTurn(chatRes.json.pid, 12_000);
    }

    // 5) 空闲会话改绑 p2 → true
    const switchToP2 = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: p2 });
    assert.equal(switchToP2.status, 200, `空闲会话改绑应返 200: ${switchToP2.text}`);
    assert.equal(switchToP2.json?.rebuildsProcess, true, '空闲会话改绑 rebuildsProcess 须为 true');

    // 6) 修改 p2 密钥使其失效后，同值重新授权绑定 → true
    const modP2 = await srv.api('PUT', `/api/custom-providers/${p2}`, {
      name: 'R376 RP2',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A2,
      models: ['r376-rp2'],
      defaultModel: 'r376-rp2',
    });
    assert.equal(modP2.status, 200);
    const reAuth = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: p2 });
    assert.equal(reAuth.status, 200);
    assert.equal(reAuth.json?.rebuildsProcess, true, '失效后同值重新授权绑定 rebuildsProcess 须为 true');

    // 7) 恢复跟随全局 → true
    const resetGlobal = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: null });
    assert.equal(resetGlobal.status, 200);
    assert.equal(resetGlobal.json?.rebuildsProcess, true, '从独立绑定恢复跟随全局 rebuildsProcess 须为 true');
  } finally {
    await up.close();
    await srv.stop();
  }
});

test('T08 [§2.4/§5.8] 草稿读写、draftId 继承/冲突优先级、失败保留与非法 draftId 拒绝', async () => {
  const srv = await startIsolatedServer({ tag: 't08' });
  const up = await startMockUpstream('t08-up');
  try {
    const ws = srv.createWorkspace('t08-ws');
    const c1 = await srv.createCustomProvider({
      name: 'R376 Draft P1',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A1,
      models: ['r376-d1'],
      defaultModel: 'r376-d1',
    });
    const c2 = await srv.createCustomProvider({
      name: 'R376 Draft P2',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_B1,
      models: ['r376-d2'],
      defaultModel: 'r376-d2',
    });
    const p1 = extractCreatedProvider(c1.json)?.id;
    const p2 = extractCreatedProvider(c2.json)?.id;

    // 1) 非法 draftId → 400 INVALID_PROVIDER_BINDING
    const badDraft = await srv.api('POST', '/api/chat', {
      draftId: '../bad draft id',
      cwd: ws.cwd,
      prompt: 'hi',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assertErrorEnvelope(badDraft, 400, 'INVALID_PROVIDER_BINDING', '非法 draftId');

    // 2) 草稿绑定 p1，首条失败后草稿绑定保持不变
    const draftFail = `draft-fail-${newUuid()}`;
    const bindFail = await srv.api('PUT', `/api/sessions/${draftFail}/provider`, { providerId: p1, draft: true });
    assert.equal(bindFail.status, 200);
    const failSend = await srv.api('POST', '/api/chat', {
      draftId: draftFail,
      cwd: ws.cwd,
      prompt: 'R376_FAIL_DRAFT',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    if (failSend.json?.pid) {
      await srv.readSseTurn(failSend.json.pid, 10_000);
    }
    const stillBound = await srv.api('GET', `/api/sessions/${draftFail}/provider?draft=true`);
    assert.equal(stillBound.status, 200);
    assert.equal(stillBound.json?.mode, 'session', '首条消息失败/中断后草稿绑定须保持不变');
    assert.equal(stillBound.json?.binding?.providerId, p1);

    // 3) 正常草稿继承
    const draftOk = `draft-ok-${newUuid()}`;
    assert.equal((await srv.api('PUT', `/api/sessions/${draftOk}/provider`, { providerId: p1, draft: true })).status, 200);
    const okSend = await srv.api('POST', '/api/chat', {
      draftId: draftOk,
      cwd: ws.cwd,
      prompt: 'R376_CALL_UPSTREAM inherit-ok',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assert.equal(okSend.status, 200, `草稿首条消息应返 200: ${okSend.text}`);
    const formalSid = okSend.json?.sessionId;
    if (okSend.json?.pid) await srv.readSseTurn(okSend.json.pid, 12_000);
    assert.ok(formalSid, `首条消息应返回生成的正式 sessionId: ${okSend.text}`);
    const formalGet = await srv.api('GET', `/api/sessions/${formalSid}/provider`);
    assert.equal(formalGet.status, 200);
    assert.equal(formalGet.json?.mode, 'session', '正式会话须自动继承草稿绑定');
    assert.equal(formalGet.json?.binding?.providerId, p1);

    // 4) 草稿首条消息发送中并发 PUT → 409 SESSION_BUSY
    const draftBusy = `draft-busy-${newUuid()}`;
    assert.equal((await srv.api('PUT', `/api/sessions/${draftBusy}/provider`, { providerId: p1, draft: true })).status, 200);
    const busyMarker = 'T08BUSY';
    const busyReady = path.join(srv.ctl, `hold-${busyMarker}.ready`);
    const busySend = await srv.api('POST', '/api/chat', {
      draftId: draftBusy,
      cwd: ws.cwd,
      prompt: `R376_HOLD_TURN R376_MARKER=${busyMarker}`,
      permissionMode: 'default',
      promptSuggestions: false,
    });
    if (busySend.status === 200 && busySend.json?.pid) {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(busyReady) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const putWhileBusy = await srv.api('PUT', `/api/sessions/${draftBusy}/provider`, { providerId: p2, draft: true });
      assertErrorEnvelope(putWhileBusy, 409, 'SESSION_BUSY', '草稿首条消息发送中并发 PUT');
      await srv.api('POST', `/api/chat/${encodeURIComponent(String(busySend.json.pid))}/stop`, {}).catch(() => {});
    }

    // 5) 同时携带正式 sessionId 与 draftId → 忽略 draftId，保留正式会话绑定
    const existing = srv.seedSession(ws, { title: 'T08正式冲突' });
    assert.equal((await srv.api('PUT', `/api/sessions/${existing.sid}/provider`, { providerId: p2 })).status, 200);
    const conflictDraft = `draft-cf-${newUuid()}`;
    assert.equal((await srv.api('PUT', `/api/sessions/${conflictDraft}/provider`, { providerId: p1, draft: true })).status, 200);
    const conflictSend = await srv.api('POST', '/api/chat', {
      sessionId: existing.sid,
      draftId: conflictDraft,
      cwd: ws.cwd,
      prompt: 'R376_CALL_UPSTREAM conflict',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assert.equal(conflictSend.status, 200);
    if (conflictSend.json?.pid) await srv.readSseTurn(conflictSend.json.pid, 12_000);
    const afterConflict = await srv.api('GET', `/api/sessions/${existing.sid}/provider`);
    assert.equal(afterConflict.json?.binding?.providerId, p2, '同时携带 sessionId 与 draftId 时须保留正式会话绑定');
  } finally {
    await up.close();
    await srv.stop();
  }
});

test('T09 [§2.4/§5.4] 跨重启保持绑定与失效态、归档保留、删除自动清除绑定', async () => {
  const srv = await startIsolatedServer({ tag: 't09' });
  const up = await startMockUpstream('t09-up');
  try {
    const ws = srv.createWorkspace('t09-ws');
    const sessKeep = srv.seedSession(ws, { title: 'T09重启保持' });
    const sessArch = srv.seedSession(ws, { title: 'T09归档保留', archived: false });
    const sessDel = srv.seedSession(ws, { title: 'T09删除清理' });

    const c = await srv.createCustomProvider({
      name: 'R376 Persist P',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A1,
      models: ['r376-ps-m1'],
      defaultModel: 'r376-ps-m1',
    });
    const pid = extractCreatedProvider(c.json)?.id;

    for (const s of [sessKeep, sessArch, sessDel]) {
      const r = await srv.api('PUT', `/api/sessions/${s.sid}/provider`, { providerId: pid });
      assert.equal(r.status, 200);
    }

    // 归档 sessArch（通过 .archived 标志文件），确认归档态仍保留绑定
    fs.writeFileSync(sessArch.archivedFile, '');
    const archList = await srv.api('GET', '/api/sessions/archived');
    assert.equal(archList.status, 200);
    const archBind = await srv.api('GET', `/api/sessions/${sessArch.sid}/provider`);
    assert.equal(archBind.status, 200);
    assert.equal(archBind.json?.mode, 'session', '归档会话须保留服务商绑定');
    assert.equal(archBind.json?.binding?.providerId, pid);

    // 失效化服务商后重启服务，确认绑定与失效态跨重启保持
    const delProv = await srv.api('DELETE', `/api/custom-providers/${pid}`);
    assert.equal(delProv.status, 200);
    await srv.restart();
    const afterRestart = await srv.api('GET', `/api/sessions/${sessKeep.sid}/provider`);
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.json?.mode, 'session');
    assert.equal(afterRestart.json?.effective?.available, false, '重启后须保持变更失效态');
    assert.ok(afterRestart.json?.effective?.unavailableReason, '失效态须附简短 unavailableReason');

    // 删除 sessDel 后自动清除绑定
    const delSess = await srv.api('DELETE', `/api/sessions/${encodeURIComponent(sessDel.sid)}?projectHash=${encodeURIComponent(ws.hash)}`);
    assert.equal(delSess.status, 200, `删除会话应返 200: ${delSess.text}`);
    const afterDel = await srv.api('GET', `/api/sessions/${sessDel.sid}/provider`);
    assert.equal(afterDel.status, 200);
    assert.equal(afterDel.json?.mode, 'global', '删除会话后必须自动清除对应绑定记录');
    assert.equal(afterDel.json?.binding, null);
  } finally {
    await up.close();
    await srv.stop();
  }
});

test('T10 [§2.3/§5.6] 绑定存储损坏与重置端点判定顺序（400 → 409 NOT_CORRUPT → 损坏态 409 & 0 全局请求 → 200）', async () => {
  const srv = await startIsolatedServer({ tag: 't10' });
  const upGlobal = await startMockUpstream('t10-g');
  try {
    const ws = srv.createWorkspace('t10-ws');
    const sess = srv.seedSession(ws, { title: 'T10损坏重置' });

    const c = await srv.createCustomProvider({
      name: 'R376 Reset Global',
      type: 'anthropic',
      baseURL: upGlobal.baseURL,
      apiKey: SECRET_A1,
      models: ['r376-rst-m1'],
      defaultModel: 'r376-rst-m1',
    });
    const pid = extractCreatedProvider(c.json)?.id;
    assert.equal((await srv.api('POST', '/api/provider/switch', { id: pid })).status, 200);

    // 1) 未损坏态：缺 confirmReset: true → 400
    const noConfirm = await srv.api('POST', '/api/sessions/provider-bindings/reset', {});
    assertErrorEnvelope(noConfirm, 400, 'INVALID_PROVIDER_BINDING', 'reset 缺 confirmReset');

    // 2) 未损坏态：有 confirmReset: true → 409 SESSION_PROVIDER_STORE_NOT_CORRUPT
    const notCorrupt = await srv.api('POST', '/api/sessions/provider-bindings/reset', { confirmReset: true });
    assertErrorEnvelope(notCorrupt, 409, 'SESSION_PROVIDER_STORE_NOT_CORRUPT', '未损坏态调用 reset');

    // 3) 通过黑盒目录差分定位首次 PUT 写入的绑定存储文件（不猜内部文件名）
    const beforeFiles = snapshotDirFiles(srv.configDir);
    const putOk = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: pid });
    assert.equal(putOk.status, 200, `绑定应返 200: ${putOk.text}`);
    const afterFiles = snapshotDirFiles(srv.configDir);
    const ignoreKnown = new Set(['prefs.json', 'custom-providers.json', 'claude-bin.json', 'workspace-trust.json', 'network.json', 'permission-guide-shown.flag']);
    const diff = diffAddedOrChanged(beforeFiles, afterFiles, ignoreKnown);
    const candidates = [...diff.added, ...diff.changed].filter((f) => f.rel.endsWith('.json'));
    assert.ok(candidates.length >= 1, `未观察到绑定落盘文件变化: ${JSON.stringify(diff)}`);
    const storePath = candidates[0].full;

    // 人工损坏绑定存储文件
    fs.writeFileSync(storePath, '{CORRUPT_R376_BINDINGS!!!', 'utf8');
    upGlobal.clear();

    const gCorrupt = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assertErrorEnvelope(gCorrupt, 409, 'SESSION_PROVIDER_STORE_CORRUPT', '损坏态 GET');

    const pCorrupt = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: pid });
    assertErrorEnvelope(pCorrupt, 409, 'SESSION_PROVIDER_STORE_CORRUPT', '损坏态 PUT');

    const chatCorrupt = await srv.api('POST', '/api/chat', {
      sessionId: sess.sid,
      cwd: ws.cwd,
      prompt: 'R376_CALL_UPSTREAM corrupt-store',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assertErrorEnvelope(chatCorrupt, 409, 'SESSION_PROVIDER_STORE_CORRUPT', '损坏态发消息');
    assert.equal(upGlobal.requests.length, 0, '绑定存储损坏时全局上游必须收到 0 请求');

    // 4) 损坏态确认重置 → 200 { ok: true, reset: true } 并恢复可读空表
    const resetOk = await srv.api('POST', '/api/sessions/provider-bindings/reset', { confirmReset: true });
    assert.equal(resetOk.status, 200, `损坏态 reset 应返 200: ${resetOk.text}`);
    assert.equal(resetOk.json?.ok, true);
    assert.equal(resetOk.json?.reset, true);

    const gAfter = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assert.equal(gAfter.status, 200);
    assert.equal(gAfter.json?.mode, 'global');
    assert.equal(gAfter.json?.binding, null);
  } finally {
    await upGlobal.close();
    await srv.stop();
  }
});

test('T11 [§2.1/§2.2/§5.6] 摘要密钥损坏优先级高于存储损坏，且不引导重置绑定表', async () => {
  const srv = await startIsolatedServer({ tag: 't11' });
  try {
    const ws = srv.createWorkspace('t11-ws');
    const sess = srv.seedSession(ws, { title: 'T11摘要密钥损坏' });

    // 黑盒观察首次计算 providerFp 时在 ~/.claude-gui 生成的密钥文件
    const before = snapshotDirFiles(srv.configDir);
    const g0 = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assert.equal(g0.status, 200, `初始 GET 应返 200: ${g0.text}`);
    const after = snapshotDirFiles(srv.configDir);
    const ignoreKnown = new Set(['prefs.json', 'custom-providers.json', 'claude-bin.json', 'workspace-trust.json', 'network.json', 'permission-guide-shown.flag']);
    const diff = diffAddedOrChanged(before, after, ignoreKnown);
    const keyFiles = [...diff.added, ...diff.changed].filter((f) => !f.rel.endsWith('.json') || /key|fp|secret|hmac/i.test(f.rel));
    assert.ok(keyFiles.length >= 1, `未观察到摘要密钥文件生成: ${JSON.stringify(diff)}`);
    const keyPath = keyFiles[0].full;

    // 破坏摘要密钥文件
    fs.writeFileSync(keyPath, 'BAD_CORRUPT_FP_KEY', 'utf8');

    // 参数校验仍优于密钥损坏（400 优先于 409）
    const badParam = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, {});
    assertErrorEnvelope(badParam, 400, 'INVALID_PROVIDER_BINDING', '参数校验应优先于密钥损坏');

    // GET 返回 409 PROVIDER_FP_KEY_CORRUPT，且不引导重置绑定表
    const gCorrupt = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assertErrorEnvelope(gCorrupt, 409, 'PROVIDER_FP_KEY_CORRUPT', '密钥损坏 GET');
    assert.doesNotMatch(String(gCorrupt.json?.error || ''), /重置绑定|reset/i, '摘要密钥损坏提示严禁引导重置绑定表');

    // 未损坏态 reset 仍按判定顺序返 409 SESSION_PROVIDER_STORE_NOT_CORRUPT
    const rstWhileKeyBad = await srv.api('POST', '/api/sessions/provider-bindings/reset', { confirmReset: true });
    assertErrorEnvelope(rstWhileKeyBad, 409, 'SESSION_PROVIDER_STORE_NOT_CORRUPT', '密钥损坏但存储未坏时 reset 仍返 NOT_CORRUPT');
  } finally {
    await srv.stop();
  }
});

test('T12 [§2/§5.7] 非本机动态托管全部模式（standard/readonly-approve/lan-parity）全方法与变形路径 403 LOCAL_ONLY', async () => {
  const srv = await startIsolatedServer({ tag: 't12', enableFakeCloudflared: true });
  try {
    const ws = srv.createWorkspace('t12-ws');
    const sess = srv.seedSession(ws, { title: 'T12动态隧道隔离' });

    for (const profile of ['standard', 'readonly-approve', 'lan-parity']) {
      const tun = await srv.startTunnelAndLogin(profile, `r376-${profile}`);
      try {
        const cases = [
          ['GET', `/api/sessions/${sess.sid}/provider`],
          ['GET', `/api/sessions/${sess.sid}/provider?draft=true`],
          ['GET', `/api/sessions/${sess.sid}/provider?x=1`],
          ['GET', `/API/Sessions/${sess.sid}/Provider`],
          ['GET', `/api/sessions/${sess.sid}/%70rovider`],
          ['HEAD', `/api/sessions/${sess.sid}/provider`],
          ['OPTIONS', `/api/sessions/${sess.sid}/provider`],
          ['PUT', `/api/sessions/${sess.sid}/provider`, { providerId: null }],
          ['POST', '/api/sessions/provider-bindings/reset', { confirmReset: true }],
          ['HEAD', '/api/sessions/provider-bindings/reset'],
          ['OPTIONS', '/api/sessions/provider-bindings/reset'],
        ];
        for (const [method, reqPath, body] of cases) {
          const r = await httpRaw(srv.port, {
            method,
            path: reqPath,
            headers: tun.headers(body ? { 'Content-Type': 'application/json' } : {}),
            body,
          });
          assert.equal(r.status, 403, `[${profile}] ${method} ${reqPath} 应返 403，实际 ${r.status}: ${r.text}`);
          if (method === 'HEAD') {
            assert.equal(r.buf.length, 0, `[${profile}] HEAD 403 须无响应体`);
          } else {
            assert.equal(r.json?.code, 'LOCAL_ONLY', `[${profile}] ${method} ${reqPath} 错误码须为 LOCAL_ONLY: ${r.text}`);
          }
        }
      } finally {
        await srv.api('POST', '/api/tunnel/stop').catch(() => {});
      }
    }
  } finally {
    await srv.stop();
  }
});

test('T13 [§2/§5.7] 静态外置隧道(HTTP/HTTPS)、LAN 直连 403 LOCAL_ONLY 与畸形路径 400 INVALID_REQUEST_PATH', async () => {
  const staticHost = 'static-r376.example.com';
  const srv = await startIsolatedServer({ tag: 't13', host: LAN_IP ? '0.0.0.0' : '127.0.0.1' });
  try {
    const ws = srv.createWorkspace('t13-ws');
    const sess = srv.seedSession(ws, { title: 'T13静态隧道与畸形路径' });

    const pwd = 'R376!StaticPass#2026';
    await srv.api('POST', '/api/tunnel/password', { password: pwd, revokeExistingSessions: true });
    let netCfg = {};
    try { netCfg = JSON.parse(fs.readFileSync(srv.networkConfigPath, 'utf8')); } catch { netCfg = {}; }
    netCfg.tunnelHostname = staticHost;
    fs.writeFileSync(srv.networkConfigPath, `${JSON.stringify(netCfg, null, 2)}\n`, { mode: 0o600 });

    // 1) 静态外置隧道 HTTPS & HTTP 形态均 403 LOCAL_ONLY
    for (const scheme of ['https', 'http']) {
      const lg = await httpRaw(srv.port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(staticHost, { visitorScheme: scheme, extra: { 'Content-Type': 'application/json' } }),
        body: { password: pwd },
      });
      if (lg.status === 200) {
        const cookie = String(lg.headers['set-cookie'] || '').split(';')[0] || '';
        for (const [m, p, b] of [
          ['GET', `/api/sessions/${sess.sid}/provider`],
          ['PUT', `/api/sessions/${sess.sid}/provider`, { providerId: null }],
          ['POST', '/api/sessions/provider-bindings/reset', { confirmReset: true }],
        ]) {
          const r = await httpRaw(srv.port, {
            method: m,
            path: p,
            headers: tunnelHeaders(staticHost, { visitorScheme: scheme, cookie, extra: b ? { 'Content-Type': 'application/json' } : {} }),
            body: b,
          });
          assert.equal(r.status, 403, `静态隧道(${scheme}) ${m} ${p} 应返 403，实际 ${r.status}`);
          assert.equal(r.json?.code, 'LOCAL_ONLY');
        }
      } else {
        // 即使 HTTP 形态触发 301 跳转或 403 拒绝，也绝不允许放行到业务接口
        const rAnon = await httpRaw(srv.port, {
          method: 'GET',
          path: `/api/sessions/${sess.sid}/provider`,
          headers: tunnelHeaders(staticHost, { visitorScheme: scheme }),
        });
        assert.equal(rAnon.status, 403, `静态隧道(${scheme}) 访问受限端点须返 403，实际 ${rAnon.status}`);
        assert.equal(rAnon.json?.code, 'LOCAL_ONLY');
      }
    }

    // 2) LAN 直连（本机存在私有 LAN IP 时实测）
    if (LAN_IP) {
      const lanR = await httpRaw(srv.port, {
        target: LAN_IP,
        method: 'GET',
        path: `/api/sessions/${sess.sid}/provider`,
        headers: { Host: `${LAN_IP}:${srv.port}` },
      });
      assert.equal(lanR.status, 403, `LAN 直连须返 403 LOCAL_ONLY，实际 ${lanR.status}: ${lanR.text}`);
      assert.equal(lanR.json?.code, 'LOCAL_ONLY');
    }

    // 3) 非法解码 / 控制符 / 反斜杠路径 → 400 INVALID_REQUEST_PATH
    for (const badPath of [
      `/api/sessions/${sess.sid}/%E0%A4%A`,
      `/api/sessions/${sess.sid}/provider%00`,
      `/api/sessions/${sess.sid}\\provider`,
      `/api/sessions/${sess.sid}/%5cprovider`,
    ]) {
      const raw = await rawTcpRequest(
        srv.port,
        `GET ${badPath} HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(raw.status, 400, `畸形路径 ${badPath} 应返 400，实际 ${raw.status}: ${raw.text}`);
      assert.equal(raw.json?.code, 'INVALID_REQUEST_PATH', `畸形路径 ${badPath} 错误码须为 INVALID_REQUEST_PATH: ${raw.text}`);
    }
  } finally {
    await srv.stop();
  }
});

test('T14 [§2/§5.7] 常规会话列表、详情与归档接口零服务商绑定字段侧漏', async () => {
  const srv = await startIsolatedServer({ tag: 't14' });
  const up = await startMockUpstream('t14-up');
  try {
    const ws = srv.createWorkspace('t14-ws');
    const sess = srv.seedSession(ws, { title: 'T14零侧漏会话' });
    const sessArch = srv.seedSession(ws, { title: 'T14零侧漏归档', archived: true });

    const c = await srv.createCustomProvider({
      name: 'R376 Leak Check',
      type: 'anthropic',
      baseURL: up.baseURL,
      apiKey: SECRET_A1,
      models: ['r376-lk-m1'],
      defaultModel: 'r376-lk-m1',
    });
    const pid = extractCreatedProvider(c.json)?.id;
    assert.equal((await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: pid })).status, 200);
    assert.equal((await srv.api('PUT', `/api/sessions/${sessArch.sid}/provider`, { providerId: pid })).status, 200);

    const endpoints = [
      `/api/projects/${encodeURIComponent(ws.hash)}/sessions`,
      `/api/sessions/${encodeURIComponent(sess.sid)}/messages?projectHash=${encodeURIComponent(ws.hash)}`,
      '/api/sessions/archived',
    ];
    for (const ep of endpoints) {
      const r = await srv.api('GET', ep);
      assert.equal(r.status, 200, `${ep} 应返 200: ${r.text}`);
      const leaks = hasAnyBindingLeak(r.json, [SECRET_A1]);
      assert.deepEqual(leaks, [], `${ep} 不得侧漏服务商绑定字段或明文密钥: ${leaks.join(', ')}`);
    }
  } finally {
    await up.close();
    await srv.stop();
  }
});
