// r349-desktop-ui-final-redesign 纯黑盒 API 验收（二）：T30（覆盖 B30，并涵括 B19 离线/可选天气后端契约基线）
// 1. 本机离线优先天气契约：默认关闭 0 外联、400 INVALID_INPUT 严校验、偏好文件损坏自愈、忽略 ?city=、断网静默回退与零城市/坐标输出
// 2. 公网托管隧道 standard & readonly-approve 跨 15+ 端点全量防泄密：settings 零明文环境变量且不写盘回写、
//    MCP env/headers 脱敏、生图网关与请求追踪 403 LOCAL_ONLY、Provider 零明文密钥、家目录 ~ 掩码、
//    天气分级受限、绝对本机端点 403 LOCAL_ONLY 与越权写 403 TUNNEL_SCOPE_RESTRICTED
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {
  startIsolatedServer,
  httpRaw,
  tunnelHeaders,
  assertNoSecrets,
  assertSanitizedError,
} from './helpers/harness.mjs';

const SECRET_ENV_VAL = 'R349_SUPER_SECRET_ENV_VALUE_9911';
const SECRET_MCP_ENV = 'R349_MCP_SECRET_ENV_TOKEN_8822';
const SECRET_MCP_HDR = 'Bearer R349_MCP_SECRET_HEADER_7733';
const TEST_MCP_NAME = 'r349-sec-mcp';
const SECRET_PROVIDER_KEY = 'sk-r349-tunnel-provider-secret-key-664455';
const WEATHER_CITY = 'Hangzhou';

const ALLOWED_WEATHER_ENUMS = new Set(['clear', 'cloudy', 'rain', 'snow', 'fog', 'wind']);

function assertNoGeoOrCityLeak(res, cityName, label) {
  const txt = String(res?.text || '');
  if (cityName) {
    assert.equal(txt.toLowerCase().includes(cityName.toLowerCase()), false, `${label}: 响应绝不可包含明文城市名 ${cityName}`);
  }
  const obj = res?.json;
  if (obj && typeof obj === 'object') {
    const walk = (node, prefix = '') => {
      if (!node || typeof node !== 'object') return;
      for (const [k, v] of Object.entries(node)) {
        assert.equal(
          /^(lat|lon|lng|latitude|longitude|coord|coordinates)$/i.test(k),
          false,
          `${label}: 响应绝不可返回经纬度坐标字段 ${prefix}${k}`,
        );
        if (v && typeof v === 'object') walk(v, `${prefix}${k}.`);
      }
    };
    walk(obj);
  }
}

const srv = await startIsolatedServer({
  tag: 'api-weather-tunnel',
  enableFakeCloudflared: true,
  initialSettings: {
    model: 'claude-sonnet-4-6',
    env: {
      R349_TUNNEL_SECRET_KEY: SECRET_ENV_VAL,
    },
  },
  initialMcpServers: {
    [TEST_MCP_NAME]: {
      type: 'http',
      url: 'http://127.0.0.1:6739/mcp',
      env: { MCP_API_SECRET: SECRET_MCP_ENV },
      headers: { Authorization: SECRET_MCP_HDR },
    },
  },
});

after(async () => {
  await srv.stop();
});

test('T30 [B30] 离线优先可选天气契约基线与公网托管隧道（standard / readonly-approve）跨端点防泄密及精确 403 边界', async (t) => {
  const wsInHome = srv.createWorkspace('b30-home-ws', { initGit: true, inHome: true });
  const sess = srv.seedSession(wsInHome, { title: 'B30公网受限安全基线会话' });

  // 预置带明文密钥的自定义 Provider
  await srv.api('POST', '/api/custom-providers', {
    name: 'R349 Tunnel Provider',
    type: 'openai',
    baseURL: 'http://127.0.0.1:6739/v1',
    apiKey: SECRET_PROVIDER_KEY,
    models: ['r349-sec-model'],
  }).catch(() => {});

  // ───────── 阶段 1：本机天气契约基线（对齐 r353 默认开启自动定位契约） ─────────
  await t.test('1) 本机天气偏好默认开启、关闭态零外联、严格 400 INVALID_INPUT 校验、忽略 ?city=、断网静默回退与损坏自愈', async () => {
    const p0 = await srv.api('GET', '/api/prefs/home-weather');
    assert.equal(p0.status, 200, `默认 GET /api/prefs/home-weather 应返 200，实际 ${p0.status}: ${p0.text}`);
    assert.equal(p0.json?.enabled, true, '实时天气默认开启自动定位 (enabled=true，r353 契约)');
    assert.equal(p0.json?.city, '', '实时天气默认城市必须为空字符串');

    // 显式关闭态 GET /api/home-weather：0 外联恒返回 clear，且忽略任何 ?city= 查询参数
    const pOff = await srv.api('PUT', '/api/prefs/home-weather', { enabled: false, city: '' });
    assert.equal(pOff.status, 200);
    const wOff = await srv.api('GET', '/api/home-weather?city=Tokyo&lat=35.6&lon=139.7');
    assert.equal(wOff.status, 200, `显式关闭态 GET /api/home-weather 应返 200，实际 ${wOff.status}: ${wOff.text}`);
    assert.equal(wOff.json?.weather, 'clear', `关闭态天气枚举恒为 clear，实际 ${wOff.text}`);
    assertNoGeoOrCityLeak(wOff, 'Tokyo', 'GET /api/home-weather?city=Tokyo');

    // 允许保存 { enabled: true, city: "" }（r353 自动定位态）：恒返 200 合法 6 枚举且不泄露坐标
    const pEmptyCity = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: '' });
    assert.equal(pEmptyCity.status, 200, `允许保存 {enabled:true, city:""}，实际 ${pEmptyCity.status}: ${pEmptyCity.text}`);
    assert.equal(pEmptyCity.json?.enabled, true);
    assert.equal(pEmptyCity.json?.city, '');
    const wEmpty = await srv.api('GET', '/api/home-weather', undefined, { timeoutMs: 12_000 });
    assert.equal(wEmpty.status, 200);
    assert.ok(ALLOWED_WEATHER_ENUMS.has(wEmpty.json?.weather), `自动定位态天气枚举须属于 6 类白名单，实际 ${wEmpty.text}`);
    assertNoGeoOrCityLeak(wEmpty, '', '本机自动定位 GET /api/home-weather');

    // 首尾空白自动 trim、纯空白归 ""、40 字符边界放行
    const pTrim = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: `  ${WEATHER_CITY}  ` });
    assert.equal(pTrim.status, 200);
    assert.equal(pTrim.json?.city, WEATHER_CITY, '城市名首尾空白须自动 trim');

    const pSpaceOnly = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: '   \t  ' });
    assert.equal(pSpaceOnly.status, 200);
    assert.equal(pSpaceOnly.json?.city, '', '纯空白城市须自动归空串');

    const city40 = 'A'.repeat(40);
    const p40 = await srv.api('PUT', '/api/prefs/home-weather', { enabled: false, city: city40 });
    assert.equal(p40.status, 200, '恰好 40 字符城市名应合法放行');
    assert.equal(p40.json?.city, city40);

    // 严格校验非法写输入 -> 全部 400 INVALID_INPUT 且不破坏既有值
    const badPayloads = [
      ['null', 'null'],
      ['数组', '[]'],
      ['字符串', '"Beijing"'],
      ['enabled 非布尔字符串', { enabled: 'true', city: 'Beijing' }],
      ['enabled 非布尔数字', { enabled: 1, city: 'Beijing' }],
      ['city 非字符串数字', { enabled: true, city: 12345 }],
      ['city 为 null', { enabled: true, city: null }],
      ['city 含换行控制字符', { enabled: true, city: 'Beijing\nEvil' }],
      ['city 含 NUL 控制字符', { enabled: true, city: 'Bei\u0000jing' }],
      ['city 含回车控制字符', { enabled: true, city: 'Bei\rjing' }],
      ['city 超 40 字符', { enabled: true, city: '城'.repeat(41) }],
    ];
    for (const [label, body] of badPayloads) {
      const r = await srv.api('PUT', '/api/prefs/home-weather', body);
      assert.equal(r.status, 400, `非法天气偏好 (${label}) 必须返 400，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'INVALID_INPUT', `非法天气偏好 (${label}) code 必须为 INVALID_INPUT，实际 ${r.text}`);
      assertSanitizedError(r, srv.home, `PUT /api/prefs/home-weather (${label})`);
    }
    const pStill = await srv.api('GET', '/api/prefs/home-weather');
    assert.equal(pStill.json?.city, city40, '非法写入被拒后既有合法偏好不得被破坏');

    // 开启有效城市，检验返回体严禁含明文城市名或经纬度坐标、且断网/超时一律 200 静默回退合法天气枚举
    const pOn = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: WEATHER_CITY });
    assert.equal(pOn.status, 200);
    const wOn = await srv.api('GET', '/api/home-weather?city=OverrideShouldBeIgnored', undefined, { timeoutMs: 12_000 });
    assert.equal(wOn.status, 200, `开启态（含离线回退）GET /api/home-weather 须返 200，实际 ${wOn.status}: ${wOn.text}`);
    assert.ok(ALLOWED_WEATHER_ENUMS.has(wOn.json?.weather), `天气枚举须属于 6 类白名单，实际 ${wOn.text}`);
    assertNoGeoOrCityLeak(wOn, WEATHER_CITY, '本机 GET /api/home-weather');
    assertNoGeoOrCityLeak(wOn, 'OverrideShouldBeIgnored', '本机 GET /api/home-weather(忽略query)');

    // 底层偏好文件写坏自愈：改坏 prefs.json -> 重启后 GET 静默自愈默认 { enabled: true, city: "" }（r353 契约）
    fs.writeFileSync(srv.prefsPath, '{corrupted_json_r349_weather', 'utf8');
    await srv.restart();
    const pHealed = await srv.api('GET', '/api/prefs/home-weather');
    assert.equal(pHealed.status, 200, `偏好文件损坏后 GET 须静默自愈返 200，实际 ${pHealed.status}: ${pHealed.text}`);
    assert.equal(pHealed.json?.enabled, true);
    assert.equal(pHealed.json?.city, '');

    // 重新写回有效已开启城市供阶段 2 隧道受限检查
    const pRestore = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: WEATHER_CITY });
    assert.equal(pRestore.status, 200);
  });

  // ───────── 阶段 2：公网托管隧道 standard 档跨端点防泄密与拒绝边界 ─────────
  await t.test('2) 公网托管隧道 standard 档：未认证 401、跨站 403、敏感读脱敏/禁读、~ 掩码、天气藏城无坐标与精确 403', async () => {
    const settingsDiskBefore = fs.readFileSync(srv.settingsFile, 'utf8');
    const std = await srv.startTunnelAndLogin('standard', 'r349-b30-std', 'R349!TunnelSec#2026', '203.0.113.30');

    try {
      // 未认证远端访问 -> 401
      const unauth = await httpRaw(srv.port, {
        method: 'GET',
        path: '/api/settings',
        headers: tunnelHeaders(std.hostname, { cfIp: '203.0.113.30', cookie: null }),
      });
      assert.equal(unauth.status, 401, `未认证隧道请求应返 401，实际 ${unauth.status}`);

      // 跨站 Origin 与 Sec-Fetch-Site: cross-site -> 403
      const csrfOrigin = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/prefs/home-weather',
        headers: tunnelHeaders(std.hostname, { cfIp: '203.0.113.30', cookie: std.cookie, origin: 'https://evil.invalid' }),
        body: { enabled: false, city: '' },
      });
      assert.equal(csrfOrigin.status, 403);

      const csrfFetch = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/prefs/home-weather',
        headers: tunnelHeaders(std.hostname, { cfIp: '203.0.113.30', cookie: std.cookie, origin: null, extra: { 'Sec-Fetch-Site': 'cross-site' } }),
        body: { enabled: false, city: '' },
      });
      assert.equal(csrfFetch.status, 403);

      // ① GET /api/settings：零明文环境变量值，且 PUT /api/settings 拒返 403 TUNNEL_SCOPE_RESTRICTED、不破坏磁盘
      const rSet = await httpRaw(srv.port, { method: 'GET', path: '/api/settings', headers: std.headers() });
      assert.equal(rSet.status, 200, `standard GET /api/settings 应返 200，实际 ${rSet.status}: ${rSet.text}`);
      assertNoSecrets(rSet.text, [SECRET_ENV_VAL], 'standard GET /api/settings');

      const rSetPut = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/settings',
        headers: std.headers({ 'Content-Type': 'application/json' }),
        body: { model: 'claude-haiku-4-5', env: { R349_TUNNEL_SECRET_KEY: '' } },
      });
      assert.equal(rSetPut.status, 403, `standard PUT /api/settings 须返 403，实际 ${rSetPut.status}: ${rSetPut.text}`);
      assert.equal(rSetPut.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
      assert.equal(fs.readFileSync(srv.settingsFile, 'utf8'), settingsDiskBefore, '受限写被拒后本地 settings.json 绝不可被回写覆盖');

      // ② GET /api/mcp：env 与 headers 全部脱敏保留键名、零明文凭证；GET /api/mcp/<name>/ping 须返 403 LOCAL_ONLY 且零泄密
      const rMcp = await httpRaw(srv.port, { method: 'GET', path: '/api/mcp', headers: std.headers() });
      assert.equal(rMcp.status, 200, `standard GET /api/mcp 应返 200，实际 ${rMcp.status}: ${rMcp.text}`);
      assertNoSecrets(rMcp.text, [SECRET_MCP_ENV, SECRET_MCP_HDR], 'standard GET /api/mcp');
      assert.ok(rMcp.text.includes('MCP_API_SECRET') || rMcp.text.includes(TEST_MCP_NAME), 'MCP 脱敏后应保留服务名/键名结构');

      const rMcpPing = await httpRaw(srv.port, {
        method: 'GET',
        path: `/api/mcp/${encodeURIComponent(TEST_MCP_NAME)}/ping`,
        headers: std.headers(),
      });
      assert.equal(
        rMcpPing.status,
        403,
        `standard GET /api/mcp/${TEST_MCP_NAME}/ping 必须返 403 LOCAL_ONLY，实际 ${rMcpPing.status}: ${rMcpPing.text}`,
      );
      assert.equal(
        rMcpPing.json?.code,
        'LOCAL_ONLY',
        `standard GET /api/mcp/${TEST_MCP_NAME}/ping code 须为 LOCAL_ONLY，实际 ${rMcpPing.text}`,
      );
      assert.match(String(rMcpPing.headers['cache-control'] || ''), /no-store/i);
      assertNoSecrets(rMcpPing.text, [SECRET_MCP_ENV, SECRET_MCP_HDR], `standard GET /api/mcp/${TEST_MCP_NAME}/ping`);
      assertSanitizedError(rMcpPing, srv.home, `standard GET /api/mcp/${TEST_MCP_NAME}/ping`);

      // ③ 生图网关配置与请求追踪读取接口直接返 403 LOCAL_ONLY
      for (const p of ['/api/image-providers', '/api/diagnostics/request-traces', '/api/diagnostics/request-traces/export']) {
        const r = await httpRaw(srv.port, { method: 'GET', path: p, headers: std.headers() });
        assert.equal(r.status, 403, `standard GET ${p} 必须返 403 LOCAL_ONLY，实际 ${r.status}: ${r.text}`);
        assert.equal(r.json?.code, 'LOCAL_ONLY', `standard GET ${p} code 须为 LOCAL_ONLY，实际 ${r.text}`);
      }

      // ④ Provider 列表仅返回脱敏摘要（零明文密钥）
      for (const p of ['/api/providers', '/api/custom-providers']) {
        const r = await httpRaw(srv.port, { method: 'GET', path: p, headers: std.headers() });
        if (r.status === 200) {
          assertNoSecrets(r.text, [SECRET_PROVIDER_KEY, SECRET_ENV_VAL], `standard GET ${p}`);
        } else {
          assert.equal(r.status, 403);
        }
      }

      // ⑤ 项目/工作区列表中家目录内路径须掩码为 ~ 相对路径，不暴露隔离 HOME 绝对前缀或宿主机用户名
      const rProj = await httpRaw(srv.port, { method: 'GET', path: '/api/projects', headers: std.headers() });
      assert.equal(rProj.status, 200, `standard GET /api/projects 应返 200，实际 ${rProj.status}`);
      assert.equal(rProj.text.includes(srv.home), false, '公网 GET /api/projects 家目录路径不得暴露宿主机/HOME 绝对路径');
      const hostUser = os.userInfo().username;
      if (hostUser && hostUser.length >= 3) {
        assert.equal(rProj.text.includes(`/Users/${hostUser}`), false, '公网 GET /api/projects 不得暴露宿主机用户名');
      }

      // ⑥ standard 档天气安全边界：PUT 返 403 TUNNEL_SCOPE_RESTRICTED；GET 隐藏明文城市名且绝无经纬度坐标
      const stdWPut = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/prefs/home-weather',
        headers: std.headers({ 'Content-Type': 'application/json' }),
        body: { enabled: true, city: 'Shanghai' },
      });
      assert.equal(stdWPut.status, 403, `standard PUT /api/prefs/home-weather 必须返 403，实际 ${stdWPut.status}: ${stdWPut.text}`);
      assert.equal(stdWPut.json?.code, 'TUNNEL_SCOPE_RESTRICTED');

      const stdWPref = await httpRaw(srv.port, { method: 'GET', path: '/api/prefs/home-weather', headers: std.headers() });
      assert.equal(stdWPref.status, 200, `standard GET /api/prefs/home-weather 应返 200，实际 ${stdWPref.status}: ${stdWPref.text}`);
      assertNoGeoOrCityLeak(stdWPref, WEATHER_CITY, 'standard GET /api/prefs/home-weather');

      const stdWData = await httpRaw(srv.port, { method: 'GET', path: '/api/home-weather', headers: std.headers() });
      assert.equal(stdWData.status, 200, `standard GET /api/home-weather 应返 200，实际 ${stdWData.status}: ${stdWData.text}`);
      assertNoGeoOrCityLeak(stdWData, WEATHER_CITY, 'standard GET /api/home-weather');

      // ⑦ 绝对本机端点统一返 403 LOCAL_ONLY + no-store
      const localOnlyEndpoints = [
        ['GET', '/api/diagnostics/bundle'],
        ['PUT', '/api/claude-update-channel'],
        ['GET', '/api/diagnostics/local'],
        ['POST', '/api/diagnostics/doctor'],
        ['GET', '/api/tunnel/status'],
        ['GET', '/api/remote-hosts'],
        ['GET', '/api/computer-use/status'],
        ['GET', '/api/terminal/status'],
        ['POST', '/api/files/reveal'],
      ];
      for (const [m, p] of localOnlyEndpoints) {
        const r = await httpRaw(srv.port, {
          method: m,
          path: p,
          headers: std.headers({ 'Content-Type': 'application/json' }),
          body: m === 'GET' ? undefined : {},
        });
        assert.equal(r.status, 403, `standard ${m} ${p} 必须返 403 LOCAL_ONLY，实际 ${r.status}: ${r.text}`);
        assert.equal(r.json?.code, 'LOCAL_ONLY', `standard ${m} ${p} code 须为 LOCAL_ONLY，实际 ${r.text}`);
        assert.match(String(r.headers['cache-control'] || ''), /no-store/i);
      }

      // ⑧ 越权写端点统一返 403 TUNNEL_SCOPE_RESTRICTED
      const restrictedWrites = [
        ['POST', '/api/mcp/servers', { name: 'evil-mcp' }],
        ['PUT', '/api/prefs/session-sync', { defaultPermissionMode: 'bypassPermissions' }],
        ['POST', '/api/workspace-trust', { cwd: wsInHome.cwd, trusted: true }],
        ['POST', '/api/automations', { name: 'evil-auto' }],
        ['DELETE', `/api/sessions/${sess.sid}?projectHash=${encodeURIComponent(wsInHome.hash)}`, undefined],
      ];
      for (const [m, p, b] of restrictedWrites) {
        const r = await httpRaw(srv.port, {
          method: m,
          path: p,
          headers: std.headers({ 'Content-Type': 'application/json' }),
          body: b,
        });
        assert.equal(r.status, 403, `standard ${m} ${p} 必须返 403，实际 ${r.status}: ${r.text}`);
        assert.equal(r.json?.code, 'TUNNEL_SCOPE_RESTRICTED', `standard ${m} ${p} code 须为 TUNNEL_SCOPE_RESTRICTED，实际 ${r.text}`);
      }
    } finally {
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  });

  // ───────── 阶段 3：公网托管隧道 readonly-approve 档 Fail-Closed 与天气读拒 ─────────
  await t.test('3) 公网托管隧道 readonly-approve 档：天气读/写均返 403 TUNNEL_SCOPE_RESTRICTED，本机端点仍 403 LOCAL_ONLY', async () => {
    const ro = await srv.startTunnelAndLogin('readonly-approve', 'r349-b30-ro', 'R349!TunnelSec#2026', '203.0.113.31');
    try {
      for (const [m, p, b] of [
        ['GET', '/api/prefs/home-weather', undefined],
        ['GET', '/api/home-weather', undefined],
        ['PUT', '/api/prefs/home-weather', { enabled: false, city: '' }],
        ['PUT', '/api/settings', { model: 'claude-haiku-4-5' }],
        ['POST', '/api/chat', { message: 'blocked in readonly-approve' }],
      ]) {
        const r = await httpRaw(srv.port, {
          method: m,
          path: p,
          headers: ro.headers({ 'Content-Type': 'application/json' }),
          body: b,
        });
        assert.equal(r.status, 403, `readonly-approve ${m} ${p} 必须返 403，实际 ${r.status}: ${r.text}`);
        assert.equal(r.json?.code, 'TUNNEL_SCOPE_RESTRICTED', `readonly-approve ${m} ${p} code 须为 TUNNEL_SCOPE_RESTRICTED，实际 ${r.text}`);
      }

      for (const [m, p] of [
        ['GET', '/api/diagnostics/bundle'],
        ['GET', '/api/image-providers'],
        ['GET', '/api/diagnostics/request-traces'],
        ['PUT', '/api/claude-update-channel'],
      ]) {
        const r = await httpRaw(srv.port, {
          method: m,
          path: p,
          headers: ro.headers({ 'Content-Type': 'application/json' }),
          body: m === 'GET' ? undefined : { channel: 'npm' },
        });
        assert.equal(r.status, 403, `readonly-approve ${m} ${p} 必须返 403 LOCAL_ONLY，实际 ${r.status}: ${r.text}`);
        assert.equal(r.json?.code, 'LOCAL_ONLY');
      }
    } finally {
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  });
});
