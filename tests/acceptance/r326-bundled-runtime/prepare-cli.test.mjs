// r326 内置核心运行环境 — 构建期准备与校验 CLI 黑盒验收测试（T01–T16）
// 仅通过对外 CLI 参数与锁文件/缓存/输出目录契约验证，零项目内部模块导入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  HOST_TARGET,
  assertNotLoaderFailure,
  assertPrepareCliExists,
  buildTarGz,
  buildZipWithSpoofedSize,
  findManifestPath,
  findPartialMarker,
  generateSelfSignedCert,
  makeLockFile,
  makeManifest,
  makeStubToolScript,
  makeTempDir,
  makeToolEntry,
  removeDirSafe,
  runPrepareCli,
  runPrepareCliAsync,
  sha256Hex,
  snapshotTree,
  startFixtureHttpServer,
  startFixtureHttpsServer,
  writeJson,
} from './helpers/r326-harness.mjs';

function assertCliRejected(res, expectedPattern, label) {
  assert.notEqual(res.status, 0, `${label} 预期非零退出，实际 exit=${res.status}\n${res.combined}`);
  assertNotLoaderFailure(res.combined, label);
  assert.ok(res.combined.trim().length > 0, `${label} 失败时必须给出明确错误信息`);
  if (expectedPattern) {
    assert.match(res.combined, expectedPattern, `${label} 错误信息未体现预期契约原因:\n${res.combined.slice(0, 1200)}`);
  }
}

function seedGoodOutputDir(dir, label = 'existing') {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  const sentinel = path.join(dir, 'bin', 'sentinel-tool');
  fs.writeFileSync(sentinel, `#!/bin/sh\necho "${label}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'keep.txt'), `intact-${label}`, 'utf8');
  return snapshotTree(dir);
}

function seedOfflineCache(cacheDir, archiveName, archiveBuf) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const p = path.join(cacheDir, archiveName);
  fs.writeFileSync(p, archiveBuf);
  return p;
}

function makeGoodToolArchive(toolName = 'rg', version = '14.1.0') {
  const relBin = `bin/${toolName}`;
  const relLicense = `licenses/${toolName}-LICENSE`;
  const archiveBuf = buildTarGz([
    { name: relBin, content: makeStubToolScript(toolName, version), mode: 0o755 },
    { name: relLicense, content: Buffer.from('MIT License\n'), mode: 0o644 },
  ]);
  return {
    archiveBuf,
    sha256: sha256Hex(archiveBuf),
    relBin,
    relLicense,
  };
}

// ============================================================================
// 一、锁文件与下载传输安全（T01–T05）
// ============================================================================

test('T01 [CLI·锁文件契约] 拒绝非1版本、浮动latest、非法/空/大写SHA-256及GPLv2缺源码要约', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t01');
  try {
    const outDir = path.join(tmp, 'out');
    const cacheDir = path.join(tmp, 'cache');
    const validHash = 'a'.repeat(64);
    const badCases = [
      {
        name: '锁文件版本非1',
        lock: makeLockFile({ version: 2, tools: { rg: makeToolEntry({ sha256: validHash }) } }),
        pat: /(version|schema|版本)/i,
      },
      {
        name: '浮动版本标签latest',
        lock: makeLockFile({ tools: { rg: makeToolEntry({ version: 'latest', sha256: validHash }) } }),
        pat: /(version|latest|semver|浮动|语义|版本)/i,
      },
      {
        name: '空SHA-256',
        lock: makeLockFile({ tools: { rg: makeToolEntry({ sha256: '' }) } }),
        pat: /(sha[- ]?256|checksum|hash|校验)/i,
      },
      {
        name: '大写SHA-256',
        lock: makeLockFile({ tools: { rg: makeToolEntry({ sha256: 'A'.repeat(64) }) } }),
        pat: /(sha[- ]?256|lowercase|checksum|hex|小写|校验)/i,
      },
      {
        name: 'GPLv2缺少源码地址与书面要约',
        lock: makeLockFile({
          target: 'win32-x64',
          tools: {
            git: makeToolEntry({
              license: 'GPL-2.0-only',
              sha256: validHash,
              archiveType: 'zip',
              requiredFiles: ['git/cmd/git.exe'],
            }),
          },
        }),
        args: ['--platform', 'win32', '--arch', 'x64'],
        pat: /(source|offer|gpl|msys|源码|要约|许可证)/i,
      },
    ];

    for (const c of badCases) {
      const lockFile = writeJson(path.join(tmp, `lock-${badCases.indexOf(c)}.json`), c.lock);
      const res = runPrepareCli([
        '--offline',
        '--lock-file', lockFile,
        '--cache-dir', cacheDir,
        '--out-dir', outDir,
        ...(c.args || []),
      ]);
      assertCliRejected(res, c.pat, c.name);
    }
    assert.equal(fs.existsSync(outDir), false, '非法锁文件不得创建输出目录');
  } finally {
    removeDirSafe(tmp);
  }
});

test('T02 [CLI·URL安全] 初始地址或备用镜像含明文http/file或账号凭据时立即拒绝且不写输出', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t02');
  try {
    const outDir = path.join(tmp, 'out');
    const cacheDir = path.join(tmp, 'cache');
    const validHash = 'b'.repeat(64);
    const badUrls = [
      { name: '初始http明文URL', url: 'http://127.0.0.1:9/tool.tar.gz', mirrors: [] },
      { name: '初始file协议URL', url: 'file:///etc/passwd', mirrors: [] },
      { name: '初始含user:pass凭据', url: 'https://user:pass@127.0.0.1:9/tool.tar.gz', mirrors: [] },
      { name: '备用镜像明文http', url: 'https://127.0.0.1:9/tool.tar.gz', mirrors: ['http://127.0.0.1:9/mirror.tar.gz'] },
      { name: '备用镜像含凭据', url: 'https://127.0.0.1:9/tool.tar.gz', mirrors: ['https://tok:sec@127.0.0.1:9/mirror.tar.gz'] },
    ];

    for (let i = 0; i < badUrls.length; i += 1) {
      const c = badUrls[i];
      const lockFile = writeJson(
        path.join(tmp, `url-${i}.json`),
        makeLockFile({ tools: { rg: makeToolEntry({ url: c.url, mirrors: c.mirrors, sha256: validHash }) } }),
      );
      const res = runPrepareCli([
        '--lock-file', lockFile,
        '--cache-dir', cacheDir,
        '--out-dir', outDir,
      ]);
      assertCliRejected(res, /(https|protocol|credential|userinfo|auth|http:|明文|凭据|协议)/i, c.name);
    }
    assert.equal(fs.existsSync(outDir), false, '非法 URL 不得产生输出目录');
  } finally {
    removeDirSafe(tmp);
  }
});

test('T03 [CLI·重定向校验] 拒绝HTTPS->HTTP降级、含凭据重定向、相对Location降级及超过5跳重定向', async () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t03');
  let httpsSrv;
  let httpSrv;
  try {
    const tls = generateSelfSignedCert(path.join(tmp, 'tls'));
    const good = makeGoodToolArchive('rg');
    httpSrv = await startFixtureHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(good.archiveBuf);
    });
    httpsSrv = await startFixtureHttpsServer(tls, (req, res) => {
      if (req.url === '/downgrade') {
        res.writeHead(302, { Location: `${httpSrv.url}/payload.tar.gz` });
        res.end();
        return;
      }
      if (req.url === '/cred-redirect') {
        res.writeHead(302, { Location: `${httpsSrv.url.replace('https://', 'https://u:p@')}/payload.tar.gz` });
        res.end();
        return;
      }
      if (req.url === '/rel-start') {
        res.writeHead(302, { Location: '../downgrade' });
        res.end();
        return;
      }
      const hopMatch = /^\/hop\/(\d+)$/.exec(req.url || '');
      if (hopMatch) {
        const n = Number(hopMatch[1]);
        if (n < 6) {
          res.writeHead(302, { Location: `/hop/${n + 1}` });
        } else {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(good.archiveBuf);
        }
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(good.archiveBuf);
    });

    const cases = [
      { name: 'HTTPS重定向到HTTP', path: '/downgrade', pat: /(https|downgrade|redirect|protocol|明文|降级|重定向|协议)/i },
      { name: 'HTTPS重定向含凭据', path: '/cred-redirect', pat: /(credential|userinfo|auth|redirect|凭据|重定向)/i },
      { name: '相对Location二次跳降级', path: '/rel-start', pat: /(https|downgrade|redirect|protocol|明文|降级|重定向|协议)/i },
      { name: '超过5跳重定向', path: '/hop/0', pat: /(redirect|hop|limit|too many|5|跳|重定向)/i },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      const cacheDir = path.join(tmp, `cache-${i}`);
      const outDir = path.join(tmp, `out-${i}`);
      const lockFile = writeJson(
        path.join(tmp, `lock-${i}.json`),
        makeLockFile({
          tools: {
            rg: makeToolEntry({
              url: `${httpsSrv.url}${c.path}`,
              sha256: good.sha256,
              requiredFiles: [good.relBin, good.relLicense],
            }),
          },
        }),
      );
      const res = await runPrepareCliAsync(
        ['--lock-file', lockFile, '--cache-dir', cacheDir, '--out-dir', outDir],
        { env: { NODE_EXTRA_CA_CERTS: tls.caCert } },
      );
      assertCliRejected(res, c.pat, c.name);
      assert.equal(fs.existsSync(outDir), false, `${c.name} 不得创建输出目录`);
      const leftover = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
      assert.deepEqual(leftover, [], `${c.name} 不得遗留残缺下载文件`);
    }
  } finally {
    if (httpsSrv) await httpsSrv.close();
    if (httpSrv) await httpSrv.close();
    removeDirSafe(tmp);
  }
});

test('T04 [CLI·SHA-256防篡改] 差1字节立即删除残包且不破坏既有完好输出目录', async () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t04');
  let httpsSrv;
  try {
    const tls = generateSelfSignedCert(path.join(tmp, 'tls'));
    const good = makeGoodToolArchive('rg');
    const tampered = Buffer.from(good.archiveBuf);
    tampered[tampered.length - 1] ^= 0x01; // 篡改 1 字节

    httpsSrv = await startFixtureHttpsServer(tls, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tampered);
    });

    const cacheDir = path.join(tmp, 'cache');
    const outDir = path.join(tmp, 'out');
    const before = seedGoodOutputDir(outDir, 't04');
    const lockFile = writeJson(
      path.join(tmp, 'lock.json'),
      makeLockFile({
        tools: {
          rg: makeToolEntry({
            url: `${httpsSrv.url}/rg.tar.gz`,
            sha256: good.sha256,
            requiredFiles: [good.relBin, good.relLicense],
          }),
        },
      }),
    );

    const res = await runPrepareCliAsync(
      ['--force', '--lock-file', lockFile, '--cache-dir', cacheDir, '--out-dir', outDir],
      { env: { NODE_EXTRA_CA_CERTS: tls.caCert } },
    );
    assertCliRejected(res, /(sha[- ]?256|checksum|hash|digest|mismatch|校验|哈希|摘要)/i, 'SHA-256 篡改 1 字节');
    assert.deepEqual(snapshotTree(outDir), before, 'SHA-256 校验失败不得破坏既有完好输出目录');
    const cacheLeftover = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
    assert.deepEqual(cacheLeftover, [], 'SHA-256 不匹配必须删除残缺下载文件');

    // 不得提供跳过 SHA-256 校验的绕过参数
    const bypassRes = await runPrepareCliAsync(
      ['--skip-verify', '--lock-file', lockFile, '--cache-dir', cacheDir, '--out-dir', outDir],
      { env: { NODE_EXTRA_CA_CERTS: tls.caCert } },
    );
    assert.notEqual(bypassRes.status, 0, '不得允许通过 --skip-verify 绕过校验');
  } finally {
    if (httpsSrv) await httpsSrv.close();
    removeDirSafe(tmp);
  }
});

test('T05 [CLI·--mirror-first与体积上限] 镜像优先失败回退官方源且超maxBytes中止删残包', async () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t05');
  let mirrorSrv;
  let officialSrv;
  try {
    const tls = generateSelfSignedCert(path.join(tmp, 'tls'));
    const good = makeGoodToolArchive('rg');
    const hits = [];
    mirrorSrv = await startFixtureHttpsServer(tls, (req, res) => {
      hits.push(`mirror:${req.url}`);
      if (req.url === '/fail') {
        res.writeHead(503);
        res.end('mirror unavailable');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(good.archiveBuf);
    });
    officialSrv = await startFixtureHttpsServer(tls, (req, res) => {
      hits.push(`official:${req.url}`);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(good.archiveBuf);
    });

    // 子场景 A：镜像失败后自动回退官方源并校验同一官方 SHA-256
    const cacheA = path.join(tmp, 'cacheA');
    const outA = path.join(tmp, 'outA');
    const lockA = writeJson(
      path.join(tmp, 'lockA.json'),
      makeLockFile({
        tools: {
          rg: makeToolEntry({
            url: `${officialSrv.url}/rg.tar.gz`,
            mirrors: [`${mirrorSrv.url}/fail`],
            sha256: good.sha256,
            requiredFiles: [good.relBin, good.relLicense],
          }),
        },
      }),
    );
    const resA = await runPrepareCliAsync(
      ['--mirror-first', '--lock-file', lockA, '--cache-dir', cacheA, '--out-dir', outA],
      { env: { NODE_EXTRA_CA_CERTS: tls.caCert } },
    );
    assert.equal(resA.status, 0, `--mirror-first 镜像失败回退官方源应成功:\n${resA.combined}`);
    assert.equal(hits[0], 'mirror:/fail', '必须优先尝试备用镜像');
    assert.ok(hits.includes('official:/rg.tar.gz'), '镜像失败后必须回退官方源');
    assert.ok(findManifestPath(outA), '完整模式成功必须生成清单文件');

    // 子场景 B：单归档超出 maxBytes 上限立即止损并删除残包
    const cacheB = path.join(tmp, 'cacheB');
    const outB = path.join(tmp, 'outB');
    const lockB = writeJson(
      path.join(tmp, 'lockB.json'),
      makeLockFile({
        tools: {
          rg: makeToolEntry({
            url: `${officialSrv.url}/rg.tar.gz`,
            sha256: good.sha256,
            maxBytes: Math.max(16, Math.floor(good.archiveBuf.length / 2)),
            requiredFiles: [good.relBin, good.relLicense],
          }),
        },
      }),
    );
    const resB = await runPrepareCliAsync(
      ['--lock-file', lockB, '--cache-dir', cacheB, '--out-dir', outB],
      { env: { NODE_EXTRA_CA_CERTS: tls.caCert } },
    );
    assertCliRejected(resB, /(size|limit|exceed|large|bytes|体积|上限|大小)/i, '超单归档体积上限');
    assert.deepEqual(fs.existsSync(cacheB) ? fs.readdirSync(cacheB) : [], [], '超限必须删除残缺下载文件');
    assert.equal(fs.existsSync(outB), false, '超限不得创建输出目录');
  } finally {
    if (mirrorSrv) await mirrorSrv.close();
    if (officialSrv) await officialSrv.close();
    removeDirSafe(tmp);
  }
});

// ============================================================================
// 二、离线缓存、--only、--verify-only 与清单边界（T06–T09）
// ============================================================================

test('T06 [CLI·--offline] 零外网合法缓存可组装，缓存缺失/损坏/路径逃逸/符号链/非法标识均拒绝', async () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t06');
  let netHits = 0;
  let httpSrv;
  try {
    httpSrv = await startFixtureHttpServer((_req, res) => {
      netHits += 1;
      res.writeHead(500);
      res.end('must not hit network');
    });
    const good = makeGoodToolArchive('rg', '14.1.0');
    const cacheDir = path.join(tmp, 'cache');
    const outDir = path.join(tmp, 'out-ok');
    seedOfflineCache(cacheDir, 'rg.tar.gz', good.archiveBuf);
    const lockOk = writeJson(
      path.join(tmp, 'lock-ok.json'),
      makeLockFile({
        tools: {
          rg: makeToolEntry({
            url: 'https://127.0.0.1:1/rg.tar.gz',
            sha256: good.sha256,
            requiredFiles: [good.relBin, good.relLicense],
          }),
        },
      }),
    );
    const resOk = await runPrepareCliAsync(['--offline', '--lock-file', lockOk, '--cache-dir', cacheDir, '--out-dir', outDir]);
    assert.equal(resOk.status, 0, `--offline 命中合法缓存应成功:\n${resOk.combined}`);
    assert.ok(fs.existsSync(path.join(outDir, good.relBin)), '应解压出必需入口文件');
    assert.ok(findManifestPath(outDir), '完整离线组装必须生成清单文件');

    // 缺失缓存
    const emptyCache = path.join(tmp, 'cache-empty');
    const outMiss = path.join(tmp, 'out-miss');
    const resMiss = await runPrepareCliAsync(['--offline', '--lock-file', lockOk, '--cache-dir', emptyCache, '--out-dir', outMiss]);
    assertCliRejected(resMiss, /(offline|cache|missing|not found|离线|缓存|缺失)/i, 'offline 缓存缺失');

    // 缓存 SHA-256 不符
    const badCache = path.join(tmp, 'cache-bad');
    const corrupted = Buffer.from(good.archiveBuf);
    corrupted[0] ^= 0xff;
    seedOfflineCache(badCache, 'rg.tar.gz', corrupted);
    const resBadHash = await runPrepareCliAsync(['--offline', '--lock-file', lockOk, '--cache-dir', badCache, '--out-dir', path.join(tmp, 'out-badhash')]);
    assertCliRejected(resBadHash, /(sha[- ]?256|checksum|hash|digest|mismatch|校验|哈希|摘要)/i, 'offline 缓存损坏');

    // 缓存目录为符号链
    const symCache = path.join(tmp, 'cache-sym');
    fs.symlinkSync(cacheDir, symCache, 'dir');
    const resSym = await runPrepareCliAsync(['--offline', '--lock-file', lockOk, '--cache-dir', symCache, '--out-dir', path.join(tmp, 'out-sym')]);
    assertCliRejected(resSym, /(symlink|link|escape|unsafe|符号链|链接|安全)/i, 'offline 缓存符号链');

    // 非法工具标识
    const resBadTool = await runPrepareCliAsync(['--offline', '--only', '../evil', '--lock-file', lockOk, '--cache-dir', cacheDir, '--out-dir', path.join(tmp, 'out-badtool')]);
    assertCliRejected(resBadTool, /(tool|invalid|unknown|illegal|工具|非法|未知)/i, 'offline 非法工具标识');

    assert.equal(netHits, 0, '--offline 绝不得发起任何网络请求');
  } finally {
    if (httpSrv) await httpSrv.close();
    removeDirSafe(tmp);
  }
});

test('T07 [CLI·--only部分产物] 子集模式不得生成完整生产清单且必须被 --verify-only 拒绝', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t07');
  try {
    const rg = makeGoodToolArchive('rg');
    const uv = makeGoodToolArchive('uv');
    const cacheDir = path.join(tmp, 'cache');
    const outDir = path.join(tmp, 'out');
    seedOfflineCache(cacheDir, 'rg.tar.gz', rg.archiveBuf);
    seedOfflineCache(cacheDir, 'uv.tar.gz', uv.archiveBuf);
    const lockFile = writeJson(
      path.join(tmp, 'lock.json'),
      makeLockFile({
        tools: {
          rg: makeToolEntry({ url: 'https://127.0.0.1:1/rg.tar.gz', sha256: rg.sha256, requiredFiles: [rg.relBin, rg.relLicense] }),
          uv: makeToolEntry({ url: 'https://127.0.0.1:1/uv.tar.gz', sha256: uv.sha256, requiredFiles: [uv.relBin, uv.relLicense] }),
        },
      }),
    );

    // 先放一个旧完整清单，验证 --only 会移除旧清单并写部分产物标记
    fs.mkdirSync(outDir, { recursive: true });
    writeJson(path.join(outDir, 'manifest.json'), makeManifest());

    const resOnly = runPrepareCli(['--offline', '--only', 'rg', '--lock-file', lockFile, '--cache-dir', cacheDir, '--out-dir', outDir]);
    assert.equal(resOnly.status, 0, `--only 合法子集调试应退出 0:\n${resOnly.combined}`);
    assert.equal(findManifestPath(outDir), null, '--only 模式不得保留或生成完整生产清单');
    assert.ok(findPartialMarker(outDir), '--only 模式必须写入部分产物标记文件');

    const resVerify = runPrepareCli(['--verify-only', '--lock-file', lockFile, '--out-dir', outDir]);
    assertCliRejected(resVerify, /(partial|incomplete|manifest|部分|不完整|清单)/i, '--only 部分产物不得通过 --verify-only');
  } finally {
    removeDirSafe(tmp);
  }
});

test('T08 [CLI·--verify-only正向] 合法完整产物零修改通过并校验清单结构与粒度限制', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t08');
  try {
    const rg = makeGoodToolArchive('rg', '14.1.0');
    const cacheDir = path.join(tmp, 'cache');
    const outDir = path.join(tmp, 'out');
    seedOfflineCache(cacheDir, 'rg.tar.gz', rg.archiveBuf);
    const lockFile = writeJson(
      path.join(tmp, 'lock.json'),
      makeLockFile({
        tools: {
          rg: makeToolEntry({
            version: '14.1.0',
            license: 'MIT',
            url: 'https://127.0.0.1:1/rg.tar.gz',
            sha256: rg.sha256,
            requiredFiles: [goodRel(rg.relBin), goodRel(rg.relLicense)],
          }),
        },
      }),
    );
    const buildRes = runPrepareCli(['--offline', '--lock-file', lockFile, '--cache-dir', cacheDir, '--out-dir', outDir]);
    assert.equal(buildRes.status, 0, `预置完整产物失败:\n${buildRes.combined}`);

    const manifestPath = findManifestPath(outDir);
    assert.ok(manifestPath, '应生成清单文件');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.target, HOST_TARGET);
    assert.match(String(manifest.generatedAt || ''), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/, 'generatedAt 须为 ISO-8601 UTC');
    assert.ok(['none', 'adhoc', 'cert'].includes(manifest.signatureMode), `非法 signatureMode: ${manifest.signatureMode}`);
    assert.ok(manifest.tools && manifest.tools.rg, '清单必须含 rg 工具元数据');
    assert.equal(manifest.tools.rg.version, '14.1.0');
    assert.equal(manifest.tools.rg.license, 'MIT');
    assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, '清单必须列出受管文件');
    for (const f of manifest.files) {
      assert.equal(f.path.includes('\\'), false, '清单路径须使用正斜杠');
      assert.equal(f.path.startsWith('/'), false, '清单路径不得为绝对路径');
      assert.equal(f.path.includes('node_modules/npm/'), false, '受管文件列表不得纳入 npm 附属小文件');
      assert.match(f.sha256, /^[0-9a-f]{64}$/, '受管文件须记录 64 位小写 SHA-256');
    }

    const before = snapshotTree(outDir);
    const verifyRes = runPrepareCli(['--verify-only', '--lock-file', lockFile, '--out-dir', outDir]);
    assert.equal(verifyRes.status, 0, `--verify-only 合法完整产物应退出 0:\n${verifyRes.combined}`);
    assert.deepEqual(snapshotTree(outDir), before, '--verify-only 必须零文件修改');
  } finally {
    removeDirSafe(tmp);
  }
});

function goodRel(p) {
  return p.split(path.sep).join('/');
}

test('T09 [CLI·--verify-only清单边界] 拒缺失/超1MiB/符号链/原型污染/非法路径/篡改/失可执行位/越界符号链', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t09');
  try {
    const binContent = makeStubToolScript('rg', '14.1.0');
    const binHash = sha256Hex(binContent);
    const baseFiles = [{ path: 'bin/rg', size: binContent.length, sha256: binHash, executable: true }];
    const baseTools = { rg: { version: '14.1.0', license: 'MIT', emulated: false, entry: 'bin/rg' } };
    const lockFile = writeJson(
      path.join(tmp, 'lock.json'),
      makeLockFile({ tools: { rg: makeToolEntry({ sha256: binHash, requiredFiles: ['bin/rg'] }) } }),
    );

    const makeCaseDir = (name, mutate) => {
      const dir = path.join(tmp, `c-${name}`);
      fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'bin', 'rg'), binContent, { mode: 0o755 });
      writeJson(path.join(dir, 'manifest.json'), makeManifest({ tools: baseTools, files: baseFiles }));
      mutate(dir);
      return dir;
    };

    const cases = [
      {
        name: '清单缺失',
        dir: makeCaseDir('no-manifest', (d) => fs.unlinkSync(path.join(d, 'manifest.json'))),
        pat: /(manifest|missing|not found|清单|缺失)/i,
      },
      {
        name: '清单超1MiB',
        dir: makeCaseDir('huge-manifest', (d) => {
          fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(makeManifest({ tools: baseTools, files: baseFiles, pad: 'x'.repeat(1024 * 1024 + 64) })));
        }),
        pat: /(manifest|size|large|1\s*MiB|limit|清单|上限|过大)/i,
      },
      {
        name: '清单为符号链',
        dir: makeCaseDir('sym-manifest', (d) => {
          const real = path.join(tmp, 'real-manifest.json');
          fs.renameSync(path.join(d, 'manifest.json'), real);
          fs.symlinkSync(real, path.join(d, 'manifest.json'));
        }),
        pat: /(symlink|link|manifest|符号链|链接|清单)/i,
      },
      {
        name: '含原型污染键__proto__',
        dir: makeCaseDir('proto-manifest', (d) => {
          const raw = `{"schemaVersion":1,"target":"${HOST_TARGET}","generatedAt":"2026-01-01T00:00:00Z","signatureMode":"none","tools":{},"files":[],"__proto__":{"polluted":true}}`;
          fs.writeFileSync(path.join(d, 'manifest.json'), raw);
        }),
        pat: /(proto|pollut|forbidden|invalid|manifest|原型|非法|清单)/i,
      },
      {
        name: '清单含..路径穿越',
        dir: makeCaseDir('dotdot-manifest', (d) => {
          writeJson(path.join(d, 'manifest.json'), makeManifest({
            tools: baseTools,
            files: [{ path: '../escape', size: 1, sha256: binHash, executable: false }],
          }));
        }),
        pat: /(path|traversal|invalid|\.\.|路径|非法|穿越)/i,
      },
      {
        name: '受管文件SHA-256不符',
        dir: makeCaseDir('tampered-bin', (d) => {
          fs.writeFileSync(path.join(d, 'bin', 'rg'), '#!/bin/sh\necho tampered\n', { mode: 0o755 });
        }),
        pat: /(sha[- ]?256|checksum|hash|size|mismatch|校验|哈希|大小)/i,
      },
      {
        name: '可执行位缺失',
        dir: makeCaseDir('nonexec-bin', (d) => {
          if (process.platform !== 'win32') fs.chmodSync(path.join(d, 'bin', 'rg'), 0o644);
        }),
        pat: /(exec|permission|mode|chmod|可执行|权限)/i,
        skip: process.platform === 'win32',
      },
      {
        name: '输出含越界符号链',
        dir: makeCaseDir('escape-symlink', (d) => {
          fs.symlinkSync('/etc/hosts', path.join(d, 'bin', 'evil-link'));
        }),
        pat: /(symlink|escape|outside|link|符号链|越界|链接)/i,
      },
    ];

    for (const c of cases) {
      if (c.skip) continue;
      const res = runPrepareCli(['--verify-only', '--lock-file', lockFile, '--out-dir', c.dir]);
      assertCliRejected(res, c.pat, c.name);
    }
  } finally {
    removeDirSafe(tmp);
  }
});

// ============================================================================
// 三、恶意归档解压安全、原子性与平台工具限制（T10–T16）
// ============================================================================

function runMaliciousArchiveCases(tmp, tag, cases) {
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    const archiveBuf = buildTarGz(c.entries);
    const cacheDir = path.join(tmp, `cache-${tag}-${i}`);
    const outDir = path.join(tmp, `out-${tag}-${i}`);
    const before = seedGoodOutputDir(outDir, `${tag}-${i}`);
    const escapeTarget = path.join(tmp, 'outside-marker.txt');
    if (fs.existsSync(escapeTarget)) fs.unlinkSync(escapeTarget);

    seedOfflineCache(cacheDir, 'rg.tar.gz', archiveBuf);
    const lockFile = writeJson(
      path.join(tmp, `lock-${tag}-${i}.json`),
      makeLockFile({
        tools: {
          rg: makeToolEntry({
            url: 'https://127.0.0.1:1/rg.tar.gz',
            sha256: sha256Hex(archiveBuf),
            requiredFiles: ['bin/rg'],
            ...(c.entryOpts || {}),
          }),
        },
      }),
    );
    const res = runPrepareCli(['--force', '--offline', '--lock-file', lockFile, '--cache-dir', cacheDir, '--out-dir', outDir]);
    assertCliRejected(res, c.pat, c.name);
    assert.deepEqual(snapshotTree(outDir), before, `${c.name} 拒绝后不得破坏既有完好输出目录`);
    assert.equal(fs.existsSync(escapeTarget), false, `${c.name} 不得在输出目录外写入越界文件`);
  }
}

test('T10 [CLI·恶意归档·路径穿越] 拒绝../、./、绝对路径、盘符相对路径', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t10');
  try {
    runMaliciousArchiveCases(tmp, 't10', [
      {
        name: 'Zip Slip ../越界',
        entries: [{ name: '../outside-marker.txt', content: 'pwned' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(path|traversal|\.\.|escape|unsafe|路径|穿越|越界|非法)/i,
      },
      {
        name: '相对当前目录段 ./',
        entries: [{ name: './bin/rg', content: makeStubToolScript('rg') }],
        pat: /(path|dot|relative|invalid|unsafe|路径|非法|\.)/i,
      },
      {
        name: '绝对路径 /tmp/x',
        entries: [{ name: '/tmp/cgui-r326-abs-evil', content: 'pwned' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(absolute|path|unsafe|invalid|绝对|路径|非法)/i,
      },
      {
        name: '盘符相对路径 C:foo',
        entries: [{ name: 'C:foo', content: 'pwned' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(drive|path|colon|ads|unsafe|invalid|盘符|路径|非法)/i,
      },
    ]);
  } finally {
    removeDirSafe(tmp);
  }
});

test('T11 [CLI·恶意归档·链接攻击] 拒绝根外符号链、链式符号链越界、符号链环路与硬链接', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t11');
  try {
    runMaliciousArchiveCases(tmp, 't11', [
      {
        name: '指向根外的符号链',
        entries: [{ name: 'bin/rg', typeflag: '2', linkname: '../../outside-marker.txt' }],
        pat: /(symlink|link|escape|outside|符号链|链接|越界)/i,
      },
      {
        name: '链式符号链越界',
        entries: [
          { name: 'a/b', typeflag: '2', linkname: '../..' },
          { name: 'a/b/outside-marker.txt', content: 'pwned' },
          { name: 'bin/rg', content: makeStubToolScript('rg') },
        ],
        pat: /(symlink|link|escape|chain|outside|符号链|链接|越界)/i,
      },
      {
        name: '符号链环路',
        entries: [
          { name: 'loop1', typeflag: '2', linkname: 'loop2' },
          { name: 'loop2', typeflag: '2', linkname: 'loop1' },
          { name: 'bin/rg', content: makeStubToolScript('rg') },
        ],
        pat: /(symlink|loop|cycle|link|depth|环路|符号链|链接)/i,
      },
      {
        name: '硬链接默认拒绝',
        entries: [
          { name: 'bin/rg', content: makeStubToolScript('rg') },
          { name: 'bin/rg-hard', typeflag: '1', linkname: 'bin/rg' },
        ],
        pat: /(hard[- ]?link|link|硬链接|链接)/i,
      },
    ]);
  } finally {
    removeDirSafe(tmp);
  }
});

test('T12 [CLI·恶意归档·字符与碰撞] 拒绝控制字符/NTFS ADS/保留设备名/尾部点空格/大小写与前缀碰撞', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t12');
  try {
    runMaliciousArchiveCases(tmp, 't12', [
      {
        name: '控制字符文件名',
        entries: [{ name: 'bin/r\x01g', content: 'x' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(control|char|invalid|unsafe|控制字符|非法)/i,
      },
      {
        name: 'NTFS备用数据流',
        entries: [{ name: 'bin/rg:stream', content: 'x' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(ads|stream|colon|alternate|ntfs|备用数据流|冒号|非法)/i,
      },
      {
        name: 'Windows保留设备名CON',
        entries: [{ name: 'bin/CON', content: 'x' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(reserved|device|con|windows|保留|设备名|非法)/i,
      },
      {
        name: 'Windows保留设备名含扩展名NUL.txt',
        entries: [{ name: 'bin/NUL.txt', content: 'x' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(reserved|device|nul|windows|保留|设备名|非法)/i,
      },
      {
        name: '尾部点',
        entries: [{ name: 'bin/rg.', content: 'x' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(trailing|dot|space|invalid|unsafe|尾部|点|非法)/i,
      },
      {
        name: '尾部空格',
        entries: [{ name: 'bin/rg ', content: 'x' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(trailing|space|invalid|unsafe|尾部|空格|非法)/i,
      },
      {
        name: '大小写不敏感路径碰撞',
        entries: [{ name: 'Bin/rg', content: 'a' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(case|collision|conflict|duplicate|大小写|碰撞|冲突|重复)/i,
      },
      {
        name: '文件-目录前缀碰撞',
        entries: [{ name: 'bin/sub', content: 'a' }, { name: 'bin/sub/item', content: 'b' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(prefix|collision|conflict|directory|file|前缀|碰撞|冲突|目录)/i,
      },
    ]);
  } finally {
    removeDirSafe(tmp);
  }
});

test('T13 [CLI·恶意归档·特殊节点与上限] 拒绝设备节点/FIFO/超条目数/超解压字节/父链符号链', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t13');
  try {
    runMaliciousArchiveCases(tmp, 't13', [
      {
        name: '字符设备节点',
        entries: [{ name: 'dev/null', typeflag: '3' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(device|special|type|unsafe|设备|特殊|类型|非法)/i,
      },
      {
        name: 'FIFO命名管道',
        entries: [{ name: 'bin/pipe', typeflag: '6' }, { name: 'bin/rg', content: makeStubToolScript('rg') }],
        pat: /(fifo|pipe|special|type|unsafe|管道|特殊|类型|非法)/i,
      },
      {
        name: '超过条目数上限',
        entries: [
          { name: 'bin/rg', content: makeStubToolScript('rg') },
          { name: 'f1', content: '1' },
          { name: 'f2', content: '2' },
          { name: 'f3', content: '3' },
        ],
        entryOpts: { maxEntries: 2 },
        pat: /(entr(y|ies)|count|limit|exceed|条目|数量|上限)/i,
      },
      {
        name: '超过未压缩总字节上限',
        entries: [{ name: 'bin/rg', content: Buffer.alloc(4096, 'A'), mode: 0o755 }],
        entryOpts: { maxExtractedBytes: 1024 },
        pat: /(extract|uncompressed|bytes|size|limit|exceed|解压|字节|体积|上限)/i,
      },
    ]);

    // 目标父目录链含符号链
    const good = makeGoodToolArchive('rg');
    const cacheDir = path.join(tmp, 'cache-parent-sym');
    seedOfflineCache(cacheDir, 'rg.tar.gz', good.archiveBuf);
    const realParent = path.join(tmp, 'real-parent');
    fs.mkdirSync(realParent, { recursive: true });
    const symParent = path.join(tmp, 'sym-parent');
    fs.symlinkSync(realParent, symParent, 'dir');
    const lockFile = writeJson(
      path.join(tmp, 'lock-parent-sym.json'),
      makeLockFile({ tools: { rg: makeToolEntry({ sha256: good.sha256, requiredFiles: ['bin/rg'] }) } }),
    );
    const resSym = runPrepareCli(['--offline', '--lock-file', lockFile, '--cache-dir', cacheDir, '--out-dir', path.join(symParent, 'out')]);
    assertCliRejected(resSym, /(symlink|link|parent|reparse|unsafe|符号链|链接|父目录)/i, '输出父目录链含符号链');
  } finally {
    removeDirSafe(tmp);
  }
});

test('T14 [CLI·原子性与签名模式一致性] 缺必需文件不留半成品，签名模式不一致须重组装更新清单', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t14');
  try {
    const good = makeGoodToolArchive('rg');
    const cacheDir = path.join(tmp, 'cache');
    const outDir = path.join(tmp, 'out');
    const before = seedGoodOutputDir(outDir, 't14-atomic');
    seedOfflineCache(cacheDir, 'rg.tar.gz', good.archiveBuf);

    // 必需文件缺失 → 原子回滚，既有目录不变，同盘无遗留暂存目录
    const lockMissingReq = writeJson(
      path.join(tmp, 'lock-miss.json'),
      makeLockFile({
        tools: {
          rg: makeToolEntry({
            url: 'https://127.0.0.1:1/rg.tar.gz',
            sha256: good.sha256,
            requiredFiles: ['bin/rg', 'bin/does-not-exist'],
          }),
        },
      }),
    );
    const resFail = runPrepareCli(['--force', '--offline', '--lock-file', lockMissingReq, '--cache-dir', cacheDir, '--out-dir', outDir]);
    assertCliRejected(resFail, /(missing|required|expected|not found|必需|缺失|未找到)/i, '缺失必需产出文件');
    assert.deepEqual(snapshotTree(outDir), before, '失败后既有输出目录必须字节级未变');
    const siblings = fs.readdirSync(tmp).filter((n) => n.startsWith('out') && n !== 'out');
    assert.deepEqual(siblings, [], `异常退出不得遗留半成品暂存目录: ${siblings.join(', ')}`);

    // 已有清单签名模式与目标不一致（预置 cert → 默认 none / 无证书环境）必须重新组装刷新清单
    const outSig = path.join(tmp, 'out-sig');
    const lockOk = writeJson(
      path.join(tmp, 'lock-ok.json'),
      makeLockFile({
        tools: {
          rg: makeToolEntry({
            url: 'https://127.0.0.1:1/rg.tar.gz',
            sha256: good.sha256,
            requiredFiles: [good.relBin, good.relLicense],
          }),
        },
      }),
    );
    const resBuild = runPrepareCli(['--offline', '--lock-file', lockOk, '--cache-dir', cacheDir, '--out-dir', outSig]);
    assert.equal(resBuild.status, 0, `初始化合法输出失败:\n${resBuild.combined}`);
    const manifestPath = findManifestPath(outSig);
    assert.ok(manifestPath);
    const staleManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const mismatchedMode = staleManifest.signatureMode === 'cert' ? 'none' : 'cert';
    writeJson(manifestPath, { ...staleManifest, signatureMode: mismatchedMode });

    const resRerun = runPrepareCli(['--offline', '--lock-file', lockOk, '--cache-dir', cacheDir, '--out-dir', outSig]);
    assert.equal(resRerun.status, 0, `签名模式不一致重跑应重新组装:\n${resRerun.combined}`);
    const updatedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.notEqual(updatedManifest.signatureMode, mismatchedMode, '重跑后清单 signatureMode 必须更新为实际目标模式');
  } finally {
    removeDirSafe(tmp);
  }
});

test('T15 [CLI·PortableGit缺7z拒绝] 缺乏静态解压工具时明确报错且绝不执行自解压.exe', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t15');
  try {
    const markerFile = path.join(tmp, 'sfx-executed.marker');
    const fakeSfx = Buffer.from(`#!/bin/sh\necho PWNED > "${markerFile}"\nexit 0\n`, 'utf8');
    const cacheDir = path.join(tmp, 'cache');
    const outDir = path.join(tmp, 'out');
    const emptyBinDir = path.join(tmp, 'no-7z-bin');
    fs.mkdirSync(emptyBinDir, { recursive: true });

    const sfxPath = seedOfflineCache(cacheDir, 'PortableGit-2.47.0-64-bit.7z.exe', fakeSfx);
    fs.chmodSync(sfxPath, 0o755);

    const lockFile = writeJson(
      path.join(tmp, 'lock-win.json'),
      makeLockFile({
        target: 'win32-x64',
        tools: {
          git: makeToolEntry({
            version: '2.47.0',
            license: 'GPL-2.0-only',
            sourceUrl: 'https://github.com/git-for-windows/git/archive/refs/tags/v2.47.0.windows.1.tar.gz',
            writtenOffer: 'Source code available at official tag above per GPLv2 written offer.',
            url: 'https://127.0.0.1:1/PortableGit-2.47.0-64-bit.7z.exe',
            sha256: sha256Hex(fakeSfx),
            archiveType: '7z.exe',
            requiredFiles: ['git/cmd/git.exe', 'git/bin/bash.exe'],
          }),
        },
      }),
    );

    const res = runPrepareCli(
      ['--offline', '--platform', 'win32', '--arch', 'x64', '--lock-file', lockFile, '--cache-dir', cacheDir, '--out-dir', outDir],
      { env: { PATH: emptyBinDir } },
    );
    assertCliRejected(res, /(7z|7-zip|sfx|extract|static|解压工具|自解压)/i, 'PortableGit 缺失静态解压工具 7z');
    assert.equal(fs.existsSync(markerFile), false, '严禁直接执行下载的自解压程序');
    assert.equal(fs.existsSync(outDir), false, '缺乏 7z 失败不得产生输出目录');
  } finally {
    removeDirSafe(tmp);
  }
});

test('T16 [CLI·ZIP流式字节止损与模拟架构校验] 伪造未压缩长度的zip按实际解压字节止损并拒绝', () => {
  assertPrepareCliExists();
  const tmp = makeTempDir('t16');
  try {
    // 2 MiB 零字节压缩后仅约 2 KB，头声明 uncompressedSize 为 16 字节
    const bombZip = buildZipWithSpoofedSize({
      name: 'bin/rg.exe',
      content: Buffer.alloc(2 * 1024 * 1024, 0),
      spoofedUncompressedSize: 16,
    });
    assert.ok(bombZip.length < 16 * 1024, '夹具应为高压缩比 zip 炸弹');

    const cacheDir = path.join(tmp, 'cache');
    const outDir = path.join(tmp, 'out');
    seedOfflineCache(cacheDir, 'rg.zip', bombZip);
    const lockFile = writeJson(
      path.join(tmp, 'lock-zip.json'),
      makeLockFile({
        target: 'win32-x64',
        tools: {
          rg: makeToolEntry({
            url: 'https://127.0.0.1:1/rg.zip',
            sha256: sha256Hex(bombZip),
            archiveType: 'zip',
            maxExtractedBytes: 4096,
            requiredFiles: ['bin/rg.exe'],
          }),
        },
      }),
    );

    const res = runPrepareCli([
      '--offline',
      '--target-triple', 'x86_64-pc-windows-msvc',
      '--lock-file', lockFile,
      '--cache-dir', cacheDir,
      '--out-dir', outDir,
    ]);
    assertCliRejected(res, /(extract|uncompressed|bytes|size|limit|exceed|bomb|解压|字节|上限)/i, 'zip 伪造头流式字节止损');
    assert.equal(fs.existsSync(outDir), false, 'zip 炸弹止损后不得产生输出目录');
  } finally {
    removeDirSafe(tmp);
  }
});
