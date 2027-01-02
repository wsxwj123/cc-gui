// r398-remote-tunnel-accel 黑盒验收（B 组）：/api/bootstrap 聚合、三类未授权 Fail-Closed、分档隔离与登出清缓存
// 覆盖：T06–T09（BH-10、BH-11、BH-12、BH-15 服务端契约）
// 依据：.devflow/INTERFACE-r398-remote-tunnel-accel.md §2、§7、§8 B
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  httpRaw,
  startIsolatedServer,
  tunnelHeaders,
} from './helpers/harness.mjs';

const FORBIDDEN_UNAUTH_KEYS = [
  'projects',
  'projectsError',
  'prefs',
  'model',
  'provider',
  'sideBranches',
  'agentsActive',
  'permissionsPending',
  'partialErrors',
];

function assertNoStoreHeaders(res, label) {
  const cc = String(res.headers['cache-control'] || '').toLowerCase();
  assert.ok(
    cc.includes('no-store') && cc.includes('no-cache') && cc.includes('must-revalidate'),
    `${label}: Cache-Control 须含 no-store, no-cache, must-revalidate，实际=${res.headers['cache-control']}`,
  );
  assert.match(String(res.headers.pragma || ''), /no-cache/i, `${label}: 须含 Pragma: no-cache`);
  assert.equal(res.headers['set-cookie'], undefined, `${label}: /api/bootstrap 不得设置 Set-Cookie`);
}

function assertMinimalUnauthBootstrap(res, { expectedWindowRestricted, expectedViaTunnel, expectedIsLocal, label }) {
  assert.equal(res.status, 200, `${label}: 未授权态应返 HTTP 200，实际 ${res.status}: ${res.text}`);
  assertNoStoreHeaders(res, label);
  const j = res.json;
  assert.ok(j && typeof j === 'object', `${label}: 响应须为 JSON`);
  assert.equal(j.ok, true, `${label}: ok 须为 true`);
  assert.equal(j.authed, false, `${label}: authed 须为 false`);
  assert.equal(j.windowRestricted, expectedWindowRestricted, `${label}: windowRestricted 须为 ${expectedWindowRestricted}`);
  assert.equal(j.auth?.authed, false, `${label}: auth.authed 须为 false`);
  if (expectedViaTunnel !== undefined) assert.equal(j.auth?.viaTunnel, expectedViaTunnel, `${label}: auth.viaTunnel`);
  if (expectedIsLocal !== undefined) assert.equal(j.auth?.isLocal, expectedIsLocal, `${label}: auth.isLocal`);

  // 严禁包含任何已登录业务字段
  for (const k of FORBIDDEN_UNAUTH_KEYS) {
    assert.equal(k in j, false, `${label}: 未授权态严禁包含业务字段 ${k}`);
  }
  // health 仅含最小字段，不得泄露监听端口或实例指纹
  assert.equal(j.health?.ok, true, `${label}: health.ok 须为 true`);
  assert.equal(typeof j.health?.version, 'string', `${label}: health.version 须为字符串`);
  assert.equal(typeof j.health?.serverEpoch, 'string', `${label}: health.serverEpoch 须为字符串`);
  assert.equal('port' in (j.health || {}), false, `${label}: 未授权态 health 不得泄露监听端口`);
  assert.equal('instanceFingerprint' in (j.health || {}), false, `${label}: 未授权态 health 不得泄露 instanceFingerprint`);
}

// ===========================================================================
// T06 [BH-10] 三类未授权形态请求 GET /api/bootstrap 全部严格 Fail-Closed 零泄密
// ===========================================================================
test('T06 [BH-10] 已设密未登录隧道、未设密静态隧道与桌面无窗凭证本机浏览器均严格 Fail-Closed 零业务键', async () => {
  const srvManaged = await startIsolatedServer({ tag: 'boot-unauth-managed', enableFakeCloudflared: true });
  const srvNoPass = await startIsolatedServer({ tag: 'boot-unauth-nopass' });
  const srvTauri = await startIsolatedServer({ tag: 'boot-unauth-tauri', tauri: true });

  try {
    // 1) 已设密未登录公网托管隧道（无 Cookie 与伪造 Cookie）
    srvManaged.createWorkspace('secret-ws-managed');
    const tun = await srvManaged.startTunnel({ accessProfile: 'standard', slug: 'r398-unauth' });
    const rAnon = await httpRaw(srvManaged.port, {
      path: '/api/bootstrap',
      headers: tunnelHeaders(tun.hostname, { cfIp: '203.0.113.10' }),
    });
    assertMinimalUnauthBootstrap(rAnon, {
      expectedWindowRestricted: false,
      expectedViaTunnel: true,
      expectedIsLocal: false,
      label: '已设密未登录托管隧道',
    });
    assert.equal(rAnon.json.auth?.required, true);

    const rForged = await httpRaw(srvManaged.port, {
      path: '/api/bootstrap',
      headers: tunnelHeaders(tun.hostname, { cfIp: '203.0.113.11', cookie: 'cgui_token=forged.bad.sig' }),
    });
    assertMinimalUnauthBootstrap(rForged, {
      expectedWindowRestricted: false,
      expectedViaTunnel: true,
      expectedIsLocal: false,
      label: '伪造 Cookie 托管隧道',
    });

    // 2) 未设密码静态公网隧道
    srvNoPass.createWorkspace('secret-ws-nopass');
    const staticHost = srvNoPass.enableStaticTunnelNoPassword('nopass-r398.example.com');
    const rNoPass = await httpRaw(srvNoPass.port, {
      path: '/api/bootstrap',
      headers: tunnelHeaders(staticHost, { cfIp: '203.0.113.12' }),
    });
    assertMinimalUnauthBootstrap(rNoPass, {
      expectedWindowRestricted: false,
      expectedViaTunnel: true,
      expectedIsLocal: false,
      label: '未设密静态公网隧道',
    });

    // 3) 桌面宿主本机无窗口凭证浏览器 -> authed: false, windowRestricted: true
    srvTauri.createWorkspace('secret-ws-tauri');
    const rTauri = await httpRaw(srvTauri.port, {
      path: '/api/bootstrap',
      headers: {
        Host: `127.0.0.1:${srvTauri.port}`,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36',
      },
    });
    assertMinimalUnauthBootstrap(rTauri, {
      expectedWindowRestricted: true,
      expectedViaTunnel: false,
      expectedIsLocal: true,
      label: '桌面宿主本机无窗凭证浏览器',
    });
  } finally {
    await srvTauri.stop();
    await srvNoPass.stop();
    await srvManaged.stop();
  }
});

// ===========================================================================
// T07 [BH-11] 已登录公网 standard 与 readonly-approve 分档最小暴露、脱敏与禁 query 403
// ===========================================================================
test('T07 [BH-11] 已登录公网 standard 与 readonly-approve 分档最小暴露、家目录与城市脱敏、零密钥及带参 403 LOCAL_ONLY', async () => {
  const SECRET_API_KEY = 'sk-ant-r398-never-expose-987654';
  const TUNNEL_PASS = 'R398!BootPass#2026';
  const srv = await startIsolatedServer({
    tag: 'boot-profiles',
    enableFakeCloudflared: true,
    initialSettings: {
      model: 'claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: SECRET_API_KEY },
    },
  });

  try {
    // 创建工作区（刻意放在 $HOME 内部模拟宿主机家目录绝对路径，验证公网脱敏）
    const wsInHome = path.join(srv.home, 'r398-projects', 'alpha-app');
    fs.mkdirSync(wsInHome, { recursive: true });
    fs.writeFileSync(path.join(wsInHome, 'index.js'), 'export const a = 1;\n');
    const ws = srv.createWorkspace('ws-normal');
    // 写入典型偏好（天气城市 + 显示名 + 队列发送模式）
    await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: 'Hangzhou' });
    fs.writeFileSync(
      path.join(srv.home, '.claude-gui', 'prefs.json'),
      JSON.stringify({
        releaseNotesSeen: '0.2.525',
        displayName: 'AliceR398',
        busySendMode: 'queue',
        homeWeather: { enabled: true, city: 'Hangzhou' },
        hiddenProjects: [ws.hash],
      }, null, 2),
    );

    // --- 档位 1: standard ---
    const std = await srv.startTunnelAndLogin('standard', 'r398-std', TUNNEL_PASS, '203.0.113.21');
    const rStd = await httpRaw(srv.port, { path: '/api/bootstrap', headers: std.headers() });
    assert.equal(rStd.status, 200, `standard /api/bootstrap 应返 200: ${rStd.text}`);
    assertNoStoreHeaders(rStd, 'standard /api/bootstrap');
    const js = rStd.json;
    assert.equal(js.ok, true);
    assert.equal(js.authed, true);
    assert.equal(js.windowRestricted, false);
    assert.equal(js.auth?.accessProfile, 'standard');
    assert.equal(js.auth?.viaTunnel, true);
    assert.equal(typeof js.auth?.sessionExpiresAt, 'number');
    assert.ok(Array.isArray(js.projects), 'projects 须为数组');
    assert.equal(js.projectsError, null, '正常读取时 projectsError 须为 null');
    assert.ok(Array.isArray(js.agentsActive?.agents), 'agentsActive.agents 须为数组');
    assert.equal(typeof js.agentsActive?.sources?.chatProcesses, 'number');
    assert.equal(typeof js.agentsActive?.sources?.cliSessions, 'number');
    assert.ok(Array.isArray(js.prefs?.pinned?.projects) && Array.isArray(js.prefs?.pinned?.sessions), 'prefs.pinned 须含 { projects, sessions }');
    assert.equal(js.prefs?.homeWeather?.city, '', 'standard 下 homeWeather.city 必须脱敏为空串');
    assert.equal(typeof js.prefs?.homeWeather?.cityMasked, 'boolean', 'homeWeather 须带 cityMasked 布尔字段');
    assert.equal(rStd.text.includes(srv.home), false, 'standard 响应严禁泄露宿主机家目录绝对路径');
    assert.equal(rStd.text.includes('Hangzhou'), false, 'standard 响应严禁泄露城市明文');
    assert.equal(rStd.text.includes(SECRET_API_KEY), false, '响应严禁泄露 API Key');
    assert.equal(rStd.text.includes(TUNNEL_PASS), false, '响应严禁泄露隧道密码');

    // standard 带任意非空查询参数 -> 403 LOCAL_ONLY + no-store
    for (const badQs of ['?foo=1', '?a=', '?x']) {
      const rQ = await httpRaw(srv.port, { path: `/api/bootstrap${badQs}`, headers: std.headers() });
      assert.equal(rQ.status, 403, `standard 带参数 ${badQs} 必须返 403，实际 ${rQ.status}: ${rQ.text}`);
      assert.equal(rQ.json?.code, 'LOCAL_ONLY', `standard 带参数 ${badQs} code 须为 LOCAL_ONLY`);
      assert.match(String(rQ.headers['cache-control'] || ''), /no-store/i);
    }

    // --- 档位 2: readonly-approve ---
    const ro = await srv.startTunnelAndLogin('readonly-approve', 'r398-ro', TUNNEL_PASS, '203.0.113.22');
    const rRo = await httpRaw(srv.port, { path: '/api/bootstrap', headers: ro.headers() });
    assert.equal(rRo.status, 200, `readonly-approve /api/bootstrap 应返 200: ${rRo.text}`);
    assertNoStoreHeaders(rRo, 'readonly-approve /api/bootstrap');
    const jr = rRo.json;
    assert.equal(jr.ok, true);
    assert.equal(jr.authed, true);
    assert.equal(jr.auth?.accessProfile, 'readonly-approve');
    assert.equal(jr.provider, null, 'readonly-approve 下 provider 必须为 null');
    assert.ok(jr.prefs && typeof jr.prefs === 'object', 'readonly-approve 下 prefs 须为对象');
    const allowedRoPrefKeys = new Set(['displayName', 'busySendMode']);
    for (const key of Object.keys(jr.prefs)) {
      assert.ok(allowedRoPrefKeys.has(key), `readonly-approve 下 prefs 不得包含受限字段 "${key}"`);
    }
    assert.equal(rRo.text.includes(srv.home), false, 'readonly-approve 响应严禁泄露宿主机家目录路径');
    assert.equal(rRo.text.includes(SECRET_API_KEY), false, 'readonly-approve 响应严禁泄露密钥');

    const rRoQ = await httpRaw(srv.port, { path: '/api/bootstrap?foo=1', headers: ro.headers() });
    assert.equal(rRoQ.status, 403, 'readonly-approve 带参须返 403');
    assert.equal(rRoQ.json?.code, 'LOCAL_ONLY');
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T08 [BH-12] 本机直连完整聚合、HEAD/405 限制、并发一致性与局部故障降级
// ===========================================================================
test('T08 [BH-12] 本机直连 GET/HEAD 完整聚合、忽略无关查询、非只读方法 405、并发一致性与局部故障降级', async () => {
  const srv = await startIsolatedServer({ tag: 'boot-local' });
  const projectsDir = path.join(srv.home, '.claude', 'projects');

  try {
    srv.createWorkspace('local-ws');

    // 1) 本机无参与带无关查询参数均返 200 完整载荷
    for (const ep of ['/api/bootstrap', '/api/bootstrap?ignored=1']) {
      const r = await httpRaw(srv.port, { path: ep });
      assert.equal(r.status, 200, `${ep} 应返 200: ${r.text}`);
      assertNoStoreHeaders(r, ep);
      const j = r.json;
      assert.equal(j.ok, true);
      assert.equal(j.authed, true);
      assert.equal(j.windowRestricted, false);
      assert.equal(j.auth?.isLocal, true);
      assert.equal(j.health?.ok, true);
      assert.equal(j.health?.port, srv.port);
      assert.match(String(j.health?.instanceFingerprint || ''), /^[0-9a-f]{16}$/i, '本机已授权 health 须含 16 位 hex 实例指纹');
      assert.ok(Array.isArray(j.projects) && j.projects.length >= 1, 'projects 应含已创建工作区');
      assert.equal(j.projectsError, null);
      assert.ok(j.prefs && typeof j.prefs === 'object');
      assert.ok(j.model && typeof j.model === 'object');
      assert.ok(j.provider && typeof j.provider === 'object');
      assert.ok(Array.isArray(j.sideBranches));
      assert.ok(Array.isArray(j.agentsActive?.agents));
      assert.ok(Array.isArray(j.permissionsPending));
      assert.deepEqual(j.partialErrors, [], '正常态 partialErrors 应为空数组');
    }

    // 2) HEAD 支持且空响应体
    const rHead = await httpRaw(srv.port, { method: 'HEAD', path: '/api/bootstrap' });
    assert.equal(rHead.status, 200, `HEAD /api/bootstrap 应返 200，实际 ${rHead.status}`);
    assert.equal(rHead.body.length, 0);
    assertNoStoreHeaders(rHead, 'HEAD /api/bootstrap');

    // 3) 非 GET/HEAD 方法 -> 405 Method Not Allowed
    for (const m of ['POST', 'PUT', 'DELETE']) {
      const rMethod = await httpRaw(srv.port, { method: m, path: '/api/bootstrap', body: m === 'DELETE' ? undefined : {} });
      assert.equal(rMethod.status, 405, `${m} /api/bootstrap 应返 405，实际 ${rMethod.status}: ${rMethod.text}`);
      assert.match(String(rMethod.headers['cache-control'] || ''), /no-store/i);
    }

    // 4) 8 路并发 GET /api/bootstrap（single-flight 稳定性与一致返回）
    const batch = await Promise.all(
      Array.from({ length: 8 }, () => httpRaw(srv.port, { path: '/api/bootstrap' })),
    );
    for (const [i, res] of batch.entries()) {
      assert.equal(res.status, 200, `并发第 ${i + 1} 路应返 200`);
      assert.equal(res.json?.authed, true);
      assert.equal(res.json?.health?.serverEpoch, batch[0].json?.health?.serverEpoch);
    }

    // 5) 局部异常降级（非 root POSIX 下临时剥夺 projects 目录读权限 -> projects: null + projectsError.code='no-disk-access' 或 partialErrors，整体仍 200）
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(projectsDir, 0o000);
      try {
        const rDeg = await httpRaw(srv.port, { path: '/api/bootstrap' });
        assert.equal(rDeg.status, 200, `projects 目录不可读时 /api/bootstrap 整体仍须返 200，实际 ${rDeg.status}`);
        assert.equal(rDeg.json?.authed, true);
        const handledDiskErr = rDeg.json?.projects === null
          && (rDeg.json?.projectsError?.code === 'no-disk-access' || (Array.isArray(rDeg.json?.partialErrors) && rDeg.json.partialErrors.length > 0));
        assert.equal(handledDiskErr, true, `projects 读取受拒须降级为 projects:null 并给出 projectsError 或 partialErrors，实际=${JSON.stringify({ projects: rDeg.json?.projects, projectsError: rDeg.json?.projectsError, partialErrors: rDeg.json?.partialErrors })}`);
      } finally {
        fs.chmodSync(projectsDir, 0o755);
      }
    }
  } finally {
    try { fs.chmodSync(projectsDir, 0o755); } catch { /* ignore */ }
    await srv.stop();
  }
});

// ===========================================================================
// T09 [BH-15 服务端契约] POST /api/logout 响应携带 Clear-Site-Data: "cache" 与吊销 Cookie
// ===========================================================================
test('T09 [BH-15] POST /api/logout 返回 Clear-Site-Data: "cache"（不删 storage）并立即吊销当前会话 Cookie', async () => {
  const srv = await startIsolatedServer({ tag: 'boot-logout', enableFakeCloudflared: true });
  try {
    const tun = await srv.startTunnelAndLogin('standard', 'r398-logout', 'R398!Logout#2026', '203.0.113.30');

    const before = await httpRaw(srv.port, { path: '/api/bootstrap', headers: tun.headers() });
    assert.equal(before.status, 200);
    assert.equal(before.json?.authed, true);

    const outRes = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/logout',
      headers: tun.headers(),
    });
    assert.equal(outRes.status, 200, `POST /api/logout 应返 200，实际 ${outRes.status}: ${outRes.text}`);

    const csd = String(outRes.headers['clear-site-data'] || '');
    assert.match(csd, /"cache"/i, `POST /api/logout 须携带 Clear-Site-Data: "cache"，实际=${csd}`);
    assert.equal(/"storage"/i.test(csd), false, `Clear-Site-Data 不得清除浏览器本地 storage，实际=${csd}`);

    const setCookies = Array.isArray(outRes.headers['set-cookie'])
      ? outRes.headers['set-cookie']
      : (outRes.headers['set-cookie'] ? [outRes.headers['set-cookie']] : []);
    assert.ok(
      setCookies.some((c) => /cgui_token=/i.test(c) && (/max-age=0/i.test(c) || /expires=thu,\s*01\s*jan\s*1970/i.test(c) || /cgui_token=;/i.test(c))),
      `POST /api/logout 须下发清除会话 Cookie 的 Set-Cookie，实际=${JSON.stringify(setCookies)}`,
    );

    // 登出后原 Cookie 访问 /api/bootstrap 须回到未授权最小响应
    const after = await httpRaw(srv.port, { path: '/api/bootstrap', headers: tun.headers() });
    assertMinimalUnauthBootstrap(after, {
      expectedWindowRestricted: false,
      expectedViaTunnel: true,
      expectedIsLocal: false,
      label: '登出后旧 Cookie 访问 /api/bootstrap',
    });
  } finally {
    await srv.stop();
  }
});
