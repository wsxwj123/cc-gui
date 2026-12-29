// r353-weather-quotas-and-fast-pages 纯黑盒 API 验收（T01–T20，共 20 条）
// 严格依据 .devflow/BRIEF-r353.md 与 .devflow/INTERFACE-r353.md（R6 终审封板版），零内部模块导入、零内部层 Mock。
// 覆盖 4 大模块与 6 类场景：M1 首页实时天气（T01–T04）、M2 70 家 Provider 额度（T05–T09）、
// M3 页面提速与安全门禁（T10–T14）、M4 生图协议与安全守卫（T15–T20）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  startIsolatedServer,
  startLocalMockHttp,
  httpRaw,
  tunnelHeaders,
  openLocalWs,
  assertNoSecrets,
  assertSanitizedError,
  recordPid,
  sleep,
  VALID_PNG_BYTES,
  VALID_PNG_B64,
  VALID_JPEG_BYTES,
  VALID_JPEG_B64,
  FAKE_SVG_B64,
} from './helpers/harness.mjs';

const ALLOWED_WEATHER_ENUMS = new Set(['clear', 'cloudy', 'rain', 'snow', 'fog', 'wind']);
const ALLOWED_WEATHER_KEYS = new Set(['ok', 'mode', 'source', 'weather', 'cached', 'updatedAt', 'fallback']);

const SECRET_ENV_VAL = 'R353_SECRET_ENV_VALUE_9012';
const SECRET_MCP_ENV = 'R353_MCP_SECRET_ENV_7890';
const SECRET_MCP_HDR = 'Bearer R353_MCP_SECRET_HDR_6543';
const SECRET_PROVIDER_KEY = 'sk-r353-provider-secret-key-432100';
const SECRET_QUOTA_KEY = 'qk-r353-quota-secret-key-987654';
const SECRET_IMG_KEY = 'sk-r353-image-secret-key-556677';
const TEST_MCP_NAME = 'r353-sec-mcp';

function assertNoGeoOrCityLeak(text, cityName, label, { allowEmptyCityKey = false } = {}) {
  const raw = String(text || '');
  if (cityName) {
    assert.equal(raw.toLowerCase().includes(cityName.toLowerCase()), false, `${label}: 严禁泄露明文城市名 ${cityName}`);
  }
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { /* 纯文本日志 */ }
  if (parsed && typeof parsed === 'object') {
    const walk = (node, prefix = '') => {
      if (!node || typeof node !== 'object') return;
      for (const [k, v] of Object.entries(node)) {
        if (allowEmptyCityKey && k === 'city' && v === '') continue;
        assert.equal(
          /^(lat|lon|lng|latitude|longitude|coord|coordinates|city|country|region|timezone|ip|publicIp|url)$/i.test(k),
          false,
          `${label}: 严禁返回隐私字段 ${prefix}${k}`,
        );
        if (v && typeof v === 'object') walk(v, `${prefix}${k}.`);
      }
    };
    walk(parsed);
  }
}

function assertWeatherWhitelistShape(res, label) {
  assert.equal(res.status, 200, `${label}: GET /api/home-weather 须恒返 200，实际 ${res.status}: ${res.text}`);
  assert.match(String(res.headers.get?.('cache-control') || res.headers['cache-control'] || ''), /no-store/i, `${label}: 须含 Cache-Control: no-store`);
  assert.match(String(res.headers.get?.('x-content-type-options') || res.headers['x-content-type-options'] || ''), /nosniff/i, `${label}: 须含 X-Content-Type-Options: nosniff`);
  assert.ok(res.json && typeof res.json === 'object', `${label}: 响应须为 JSON 对象`);
  for (const k of Object.keys(res.json)) {
    assert.ok(ALLOWED_WEATHER_KEYS.has(k), `${label}: 出现未在白名单内的字段 "${k}": ${res.text}`);
  }
  assert.equal(res.json.ok, true, `${label}: ok 恒为 true`);
  assert.ok(['live', 'offline'].includes(res.json.mode), `${label}: mode 非法: ${res.json.mode}`);
  assert.ok(['city', 'auto', 'offline'].includes(res.json.source), `${label}: source 非法: ${res.json.source}`);
  assert.ok(ALLOWED_WEATHER_ENUMS.has(res.json.weather), `${label}: weather 不在 6 枚举内: ${res.json.weather}`);
}

const srv = await startIsolatedServer({
  tag: 'api-main',
  enableFakeCloudflared: true,
  initialSettings: {
    model: 'claude-sonnet-4-6',
    env: { R353_SECRET_ENV: SECRET_ENV_VAL },
  },
  initialMcpServers: {
    [TEST_MCP_NAME]: {
      type: 'http',
      url: 'http://127.0.0.1:6769/mcp',
      env: { MCP_API_SECRET: SECRET_MCP_ENV },
      headers: { Authorization: SECRET_MCP_HDR },
    },
  },
});

const createdProviderIds = {};
const createdImageProviders = [];

after(async () => {
  await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  await srv.stop();
});

// =============================================================================
// M1：首页实时天气默认开启 + 自动粗定位（T01–T04）
// =============================================================================

test('T01 [M1-正常与默认契约] GET /api/prefs/home-weather 默认 enabled=true、PUT 规范化与 WS 脱敏广播、损坏自愈默认开启', async () => {
  const p0 = await srv.api('GET', '/api/prefs/home-weather');
  assert.equal(p0.status, 200, `默认 GET /api/prefs/home-weather 须返 200，实际 ${p0.status}: ${p0.text}`);
  assert.match(String(p0.headers.get('cache-control') || ''), /no-store/i);
  assert.match(String(p0.headers.get('cache-control') || ''), /no-cache/i);
  assert.match(String(p0.headers.get('pragma') || ''), /no-cache/i);
  assert.equal(p0.json?.enabled, true, '全新隔离实例默认 enabled 必须为 true');
  assert.equal(p0.json?.city, '', '全新隔离实例默认 city 必须为空串');

  // 建立本机 WS 监听脱敏偏好变更广播
  const ws = await openLocalWs(srv.port);
  try {
    const pTrim = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: '  Hangzhou  ' });
    assert.equal(pTrim.status, 200, `合法城市 PUT 须返 200，实际 ${pTrim.status}: ${pTrim.text}`);
    assert.equal(pTrim.json?.ok, true);
    assert.equal(pTrim.json?.enabled, true);
    assert.equal(pTrim.json?.city, 'Hangzhou', '首尾空白须自动 trim');

    const ev = await ws.waitForMessage((m) => m?.type === 'home-weather-prefs', 6_000);
    assert.equal(ev.enabled, true);
    assert.equal(ev.cityMasked, true, '手填城市广播事件须标 cityMasked: true');
    assertNoGeoOrCityLeak(JSON.stringify(ev), 'Hangzhou', 'WS home-weather-prefs 广播');

    // 纯空白（含水平制表符 0x09）归为空串 ""
    const pBlank = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: ' \t  \t ' });
    assert.equal(pBlank.status, 200, `纯空白含 \\t 须归为空串，实际 ${pBlank.status}: ${pBlank.text}`);
    assert.equal(pBlank.json?.city, '');

    // 恰好 40 字符合法放行
    const city40 = '杭'.repeat(40);
    const p40 = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: city40 });
    assert.equal(p40.status, 200, `40 字符城市边界须放行，实际 ${p40.status}: ${p40.text}`);
    assert.equal(p40.json?.city, city40);
  } finally {
    ws.close();
  }

  // 偏好文件写坏自愈：重启后默认 enabled: true, city: ""
  fs.writeFileSync(srv.prefsPath, '{corrupted_json_r353_weather', 'utf8');
  await srv.restart();
  const healed = await srv.api('GET', '/api/prefs/home-weather');
  assert.equal(healed.status, 200, `损坏 prefs.json 后 GET 须自愈返 200，实际 ${healed.status}: ${healed.text}`);
  assert.equal(healed.json?.enabled, true, '损坏自愈默认 enabled 必须为 true');
  assert.equal(healed.json?.city, '', '损坏自愈默认 city 必须为空串');
});

test('T02 [M1-非法输入 400 校验] PUT /api/prefs/home-weather 严拒非对象、非布尔、控制字符含 \\t 与超 40 字，且不破坏既有偏好', async () => {
  const seed = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: 'Nanjing' });
  assert.equal(seed.status, 200);

  const badCases = [
    ['JSON null', 'null'],
    ['JSON 数组', '[]'],
    ['JSON 字符串', '"Nanjing"'],
    ['enabled 为字符串', { enabled: 'true', city: 'Nanjing' }],
    ['enabled 为数字', { enabled: 1, city: 'Nanjing' }],
    ['city 为数字', { enabled: true, city: 12345 }],
    ['city 为 null', { enabled: true, city: null }],
    ['city 含 NUL (0x00)', { enabled: true, city: 'Nan\u0000jing' }],
    ['city 含 BEL (0x07)', { enabled: true, city: 'Nan\u0007jing' }],
    ['city 含换行 LF (0x0A)', { enabled: true, city: 'Nanjing\nEvil' }],
    ['city 含回车 CR (0x0D)', { enabled: true, city: 'Nan\rjing' }],
    ['city 含 DEL (0x7F)', { enabled: true, city: 'Nan\u007fjing' }],
    ['city 去除首尾空白后含内部 \\t (0x09)', { enabled: true, city: '  Nan\tjing  ' }],
    ['city 去空白后超过 40 字符', { enabled: true, city: '苏'.repeat(41) }],
  ];

  for (const [label, body] of badCases) {
    const r = await srv.api('PUT', '/api/prefs/home-weather', body);
    assert.equal(r.status, 400, `非法天气偏好 (${label}) 必须返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.ok, false, `非法天气偏好 (${label}) ok 须为 false`);
    assert.equal(r.json?.code, 'INVALID_INPUT', `非法天气偏好 (${label}) code 须为 INVALID_INPUT，实际 ${r.text}`);
    assert.ok(typeof r.json?.error === 'string' && r.json.error.trim().length > 0, `(${label}) 须附可读中文 error`);
    assertSanitizedError(r, srv.home, `PUT /api/prefs/home-weather (${label})`);
  }

  const after = await srv.api('GET', '/api/prefs/home-weather');
  assert.equal(after.status, 200);
  assert.equal(after.json?.enabled, true);
  assert.equal(after.json?.city, 'Nanjing', '非法请求被拒后原合法城市偏好不得被破坏');
});

test('T03 [M1-关闭态零外联与本机自动/手填响应白名单] 忽略查询参数、关闭直返晴天、并发自动/手填超时上限与零隐私日志泄露', async () => {
  // 1) 关闭态：零外联，严格忽略所有查询参数
  const offPut = await srv.api('PUT', '/api/prefs/home-weather', { enabled: false, city: 'Hangzhou' });
  assert.equal(offPut.status, 200);

  const t0 = Date.now();
  const wOff = await srv.api('GET', '/api/home-weather?city=Tokyo&lat=35.68&lon=139.76');
  const dtOff = Date.now() - t0;
  assertWeatherWhitelistShape(wOff, '关闭态 GET /api/home-weather');
  assert.equal(wOff.json.mode, 'offline');
  assert.equal(wOff.json.source, 'offline');
  assert.equal(wOff.json.weather, 'clear');
  assert.notEqual(wOff.json.fallback, true, '显式关闭态不得置 fallback: true');
  assert.ok(dtOff < 1000, `关闭态应零外联极速返回，实测 ${dtOff}ms`);
  assertNoGeoOrCityLeak(wOff.text, 'Tokyo', '关闭态响应(忽略query)');
  assertNoGeoOrCityLeak(wOff.text, 'Hangzhou', '关闭态响应(隐去已存城市)');

  // 2) 开启自动定位态（city: ""）：并发请求合并，总耗时受 4000ms 上限约束且字段严格合白名单
  assert.equal((await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: '' })).status, 200);
  const tAuto = Date.now();
  const autoRes = await Promise.all([
    srv.api('GET', '/api/home-weather?city=QueryIgnoredA', undefined, { timeoutMs: 8_000 }),
    srv.api('GET', '/api/home-weather?city=QueryIgnoredB', undefined, { timeoutMs: 8_000 }),
    srv.api('GET', '/api/home-weather?city=QueryIgnoredC', undefined, { timeoutMs: 8_000 }),
  ]);
  const dtAuto = Date.now() - tAuto;
  assert.ok(dtAuto < 6_500, `自动定位整轮共享 4000ms 总超时上限，并发实测耗时 ${dtAuto}ms`);
  for (const r of autoRes) {
    assertWeatherWhitelistShape(r, '自动定位并发 GET /api/home-weather');
    assertNoGeoOrCityLeak(r.text, 'QueryIgnoredA', '自动定位响应');
    if (r.json.mode === 'live') {
      assert.equal(r.json.source, 'auto', '自动定位成功 source 须为 auto');
      assert.equal(typeof r.json.updatedAt, 'number');
    } else {
      assert.equal(r.json.source, 'offline');
      assert.equal(r.json.weather, 'clear');
      assert.equal(r.json.fallback, true, '本机网络/上游失败静默降级须置 fallback: true');
    }
  }

  // 3) 开启手填城市态：验证无明文城市与经纬度泄露（含服务端日志）
  const UNIQUE_CITY = 'R353NoLeakCityX';
  assert.equal((await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: UNIQUE_CITY })).status, 200);
  const wCity = await srv.api('GET', '/api/home-weather', undefined, { timeoutMs: 8_000 });
  assertWeatherWhitelistShape(wCity, '手填城市 GET /api/home-weather');
  assertNoGeoOrCityLeak(wCity.text, UNIQUE_CITY, '手填城市响应');

  const logText = srv.readServerLog();
  assert.equal(logText.includes(UNIQUE_CITY), false, '服务端运行日志严禁输出明文城市名');
  assert.equal(logText.includes('QueryIgnoredA'), false, '服务端运行日志严禁输出查询参数城市名');
});

test('T04 [M1-公网受限态与跨站隔离] standard 隐去城市且冷未命中零外联、关闭优先受限、跨站 403、readonly-approve 全拒 403', async () => {
  const SECRET_CITY = 'HangzhouR353';
  assert.equal((await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: SECRET_CITY })).status, 200);

  const std = await srv.startTunnelAndLogin('standard', 'r353-t04-std', 'R353!Weather#2026', '203.0.113.41');
  try {
    // 1) standard GET /api/prefs/home-weather 隐去明文城市并置 cityMasked: true
    const pref = await httpRaw(srv.port, { method: 'GET', path: '/api/prefs/home-weather', headers: std.headers() });
    assert.equal(pref.status, 200, `standard GET /api/prefs/home-weather 须返 200，实际 ${pref.status}: ${pref.text}`);
    assert.equal(pref.json?.enabled, true);
    assert.equal(pref.json?.city, '', '公网受限态 city 恒为空串');
    assert.equal(pref.json?.cityMasked, true, '已配置城市在受限态须返回 cityMasked: true');
    assertNoGeoOrCityLeak(pref.text, SECRET_CITY, 'standard GET /api/prefs/home-weather', { allowEmptyCityKey: true });

    // 2) standard PUT 返 403 TUNNEL_SCOPE_RESTRICTED；跨站返 403
    const putBlocked = await httpRaw(srv.port, {
      method: 'PUT',
      path: '/api/prefs/home-weather',
      headers: std.headers({ 'Content-Type': 'application/json' }),
      body: { enabled: false, city: '' },
    });
    assert.equal(putBlocked.status, 403);
    assert.equal(putBlocked.json?.code, 'TUNNEL_SCOPE_RESTRICTED');

    const csrfOrigin = await httpRaw(srv.port, {
      method: 'PUT',
      path: '/api/prefs/home-weather',
      headers: tunnelHeaders(std.hostname, { cfIp: std.cfIp, cookie: std.cookie, origin: 'https://evil.invalid' }),
      body: { enabled: false, city: '' },
    });
    assert.equal(csrfOrigin.status, 403);
    assert.equal(csrfOrigin.json?.error, 'Cross-origin request blocked by cc-gui');

    // 3) 冷未命中（因前面刚 PUT 变更清空全部槽位缓存）-> 受限态零宿主机外联直返离线晴天且不置 fallback: true
    const t0 = Date.now();
    const wCold = await httpRaw(srv.port, { method: 'GET', path: '/api/home-weather', headers: std.headers() });
    const dt = Date.now() - t0;
    assertWeatherWhitelistShape(wCold, 'standard 冷未命中 GET /api/home-weather');
    assert.equal(wCold.json.mode, 'offline', '受限态冷未命中严禁外联，必须直返 offline');
    assert.equal(wCold.json.source, 'offline');
    assert.equal(wCold.json.weather, 'clear');
    assert.notEqual(wCold.json.fallback, true, '受限态冷未命中直返离线晴天不得置 fallback: true');
    assert.ok(dt < 1000, `受限态冷未命中应零外联极速返回，实测 ${dt}ms`);

    // 4) 关闭态优先于受限态
    assert.equal((await srv.api('PUT', '/api/prefs/home-weather', { enabled: false, city: '' })).status, 200);
    const wClosed = await httpRaw(srv.port, { method: 'GET', path: '/api/home-weather', headers: std.headers() });
    assertWeatherWhitelistShape(wClosed, 'standard 关闭态 GET /api/home-weather');
    assert.equal(wClosed.json.mode, 'offline');
    assert.equal(wClosed.json.weather, 'clear');
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }

  // 5) readonly-approve 档读写均返 403 TUNNEL_SCOPE_RESTRICTED
  const ro = await srv.startTunnelAndLogin('readonly-approve', 'r353-t04-ro', 'R353!Weather#2026', '203.0.113.42');
  try {
    for (const [m, p, b] of [
      ['GET', '/api/prefs/home-weather', undefined],
      ['GET', '/api/home-weather', undefined],
      ['PUT', '/api/prefs/home-weather', { enabled: true, city: '' }],
    ]) {
      const r = await httpRaw(srv.port, { method: m, path: p, headers: ro.headers(), body: b });
      assert.equal(r.status, 403, `readonly-approve ${m} ${p} 须返 403，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
    }
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: '' }).catch(() => {});
  }
});

// =============================================================================
// M2：70 家内置 Provider 额度补齐与用量刷新（T05–T09）
// =============================================================================

test('T05 [M2-Provider 分类与 /api/custom-providers 元数据扩展] 5 大分类精准标注 quotaCategory/consoleUrl 且零明文密钥', async () => {
  const specs = [
    // local（本机回环模型）
    { key: 'ollamaLocal', name: 'R353 Ollama Local', type: 'openai', baseURL: 'http://127.0.0.1:11434/v1', wantCategory: 'local', wantConsole: null },
    { key: 'lmstudioLocal', name: 'R353 LMStudio Local', type: 'openai', baseURL: 'http://localhost:1234/v1', wantCategory: 'local', wantConsole: null },
    // console-only（官方控制台专属）
    { key: 'anthropicOfficial', name: 'R353 Anthropic Official', type: 'anthropic', baseURL: 'https://api.anthropic.com', wantCategory: 'console-only', wantConsolePrefix: 'https://' },
    { key: 'ai302', name: 'R353 302AI', type: 'openai', baseURL: 'https://api.302.ai/v1', wantCategory: 'console-only', wantConsoleExact: 'https://302.ai/' },
    { key: 'geminiOfficial', name: 'R353 Google Gemini', type: 'gemini', baseURL: 'https://generativelanguage.googleapis.com', wantCategory: 'console-only', wantConsolePrefix: 'https://' },
    { key: 'xaiOfficial', name: 'R353 xAI Grok', type: 'openai', baseURL: 'https://api.x.ai/v1', wantCategory: 'console-only', wantConsolePrefix: 'https://' },
    // live（真实公开 REST 探针，含新增 StepFun/Poe/Hyperbolic/AiHubMix/Yunwu）
    { key: 'stepfun', name: 'R353 StepFun', type: 'openai', baseURL: 'https://api.stepfun.com/v1', wantCategory: 'live' },
    { key: 'poe', name: 'R353 Poe', type: 'openai', baseURL: 'https://api.poe.com/v1', wantCategory: 'live' },
    { key: 'hyperbolic', name: 'R353 Hyperbolic', type: 'openai', baseURL: 'https://api.hyperbolic.xyz/v1', wantCategory: 'live' },
    { key: 'aihubmixQuotaKeyOnly', name: 'R353 AiHubMix Anth', type: 'anthropic', baseURL: 'https://aihubmix.com', quotaKey: SECRET_QUOTA_KEY, wantCategory: 'live' },
    { key: 'yunwu', name: 'R353 Yunwu', type: 'openai', baseURL: 'https://yunwu.ai/v1', wantCategory: 'live' },
    // relay（非官方域名、非默认端口、带 userinfo、远程非回环 Ollama 均隔离为 relay）
    { key: 'thirdPartyRelay', name: 'R353 Generic Relay', type: 'openai', baseURL: 'https://my-relay.example.invalid/v1', wantCategory: 'relay', wantConsole: null },
    { key: 'nonDefaultPort', name: 'R353 DeepSeek NonDefaultPort', type: 'openai', baseURL: 'https://api.deepseek.com:8443/v1', wantCategory: 'relay', wantConsole: null },
    { key: 'withUserinfo', name: 'R353 DeepSeek Userinfo', type: 'openai', baseURL: 'https://user:pass@api.deepseek.com/v1', wantCategory: 'relay', wantConsole: null },
    { key: 'remoteOllama', name: 'R353 Remote Ollama', type: 'openai', baseURL: 'https://remote-ollama.example.invalid:11434/v1', wantCategory: 'relay', wantConsole: null },
    // custom（仅配置 quotaURL 归 custom）
    { key: 'customQuota', name: 'R353 Custom Quota', type: 'openai', baseURL: 'https://api.deepseek.com', quotaURL: 'https://quota.example.invalid/balance', wantCategory: 'custom' },
  ];

  for (const s of specs) {
    const body = {
      name: s.name,
      type: s.type,
      baseURL: s.baseURL,
      apiKey: SECRET_PROVIDER_KEY,
      models: ['r353-m1'],
      ...(s.quotaKey ? { quotaKey: s.quotaKey } : {}),
      ...(s.quotaURL ? { quotaURL: s.quotaURL } : {}),
    };
    const r = await srv.api('POST', '/api/custom-providers', body);
    assert.equal(r.status, 200, `创建 Provider ${s.key} 须返 200，实际 ${r.status}: ${r.text}`);
    const id = r.json?.provider?.id || r.json?.id;
    assert.ok(id, `创建 ${s.key} 须返回 id: ${r.text}`);
    createdProviderIds[s.key] = id;
  }

  const listRes = await srv.api('GET', '/api/custom-providers');
  assert.equal(listRes.status, 200);
  assertNoSecrets(listRes.text, [SECRET_PROVIDER_KEY, SECRET_QUOTA_KEY], 'GET /api/custom-providers');

  const rows = Array.isArray(listRes.json) ? listRes.json : (listRes.json?.providers || listRes.json?.customProviders || []);
  const byId = new Map(rows.map((x) => [x.id, x]));

  for (const s of specs) {
    const item = byId.get(createdProviderIds[s.key]);
    assert.ok(item, `GET /api/custom-providers 缺少 ${s.key}`);
    assert.equal(item.quotaCategory, s.wantCategory, `${s.key} (${s.baseURL}) quotaCategory 须为 "${s.wantCategory}"，实际 "${item.quotaCategory}"`);
    if (s.wantConsole === null) {
      assert.equal(item.consoleUrl ?? null, null, `${s.key} consoleUrl 须为 null，实际 ${item.consoleUrl}`);
    }
    if (s.wantConsoleExact) {
      assert.equal(item.consoleUrl, s.wantConsoleExact, `${s.key} consoleUrl 须精确为 ${s.wantConsoleExact}，实际 ${item.consoleUrl}`);
    }
    if (s.wantConsolePrefix) {
      assert.ok(typeof item.consoleUrl === 'string' && item.consoleUrl.startsWith(s.wantConsolePrefix), `${s.key} consoleUrl 须为 https:// 链接，实际 ${item.consoleUrl}`);
    }
  }
});

test('T06 [M2-零外联类别与 ?providerId= 隔离查询] local/console-only 极速零外联、未知 ID 404 PROVIDER_NOT_FOUND、非法形态 400 INVALID_INPUT', async () => {
  // 1) 本机回环 local（Ollama / LM Studio）：零外联返 200 + category: "local"
  for (const key of ['ollamaLocal', 'lmstudioLocal']) {
    const t0 = Date.now();
    const r = await srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(createdProviderIds[key])}`);
    assert.equal(r.status, 200, `${key} 额度查询须返 200，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.category, 'local', `${key} 须归 category: "local"，实际 ${r.text}`);
    assert.ok(Date.now() - t0 < 1000, `${key} 本地模型不得发公网请求`);
    assertNoSecrets(r.text, [SECRET_PROVIDER_KEY], `GET /api/provider-quota (${key})`);
  }

  // 2) 官方控制台专属 console-only（302.AI / Anthropic）：零外联返 200 + category: "console-only" + consoleUrl
  const r302 = await srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(createdProviderIds.ai302)}`);
  assert.equal(r302.status, 200);
  assert.equal(r302.json?.category, 'console-only', `302.AI 须归 console-only，实际 ${r302.text}`);
  assert.equal(r302.json?.consoleUrl, 'https://302.ai/', `302.AI consoleUrl 须为 https://302.ai/，实际 ${r302.text}`);

  const rAnth = await srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(createdProviderIds.anthropicOfficial)}`);
  assert.equal(rAnth.status, 200);
  assert.equal(rAnth.json?.category, 'console-only');
  assert.ok(typeof rAnth.json?.consoleUrl === 'string' && rAnth.json.consoleUrl.startsWith('https://'));

  // 3) 未知 providerId -> 404 PROVIDER_NOT_FOUND
  const r404 = await srv.api('GET', '/api/provider-quota?providerId=nonexistent-r353-provider-id');
  assert.equal(r404.status, 404, `未知 providerId 须返 404，实际 ${r404.status}: ${r404.text}`);
  assert.equal(r404.json?.ok, false);
  assert.equal(r404.json?.code, 'PROVIDER_NOT_FOUND');

  // 4) 非法形态 providerId（数组形态 & 含控制字符）-> 400 INVALID_INPUT
  const badQueries = [
    '/api/provider-quota?providerId=id1&providerId=id2',
    '/api/provider-quota?providerId=bad%00id',
    `/api/provider-quota?providerId=${'a'.repeat(200)}`,
  ];
  for (const q of badQueries) {
    const r400 = await srv.api('GET', q);
    assert.equal(r400.status, 400, `非法形态 ${q} 须返 400，实际 ${r400.status}: ${r400.text}`);
    assert.equal(r400.json?.code, 'INVALID_INPUT', `非法形态 ${q} code 须为 INVALID_INPUT，实际 ${r400.text}`);
  }
});

test('T07 [M2-SSRF 内网阻断与密钥零泄露] quotaURL 指向回环/云元数据/私网及非本地回环 baseURL 全返 blocked 且本地 Mock 0 请求', async () => {
  const mock = await startLocalMockHttp((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ balance: 999 }));
  });
  try {
    // 1) 回环本地 Mock 端口（quotaURL 与非本地模型 baseURL）：保存 200 后出站 SSRF 校验必返 reason: "blocked" 且 Mock 收到 0 请求
    const loopbackCases = [
      { name: 'R353 SSRF Loopback QuotaURL', baseURL: 'https://api.deepseek.com', quotaURL: `${mock.base}/quota` },
      { name: 'R353 SSRF NonLocal Loopback BaseURL', baseURL: `${mock.base}/v1` },
    ];
    for (const c of loopbackCases) {
      const created = await srv.api('POST', '/api/custom-providers', {
        name: c.name,
        type: 'openai',
        baseURL: c.baseURL,
        apiKey: SECRET_PROVIDER_KEY,
        models: ['m1'],
        ...(c.quotaURL ? { quotaURL: c.quotaURL } : {}),
      });
      assert.equal(created.status, 200, `创建 ${c.name} 须返 200，实际 ${created.status}: ${created.text}`);
      const id = created.json?.provider?.id || created.json?.id;
      const r = await srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(id)}`);
      assert.equal(r.status, 200, `${c.name} 须返 200，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.ok, false, `${c.name} ok 须为 false，实际 ${r.text}`);
      assert.equal(r.json?.reason, 'blocked', `${c.name} SSRF 须返 reason: "blocked"，实际 ${r.text}`);
      assertNoSecrets(r.text, [SECRET_PROVIDER_KEY], c.name);
      await srv.api('DELETE', `/api/custom-providers/${encodeURIComponent(id)}`);
    }

    // 2) 云元数据与私网地址：入口保存拒返 400 或出站探针返 200 reason: "blocked"（均不得放行探测）
    const privateNetCases = [
      { name: 'R353 SSRF Metadata QuotaURL', baseURL: 'https://api.deepseek.com', quotaURL: 'https://169.254.169.254/latest/meta-data' },
      { name: 'R353 SSRF Private10 QuotaURL', baseURL: 'https://api.deepseek.com', quotaURL: 'https://10.0.0.1/quota' },
    ];
    for (const c of privateNetCases) {
      const created = await srv.api('POST', '/api/custom-providers', {
        name: c.name,
        type: 'openai',
        baseURL: c.baseURL,
        apiKey: SECRET_PROVIDER_KEY,
        models: ['m1'],
        quotaURL: c.quotaURL,
      });
      if (created.status === 400) continue;
      assert.equal(created.status, 200, `${c.name} 保存非 400 即须为 200，实际 ${created.status}: ${created.text}`);
      const id = created.json?.provider?.id || created.json?.id;
      const r = await srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(id)}`);
      assert.equal(r.status, 200);
      assert.equal(r.json?.ok, false);
      assert.equal(r.json?.reason, 'blocked', `${c.name} SSRF 须返 reason: "blocked"，实际 ${r.text}`);
      assertNoSecrets(r.text, [SECRET_PROVIDER_KEY], c.name);
      await srv.api('DELETE', `/api/custom-providers/${encodeURIComponent(id)}`);
    }

    assert.equal(mock.requests.length, 0, `SSRF 拦截生效时本地 Mock 端口严禁收到任何出站请求，实际收到 ${mock.requests.length} 次`);
    assertNoSecrets(srv.readServerLog(), [SECRET_PROVIDER_KEY, SECRET_QUOTA_KEY], '服务端运行日志');
  } finally {
    await mock.close();
  }
});

test('T08 [M2-force=1 失败不防抖、并发合并与删改失效] 失败槽位连续强刷不置 debounced、并发强刷安全一致、删除后立即 404', async () => {
  const created = await srv.api('POST', '/api/custom-providers', {
    name: 'R353 Force Debounce Target',
    type: 'openai',
    baseURL: 'https://api.deepseek.com',
    quotaURL: 'http://127.0.0.1:9/quota',
    apiKey: SECRET_PROVIDER_KEY,
    models: ['m1'],
  });
  assert.equal(created.status, 200, `创建 T08 目标 Provider 须返 200，实际 ${created.status}: ${created.text}`);
  const id = created.json?.provider?.id || created.json?.id;

  // 连续 2 次 ?force=1：失败结果不得触发 2s 成功防抖
  const f1 = await srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(id)}&force=1`);
  assert.equal(f1.status, 200);
  assert.equal(f1.json?.ok, false);
  assert.notEqual(f1.json?.debounced, true, '首次强刷不得置 debounced: true');

  const f2 = await srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(id)}&force=1`);
  assert.equal(f2.status, 200);
  assert.equal(f2.json?.ok, false);
  assert.notEqual(f2.json?.debounced, true, '上次强刷失败时必须清除防抖，第二次 ?force=1 不得返回 debounced: true');

  // 同槽位并发 2 个 ?force=1 合并执行不互杀
  const [c1, c2] = await Promise.all([
    srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(id)}&force=1`),
    srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(id)}&force=1`),
  ]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  assert.equal(c1.json?.reason, c2.json?.reason);

  // 删除 Provider 后旧缓存即时失效 -> 立刻 404 PROVIDER_NOT_FOUND
  const del = await srv.api('DELETE', `/api/custom-providers/${encodeURIComponent(id)}`);
  assert.equal(del.status, 200);
  const afterDel = await srv.api('GET', `/api/provider-quota?providerId=${encodeURIComponent(id)}`);
  assert.equal(afterDel.status, 404, `删除 Provider 后查询须立即返 404，实际 ${afterDel.status}: ${afterDel.text}`);
  assert.equal(afterDel.json?.code, 'PROVIDER_NOT_FOUND');
});

test('T09 [M2-公网受限态查询门禁与无参冷未命中 local-only] 任意非空 Query 一律 403 LOCAL_ONLY；无参按分类零外联', async () => {
  const std = await srv.startTunnelAndLogin('standard', 'r353-t09-std', 'R353!QuotaGate#2026', '203.0.113.49');
  try {
    // 1) 带任意非空查询参数（含空值键与数组形态）一律 403 LOCAL_ONLY
    const blockedUrls = [
      '/api/provider-quota?force=1',
      `/api/provider-quota?providerId=${encodeURIComponent(createdProviderIds.ollamaLocal)}`,
      '/api/provider-quota?foo=bar',
      '/api/provider-quota?empty=',
      '/api/provider-quota?a=1&a=2',
    ];
    for (const u of blockedUrls) {
      const r = await httpRaw(srv.port, { method: 'GET', path: u, headers: std.headers() });
      assert.equal(r.status, 403, `standard GET ${u} 须返 403 LOCAL_ONLY，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'LOCAL_ONLY', `standard GET ${u} code 须为 LOCAL_ONLY，实际 ${r.text}`);
    }

    // 2) 无参：默认官方订阅 -> { official: true }
    const qOff = await httpRaw(srv.port, { method: 'GET', path: '/api/provider-quota', headers: std.headers() });
    assert.equal(qOff.status, 200);
    assert.equal(qOff.json?.official, true);

    // 3) 无参：激活 local (Ollama) -> 正常返回 category: "local"
    assert.equal((await srv.api('POST', '/api/provider/switch', { id: createdProviderIds.ollamaLocal, model: 'r353-m1' })).status, 200);
    const qLocal = await httpRaw(srv.port, { method: 'GET', path: '/api/provider-quota', headers: std.headers() });
    assert.equal(qLocal.status, 200, `standard 无参 local 须返 200，实际 ${qLocal.status}: ${qLocal.text}`);
    assert.equal(qLocal.json?.category, 'local');

    // 4) 无参：激活 console-only (302.AI) -> 正常返回 category: "console-only" + consoleUrl
    assert.equal((await srv.api('POST', '/api/provider/switch', { id: createdProviderIds.ai302, model: 'r353-m1' })).status, 200);
    const qConsole = await httpRaw(srv.port, { method: 'GET', path: '/api/provider-quota', headers: std.headers() });
    assert.equal(qConsole.status, 200);
    assert.equal(qConsole.json?.category, 'console-only');
    assert.equal(qConsole.json?.consoleUrl, 'https://302.ai/');

    // 5) 无参：激活需外联 live (StepFun，冷未命中) -> 零带密钥外联直返 reason: "local-only" 且不置 degraded
    assert.equal((await srv.api('POST', '/api/provider/switch', { id: createdProviderIds.stepfun, model: 'r353-m1' })).status, 200);
    const t0 = Date.now();
    const qLiveCold = await httpRaw(srv.port, { method: 'GET', path: '/api/provider-quota', headers: std.headers() });
    assert.equal(qLiveCold.status, 200, `standard 无参需外联冷未命中须返 200，实际 ${qLiveCold.status}: ${qLiveCold.text}`);
    assert.equal(qLiveCold.json?.official, false);
    assert.equal(qLiveCold.json?.ok, false);
    assert.equal(qLiveCold.json?.reason, 'local-only', `受限态无参冷未命中须返 reason: "local-only"，实际 ${qLiveCold.text}`);
    assert.equal(qLiveCold.json?.providerId, createdProviderIds.stepfun);
    assert.equal(qLiveCold.json?.category, 'live');
    assert.notEqual(qLiveCold.json?.degraded, true, 'local-only 降级响应不得置 degraded: true');
    assert.ok(Date.now() - t0 < 1000, '受限态无参冷未命中严禁发宿主机外联请求');
    assertNoSecrets(qLiveCold.text, [SECRET_PROVIDER_KEY], 'standard GET /api/provider-quota');
  } finally {
    await srv.api('POST', '/api/provider/switch', { id: 'builtin-official' }).catch(() => {});
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

// =============================================================================
// M3：全站页面提速、单接口归档与安全门禁（T10–T14）
// =============================================================================

test('T10 [M3-归档聚合接口 GET /api/sessions/archived] 跨工作区降序聚合、单坏目录降级跳过与删除即时失效', async () => {
  const ws1 = srv.createWorkspace('r353-arch-ws1', { inHome: true });
  const ws2 = srv.createWorkspace('r353-arch-ws2', { inHome: true });

  const sOld = srv.seedSession(ws1, { title: 'R353归档最旧会话', archived: true, ageMs: 300_000 });
  const sMid = srv.seedSession(ws2, { title: 'R353归档中间会话', archived: true, ageMs: 180_000 });
  const sNew = srv.seedSession(ws1, { title: 'R353归档最新会话', archived: true, ageMs: 60_000 });
  const sActive = srv.seedSession(ws2, { title: 'R353未归档活跃会话', archived: false, ageMs: 30_000 });

  // 构造一个损坏的项目目录（非法 JSONL 与缺失 meta），验证单目录异常静默跳过不拖垮整体
  const badDir = path.join(srv.home, '.claude', 'projects', 'r353-corrupt-project-dir');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, 'broken.jsonl'), '{not_valid_json_line\n');
  fs.writeFileSync(path.join(badDir, 'broken.jsonl.archived'), '');

  const r1 = await srv.api('GET', '/api/sessions/archived');
  assert.equal(r1.status, 200, `本机 GET /api/sessions/archived 须返 200，实际 ${r1.status}: ${r1.text}`);
  assert.match(String(r1.headers.get('cache-control') || ''), /no-store/i);
  assert.equal(r1.json?.ok, true);
  assert.ok(Array.isArray(r1.json?.items), 'items 须为数组');

  const seededIds = new Set([sOld.sid, sMid.sid, sNew.sid]);
  const matched = r1.json.items.filter((x) => seededIds.has(x.sessionId));
  assert.equal(matched.length, 3, `应聚合返回全部 3 条已归档会话，实际 ${JSON.stringify(r1.json.items)}`);
  assert.equal(r1.json.items.some((x) => x.sessionId === sActive.sid), false, '活跃会话不得出现在归档列表中');

  // 严格按 updatedAt 降序且字段完备
  assert.deepEqual(matched.map((x) => x.sessionId), [sNew.sid, sMid.sid, sOld.sid], '归档列表须按 updatedAt 降序排列');
  for (const item of matched) {
    assert.ok(typeof item.sessionId === 'string' && item.sessionId.length > 0);
    assert.ok(typeof item.projectHash === 'string' && item.projectHash.length > 0);
    assert.ok(typeof item.projectName === 'string' && item.projectName.length > 0);
    assert.ok(typeof item.projectPath === 'string' && item.projectPath.length > 0);
    assert.ok(typeof item.title === 'string' && item.title.length > 0);
    assert.equal(typeof item.updatedAt, 'number');
  }

  // 删除 1 条已归档会话后 15s 缓存须即时失效
  const del = await srv.api('DELETE', `/api/sessions/${encodeURIComponent(sMid.sid)}?projectHash=${encodeURIComponent(ws2.hash)}`);
  assert.equal(del.status, 200, `删除已归档会话须返 200，实际 ${del.status}: ${del.text}`);
  const r2 = await srv.api('GET', '/api/sessions/archived');
  assert.equal(r2.status, 200);
  assert.equal(r2.json.items.some((x) => x.sessionId === sMid.sid), false, '删除会话后 /api/sessions/archived 缓存必须即时失效');
});

test('T11 [M3-公网受限态全量 LOCAL_ONLY 与任意 Query 拒绝门禁] standard & readonly-approve 全面封口', async () => {
  const fullLocalOnly = [
    '/api/sessions/archived',
    '/api/plugins/available',
    '/api/mcp/registry-search',
    '/api/skills/official',
    '/api/env-check',
    '/api/processes',
    '/api/diagnostics/local',
  ];
  const queryBlocked = [
    '/api/mcp?fresh=1',
    '/api/mcp?foo=bar',
    '/api/mcp?empty=',
    '/api/mcp?k=1&k=2',
    '/api/about?refresh=1',
    '/api/about?foo=bar',
    '/api/about?empty=',
    '/api/about?k=1&k=2',
  ];

  for (const profile of ['standard', 'readonly-approve']) {
    const tun = await srv.startTunnelAndLogin(profile, `r353-t11-${profile}`, 'R353!GateM3#2026', profile === 'standard' ? '203.0.113.51' : '203.0.113.52');
    try {
      for (const p of [...fullLocalOnly, ...queryBlocked]) {
        const r = await httpRaw(srv.port, { method: 'GET', path: p, headers: tun.headers() });
        assert.equal(r.status, 403, `${profile} GET ${p} 须返 403 LOCAL_ONLY，实际 ${r.status}: ${r.text}`);
        assert.equal(r.json?.code, 'LOCAL_ONLY', `${profile} GET ${p} code 须为 LOCAL_ONLY，实际 ${r.text}`);
        assert.match(String(r.headers['cache-control'] || ''), /no-store/i);
      }
    } finally {
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  }
});

test('T12 [M3-受限态无参冷读 GET /api/mcp 与 GET /api/about 脱敏分域] 无参 about 分域掩码 ~，冷读 mcp 零 CLI 同步且 syncing=false', async () => {
  // 1) 本机先热身 GET /api/about，随后验证受限态绝不命中本机未脱敏缓存
  const localAbout = await srv.api('GET', '/api/about');
  assert.equal(localAbout.status, 200, `本机 GET /api/about 须返 200，实际 ${localAbout.status}: ${localAbout.text}`);
  assert.notEqual(localAbout.json?.maskedPaths, true, '本机 GET /api/about 不应掩码路径');

  // 重启后端使 /api/mcp 处于冷启动无缓存状态并清空假 CLI 调用日志
  srv.setCliConfig({ mcpListDelayMs: 400 });
  await srv.restart();
  srv.clearCliLog();
  // 再次本机热身 /api/about（但不碰 /api/mcp）
  await srv.api('GET', '/api/about');

  const std = await srv.startTunnelAndLogin('standard', 'r353-t12-std', 'R353!Domain#2026', '203.0.113.53');
  try {
    // 受限态无参 GET /api/about：独立分域，maskedPaths: true 且 4 个路径均以 ~ 开头
    const remAbout = await httpRaw(srv.port, { method: 'GET', path: '/api/about', headers: std.headers() });
    assert.equal(remAbout.status, 200, `standard 无参 GET /api/about 须返 200，实际 ${remAbout.status}: ${remAbout.text}`);
    assert.equal(remAbout.json?.maskedPaths, true, `standard GET /api/about 须返回 maskedPaths: true，实际 ${remAbout.text}`);
    for (const k of ['configDir', 'guiDataDir', 'settingsFile', 'logsDir']) {
      const val = remAbout.json?.paths?.[k];
      assert.ok(typeof val === 'string' && val.startsWith('~'), `standard GET /api/about paths.${k} 须掩码为 ~ 相对路径，实际 ${val}`);
    }
    assert.equal(remAbout.text.includes(srv.home), false, '受限态 GET /api/about 严禁暴露隔离 HOME 绝对路径');
    const hostUser = os.userInfo().username;
    if (hostUser && hostUser.length >= 3) {
      assert.equal(remAbout.text.includes(`/Users/${hostUser}`), false, '受限态 GET /api/about 严禁暴露宿主机用户名');
    }

    // 受限态冷读无参 GET /api/mcp：零宿主机后台同步、直返 syncing: false、脱敏凭证
    const cliCountBefore = srv.readCliLog().filter((e) => e.kind === 'mcp-list' || e.kind === 'plugin-list').length;
    const remMcp = await httpRaw(srv.port, { method: 'GET', path: '/api/mcp', headers: std.headers() });
    assert.equal(remMcp.status, 200, `standard 无参 GET /api/mcp 须返 200，实际 ${remMcp.status}: ${remMcp.text}`);
    assert.equal(remMcp.json?.syncing, false, `受限态冷读无参 GET /api/mcp 须直返 syncing: false，实际 ${remMcp.text}`);
    assertNoSecrets(remMcp.text, [SECRET_MCP_ENV, SECRET_MCP_HDR], 'standard GET /api/mcp');
    await sleep(250);
    const cliCountAfter = srv.readCliLog().filter((e) => e.kind === 'mcp-list' || e.kind === 'plugin-list').length;
    assert.equal(cliCountAfter, cliCountBefore, '受限态冷读无参 GET /api/mcp 严禁触发宿主机后台 CLI 同步');
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T13 [M3-本机 GET /api/mcp 冷快路径、WS mcp-synced 收敛与 ?fresh=1] 冷启动极速返回 syncing=true 并在后台同步后收敛', async () => {
  srv.setCliConfig({ mcpListDelayMs: 550 });
  await srv.restart();

  const ws = await openLocalWs(srv.port);
  try {
    const t0 = Date.now();
    const cold = await srv.api('GET', '/api/mcp');
    const dt = Date.now() - t0;
    assert.equal(cold.status, 200, `本机冷读 GET /api/mcp 须返 200，实际 ${cold.status}: ${cold.text}`);
    assert.ok(dt < 450, `本机冷读 GET /api/mcp 应命中冷快路径（远低于 550ms CLI 延迟），实测 ${dt}ms`);
    assert.equal(cold.json?.syncing, true, `本机冷读 GET /api/mcp 须附 syncing: true，实际 ${cold.text}`);
    assert.ok(cold.text.includes(TEST_MCP_NAME), '冷快路径须立即包含已配置的 MCP 服务');

    // 等待实时通道推送 mcp-synced
    const ev = await ws.waitForMessage((m) => m?.type === 'mcp-synced', 8_000);
    assert.equal(typeof ev.ok, 'boolean', `mcp-synced 事件须含布尔 ok: ${JSON.stringify(ev)}`);
    assert.equal(typeof ev.updatedAt, 'number', `mcp-synced 事件须含毫秒 updatedAt: ${JSON.stringify(ev)}`);

    // 推送完成后复查 GET /api/mcp，syncing 须已收敛为 false
    const synced = await srv.api('GET', '/api/mcp');
    assert.equal(synced.status, 200);
    assert.equal(synced.json?.syncing, false, `mcp-synced 后 GET /api/mcp 须收敛为 syncing: false，实际 ${synced.text}`);

    // ?fresh=1 阻塞完整刷新并返回 syncing: false
    const tFresh = Date.now();
    const fresh = await srv.api('GET', '/api/mcp?fresh=1');
    const dtFresh = Date.now() - tFresh;
    assert.equal(fresh.status, 200);
    assert.equal(fresh.json?.syncing, false, '?fresh=1 完整刷新后 syncing 须为 false');
    assert.ok(dtFresh >= 350, `?fresh=1 须阻塞等待真实 CLI 刷新完成，实测耗时 ${dtFresh}ms`);
  } finally {
    ws.close();
    srv.setCliConfig({ mcpListDelayMs: 0 });
  }
});

test('T14 [M3-本机 env-check / processes / diagnostics/local / about 缓存、长命令行完整性与磁盘缓存权限]', async () => {
  // 1) env-check：首次 + 热缓存快速命中 + ?refresh=1 强制重扫
  const env1 = await srv.api('GET', '/api/env-check');
  assert.equal(env1.status, 200, `GET /api/env-check 须返 200，实际 ${env1.status}: ${env1.text}`);
  const tEnv2 = Date.now();
  const env2 = await srv.api('GET', '/api/env-check');
  const dtEnv2 = Date.now() - tEnv2;
  assert.equal(env2.status, 200);
  assert.ok(dtEnv2 < 250, `GET /api/env-check 60s 缓存命中应极速返回，实测 ${dtEnv2}ms`);
  const envRef = await srv.api('GET', '/api/env-check?refresh=1');
  assert.equal(envRef.status, 200);

  // 2) processes：启动一个带超长且含空格命令行标记的子进程，验证单次抓表完整保留命令行不截断且 3s 短缓存快返
  const LONG_MARKER = `R353_LONG_CMD_MARKER_${'X'.repeat(90)} WITH SPACE END`;
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', '--r353-tag', LONG_MARKER], { stdio: 'ignore' });
  recordPid('t14-long-cmd', sleeper.pid);
  try {
    const p1 = await srv.api('GET', '/api/processes');
    assert.equal(p1.status, 200, `GET /api/processes 须返 200，实际 ${p1.status}: ${p1.text}`);
    const list = Array.isArray(p1.json) ? p1.json : (p1.json?.processes || p1.json?.items || []);
    assert.ok(Array.isArray(list), 'GET /api/processes 须返回进程数组');
    const hit = list.find((proc) => Number(proc?.pid) === sleeper.pid);
    if (hit) {
      const cmdStr = String(hit.command || hit.cmd || hit.cmdline || '');
      assert.ok(cmdStr.includes('WITH SPACE END'), `进程长命令行不得被截断，实际: ${cmdStr}`);
    }
    const tP2 = Date.now();
    const p2 = await srv.api('GET', '/api/processes');
    const dtP2 = Date.now() - tP2;
    assert.equal(p2.status, 200);
    assert.ok(dtP2 < 250, `GET /api/processes 3s 缓存命中应极速返回，实测 ${dtP2}ms`);
  } finally {
    try { sleeper.kill('SIGTERM'); } catch { /* 忽略 */ }
  }

  // 3) diagnostics/local & about：短缓存 + ?refresh=1
  const d1 = await srv.api('GET', '/api/diagnostics/local');
  assert.equal(d1.status, 200);
  const dRef = await srv.api('GET', '/api/diagnostics/local?refresh=1');
  assert.equal(dRef.status, 200);
  const aRef = await srv.api('GET', '/api/about?refresh=1');
  assert.equal(aRef.status, 200);

  // 4) 若持久化公开目录缓存已生成，严格核验权限 0700/0600 且零敏感密钥落盘
  const cacheDir = path.join(srv.home, '.claude-gui', 'cache');
  if (fs.existsSync(cacheDir) && process.platform !== 'win32') {
    const dirStat = fs.lstatSync(cacheDir);
    assert.equal(dirStat.isSymbolicLink(), false, '缓存目录不得为符号链接');
    assert.equal(dirStat.mode & 0o777, 0o700, `缓存目录权限须为 0700，实际 ${(dirStat.mode & 0o777).toString(8)}`);
    for (const f of fs.readdirSync(cacheDir)) {
      const full = path.join(cacheDir, f);
      const st = fs.lstatSync(full);
      if (st.isFile()) {
        assert.equal(st.mode & 0o777, 0o600, `缓存文件 ${f} 权限须为 0600，实际 ${(st.mode & 0o777).toString(8)}`);
        assert.ok(st.size <= 4 * 1024 * 1024, `缓存文件 ${f} 不得超过 4 MiB`);
        assertNoSecrets(fs.readFileSync(full, 'utf8'), [SECRET_ENV_VAL, SECRET_MCP_ENV, SECRET_PROVIDER_KEY, SECRET_IMG_KEY], `磁盘缓存 ${f}`);
      }
    }
  }
});

// =============================================================================
// M4：常用生图官方接口、Imagen 协议、字节魔数与安全守卫（T15–T20）
// =============================================================================

test('T15 [M4-公网受限态 /api/image* 全前缀 403 LOCAL_ONLY] standard & readonly-approve 全部 HTTP 方法一律硬拒绝', async () => {
  const imageEndpoints = [
    ['GET', '/api/image-providers', undefined],
    ['POST', '/api/image-providers', { name: 'evil', protocol: 'openai' }],
    ['PUT', '/api/image-providers/fake-id', { name: 'evil' }],
    ['DELETE', '/api/image-providers/fake-id', undefined],
    ['POST', '/api/image-providers/fetch-models', { protocol: 'imagen', baseURL: 'https://generativelanguage.googleapis.com/v1beta' }],
    ['POST', '/api/image/generate', { providerId: 'fake-id', prompt: 'cat' }],
    ['GET', '/api/image/history', undefined],
    ['POST', '/api/image/jobs/fake-job/cancel', {}],
  ];

  for (const profile of ['standard', 'readonly-approve']) {
    const tun = await srv.startTunnelAndLogin(profile, `r353-t15-${profile}`, 'R353!ImgGate#2026', profile === 'standard' ? '203.0.113.61' : '203.0.113.62');
    try {
      for (const [m, p, b] of imageEndpoints) {
        const r = await httpRaw(srv.port, {
          method: m,
          path: p,
          headers: tun.headers({ 'Content-Type': 'application/json' }),
          body: b,
        });
        assert.equal(r.status, 403, `${profile} ${m} ${p} 须返 403 LOCAL_ONLY，实际 ${r.status}: ${r.text}`);
        assert.equal(r.json?.code, 'LOCAL_ONLY', `${profile} ${m} ${p} code 须为 LOCAL_ONLY，实际 ${r.text}`);
        assert.match(String(r.headers['cache-control'] || ''), /no-store/i);
      }
    } finally {
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  }
});

test('T16 [M4-imagen 协议合法保存、URL 剥离与 POST/PUT 同步 400 校验] 严检 baseURL/模型名/比例/n/extra.parameters', async () => {
  const saveDir = srv.newSaveDir('t16-imagen');

  // 1) 合法保存：自动剥离末尾斜杠与 :predict 完整尾段，脱敏不回显 apiKey
  const okPost = await srv.api('POST', '/api/image-providers', {
    name: 'R353 Imagen Valid',
    protocol: 'imagen',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict/',
    apiKey: SECRET_IMG_KEY,
    model: 'models/imagen-4.0-generate-001',
    size: '16:9',
    n: 2,
    savePath: saveDir,
  });
  assert.equal(okPost.status, 200, `合法 imagen 保存须返 200，实际 ${okPost.status}: ${okPost.text}`);
  const id = okPost.json?.id;
  assert.ok(id, '保存成功须返回 id');
  createdImageProviders.push(id);

  const listRes = await srv.api('GET', '/api/image-providers');
  assert.equal(listRes.status, 200);
  assertNoSecrets(listRes.text, [SECRET_IMG_KEY], 'GET /api/image-providers');
  const rows = Array.isArray(listRes.json) ? listRes.json : (listRes.json?.providers || []);
  const saved = rows.find((x) => x.id === id);
  assert.ok(saved, '列表中应能找到已保存的 imagen 配置');
  assert.equal(saved.protocol, 'imagen');
  assert.equal(saved.baseURL, 'https://generativelanguage.googleapis.com/v1beta', `应剥离 /models/...:predict/ 尾段，实际 ${saved.baseURL}`);

  // 2) 非法 POST/PUT 输入全部同步 400 且不破坏既有已保存配置
  const baseValid = {
    name: 'R353 Imagen Bad',
    protocol: 'imagen',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: SECRET_IMG_KEY,
    model: 'imagen-4.0-generate-001',
    size: '1:1',
    n: 1,
    savePath: saveDir,
  };

  const invalidCases = [
    ['baseURL 含 ?key= 查询串', { baseURL: 'https://generativelanguage.googleapis.com/v1beta?key=leak' }],
    ['baseURL 含 #hash 片段', { baseURL: 'https://generativelanguage.googleapis.com/v1beta#frag' }],
    ['baseURL 含内嵌凭据 user:pass', { baseURL: 'https://user:pass@generativelanguage.googleapis.com/v1beta' }],
    ['imagen 非法比例 1024x1024', { size: '1024x1024' }],
    ['imagen 非法比例 2:1', { size: '2:1' }],
    ['imagen 显式 n=0 且被 extra 企图掩盖', { n: 0, extra: { sampleCount: 2 } }],
    ['imagen 显式 n=5 越界', { n: 5 }],
    ['imagen 显式 n=1.5 小数', { n: 1.5 }],
    ['imagen 显式 n=null', { n: null }],
    ['imagen 非法模型名 ..', { model: '..' }],
    ['imagen 非法模型名路径穿越', { model: 'imagen/../../evil' }],
    ['imagen extra.parameters 为 null', { extra: { parameters: null } }],
    ['imagen extra.parameters 为数组', { extra: { parameters: [] } }],
    ['imagen extra.parameters 为字符串', { extra: { parameters: 'invalid' } }],
    ['imagen extra.parameters 覆写非法 aspectRatio', { extra: { parameters: { aspectRatio: '7:2' } } }],
    ['imagen extra.parameters 覆写非法 sampleCount', { extra: { parameters: { sampleCount: 9 } } }],
  ];

  for (const [label, patch] of invalidCases) {
    const rPost = await srv.api('POST', '/api/image-providers', { ...baseValid, ...patch });
    assert.equal(rPost.status, 400, `POST 非法 imagen (${label}) 须同步返 400，实际 ${rPost.status}: ${rPost.text}`);
    assert.ok(typeof rPost.json?.error === 'string' && rPost.json.error.trim().length > 0, `POST (${label}) 须返可读中文 error`);

    const rPut = await srv.api('PUT', `/api/image-providers/${encodeURIComponent(id)}`, { ...baseValid, ...patch });
    assert.equal(rPut.status, 400, `PUT 非法 imagen (${label}) 须同步返 400，实际 ${rPut.status}: ${rPut.text}`);
  }

  // 验证原已保存记录未被破坏
  const listAfter = await srv.api('GET', '/api/image-providers');
  const rowsAfter = Array.isArray(listAfter.json) ? listAfter.json : (listAfter.json?.providers || []);
  const still = rowsAfter.find((x) => x.id === id);
  assert.equal(still?.size, '16:9', '非法 PUT 被拒后原已保存配置不得被篡改');
});

test('T17 [M4-savePath 必填与无例外 5 步安全守卫] 拦空值/相对路径/UNC与设备路径/敏感家目录/系统目录/软链逃逸/非目录', async () => {
  // 构造敏感家目录、软链与普通文件样本
  for (const sens of ['.ssh', '.gnupg', '.aws']) {
    fs.mkdirSync(path.join(srv.home, sens), { recursive: true, mode: 0o700 });
  }
  const safeBase = srv.newSaveDir('t17-safe');
  const symlinkToSsh = path.join(safeBase, 'link-to-ssh');
  fs.symlinkSync(path.join(srv.home, '.ssh'), symlinkToSsh);
  const regularFile = path.join(safeBase, 'not-a-dir.txt');
  fs.writeFileSync(regularFile, 'hello', 'utf8');

  const basePayload = {
    name: 'R353 SavePath Guard',
    protocol: 'openai',
    baseURL: 'https://api.openai.com/v1',
    apiKey: SECRET_IMG_KEY,
    model: 'gpt-image-1',
    size: '1024x1024',
  };

  const blockedSavePaths = [
    ['留空字符串', ''],
    ['缺省 undefined', undefined],
    ['相对路径', './relative-images'],
    ['Windows UNC 共享路径', '\\\\server\\share\\images'],
    ['Windows 设备路径 \\\\?\\', '\\\\?\\C:\\tmp'],
    ['正斜杠设备路径 //./', '//./pipe/r353'],
    ['敏感目录 ~/.claude-gui', path.join(srv.home, '.claude-gui')],
    ['敏感目录 ~/.claude', path.join(srv.home, '.claude')],
    ['敏感目录 ~/.ssh', path.join(srv.home, '.ssh')],
    ['敏感目录 ~/.gnupg', path.join(srv.home, '.gnupg')],
    ['敏感目录 ~/.aws', path.join(srv.home, '.aws')],
    ['根目录 /', '/'],
    ['系统目录 /etc', '/etc'],
    ['系统目录 /usr', '/usr'],
    ['系统目录 /bin', '/bin'],
    ['系统目录 /var', '/var'],
    ['系统目录 /var/log', '/var/log'],
    ['符号链接指向 ~/.ssh', symlinkToSsh],
    ['已存在的普通文件（非目录）', regularFile],
    ['不存在的目录', path.join(safeBase, 'does-not-exist-dir')],
  ];
  if (process.platform === 'darwin') {
    blockedSavePaths.push(
      ['macOS /private/etc', '/private/etc'],
      ['macOS /private/var', '/private/var'],
      ['macOS /System', '/System'],
      ['macOS /Library', '/Library'],
    );
  }

  for (const [label, sp] of blockedSavePaths) {
    const body = { ...basePayload };
    if (sp !== undefined) body.savePath = sp;
    const r = await srv.api('POST', '/api/image-providers', body);
    assert.equal(r.status, 400, `非法 savePath (${label}: ${String(sp)}) 须同步返 400，实际 ${r.status}: ${r.text}`);
  }

  // 合法隔离目录正常放行 200
  const ok = await srv.api('POST', '/api/image-providers', { ...basePayload, savePath: safeBase });
  assert.equal(ok.status, 200, `合法可写隔离目录须放行 200，实际 ${ok.status}: ${ok.text}`);
  if (ok.json?.id) createdImageProviders.push(ok.json.id);
});

test('T18 [M4-imagen 出图入口同步 400、参数优先级与省略 mimeType 按魔数落盘] 真实本地 Mock 命中 :predict 并落盘合法 PNG', async () => {
  const saveDir = srv.newSaveDir('t18-imagen-gen');
  const mock = await startLocalMockHttp((req, res, rec) => {
    if (req.method === 'POST' && req.url.includes(':predict')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      // 故意省略 mimeType，校验服务端按实测 PNG 字节魔数落盘 .png
      res.end(JSON.stringify({
        predictions: [{ bytesBase64Encoded: VALID_PNG_B64 }],
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `unexpected ${rec.method} ${rec.url}` }));
  });

  try {
    const pRes = await srv.api('POST', '/api/image-providers', {
      name: 'R353 Imagen Mock',
      protocol: 'imagen',
      baseURL: `${mock.base}/v1beta`,
      apiKey: SECRET_IMG_KEY,
      model: 'imagen-4.0-generate-001',
      size: '4:3',
      n: 1,
      extra: {
        personGeneration: 'allow_adult',
        aspectRatio: '3:4',
        instances: [{ prompt: 'MUST_BE_STRIPPED_FROM_EXTRA' }],
        parameters: { aspectRatio: '16:9', sampleCount: 2 },
      },
      savePath: saveDir,
    });
    assert.equal(pRes.status, 200, `创建本地 Mock imagen provider 须返 200，实际 ${pRes.status}: ${pRes.text}`);
    const pid = pRes.json.id;

    // 1) 入口同步 400：携带参考图、非法比例、非法 n、非纯对象 extra.parameters 绝不进异步任务
    const syncRejects = [
      ['imagen 带参考图', { providerId: pid, prompt: 'test', referenceImages: [`data:image/png;base64,${VALID_PNG_B64}`] }],
      ['imagen 带 images 参考图', { providerId: pid, prompt: 'test', images: [`data:image/png;base64,${VALID_PNG_B64}`] }],
      ['imagen 非法比例 5:2', { providerId: pid, prompt: 'test', size: '5:2' }],
      ['imagen 显式非法 n=0', { providerId: pid, prompt: 'test', n: 0 }],
      ['imagen 显式非法 n=5', { providerId: pid, prompt: 'test', n: 5 }],
      ['imagen 非纯对象 extra.parameters', { providerId: pid, prompt: 'test', extra: { parameters: ['bad'] } }],
    ];
    for (const [label, body] of syncRejects) {
      const r = await srv.api('POST', '/api/image/generate', body);
      assert.equal(r.status, 400, `POST /api/image/generate (${label}) 须入口同步返 400，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.jobId, undefined, `(${label}) 同步拦截绝不得创建异步 jobId`);
    }
    assert.equal(mock.requests.length, 0, '同步拦截场景下上游 Mock 须收到 0 次请求');

    // 2) 合法出图：校验 :predict 路径、外层结构严格 { instances: [{ prompt }], parameters }、优先级与魔数落盘
    const gen = await srv.api('POST', '/api/image/generate', {
      providerId: pid,
      prompt: 'a serene mountain lake at dawn',
    });
    assert.equal(gen.status, 200, `合法 imagen 提交出图须返 200，实际 ${gen.status}: ${gen.text}`);
    assert.ok(gen.json?.jobId);

    const entry = await srv.waitImageJobTerminal(gen.json.jobId, 20_000);
    assert.ok(entry, '历史中须能找到已提交任务');
    assert.equal(entry.status, 'done', `imagen 省略 mimeType 合法 PNG 须落盘 done，实际 ${JSON.stringify(entry)}`);

    assert.equal(mock.requests.length, 1);
    const hit = mock.requests[0];
    assert.equal(hit.url, '/v1beta/models/imagen-4.0-generate-001:predict', `请求路径须为 :predict，实际 ${hit.url}`);
    assert.deepEqual(Object.keys(hit.body || {}).sort(), ['instances', 'parameters'], `外层请求体须严格仅含 instances 与 parameters，实际 ${JSON.stringify(hit.body)}`);
    assert.deepEqual(hit.body.instances, [{ prompt: 'a serene mountain lake at dawn' }], 'instances 不可被 extra.instances 污染');
    assert.equal(hit.body.parameters.aspectRatio, '16:9', '优先级须满足：基础字段(4:3) < extra 顶层(3:4) < extra.parameters(16:9)');
    assert.equal(hit.body.parameters.sampleCount, 2, 'extra.parameters.sampleCount 须生效');
    assert.equal(hit.body.parameters.personGeneration, 'allow_adult', 'extra 顶层其余键须展开进 parameters');

    const files = Array.isArray(entry.files) && entry.files.length ? entry.files : (entry.file ? [entry.file] : []);
    assert.equal(files.length, 1, '应落盘 1 张图');
    assert.ok(files[0].endsWith('.png'), `省略 mimeType 时应按实测 PNG 魔数落盘 .png，实际 ${files[0]}`);
    assert.deepEqual(fs.readFileSync(files[0]), VALID_PNG_BYTES, '落盘文件内容须与上游 PNG 字节完全一致');
  } finally {
    await mock.close();
  }
});

test('T19 [M4-全协议 base64 魔数拒收伪造 SVG、images[] 兼容、16 张截断与第三方 FLUX.1 保留 size]', async () => {
  const mock = await startLocalMockHttp((req, res) => {
    if (req.url.startsWith('/svg-imagen/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ predictions: [{ mimeType: 'image/png', bytesBase64Encoded: FAKE_SVG_B64 }] }));
      return;
    }
    if (req.url.startsWith('/svg-openai/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: FAKE_SVG_B64 }] }));
      return;
    }
    if (req.url.startsWith('/svg-gemini/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: FAKE_SVG_B64 } }] } }],
      }));
      return;
    }
    if (req.url.startsWith('/svg-chat/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: `![evil](data:image/png;base64,${FAKE_SVG_B64})` } }],
      }));
      return;
    }
    if (req.url.startsWith('/openai-compat/')) {
      // 返回 20 项 images[]（故意缺 data[]），同项含 b64_json（真实 JPEG 字节）与不可达 url，校验优先 b64_json、JPEG 扩展名与 16 张上限截断
      res.writeHead(200, { 'content-type': 'application/json' });
      const images = Array.from({ length: 20 }, (_, i) => ({
        b64_json: VALID_JPEG_B64,
        url: `http://127.0.0.1:9/should-not-download-${i}.png`,
      }));
      res.end(JSON.stringify({ images }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  try {
    // 1) 伪造 SVG 在 imagen / openai / gemini / chat 四协议全被魔数拒收且 0 文件落盘
    const svgCases = [
      { protocol: 'imagen', prefix: '/svg-imagen/v1beta', model: 'imagen-4.0-generate-001', size: '1:1' },
      { protocol: 'openai', prefix: '/svg-openai/v1', model: 'gpt-image-1', size: '1024x1024' },
      { protocol: 'gemini', prefix: '/svg-gemini/v1beta', model: 'gemini-2.5-flash-image', size: '1:1' },
      { protocol: 'chat', prefix: '/svg-chat/v1', model: 'gpt-image-chat', size: '1024x1024' },
    ];
    for (const c of svgCases) {
      const dir = srv.newSaveDir(`t19-svg-${c.protocol}`);
      const p = await srv.api('POST', '/api/image-providers', {
        name: `R353 SVG Reject ${c.protocol}`,
        protocol: c.protocol,
        baseURL: `${mock.base}${c.prefix}`,
        apiKey: SECRET_IMG_KEY,
        model: c.model,
        size: c.size,
        savePath: dir,
      });
      assert.equal(p.status, 200, `创建 ${c.protocol} 失败: ${p.text}`);
      const g = await srv.api('POST', '/api/image/generate', { providerId: p.json.id, prompt: 'svg attack test' });
      assert.equal(g.status, 200, `提交 ${c.protocol} 失败: ${g.text}`);
      const entry = await srv.waitImageJobTerminal(g.json.jobId, 20_000);
      assert.equal(entry?.status, 'error', `${c.protocol} 收到伪造 SVG base64 须终态 error，实际 ${JSON.stringify(entry)}`);
      assert.ok(typeof entry.error === 'string' && entry.error.trim().length > 0, `${c.protocol} 拒收后须附可读中文错误`);
      assert.deepEqual(fs.readdirSync(dir), [], `${c.protocol} 伪造 SVG 拒收后目标目录严禁落盘任何文件`);
    }

    // 2) OpenAI 兼容 images[] + 同项优先 b64_json + 实测 JPEG 扩展名 + 16 张上限 + 第三方域 FLUX.1 仍发 size 不发 image_size
    const dirCompat = srv.newSaveDir('t19-openai-compat');
    mock.reset();
    const pCompat = await srv.api('POST', '/api/image-providers', {
      name: 'R353 OpenAI Compat FLUX',
      protocol: 'openai',
      baseURL: `${mock.base}/openai-compat/v1`,
      apiKey: SECRET_IMG_KEY,
      model: 'black-forest-labs/FLUX.1-schnell',
      size: '1024x1024',
      savePath: dirCompat,
    });
    assert.equal(pCompat.status, 200);
    const gCompat = await srv.api('POST', '/api/image/generate', { providerId: pCompat.json.id, prompt: 'flux on third-party host' });
    assert.equal(gCompat.status, 200);
    const eCompat = await srv.waitImageJobTerminal(gCompat.json.jobId, 20_000);
    assert.equal(eCompat?.status, 'done', `images[] 兼容应成功落盘，实际 ${JSON.stringify(eCompat)}`);

    const reqSent = mock.requests.find((r) => r.url.includes('/openai-compat/'));
    assert.ok(reqSent, '应向本地兼容上游发送出图请求');
    assert.equal(reqSent.body?.size, '1024x1024', '第三方域名跑 FLUX.1 必须继续发送标准 size');
    assert.equal(reqSent.body?.image_size, undefined, '非硅基流动官方域名绝不可误发 image_size');

    const savedFiles = fs.readdirSync(dirCompat).map((f) => path.join(dirCompat, f));
    assert.equal(savedFiles.length, 16, `超过 16 张 base64 候选必须截断为 16 张，实测落盘 ${savedFiles.length} 张`);
    for (const f of savedFiles) {
      assert.match(f, /\.(jpg|jpeg)$/i, `实测 JPEG 魔数落盘扩展名须为 .jpg/.jpeg，实际 ${f}`);
      assert.deepEqual(fs.readFileSync(f), VALID_JPEG_BYTES);
    }
  } finally {
    await mock.close();
  }
});

test('T20 [M4-fetch-models 支持 imagen 与安全拒绝] imagen 模型列表优先前置 imagen/predict；非法 baseURL 同步 400 且 0 请求', async () => {
  const mock = await startLocalMockHttp((req, res) => {
    if (req.method === 'GET' && req.url.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/custom-predict-art', supportedGenerationMethods: ['predict'] },
          { name: 'models/imagen-4.0-generate-001', supportedGenerationMethods: ['predict'] },
          { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  try {
    // 1) 合法 imagen fetch-models：优先前置 imagen/predict 模型并保留其余模型
    const ok = await srv.api('POST', '/api/image-providers/fetch-models', {
      protocol: 'imagen',
      baseURL: `${mock.base}/v1beta`,
      apiKey: SECRET_IMG_KEY,
    });
    assert.equal(ok.status, 200, `imagen fetch-models 须返 200，实际 ${ok.status}: ${ok.text}`);
    assert.equal(ok.json?.ok, true);
    const models = ok.json?.models || [];
    assert.ok(models.length >= 4, `应保留全部上游返回模型，实际 ${JSON.stringify(models)}`);
    const topTwo = models.slice(0, 2);
    assert.ok(topTwo.some((m) => /imagen-4\.0-generate-001/.test(m)), `imagen 模型须排在前列，实际顺序 ${JSON.stringify(models)}`);
    assert.ok(topTwo.some((m) => /custom-predict-art/.test(m)), `支持 predict 的模型须排在前列，实际顺序 ${JSON.stringify(models)}`);
    assert.ok(models.some((m) => /gemini-2\.5-flash/.test(m)), '须保留其余模型');

    // 2) 非法 baseURL（含 ?key= / #hash / 内嵌凭据）-> 同步 400 type: "unsupported" 且上游 0 请求
    mock.reset();
    for (const badUrl of [
      `${mock.base}/v1beta?key=leak`,
      `${mock.base}/v1beta#frag`,
      `http://user:pass@127.0.0.1:${mock.port}/v1beta`,
    ]) {
      const r = await srv.api('POST', '/api/image-providers/fetch-models', {
        protocol: 'imagen',
        baseURL: badUrl,
        apiKey: SECRET_IMG_KEY,
      });
      assert.equal(r.status, 400, `非法 baseURL (${badUrl}) 须同步返 400，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.ok, false);
      assert.equal(r.json?.type, 'unsupported', `非法 baseURL (${badUrl}) type 须为 unsupported，实际 ${r.text}`);
    }
    assert.equal(mock.requests.length, 0, '非法 baseURL 同步拦截时上游 Mock 须收到 0 次请求');
  } finally {
    await mock.close();
  }
});
