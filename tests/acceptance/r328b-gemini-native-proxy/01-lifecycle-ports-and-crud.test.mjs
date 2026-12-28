// r328b-gemini-native-proxy 验收（一）：代理生命周期、端口防撞、CRUD 与安全边界（T01–T06）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  PROTECTED_PORTS,
  startUpstream,
  startIsolatedServer,
  findFreePort,
  releasePort,
  readActiveSettings,
  readSafeActiveProxy,
  activateGeminiProvider,
  sendOnce,
  gemResponse,
  geminiAuthOf,
  httpRequest,
  httpPost,
  assertErrorEnvelope,
  assertNoSecretWindows,
  extractProviderList,
  extractCreatedProvider,
} from './lib.mjs';

const up = await startUpstream();
const up2 = await startUpstream();
const srv = await startIsolatedServer({ tag: 'lifecycle' });

after(async () => {
  await Promise.all([up.close(), up2.close(), srv.stop()]);
});

const okGemHandler = (_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'pong' }])));

test('T01 代理生命周期：type="gemini" 激活、CGUI_GEMINI_PROXY_PORT 与 GEMINI_PROXY_PORT 兼容、首选端口占用自动回落、未定义路径 404', async () => {
  const realKey = 'AIzaSy-T01-primary-SECRET987654321';
  const { id, switchJson, proxyPort, proxy } = await activateGeminiProvider(srv, {
    name: 'T01 Native Gemini',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: realKey,
    models: ['gemini-2.5-flash'],
  });
  assert.equal(proxyPort, srv.gmProxyPort, `应监听 CGUI_GEMINI_PROXY_PORT=${srv.gmProxyPort}，实际 ${proxyPort}`);
  assert.equal(switchJson.name, 'T01 Native Gemini');
  assert.equal(switchJson.model, 'gemini-2.5-flash');
  assert.ok(proxy.authToken.length > 0 && !proxy.authToken.includes(realKey), 'settings.json 的 ANTHROPIC_AUTH_TOKEN 须为非真实密钥占位串');

  const cur = await srv.api('GET', '/api/provider');
  assert.equal(cur.status, 200);
  assert.equal(cur.json?.protocol, 'gemini', `GET /api/provider 应返回 protocol="gemini"，实际 ${cur.text}`);
  assert.ok(typeof cur.json?.providerFp === 'string' && cur.json.providerFp.length > 0, '应返回非空 providerFp');
  assertNoSecretWindows(cur.text, realKey, 'GET /api/provider 不得泄露密钥');

  // 未定义路径与非法 HTTP 方法应返回 404
  const r404Path = await httpRequest(proxyPort, { method: 'GET', path: '/v1/unknown' });
  assert.equal(r404Path.status, 404, `未定义路径应返回 404，实际 ${r404Path.status}`);
  const r404Method = await httpRequest(proxyPort, { method: 'GET', path: '/v1/messages' });
  assert.equal(r404Method.status, 404, `GET /v1/messages 应返回 404，实际 ${r404Method.status}`);

  // 正常对话走通
  up.set(okGemHandler);
  const msg = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'ping' }] },
  });
  assert.equal(msg.status, 200, `非流式对话应返回 200，实际 ${msg.status}: ${msg.text}`);
  assert.equal(msg.json?.content?.[0]?.text, 'pong');

  // 兼容旧环境变量名 GEMINI_PROXY_PORT
  const srvCompat = await startIsolatedServer({ tag: 'env-compat', geminiPortEnvName: 'GEMINI_PROXY_PORT' });
  try {
    const act = await activateGeminiProvider(srvCompat, {
      name: 'T01 Compat Env',
      baseURL: `${up.baseURL}/v1beta`,
      apiKey: realKey,
      models: ['gemini-2.5-flash'],
    });
    assert.equal(act.proxyPort, srvCompat.gmProxyPort, `GEMINI_PROXY_PORT=${srvCompat.gmProxyPort} 应生效，实际 ${act.proxyPort}`);
  } finally {
    await srvCompat.stop();
  }

  // 首选端口已被占用时自动由 OS 分配空闲回环端口且仍可正常转发
  const busyPort = await findFreePort();
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(busyPort, '127.0.0.1', resolve);
  });
  let srvBusy = null;
  try {
    srvBusy = await startIsolatedServer({
      tag: 'port-busy',
      skipDefaultGeminiPort: true,
      extraEnv: { CGUI_GEMINI_PROXY_PORT: String(busyPort) },
    });
    const actBusy = await activateGeminiProvider(srvBusy, {
      name: 'T01 Busy Port Fallback',
      baseURL: `${up.baseURL}/v1beta`,
      apiKey: realKey,
      models: ['gemini-2.5-flash'],
      requireRange: false,
    });
    assert.notEqual(actBusy.proxyPort, busyPort, '首选端口被占用时必须自动切换到新的空闲端口');
    assert.ok(!PROTECTED_PORTS.has(actBusy.proxyPort), `回落端口不得命中受保护端口，实际 ${actBusy.proxyPort}`);
    up.set(okGemHandler);
    const rBusy = await httpPost(actBusy.proxyPort, {
      requireRange: false,
      body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(rBusy.status, 200, `占用回落后的动态端口应能正常服务，实际 ${rBusy.status}`);
  } finally {
    if (srvBusy) await srvBusy.stop();
    await new Promise((resolve) => blocker.close(() => resolve()));
    releasePort(busyPort);
  }
  assert.ok(id);
});

test('T02 受保护端口硬拒与回落、编辑即时生效及切走非 Gemini 或删除活跃 Provider 后立即 503 失效', async () => {
  // (a) 受保护端口（6677 / 8788）、等于当前 PORT 及非法值均须硬拒并回落（仅检查 settings.json，不向 8790 或受保护端口发请求）
  for (const [label, makeEnv] of [
    ['受保护端口 6677', () => ({ CGUI_GEMINI_PROXY_PORT: '6677' })],
    ['受保护端口 8788', () => ({ CGUI_GEMINI_PROXY_PORT: '8788' })],
    ['越界端口 99999', () => ({ CGUI_GEMINI_PROXY_PORT: '99999' })],
    ['非数字 abc', () => ({ CGUI_GEMINI_PROXY_PORT: 'abc' })],
    ['与服务 PORT 相同', (sPort) => ({ CGUI_GEMINI_PROXY_PORT: String(sPort) })],
  ]) {
    const sPort = await findFreePort();
    const srvGuard = await startIsolatedServer({
      tag: 'port-guard',
      skipDefaultGeminiPort: true,
      extraEnv: { PORT: String(sPort), ...makeEnv(sPort) },
    });
    try {
      const c = await srvGuard.api('POST', '/api/custom-providers', {
        name: `Guard ${label}`,
        type: 'gemini',
        baseURL: `${up.baseURL}/v1beta`,
        apiKey: 'AIzaSy-T02-guard-000111222333',
        models: ['gemini-2.5-flash'],
      });
      assert.equal(c.status, 200, `[${label}] 创建应成功，实际 ${c.status}: ${c.text}`);
      const id = extractCreatedProvider(c.json)?.id;
      const sw = await srvGuard.api('POST', '/api/provider/switch', { id });
      assert.equal(sw.status, 200, `[${label}] 切换应成功，实际 ${sw.status}: ${sw.text}`);
      const active = readActiveSettings(srvGuard.settingsPath);
      assert.equal(active.host, '127.0.0.1', `[${label}] 仅允许监听 127.0.0.1`);
      assert.notEqual(active.port, 6677, `[${label}] 严禁监听 6677`);
      assert.notEqual(active.port, 8788, `[${label}] 严禁监听 8788`);
      assert.notEqual(active.port, sPort, `[${label}] 严禁与当前服务 PORT 冲突`);
      assert.ok(active.port >= 1024 && active.port <= 65535, `[${label}] 回落端口应合法，实际 ${active.port}`);
      for (const forbidden of [6677, 6689, 6710, 8788, 8789, 8798, 8799]) {
        assert.notEqual(active.port, forbidden, `[${label}] 回落端口不得命中受保护集合 ${forbidden}`);
      }
    } finally {
      await srvGuard.stop();
      releasePort(sPort);
    }
  }

  // (b) 既有 OpenAI 代理的端口覆写同样硬拒 8790
  const srvOaGuard = await startIsolatedServer({
    tag: 'oa-guard-8790',
    extraEnv: { OPENAI_PROXY_PORT: '8790' },
  });
  try {
    const c = await srvOaGuard.api('POST', '/api/custom-providers', {
      name: 'OA Guard 8790',
      type: 'openai',
      baseURL: `${up.baseURL}/v1`,
      apiKey: 'sk-oa-guard-8790-000111222333',
      models: ['gpt-4o-mini'],
    });
    assert.equal(c.status, 200);
    const sw = await srvOaGuard.api('POST', '/api/provider/switch', { id: extractCreatedProvider(c.json)?.id });
    assert.equal(sw.status, 200);
    const active = readActiveSettings(srvOaGuard.settingsPath);
    assert.notEqual(active.port, 8790, 'OPENAI_PROXY_PORT=8790 必须被硬拒并回落');
  } finally {
    await srvOaGuard.stop();
  }

  // (c) 编辑当前活跃原生 Gemini Provider 即时生效 + 切走非 Gemini / 删除后立即 503 失效
  const k1 = 'AIzaSy-T02-key1-AAAA11112222';
  const k2 = 'AIzaSy-T02-key2-BBBB33334444';
  const { id: gemId, proxyPort } = await activateGeminiProvider(srv, {
    name: 'T02 Live Edit',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: k1,
    models: ['gemini-2.5-flash'],
  });
  const fpBefore = (await srv.api('GET', '/api/provider')).json?.providerFp;

  up2.set(okGemHandler);
  const put = await srv.api('PUT', `/api/custom-providers/${gemId}`, {
    name: 'T02 Live Edit',
    type: 'gemini',
    baseURL: `${up2.baseURL}/v1beta`,
    apiKey: k2,
    models: ['gemini-2.5-pro'],
    confirmEndpointChange: true,
  });
  assert.equal(put.status, 200, `编辑活跃原生 Gemini Provider 应成功，实际 ${put.status}: ${put.text}`);
  const fpAfter = (await srv.api('GET', '/api/provider')).json?.providerFp;
  assert.notEqual(fpAfter, fpBefore, '变更上游地址和密钥后 providerFp 必须变化');

  up.clear();
  up2.clear();
  const rEdited = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-pro', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'after edit' }] },
  });
  assert.equal(rEdited.status, 200);
  assert.equal(up.requests.length, 0, '编辑后不应再发往旧上游');
  assert.equal(up2.requests.length, 1, '编辑后应立即命中新上游');
  assert.equal(geminiAuthOf(up2.requests[0]).key, k2, '编辑后应立即使用新密钥');

  // 切换至 OpenAI Provider -> 原生 Gemini 代理端口立即返回 503
  const oaCreated = await srv.api('POST', '/api/custom-providers', {
    name: 'T02 Other OpenAI',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: 'sk-t02-openai-000111222333',
    models: ['gpt-4o-mini'],
  });
  assert.equal(oaCreated.status, 200);
  const swOa = await srv.api('POST', '/api/provider/switch', { id: extractCreatedProvider(oaCreated.json)?.id });
  assert.equal(swOa.status, 200);

  up2.clear();
  const r503Switched = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-pro', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'should 503' }] },
  });
  assertErrorEnvelope(r503Switched, { status: 503, errType: 'api_error' }, '切往非 Gemini 后原代理应 503');
  assert.equal(up2.requests.length, 0, '切走后严禁继续转发旧上游');

  // 切回 Gemini Provider 后再删除该活跃 Provider -> 同样立即 503
  assert.equal((await srv.api('POST', '/api/provider/switch', { id: gemId })).status, 200);
  const del = await srv.api('DELETE', `/api/custom-providers/${gemId}`);
  assert.equal(del.status, 200, `删除活跃原生 Gemini Provider 应成功，实际 ${del.status}`);

  up2.clear();
  const r503Deleted = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-pro', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'after delete' }] },
  });
  assertErrorEnvelope(r503Deleted, { status: 503, errType: 'api_error' }, '删除活跃 Gemini Provider 后应 503');
  assert.equal(up2.requests.length, 0, '删除后严禁继续使用已删凭证转发');
});

test('T03 [回归守卫] 存量 gemini(openai) 零破坏、非法 type 400、PUT 换源 409、0600 权限与拒读、禁用压缩偏好读写', async () => {
  // 1) GET /api/pricing 保留既有内置预设 id="gemini"
  const pricing = await srv.api('GET', '/api/pricing');
  assert.equal(pricing.status, 200);
  const oldGemini = (pricing.json?.providers || []).find((p) => p?.presetId === 'gemini');
  assert.ok(oldGemini, '存量内置预设 id="gemini" 在 /api/pricing 中不得丢失');
  assert.equal(oldGemini.billingProvider, 'google');

  // 2) 非法 type 返回 400
  for (const badType of ['vertex', 'google', '']) {
    const rBad = await srv.api('POST', '/api/custom-providers', {
      name: `Bad Type ${badType}`,
      type: badType,
      baseURL: `${up.baseURL}/v1`,
      apiKey: 'sk-bad-type-000111222333',
      models: ['m1'],
    });
    assert.equal(rBad.status, 400, `非法 type=${JSON.stringify(badType)} 应返回 400，实际 ${rBad.status}`);
  }

  // 3) 存量 openai 协议配置官方 Gemini OpenAI 兼容地址正常保存，且换源/协议降级保持 409
  const cOld = await srv.api('POST', '/api/custom-providers', {
    name: 'Legacy Gemini OpenAI',
    type: 'openai',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: 'sk-legacy-gem-000111222333',
    models: ['gemini-2.5-flash'],
  });
  assert.equal(cOld.status, 200, `存量 openai 协议配置应返回 200，实际 ${cOld.status}: ${cOld.text}`);
  const oldId = extractCreatedProvider(cOld.json)?.id;

  const rOrigin409 = await srv.api('PUT', `/api/custom-providers/${oldId}`, {
    name: 'Legacy Gemini OpenAI',
    type: 'openai',
    baseURL: 'https://other-host.example.invalid/v1',
    models: ['gemini-2.5-flash'],
  });
  assert.equal(rOrigin409.status, 409);
  assert.equal(rOrigin409.json?.code, 'ENDPOINT_CHANGE_KEYS_CONFIRM');
  assert.equal(rOrigin409.json?.protocolDowngrade, false);

  const rDown409 = await srv.api('PUT', `/api/custom-providers/${oldId}`, {
    name: 'Legacy Gemini OpenAI',
    type: 'openai',
    baseURL: 'http://generativelanguage.googleapis.com/v1beta/openai',
    models: ['gemini-2.5-flash'],
  });
  assert.equal(rDown409.status, 409);
  assert.equal(rDown409.json?.code, 'ENDPOINT_CHANGE_KEYS_CONFIRM');
  assert.equal(rDown409.json?.protocolDowngrade, true);

  // 4) POSIX 0600 权限与 /api/files/read 拒读凭据文件
  if (process.platform !== 'win32') {
    const mode = fs.statSync(srv.customProvidersPath).mode & 0o777;
    assert.equal(mode, 0o600, `custom-providers.json 权限应为 0600，实际 ${mode.toString(8)}`);
  }
  const rRead = await srv.api('GET', `/api/files/read?path=${encodeURIComponent(srv.customProvidersPath)}`);
  assert.ok(rRead.status >= 400 && rRead.status < 500, `通用文件接口须拒读 custom-providers.json，实际 ${rRead.status}`);
  assertNoSecretWindows(rRead.text, 'sk-legacy-gem-000111222333', '拒读响应不得泄露密钥');

  // 5) 禁用响应压缩偏好接口默认 false 且可开关切换
  const pref0 = await srv.api('GET', '/api/prefs/disable-response-compression');
  assert.equal(pref0.status, 200);
  assert.equal(pref0.json?.enabled, false);
  assert.equal((await srv.api('PUT', '/api/prefs/disable-response-compression', { enabled: true })).status, 200);
  assert.equal((await srv.api('GET', '/api/prefs/disable-response-compression')).json?.enabled, true);
  assert.equal((await srv.api('PUT', '/api/prefs/disable-response-compression', { enabled: false })).status, 200);
});

test('T04 新增内置预设 gemini-native 价目接入、type="gemini" 完整 CRUD 脱敏与敏感状态/索引文件拒读（含软链与大小写）', async () => {
  // 1) GET /api/pricing 必须同时保留 gemini 并新增 gemini-native
  const pricing = await srv.api('GET', '/api/pricing');
  assert.equal(pricing.status, 200);
  const providers = pricing.json?.providers || [];
  const gemNative = providers.find((p) => p?.presetId === 'gemini-native');
  assert.ok(gemNative, 'GET /api/pricing 应包含新增内置预设 presetId="gemini-native"');
  assert.equal(gemNative.billingProvider, 'google', 'gemini-native 应归属 google 计费源');
  assert.match(String(gemNative.sourceUrl || ''), /^https:\/\//, 'gemini-native 应绑定官方 https 定价来源');

  // 2) type="gemini" CRUD + 脱敏 + 409 换源确认
  const secretMain = 'AIzaSy-T04-main-SECRET12345678';
  const secretSub = 'AIzaSy-T04-sub-SECRET87654321';
  const { id, proxyPort } = await activateGeminiProvider(srv, {
    name: 'T04 Gemini CRUD',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: secretMain,
    apiKeys: [{ id: 'b1', key: secretSub, label: '备用', enabled: true }],
    models: ['gemini-2.5-flash'],
  });

  // 列表脱敏检查
  for (const ep of ['/api/custom-providers', '/api/providers']) {
    const r = await srv.api('GET', ep);
    assert.equal(r.status, 200);
    assertNoSecretWindows(r.text, secretMain, `${ep} 不得返回主密钥`);
    assertNoSecretWindows(r.text, secretSub, `${ep} 不得返回备用密钥`);
    const item = extractProviderList(r.json).find((x) => x?.id === id);
    assert.ok(item, `${ep} 应包含新建的 gemini provider`);
    assert.equal(item.type, 'gemini');
  }

  // PUT 换 Origin 保留密钥须触发 409
  const r409 = await srv.api('PUT', `/api/custom-providers/${id}`, {
    name: 'T04 Gemini CRUD',
    type: 'gemini',
    baseURL: `${up2.baseURL}/v1beta`,
    models: ['gemini-2.5-flash'],
  });
  assert.equal(r409.status, 409, `type="gemini" 换 Origin 应返回 409，实际 ${r409.status}: ${r409.text}`);
  assert.equal(r409.json?.code, 'ENDPOINT_CHANGE_KEYS_CONFIRM');

  // 发一次带 thoughtSignature 的对话，确保本地激活路由状态文件与签名索引文件均已落盘
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([
    { thought: true, text: '思考内容', thoughtSignature: 'sig-t04-secret-token' },
    { text: '正式回复' },
  ]))));
  const msg = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'hello' }] },
  });
  assert.equal(msg.status, 200);

  // 仅筛选 .claude-gui 下真实敏感落盘文件（凭据文件、含密钥/上游地址/签名的状态或索引文件、POSIX 0600 文件），避免误扫公开缓存
  const credBase = path.basename(srv.customProvidersPath).toLowerCase();
  const sensitiveMarkers = [secretMain, up.baseURL, 'sig-t04-secret-token'];
  const files = fs.readdirSync(srv.cguiDir).filter((f) => {
    if (!f.endsWith('.json')) return false;
    const full = path.join(srv.cguiDir, f);
    const st = fs.statSync(full);
    if (!st.isFile()) return false;
    if (f.toLowerCase() === credBase) return true;
    if (process.platform !== 'win32' && (st.mode & 0o777) === 0o600) return true;
    const content = fs.readFileSync(full, 'utf8');
    return sensitiveMarkers.some((m) => content.includes(m));
  });
  const hasCred = files.some((f) => f.toLowerCase() === credBase);
  const hasOtherSensitive = files.some((f) => f.toLowerCase() !== credBase);
  assert.ok(
    files.length >= 2 && hasCred && hasOtherSensitive,
    `隔离 .claude-gui 下应至少命中凭据文件与至少 1 个激活路由状态或签名索引文件，实际 ${JSON.stringify(files)}`,
  );
  for (const fname of files) {
    const full = path.join(srv.cguiDir, fname);
    const rDirect = await srv.api('GET', `/api/files/read?path=${encodeURIComponent(full)}`);
    assert.ok(rDirect.status >= 400 && rDirect.status < 500, `/api/files/read 必须拒读 ${fname}，实际 ${rDirect.status}`);
    assertNoSecretWindows(rDirect.text, secretMain, `拒读 ${fname} 不得泄露密钥`);

    // 大小写变体路径
    const upperPath = path.join(srv.cguiDir, fname.toUpperCase());
    const rUpper = await srv.api('GET', `/api/files/read?path=${encodeURIComponent(upperPath)}`);
    assert.ok(rUpper.status >= 400 && rUpper.status < 500, `/api/files/read 必须拒读大小写变体 ${fname.toUpperCase()}，实际 ${rUpper.status}`);

    // 软链接绕过尝试（仅捕获创建软链失败，避免吞掉拒读断言错误）
    const linkPath = path.join(srv.tmpDir, `link-${fname}`);
    let linked = false;
    try {
      fs.symlinkSync(full, linkPath);
      linked = true;
    } catch { /* 极少数无软链权限环境跳过 */ }
    if (linked) {
      const rLink = await srv.api('GET', `/api/files/read?path=${encodeURIComponent(linkPath)}`);
      assert.ok(rLink.status >= 400 && rLink.status < 500, `/api/files/read 必须拒读指向 ${fname} 的符号链接，实际 ${rLink.status}`);
    }
  }
});

test('T05 安全护栏：禁 ?key=/query/hash（400）、bareModel 路径穿越/非法字符拦截（400）、SSRF 与代理禁 3xx 重定向', async () => {
  const { id, proxyPort } = await activateGeminiProvider(srv, {
    name: 'T05 Sec Base',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T05-sec-000111222333',
    models: ['gemini-2.5-flash'],
  });

  // 1) baseURL 含 ?key= / 空 ? / #frag / 空 # -> CRUD / fetch-models / test 一律 400 且零上游请求
  up.clear();
  const badUrls = [
    `${up.baseURL}/v1beta?key=AIzaLeakKey123`,
    `${up.baseURL}/v1beta?`,
    `${up.baseURL}/v1beta#frag`,
    `${up.baseURL}/v1beta#`,
    `${up.baseURL}/v1beta?foo=bar#baz`,
  ];
  for (const badUrl of badUrls) {
    const rPost = await srv.api('POST', '/api/custom-providers', {
      name: 'BadQuery',
      type: 'gemini',
      baseURL: badUrl,
      apiKey: 'AIzaSy-T05-badurl-000111222333',
      models: ['gemini-2.5-flash'],
    });
    assert.equal(rPost.status, 400, `POST 含 query/hash (${badUrl}) 应返 400，实际 ${rPost.status}`);

    const rPut = await srv.api('PUT', `/api/custom-providers/${id}`, {
      name: 'T05 Sec Base',
      type: 'gemini',
      baseURL: badUrl,
      models: ['gemini-2.5-flash'],
      confirmEndpointChange: true,
    });
    assert.equal(rPut.status, 400, `PUT 含 query/hash (${badUrl}) 应返 400，实际 ${rPut.status}`);

    const rFetch = await srv.api('POST', '/api/custom-providers/fetch-models', {
      type: 'gemini',
      baseURL: badUrl,
      apiKey: 'AIzaSy-T05-badurl-000111222333',
    });
    assert.equal(rFetch.status, 400, `fetch-models 含 query/hash (${badUrl}) 应返 400，实际 ${rFetch.status}`);

    const rTest = await srv.api('POST', '/api/custom-providers/test', {
      type: 'gemini',
      baseURL: badUrl,
      apiKey: 'AIzaSy-T05-badurl-000111222333',
      model: 'gemini-2.5-flash',
    });
    assert.equal(rTest.status, 400, `test 含 query/hash (${badUrl}) 应返 400，实际 ${rTest.status}`);
  }
  assert.equal(up.requests.length, 0, '被拦截的 query/hash 地址绝不得向上游发起任何请求');

  // 2) SSRF 守卫拒绝云元数据与非回环私网
  for (const ssrfUrl of ['http://169.254.169.254/latest/meta-data', 'http://10.0.0.1:8080/v1beta']) {
    const rSsrf = await srv.api('POST', '/api/custom-providers', {
      name: 'SSRF',
      type: 'gemini',
      baseURL: ssrfUrl,
      apiKey: 'AIzaSy-T05-ssrf-000111222333',
      models: ['gemini-2.5-flash'],
    });
    assert.ok(rSsrf.status >= 400 && rSsrf.status < 500, `SSRF 地址 ${ssrfUrl} 应被拒，实际 ${rSsrf.status}`);
  }

  // 3) bareModel 路径穿越与非法字符拦截（覆盖 /v1/messages、/v1/messages/count_tokens 与 /api/custom-providers/test）
  up.clear();
  const badModels = [
    '../etc/passwd',
    'gemini/flash',
    'gemini\\flash',
    'gemini?key=1',
    'gemini#frag',
    'gemini%2fflash',
    'gemini flash',
    '-leading-dash',
    'a'.repeat(129),
    'models/',
  ];
  for (const badModel of badModels) {
    const rMsg = await httpPost(proxyPort, {
      body: { model: badModel, max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] },
    });
    assertErrorEnvelope(rMsg, {
      status: 400,
      errType: 'invalid_request_error',
      retry: 'false',
      category: 'bad_request',
    }, `messages 非法模型名 ${JSON.stringify(badModel)}`);

    const rCnt = await httpPost(proxyPort, {
      path: '/v1/messages/count_tokens',
      body: { model: badModel, messages: [{ role: 'user', content: 'hi' }] },
    });
    assertErrorEnvelope(rCnt, {
      status: 400,
      errType: 'invalid_request_error',
      retry: 'false',
      category: 'bad_request',
    }, `count_tokens 非法模型名 ${JSON.stringify(badModel)}`);

    const rTestBad = await srv.api('POST', '/api/custom-providers/test', {
      type: 'gemini',
      baseURL: `${up.baseURL}/v1beta`,
      apiKey: 'AIzaSy-T05-sec-000111222333',
      model: badModel,
    });
    assert.equal(rTestBad.status, 400, `test 非法模型名 ${JSON.stringify(badModel)} 应返 400，实际 ${rTestBad.status}`);
  }
  assert.equal(up.requests.length, 0, '非法模型名拦截时严禁向上游发起请求');

  // 4) 合法 models/ 前缀 + [1m] 后缀应正常剥离后转发
  up.set(okGemHandler);
  const rValidPrefixed = await httpPost(proxyPort, {
    body: { model: 'models/gemini-2.5-flash[1m]', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'ok' }] },
  });
  assert.equal(rValidPrefixed.status, 200);
  assert.equal(up.requests[0].url, '/v1beta/models/gemini-2.5-flash:generateContent');
  assert.equal(rValidPrefixed.json?.model, 'models/gemini-2.5-flash[1m]', '响应 model 字段应原样回填客户端请求模型名');

  // 5) 代理禁止自动跟随 3xx 重定向（不向跳转目标泄露密钥）
  up2.set(okGemHandler);
  up.set((_req, res) => sendOnce(res, 302, 'redirect', 'text/plain', { location: `${up2.baseURL}/v1beta/models/gemini-2.5-flash:generateContent` }));
  const rRedir = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'redir' }] },
  });
  assert.ok(rRedir.status >= 400, `上游返回 302 时代理不得视为成功，实际 ${rRedir.status}`);
  assert.equal(up2.requests.length, 0, '代理绝不得自动跟随 3xx 重定向到跳转目标');
});

test('T06 入站硬上限（32 MiB 总请求体、16 MiB 单内联、24 MiB 累计内联 -> 413）、非法 JSON（400）、空消息（400）与请求头安全白名单', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T06 Limits',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T06-lim-000111222333',
    models: ['gemini-2.5-flash'],
  });
  up.set(okGemHandler);

  // 1) 非法 JSON（/v1/messages 与 /v1/messages/count_tokens）-> 400 + invalid_request_error + x-should-retry: false
  for (const ep of ['/v1/messages', '/v1/messages/count_tokens']) {
    const rBadJson = await httpPost(proxyPort, { path: ep, body: '{"broken": ' });
    assertErrorEnvelope(rBadJson, {
      status: 400,
      errType: 'invalid_request_error',
      retry: 'false',
    }, `${ep} 非法 JSON`);
  }

  // 2) 空消息（空白过滤后无有效消息）-> /v1/messages 返回 400 bad_request 且零上游请求
  const rEmpty = await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-flash',
      max_tokens: 16,
      stream: false,
      messages: [{ role: 'user', content: [{ type: 'text', text: '   \n\t  ' }] }],
    },
  });
  assertErrorEnvelope(rEmpty, {
    status: 400,
    errType: 'invalid_request_error',
    retry: 'false',
    category: 'bad_request',
  }, '空白消息校验');
  assert.equal(up.requests.length, 0, '空白消息不得发起上游请求');

  // 3) 单块内联 base64 超 16 MiB（涵盖顶层图片块与 tool_result 内嵌图片，且涵盖 /v1/messages 与 /v1/messages/count_tokens）
  const over16M = 'A'.repeat(16 * 1024 * 1024 + 128);
  const topImgPayload = JSON.stringify({
    model: 'gemini-2.5-flash',
    max_tokens: 16,
    stream: false,
    messages: [{
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: over16M } }],
    }],
  });
  for (const ep of ['/v1/messages', '/v1/messages/count_tokens']) {
    const r16 = await httpPost(proxyPort, { path: ep, body: topImgPayload });
    assertErrorEnvelope(r16, { status: 413, errType: 'request_too_large', retry: 'false' }, `${ep} 单块超 16 MiB`);
  }

  const toolResultOver16 = JSON.stringify({
    model: 'gemini-2.5-flash',
    max_tokens: 16,
    stream: false,
    messages: [
      { role: 'user', content: '看图' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_img', name: 'snap', input: {} }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'tu_img',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: over16M } }],
        }],
      },
    ],
  });
  const rTr16 = await httpPost(proxyPort, { body: toolResultOver16 });
  assertErrorEnvelope(rTr16, { status: 413, errType: 'request_too_large', retry: 'false' }, 'tool_result 内嵌图片超 16 MiB');

  // 4) 累计内联 base64 超 24 MiB（两块各 13 MiB，单块均 <= 16 MiB，总请求体 < 32 MiB）
  const part13M = 'B'.repeat(13 * 1024 * 1024);
  const over24Payload = JSON.stringify({
    model: 'gemini-2.5-flash',
    max_tokens: 16,
    stream: false,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: part13M } },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: part13M } },
      ],
    }],
  });
  for (const ep of ['/v1/messages', '/v1/messages/count_tokens']) {
    const r24 = await httpPost(proxyPort, { path: ep, body: over24Payload });
    assertErrorEnvelope(r24, { status: 413, errType: 'request_too_large', retry: 'false' }, `${ep} 累计超 24 MiB`);
  }

  // 5) 总请求体超 32 MiB（33,554,432 字节）-> 413（/v1/messages 与 /v1/messages/count_tokens）
  const over32M = Buffer.concat([
    Buffer.from('{"model":"gemini-2.5-flash","max_tokens":16,"messages":[{"role":"user","content":"'),
    Buffer.alloc(32 * 1024 * 1024 + 4096, 0x78),
    Buffer.from('"}]}'),
  ]);
  for (const ep of ['/v1/messages', '/v1/messages/count_tokens']) {
    const r32 = await httpPost(proxyPort, { path: ep, body: over32M, timeoutMs: 25_000 });
    assertErrorEnvelope(r32, { status: 413, errType: 'request_too_large', retry: 'false' }, `${ep} 请求体超 32 MiB`);
  }
  assert.equal(up.requests.length, 0, '全部 400/413 入站拦截均不得发起上游请求');

  // 6) 请求头安全白名单：严禁透传客户端占位鉴权头、anthropic-* 或自定义头
  const rHdr = await httpPost(proxyPort, {
    headers: {
      'x-api-key': 'client-secret-must-not-leak',
      authorization: 'Bearer client-bearer-must-not-leak',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'interleaved-thinking-2025-05-14',
      'x-custom-client-header': 'should-be-stripped',
    },
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hdr' }] },
  });
  assert.equal(rHdr.status, 200);
  assert.equal(up.requests.length, 1);
  const sentHdrs = up.requests[0].headers;
  assert.equal(sentHdrs['x-api-key'], undefined, '严禁透传客户端 x-api-key');
  assert.equal(sentHdrs.authorization, undefined, '首试发往上游不得透传客户端 Authorization');
  assert.equal(sentHdrs['anthropic-version'], undefined, '严禁透传 anthropic-version');
  assert.equal(sentHdrs['anthropic-beta'], undefined, '严禁透传 anthropic-beta');
  assert.equal(sentHdrs['x-custom-client-header'], undefined, '严禁透传客户端自定义头');
  assert.equal(sentHdrs['x-goog-api-key'], 'AIzaSy-T06-lim-000111222333');
  assert.equal(geminiAuthOf(up.requests[0]).hasQueryKey, false, '严禁在 URL 中拼接 ?key=');
});
