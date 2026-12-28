// r327 黑盒验收 · 安全门禁、渠道隔离、恶意归档、并发锁与脱敏（T08–T16）
// 依据：.devflow/r327-no-vpn-cli-installer-onboarding-接口.md §1 / §2 / §3 / §7
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ALL_PROTECTED_ENDPOINTS,
  createMirrorStub,
  getLanIPv4,
  makeRunDir,
  rawRequest,
  rmDirSafe,
  sleep,
  startIsolatedServer,
} from './helpers/r327-harness.mjs';
import {
  buildMaliciousTarball,
  buildValidNpmTarball,
  buildWrongArchBinary,
  sha256Hex,
} from './helpers/tar-fixtures.mjs';

async function withIsolatedEnv(tag, opts, fn) {
  const runDir = makeRunDir(tag);
  let stub = null;
  let srv = null;
  try {
    stub = await createMirrorStub(runDir);
    srv = await startIsolatedServer({ tag, existingRunDir: runDir, stub, ...opts });
    await fn({ runDir, stub, srv });
  } finally {
    if (srv) await srv.stop({ cleanupDir: false });
    if (stub) await stub.close();
    rmDirSafe(runDir);
  }
}

function readProcessRssBytes(pid) {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const kb = Number(out);
    return Number.isFinite(kb) ? kb * 1024 : 0;
  } catch {
    return 0;
  }
}

test('T08 [反向·本机回环、Host/Origin/Sec-Fetch-Site、Content-Type 与未鉴权 401] 覆盖全部 9 个受保护端点', async () => {
  const lanIp = getLanIPv4();
  const bindHost = lanIp ? '0.0.0.0' : '127.0.0.1';
  await withIsolatedEnv('t08', { host: bindHost, includeSystemPath: false }, async ({ srv }) => {
    for (const [method, urlPath] of ALL_PROTECTED_ENDPOINTS) {
      const body = method === 'POST' || method === 'DELETE' ? '{}' : undefined;

      // 1. 非回环 Host -> 403 FORBIDDEN_ORIGIN
      const rHost = await srv.api(method, urlPath, body, { headers: { Host: 'evil.example' } });
      assert.equal(rHost.status, 403, `${method} ${urlPath} 伪造 Host 应返 403，实际 ${rHost.status}`);
      assert.equal(rHost.json?.code, 'FORBIDDEN_ORIGIN', `${method} ${urlPath} 错误码应为 FORBIDDEN_ORIGIN`);

      // 2. 跨源 Origin -> 403 FORBIDDEN_ORIGIN
      const rOrig = await srv.api(method, urlPath, body, { headers: { Origin: 'https://evil.example' } });
      assert.equal(rOrig.status, 403, `${method} ${urlPath} 跨源 Origin 应返 403，实际 ${rOrig.status}`);
      assert.equal(rOrig.json?.code, 'FORBIDDEN_ORIGIN');

      // 3. Sec-Fetch-Site: cross-site / same-site（即使无 Origin）-> 403 FORBIDDEN_ORIGIN
      for (const sfs of ['cross-site', 'same-site']) {
        const rSfs = await srv.api(method, urlPath, body, { headers: { 'Sec-Fetch-Site': sfs } });
        assert.equal(rSfs.status, 403, `${method} ${urlPath} Sec-Fetch-Site=${sfs} 应返 403，实际 ${rSfs.status}`);
        assert.equal(rSfs.json?.code, 'FORBIDDEN_ORIGIN');
      }

      // 4. POST / DELETE 写端点缺 Content-Type 或 text/plain -> 400 INVALID_INPUT
      if (method === 'POST' || method === 'DELETE') {
        const rPlain = await srv.api(method, urlPath, '{}', { headers: { 'Content-Type': 'text/plain' } });
        assert.equal(rPlain.status, 400, `${method} ${urlPath} text/plain 应返 400，实际 ${rPlain.status}`);
        assert.equal(rPlain.json?.code, 'INVALID_INPUT');

        // 5. 语法错误 JSON / 非对象根 -> 400 INVALID_INPUT
        for (const badBody of ['{bad-json', 'null', '[]', '"str"', '123']) {
          const rBad = await srv.api(method, urlPath, badBody, { headers: { 'Content-Type': 'application/json' } });
          assert.equal(rBad.status, 400, `${method} ${urlPath} 非法请求体 ${badBody} 应返 400，实际 ${rBad.status}`);
          assert.equal(rBad.json?.code, 'INVALID_INPUT');
        }
      }
    }

    // 6. 非本机回环连接（经本机 LAN IP 访问）-> 403 LOCAL_ONLY；onboarding/status 返回 localInstallAllowed:false
    if (lanIp) {
      let lanPort = srv.port;
      let extraLanSrv = null;
      const netSt = await srv.api('GET', '/api/network');
      if (netSt.status === 200 && netSt.json?.lanMode === false) {
        // 含 *.local.js 的本地私用构建默认不自动生成随机密码，HOST=0.0.0.0 会按安全策略回落 127.0.0.1；
        // 先经公开接口在独立隔离目录设置测试密码并启用 0.0.0.0，再以同一目录重启监听 LAN。
        const runDirLan = makeRunDir('t08-lan');
        const stubLan = await createMirrorStub(runDirLan);
        const seedSrv = await startIsolatedServer({ tag: 't08-lan-seed', existingRunDir: runDirLan, stub: stubLan, includeSystemPath: false });
        try {
          const setNet = await seedSrv.api('POST', '/api/network', {
            host: '0.0.0.0',
            port: seedSrv.port,
            password: 'r327-lan-test-pass',
          });
          assert.equal(setNet.status, 200, `开启测试 LAN 监听应返 200，实际 ${setNet.status}: ${setNet.text}`);
        } finally {
          await seedSrv.stop({ cleanupDir: false });
        }
        extraLanSrv = await startIsolatedServer({
          tag: 't08-lan-live',
          host: '0.0.0.0',
          existingRunDir: runDirLan,
          stub: stubLan,
          includeSystemPath: false,
        });
        lanPort = extraLanSrv.port;
        extraLanSrv._stubLan = stubLan;
      }
      try {
        const rLan = await rawRequest({ port: lanPort }, 'GET', '/api/cli-installer/status', {
          host: lanIp, headers: { Host: `${lanIp}:${lanPort}` },
        });
        assert.equal(rLan.status, 403, `LAN 连接受保护端点应返 403，实际 ${rLan.status}`);
        assert.equal(rLan.json?.code, 'LOCAL_ONLY');

        const rOnbLan = await rawRequest({ port: lanPort }, 'GET', '/api/onboarding/status', {
          host: lanIp, headers: { Host: `${lanIp}:${lanPort}` },
        });
        assert.ok([200, 401].includes(rOnbLan.status));
        if (rOnbLan.status === 200) {
          assert.equal(rOnbLan.json.localInstallAllowed, false, 'LAN 来源 localInstallAllowed 须为 false');
        }
      } finally {
        if (extraLanSrv) {
          const st = extraLanSrv._stubLan;
          await extraLanSrv.stop({ cleanupDir: true });
          if (st) await st.close();
        }
      }
    }
  });

  // 7. 隧道/远程未鉴权访问只读接口 -> 401（先经公开认证接口启用远程访问密码）
  const runDir2 = makeRunDir('t08-auth');
  const stub2 = await createMirrorStub(runDir2);
  fs.writeFileSync(
    path.join(runDir2, 'home', '.claude-gui', 'network.json'),
    JSON.stringify({ tunnelHostname: 'tunnel.r327.example' }, null, 2),
  );
  const srv2 = await startIsolatedServer({ tag: 't08-auth', existingRunDir: runDir2, stub: stub2, includeSystemPath: false });
  try {
    const setPw = await srv2.api('POST', '/api/network/password', { password: 'r327-test-pass-123456' });
    assert.equal(setPw.status, 200, `启用远程访问密码应返 200，实际 ${setPw.status}: ${setPw.text}`);
    assert.equal(setPw.json?.ok, true);
    assert.equal(setPw.json?.hasPassword, true);

    const tunnelHeaders = {
      Host: 'tunnel.r327.example',
      'CF-Ray': 'r327-ray',
      'CF-Connecting-IP': '203.0.113.9',
    };
    const authSt = await srv2.api('GET', '/api/auth-status', undefined, { headers: tunnelHeaders });
    assert.equal(authSt.status, 200, `GET /api/auth-status 应返 200，实际 ${authSt.status}`);
    assert.equal(authSt.json?.required, true, '启用密码后远程隧道访问必须要求鉴权');
    assert.equal(authSt.json?.authed, false, '未带认证 Cookie 的隧道访问必须为未认证态');

    for (const roPath of ['/api/cli-installer/mirrors', '/api/onboarding/status']) {
      const rUnauth = await srv2.api('GET', roPath, undefined, { headers: tunnelHeaders });
      assert.equal(rUnauth.status, 401, `未认证远程请求 ${roPath} 应返 401，实际 ${rUnauth.status}`);
    }
  } finally {
    await srv2.stop({ cleanupDir: false });
    await stub2.close();
    rmDirSafe(runDir2);
  }
});

test('T09 [反向·非法 source、自定义 URL 字段、冲突字段与非法 version/mode] 零外呼拦截', async () => {
  await withIsolatedEnv('t09', { includeSystemPath: false }, async ({ stub, srv }) => {
    stub.clearLogs();
    const badSources = [
      { source: 'evil-mirror' },
      { source: 'npmmirror', url: 'https://evil.example/pkg.tgz' },
      { source: 'auto', registry: 'https://evil.example' },
      { source: 'auto', tarballUrl: 'https://evil.example/a.tgz' },
      { source: 'auto', downloadUrl: 'https://evil.example/a' },
      { source: 'auto', mirrorUrl: 'https://evil.example' },
      { source: 'auto', channel: 'official' },
      { source: 'auto', mirrorId: 'npmmirror' },
    ];
    for (const body of badSources) {
      const r = await srv.api('POST', '/api/cli-installer/install', body);
      assert.equal(r.status, 400, `非法源入参 ${JSON.stringify(body)} 应返 400，实际 ${r.status}`);
      assert.equal(r.json?.code, 'INVALID_SOURCE');
    }

    for (const version of ['../1.0.0', 'latest', '2.1', '2.1.3-beta.1', '2.1.3.4', 123]) {
      const r = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version });
      assert.equal(r.status, 400, `非法版本 ${JSON.stringify(version)} 应返 400，实际 ${r.status}`);
      assert.equal(r.json?.code, 'INVALID_VERSION');
    }

    for (const body of [{ mode: 'hack' }, { mode: 'dismiss', extra: true }]) {
      const r = await srv.api('POST', '/api/onboarding/dismiss', body);
      assert.equal(r.status, 400, `非法 dismiss 入参 ${JSON.stringify(body)} 应返 400，实际 ${r.status}`);
      assert.equal(r.json?.code, 'INVALID_INPUT');
    }

    assert.equal(stub.state.requests.length, 0, '参数校验失败时不得发起任何外呼');
  });
});

test('T10 [反向·渠道严格隔离与单源 autoFallback:false 红线] 官方不切镜像、国内不静默切官方、npmjs 兜底仅在可达时', async () => {
  await withIsolatedEnv('t10', { includeSystemPath: false }, async ({ stub, srv }) => {
    const tar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });

    // 1. official-native + autoFallback:true 失败时绝不触碰任何第三方镜像
    stub.setChannel('official-native', { status: 503, latencyMs: 10 });
    stub.setChannel('npmmirror', { status: 200, latencyMs: 5, version: '2.1.358', tarball: tar });
    stub.setChannel('tencent', { status: 200, latencyMs: 5, version: '2.1.358', tarball: tar });
    stub.setChannel('huawei', { status: 200, latencyMs: 5, version: '2.1.358', tarball: tar });
    stub.clearLogs();

    const rOff = await srv.api('POST', '/api/cli-installer/install', { source: 'official-native', autoFallback: true });
    assert.equal(rOff.status, 202, `install official-native 应返 202，实际 ${rOff.status}`);
    const sseOff = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(rOff.json.jobId)}`);
    try {
      await sseOff.waitForEvent('error', 15_000);
      assert.equal(stub.hitsFor('npmmirror').length, 0, 'official-native 失败严禁切往 npmmirror');
      assert.equal(stub.hitsFor('tencent').length, 0, 'official-native 失败严禁切往 tencent');
      assert.equal(stub.hitsFor('huawei').length, 0, 'official-native 失败严禁切往 huawei');
      assert.equal(stub.hitsFor('npmjs').length, 0, 'official-native 失败严禁切往 npmjs');
    } finally {
      sseOff.close();
    }

    // 2. npmmirror + autoFallback:false 失败时仅试该单一源
    stub.setChannel('npmmirror', { status: 502, latencyMs: 10 });
    stub.clearLogs();
    const rSingle = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', autoFallback: false });
    assert.equal(rSingle.status, 202);
    const sseSingle = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(rSingle.json.jobId)}`);
    try {
      await sseSingle.waitForEvent('error', 15_000);
      assert.equal(stub.hitsFor('tencent').length, 0, 'autoFallback:false 严禁尝试 tencent');
      assert.equal(stub.hitsFor('huawei').length, 0, 'autoFallback:false 严禁尝试 huawei');
      assert.equal(stub.hitsFor('official-native').length, 0, 'autoFallback:false 严禁尝试 official-native');
    } finally {
      sseSingle.close();
    }

    // 3. npmmirror + autoFallback:true 国内全败，npmjs 可达时最后兜底 npmjs，仍不碰 official-native
    stub.setChannel('npmmirror', { status: 502, latencyMs: 10 });
    stub.setChannel('tencent', { status: 502, latencyMs: 10 });
    stub.setChannel('huawei', { status: 502, latencyMs: 10 });
    stub.setChannel('npmjs', { status: 200, latencyMs: 15, version: '2.1.358', tarball: tar });
    stub.setChannel('official-native', { status: 200, latencyMs: 5, version: '2.1.358' });
    stub.clearLogs();

    const rNpmFb = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', autoFallback: true, activate: false });
    assert.equal(rNpmFb.status, 202);
    const sseNpmFb = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(rNpmFb.json.jobId)}`);
    try {
      const done = await sseNpmFb.waitForEvent('done', 20_000);
      assert.equal(done.data.source, 'npmjs');
      assert.equal(stub.hitsFor('official-native').length, 0, 'npm 源回退严禁触碰 official-native');
    } finally {
      sseNpmFb.close();
    }
  });
});

test('T11 [反向·重定向越权、降级、非 443、凭据、6 跳与混合 DNS/私网阻断] 全部返回 REDIRECT_BLOCKED', async () => {
  await withIsolatedEnv('t11', { includeSystemPath: false }, async ({ stub, srv }) => {
    const tar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });
    const cases = [
      { label: 'HTTP 降级', patch: { redirectTo: 'http://registry.npmmirror.com/pkg.tgz' } },
      { label: '非 443 端口', patch: { redirectTo: 'https://registry.npmmirror.com:8443/pkg.tgz' } },
      { label: '含 userinfo 凭据', patch: { redirectTo: 'https://user:secret@registry.npmmirror.com/pkg.tgz' } },
      { label: '白名单外域名', patch: { redirectTo: 'https://evil.example/pkg.tgz' } },
      { label: '多租户泛域名', patch: { redirectTo: 'https://evil.s3.amazonaws.com/pkg.tgz' } },
      { label: '连续 6 跳重定向', patch: { redirectHops: 6 } },
      { label: '公私混合 DNS 列表', dns: { 'registry.npmmirror.com': ['47.96.10.1', '127.0.0.1'] } },
      { label: '元数据地址 DNS', dns: { 'registry.npmmirror.com': ['169.254.169.254'] } },
      { label: 'IPv4-mapped 回环 DNS', dns: { 'registry.npmmirror.com': ['::ffff:127.0.0.1'] } },
      { label: 'NAT64 映射回环 DNS', dns: { 'registry.npmmirror.com': ['64:ff9b::127.0.0.1'] } },
    ];

    for (const c of cases) {
      stub.resetChannels();
      stub.setChannel('npmmirror', { status: 200, latencyMs: 5, version: '2.1.358', tarball: tar, ...(c.patch || {}) });
      if (c.dns) stub.setDnsHosts(c.dns);

      const r = await srv.api('POST', '/api/cli-installer/install', {
        source: 'npmmirror', version: '2.1.358', autoFallback: false,
      });
      assert.equal(r.status, 202, `[${c.label}] install 应返 202，实际 ${r.status}`);
      const sse = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r.json.jobId)}`);
      try {
        const err = await sse.waitForEvent('error', 15_000);
        assert.equal(err.data.errorCode, 'REDIRECT_BLOCKED', `[${c.label}] 应报 REDIRECT_BLOCKED，实际 ${err.data.errorCode}: ${err.data.error}`);
        assert.equal(err.data.cleaned, true);
        assert.equal(stub.state.httpDowngradeHits.length, 0, `[${c.label}] 绝不能向 HTTP 80 端口发出降级请求`);
      } finally {
        sse.close();
      }
    }
  });
});

test('T12 [错误路径·强完整性摘要缺失与 1 字节篡改拦截] npm 与 official-native 均 fail-closed', async () => {
  await withIsolatedEnv('t12', { includeSystemPath: false }, async ({ stub, srv }) => {
    const tar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });

    // 1. npm 源缺失 integrity -> INTEGRITY_MISSING
    stub.setChannel('npmmirror', { status: 200, version: '2.1.358', tarball: tar, omitIntegrity: true });
    const r1 = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', autoFallback: false });
    assert.equal(r1.status, 202);
    const s1 = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r1.json.jobId)}`);
    try {
      const e = await s1.waitForEvent('error', 15_000);
      assert.equal(e.data.errorCode, 'INTEGRITY_MISSING');
      assert.equal(e.data.cleaned, true);
    } finally { s1.close(); }

    // 2. npm 源下载包篡改 1 字节 -> CHECKSUM_MISMATCH
    stub.resetChannels();
    stub.setChannel('npmmirror', { status: 200, version: '2.1.358', tarball: tar, tamperByte: true });
    const r2 = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', autoFallback: false });
    assert.equal(r2.status, 202);
    const s2 = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r2.json.jobId)}`);
    try {
      const e = await s2.waitForEvent('error', 15_000);
      assert.equal(e.data.errorCode, 'CHECKSUM_MISMATCH');
      assert.equal(e.data.cleaned, true);
    } finally { s2.close(); }

    // 3. official-native 缺失 64-hex SHA-256 -> INTEGRITY_MISSING
    stub.resetChannels();
    stub.setChannel('official-native', { status: 200, version: '2.1.358', omitSha256: true });
    const r3 = await srv.api('POST', '/api/cli-installer/install', { source: 'official-native', autoFallback: false });
    assert.equal(r3.status, 202);
    const s3 = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r3.json.jobId)}`);
    try {
      const e = await s3.waitForEvent('error', 15_000);
      assert.equal(e.data.errorCode, 'INTEGRITY_MISSING');
    } finally { s3.close(); }

    // 4. official-native SHA-256 不匹配 -> CHECKSUM_MISMATCH
    stub.resetChannels();
    stub.setChannel('official-native', { status: 200, version: '2.1.358', sha256: sha256Hex(Buffer.from('wrong')) });
    const r4 = await srv.api('POST', '/api/cli-installer/install', { source: 'official-native', autoFallback: false });
    assert.equal(r4.status, 202);
    const s4 = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r4.json.jobId)}`);
    try {
      const e = await s4.waitForEvent('error', 15_000);
      assert.equal(e.data.errorCode, 'CHECKSUM_MISMATCH');
    } finally { s4.close(); }
  });
});

test('T13 [反向+边界·PAX/GNU 长文件名合法流式解压与恶意归档 fail-closed] 13 类畸形归档拦截与零越界落盘', async () => {
  await withIsolatedEnv('t13', { includeSystemPath: false }, async ({ runDir, stub, srv }) => {
    // 1. 合法 PAX(x/g) + GNU LongName(L) 归档正常安装且 RSS 增量可控
    const paxTar = buildValidNpmTarball(stub.binDir, {
      version: '2.1.358',
      includePaxAndGnu: true,
    });
    const rssBefore = readProcessRssBytes(srv.pid);
    stub.setChannel('npmmirror', { status: 200, version: '2.1.358', tarball: paxTar });
    const rOk = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.358', autoFallback: false });
    assert.equal(rOk.status, 202, `PAX install 应返 202，实际 ${rOk.status}`);
    const sOk = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(rOk.json.jobId)}`);
    try {
      const done = await sOk.waitForEvent('done', 15_000);
      assert.equal(done.data.status, 'done');
    } finally { sOk.close(); }
    const rssAfter = readProcessRssBytes(srv.pid);
    if (rssBefore > 0 && rssAfter > 0) {
      assert.ok(rssAfter - rssBefore <= 64 * 1024 * 1024, `流式解包 RSS 增量异常: ${(rssAfter - rssBefore) / (1024 * 1024)} MiB`);
    }

    // 2. 13 类恶意归档全部 fail-closed
    const kinds = [
      ['traversal', 'ARCHIVE_UNSAFE'],
      ['absolute', 'ARCHIVE_UNSAFE'],
      ['symlink', 'ARCHIVE_UNSAFE'],
      ['hardlink', 'ARCHIVE_UNSAFE'],
      ['chardev', 'ARCHIVE_UNSAFE'],
      ['fifo', 'ARCHIVE_UNSAFE'],
      ['unknown-type', 'ARCHIVE_UNSAFE'],
      ['oversized-pax', 'ARCHIVE_UNSAFE'],
      ['oversized-longname', 'ARCHIVE_UNSAFE'],
      ['reserved-name', 'ARCHIVE_UNSAFE'],
      ['ads', 'ARCHIVE_UNSAFE'],
      ['case-collision', 'ARCHIVE_UNSAFE'],
      ['too-many-entries', 'ARCHIVE_TOO_LARGE'],
    ];
    for (const [kind, expectedCode] of kinds) {
      stub.resetChannels();
      const malTar = buildMaliciousTarball(kind, stub.binDir, '2.1.359');
      stub.setChannel('npmmirror', { status: 200, version: '2.1.359', tarball: malTar });
      const r = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.359', autoFallback: false });
      assert.equal(r.status, 202, `[${kind}] 应返 202，实际 ${r.status}`);
      const s = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r.json.jobId)}`);
      try {
        const e = await s.waitForEvent('error', 15_000);
        assert.equal(e.data.errorCode, expectedCode, `[${kind}] 应报 ${expectedCode}，实际 ${e.data.errorCode}`);
        assert.equal(e.data.cleaned, true);
      } finally { s.close(); }
    }
    assert.equal(fs.existsSync(path.join(runDir, 'r327-escape.txt')), false, '路径穿越文件不得落盘');
    assert.equal(fs.existsSync('/tmp/r327-abs-escape.txt'), false, '绝对路径文件不得落盘');
  });
});

test('T14 [错误路径·假二进制、异架构与自检失败回滚] 旧托管版 2.1.357 与激活态保持完好', async () => {
  await withIsolatedEnv('t14', { includeSystemPath: false }, async ({ stub, srv }) => {
    // 先成功装 2.1.357 并激活
    const goodTar = buildValidNpmTarball(stub.binDir, { version: '2.1.357' });
    stub.setChannel('npmmirror', { status: 200, version: '2.1.357', tarball: goodTar });
    const r0 = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.357', activate: true });
    assert.equal(r0.status, 202);
    const s0 = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r0.json.jobId)}`);
    try { await s0.waitForEvent('done', 15_000); } finally { s0.close(); }

    const badCases = [
      ['文本假二进制', buildValidNpmTarball(stub.binDir, { version: '2.1.358', binaryBuf: Buffer.from('not a binary stub') }), 'BINARY_INVALID'],
      ['异架构魔数', buildValidNpmTarball(stub.binDir, { version: '2.1.358', binaryBuf: buildWrongArchBinary() }), 'BINARY_INVALID'],
      ['--version 退出码非 0', buildValidNpmTarball(stub.binDir, { version: '2.1.358', binaryMode: 'fail-exit' }), 'SELF_CHECK_FAILED'],
      ['--version 输出非法版本', buildValidNpmTarball(stub.binDir, { version: '2.1.358', binaryMode: 'bad-version' }), 'SELF_CHECK_FAILED'],
    ];

    for (const [label, tar, expectedCode] of badCases) {
      stub.resetChannels();
      stub.setChannel('npmmirror', { status: 200, version: '2.1.358', tarball: tar });
      const r = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.358', autoFallback: false });
      assert.equal(r.status, 202, `[${label}] 应返 202`);
      const s = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r.json.jobId)}`);
      try {
        const e = await s.waitForEvent('error', 15_000);
        assert.equal(e.data.errorCode, expectedCode, `[${label}] 应报 ${expectedCode}，实际 ${e.data.errorCode}`);
      } finally { s.close(); }

      // 回滚验证：旧版本 2.1.357 完好可用
      const st = await srv.api('GET', '/api/cli-installer/status');
      assert.equal(st.json.managed.version, '2.1.357', `[${label}] 失败后旧版本须保持 2.1.357`);
      assert.equal(st.json.managed.active, true);
    }
  });
});

test('T15 [错误路径+边界·磁盘不足 507、安装锁双向互斥、未知 jobId 与 SSE 16 连接上限]', async () => {
  await withIsolatedEnv('t15', { includeSystemPath: false, withDfShim: true }, async ({ stub, srv }) => {
    // 1. 磁盘空间不足 1 GiB -> 507 INSUFFICIENT_DISK_SPACE
    stub.setDiskFreeBytes(512 * 1024 * 1024);
    const rDisk = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror' });
    assert.equal(rDisk.status, 507, `磁盘不足应返 507，实际 ${rDisk.status}: ${rDisk.text}`);
    assert.equal(rDisk.json?.code, 'INSUFFICIENT_DISK_SPACE');
    stub.setDiskFreeBytes(null);

    // 2. 未知 jobId 订阅 SSE -> 404 JOB_NOT_FOUND
    const sUnknown = srv.sse('/api/cli-installer/stream?jobId=unknown-job-xyz');
    try {
      const hdr = await sUnknown.headersPromise;
      assert.equal(hdr.status, 404, `未知 jobId 订阅应返 404，实际 ${hdr.status}`);
    } finally { sUnknown.close(); }

    // 3. 启动持续运行任务验证双向互斥与 SSE 16 上限
    const slowTar = buildValidNpmTarball(stub.binDir, {
      version: '2.1.358',
      extraEntries: [{ name: 'package/slow.bin', typeflag: '0', content: Buffer.alloc(512 * 1024, 0x33), mode: 0o644 }],
      gzipLevel: 0,
    });
    stub.setChannel('npmmirror', {
      status: 200, version: '2.1.358', tarball: slowTar,
      chunkBytes: 8 * 1024, chunkIntervalMs: 300,
    });
    const rStart = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', autoFallback: false });
    assert.equal(rStart.status, 202);
    const jobId = rStart.json.jobId;

    // 并发安装 -> 409 INSTALL_IN_PROGRESS
    const rDup = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror' });
    assert.equal(rDup.status, 409);
    assert.equal(rDup.json.code, 'INSTALL_IN_PROGRESS');
    assert.equal(rDup.json.jobId, jobId);

    // 安装中切换激活 -> 409 INSTALL_IN_PROGRESS
    const rAct = await srv.api('POST', '/api/cli-installer/activate', { preferOverSystem: true });
    assert.equal(rAct.status, 409);
    assert.equal(rAct.json.code, 'INSTALL_IN_PROGRESS');

    // 安装中卸载 -> 409 INSTALL_IN_PROGRESS
    const rDel = await srv.api('DELETE', '/api/cli-installer/managed', {});
    assert.equal(rDel.status, 409);
    assert.equal(rDel.json.code, 'INSTALL_IN_PROGRESS');

    // 安装中调用既有更新端点 -> 409 INSTALL_IN_PROGRESS
    const rOldUpd = await srv.api('POST', '/api/claude-update/stream', {});
    assert.equal(rOldUpd.status, 409);
    assert.equal(rOldUpd.json.code, 'INSTALL_IN_PROGRESS');

    // 并发开 16 条 SSE -> 200；第 17 条 -> 429 TOO_MANY_STREAMS；释放 1 条后恢复 200
    const streams = [];
    try {
      for (let i = 0; i < 16; i += 1) {
        const s = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(jobId)}`);
        const h = await s.headersPromise;
        assert.equal(h.status, 200, `第 ${i + 1} 条 SSE 应返 200，实际 ${h.status}`);
        streams.push(s);
      }
      const s17 = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(jobId)}`);
      const h17 = await s17.headersPromise;
      assert.equal(h17.status, 429, `第 17 条 SSE 应返 429，实际 ${h17.status}`);
      s17.close();

      streams[0].close();
      await sleep(150);
      const sRetry = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(jobId)}`);
      const hRetry = await sRetry.headersPromise;
      assert.equal(hRetry.status, 200, '断开 1 条 SSE 后配额必须立即释放');
      streams[0] = sRetry;
    } finally {
      for (const s of streams) s.close();
      await srv.api('POST', '/api/cli-installer/cancel', { jobId });
    }
  });
});

test('T16 [错误路径·凭据/查询串/堆栈全面脱敏与 30s 流停滞超时]', async () => {
  const runDir = makeRunDir('t16');
  const stub = await createMirrorStub(runDir);
  const proxySecret = 'SuperSecretProxyPass9876';
  const querySecret = 'SUPER_SECRET_QUERY_TOKEN_4321';
  const apiKeySecret = 'sk-ant-SECRET-KEY-NEVER-LEAK-555';
  const srv = await startIsolatedServer({
    tag: 't16',
    existingRunDir: runDir,
    stub,
    includeSystemPath: false,
    extraEnv: {
      HTTPS_PROXY: `http://proxyuser:${proxySecret}@127.0.0.1:${stub.proxyPort}`,
      HTTP_PROXY: `http://proxyuser:${proxySecret}@127.0.0.1:${stub.proxyPort}`,
    },
  });
  try {
    stub.setChannel('npmmirror', {
      status: 500,
      errorBody: `Upstream failed at https://registry.npmmirror.com/pkg?token=${querySecret}#frag with ${apiKeySecret}\n    at Object.run (/secret/server.js:12:34)`,
    });
    const p = await srv.api('POST', '/api/cli-installer/probe', { force: true });
    assert.equal(p.status, 200, `probe 应返 200，实际 ${p.status}`);
    for (const s of p.json.sources) {
      assert.equal(typeof s.viaProxy, 'boolean', 'viaProxy 恒为布尔值');
    }

    const r = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', autoFallback: false });
    assert.equal(r.status, 202);
    const sse = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(r.json.jobId)}`);
    let sseDump = '';
    try {
      await sse.waitForEvent('error', 15_000);
      sseDump = sse.events.map((e) => e.raw).join('\n');
    } finally {
      sse.close();
    }
    const allOutput = `${p.text}\n${r.text}\n${sseDump}`;
    for (const forbidden of ['proxyuser', proxySecret, querySecret, '#frag', apiKeySecret, 'at Object.run', 'node:internal/']) {
      assert.equal(allOutput.includes(forbidden), false, `响应或 SSE 泄露了敏感/堆栈内容: ${forbidden}`);
    }

    // 停滞 30 秒超时 -> NETWORK_TIMEOUT
    stub.resetChannels();
    const tar = buildValidNpmTarball(stub.binDir, {
      version: '2.1.358',
      extraEntries: [{ name: 'package/big.bin', typeflag: '0', content: Buffer.alloc(128 * 1024, 0x11), mode: 0o644 }],
      gzipLevel: 0,
    });
    stub.setChannel('npmmirror', { status: 200, version: '2.1.358', tarball: tar, stallAfterBytes: 1024 });
    const rStall = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', autoFallback: false });
    assert.equal(rStall.status, 202);
    const sseStall = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(rStall.json.jobId)}`);
    try {
      const errEvt = await sseStall.waitForEvent('error', 40_000);
      assert.equal(errEvt.data.errorCode, 'NETWORK_TIMEOUT', `流停滞 30s 应报 NETWORK_TIMEOUT，实际 ${errEvt.data.errorCode}`);
      assert.equal(errEvt.data.cleaned, true);
    } finally {
      sseStall.close();
    }
  } finally {
    await srv.stop({ cleanupDir: false });
    await stub.close();
    rmDirSafe(runDir);
  }
});
