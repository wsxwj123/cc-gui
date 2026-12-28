// r328b-gemini-native-proxy 验收（五）：模型拉取、版本段规范化、连通测试、:countTokens 与禁用响应压缩偏好（T25–T29）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  startUpstream,
  startIsolatedServer,
  activateGeminiProvider,
  sendOnce,
  gemResponse,
  geminiAuthOf,
  httpPost,
  assertNoSecretWindows,
  sleep,
} from './lib.mjs';

const up = await startUpstream();
const up2 = await startUpstream();
const srv = await startIsolatedServer({ tag: 'models-count-prefs' });

after(async () => {
  await Promise.all([up.close(), up2.close(), srv.stop()]);
});

const findInJson = (node, id) => {
  if (Array.isArray(node)) {
    for (const x of node) {
      const r = findInJson(x, id);
      if (r) return r;
    }
    return null;
  }
  if (node && typeof node === 'object') {
    if (node.id === id) return node;
    for (const v of Object.values(node)) {
      const r = findInJson(v, id);
      if (r) return r;
    }
  }
  return null;
};

test('T25 模型拉取：/models 翻页编码、重复 pageToken 熔断、最多 5 页、generateContent 过滤、窗口落盘、STORED_KEY_URL_MISMATCH 与 /api/provider/fetch-models', async () => {
  const key = 'AIzaSy-T25-models-SECRET123456';
  const { id } = await activateGeminiProvider(srv, {
    name: 'T25 Models',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: key,
    models: ['gemini-2.5-flash'],
  });

  // 1) 多页 + 特殊字符 pageToken 编码 + 重复 pageToken 停止 + 过滤非 generateContent + 保留无 methods 项 + 非官方 401 回退 Bearer + 窗口持久化
  const seenTokens = [];
  up.set((_req, res, rec) => {
    const auth = geminiAuthOf(rec);
    assert.equal(auth.hasQueryKey, false, 'fetch-models 严禁在 URL 中拼接 ?key=');
    if (!auth.bearer) {
      return sendOnce(res, 401, JSON.stringify({ error: { code: 401, message: 'need bearer' } }));
    }
    const u = new URL(rec.url, 'http://127.0.0.1');
    assert.equal(u.pathname, '/v1beta/models');
    assert.equal(u.searchParams.get('pageSize'), '1000');
    const tok = u.searchParams.get('pageToken');
    seenTokens.push(tok);
    if (!tok) {
      return sendOnce(res, 200, JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-pro', inputTokenLimit: 1048576, supportedGenerationMethods: ['generateContent', 'countTokens'] },
          { name: 'models/text-embedding-004', inputTokenLimit: 2048, supportedGenerationMethods: ['embedContent'] },
          { name: 'models/gemini-compat-nomethods', inputTokenLimit: 128000 },
        ],
        nextPageToken: 'tok/1+a=b',
      }));
    }
    assert.equal(tok, 'tok/1+a=b', 'pageToken 必须经标准查询参数编码传递');
    return sendOnce(res, 200, JSON.stringify({
      models: [
        { name: 'models/gemini-2.5-flash', inputTokenLimit: 1000000, supportedGenerationMethods: ['generateContent'] },
      ],
      nextPageToken: 'tok/1+a=b', // 故意重复同一 token，验证遇重复即停
    }));
  });

  const rFetch = await srv.api('POST', '/api/custom-providers/fetch-models', {
    id,
    type: 'gemini',
    baseURL: `${up.baseURL}/v1beta`,
  });
  assert.equal(rFetch.status, 200, `fetch-models 应返回 200，实际 ${rFetch.status}: ${rFetch.text}`);
  assert.deepEqual(
    [...(rFetch.json?.models || [])].sort(),
    ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-compat-nomethods'],
    '应剥离 models/ 前缀、过滤仅 embedContent 模型、保留兼容无 methods 模型',
  );
  assert.equal(rFetch.json?.windows?.['gemini-2.5-pro'], 1048576);
  assert.equal(rFetch.json?.windows?.['gemini-2.5-flash'], 1000000);
  assert.equal(seenTokens.length, 2, `遇重复 pageToken 应立即停止翻页，实际请求页数 ${seenTokens.length}`);

  // 探测已保存原地址时 windows 落盘持久化
  const deadline = Date.now() + 4000;
  let storedWin = null;
  while (Date.now() < deadline) {
    try {
      const raw = JSON.parse(fs.readFileSync(srv.customProvidersPath, 'utf8'));
      storedWin = findInJson(raw, id)?.modelWindows;
      if (storedWin?.['gemini-2.5-pro'] === 1048576) break;
    } catch { /* 等待异步写盘 */ }
    await sleep(100);
  }
  assert.equal(storedWin?.['gemini-2.5-pro'], 1048576, `已保存原地址探测的 inputTokenLimit 应落盘持久化，实际 ${JSON.stringify(storedWin)}`);

  // 2) 最多 5 页限制（构造 7 页不同 token，验证在第 5 页处停止）
  let pageCount = 0;
  up.set((_req, res) => {
    pageCount += 1;
    return sendOnce(res, 200, JSON.stringify({
      models: [{ name: `models/gemini-p${pageCount}`, supportedGenerationMethods: ['generateContent'] }],
      nextPageToken: `page-tok-${pageCount + 1}`,
    }));
  });
  const rCap5 = await srv.api('POST', '/api/custom-providers/fetch-models', {
    type: 'gemini',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: key,
  });
  assert.equal(rCap5.status, 200);
  assert.equal(pageCount, 5, `翻页上限必须严格为 5 页，实际 ${pageCount}`);

  // 3) 借已保存密钥修改地址 -> 400 + STORED_KEY_URL_MISMATCH 且零请求
  up2.clear();
  const rMismatch = await srv.api('POST', '/api/custom-providers/fetch-models', {
    id,
    type: 'gemini',
    baseURL: `${up2.baseURL}/v1beta`,
  });
  assert.equal(rMismatch.status, 400);
  assert.equal(rMismatch.json?.code, 'STORED_KEY_URL_MISMATCH');
  assert.equal(up2.requests.length, 0);

  // 4) POST /api/provider/fetch-models（省略 id）复用原生拉取并按目录契约返回
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    models: [{ name: 'models/gemini-2.5-flash', inputTokenLimit: 1000000, supportedGenerationMethods: ['generateContent'] }],
  })));
  const rProvFetch = await srv.api('POST', '/api/provider/fetch-models', {});
  assert.equal(rProvFetch.status, 200, `POST /api/provider/fetch-models 应返回 200，实际 ${rProvFetch.status}: ${rProvFetch.text}`);
  assert.equal(rProvFetch.json?.ok, true);
  assert.equal(rProvFetch.json?.source, 'provider-upstream');
  assert.equal(rProvFetch.json?.status, 'available');
  assert.ok(typeof rProvFetch.json?.fetchedAt === 'string' && rProvFetch.json.fetchedAt.length > 0);
  assert.ok(rProvFetch.json?.accountScope && typeof rProvFetch.json.accountScope === 'object');
  assert.ok((rProvFetch.json?.models || []).includes('gemini-2.5-flash'));

  // 5) 上游错误体全量脱敏 & 单页超 2 MiB 受限拒绝
  up.set((_req, res) => sendOnce(res, 500, JSON.stringify({ error: { message: `leak ${key}` } })));
  const rErrLeak = await srv.api('POST', '/api/custom-providers/fetch-models', {
    type: 'gemini',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: key,
  });
  assertNoSecretWindows(rErrLeak.text, key, 'fetch-models 报错严禁泄露密钥');

  up.set((_req, res) => sendOnce(res, 200, `{"models":[{"name":"models/x","description":"${'a'.repeat(2 * 1024 * 1024 + 4096)}"}]}`));
  const rTooBig = await srv.api('POST', '/api/custom-providers/fetch-models', {
    type: 'gemini',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: key,
  });
  assert.ok(rTooBig.status >= 400 || rTooBig.json?.ok === false, `单页超 2 MiB 必须被拒，实际 HTTP ${rTooBig.status}`);
});

test('T26 基址版本段规范化（无版本段自动补 /v1beta、保留 /v1 与 /v1alpha、误填 /openai 不静默改写）及探测同源 1 跳/跨源拒重定向', async () => {
  const key = 'AIzaSy-T26-ver-000111222333';
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'ok' }]))));

  for (const [suffix, expectedPrefix] of [
    ['', '/v1beta'],
    ['/custom-prefix', '/custom-prefix/v1beta'],
    ['/v1', '/v1'],
    ['/v1alpha', '/v1alpha'],
    ['/v1beta', '/v1beta'],
  ]) {
    const { proxyPort } = await activateGeminiProvider(srv, {
      name: `T26 ${suffix || 'root'}`,
      baseURL: `${up.baseURL}${suffix}`,
      apiKey: key,
      models: ['gemini-2.5-flash'],
    });
    up.clear();
    const r = await httpPost(proxyPort, {
      body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'ver' }] },
    });
    assert.equal(r.status, 200, `suffix=${suffix}: 应返回 200，实际 ${r.status}`);
    assert.equal(up.requests[0].url, `${expectedPrefix}/models/gemini-2.5-flash:generateContent`, `suffix=${suffix} 路径拼接不符`);
  }

  // 误填 /openai 结尾保存时原样落盘不静默改写 baseURL
  const openaiSuffixUrl = `${up.baseURL}/v1beta/openai`;
  const createdOpenaiEnd = await srv.api('POST', '/api/custom-providers', {
    name: 'T26 OpenAI Suffix',
    type: 'gemini',
    baseURL: openaiSuffixUrl,
    apiKey: key,
    models: ['gemini-2.5-flash'],
  });
  assert.equal(createdOpenaiEnd.status, 200);
  const rawStored = JSON.parse(fs.readFileSync(srv.customProvidersPath, 'utf8'));
  const savedItem = findInJson(rawStored, createdOpenaiEnd.json?.id || createdOpenaiEnd.json?.provider?.id);
  assert.equal(savedItem?.baseURL, openaiSuffixUrl, '误填 /openai 结尾时不得静默改写已保存 baseURL');

  // fetch-models 同源 1 跳允许、跨源重定向与 2 跳重定向拒绝
  up.set((req, res) => {
    if (req.url.startsWith('/hop1/')) {
      return sendOnce(res, 302, '', 'text/plain', { location: `${up.baseURL}/final/v1beta/models?pageSize=1000` });
    }
    if (req.url.startsWith('/hop2a/')) {
      return sendOnce(res, 302, '', 'text/plain', { location: `${up.baseURL}/hop2b/v1beta/models?pageSize=1000` });
    }
    if (req.url.startsWith('/hop2b/')) {
      return sendOnce(res, 302, '', 'text/plain', { location: `${up.baseURL}/final/v1beta/models?pageSize=1000` });
    }
    if (req.url.startsWith('/xorigin/')) {
      return sendOnce(res, 302, '', 'text/plain', { location: `${up2.baseURL}/v1beta/models?pageSize=1000` });
    }
    return sendOnce(res, 200, JSON.stringify({ models: [{ name: 'models/gemini-hop-ok', supportedGenerationMethods: ['generateContent'] }] }));
  });
  up2.set((_req, res) => sendOnce(res, 200, JSON.stringify({ models: [{ name: 'models/should-not-hit' }] })));

  const rHop1 = await srv.api('POST', '/api/custom-providers/fetch-models', {
    type: 'gemini',
    baseURL: `${up.baseURL}/hop1`,
    apiKey: key,
  });
  assert.equal(rHop1.status, 200, `同源 1 跳重定向应允许，实际 ${rHop1.status}: ${rHop1.text}`);
  assert.deepEqual(rHop1.json?.models, ['gemini-hop-ok']);

  const rHop2 = await srv.api('POST', '/api/custom-providers/fetch-models', {
    type: 'gemini',
    baseURL: `${up.baseURL}/hop2a`,
    apiKey: key,
  });
  assert.ok(rHop2.status >= 400, `2 跳重定向应被拒，实际 ${rHop2.status}: ${rHop2.text}`);

  up2.clear();
  const rCross = await srv.api('POST', '/api/custom-providers/fetch-models', {
    type: 'gemini',
    baseURL: `${up.baseURL}/xorigin`,
    apiKey: key,
  });
  assert.ok(rCross.status >= 400, `跨源重定向应被拒，实际 ${rCross.status}: ${rCross.text}`);
  assert.equal(up2.requests.length, 0, '跨源重定向严禁向目标域名发送请求与密钥');
});

test('T27 POST /api/custom-providers/test 原生 :generateContent 最小探测（maxOutputTokens:8）、禁 ?key=、鉴权回退与错误脱敏', async () => {
  const key = 'AIzaSy-T27-test-SECRET998877';

  // 1) 使用独立路径前缀 /t27-fresh 避开 T25 的 /v1beta 鉴权缓存，验证首试 401 -> 回退 Bearer 成功、端点拼接与 maxOutputTokens === 8
  up.set((_req, res, rec) => {
    const auth = geminiAuthOf(rec);
    assert.equal(auth.hasQueryKey, false, 'test 严禁在 URL 拼 ?key=');
    if (!auth.bearer) {
      return sendOnce(res, 401, JSON.stringify({ error: { code: 401, message: 'need bearer' } }));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'hi' }])));
  });

  const rOk = await srv.api('POST', '/api/custom-providers/test', {
    type: 'gemini',
    baseURL: `${up.baseURL}/t27-fresh`,
    apiKey: key,
    model: 'gemini-2.5-flash[1m]',
  });
  assert.equal(rOk.status, 200, `test 应返回 HTTP 200，实际 ${rOk.status}: ${rOk.text}`);
  assert.equal(rOk.json?.ok, true, `test 应返回 ok:true，实际 ${rOk.text}`);
  assert.equal(up.requests.length, 2, '首试 x-goog-api-key + 回退 Bearer 共 2 次');
  assert.equal(up.requests[1].url, '/t27-fresh/v1beta/models/gemini-2.5-flash:generateContent');
  assert.equal(up.requests[1].json?.generationConfig?.maxOutputTokens, 8, '连接测试须发最小请求 maxOutputTokens=8');

  // 2) 上游报错回显密钥 -> ok:false 且错误正文严格脱敏
  up.set((_req, res) => sendOnce(res, 403, JSON.stringify({ error: { code: 403, message: `forbidden key ${key}` } })));
  const rFail = await srv.api('POST', '/api/custom-providers/test', {
    type: 'gemini',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: key,
    model: 'gemini-2.5-flash',
  });
  assert.equal(rFail.json?.ok, false, `上游 403 时 test 应返回 ok:false，实际 ${rFail.text}`);
  assert.equal(rFail.json?.status, 403);
  assertNoSecretWindows(rFail.text, key, 'test 错误响应严禁泄露密钥');
});

test('T28 POST /v1/messages/count_tokens：原生 :countTokens 严格包装体、禁带 generationConfig、404/405/501 10m 熔断估算、超时/未配置/空白消息且不污染 Key 池', async () => {
  const key = 'AIzaSy-T28-count-000111222333';
  const { id, proxyPort } = await activateGeminiProvider(srv, {
    name: 'T28 CountTokens',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: key,
    apiKeys: [{ id: 'b1', key: 'AIzaSy-T28-backup-000111222333', enabled: true }],
    models: ['gemini-2.5-flash'],
  });

  // 1) 原生成功（带 ?beta=true 查询串）：严格 generateContentRequest 包装且禁止携带 generationConfig
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify({ totalTokens: 321 })));
  const rExact = await httpPost(proxyPort, {
    path: '/v1/messages/count_tokens?beta=true',
    body: {
      model: 'gemini-2.5-flash[1m]',
      system: '计数系统提示',
      max_tokens: 2048,
      temperature: 0.7,
      tools: [{ name: 'calc', input_schema: { type: 'object', properties: { n: { type: 'integer' } } } }],
      messages: [{ role: 'user', content: '算一下 token' }],
    },
  });
  assert.equal(rExact.status, 200, `count_tokens 应返回 200，实际 ${rExact.status}: ${rExact.text}`);
  assert.equal(rExact.json?.input_tokens, 321);
  assert.equal(rExact.json?.estimated, undefined, '原生精确计数不应标记 estimated');
  assert.equal(up.requests.length, 1);
  assert.equal(up.requests[0].url, '/v1beta/models/gemini-2.5-flash:countTokens');
  const gcr = up.requests[0].json?.generateContentRequest;
  assert.ok(gcr && typeof gcr === 'object', `必须发送 generateContentRequest 包装体，实际 ${JSON.stringify(up.requests[0].json)}`);
  assert.equal(gcr.model, 'models/gemini-2.5-flash');
  assert.ok(Array.isArray(gcr.contents) && gcr.contents.length >= 1);
  assert.ok(gcr.systemInstruction && gcr.tools, '应包含 systemInstruction 与 tools');
  assert.equal('generationConfig' in gcr, false, ':countTokens 严禁携带 generationConfig');
  assert.equal('generationConfig' in up.requests[0].json, false);

  // 2) 上游 401 -> 返回本地估算且绝不污染密钥池健康态
  up.set((_req, res) => sendOnce(res, 401, JSON.stringify({ error: { code: 401, message: 'unauthorized' } })));
  const r401 = await httpPost(proxyPort, {
    path: '/v1/messages/count_tokens',
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello world' }] },
  });
  assert.equal(r401.status, 200);
  assert.equal(r401.json?.estimated, true);
  assert.ok(Number.isInteger(r401.json?.input_tokens) && r401.json.input_tokens >= 0);
  const kp = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  assert.ok(kp?.keyPool?.every((k) => k.status === 'active'), 'count_tokens 失败绝不得更新密钥健康态');

  // 3) 空白消息直接本地估算，零上游请求
  up.clear();
  const rBlank = await httpPost(proxyPort, {
    path: '/v1/messages/count_tokens',
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: '   ' }] },
  });
  assert.equal(rBlank.status, 200);
  assert.equal(rBlank.json?.estimated, true);
  assert.equal(up.requests.length, 0, '空白消息 count_tokens 不得发起上游请求');

  // 4) 短超时预算（2s）：上游挂起时在短超时内回落估算
  up.set((_req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) sendOnce(res, 200, JSON.stringify({ totalTokens: 999 }));
    }, 5000);
    up.trackTimer(t);
  });
  const rSlow = await httpPost(proxyPort, {
    path: '/v1/messages/count_tokens',
    timeoutMs: 6000,
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'slow upstream' }] },
  });
  assert.equal(rSlow.status, 200);
  assert.equal(rSlow.json?.estimated, true);
  assert.ok(rSlow.ms < 4000, `count_tokens 应在 ~2s 短超时预算内回落估算，实际 ${Math.round(rSlow.ms)}ms`);
  up.clearTimers();

  // 5) 404/405/501 启用 10 分钟保护窗口：换独立上游 up2 验证第 1 次遇 404 回落估算，第 2 次瞬间返回估算且零上游请求
  const { id: id2, proxyPort: p2 } = await activateGeminiProvider(srv, {
    name: 'T28 Count404',
    baseURL: `${up2.baseURL}/v1beta`,
    apiKey: key,
    models: ['gemini-2.5-flash'],
  });
  up2.set((_req, res) => sendOnce(res, 404, 'Not Found', 'text/plain'));
  const rFirst404 = await httpPost(p2, {
    path: '/v1/messages/count_tokens',
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'trigger 404' }] },
  });
  assert.equal(rFirst404.status, 200);
  assert.equal(rFirst404.json?.estimated, true);
  assert.equal(up2.requests.length, 1);

  const rSecondBreaker = await httpPost(p2, {
    path: '/v1/messages/count_tokens',
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'in 10m window' }] },
  });
  assert.equal(rSecondBreaker.status, 200);
  assert.equal(rSecondBreaker.json?.estimated, true);
  assert.equal(up2.requests.length, 1, '10 分钟保护窗口内不得再次向上游发起 :countTokens 请求');

  // 6) 删除当前 Gemini Provider（上游未配置）-> count_tokens 返回本地估算且零上游请求
  await srv.api('DELETE', `/api/custom-providers/${id2}`);
  up2.clear();
  const rNoCfg = await httpPost(p2, {
    path: '/v1/messages/count_tokens',
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'no upstream' }] },
  });
  assert.equal(rNoCfg.status, 200);
  assert.equal(rNoCfg.json?.estimated, true);
  assert.equal(up2.requests.length, 0);
});

test('T29 禁用响应压缩偏好（PUT /api/prefs/disable-response-compression）与单次请求 Accept-Encoding: identity 生效', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T29 NoCompress',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T29-nc-000111222333',
    models: ['gemini-2.5-flash'],
  });
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'nc-ok' }]))));

  // 1) 确保偏好为关闭，未带 Accept-Encoding 时上游不强制为 identity
  assert.equal((await srv.api('PUT', '/api/prefs/disable-response-compression', { enabled: false })).status, 200);
  up.clear();
  const rDefault = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'default' }] },
  });
  assert.equal(rDefault.status, 200);
  assert.notEqual(String(up.requests[0].headers['accept-encoding'] || '').toLowerCase(), 'identity');

  // 2) 偏好关闭但客户端当次显式携带 Accept-Encoding: identity -> 上游收到 identity
  up.clear();
  const rClientHdr = await httpPost(proxyPort, {
    headers: { 'accept-encoding': 'identity' },
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'client-id' }] },
  });
  assert.equal(rClientHdr.status, 200);
  assert.equal(String(up.requests[0].headers['accept-encoding'] || '').toLowerCase(), 'identity');

  // 3) 开启全局禁用响应压缩偏好 -> 客户端不带 Accept-Encoding 时发往上游也必带 Accept-Encoding: identity
  const putOn = await srv.api('PUT', '/api/prefs/disable-response-compression', { enabled: true });
  assert.equal(putOn.status, 200);
  assert.equal((await srv.api('GET', '/api/prefs/disable-response-compression')).json?.enabled, true);
  up.clear();
  const rPrefOn = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'pref-on' }] },
  });
  assert.equal(rPrefOn.status, 200);
  assert.equal(
    String(up.requests[0].headers['accept-encoding'] || '').toLowerCase(),
    'identity',
    '开启 disable-response-compression 偏好后发往上游必须附带 Accept-Encoding: identity',
  );

  // 4) 关闭偏好恢复默认
  assert.equal((await srv.api('PUT', '/api/prefs/disable-response-compression', { enabled: false })).status, 200);
  up.clear();
  const rPrefOff = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'pref-off' }] },
  });
  assert.equal(rPrefOff.status, 200);
  assert.notEqual(String(up.requests[0].headers['accept-encoding'] || '').toLowerCase(), 'identity');
});
