// r338 黑盒验收（一）：通用响应头、来源/代理源隔离、桌面宿主单值凭证、URL 协议/特权端口边界与调试端口侧路封堵（T01–T04）
// 依据：.devflow/r338-unified-embedded-browser-接口.md（§1.1, §1.2, §2.1, §2.4, §2.5, §4.2）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LAN_IP,
  assertErrorJson,
  assertNoStoreJson,
  httpRaw,
  startIsolatedServer,
} from './helpers/harness.mjs';
import { createTargetServer } from './helpers/target-server.mjs';

const srv = await startIsolatedServer({ tag: 'api01' });
const target = await createTargetServer();

after(async () => {
  await target.close();
  await srv.stop();
});

test('T01 [安全·通用响应头、回环隔离、Origin/Sec-Fetch-Site 与活跃预览隔离代理源拦截]（§1.1）', async () => {
  // 1) 全部新旧接口（2xx / 4xx）均须带 Cache-Control: no-store
  const statusOk = await srv.api('GET', '/api/managed-browser/status');
  assert.equal(statusOk.status, 200);
  assertNoStoreJson(statusOk, 'GET /status');

  // 2) Sec-Fetch-Site: cross-site / same-site 一律 403；same-origin / none 放行
  const mbChecks = [
    ['GET', '/api/managed-browser/status', undefined],
    ['POST', '/api/managed-browser/launch', { profileId: 'default' }],
    ['POST', '/api/managed-browser/switch-mode', { profileId: 'default', mode: 'window' }],
    ['POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' }],
  ];
  for (const sfs of ['cross-site', 'same-site']) {
    for (const [m, p, b] of mbChecks) {
      const r = await srv.api(m, p, b, { 'Sec-Fetch-Site': sfs });
      assertErrorJson(r, 403, 'MB_LOCAL_ONLY', `${m} ${p} (Sec-Fetch-Site=${sfs})`);
    }
    const pv = await srv.api('POST', '/api/web-preview/session', { url: `${target.baseURL}/page-a` }, { 'Sec-Fetch-Site': sfs });
    assertErrorJson(pv, 403, 'PREVIEW_LOCAL_ONLY', `POST /web-preview/session (${sfs})`);
  }

  for (const sfs of ['same-origin', 'none']) {
    const ok = await srv.api('GET', '/api/managed-browser/status', undefined, { 'Sec-Fetch-Site': sfs });
    assert.equal(ok.status, 200, `Sec-Fetch-Site=${sfs} 应放行 200，实际 ${ok.status}`);
    assertNoStoreJson(ok, `status (${sfs})`);
  }

  // 3) 跨站与异端口 Origin 一律 403
  for (const badOrigin of ['https://evil.example', `http://127.0.0.1:${target.port}`, 'http://localhost:9999']) {
    for (const [m, p, b] of mbChecks) {
      const r = await srv.api(m, p, b, { Origin: badOrigin });
      assert.equal(r.status, 403, `跨源 Origin=${badOrigin} 访问 ${m} ${p} 须返 403，实际 ${r.status}: ${r.text}`);
      assertNoStoreJson(r, `bad origin ${m} ${p}`);
      assert.equal(r.json?.ok, false);
    }
    const pvBad = await srv.api('POST', '/api/web-preview/session', { url: `${target.baseURL}/page-a` }, { Origin: badOrigin });
    assert.equal(pvBad.status, 403, `跨源 Origin=${badOrigin} 访问 /web-preview/session 须返 403`);
    assertNoStoreJson(pvBad, 'bad origin web-preview');
  }

  // 4) 来自活跃本地网页预览隔离代理源（proxyOrigin）的请求一律 403
  const pvSession = await srv.api('POST', '/api/web-preview/session', { url: `${target.baseURL}/page-a` });
  assert.equal(pvSession.status, 200, `创建本地预览会话须返 200，实际 ${pvSession.status}: ${pvSession.text}`);
  const proxyOrigin = pvSession.json?.proxyOrigin;
  assert.ok(proxyOrigin && proxyOrigin !== srv.baseURL, `应返回独立 proxyOrigin，实际 ${proxyOrigin}`);
  try {
    for (const [m, p, b] of mbChecks) {
      const r = await srv.api(m, p, b, { Origin: proxyOrigin });
      assert.equal(r.status, 403, `预览代理源 Origin=${proxyOrigin} 访问 ${m} ${p} 须返 403，实际 ${r.status}`);
      assertNoStoreJson(r, `proxyOrigin ${m} ${p}`);
    }
    const pvFromProxy = await srv.api('POST', '/api/web-preview/session', { url: `${target.baseURL}/page-b` }, { Origin: proxyOrigin });
    assert.equal(pvFromProxy.status, 403, `预览代理源访问 /web-preview/session 须返 403`);
    assertNoStoreJson(pvFromProxy, 'proxyOrigin web-preview');
  } finally {
    await srv.api('DELETE', '/api/web-preview/session');
  }

  // 5) 边缘代理标记头（如 CF-Connecting-IP / X-Forwarded-For）-> 403
  for (const edgeHdr of [
    { 'CF-Connecting-IP': '203.0.113.10' },
    { 'X-Forwarded-For': '203.0.113.10' },
  ]) {
    const r1 = await srv.api('POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' }, edgeHdr);
    assertErrorJson(r1, 403, 'MB_LOCAL_ONLY', `边缘代理头 ${JSON.stringify(edgeHdr)} 访问 canvas/ticket`);
    const r2 = await srv.api('POST', '/api/web-preview/session', { url: `${target.baseURL}/page-a` }, edgeHdr);
    assertErrorJson(r2, 403, 'PREVIEW_LOCAL_ONLY', `边缘代理头 ${JSON.stringify(edgeHdr)} 访问 web-preview`);
  }

  // 6) 非本机局域网套接字访问新增端点 -> 403 MB_LOCAL_ONLY
  if (LAN_IP) {
    const lanSrv = await startIsolatedServer({ tag: 't01-lan', host: '0.0.0.0' });
    try {
      const login = await httpRaw(lanSrv.port, {
        target: LAN_IP,
        method: 'POST',
        path: '/api/login',
        body: { password: lanSrv.lanPassword },
        headers: {
          Host: `${LAN_IP}:${lanSrv.port}`,
          Origin: `http://${LAN_IP}:${lanSrv.port}`,
          'Content-Type': 'application/json',
        },
      });
      assert.equal(login.status, 200, `LAN 登录应返 200，实际 ${login.status}`);
      const cookie = String(login.headers['set-cookie']?.[0] || '').split(';')[0];
      assert.ok(cookie, 'LAN 登录应返回 Cookie');

      for (const [m, p, b] of [
        ['POST', '/api/managed-browser/switch-mode', { profileId: 'default', mode: 'window' }],
        ['POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' }],
      ]) {
        const r = await httpRaw(lanSrv.port, {
          target: LAN_IP,
          method: m,
          path: p,
          body: b,
          headers: {
            Host: `${LAN_IP}:${lanSrv.port}`,
            Origin: `http://${LAN_IP}:${lanSrv.port}`,
            Cookie: cookie,
            'Content-Type': 'application/json',
          },
        });
        assertErrorJson(r, 403, 'MB_LOCAL_ONLY', `LAN ${m} ${p}`);
      }
    } finally {
      await lanSrv.stop();
    }
  }
});

test('T02 [安全·原生桌面宿主单值 X-CGUI-Grant-Token、禁 URL/Cookie 凭证与请求体/参数校验]（§1.1, §2.1, §2.4, §2.5）', async () => {
  const tauriSrv = await startIsolatedServer({ tag: 't02-tauri', tauri: true });
  try {
    const token = await tauriSrv.getGrantToken();
    assert.ok(typeof token === 'string' && token.length >= 32, `桌面宿主应下发 >=32 字符 grant token，实际 ${token}`);

    const protectedNewAndUpdated = [
      ['POST', '/api/managed-browser/launch', { profileId: 'default', mode: 'embedded' }],
      ['POST', '/api/managed-browser/switch-mode', { profileId: 'default', mode: 'window' }],
      ['POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' }],
    ];

    // 1) 缺头、错头、同名重复头、URL 查询参数与 Cookie 传递 -> 一律 403 MB_GRANT_FORBIDDEN
    for (const [m, p, b] of protectedNewAndUpdated) {
      const noHdr = await tauriSrv.api(m, p, b);
      assertErrorJson(noHdr, 403, 'MB_GRANT_FORBIDDEN', `[缺头] ${m} ${p}`);

      const badHdr = await tauriSrv.api(m, p, b, { 'X-CGUI-Grant-Token': '0'.repeat(64) });
      assertErrorJson(badHdr, 403, 'MB_GRANT_FORBIDDEN', `[错头] ${m} ${p}`);

      const dupHdr = await httpRaw(tauriSrv.port, {
        method: m,
        path: p,
        body: b,
        headers: {
          'Content-Type': 'application/json',
          'X-CGUI-Grant-Token': [token, token],
        },
      });
      assertErrorJson(dupHdr, 403, 'MB_GRANT_FORBIDDEN', `[重复同名头] ${m} ${p}`);

      const viaQuery = await tauriSrv.api(m, `${p}?token=${encodeURIComponent(token)}&grant=${encodeURIComponent(token)}`, b);
      assertErrorJson(viaQuery, 403, 'MB_GRANT_FORBIDDEN', `[URL查询传凭证] ${m} ${p}`);

      const viaCookie = await tauriSrv.api(m, p, b, { Cookie: `cgui_grant=${token}; X-CGUI-Grant-Token=${token}` });
      assertErrorJson(viaCookie, 403, 'MB_GRANT_FORBIDDEN', `[Cookie传凭证] ${m} ${p}`);
    }

    // 2) 免凭证低敏端点仍放行 200
    const st = await tauriSrv.api('GET', '/api/managed-browser/status');
    assert.equal(st.status, 200);
    assertNoStoreJson(st, 'tauri GET /status');
    const cl = await tauriSrv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    assert.equal(cl.status, 200);
    assertNoStoreJson(cl, 'tauri POST /close');

    // 3) 有效单值头通过鉴权（未运行态 switch-mode / canvas/ticket 返回 409 MB_BROWSER_NOT_RUNNING 而非 403）
    const authHeaders = { 'X-CGUI-Grant-Token': token };
    const swIdle = await tauriSrv.api('POST', '/api/managed-browser/switch-mode', { profileId: 'default', mode: 'window' }, authHeaders);
    assertErrorJson(swIdle, 409, 'MB_BROWSER_NOT_RUNNING', '单值有效头 switch-mode 未运行');
    const tkIdle = await tauriSrv.api('POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' }, authHeaders);
    assertErrorJson(tkIdle, 409, 'MB_BROWSER_NOT_RUNNING', '单值有效头 canvas/ticket 未运行');

    // 4) 媒体类型 415、请求体超 8 KiB 413、非法 JSON / 非纯对象 / 非法字段 400
    for (const ep of ['/api/managed-browser/launch', '/api/managed-browser/switch-mode', '/api/managed-browser/canvas/ticket']) {
      const wrongCt = await httpRaw(tauriSrv.port, {
        method: 'POST',
        path: ep,
        body: '{}',
        headers: { 'Content-Type': 'text/plain', ...authHeaders },
      });
      assertErrorJson(wrongCt, 415, 'MB_UNSUPPORTED_MEDIA_TYPE', `415 ${ep}`);

      const tooBig = await httpRaw(tauriSrv.port, {
        method: 'POST',
        path: ep,
        body: JSON.stringify({ pad: 'A'.repeat(9000) }),
        headers: { 'Content-Type': 'application/json', ...authHeaders },
      });
      assertErrorJson(tooBig, 413, 'MB_PAYLOAD_TOO_LARGE', `413 ${ep}`);

      const badJson = await httpRaw(tauriSrv.port, {
        method: 'POST',
        path: ep,
        body: '{"profileId":',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
      });
      assertErrorJson(badJson, 400, 'MB_INVALID_INPUT', `400 bad JSON ${ep}`);

      const arrBody = await tauriSrv.api('POST', ep, ['default'], authHeaders);
      assertErrorJson(arrBody, 400, 'MB_INVALID_INPUT', `400 array ${ep}`);
    }

    // 5) 非法 profileId、非法 mode、自定义可执行路径字段 -> 400 MB_INVALID_INPUT
    const invalidInputs = [
      ['/api/managed-browser/launch', { profileId: '../escape' }],
      ['/api/managed-browser/launch', { profileId: 'UPPER' }],
      ['/api/managed-browser/launch', { profileId: 'default', mode: 'popup' }],
      ['/api/managed-browser/launch', { profileId: 'default', executablePath: '/bin/sh' }],
      ['/api/managed-browser/launch', { profileId: 'default', binaryPath: '/bin/sh' }],
      ['/api/managed-browser/launch', { profileId: 'default', chromePath: '/bin/sh' }],
      ['/api/managed-browser/launch', { profileId: 'default', browserPath: '/bin/sh' }],
      ['/api/managed-browser/launch', { profileId: 'default', execPath: '/bin/sh' }],
      ['/api/managed-browser/switch-mode', { profileId: 'default' }],
      ['/api/managed-browser/switch-mode', { profileId: 'default', mode: 'headless' }],
      ['/api/managed-browser/canvas/ticket', { profileId: '../bad' }],
    ];
    for (const [ep, body] of invalidInputs) {
      const r = await tauriSrv.api('POST', ep, body, authHeaders);
      assertErrorJson(r, 400, 'MB_INVALID_INPUT', `${ep} ${JSON.stringify(body)}`);
    }
  } finally {
    await tauriSrv.stop();
  }
});

test('T03 [安全·统一目标 URL 协议、未指定网段、云元数据与回环族非默认 <1024 特权端口拦截]（§1.2）', async () => {
  // 1) 非白名单协议 / 含 @ 凭据 / 反斜杠 / 端口 0 / 超长 / 控制符 -> 400 MB_URL_FORBIDDEN
  const badUrlList = [
    'file:///etc/passwd',
    'chrome://settings',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'view-source:http://127.0.0.1/',
    'ftp://127.0.0.1/file',
    `http://user:pass@127.0.0.1:${target.port}/`,
    `http://127.0.0.1:${target.port}\\evil`,
    'http://127.0.0.1:0/',
    `http://127.0.0.1:${target.port}/a\nb`,
    `http://127.0.0.1:${target.port}/${'x'.repeat(2100)}`,
    'http://a..b.localhost:3000/',
  ];
  for (const url of badUrlList) {
    const r = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default', url });
    assertErrorJson(r, 400, 'MB_URL_FORBIDDEN', `launch bad url ${url}`);
  }

  // 2) 未指定网段 0.0.0.0/8 / [::] / 映射、云元数据、回环族受保护端口与非协议默认 <1024 特权端口 -> 403 MB_TARGET_FORBIDDEN
  const forbiddenTargets = [
    // 未指定地址全部端口
    `http://0.0.0.0:${target.port}/`,
    'http://0.0.0.0:80/',
    `http://0.1.2.3:${target.port}/`,
    `http://[::]:${target.port}/`,
    `http://[::ffff:0.0.0.0]:${target.port}/`,
    `http://[2002:0000:0000::]:${target.port}/`,
    // 云元数据全部端口
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/',
    // 回环族受保护端口（应用端口 + 内置代理端口）
    `http://127.0.0.1:${srv.port}/api/health`,
    `http://localhost:${srv.port}/api/health`,
    `http://localhost.:${srv.port}/api/health`,
    `http://app.localhost:${srv.port}/api/health`,
    `http://127.0.0.2:${srv.port}/api/health`,
    `http://127.1:${srv.port}/api/health`,
    `http://0177.0.0.1:${srv.port}/api/health`,
    `http://0x7f000001:${srv.port}/api/health`,
    `http://[::1]:${srv.port}/api/health`,
    `http://[::ffff:127.0.0.1]:${srv.port}/api/health`,
    `http://[::ffff:127.0.0.2]:${srv.port}/api/health`,
    `http://[2002:7f00:0001::]:${srv.port}/api/health`,
    `http://127.0.0.1:${srv.oaProxyPort}/`,
    `http://127.0.0.1:${srv.anProxyPort}/`,
    `http://127.0.0.1:${srv.gmProxyPort}/`,
    // 回环族非协议默认 <1024 特权端口（http 仅允 80，https 仅允 443）
    'http://localhost:22/',
    'http://localhost.:22/',
    'http://app.localhost:22/',
    'http://127.0.0.1:22/',
    'http://127.0.0.2:443/',
    'http://127.1:443/',
    'https://localhost:80/',
    'https://127.0.0.1:80/',
    'http://[::1]:22/',
    'http://[::ffff:127.0.0.1]:22/',
    'http://[2002:7f00:0001::]:22/',
  ];
  for (const url of forbiddenTargets) {
    const r = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default', url });
    assertErrorJson(r, 403, 'MB_TARGET_FORBIDDEN', `launch forbidden target ${url}`);
  }

  // 3) 启动合法实例后，再抽检 navigate 与 tabs/new 均强制执行同样安全规则，并放行合法本地开发端口
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'embedded',
    url: `${target.appLocalhostURL}/page-a`,
  });
  assert.equal(launched.status, 200, `合法 app.localhost 端口 launch 须放行 200，实际 ${launched.status}: ${launched.text}`);
  try {
    for (const ep of ['/api/managed-browser/navigate', '/api/managed-browser/tabs/new']) {
      const rBadProto = await srv.api('POST', ep, { profileId: 'default', url: 'chrome://version' });
      assertErrorJson(rBadProto, 400, 'MB_URL_FORBIDDEN', `${ep} chrome://`);

      const rPriv = await srv.api('POST', ep, { profileId: 'default', url: 'http://127.0.0.2:443/' });
      assertErrorJson(rPriv, 403, 'MB_TARGET_FORBIDDEN', `${ep} 127.0.0.2:443`);

      const rHttps80 = await srv.api('POST', ep, { profileId: 'default', url: 'https://localhost:80/' });
      assertErrorJson(rHttps80, 403, 'MB_TARGET_FORBIDDEN', `${ep} https://localhost:80`);

      const rSelf = await srv.api('POST', ep, { profileId: 'default', url: `http://[2002:7f00:0001::]:${srv.port}/` });
      assertErrorJson(rSelf, 403, 'MB_TARGET_FORBIDDEN', `${ep} 6to4 self port`);
    }

    const navOk = await srv.api('POST', '/api/managed-browser/navigate', {
      profileId: 'default',
      url: `${target.baseURL}/page-b`,
    });
    assert.equal(navOk.status, 200, `合法开发端口 navigate 须放行 200，实际 ${navOk.status}: ${navOk.text}`);
  } finally {
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
  }
});

test('T04 [安全·活跃受管浏览器动态调试端口侧路封堵（managed-browser & web-preview 双端拦截且零端口泄漏）]（§1.2, §4.2）', async () => {
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'embedded',
    url: `${target.baseURL}/page-a`,
  });
  assert.equal(launched.status, 200, `launch 须返 200，实际 ${launched.status}: ${launched.text}`);

  try {
    // 1) 公开响应绝不泄露 debugPort
    assert.equal('debugPort' in launched.json, false, 'launch 响应不得泄露 debugPort');
    assert.equal(launched.text.includes('debugPort'), false);
    const st = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(st.status, 200);
    assert.equal(st.text.includes('debugPort'), false, 'status 响应不得泄露 debugPort');

    // 从隔离档案目录读取当前活跃受管 Chrome 的动态调试端口
    const portFile = path.join(srv.profilesRoot, 'default', 'DevToolsActivePort');
    assert.ok(fs.existsSync(portFile), `受管档案目录应存在 DevToolsActivePort: ${portFile}`);
    const debugPort = Number(fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0]);
    assert.ok(Number.isInteger(debugPort) && debugPort >= 1024 && debugPort <= 65535, `读取到有效 debugPort: ${debugPort}`);

    // 2) 受管浏览器 navigate / tabs/new 严禁访问自身动态调试端口（含 IPv4 / localhost / IPv6 / IPv4-mapped）
    const cdpTargets = [
      `http://127.0.0.1:${debugPort}/json/list`,
      `http://localhost:${debugPort}/json/version`,
      `http://localhost.:${debugPort}/`,
      `http://[::1]:${debugPort}/json/list`,
      `http://[::ffff:127.0.0.1]:${debugPort}/json/list`,
    ];
    for (const url of cdpTargets) {
      const rNav = await srv.api('POST', '/api/managed-browser/navigate', { profileId: 'default', url });
      assertErrorJson(rNav, 403, 'MB_TARGET_FORBIDDEN', `navigate 调试端口 ${url}`);
      const rTab = await srv.api('POST', '/api/managed-browser/tabs/new', { profileId: 'default', url });
      assertErrorJson(rTab, 403, 'MB_TARGET_FORBIDDEN', `tabs/new 调试端口 ${url}`);
    }

    // 3) 本地网页预览 /api/web-preview/session 同样拦截动态调试端口，防侧路接管 CDP
    for (const url of [
      `http://127.0.0.1:${debugPort}/json/list`,
      `http://localhost:${debugPort}/json/version`,
    ]) {
      const rPv = await srv.api('POST', '/api/web-preview/session', { url });
      assert.equal(rPv.status, 403, `web-preview 拦截动态调试端口 ${url} 须返 403，实际 ${rPv.status}: ${rPv.text}`);
      assertNoStoreJson(rPv, `web-preview debugPort ${url}`);
      assert.equal(rPv.json?.ok, false);
    }
  } finally {
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
  }
});
