// r362-browser-ux-redesign 后端 API 黑盒验收（二）：T04–T08
// 覆盖：B18-API（清理浏览数据）、B21（launch useHomepage）、B22-API（公网受限精确 403 与零 WS 推送）、
//       B23-API（原生桌面管理凭证门禁）、B15-API（quickPorts 边界与保序去重）
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertErrorJson,
  assertNoStoreHeaders,
  connectAppWs,
  findFreePort,
  httpRaw,
  rawTcpHttpRequest,
  releasePort,
  sleep,
  startIsolatedServer,
  tunnelHeaders,
} from './helpers/harness.mjs';
import { createTargetServer } from './helpers/target-server.mjs';

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

test('T04 [B18-API] POST /api/managed-browser/data/clear 参数校验、ENOENT 幂等、软链预扫描零半清理态、白名单精准清理与运行态 409 硬保护', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t04-clear' });
  try {
    // 1) 非 JSON Content-Type / 超 8 KiB / 非法 scopes 与非法 profileId 精确错误码
    const badCt = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/managed-browser/data/clear',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ scopes: ['cookies'] }),
    });
    assert.equal(badCt.status, 415, `非 JSON 须返 415: ${badCt.text}`);
    assertNoStoreHeaders(badCt, 'data/clear 415');

    const tooBig = await srv.api('POST', '/api/managed-browser/data/clear', JSON.stringify({
      profileId: 'default',
      scopes: ['cookies'],
      pad: 'a'.repeat(9000),
    }));
    assert.equal(tooBig.status, 413, `超 8 KiB 须返 413: ${tooBig.text}`);

    for (const [label, body] of [
      ['空 scopes 数组', { profileId: 'default', scopes: [] }],
      ['scopes 非数组', { profileId: 'default', scopes: 'cookies' }],
      ['scopes 含未知项', { profileId: 'default', scopes: ['cookies', 'bogus'] }],
      ['非法 profileId 路径穿越', { profileId: '../escape', scopes: ['cookies'] }],
    ]) {
      const r = await srv.api('POST', '/api/managed-browser/data/clear', body);
      assertErrorJson(r, 400, 'MB_INVALID_INPUT', label);
    }

    // 2) 空档案目录（尚未创建 Default/）-> 幂等返回 200
    const emptyRes = await srv.api('POST', '/api/managed-browser/data/clear', {
      profileId: 'default',
      scopes: ['cookies', 'cache', 'history'],
    });
    assert.equal(emptyRes.status, 200, `空档案目录清理须幂等返 200: ${emptyRes.text}`);
    assertNoStoreHeaders(emptyRes, 'data/clear empty');
    assert.equal(emptyRes.json?.ok, true);
    assert.equal(emptyRes.json?.profileId, 'default');
    assert.equal(emptyRes.json?.running, false);

    // 3) 预置全部白名单目标（含 WAL/SHM/Journal）+ 非白名单业务文件 Preferences / Bookmarks
    const defaultDir = path.join(srv.profilesRoot, 'default', 'Default');
    fs.mkdirSync(path.join(defaultDir, 'Network'), { recursive: true });
    fs.mkdirSync(path.join(defaultDir, 'Cache'), { recursive: true });
    fs.mkdirSync(path.join(defaultDir, 'Code Cache'), { recursive: true });
    fs.mkdirSync(path.join(defaultDir, 'GPUCache'), { recursive: true });

    const whitelistFiles = [
      'Cookies',
      'Cookies-journal',
      'Cookies-wal',
      'Cookies-shm',
      'Network/Cookies',
      'Network/Cookies-journal',
      'Network/Cookies-wal',
      'Network/Cookies-shm',
      'Cache/f1.dat',
      'Code Cache/cc1.dat',
      'GPUCache/g1.dat',
      'History',
      'History-journal',
      'History-wal',
      'History-shm',
      'Visited Links',
      'Top Sites',
      'Top Sites-journal',
      'Top Sites-wal',
      'Top Sites-shm',
    ];
    for (const rel of whitelistFiles) {
      fs.writeFileSync(path.join(defaultDir, rel), `dummy-${rel}\n`, 'utf8');
    }

    const prefsFile = path.join(defaultDir, 'Preferences');
    const bookmarksFile = path.join(defaultDir, 'Bookmarks');
    fs.writeFileSync(prefsFile, JSON.stringify({ r362: 'keep-prefs' }), 'utf8');
    fs.writeFileSync(bookmarksFile, JSON.stringify({ r362: 'keep-bookmarks' }), 'utf8');
    const prefsHash = sha256(prefsFile);
    const bookmarksHash = sha256(bookmarksFile);

    // 4) 两阶段软链拒删（零半清理态）：在 Cache 下放指向外部敏感文件的软链，请求 cookies + cache
    const externalDir = path.join(srv.runDir, 'external-untouchable');
    fs.mkdirSync(externalDir, { recursive: true });
    const externalFile = path.join(externalDir, 'keep.txt');
    fs.writeFileSync(externalFile, 'EXTERNAL_MUST_SURVIVE', 'utf8');
    const cacheSymlink = path.join(defaultDir, 'Cache', 'link-outside');
    fs.symlinkSync(externalDir, cacheSymlink);

    const symRes = await srv.api('POST', '/api/managed-browser/data/clear', {
      profileId: 'default',
      scopes: ['cookies', 'cache'],
    });
    assertErrorJson(symRes, 409, 'MB_PROFILE_LOCK_CONFLICT', '遇软链预扫描须中止返 409');
    assert.equal(fs.readFileSync(externalFile, 'utf8'), 'EXTERNAL_MUST_SURVIVE', '外部目标文件严禁被删除');
    assert.equal(fs.existsSync(path.join(defaultDir, 'Cookies')), true, '预扫描中止后先序白名单 Cookies 须保持完好（零半清理态）');
    assert.equal(fs.existsSync(path.join(defaultDir, 'Network', 'Cookies')), true, '预扫描中止后 Network/Cookies 须保持完好');
    fs.unlinkSync(cacheSymlink);

    // 5) 移除软链后执行空闲态全范围清理 -> 白名单与 WAL 全删，Preferences 与 Bookmarks 逐字节完好
    const idleClear = await srv.api('POST', '/api/managed-browser/data/clear', {
      profileId: 'default',
      scopes: ['cookies', 'cache', 'history'],
    });
    assert.equal(idleClear.status, 200, `空闲态全清理须返 200: ${idleClear.text}`);
    assertNoStoreHeaders(idleClear, 'data/clear idle');
    assert.equal(idleClear.json?.ok, true);
    assert.equal(idleClear.json?.running, false);
    assert.ok(Array.isArray(idleClear.json?.cleared), 'cleared 须为数组');

    for (const rel of whitelistFiles) {
      assert.equal(fs.existsSync(path.join(defaultDir, rel)), false, `白名单目标 ${rel} 须已清除`);
    }
    assert.equal(sha256(prefsFile), prefsHash, '非白名单 Preferences 必须逐字节完好');
    assert.equal(sha256(bookmarksFile), bookmarksHash, '非白名单 Bookmarks 必须逐字节完好');

    // 6) 运行态硬保护：启动受管浏览器后，含 history 返 409 MB_HISTORY_CLEAR_REQUIRES_STOP；仅 cookies/cache 在线清理返 200
    const launch = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default' });
    assert.equal(launch.status, 200, `启动受管实例须返 200: ${launch.text}`);

    const runHist = await srv.api('POST', '/api/managed-browser/data/clear', {
      profileId: 'default',
      scopes: ['history'],
    });
    assertErrorJson(runHist, 409, 'MB_HISTORY_CLEAR_REQUIRES_STOP', '运行态清 history 须返 409');

    const runMixed = await srv.api('POST', '/api/managed-browser/data/clear', {
      profileId: 'default',
      scopes: ['cookies', 'history'],
    });
    assertErrorJson(runMixed, 409, 'MB_HISTORY_CLEAR_REQUIRES_STOP', '运行态混合 scopes 含 history 须返 409');

    const runOnline = await srv.api('POST', '/api/managed-browser/data/clear', {
      profileId: 'default',
      scopes: ['cookies', 'cache'],
    });
    assert.equal(runOnline.status, 200, `运行态仅清 cookies/cache 须返 200: ${runOnline.text}`);
    assert.equal(runOnline.json?.ok, true);
    assert.equal(runOnline.json?.running, true);

    const closed = await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    assert.equal(closed.status, 200);

    const afterCloseHist = await srv.api('POST', '/api/managed-browser/data/clear', {
      profileId: 'default',
      scopes: ['history'],
    });
    assert.equal(afterCloseHist.status, 200, `停进程后清 history 须返 200: ${afterCloseHist.text}`);
    assert.equal(afterCloseHist.json?.running, false);
  } finally {
    await srv.stop();
  }
});

test('T05 [B21] POST /api/managed-browser/launch { useHomepage: true } 合法直达、脏配置静默降级、离线端口 200 降级与非布尔 400', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t05-launch-home' });
  const target = await createTargetServer({ tag: 'launch-home' });
  const deadPort = await findFreePort('127.0.0.1'); // 占位但不监听，构造确定性离线目标
  try {
    // 1) 非布尔 useHomepage -> 400 MB_INVALID_INPUT
    const badType = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      useHomepage: 'yes',
    });
    assertErrorJson(badType, 400, 'MB_INVALID_INPUT', 'useHomepage 非布尔须返 400');

    // 2) 合法可达自定义主页 -> launch { useHomepage: true } 自动加载主页且后退栈不含 about:blank
    const setHome = await srv.api('PUT', '/api/prefs/browser', {
      homepageMode: 'custom-url',
      customHomepageUrl: `${target.appLocalhostURL}/home`,
    });
    assert.equal(setHome.status, 200, `设置合法自定义主页须返 200: ${setHome.text}`);

    const l1 = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      useHomepage: true,
    });
    assert.equal(l1.status, 200, `launch useHomepage=true 须返 200: ${l1.text}`);
    assert.equal(l1.json?.homepageDegraded, undefined, '可达主页不应标记 homepageDegraded');

    const tabs1 = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
    assert.equal(tabs1.status, 200);
    const activeTab = (tabs1.json?.tabs || []).find((t) => t.active) || tabs1.json?.tabs?.[0];
    assert.ok(activeTab && String(activeTab.url || '').includes('/home'), `启动后激活标签须直接加载 /home，实际: ${JSON.stringify(tabs1.json)}`);

    // 验证后退不会退回 about:blank
    const backRes = await srv.api('POST', '/api/managed-browser/tabs/back', { profileId: 'default' });
    assert.notEqual(backRes.status, 404, `既有公开后退接口 /api/managed-browser/tabs/back 不得返回 404: ${backRes.text}`);
    assert.ok(backRes.status < 500, `后退接口不得返回 5xx: ${backRes.status} ${backRes.text}`);
    await sleep(300);
    const tabsAfterBack = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
    const activeAfterBack = (tabsAfterBack.json?.tabs || []).find((t) => t.active) || tabsAfterBack.json?.tabs?.[0];
    assert.ok(
      activeAfterBack && !String(activeAfterBack.url || '').startsWith('about:blank'),
      `自定义主页启动后执行后退绝不得退回 about:blank，实际: ${JSON.stringify(activeAfterBack)}`,
    );

    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });

    // 3) 手工篡改磁盘 browser-prefs.json 为非法 file:///etc/passwd -> 静默安全降级停在零外连初始态
    fs.writeFileSync(srv.browserPrefsPath, JSON.stringify({
      homepageMode: 'custom-url',
      customHomepageUrl: 'file:///etc/passwd',
      searchEngine: 'bing',
      quickPorts: [],
    }), { mode: 0o600 });

    const l2 = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      useHomepage: true,
    });
    assert.equal(l2.status, 200, `磁盘篡改非法主页时 launch 须静默安全降级返 200: ${l2.text}`);
    const tabs2 = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
    for (const t of (tabs2.json?.tabs || [])) {
      assert.ok(!String(t.url || '').startsWith('file:'), `严禁访问篡改的 file:// 地址，实际: ${JSON.stringify(t)}`);
    }
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });

    // 4) 合法自定义主页指向本机未监听离线端口 -> 返回 200 且带 homepageDegraded: true + 可读 homepageError，实例保持存活
    const setOffline = await srv.api('PUT', '/api/prefs/browser', {
      homepageMode: 'custom-url',
      customHomepageUrl: `http://127.0.0.1:${deadPort}/offline-home`,
    });
    assert.equal(setOffline.status, 200);

    const l3 = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      useHomepage: true,
    });
    assert.equal(l3.status, 200, `离线主页降级须返 200 不得 500 崩溃: ${l3.text}`);
    assert.equal(l3.json?.homepageDegraded, true, `离线主页须返回 homepageDegraded: true，实际: ${l3.text}`);
    assert.equal(typeof l3.json?.homepageError, 'string', '离线主页降级须附带可读 homepageError');
    assert.ok(l3.json.homepageError.length > 0, 'homepageError 不能为空');

    const stAlive = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stAlive.json?.instance?.running, true, '离线主页降级后受管实例必须保持存活');
  } finally {
    releasePort(deadPort);
    await target.close();
    await srv.stop();
  }
});

test('T06 [B22-API] 公网隧道（standard / readonly-approve）、代理转发头与跨站 Sec-Fetch-Site 精确 403 与 WS 推送隔离', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t06-remote', enableFakeCloudflared: true });
  let localWs = null;
  let remoteWs = null;
  try {
    // 1) 本机伪造代理转发头与跨站 Sec-Fetch-Site -> 三类接口精确 403 且不改盘
    const spoofCases = [
      ['X-Forwarded-For', { 'X-Forwarded-For': '203.0.113.10' }],
      ['Forwarded', { Forwarded: 'for=203.0.113.10' }],
      ['Sec-Fetch-Site cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
    ];
    for (const [label, extraHdr] of spoofCases) {
      const rPrefsGet = await httpRaw(srv.port, { method: 'GET', path: '/api/prefs/browser', headers: extraHdr });
      assertErrorJson(rPrefsGet, 403, 'LOCAL_ONLY', `GET prefs (${label})`, { requirePragma: true });

      const rPrefsPut = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/prefs/browser',
        headers: { 'Content-Type': 'application/json', ...extraHdr },
        body: { searchEngine: 'baidu' },
      });
      assertErrorJson(rPrefsPut, 403, 'LOCAL_ONLY', `PUT prefs (${label})`, { requirePragma: true });

      const rDev = await httpRaw(srv.port, { method: 'GET', path: '/api/web-preview/dev-servers', headers: extraHdr });
      assertErrorJson(rDev, 403, 'PREVIEW_LOCAL_ONLY', `GET dev-servers (${label})`);

      const rClr = await httpRaw(srv.port, {
        method: 'POST',
        path: '/api/managed-browser/data/clear',
        headers: { 'Content-Type': 'application/json', ...extraHdr },
        body: { scopes: ['cookies'] },
      });
      assertErrorJson(rClr, 403, 'MB_LOCAL_ONLY', `POST data/clear (${label})`);
    }

    // 2) 公网托管隧道 standard 与 readonly-approve 双模式精确 403 门禁
    for (const profile of ['standard', 'readonly-approve']) {
      const tun = await srv.startTunnelAndLogin(profile, `r362-${profile}`, `R362!${profile}#2026`);

      const rPrefsGet = await httpRaw(srv.port, {
        method: 'GET',
        path: '/api/prefs/browser',
        headers: tun.headers(),
      });
      assertErrorJson(rPrefsGet, 403, 'LOCAL_ONLY', `隧道 ${profile} GET prefs`, { requirePragma: true });

      const rPrefsPut = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/prefs/browser',
        headers: tun.headers({ 'Content-Type': 'application/json' }),
        body: { searchEngine: 'google' },
      });
      assertErrorJson(rPrefsPut, 403, 'LOCAL_ONLY', `隧道 ${profile} PUT prefs`, { requirePragma: true });

      const rDev = await httpRaw(srv.port, {
        method: 'GET',
        path: '/api/web-preview/dev-servers',
        headers: tun.headers(),
      });
      assertErrorJson(rDev, 403, 'PREVIEW_LOCAL_ONLY', `隧道 ${profile} GET dev-servers`);

      const rClr = await httpRaw(srv.port, {
        method: 'POST',
        path: '/api/managed-browser/data/clear',
        headers: tun.headers({ 'Content-Type': 'application/json' }),
        body: { scopes: ['cookies'] },
      });
      assertErrorJson(rClr, 403, 'MB_LOCAL_ONLY', `隧道 ${profile} POST data/clear`);

      // 3) 在 standard 隧道下验证 WS 推送隔离：本机 WS 收到非敏感 browser-prefs-changed，公网 WS 零推送
      if (profile === 'standard') {
        localWs = await connectAppWs(srv.port);
        remoteWs = await connectAppWs(srv.port, {
          headers: tunnelHeaders(tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie }),
          origin: `https://${tun.hostname}`,
        });
        await sleep(250);
        const remoteCountBefore = remoteWs.messages.length;

        const secretUrl = 'https://secret-r362-ws-check.example.com/private';
        const putOk = await srv.api('PUT', '/api/prefs/browser', {
          homepageMode: 'custom-url',
          customHomepageUrl: secretUrl,
        });
        assert.equal(putOk.status, 200);

        const localNotif = await localWs.waitForMessage((m) => m?.type === 'browser-prefs-changed', 5_000);
        assert.equal(localNotif.type, 'browser-prefs-changed');
        assert.equal(
          JSON.stringify(localNotif).includes('secret-r362-ws-check'),
          false,
          'browser-prefs-changed 通知严禁携带明文自定义主页 URL',
        );

        await sleep(900);
        const remoteNew = remoteWs.messages.slice(remoteCountBefore);
        assert.equal(
          remoteNew.some((m) => m?.type === 'browser-prefs-changed' || JSON.stringify(m).includes('secret-r362-ws-check')),
          false,
          `公网隧道 WS 严禁收到 browser-prefs-changed 或明文配置，实际收到: ${JSON.stringify(remoteNew)}`,
        );

        localWs.close();
        remoteWs.close();
        localWs = null;
        remoteWs = null;
      }
    }
  } finally {
    if (localWs) localWs.terminate();
    if (remoteWs) remoteWs.terminate();
    await srv.stop();
  }
});

test('T07 [B23-API] 原生桌面宿主（CGUI_TAURI=1）下 POST /api/managed-browser/data/clear 强制单值 X-CGUI-Grant-Token 门禁', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t07-tauri-grant', tauri: true });
  try {
    const token = await srv.getGrantToken();
    assert.ok(token && token.length >= 16, 'CGUI_TAURI=1 环境下应可经公开 /ws 获取桌面管理令牌');

    const bodyStr = JSON.stringify({ profileId: 'default', scopes: ['cookies'] });

    // 1) 缺失令牌 -> 403 MB_GRANT_FORBIDDEN
    const noTok = await srv.api('POST', '/api/managed-browser/data/clear', bodyStr);
    assertErrorJson(noTok, 403, 'MB_GRANT_FORBIDDEN', '缺失 X-CGUI-Grant-Token');

    // 2) 错误令牌 -> 403 MB_GRANT_FORBIDDEN
    const badTok = await srv.api('POST', '/api/managed-browser/data/clear', bodyStr, {
      'X-CGUI-Grant-Token': 'invalid-token-00000000000000000000',
    });
    assertErrorJson(badTok, 403, 'MB_GRANT_FORBIDDEN', '错误 X-CGUI-Grant-Token');

    // 3) 重复同名 X-CGUI-Grant-Token 头 -> 403 MB_GRANT_FORBIDDEN
    const dupTok = await rawTcpHttpRequest(srv.port, {
      method: 'POST',
      path: '/api/managed-browser/data/clear',
      headerLines: [
        'Content-Type: application/json',
        `X-CGUI-Grant-Token: ${token}`,
        `X-CGUI-Grant-Token: ${token}`,
      ],
      body: bodyStr,
    });
    assertErrorJson(dupTok, 403, 'MB_GRANT_FORBIDDEN', '重复同名 X-CGUI-Grant-Token 头须拒');

    // 4) 合法单值令牌 -> 200
    const okTok = await srv.api('POST', '/api/managed-browser/data/clear', bodyStr, {
      'X-CGUI-Grant-Token': token,
    });
    assert.equal(okTok.status, 200, `合法单值 X-CGUI-Grant-Token 须返 200: ${okTok.text}`);
    assertNoStoreHeaders(okTok, 'tauri grant ok');
    assert.equal(okTok.json?.ok, true);
  } finally {
    await srv.stop();
  }
});

test('T08 [B15-API] PUT /api/prefs/browser quickPorts 边界校验（0..12、label 1..40、端口范围与受保护端口拦截）及保序去重', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t08-quickports' });
  try {
    // 1) 空数组合法（长度 0）
    const emptyRes = await srv.api('PUT', '/api/prefs/browser', { quickPorts: [] });
    assert.equal(emptyRes.status, 200, `quickPorts=[] 须返 200: ${emptyRes.text}`);
    assert.deepEqual(emptyRes.json?.quickPorts, []);

    // 2) 12 项边界 + label 40 字符边界合法
    const label40 = 'A'.repeat(40);
    const ports12 = Array.from({ length: 12 }, (_, i) => ({
      label: i === 0 ? label40 : `Dev-${i + 1}`,
      port: 5100 + i,
    }));
    const ok12 = await srv.api('PUT', '/api/prefs/browser', { quickPorts: ports12 });
    assert.equal(ok12.status, 200, `12 条合法 quickPorts 须返 200: ${ok12.text}`);
    assert.equal(ok12.json?.quickPorts?.length, 12);
    assert.equal(ok12.json.quickPorts[0].label, label40);

    // 3) 全部非法 quickPorts 边界均返 400 INVALID_INPUT
    const invalidQuickPorts = [
      ['13 项超上限', [...ports12, { label: 'Extra', port: 5200 }]],
      ['非数组', '5173'],
      ['单条含未知字段', [{ label: 'Bad', port: 5173, extra: true }]],
      ['label 为空串', [{ label: '   ', port: 5173 }]],
      ['label 超 40 字符', [{ label: 'B'.repeat(41), port: 5173 }]],
      ['port 低于 1024 (80)', [{ label: 'Priv', port: 80 }]],
      ['port 低于 1024 (1023)', [{ label: 'Priv2', port: 1023 }]],
      ['port 超 65535 (99999)', [{ label: 'High', port: 99999 }]],
      ['port 非整数', [{ label: 'Float', port: 3000.5 }]],
      ['port 为字符串', [{ label: 'Str', port: '3000' }]],
      ['受保护端口 6677', [{ label: 'App', port: 6677 }]],
      ['受保护端口 8788', [{ label: 'Proxy', port: 8788 }]],
      ['当前应用动态端口', [{ label: 'CurrApp', port: srv.port }]],
    ];
    for (const [label, qp] of invalidQuickPorts) {
      const r = await srv.api('PUT', '/api/prefs/browser', { quickPorts: qp });
      assertErrorJson(r, 400, 'INVALID_INPUT', `quickPorts 非法 (${label})`, { requirePragma: true });
    }

    // 4) 重复端口按首次出现保序去重
    const dupRes = await srv.api('PUT', '/api/prefs/browser', {
      quickPorts: [
        { label: 'Storybook First', port: 6006 },
        { label: 'Next App', port: 3000 },
        { label: 'Storybook Duplicate', port: 6006 },
        { label: 'Vite App', port: 5173 },
        { label: 'Next Duplicate', port: 3000 },
      ],
    });
    assert.equal(dupRes.status, 200, `重复端口提交须去重返 200: ${dupRes.text}`);
    assert.deepEqual(dupRes.json?.quickPorts, [
      { label: 'Storybook First', port: 6006 },
      { label: 'Next App', port: 3000 },
      { label: 'Vite App', port: 5173 },
    ]);
  } finally {
    await srv.stop();
  }
});
