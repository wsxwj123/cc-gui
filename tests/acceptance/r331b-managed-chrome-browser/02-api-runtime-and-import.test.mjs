// r331b 黑盒验收（二）：受管浏览器按锁下载、ZIP 安全边界、Chrome/Edge 白名单导入与设置策略（T07–T12）
// 唯一依据：.devflow/r331b-managed-chrome-browser-接口.md（§2.3, §3.1–§3.4, §4.1–§4.4, §8, T7–T8, T10a–T11, T14）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  createDownloadHttpsStub,
  createLocalProxyStub,
  pollRuntimeProgress,
  openSse,
  assertNoStoreJson,
  assertCleanDisplayText,
  sleep,
} from './helpers/harness.mjs';
import {
  ALLOWED_PREF_KEYS,
  seedBrowserProfileFixture,
  assertDirContainsNoSensitiveFiles,
} from './helpers/profile-fixtures.mjs';
import { buildR331bZipVectors } from './helpers/zip-fixtures.mjs';

test('T07 [下载·同步前置门禁] 400 非法源、已有 Chrome 409、磁盘 <1024 MiB 返 507 MB_DISK_FULL 与卸载冲突（§3.1, §3.4, T10a）', async () => {
  // 1) 非法 source / 携带自定义下载 URL -> 400 MB_INVALID_SOURCE
  const srvNormal = await startIsolatedServer({ tag: 't07-sys' });
  try {
    for (const body of [
      { source: 'custom-mirror' },
      { source: 'https://evil.example/chrome.zip' },
      { source: 'official', downloadUrl: 'https://evil.example/chrome.zip' },
    ]) {
      const r = await srvNormal.api('POST', '/api/managed-browser/runtime/download', body);
      assert.equal(r.status, 400, `非法下载源 ${JSON.stringify(body)} 须返 400，实际 ${r.status}: ${r.text}`);
      assertNoStoreJson(r, 'MB_INVALID_SOURCE');
      assert.equal(r.json?.code, 'MB_INVALID_SOURCE');
    }

    // 本机已装通过验证的系统 Chrome -> 409 MB_SYSTEM_BROWSER_EXISTS
    const br = await srvNormal.api('GET', '/api/managed-browser/browsers');
    assert.equal(br.status, 200);
    if (br.json?.needsDownload === false) {
      const existsRes = await srvNormal.api('POST', '/api/managed-browser/runtime/download', { source: 'auto' });
      assert.equal(existsRes.status, 409, `已有系统浏览器须返 409，实际 ${existsRes.status}: ${existsRes.text}`);
      assert.equal(existsRes.json?.code, 'MB_SYSTEM_BROWSER_EXISTS');
    }

    // 专属浏览器运行中调用 DELETE /runtime -> 409 MB_BROWSER_RUNNING
    const launchRes = await srvNormal.api('POST', '/api/managed-browser/launch', { profileId: 'default' });
    assert.equal(launchRes.status, 200, `启动专属浏览器须返 200，实际 ${launchRes.status}: ${launchRes.text.slice(0, 140)}`);
    const delRunning = await srvNormal.api('DELETE', '/api/managed-browser/runtime');
    assert.equal(delRunning.status, 409, `运行中卸载受管内核须返 409，实际 ${delRunning.status}`);
    assert.equal(delRunning.json?.code, 'MB_BROWSER_RUNNING');
    await srvNormal.api('POST', '/api/managed-browser/close', { profileId: 'default' });
  } finally {
    await srvNormal.stop();
  }

  // 2) 隐藏系统浏览器 + 外部边界仿真剩余磁盘 < 1024 MiB -> 507 MB_DISK_FULL
  const srvDisk = await startIsolatedServer({
    tag: 't07-disk',
    hideSystemBrowsers: true,
    enableNetPreload: true,
  });
  try {
    srvDisk.setNetRules({ offlineAllUnknown: true, fakeFreeBytes: 512 * 1024 * 1024 });
    const fullRes = await srvDisk.api('POST', '/api/managed-browser/runtime/download', { source: 'auto' });
    assert.equal(fullRes.status, 507, `可用磁盘 <1024 MiB 须返 507，实际 ${fullRes.status}: ${fullRes.text}`);
    assertNoStoreJson(fullRes, 'MB_DISK_FULL');
    assert.equal(fullRes.json?.code, 'MB_DISK_FULL');
  } finally {
    await srvDisk.stop();
  }
});

test('T08 [下载·异步状态机、auto 切源、代理回退、SSE 进度流、并发限流与取消清理]（§3.1–§3.3, T10b）', async () => {
  const srvDirHost = await startIsolatedServer({ tag: 't08-prep', hideSystemBrowsers: true });
  const runDir = srvDirHost.runDir;
  await srvDirHost.stop({ cleanupDir: false });

  const stub = await createDownloadHttpsStub(runDir);
  const proxyStub = await createLocalProxyStub(stub.port);
  const srv = await startIsolatedServer({
    tag: 't08-dl',
    existingRunDir: runDir,
    hideSystemBrowsers: true,
    enableNetPreload: true,
    httpsStubPort: stub.port,
    caCertPath: stub.caCertPath,
    extraEnv: {
      https_proxy: proxyStub.proxyUrl,
      HTTPS_PROXY: proxyStub.proxyUrl,
    },
  });

  const openStreams = [];
  try {
    // 1) 慢流下载 + 并发下载 409 + 卸载冲突 409 + SSE 进度流与第 9 条 429 + 取消清理
    stub.state.defaultMode = 'slow-stream';
    stub.state.hostModes = {};
    const started = await srv.api('POST', '/api/managed-browser/runtime/download', { source: 'auto' });
    assert.equal(started.status, 202, `发起下载须立返 202，实际 ${started.status}: ${started.text}`);
    assertNoStoreJson(started, 'POST /runtime/download');
    assert.equal(started.json?.ok, true);
    assert.ok(started.json?.jobId, '202 响应应含 jobId');
    assert.equal(started.json?.source, 'npmmirror', 'auto 模式下应优先尝试 npmmirror');
    assert.equal(started.json?.state, 'resolving');
    assert.equal(started.json?.phase, 'resolving');

    // 进行中重复发起下载 -> 409 MB_DOWNLOAD_IN_PROGRESS
    const dup = await srv.api('POST', '/api/managed-browser/runtime/download', { source: 'auto' });
    assert.equal(dup.status, 409);
    assert.equal(dup.json?.code, 'MB_DOWNLOAD_IN_PROGRESS');

    // 下载中调用 DELETE /runtime -> 409 MB_DOWNLOAD_IN_PROGRESS
    const delBusy = await srv.api('DELETE', '/api/managed-browser/runtime');
    assert.equal(delBusy.status, 409);
    assert.equal(delBusy.json?.code, 'MB_DOWNLOAD_IN_PROGRESS');

    // 建立 8 条 SSE 进度流成功，第 9 条立返 429 MB_TOO_MANY_STREAMS
    for (let i = 0; i < 8; i += 1) {
      const s = await openSse(srv.port, { path: '/api/managed-browser/runtime/progress' });
      assert.equal(s.status, 200, `第 ${i + 1} 条进度 SSE 连接应成功 200，实际 ${s.status}`);
      assert.ok(String(s.headers['content-type'] || '').includes('text/event-stream'));
      assert.ok(String(s.headers['cache-control'] || '').includes('no-store'));
      openStreams.push(s);
    }
    const ninth = await openSse(srv.port, { path: '/api/managed-browser/runtime/progress' });
    assert.equal(ninth.status, 429, `第 9 条并发 SSE 须返 429，实际 ${ninth.status}`);
    const ninthText = await ninth.readBodyText();
    ninth.close();
    assert.equal(JSON.parse(ninthText).code, 'MB_TOO_MANY_STREAMS');

    const firstEvt = await openStreams[0].nextEvent((e) => e.event === 'progress', 5_000);
    assert.equal(firstEvt.json?.ok, true);

    // 取消下载并验证回到 idle 且清理流
    const cancelRes = await srv.api('POST', '/api/managed-browser/runtime/cancel', {});
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json?.ok, true);
    assert.equal(cancelRes.json?.cancelled, true);
    assert.ok(['idle', 'cancelling'].includes(cancelRes.json?.state));

    const afterCancel = await pollRuntimeProgress(srv, (p) => p.state === 'idle');
    assert.equal(afterCancel.json?.state, 'idle', '取消后进度应回归 idle');

    for (const s of openStreams.splice(0)) s.close();
    await sleep(150);

    // 2) auto 切源（npmmirror 503 -> 切 official 并更新 progress.source）+ 非法重定向拦截 MB_REDIRECT_BLOCKED
    stub.clearRequests();
    stub.state.defaultMode = 'redirect-evil';
    stub.state.hostModes = {
      'registry.npmmirror.com': 'status-503',
      'cdn.npmmirror.com': 'status-503',
    };
    const redirJob = await srv.api('POST', '/api/managed-browser/runtime/download', { source: 'auto' });
    assert.equal(redirJob.status, 202);

    const redirEnd = await pollRuntimeProgress(srv, (p) => p.state === 'error' || p.state === 'ready');
    assert.equal(redirEnd.status, 200, '异步失败须经 GET /runtime/progress HTTP 200 返回');
    assert.equal(redirEnd.json?.state, 'error');
    assert.equal(redirEnd.json?.phase, 'error');
    assert.equal(redirEnd.json?.source, 'official', '切源后 progress.source 必须更新为实际使用的 official');
    assert.equal(redirEnd.json?.error?.code, 'MB_REDIRECT_BLOCKED', `非法域重定向应报 MB_REDIRECT_BLOCKED，实际 ${JSON.stringify(redirEnd.json?.error)}`);

    // 3) 直连失败时仅做 1 次安全代理回退（且自上次 error 重新发起时先复位旧 error）
    proxyStub.clearConnects();
    stub.clearRequests();
    srv.setNetRules({ offlineAllUnknown: true, rejectDirectHosts: ['*'] });
    stub.state.defaultMode = 'drop-stream';
    stub.state.hostModes = {};

    const proxyJob = await srv.api('POST', '/api/managed-browser/runtime/download', { source: 'official' });
    assert.equal(proxyJob.status, 202);
    const proxyEnd = await pollRuntimeProgress(srv, (p) => p.state === 'error' || p.state === 'ready');
    assert.equal(proxyEnd.json?.state, 'error');
    assert.equal(proxyEnd.json?.error?.code, 'MB_DOWNLOAD_FAILED');
    assert.ok(proxyStub.connects.length >= 1, '直连失败且存在本机代理时应执行安全代理回退');
    assert.ok(proxyStub.connects.length <= 2, `安全代理回退次数应受限于单次尝试（不超过回退上限），实际 ${proxyStub.connects.length}`);
  } finally {
    for (const s of openStreams) s.close();
    await srv.stop({ cleanupDir: true });
    await proxyStub.close();
    await stub.close();
  }
});

test('T09 [安全·ZIP 归档安全向量与哈希防篡改防线] 7 类非法/篡改 ZIP 均进 error 终态且零落盘逃逸与零残留（§3.1, T11）', async () => {
  const prep = await startIsolatedServer({ tag: 't09-prep', hideSystemBrowsers: true });
  const runDir = prep.runDir;
  await prep.stop({ cleanupDir: false });

  const stub = await createDownloadHttpsStub(runDir);
  const srv = await startIsolatedServer({
    tag: 't09-zip',
    existingRunDir: runDir,
    hideSystemBrowsers: true,
    enableNetPreload: true,
    httpsStubPort: stub.port,
    caCertPath: stub.caCertPath,
  });

  try {
    const vectors = buildR331bZipVectors();
    const cases = [
      ['corruptCrc', vectors.corruptCrc],
      ['encryptedEntry', vectors.encryptedEntry],
      ['windowsReserved', vectors.windowsReserved],
      ['traversalAndBadSymlink', vectors.traversalAndBadSymlink],
      ['unicodeCollision', vectors.unicodeCollision],
      ['zipBomb', vectors.zipBomb],
      ['untrustedValidZip', vectors.validDelayedAndSymlink],
    ];

    for (const [label, zipBuf] of cases) {
      stub.state.defaultMode = 'ok-bytes';
      stub.state.hostModes = {};
      stub.state.payload = zipBuf;

      const startRes = await srv.api('POST', '/api/managed-browser/runtime/download', { source: 'official' });
      assert.equal(startRes.status, 202, `[${label}] 发起下载应返 202，实际 ${startRes.status}: ${startRes.text}`);

      const end = await pollRuntimeProgress(srv, (p) => p.state === 'error' || p.state === 'ready');
      assert.equal(end.status, 200);
      assert.equal(end.json?.state, 'error', `[${label}] 非官方/恶意 ZIP 绝不可进入 ready 态`);
      assert.equal(end.json?.phase, 'error');
      assert.ok(
        ['MB_ARCHIVE_INVALID', 'MB_CHECKSUM_UNAVAILABLE'].includes(end.json?.error?.code),
        `[${label}] 失败码须为 MB_ARCHIVE_INVALID 或 MB_CHECKSUM_UNAVAILABLE，实际 ${JSON.stringify(end.json?.error)}`,
      );

      // 验证未发生目录穿越逃逸、未标记为已安装
      assert.equal(fs.existsSync(path.join(srv.guiDir, 'r331b-zip-escape-sentinel.txt')), false, `[${label}] 绝不可逃逸写入 ~/.claude-gui`);
      assert.equal(fs.existsSync(path.join(srv.home, 'r331b-zip-escape-sentinel.txt')), false, `[${label}] 绝不可逃逸写入 HOME`);
      const st = await srv.api('GET', '/api/managed-browser/status');
      assert.equal(st.json?.managedRuntime?.installed, false, `[${label}] 失败后 managedRuntime.installed 必须保持 false`);
    }
  } finally {
    await srv.stop({ cleanupDir: true });
    await stub.close();
  }
});

test('T10 [导入·只读预览、7 叶键偏好合并/损坏重建、书签增量、Top 20 清洗、扩展指引与零敏触碰]（§4.1–§4.3, T7）', async () => {
  const srv = await startIsolatedServer({ tag: 't10-import' });
  try {
    const chromeFix = seedBrowserProfileFixture(srv.home, {
      browser: 'chrome',
      profileName: 'Default',
      topSitesMode: 'wal',
      includeSensitiveDecoys: true,
    });
    const edgeCorrupt = seedBrowserProfileFixture(srv.home, {
      browser: 'edge',
      profileName: 'Default',
      topSitesMode: 'corrupt',
      includeSensitiveDecoys: true,
    });
    const chromeHistoryFallback = seedBrowserProfileFixture(srv.home, {
      browser: 'chrome',
      profileName: 'Profile 1',
      displayName: '历史回退账号',
      topSitesMode: 'history-fallback',
    });

    // 1) 非法 sourceId / 外部路径注入 -> 400 MB_INVALID_SOURCE_ID
    for (const badId of ['../etc/passwd', '/Users/fake/Chrome', 'safari:Default', 'chrome:../../etc']) {
      const r = await srv.api('POST', '/api/managed-browser/import/preview', { sourceId: badId });
      assert.equal(r.status, 400, `非法 sourceId=${badId} 须返 400，实际 ${r.status}`);
      assert.equal(r.json?.code, 'MB_INVALID_SOURCE_ID');
    }

    // 2) 只读预览统计（正常 WAL Top Sites vs 损坏库 skipped vs History 回退）
    const prevNormal = await srv.api('POST', '/api/managed-browser/import/preview', { sourceId: chromeFix.sourceId });
    assert.equal(prevNormal.status, 200, `preview 须返 200，实际 ${prevNormal.status}: ${prevNormal.text}`);
    assertNoStoreJson(prevNormal, 'preview normal');
    assert.equal(prevNormal.json?.summary?.topSitesSource, 'top_sites');
    assert.ok(prevNormal.json?.summary?.topSitesCount > 0 && prevNormal.json?.summary?.topSitesCount <= 20, 'topSitesCount 须在 1..20');
    assert.equal(prevNormal.json?.summary?.extensionsCount, 2);
    assert.equal(prevNormal.json?.targetRunning, false);
    for (const k of prevNormal.json?.summary?.preferencesKeys || []) {
      assert.ok(ALLOWED_PREF_KEYS.includes(k), `预览偏好键 ${k} 必须属于 7 白名单`);
    }

    const prevFallback = await srv.api('POST', '/api/managed-browser/import/preview', { sourceId: chromeHistoryFallback.sourceId });
    assert.equal(prevFallback.status, 200);
    assert.equal(prevFallback.json?.summary?.topSitesSource, 'history', 'Top Sites 缺表时应回退读取 History');

    const prevCorrupt = await srv.api('POST', '/api/managed-browser/import/preview', { sourceId: edgeCorrupt.sourceId });
    assert.equal(prevCorrupt.status, 200);
    assert.equal(prevCorrupt.json?.summary?.topSitesSource, 'none');
    assert.ok(Array.isArray(prevCorrupt.json?.skipped) && prevCorrupt.json.skipped.length >= 1, '损坏数据库必须列入 skipped');

    // 3) 空导入项 -> 400 MB_INVALID_INPUT
    const emptyApply = await srv.api('POST', '/api/managed-browser/import/apply', {
      sourceId: chromeFix.sourceId,
      profileId: 'default',
      items: { bookmarks: false, preferences: false, topSites: false, extensions: false },
    });
    assert.equal(emptyApply.status, 400);
    assert.equal(emptyApply.json?.code, 'MB_INVALID_INPUT');

    // 4) 首次全白名单导入
    const firstApply = await srv.api('POST', '/api/managed-browser/import/apply', {
      sourceId: chromeFix.sourceId,
      profileId: 'default',
      items: { bookmarks: true, preferences: true, topSites: true, extensions: true },
      restartIfRunning: false,
    });
    assert.equal(firstApply.status, 200, `apply 须返 200，实际 ${firstApply.status}: ${firstApply.text}`);
    assertNoStoreJson(firstApply, 'import/apply');
    assert.equal(firstApply.json?.ok, true);
    assert.equal(firstApply.json?.restarted, false);
    assert.ok(firstApply.json?.imported?.topSitesCount <= 20 && firstApply.json?.imported?.topSitesCount >= 1);
    assert.equal(firstApply.json?.imported?.extensionsCount, 2);

    // 校验已导入 topSites 与 extensions 清洗与安全规范
    const imp = await srv.api('GET', '/api/managed-browser/imported?profileId=default');
    assert.equal(imp.status, 200);
    assert.ok(imp.json.topSites.length <= 20);
    for (const site of imp.json.topSites) {
      assert.ok(/^https?:\/\//.test(site.url), `导入常用站点仅允许 http/https，实际 ${site.url}`);
      assert.equal(site.url.includes('@'), false, `常用站点必须剥离内嵌凭据，实际 ${site.url}`);
      assert.equal(site.url.includes('?'), false, `常用站点必须剥离 query 参数，实际 ${site.url}`);
      assert.equal(site.url.includes('#'), false, `常用站点必须剥离 hash 片段，实际 ${site.url}`);
      assertCleanDisplayText(site.title, 'topSite.title');
    }
    assert.ok(imp.json.topSites.some((s) => s.url === 'https://portal.example.com/app/home'), '含凭据站点清洗后应保留 origin + pathname');

    for (const ext of imp.json.extensions) {
      assertCleanDisplayText(ext.name, 'extension.name');
      assert.ok(ext.name.length <= 100, `扩展名称截断 <= 100，实测 ${ext.name.length}`);
      assert.equal(/[.\s]$/.test(String(ext.version || '')), false, `扩展版本不得带尾点或尾空格，实际 "${ext.version}"`);
      assert.ok(
        /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com|microsoftedge\.microsoft\.com)\//.test(String(ext.storeUrl || ext.url || '')),
        `扩展指引链接须指向官方商店域名，实际 ${JSON.stringify(ext)}`,
      );
    }

    // 5) 检验目标目录落盘零敏感文件 & 源敏感诱饵零改动
    const markers = [
      ...Object.values(chromeFix.sensitiveSnapshots).map((s) => s.marker),
      'R331B_EXT_CODE_MUST_NOT_BE_COPIED',
      'MUST_NEVER_IMPORT_TOKEN',
      'DO_NOT_IMPORT_ME',
    ];
    chromeFix.verifySensitiveUntouched();
    edgeCorrupt.verifySensitiveUntouched();
    assertDirContainsNoSensitiveFiles(srv.guiDir, markers);

    // 6) 二次增量导入：定位目标档案中的 Bookmarks & Preferences 文件（纯外部文件观测），注入自定义书签与损坏偏好验证增量与备份重建
    const findFilesByName = (root, name) => {
      const out = [];
      const stack = [root];
      while (stack.length) {
        const cur = stack.pop();
        let ents = [];
        try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
        for (const e of ents) {
          const full = path.join(cur, e.name);
          if (e.isDirectory()) stack.push(full);
          else if (e.name === name) out.push(full);
        }
      }
      return out;
    };
    const bmFiles = findFilesByName(srv.guiDir, 'Bookmarks');
    const prefFiles = findFilesByName(srv.guiDir, 'Preferences');
    assert.ok(bmFiles.length >= 1, '导入书签后应在隔离档案下生成 Bookmarks');
    assert.ok(prefFiles.length >= 1, '导入偏好后应在隔离档案下生成 Preferences');

    // 在目标书签中插入既有书签，并故意破坏目标 Preferences JSON
    const bmObj = JSON.parse(fs.readFileSync(bmFiles[0], 'utf8'));
    bmObj.roots.bookmark_bar.children.push({
      id: '88888',
      name: 'EXISTING_KEEP_BOOKMARK',
      type: 'url',
      url: 'https://keep-existing.example.com/',
    });
    fs.writeFileSync(bmFiles[0], JSON.stringify(bmObj, null, 2));
    fs.writeFileSync(prefFiles[0], '{ BROKEN_TARGET_PREFS', 'utf8');

    const secondApply = await srv.api('POST', '/api/managed-browser/import/apply', {
      sourceId: chromeFix.sourceId,
      profileId: 'default',
      items: { bookmarks: true, preferences: true, topSites: false, extensions: false },
    });
    assert.equal(secondApply.status, 200, `二次增量导入须返 200，实际 ${secondApply.status}: ${secondApply.text}`);

    const bmAfter = fs.readFileSync(bmFiles[0], 'utf8');
    assert.ok(bmAfter.includes('EXISTING_KEEP_BOOKMARK'), '目标已有书签必须保留不被覆盖');
    const prefAfterObj = JSON.parse(fs.readFileSync(prefFiles[0], 'utf8'));
    assert.equal(prefAfterObj?.intl?.accept_languages, 'zh-CN,zh,en-US,en', '损坏的目标 Preferences 应备份并基于空对象重建 7 白名单叶键');
  } finally {
    await srv.stop();
  }
});

test('T11 [导入·运行中原子拒绝与已导入数据管理] 混选 409 零半写，仅选站点/扩展运行中可导可删（§4.3–§4.4, T8, T14）', async () => {
  const srv = await startIsolatedServer({ tag: 't11-running-import' });
  try {
    const fix = seedBrowserProfileFixture(srv.home, { browser: 'chrome', profileName: 'Default' });
    const launched = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default' });
    assert.equal(launched.status, 200, `launch 须返 200，实际 ${launched.status}: ${launched.text.slice(0, 140)}`);

    // 1) 运行中混选 bookmarks + topSites 且 restartIfRunning=false -> 整体原子拒绝 409 MB_BROWSER_RUNNING
    const mixed = await srv.api('POST', '/api/managed-browser/import/apply', {
      sourceId: fix.sourceId,
      profileId: 'default',
      items: { bookmarks: true, preferences: false, topSites: true, extensions: false },
      restartIfRunning: false,
    });
    assert.equal(mixed.status, 409, `运行中混选书签+常用站点须返 409，实际 ${mixed.status}: ${mixed.text}`);
    assert.equal(mixed.json?.code, 'MB_BROWSER_RUNNING');

    // 验证原子性：topSites 亦未被半写入
    const impEmpty = await srv.api('GET', '/api/managed-browser/imported?profileId=default');
    assert.equal(impEmpty.status, 200);
    assert.deepEqual(impEmpty.json?.topSites, [], '原子拒绝后 topSites 必须保持为空');

    // 2) 运行中仅选 topSites 与 extensions -> 直接成功 200
    const safeRunning = await srv.api('POST', '/api/managed-browser/import/apply', {
      sourceId: fix.sourceId,
      profileId: 'default',
      items: { bookmarks: false, preferences: false, topSites: true, extensions: true },
      restartIfRunning: false,
    });
    assert.equal(safeRunning.status, 200, `运行中仅导站点/扩展须返 200，实际 ${safeRunning.status}: ${safeRunning.text}`);
    assert.ok(safeRunning.json?.imported?.topSitesCount >= 1);
    assert.equal(safeRunning.json?.imported?.extensionsCount, 2);

    // 3) 运行中分别清理 topSites / extensions / all（kind=all 固定返回有序两项 ["topSites", "extensions"]）
    const delSites = await srv.api('DELETE', '/api/managed-browser/imported?profileId=default&kind=topSites');
    assert.equal(delSites.status, 200);
    assert.deepEqual(delSites.json?.cleared, ['topSites']);

    const afterSites = await srv.api('GET', '/api/managed-browser/imported?profileId=default');
    assert.deepEqual(afterSites.json?.topSites, []);
    assert.equal(afterSites.json?.extensions?.length, 2);

    const delAll = await srv.api('DELETE', '/api/managed-browser/imported?profileId=default&kind=all');
    assert.equal(delAll.status, 200);
    assert.deepEqual(delAll.json?.cleared, ['topSites', 'extensions'], 'kind=all 必须返回有序数组 ["topSites", "extensions"]');

    const afterAll = await srv.api('GET', '/api/managed-browser/imported?profileId=default');
    assert.deepEqual(afterAll.json?.topSites, []);
    assert.deepEqual(afterAll.json?.extensions, []);
  } finally {
    await srv.stop();
  }
});

test('T12 [设置·keychainMode 与 aiBridgeEnabled 策略往返] 重启前持续 restartRequired: true，重启后复位（§2.3, T14）', async () => {
  const srv = await startIsolatedServer({ tag: 't12-settings' });
  try {
    // 1) 默认 GET /settings
    const s0 = await srv.api('GET', '/api/managed-browser/settings');
    assert.equal(s0.status, 200, `GET /settings 须返 200，实际 ${s0.status}: ${s0.text}`);
    assertNoStoreJson(s0, 'GET /settings');
    assert.equal(s0.json?.ok, true);
    assert.equal(s0.json?.restartRequired, false);
    if (process.platform === 'win32') {
      assert.equal(s0.json?.keychainMode, 'system');
      assert.deepEqual(s0.json?.supportedModes, ['system']);
      const winMock = await srv.api('POST', '/api/managed-browser/settings', { keychainMode: 'mock' });
      assert.equal(winMock.status, 400);
      assert.equal(winMock.json?.code, 'MB_INVALID_INPUT');
    } else {
      assert.equal(s0.json?.keychainMode, 'mock');
      assert.deepEqual(s0.json?.supportedModes, ['mock', 'system']);
    }

    // 2) 空对象或非法枚举 -> 400 MB_INVALID_INPUT
    for (const bad of [{}, { keychainMode: 'invalid' }, { aiBridgeEnabled: 'yes' }]) {
      const r = await srv.api('POST', '/api/managed-browser/settings', bad);
      assert.equal(r.status, 400, `非法设置 ${JSON.stringify(bad)} 须返 400，实际 ${r.status}`);
      assert.equal(r.json?.code, 'MB_INVALID_INPUT');
    }

    // 3) 启动专属浏览器后修改 aiBridgeEnabled：即时生效且不触发 restartRequired
    const launched = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default' });
    assert.equal(launched.status, 200);

    const toggleBridge = await srv.api('POST', '/api/managed-browser/settings', { aiBridgeEnabled: false });
    assert.equal(toggleBridge.status, 200);
    assert.equal(toggleBridge.json?.aiBridgeEnabled, false);
    assert.equal(toggleBridge.json?.restartRequired, false, '仅切 aiBridgeEnabled 不得置 restartRequired');

    // 4) 非 Windows 运行中切换 keychainMode -> restartRequired: true 且后续 GET 持续保持，直至重启复位
    if (process.platform !== 'win32') {
      const sw = await srv.api('POST', '/api/managed-browser/settings', { keychainMode: 'system' });
      assert.equal(sw.status, 200);
      assert.equal(sw.json?.keychainMode, 'system');
      assert.equal(sw.json?.restartRequired, true);

      // 不强行关闭运行中的窗口
      const stStill = await srv.api('GET', '/api/managed-browser/status');
      assert.equal(stStill.json?.instance?.running, true, '切换 keychainMode 绝不可强行中断运行中窗口');

      // 连续 GET /settings 持续返回 restartRequired: true
      const sMid = await srv.api('GET', '/api/managed-browser/settings');
      assert.equal(sMid.json?.keychainMode, 'system');
      assert.equal(sMid.json?.restartRequired, true, '浏览器重启前 GET /settings 必须持续返回 restartRequired: true');

      // 关闭并重新启动后，restartRequired 复位为 false
      await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
      const relaunched = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default' });
      assert.equal(relaunched.status, 200);

      const sAfter = await srv.api('GET', '/api/managed-browser/settings');
      assert.equal(sAfter.json?.keychainMode, 'system');
      assert.equal(sAfter.json?.restartRequired, false, '浏览器重启后 restartRequired 必须复位为 false');
    }
  } finally {
    await srv.stop();
  }
});
