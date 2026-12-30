// r362-browser-ux-redesign 后端 API 黑盒验收（一）：T01–T03
// 覆盖：B12 / B19（浏览器偏好接口与全向量 URL 安全校验）、B20（持久化文件安全与并发）、B05（双栈活跃开发服务探测）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_QUICK_PORTS,
  assertErrorJson,
  assertNoStoreHeaders,
  httpRaw,
  sleep,
  startIsolatedServer,
} from './helpers/harness.mjs';
import { createIpv6OnlyTargetServer, createTargetServer } from './helpers/target-server.mjs';

test('T01 [B12 / B19] GET/PUT /api/prefs/browser 默认契约、415/413/400 精确错误码与全向量 URL 安全拦截及合法路径 @ 放行', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t01-prefs' });
  try {
    // 1) 全新环境 GET 默认配置与防缓存响应头
    const g0 = await srv.api('GET', '/api/prefs/browser');
    assert.equal(g0.status, 200, `全新 GET 须返 200: ${g0.text}`);
    assertNoStoreHeaders(g0, 'GET /api/prefs/browser', { requirePragma: true });
    assert.deepEqual(g0.json, {
      ok: true,
      homepageMode: 'start-page',
      customHomepageUrl: '',
      searchEngine: 'bing',
      quickPorts: DEFAULT_QUICK_PORTS,
    });

    // 2) Content-Type 校验：非 application/json -> 415；带 charset=utf-8 -> 200
    const badCt = await httpRaw(srv.port, {
      method: 'PUT',
      path: '/api/prefs/browser',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ searchEngine: 'google' }),
    });
    assertErrorJson(badCt, 415, 'UNSUPPORTED_MEDIA_TYPE', 'PUT text/plain', { requirePragma: true });

    const okCharset = await httpRaw(srv.port, {
      method: 'PUT',
      path: '/api/prefs/browser',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ searchEngine: 'google' }),
    });
    assert.equal(okCharset.status, 200, `application/json; charset=utf-8 须返 200: ${okCharset.text}`);
    assertNoStoreHeaders(okCharset, 'PUT charset=utf-8', { requirePragma: true });
    assert.equal(okCharset.json?.searchEngine, 'google');
    assert.equal(fs.existsSync(srv.browserPrefsPath), true, 'PUT 成功后须持久化 browser-prefs.json');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(srv.browserPrefsPath).mode & 0o777;
      assert.equal(mode, 0o600, `browser-prefs.json POSIX 权限须为 0600，实际 0${mode.toString(8)}`);
    }

    const baselineDisk = fs.readFileSync(srv.browserPrefsPath, 'utf8');

    // 3) 8 KiB 请求体上限 -> 413 PAYLOAD_TOO_LARGE
    const hugeBody = JSON.stringify({
      searchEngine: 'bing',
      customHomepageUrl: `https://example.com/${'a'.repeat(9000)}`,
    });
    const tooLarge = await srv.api('PUT', '/api/prefs/browser', hugeBody);
    assertErrorJson(tooLarge, 413, 'PAYLOAD_TOO_LARGE', 'PUT > 8 KiB', { requirePragma: true });

    // 4) 畸形 JSON / 非纯对象 / 空对象 / 未知字段 / 自定义主页为空 / 超 2048B -> 400 INVALID_INPUT
    const invalidPayloads = [
      ['畸形 JSON', '{not-valid-json'],
      ['顶层数组', JSON.stringify([{ searchEngine: 'bing' }])],
      ['空对象', JSON.stringify({})],
      ['未知字段', JSON.stringify({ searchEngine: 'google', extraHack: 1 })],
      ['非法搜索引擎', JSON.stringify({ searchEngine: 'yahoo' })],
      ['非法主页模式', JSON.stringify({ homepageMode: 'blank' })],
      ['custom-url 且空 URL', JSON.stringify({ homepageMode: 'custom-url', customHomepageUrl: '' })],
      ['customHomepageUrl 超 2048 UTF-8 字节', JSON.stringify({ customHomepageUrl: `https://example.com/${'x'.repeat(2040)}` })],
    ];
    for (const [label, payload] of invalidPayloads) {
      const r = await srv.api('PUT', '/api/prefs/browser', payload);
      assertErrorJson(r, 400, 'INVALID_INPUT', label, { requirePragma: true });
    }
    assert.equal(fs.readFileSync(srv.browserPrefsPath, 'utf8'), baselineDisk, '非法输入绝不可改写磁盘文件');

    // 5) customHomepageUrl 全向量安全拦截（均须返 400 INVALID_INPUT 且不落盘）
    const maliciousUrls = [
      'about:blank',
      'file:///etc/passwd',
      'JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'blob:https://example.com/1',
      'chrome://settings',
      'edge://settings',
      'ftp://example.com/pub',
      'C:\\Users\\demo',
      'https://example.com/a\\b',
      'https://example.com/\nfoo',
      'https://example.com/\rfoo',
      '\thttps://example.com/',
      '\uFEFFhttps://example.com/',
      'https://example.com/\u202eevil',
      'https://example.com/\u200f',
      'https://example.com/\u2066',
      'https://u:p@example.com/',
      'https://user@example.com/path',
      'http://127.0.0.1:0/',
      'http://127.0.0.1:99999/',
      'http://metadata.google.internal/',
      'http://metadata.google.internal./',
      'http://sub.metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/',
      'http://instance-data/',
      'http://169.254.169.254/',
      'http://169.254.169.254/latest?a=1',
      'http://0.0.0.0:8080/',
      'http://0.5/',
      'http://0.5:8080/',
      'http://2852039166/',
      'http://0xa9fea9fe/',
      'http://[::]/',
      'http://[fe80::1]/',
      'http://[fd00:ec2::254]/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://[64:ff9b::a9fe:a9fe]/',
      'http://[2002:a9fe:a9fe::1]/',
      'http://127.0.0.1:6677/',
      'http://localhost:6689/',
      'http://127.0.0.1:6710/',
      'http://127.0.0.1:8788/',
      'http://127.0.0.1:8789/',
      'http://127.0.0.1:8790/',
      'http://127.0.0.1:8798/',
      'http://127.0.0.1:8799/',
      `http://127.0.0.1:${srv.port}/`,
      `http://127.0.0.1:${srv.oaProxyPort}/`,
      `http://127.0.0.1:${srv.anProxyPort}/`,
      `http://127.0.0.1:${srv.gmProxyPort}/`,
      'http://127.0.0.1:22/',
      'http://127.1:22/',
      'http://[::1]:22/',
      'http://[::ffff:127.0.0.1]:22/',
    ];
    for (const u of maliciousUrls) {
      const r = await srv.api('PUT', '/api/prefs/browser', {
        homepageMode: 'custom-url',
        customHomepageUrl: u,
      });
      assertErrorJson(r, 400, 'INVALID_INPUT', `恶意 URL 须拦截: ${JSON.stringify(u)}`, { requirePragma: true });
    }
    assert.equal(fs.readFileSync(srv.browserPrefsPath, 'utf8'), baselineDisk, '全部恶意 URL 拦截后磁盘须逐字节不变');

    // 6) 合法放行：路径含 @、首尾普通空格剥离、合法高位 IPv4/IPv6 本地开发端口
    const okAt = await srv.api('PUT', '/api/prefs/browser', {
      homepageMode: 'custom-url',
      customHomepageUrl: 'https://youtube.com/@channel',
    });
    assert.equal(okAt.status, 200, `路径含 @ 须放行: ${okAt.text}`);
    assert.equal(okAt.json?.customHomepageUrl, 'https://youtube.com/@channel');

    const okLocalTrim = await srv.api('PUT', '/api/prefs/browser', {
      homepageMode: 'custom-url',
      customHomepageUrl: '  http://127.0.0.1:5173/home  ',
    });
    assert.equal(okLocalTrim.status, 200, `合法本地高位端口与首尾普通空格须放行: ${okLocalTrim.text}`);
    assert.equal(okLocalTrim.json?.customHomepageUrl, 'http://127.0.0.1:5173/home');

    const okIpv6 = await srv.api('PUT', '/api/prefs/browser', {
      homepageMode: 'custom-url',
      customHomepageUrl: 'http://[::1]:3000/',
    });
    assert.equal(okIpv6.status, 200, `合法 IPv6 本地高位端口须放行: ${okIpv6.text}`);
    assert.equal(okIpv6.json?.homepageMode, 'custom-url');
  } finally {
    await srv.stop();
  }
});

test('T02 [B20] browser-prefs.json UTF-8 BOM、软链拒写、超 64 KiB 与损坏 0600 备份 3 份剪枝、不可读保护及 5 路并发写', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t02-storage' });
  try {
    // 1) 前导 UTF-8 BOM 合法文件可正常解析
    const bomPayload = `\uFEFF${JSON.stringify({
      homepageMode: 'start-page',
      customHomepageUrl: '',
      searchEngine: 'duckduckgo',
      quickPorts: [{ label: 'BOM-Dev', port: 5173 }],
    })}`;
    fs.writeFileSync(srv.browserPrefsPath, bomPayload, { encoding: 'utf8', mode: 0o600 });
    const gBom = await srv.api('GET', '/api/prefs/browser');
    assert.equal(gBom.status, 200);
    assert.equal(gBom.json?.searchEngine, 'duckduckgo');
    assert.deepEqual(gBom.json?.quickPorts, [{ label: 'BOM-Dev', port: 5173 }]);

    // 2) 目标替换为符号链接 -> GET 保守不 500；PUT 返 500 STORAGE_WRITE_FAILED 且绝不跟随改写目标
    const outsideTarget = path.join(srv.runDir, 'outside-secret.txt');
    const sentinel = 'R362_SYMLINK_SENTINEL_DO_NOT_MODIFY';
    fs.writeFileSync(outsideTarget, sentinel, 'utf8');
    fs.unlinkSync(srv.browserPrefsPath);
    fs.symlinkSync(outsideTarget, srv.browserPrefsPath);

    const gSym = await srv.api('GET', '/api/prefs/browser');
    assert.equal(gSym.status, 200, `符号链接时 GET 须保守兜底返 200: ${gSym.text}`);
    const pSym = await srv.api('PUT', '/api/prefs/browser', { searchEngine: 'baidu' });
    assertErrorJson(pSym, 500, 'STORAGE_WRITE_FAILED', '符号链接 PUT 须拒写', { requirePragma: true });
    assert.equal(fs.readFileSync(outsideTarget, 'utf8'), sentinel, '符号链接目标文件严禁被覆写');
    assert.equal(fs.lstatSync(srv.browserPrefsPath).isSymbolicLink(), true, '原符号链接不得被破坏');
    fs.unlinkSync(srv.browserPrefsPath);

    // 3) 超 64 KiB（128 KiB）损坏与连续 5 次损坏 -> GET 保守兜底不坏原盘，PUT 原子备份 0600 并重建且最多留存 3 份
    for (let i = 0; i < 5; i += 1) {
      const corruptData = i === 0
        ? `{"corrupt": "${'Z'.repeat(130 * 1024)}"}` // > 64 KiB
        : `{broken-json-${i}`;
      fs.writeFileSync(srv.browserPrefsPath, corruptData, { mode: 0o600 });

      const gCorrupt = await srv.api('GET', '/api/prefs/browser');
      assert.equal(gCorrupt.status, 200, `第 ${i + 1} 次损坏时 GET 须保守兜底`);
      assert.equal(fs.readFileSync(srv.browserPrefsPath, 'utf8'), corruptData, 'GET 不得破坏原盘损坏文件');

      const pFix = await srv.api('PUT', '/api/prefs/browser', {
        searchEngine: i % 2 === 0 ? 'google' : 'bing',
      });
      assert.equal(pFix.status, 200, `第 ${i + 1} 次损坏后 PUT 须安全备份并重建: ${pFix.text}`);
      await sleep(25);
    }

    const corruptBackups = fs.readdirSync(srv.guiDir).filter((f) => f.startsWith('browser-prefs.json.corrupt-'));
    assert.ok(corruptBackups.length >= 1 && corruptBackups.length <= 3, `corrupt 备份须留存 1..3 份（最多最新 3 份），实际 ${corruptBackups.length}: ${JSON.stringify(corruptBackups)}`);
    if (process.platform !== 'win32') {
      for (const f of corruptBackups) {
        const m = fs.statSync(path.join(srv.guiDir, f)).mode & 0o777;
        assert.equal(m, 0o600, `损坏备份 ${f} 权限须为 0600，实际 0${m.toString(8)}`);
      }
    }

    // 4) POSIX 不可读保护（chmod 000，非 root 生效）：GET 兜底不 500；PUT 返 500 STORAGE_WRITE_FAILED 且原盘逐字节不变
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const beforeChmod = fs.readFileSync(srv.browserPrefsPath);
      fs.chmodSync(srv.browserPrefsPath, 0o000);
      try {
        const gUnreadable = await srv.api('GET', '/api/prefs/browser');
        assert.equal(gUnreadable.status, 200, `chmod 000 时 GET 须保守兜底返 200: ${gUnreadable.text}`);

        const pUnreadable = await srv.api('PUT', '/api/prefs/browser', { searchEngine: 'baidu' });
        assertErrorJson(pUnreadable, 500, 'STORAGE_WRITE_FAILED', 'chmod 000 时 PUT 须返 500', { requirePragma: true });
      } finally {
        fs.chmodSync(srv.browserPrefsPath, 0o600);
      }
      assert.deepEqual(fs.readFileSync(srv.browserPrefsPath), beforeChmod, '不可读拒绝写入后原盘须逐字节不变');
    }

    // 5) 5 路并发 PUT -> 全部返回 200，最终落盘文件为合法完整 JSON 且与 GET 一致
    const engines = ['bing', 'google', 'duckduckgo', 'baidu', 'google'];
    const results = await Promise.all(
      engines.map((eng, idx) => srv.api('PUT', '/api/prefs/browser', {
        searchEngine: eng,
        quickPorts: [{ label: `Conc-${idx}`, port: 5100 + idx }],
      })),
    );
    for (const r of results) {
      assert.equal(r.status, 200, `并发 PUT 须成功: ${r.text}`);
    }
    const diskJson = JSON.parse(fs.readFileSync(srv.browserPrefsPath, 'utf8'));
    const gFinal = await srv.api('GET', '/api/prefs/browser');
    assert.equal(gFinal.status, 200);
    assert.equal(gFinal.json.searchEngine, diskJson.searchEngine);
    assert.deepEqual(gFinal.json.quickPorts, diskJson.quickPorts);
  } finally {
    await srv.stop();
  }
});

test('T03 [B05] GET /api/web-preview/dev-servers 双栈探活（仅 IPv4/仅 IPv6）、偏好优先补齐、忽略恶意 query 与缓存失效', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t03-devservers' });
  const v4 = await createTargetServer({ tag: 'v4-probe' });
  let v6 = null;
  try {
    try {
      v6 = await createIpv6OnlyTargetServer({ tag: 'v6-probe' });
    } catch {
      v6 = null;
    }

    // 1) 未配置进 quickPorts 前，携带恶意 query 参数探活：忽略全部 query 参数，绝不探测客户端指定的端口/主机
    const qRes = await srv.api(
      'GET',
      `/api/web-preview/dev-servers?host=169.254.169.254&port=${v4.port}&ports=${v4.port},22,6677`,
    );
    assert.equal(qRes.status, 200, `dev-servers 探活须返 200: ${qRes.text}`);
    assertNoStoreHeaders(qRes, 'GET /api/web-preview/dev-servers');
    assert.equal(qRes.json?.ok, true);
    assert.ok(Array.isArray(qRes.json?.servers), 'servers 须为数组');

    const protectedSet = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799, srv.port, srv.oaProxyPort, srv.anProxyPort, srv.gmProxyPort]);
    for (const s of qRes.json.servers) {
      assert.ok(s.port >= 1024, `探活结果绝不得含特权端口: ${JSON.stringify(s)}`);
      assert.ok(!protectedSet.has(s.port), `探活结果绝不得含受保护端口: ${JSON.stringify(s)}`);
    }
    assert.equal(
      qRes.json.servers.some((s) => s.port === v4.port),
      false,
      '未在 quickPorts/内置列表中时，仅靠 query 参数绝不得触发对该端口的探测',
    );

    // 2) 将仅 IPv4 与仅 IPv6 端口写入用户 quickPorts -> 缓存自动失效并立即识别存活
    const customPorts = [{ label: 'R362-IPv4-Dev', port: v4.port }];
    if (v6) customPorts.push({ label: 'R362-IPv6-Only', port: v6.port });

    const putRes = await srv.api('PUT', '/api/prefs/browser', { quickPorts: customPorts });
    assert.equal(putRes.status, 200, `写入 quickPorts 须返 200: ${putRes.text}`);

    // 并发 3 路探测（验证并发合并去重且稳定返回相同双栈结果）
    const concurrent = await Promise.all([
      srv.api('GET', '/api/web-preview/dev-servers'),
      srv.api('GET', '/api/web-preview/dev-servers'),
      srv.api('GET', '/api/web-preview/dev-servers'),
    ]);
    for (const r of concurrent) {
      assert.equal(r.status, 200);
      assertNoStoreHeaders(r, 'concurrent dev-servers');
      const hitV4 = r.json.servers.find((s) => s.port === v4.port);
      assert.ok(hitV4, `应识别存活的 IPv4 端口 ${v4.port}，实际: ${JSON.stringify(r.json.servers)}`);
      assert.equal(hitV4.alive, true);
      assert.equal(hitV4.label, 'R362-IPv4-Dev');
      assert.equal(hitV4.url, `http://localhost:${v4.port}`, 'IPv4 连通项须返回 http://localhost:<port>');

      if (v6) {
        const hitV6 = r.json.servers.find((s) => s.port === v6.port);
        assert.ok(hitV6, `应识别存活的仅 IPv6 端口 ${v6.port}，实际: ${JSON.stringify(r.json.servers)}`);
        assert.equal(hitV6.alive, true);
        assert.equal(hitV6.label, 'R362-IPv6-Only');
        assert.equal(hitV6.url, `http://[::1]:${v6.port}`, '仅 IPv6 ::1 连通项须返回 http://[::1]:<port>');
      }
    }

    // 3) 偏好更新后立即清除探活缓存：关闭 v4 并更新偏好 -> 立即不再返回 v4
    await v4.close();
    const putAgain = await srv.api('PUT', '/api/prefs/browser', {
      quickPorts: [{ label: 'R362-IPv4-Stopped', port: v4.port }],
    });
    assert.equal(putAgain.status, 200);
    const afterStop = await srv.api('GET', '/api/web-preview/dev-servers');
    assert.equal(afterStop.status, 200);
    assert.equal(
      afterStop.json.servers.some((s) => s.port === v4.port && s.alive),
      false,
      '关闭服务并更新偏好刷新缓存后，已停端口不得再报 alive',
    );
  } finally {
    if (v6) await v6.close().catch(() => {});
    await v4.close().catch(() => {});
    await srv.stop();
  }
});
