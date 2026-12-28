// r331b 黑盒验收（一）：安全门禁、桌面宿主 28+7 管理凭证、入参/协议校验、通用文件隔离、自我 SSRF 与内核验签（T01–T06）
// 唯一依据：.devflow/r331b-managed-chrome-browser-接口.md（§1.1–§1.3, §2.1–§2.2, §4.1, §8, T1–T6, T9）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LAN_IP,
  PROTECTED_PORTS,
  startIsolatedServer,
  findFreePort,
  releasePort,
  httpRaw,
  assertNoStoreJson,
  sleep,
} from './helpers/harness.mjs';
import { seedBrowserProfileFixture } from './helpers/profile-fixtures.mjs';
import { createLocalTargetServer } from './helpers/local-target-server.mjs';

const srv = await startIsolatedServer({ tag: 'api01', enableNetPreload: true });
after(async () => {
  await srv.stop();
});

// 全部 28 个受保护端点（§1.2.4）
const PROTECTED_28_ENDPOINTS = [
  ['POST', '/api/managed-browser/runtime/download', { source: 'auto' }],
  ['DELETE', '/api/managed-browser/runtime', undefined],
  ['POST', '/api/managed-browser/import/preview', { sourceId: 'chrome:Default' }],
  ['POST', '/api/managed-browser/import/apply', { sourceId: 'chrome:Default', items: { topSites: true } }],
  ['GET', '/api/managed-browser/imported?profileId=default', undefined],
  ['DELETE', '/api/managed-browser/imported?profileId=default&kind=all', undefined],
  ['POST', '/api/managed-browser/settings', { aiBridgeEnabled: true }],
  ['POST', '/api/managed-browser/launch', { profileId: 'default' }],
  ['POST', '/api/managed-browser/focus', { profileId: 'default' }],
  ['GET', '/api/managed-browser/tabs?profileId=default', undefined],
  ['POST', '/api/managed-browser/tabs/new', { profileId: 'default', url: 'about:blank' }],
  ['POST', '/api/managed-browser/tabs/activate', { profileId: 'default', tabId: 'tab-1' }],
  ['POST', '/api/managed-browser/tabs/close', { profileId: 'default', tabId: 'tab-1' }],
  ['POST', '/api/managed-browser/tabs/back', { profileId: 'default' }],
  ['POST', '/api/managed-browser/tabs/forward', { profileId: 'default' }],
  ['POST', '/api/managed-browser/tabs/reload', { profileId: 'default' }],
  ['POST', '/api/managed-browser/navigate', { profileId: 'default', url: 'about:blank' }],
  ['GET', '/api/managed-browser/screenshot?profileId=default', undefined],
  ['GET', '/api/managed-browser/annotations?profileId=default', undefined],
  ['POST', '/api/managed-browser/annotations', { profileId: 'default', kind: 'selection', title: 't', url: 'about:blank', snippet: 's', comment: 'c' }],
  ['GET', '/api/managed-browser/annotations/events?profileId=default', undefined],
  ['POST', '/api/managed-browser/annotations/mode', { profileId: 'default', active: true }],
  ['POST', '/api/managed-browser/annotations/capture', { profileId: 'default', mode: 'selection' }],
  ['POST', '/api/managed-browser/annotations/format', { items: [{ kind: 'selection', title: 't', url: 'about:blank', snippet: 's', comment: 'c' }] }],
  ['PATCH', '/api/managed-browser/annotations/ann-1', { profileId: 'default', comment: 'updated' }],
  ['DELETE', '/api/managed-browser/annotations/ann-1?profileId=default', undefined],
  ['DELETE', '/api/managed-browser/annotations?profileId=default', undefined],
  ['POST', '/api/managed-browser/handoff', { mode: 'isolated', profileId: 'default' }],
];

// 全部 7 个免凭证端点（§1.2.4）
const EXEMPT_7_ENDPOINTS = [
  ['GET', '/api/managed-browser/status', undefined],
  ['GET', '/api/managed-browser/browsers', undefined],
  ['GET', '/api/managed-browser/import/sources', undefined],
  ['GET', '/api/managed-browser/settings', undefined],
  ['GET', '/api/managed-browser/runtime/progress', undefined],
  ['POST', '/api/managed-browser/runtime/cancel', {}],
  ['POST', '/api/managed-browser/close', { profileId: 'default' }],
];

test('T01 [安全·本机回环与跨站门禁] 非回环/隧道流量与非法 Sec-Fetch-Site 一律 403 MB_LOCAL_ONLY（§1.2.2–§1.2.3, T1）', async () => {
  // 1) 跨站 Sec-Fetch-Site（cross-site / same-site）对 GET 与 POST 均返 403 MB_LOCAL_ONLY
  const crossTargets = [
    ['GET', '/api/managed-browser/status', undefined],
    ['GET', '/api/managed-browser/browsers', undefined],
    ['POST', '/api/managed-browser/launch', { profileId: 'default' }],
    ['GET', '/api/managed-browser/tabs', undefined],
    ['POST', '/api/managed-browser/annotations/format', { items: [{ kind: 'selection', title: 'a', url: 'about:blank', snippet: 'b', comment: 'c' }] }],
  ];
  for (const fetchSite of ['cross-site', 'same-site']) {
    for (const [method, reqPath, body] of crossTargets) {
      const r = await srv.api(method, reqPath, body, { 'Sec-Fetch-Site': fetchSite });
      assert.equal(r.status, 403, `${method} ${reqPath} (${fetchSite}) 应返 403，实际 ${r.status}: ${r.text.slice(0, 160)}`);
      assertNoStoreJson(r, `${method} ${reqPath} (${fetchSite})`);
      assert.equal(r.json?.ok, false);
      assert.equal(r.json?.code, 'MB_LOCAL_ONLY');
    }
  }

  // 2) 允许的 Sec-Fetch-Site（same-origin / none）在本机回环正常放行 200
  for (const fetchSite of ['same-origin', 'none']) {
    const okRes = await srv.api('GET', '/api/managed-browser/status', undefined, { 'Sec-Fetch-Site': fetchSite });
    assert.equal(okRes.status, 200, `回环 Sec-Fetch-Site: ${fetchSite} 应放行 200，实际 ${okRes.status}: ${okRes.text.slice(0, 160)}`);
    assertNoStoreJson(okRes, `status (${fetchSite})`);
    assert.equal(okRes.json?.ok, true);
  }

  // 3) 非回环套接字访问（HOST=0.0.0.0 + LAN_IP 登录态）一律 403 MB_LOCAL_ONLY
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
      assert.equal(login.status, 200, `LAN 登录应返 200，实际 ${login.status}: ${login.text}`);
      const setCookie = String(login.headers['set-cookie']?.[0] || '').split(';')[0];
      assert.ok(setCookie, 'LAN 登录应下发会话 Cookie');

      for (const [method, reqPath, body] of [
        ['GET', '/api/managed-browser/status', undefined],
        ['GET', '/api/managed-browser/settings', undefined],
        ['POST', '/api/managed-browser/launch', { profileId: 'default' }],
      ]) {
        const r = await httpRaw(lanSrv.port, {
          target: LAN_IP,
          method,
          path: reqPath,
          body,
          headers: {
            Host: `${LAN_IP}:${lanSrv.port}`,
            Origin: `http://${LAN_IP}:${lanSrv.port}`,
            Cookie: setCookie,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
        });
        assert.equal(r.status, 403, `非回环 ${method} ${reqPath} 必须返 403，实际 ${r.status}: ${r.text.slice(0, 160)}`);
        assertNoStoreJson(r, `LAN ${method} ${reqPath}`);
        assert.equal(r.json?.ok, false);
        assert.equal(r.json?.code, 'MB_LOCAL_ONLY');
      }
    } finally {
      await lanSrv.stop();
    }
  }
});

test('T02 [安全·原生桌面宿主 28+7 管理凭证门禁] 缺/错/重复凭证 403 MB_GRANT_FORBIDDEN，7 个免凭证放行，禁 URL 查询参数传凭证（§1.2.4, T2）', async () => {
  assert.equal(PROTECTED_28_ENDPOINTS.length, 28, '契约受保护端点应精确为 28 个');
  assert.equal(EXEMPT_7_ENDPOINTS.length, 7, '契约免凭证端点应精确为 7 个');

  const tauriSrv = await startIsolatedServer({ tag: 't02-tauri', tauri: true });
  try {
    const token = await tauriSrv.getGrantToken();
    assert.ok(typeof token === 'string' && token.length >= 32, `桌面宿主应经 /ws 下发长度>=32 的 cu:grant-token，实际: ${token}`);

    // 1) 28 个受保护端点：缺头 -> 403 MB_GRANT_FORBIDDEN
    for (const [method, reqPath, body] of PROTECTED_28_ENDPOINTS) {
      const r = await tauriSrv.api(method, reqPath, body);
      assert.equal(r.status, 403, `[缺凭证] ${method} ${reqPath} 须返 403，实际 ${r.status}: ${r.text.slice(0, 140)}`);
      assertNoStoreJson(r, `[缺凭证] ${method} ${reqPath}`);
      assert.equal(r.json?.ok, false);
      assert.equal(r.json?.code, 'MB_GRANT_FORBIDDEN', `[缺凭证] ${method} ${reqPath} code`);
    }

    // 2) 错凭证与同名头重复发送 -> 403 MB_GRANT_FORBIDDEN
    for (const badHeaders of [
      { 'x-cgui-grant-token': `invalid-${'z'.repeat(40)}` },
      { 'x-cgui-grant-token': [token, token] },
      { 'x-cgui-grant-token': ['wrong-token', token] },
    ]) {
      for (const [method, reqPath, body] of [
        ['GET', '/api/managed-browser/tabs', undefined],
        ['POST', '/api/managed-browser/settings', { aiBridgeEnabled: true }],
        ['GET', '/api/managed-browser/screenshot?profileId=default', undefined],
        ['GET', '/api/managed-browser/annotations/events?profileId=default', undefined],
      ]) {
        const r = await tauriSrv.api(method, reqPath, body, badHeaders);
        assert.equal(r.status, 403, `[错/重复凭证] ${method} ${reqPath} 须返 403，实际 ${r.status}`);
        assert.equal(r.json?.code, 'MB_GRANT_FORBIDDEN');
      }
    }

    // 3) 严禁通过 URL 查询参数传递凭证（尤其是 screenshot 与 annotations/events）
    for (const qPath of [
      `/api/managed-browser/screenshot?profileId=default&token=${encodeURIComponent(token)}`,
      `/api/managed-browser/screenshot?profileId=default&grantToken=${encodeURIComponent(token)}`,
      `/api/managed-browser/annotations/events?profileId=default&token=${encodeURIComponent(token)}`,
      `/api/managed-browser/annotations/events?profileId=default&x-cgui-grant-token=${encodeURIComponent(token)}`,
    ]) {
      const r = await tauriSrv.api('GET', qPath);
      assert.equal(r.status, 403, `URL 查询参数传凭证 ${qPath} 必须被拒 403，实际 ${r.status}`);
      assert.equal(r.json?.code, 'MB_GRANT_FORBIDDEN');
    }

    // 4) 7 个免凭证端点不带头一律放行 200
    for (const [method, reqPath, body] of EXEMPT_7_ENDPOINTS) {
      const r = await tauriSrv.api(method, reqPath, body);
      assert.equal(r.status, 200, `[免凭证] ${method} ${reqPath} 须返 200，实际 ${r.status}: ${r.text.slice(0, 140)}`);
      assertNoStoreJson(r, `[免凭证] ${method} ${reqPath}`);
      assert.equal(r.json?.ok, true);
    }

    // 5) 携带有效头凭证时，受保护端点越过凭证门进入正常业务响应（不再返 MB_GRANT_FORBIDDEN）
    const tabsOk = await tauriSrv.api('GET', '/api/managed-browser/tabs?profileId=default', undefined, {
      'x-cgui-grant-token': token,
    });
    assert.equal(tabsOk.status, 200, `带有效凭证 GET /tabs 须返 200，实际 ${tabsOk.status}: ${tabsOk.text}`);
    assert.equal(tabsOk.json?.ok, true);
    assert.equal(tabsOk.json?.running, false);
    assert.deepEqual(tabsOk.json?.tabs, []);
  } finally {
    await tauriSrv.stop();
  }
});

test('T03 [边界·请求体上限、Content-Type、非纯对象 JSON、标识字符集与非法协议] 413/415/400 精准错误码（§1.1, §1.3, T3）', async () => {
  // 1) 非 application/json 媒体类型携带非空体 -> 415 MB_UNSUPPORTED_MEDIA_TYPE
  for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'application/octet-stream']) {
    const r = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/managed-browser/settings',
      body: JSON.stringify({ aiBridgeEnabled: true }),
      headers: { 'Content-Type': ct },
    });
    assert.equal(r.status, 415, `Content-Type=${ct} 须返 415，实际 ${r.status}: ${r.text}`);
    assertNoStoreJson(r, `415 ${ct}`);
    assert.equal(r.json?.code, 'MB_UNSUPPORTED_MEDIA_TYPE');
  }

  // 2) 非纯对象 JSON（数组 / null / 原始值 / 语法损坏）-> 400 MB_INVALID_INPUT
  for (const raw of ['[]', 'null', '"hello"', '123', 'true', '{bad-json']) {
    const r = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/managed-browser/settings',
      body: raw,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(r.status, 400, `非纯对象 JSON ${raw} 须返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'MB_INVALID_INPUT');
  }

  // 3) 请求体大小三级精确边界：默认 8 KiB / POST /annotations 12 KiB / POST /annotations/format 34 KiB
  const over8k = JSON.stringify({ profileId: 'default', pad: 'a'.repeat(8193) });
  const r8k = await srv.api('POST', '/api/managed-browser/launch', over8k);
  assert.equal(r8k.status, 413, `默认端点超 8 KiB 须返 413，实际 ${r8k.status}`);
  assert.equal(r8k.json?.code, 'MB_PAYLOAD_TOO_LARGE');

  const over12k = JSON.stringify({ kind: 'selection', title: 't', url: 'about:blank', snippet: 'a'.repeat(12_300), comment: 'ok' });
  const r12k = await srv.api('POST', '/api/managed-browser/annotations', over12k);
  assert.equal(r12k.status, 413, `POST /annotations 超 12 KiB 须返 413，实际 ${r12k.status}`);
  assert.equal(r12k.json?.code, 'MB_PAYLOAD_TOO_LARGE');

  const over34k = JSON.stringify({ items: [{ kind: 'selection', title: 't', url: 'about:blank', snippet: 's', comment: 'c' }], pad: 'x'.repeat(34_900) });
  const r34k = await srv.api('POST', '/api/managed-browser/annotations/format', over34k);
  assert.equal(r34k.status, 413, `POST /annotations/format 超 34 KiB 须返 413，实际 ${r34k.status}`);
  assert.equal(r34k.json?.code, 'MB_PAYLOAD_TOO_LARGE');

  // 4) 非法 profileId / tabId / :id / goal > 500 -> 400 MB_INVALID_INPUT
  for (const badProfile of ['../escape', 'UpperCase', '_leading', 'a'.repeat(33), 'has space']) {
    const r = await srv.api('GET', `/api/managed-browser/status?profileId=${encodeURIComponent(badProfile)}`);
    assert.equal(r.status, 400, `非法 profileId=${badProfile} 须返 400，实际 ${r.status}`);
    assert.equal(r.json?.code, 'MB_INVALID_INPUT');
  }
  for (const badTabId of ['', 'tab/1', 'tab with space', 'a'.repeat(129)]) {
    const r = await srv.api('POST', '/api/managed-browser/tabs/activate', { profileId: 'default', tabId: badTabId });
    assert.equal(r.status, 400, `非法 tabId=${badTabId} 须返 400，实际 ${r.status}`);
    assert.equal(r.json?.code, 'MB_INVALID_INPUT');
  }
  for (const badAnnId of ['bad.id', 'bad$id', 'a'.repeat(65)]) {
    const r = await srv.api('PATCH', `/api/managed-browser/annotations/${encodeURIComponent(badAnnId)}`, { comment: 'ok' });
    assert.equal(r.status, 400, `非法评论 :id=${badAnnId} 须返 400，实际 ${r.status}`);
    assert.equal(r.json?.code, 'MB_INVALID_INPUT');
  }
  const badGoal = await srv.api('POST', '/api/managed-browser/handoff', { mode: 'isolated', goal: 'g'.repeat(501) });
  assert.equal(badGoal.status, 400, `goal > 500 须返 400，实际 ${badGoal.status}`);
  assert.equal(badGoal.json?.code, 'MB_INVALID_INPUT');

  // 5) 非法 URL 协议、端口 0、内嵌凭据 @、反斜杠、超 2048 字节、控制字符 -> 400 MB_URL_FORBIDDEN
  const forbiddenUrls = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'chrome://settings',
    'edge://settings',
    'view-source:https://example.com',
    'blob:https://example.com/123',
    'ftp://example.com/file',
    'https://user:pass@example.com/',
    'https://example.com\\evil',
    'http://127.0.0.1:0/',
    'https://example.com/\x00bad',
    `https://example.com/${'a'.repeat(2040)}`,
  ];
  for (const badUrl of forbiddenUrls) {
    const r = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default', url: badUrl });
    assert.equal(r.status, 400, `非法 URL (${badUrl.slice(0, 48)}) 须返 400，实际 ${r.status}: ${r.text.slice(0, 140)}`);
    assert.equal(r.json?.code, 'MB_URL_FORBIDDEN', `非法 URL (${badUrl.slice(0, 48)}) code`);
  }

  // 6) 拒绝接受客户端传入任意可执行文件路径或自定义下载 URL
  const customExe = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    executablePath: '/bin/sh',
    binaryPath: '/bin/sh',
  });
  assert.equal(customExe.status, 400, `传入自定义浏览器可执行路径须返 400，实际 ${customExe.status}`);
  assert.equal(customExe.json?.code, 'MB_INVALID_INPUT');

  const customDl = await srv.api('POST', '/api/managed-browser/runtime/download', {
    source: 'auto',
    url: 'https://evil.example/chrome.zip',
  });
  assert.equal(customDl.status, 400, `传入自定义下载 URL 须返 400，实际 ${customDl.status}`);
  assert.equal(customDl.json?.code, 'MB_INVALID_SOURCE');
});

test('T04 [安全·通用文件接口隔离受管目录] 未创建前/大小写/重复分隔符/软链别名全拒 403，同前缀兄弟目录放行 200（§1.2.5, T4）', async () => {
  // 先通过一次干净隔离实例探测受管浏览器在 ~/.claude-gui/ 下实际创建的受管目录名（零源码假设）
  const probeSrv = await startIsolatedServer({ tag: 't04-probe' });
  let managedRelDirs = [];
  try {
    const beforeEntries = new Set(fs.readdirSync(probeSrv.guiDir));
    const launchRes = await probeSrv.api('POST', '/api/managed-browser/launch', { profileId: 'default' });
    assert.equal(launchRes.status, 200, `探测实例启动专属浏览器须返 200（基线未实现时此处精准报红），实际 ${launchRes.status}: ${launchRes.text.slice(0, 160)}`);
    await probeSrv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    const afterEntries = fs.readdirSync(probeSrv.guiDir);
    managedRelDirs = afterEntries.filter(
      (name) => !beforeEntries.has(name) && name !== 'native-catalog' && fs.statSync(path.join(probeSrv.guiDir, name)).isDirectory(),
    );
  } finally {
    await probeSrv.stop();
  }
  assert.ok(managedRelDirs.length >= 1, `启动专属浏览器后应在 ~/.claude-gui/ 创建受管目录，实际新增: ${JSON.stringify(managedRelDirs)}`);

  // 在全新未创建受管目录的隔离实例上验证通用文件接口（/api/files/read, /api/files/list, /api/files/write）
  const cleanSrv = await startIsolatedServer({ tag: 't04-clean' });
  try {
    for (const relName of managedRelDirs) {
      const protectedDir = path.join(cleanSrv.guiDir, relName);
      assert.equal(fs.existsSync(protectedDir), false, `前置验证：受管目录 ${protectedDir} 尚未创建`);

      // 1) 未创建前：直接访问、子文件访问、大小写变体、重复分隔符 -> 一律 403
      const variants = [
        protectedDir,
        path.join(protectedDir, 'Default', 'Preferences'),
        path.join(cleanSrv.guiDir, relName.toUpperCase(), 'Default', 'Preferences'),
        `${cleanSrv.guiDir}//${relName}//Default/Preferences`,
      ];
      for (const target of variants) {
        const rd = await cleanSrv.api('GET', `/api/files/read?path=${encodeURIComponent(target)}`);
        assert.equal(rd.status, 403, `通用读接口访问未建受管路径 ${target} 须返 403，实际 ${rd.status}: ${rd.text.slice(0, 120)}`);

        const wr = await cleanSrv.api('PUT', '/api/files/write', { path: target, content: 'forbidden' });
        assert.equal(wr.status, 403, `通用写接口访问未建受管路径 ${target} 须返 403，实际 ${wr.status}: ${wr.text.slice(0, 120)}`);
      }
      const lsBefore = await cleanSrv.api('GET', `/api/files/list?path=${encodeURIComponent(protectedDir)}`);
      assert.equal(lsBefore.status, 403, `通用列目录接口访问未建受管目录须返 403，实际 ${lsBefore.status}`);

      // 2) 创建指向该受管目录的符号链接别名 -> 经软链读写与列目录均须 403
      const symAlias = path.join(cleanSrv.workDir, `alias-${relName}`);
      fs.symlinkSync(protectedDir, symAlias);
      const rdSym = await cleanSrv.api('GET', `/api/files/read?path=${encodeURIComponent(path.join(symAlias, 'Preferences'))}`);
      assert.equal(rdSym.status, 403, `经软链读受管目录须返 403，实际 ${rdSym.status}`);
      const lsSym = await cleanSrv.api('GET', `/api/files/list?path=${encodeURIComponent(symAlias)}`);
      assert.equal(lsSym.status, 403, `经软链列受管目录须返 403，实际 ${lsSym.status}`);

      // 3) 同前缀兄弟目录（如 <relName>-sibling）绝不误杀：读写均 200
      const siblingDir = path.join(cleanSrv.guiDir, `${relName}-sibling`);
      fs.mkdirSync(siblingDir, { recursive: true });
      const siblingFile = path.join(siblingDir, 'hello.txt');
      fs.writeFileSync(siblingFile, 'R331B_SIBLING_OK\n', 'utf8');

      const rdSib = await cleanSrv.api('GET', `/api/files/read?path=${encodeURIComponent(siblingFile)}`);
      assert.equal(rdSib.status, 200, `同前缀兄弟目录文件 ${siblingFile} 不应被误杀，须返 200，实际 ${rdSib.status}: ${rdSib.text.slice(0, 120)}`);
      const lsSib = await cleanSrv.api('GET', `/api/files/list?path=${encodeURIComponent(siblingDir)}`);
      assert.equal(lsSib.status, 200, `同前缀兄弟目录列目录不应被误杀，须返 200，实际 ${lsSib.status}`);
    }
  } finally {
    await cleanSrv.stop();
  }
});

test('T05 [安全·自我 SSRF、云元数据、IP 变形、DNS 失败/3s 超时与 302/子框架拦截]（§1.3, §5.1, §5.5, T5）', async () => {
  const targetPort = await findFreePort();
  const targetSrv = await createLocalTargetServer({ port: targetPort, appPort: srv.port, protectedPort: 6677 });
  srv.setNetRules({
    offlineAllUnknown: true,
    nxHosts: ['nx-probe.r331b.invalid'],
    slowHosts: { 'slow-dns.r331b.invalid': 4_500 },
    dnsHosts: { 'rebinding-meta.r331b.test': '169.254.169.254' },
  });

  try {
    // 1) launch { url } 发包前拦截：全部禁区 IP/变形/端口 -> 403 MB_TARGET_FORBIDDEN 且绝不启动浏览器进程
    const forbiddenTargets = [
      `http://127.0.0.1:${srv.port}/api/health`,
      `http://localhost:${srv.port}/api/health`,
      `http://sub.localhost:${srv.port}/api/health`,
      'http://127.0.0.1:6677/api/health',
      'http://127.0.0.1:8788/',
      'http://127.0.0.1:8789/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[fe80::1]/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://2852039166/latest/meta-data/', // 十进制 169.254.169.254
      `http://0177.0.0.1:${srv.port}/`, // 八进制 127.0.0.1
      `http://0x7f000001:${srv.port}/`, // 十六进制 127.0.0.1
      `http://127.1:${srv.port}/`, // 短写 IPv4
      `http://0.0.0.0:${srv.port}/`,
      `http://[::1]:${srv.port}/`,
      `http://[::ffff:127.0.0.1]:${srv.port}/`,
      `http://[::127.0.0.1]:${srv.port}/`,
      'http://[64:ff9b:1::a9fe:a9fe]/latest/meta-data/',
      `http://[2002:7f00:0001::1]:${srv.port}/`,
      'http://rebinding-meta.r331b.test/latest/meta-data/',
    ];
    for (const badUrl of forbiddenTargets) {
      const r = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default', url: badUrl });
      assert.equal(r.status, 403, `launch(${badUrl}) 须返 403，实际 ${r.status}: ${r.text.slice(0, 140)}`);
      assert.equal(r.json?.code, 'MB_TARGET_FORBIDDEN', `launch(${badUrl}) code`);
    }

    // 确认上述全部拦截后浏览器仍未启动
    const stBefore = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stBefore.status, 200);
    assert.equal(stBefore.json?.instance?.running, false, 'launch URL 校验失败时绝不可启动浏览器进程');

    // 2) DNS 解析失败与 3s 超时 -> 403 MB_DNS_RESOLVE_FAILED
    const nxRes = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      url: 'https://nx-probe.r331b.invalid/',
    });
    assert.equal(nxRes.status, 403, `DNS 解析失败须返 403，实际 ${nxRes.status}`);
    assert.equal(nxRes.json?.code, 'MB_DNS_RESOLVE_FAILED');

    const t0 = Date.now();
    const slowDnsRes = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      url: 'https://slow-dns.r331b.invalid/',
    });
    const elapsed = Date.now() - t0;
    assert.equal(slowDnsRes.status, 403, `DNS 3s 超时须返 403，实际 ${slowDnsRes.status}`);
    assert.equal(slowDnsRes.json?.code, 'MB_DNS_RESOLVE_FAILED');
    assert.ok(elapsed < 4_300, `DNS 解析超时应在 ~3s 内截断，实测 ${elapsed}ms`);

    // 3) 启动专属浏览器并导航至合法本地测试页
    const launched = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      url: `${targetSrv.baseURL}/page-a`,
    });
    assert.equal(launched.status, 200, `合法本地测试页 launch 须返 200，实际 ${launched.status}: ${launched.text.slice(0, 160)}`);

    // 4) 302 重定向到云元数据 / 应用自身端口 -> 发包前阻断并落回 about:blank，返回 403 MB_TARGET_FORBIDDEN
    for (const redirPath of ['/redirect-meta', '/redirect-self']) {
      const nav = await srv.api('POST', '/api/managed-browser/navigate', {
        profileId: 'default',
        url: `${targetSrv.baseURL}${redirPath}`,
      });
      assert.equal(nav.status, 403, `navigate(${redirPath}) 须返 403，实际 ${nav.status}: ${nav.text.slice(0, 140)}`);
      assert.equal(nav.json?.code, 'MB_TARGET_FORBIDDEN');
      const tabs = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
      const activeTab = (tabs.json?.tabs || []).find((t) => t.active) || tabs.json?.tabs?.[0];
      assert.equal(activeTab?.url, 'about:blank', `顶层重定向被拒后应强制落回 about:blank，实际 ${activeTab?.url}`);
    }

    // 302 重定向到 file: 非法协议 -> 400 MB_URL_FORBIDDEN 并落回 about:blank
    const redirScheme = await srv.api('POST', '/api/managed-browser/navigate', {
      profileId: 'default',
      url: `${targetSrv.baseURL}/redirect-bad-scheme`,
    });
    assert.equal(redirScheme.status, 400, `302 跳转 file: 须返 400，实际 ${redirScheme.status}`);
    assert.equal(redirScheme.json?.code, 'MB_URL_FORBIDDEN');

    // 5) tabs/new 同样拦截禁区地址
    const badNewTab = await srv.api('POST', '/api/managed-browser/tabs/new', {
      profileId: 'default',
      url: 'http://169.254.169.254/latest/meta-data/',
    });
    assert.equal(badNewTab.status, 403);
    assert.equal(badNewTab.json?.code, 'MB_TARGET_FORBIDDEN');

    // 6) 含恶意 iframe 与子资源的父页：父页正常加载放行，仅阻断恶意子框架/子资源
    targetSrv.clearRequests();
    const subframeNav = await srv.api('POST', '/api/managed-browser/navigate', {
      profileId: 'default',
      url: `${targetSrv.baseURL}/ssrf-subframe`,
    });
    assert.equal(subframeNav.status, 200, `含恶意子框架的合法父页应正常返回 200，实际 ${subframeNav.status}: ${subframeNav.text}`);
    assert.ok(subframeNav.json?.url?.includes('/ssrf-subframe'), '父页面 URL 不得被子框架拦截破坏');
    await sleep(300);
    assert.ok(
      targetSrv.requests.some((r) => r.path === '/ok-pixel.svg'),
      '合法本地静态子资源 /ok-pixel.svg 应正常放行加载',
    );
  } finally {
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
    await targetSrv.close();
    releasePort(targetPort);
  }
});

test('T06 [契约·状态快照/内核枚举/Edge 残留资料源/验签失败隔离] 零 debugPort/隐私泄漏与验签不通过拒启（§2.1–§2.2, §4.1, T6, T9）', async () => {
  // 在隔离 HOME 下同时写入 Chrome 与 Edge 资料夹（本机仅装 Chrome 未装 Edge）
  seedBrowserProfileFixture(srv.home, { browser: 'chrome', profileName: 'Default' });
  seedBrowserProfileFixture(srv.home, { browser: 'edge', profileName: 'Default' });

  const st = await srv.api('GET', '/api/managed-browser/status');
  assert.equal(st.status, 200, `GET /status 须返 200，实际 ${st.status}: ${st.text.slice(0, 160)}`);
  assertNoStoreJson(st, 'GET /status');
  const body = st.json;
  assert.equal(body.ok, true);
  assert.equal(body.profileId, 'default');
  assert.ok(['system-chrome', 'system-edge', 'managed-chromium', 'none'].includes(body.kernel?.kind));
  assert.ok([null, 'timeout', 'untrusted_signature', 'check_failed'].includes(body.kernel?.verifyReason));
  assert.ok(['idle', 'resolving', 'downloading', 'verifying', 'extracting', 'activating', 'cancelling', 'ready', 'error'].includes(body.managedRuntime?.state));
  assert.ok(['macos-remote-debug-prompt', 'windows-foreground-and-admin', 'none'].includes(body.takeover?.platformHint));
  assert.equal(typeof body.capabilities?.aiBridgeInstalled, 'boolean');
  assert.equal(typeof body.capabilities?.aiBridgeEnabled, 'boolean');

  // 严禁对外暴露 debugPort 或任何调试密钥
  assert.equal('debugPort' in (body.instance || {}), false, 'instance 严禁包含 debugPort');
  assert.equal(st.text.includes('debugPort'), false, 'GET /status 响应文本严禁包含 debugPort');
  for (const rb of body.takeover?.runningBrowsers || []) {
    assert.equal('url' in rb, false, 'runningBrowsers 严禁包含网页 URL');
    assert.equal('title' in rb, false, 'runningBrowsers 严禁包含网页标题');
    assert.equal('cookies' in rb, false, 'runningBrowsers 严禁包含凭据');
  }

  // GET /browsers 与 GET /import/sources：已装 Chrome 未装 Edge 但 Edge 资料夹存在
  const br = await srv.api('GET', '/api/managed-browser/browsers');
  assert.equal(br.status, 200);
  assertNoStoreJson(br, 'GET /browsers');
  assert.equal(br.json?.ok, true);
  assert.ok(Array.isArray(br.json?.browsers));

  const hasVerifiedSystem = br.json.browsers.some((b) => (b.kind === 'system-chrome' || b.kind === 'system-edge') && b.verified === true);
  if (hasVerifiedSystem) {
    assert.equal(br.json.needsDownload, false, '存在通过验证的系统浏览器时 needsDownload 恒为 false');
  }

  const srcs = await srv.api('GET', '/api/managed-browser/import/sources');
  assert.equal(srcs.status, 200);
  assertNoStoreJson(srcs, 'GET /import/sources');
  const sourceIds = (srcs.json?.sources || []).map((s) => s.sourceId);
  assert.ok(sourceIds.includes('chrome:Default'), `导入源应包含隔离 chrome:Default，实际 ${JSON.stringify(sourceIds)}`);
  assert.ok(sourceIds.includes('edge:Default'), `即使未装 Edge 本体，残留 Edge 资料夹也应列出 edge:Default，实际 ${JSON.stringify(sourceIds)}`);

  // macOS 上：通过 sandbox-exec 阻断 Chrome _CodeSignature 验证签名失败态与拒绝启动
  if (process.platform === 'darwin' && fs.existsSync('/Applications/Google Chrome.app') && !fs.existsSync('/Applications/Microsoft Edge.app')) {
    const badSigSrv = await startIsolatedServer({ tag: 't06-badsig', breakChromeCodeSignature: true });
    try {
      const stBad = await badSigSrv.api('GET', '/api/managed-browser/status');
      assert.equal(stBad.status, 200);
      assert.equal(stBad.json?.kernel?.verified, false, '签名校验被破坏时 verified 必须为 false');
      assert.ok(
        ['timeout', 'untrusted_signature', 'check_failed'].includes(stBad.json?.kernel?.verifyReason),
        `签名校验失败 verifyReason 须在合法枚举内，实际 ${stBad.json?.kernel?.verifyReason}`,
      );
      const brBad = await badSigSrv.api('GET', '/api/managed-browser/browsers');
      assert.equal(brBad.json?.needsDownload, true, '无通过验证的系统浏览器时 needsDownload 应为 true');

      const launchDenied = await badSigSrv.api('POST', '/api/managed-browser/launch', { profileId: 'default' });
      assert.equal(launchDenied.status, 409, '未通过验签的浏览器必须拒绝启动并返 409');
      assert.equal(launchDenied.json?.code, 'MB_KERNEL_MISSING');
    } finally {
      await badSigSrv.stop();
    }
  }
});
