// r398-remote-tunnel-accel 黑盒验收（A 组）：构建预压缩产物、HTTP 编码协商、ETag 304 与静态路径安全隔离
// 覆盖：T01–T05（BH-01 ~ BH-08）
// 依据：.devflow/INTERFACE-r398-remote-tunnel-accel.md §1 & §8 A
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  CLIENT_DIST_DIR,
  ensureClientDistBuilt,
  httpRaw,
  safeSymlink,
  startIsolatedServer,
  tcpRawHttp,
  uniq,
  writeFileEnsure,
} from './helpers/harness.mjs';

const TEXT_COMPRESS_EXTS = new Set(['.js', '.css', '.svg', '.html']);
const ALREADY_COMPRESSED_EXTS = new Set([
  '.woff2', '.woff', '.ttf', '.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.ico',
]);

function walkFiles(dir, baseDir = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, baseDir, out);
    else if (ent.isFile()) out.push({ full, rel: path.relative(baseDir, full).replace(/\\/g, '/') });
  }
  return out;
}

function findFirstDistAsset(ext) {
  const assetsDir = path.join(CLIENT_DIST_DIR, 'assets');
  const files = walkFiles(assetsDir, CLIENT_DIST_DIR)
    .filter((f) => f.rel.endsWith(ext) && !f.rel.endsWith('.br') && !f.rel.endsWith('.gz'))
    .map((f) => ({ ...f, size: fs.statSync(f.full).size }))
    .filter((f) => f.size >= 1024)
    .sort((a, b) => b.size - a.size);
  return files[0] || null;
}

let srv;

test.before(async () => {
  ensureClientDistBuilt();
  srv = await startIsolatedServer({ tag: 'static-precomp' });
});

test.after(async () => {
  if (srv) await srv.stop();
});

// ===========================================================================
// T01 [BH-01] 生产构建预压缩产物完整性、排除规则与字节还原一致性
// ===========================================================================
test('T01 [BH-01] 生产构建 >=1024B 文本资源均产出有效 .br 伴生文件，已压缩格式与 index.html 零预压伴生文件', () => {
  const all = walkFiles(CLIENT_DIST_DIR);
  const primaries = all.filter((f) => !f.rel.endsWith('.br') && !f.rel.endsWith('.gz'));
  const jsFiles = primaries.filter((f) => f.rel.endsWith('.js') && fs.statSync(f.full).size >= 1024);
  const cssFiles = primaries.filter((f) => f.rel.endsWith('.css') && fs.statSync(f.full).size >= 1024);

  assert.ok(jsFiles.length >= 1, '构建产物须包含至少 1 个 >=1024 B 的 JS 文件');
  assert.ok(cssFiles.length >= 1, '构建产物须包含至少 1 个 >=1024 B 的 CSS 文件');

  // 根 index.html 绝不生成预压缩伴生文件
  assert.equal(fs.existsSync(path.join(CLIENT_DIST_DIR, 'index.html.br')), false, 'index.html 不得生成 .br');
  assert.equal(fs.existsSync(path.join(CLIENT_DIST_DIR, 'index.html.gz')), false, 'index.html 不得生成 .gz');

  let checkedBr = 0;
  for (const f of primaries) {
    const ext = path.extname(f.rel).toLowerCase();
    const size = fs.statSync(f.full).size;
    const brPath = `${f.full}.br`;
    const gzPath = `${f.full}.gz`;

    if (f.rel === 'index.html' || ALREADY_COMPRESSED_EXTS.has(ext) || size < 1024) {
      assert.equal(fs.existsSync(brPath), false, `${f.rel} (${size}B) 不得存在 .br 伴生文件`);
      assert.equal(fs.existsSync(gzPath), false, `${f.rel} (${size}B) 不得存在 .gz 伴生文件`);
      continue;
    }

    if (TEXT_COMPRESS_EXTS.has(ext)) {
      assert.equal(fs.existsSync(brPath), true, `${f.rel} (${size}B) 必须存在 .br 预压缩伴生文件`);
      const orig = fs.readFileSync(f.full);
      const br = fs.readFileSync(brPath);
      assert.ok(br.length > 0 && br.length < orig.length, `${f.rel}.br 体积 (${br.length}) 须严格小于原文 (${orig.length})`);
      const decoded = zlib.brotliDecompressSync(br);
      assert.ok(decoded.equals(orig), `${f.rel}.br 解压后必须与原文逐字节一致`);
      checkedBr += 1;

      if (fs.existsSync(gzPath)) {
        const gz = fs.readFileSync(gzPath);
        assert.ok(gz.length > 0 && gz.length < orig.length, `${f.rel}.gz 体积须严格小于原文`);
        assert.ok(zlib.gunzipSync(gz).equals(orig), `${f.rel}.gz 解压后必须与原文逐字节一致`);
      }
    }
  }
  assert.ok(checkedBr >= 2, `至少应验证 2 个 .br 产物，实际=${checkedBr}`);
});

// ===========================================================================
// T02 [BH-02 / BH-03 / BH-04] Accept-Encoding RFC 9110 q 权重协商、头契约与原文回退
// ===========================================================================
test('T02 [BH-02/03/04] 静态资源 br/gzip/identity q 权重协商、标准 MIME/长度/Vary/缓存头与解压逐字节一致', async () => {
  const jsAsset = findFirstDistAsset('.js');
  const cssAsset = findFirstDistAsset('.css');
  assert.ok(jsAsset, 'client/dist/assets 须存在 >=1024B JS 资源');
  assert.ok(cssAsset, 'client/dist/assets 须存在 >=1024B CSS 资源');

  const jsOrig = fs.readFileSync(jsAsset.full);
  const jsBrPath = `${jsAsset.full}.br`;
  const jsUrl = `/${jsAsset.rel}`;

  // 1) BH-02: Accept-Encoding: gzip, deflate, br -> 优先 br
  const rBr = await httpRaw(srv.port, { path: jsUrl, headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
  assert.equal(rBr.status, 200, `GET ${jsUrl} (br) 应返 200`);
  assert.equal(rBr.headers['content-encoding'], 'br', '权重相等时须优先返回 br');
  assert.match(String(rBr.headers['content-type'] || ''), /javascript/i, 'JS 资源的 Content-Type 须为 JavaScript MIME');
  assert.match(String(rBr.headers.vary || ''), /\baccept-encoding\b/i, '响应须携带 Vary: Accept-Encoding');
  assert.match(String(rBr.headers['cache-control'] || ''), /immutable/i, '/assets/* 须带 immutable 缓存头');
  if (fs.existsSync(jsBrPath)) {
    const brDisk = fs.readFileSync(jsBrPath);
    assert.equal(Number(rBr.headers['content-length']), brDisk.length, 'Content-Length 须精确等于预压 .br 字节数');
    assert.equal(rBr.body.length, brDisk.length, '响应体长度须精确等于 .br 字节数');
  }
  assert.ok(zlib.brotliDecompressSync(rBr.body).equals(jsOrig), 'br 单次解压后须与原始 JS 逐字节一致');

  // CSS 资源 MIME 校验
  const rCss = await httpRaw(srv.port, { path: `/${cssAsset.rel}`, headers: { 'Accept-Encoding': 'br, gzip' } });
  assert.equal(rCss.status, 200);
  assert.equal(rCss.headers['content-encoding'], 'br');
  assert.match(String(rCss.headers['content-type'] || ''), /text\/css/i, 'CSS Content-Type 须为 text/css');
  assert.ok(zlib.brotliDecompressSync(rCss.body).equals(fs.readFileSync(cssAsset.full)));

  // 2) BH-03: br;q=0 显式拒绝 br -> gzip（无 .gz 伴生文件时动态压缩同样正常）
  const rGz = await httpRaw(srv.port, { path: jsUrl, headers: { 'Accept-Encoding': 'gzip;q=1.0, br;q=0' } });
  assert.equal(rGz.status, 200);
  assert.equal(rGz.headers['content-encoding'], 'gzip', 'br;q=0 时必须返回 gzip');
  assert.match(String(rGz.headers.vary || ''), /\baccept-encoding\b/i);
  assert.ok(zlib.gunzipSync(rGz.body).equals(jsOrig), 'gzip 单次解压后须与原始 JS 逐字节一致');

  // q 权重显式偏好 gzip (br;q=0.5, gzip;q=0.9) -> gzip；预压 .gz 存在时直传匹配
  const tmpName = `__r398-gz-${uniq()}.js`;
  const tmpJs = path.join(CLIENT_DIST_DIR, 'assets', tmpName);
  const tmpBr = `${tmpJs}.br`;
  const tmpGz = `${tmpJs}.gz`;
  const tmpContent = Buffer.from(`export const r398 = "${'payload-chunk-'.repeat(400)}";\n`, 'utf8');
  const tmpBrBuf = zlib.brotliCompressSync(tmpContent);
  const tmpGzBuf = zlib.gzipSync(tmpContent);
  try {
    writeFileEnsure(tmpJs, tmpContent);
    writeFileEnsure(tmpBr, tmpBrBuf);
    writeFileEnsure(tmpGz, tmpGzBuf);

    const rPrefGz = await httpRaw(srv.port, {
      path: `/assets/${tmpName}`,
      headers: { 'Accept-Encoding': 'br;q=0.5, gzip;q=0.9' },
    });
    assert.equal(rPrefGz.status, 200);
    assert.equal(rPrefGz.headers['content-encoding'], 'gzip', 'gzip 权重高于 br 时须返回 gzip');
    assert.equal(Number(rPrefGz.headers['content-length']), tmpGzBuf.length, '命中预压 .gz 时 Content-Length 须精确匹配');
    assert.ok(zlib.gunzipSync(rPrefGz.body).equals(tmpContent));

    const rTie = await httpRaw(srv.port, {
      path: `/assets/${tmpName}`,
      headers: { 'Accept-Encoding': 'gzip;q=0.8, br;q=0.8' },
    });
    assert.equal(rTie.status, 200);
    assert.equal(rTie.headers['content-encoding'], 'br', '权重相等时须优先返回 br');
    assert.ok(zlib.brotliDecompressSync(rTie.body).equals(tmpContent));
  } finally {
    for (const p of [tmpJs, tmpBr, tmpGz]) { try { fs.unlinkSync(p); } catch { /* ignore */ } }
  }

  // 3) BH-04: identity 与省略 Accept-Encoding -> 返回原文且带 Vary: Accept-Encoding
  for (const [desc, hdrs] of [
    ['Accept-Encoding: identity', { 'Accept-Encoding': 'identity' }],
    ['无 Accept-Encoding 头', {}],
  ]) {
    const rPlain = await httpRaw(srv.port, { path: jsUrl, headers: hdrs });
    assert.equal(rPlain.status, 200, `${desc} 应返 200`);
    assert.equal(rPlain.headers['content-encoding'], undefined, `${desc} 不得返回 Content-Encoding`);
    assert.match(String(rPlain.headers.vary || ''), /\baccept-encoding\b/i, `${desc} 回退原文须保留 Vary: Accept-Encoding`);
    assert.ok(rPlain.body.equals(jsOrig), `${desc} 正文须与原始 JS 逐字节一致`);
  }
});

// ===========================================================================
// T03 [BH-05 / BH-06] 编码维度隔离的 ETag 304 协商与过期/过胖 .br 安全回退
// ===========================================================================
test('T03 [BH-05/06] 编码维度 ETag 互异与 304 命中，及 .br mtime 过期或不缩小时自动回退最新原文', async () => {
  const tmpName = `__r398-etag-${uniq()}.js`;
  const tmpJs = path.join(CLIENT_DIST_DIR, 'assets', tmpName);
  const tmpBr = `${tmpJs}.br`;
  const tmpGz = `${tmpJs}.gz`;
  const v1 = Buffer.from(`export const v = 1; export const pad = "${'alpha-'.repeat(400)}";\n`, 'utf8');
  const v2 = Buffer.from(`export const v = 2; export const pad = "${'bravo-'.repeat(400)}";\n`, 'utf8');

  try {
    writeFileEnsure(tmpJs, v1);
    writeFileEnsure(tmpBr, zlib.brotliCompressSync(v1));
    writeFileEnsure(tmpGz, zlib.gzipSync(v1));

    const rBr = await httpRaw(srv.port, { path: `/assets/${tmpName}`, headers: { 'Accept-Encoding': 'br' } });
    const rGz = await httpRaw(srv.port, { path: `/assets/${tmpName}`, headers: { 'Accept-Encoding': 'gzip' } });
    const rId = await httpRaw(srv.port, { path: `/assets/${tmpName}`, headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(rBr.status, 200);
    assert.equal(rGz.status, 200);
    assert.equal(rId.status, 200);

    const etagBr = rBr.headers.etag;
    const etagGz = rGz.headers.etag;
    const etagId = rId.headers.etag;
    assert.ok(etagBr && etagGz && etagId, '三种编码响应均须返回 ETag');
    assert.notEqual(etagBr, etagGz, 'br 与 gzip 的 ETag 必须不同');
    assert.notEqual(etagBr, etagId, 'br 与 identity 原文的 ETag 必须不同');
    assert.notEqual(etagGz, etagId, 'gzip 与 identity 原文的 ETag 必须不同');

    // 持 br ETag + Accept-Encoding: br -> 304 Not Modified（空体）
    const r304 = await httpRaw(srv.port, {
      path: `/assets/${tmpName}`,
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': etagBr },
    });
    assert.equal(r304.status, 304, '匹配编码与 ETag 须返 304');
    assert.equal(r304.body.length, 0, '304 响应体须为空');

    // 持 br ETag 改带 Accept-Encoding: gzip -> 200 gzip（绝不误命中 304）
    const rCross = await httpRaw(srv.port, {
      path: `/assets/${tmpName}`,
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': etagBr },
    });
    assert.equal(rCross.status, 200, '不同编码持旧 br ETag 不得误返 304');
    assert.equal(rCross.headers['content-encoding'], 'gzip');
    assert.ok(zlib.gunzipSync(rCross.body).equals(v1));

    // BH-06 (1): 原文件更新至 mtime 严格晚于 .br -> 绝不返回旧 .br 内容
    fs.writeFileSync(tmpJs, v2);
    const nowSec = Date.now() / 1000;
    fs.utimesSync(tmpBr, nowSec - 60, nowSec - 60);
    fs.utimesSync(tmpJs, nowSec + 10, nowSec + 10);

    const rFresh = await httpRaw(srv.port, {
      path: `/assets/${tmpName}`,
      headers: { 'Accept-Encoding': 'br' },
    });
    assert.equal(rFresh.status, 200);
    assert.match(String(rFresh.headers.vary || ''), /\baccept-encoding\b/i);
    const freshBody = rFresh.headers['content-encoding'] === 'br'
      ? zlib.brotliDecompressSync(rFresh.body)
      : rFresh.body;
    assert.ok(freshBody.equals(v2), '.br 过期后响应解码结果必须与最新 v2 原文逐字节一致');

    // BH-06 (2): .br 体积不小于原文 -> 不走过胖预压文件，回退正确响应且带 Vary
    const inflatedBr = Buffer.alloc(v2.length + 128, 0x42);
    fs.writeFileSync(tmpBr, inflatedBr);
    fs.utimesSync(tmpBr, nowSec + 20, nowSec + 20);
    const rBloated = await httpRaw(srv.port, {
      path: `/assets/${tmpName}`,
      headers: { 'Accept-Encoding': 'br' },
    });
    assert.equal(rBloated.status, 200);
    assert.match(String(rBloated.headers.vary || ''), /\baccept-encoding\b/i);
    const bloatedDecoded = rBloated.headers['content-encoding'] === 'br'
      ? zlib.brotliDecompressSync(rBloated.body)
      : rBloated.body;
    assert.ok(bloatedDecoded.equals(v2), '过胖 .br 不得直传损坏内容，解码后须与 v2 一致');
  } finally {
    for (const p of [tmpJs, tmpBr, tmpGz]) { try { fs.unlinkSync(p); } catch { /* ignore */ } }
  }
});

// ===========================================================================
// T04 [BH-07] HEAD / Range / no-transform / SPA 入口绕过预压缩与直访 .br/.gz 404
// ===========================================================================
test('T04 [BH-07] HEAD/Range/no-transform/SPA 入口绕过预压直传且直访 .br/.gz（含大写）一律 404', async () => {
  const jsAsset = findFirstDistAsset('.js');
  assert.ok(jsAsset, '须存在可测 JS 资源');
  const jsOrig = fs.readFileSync(jsAsset.full);
  const jsUrl = `/${jsAsset.rel}`;

  // 1) HEAD + Accept-Encoding: br -> 无 Content-Encoding、Vary 含 Accept-Encoding、Content-Length=原文长度、空体
  const rHead = await httpRaw(srv.port, {
    method: 'HEAD',
    path: jsUrl,
    headers: { 'Accept-Encoding': 'br' },
  });
  assert.equal(rHead.status, 200);
  assert.equal(rHead.headers['content-encoding'], undefined, 'HEAD 绝不得返回 Content-Encoding');
  assert.match(String(rHead.headers.vary || ''), /\baccept-encoding\b/i, 'HEAD 须携带 Vary: Accept-Encoding');
  assert.equal(Number(rHead.headers['content-length']), jsOrig.length, 'HEAD Content-Length 须等于原文长度');
  assert.equal(rHead.body.length, 0, 'HEAD 响应体须为空');

  // 2) Range + Accept-Encoding: br -> 206 Partial Content 原字节（无 Content-Encoding）
  const rRange = await httpRaw(srv.port, {
    path: jsUrl,
    headers: { 'Accept-Encoding': 'br', Range: 'bytes=0-99' },
  });
  assert.equal(rRange.status, 206, `Range 请求应返 206，实际 ${rRange.status}`);
  assert.equal(rRange.headers['content-encoding'], undefined, '206 分片不得带 Content-Encoding');
  assert.ok(rRange.body.equals(jsOrig.subarray(0, 100)), '206 字节须精确等于原文前 100 字节');

  // 3) Cache-Control: no-transform + Accept-Encoding: br -> 返回原文（无 Content-Encoding，保留 Vary）
  const rNoTrans = await httpRaw(srv.port, {
    path: jsUrl,
    headers: { 'Accept-Encoding': 'br', 'Cache-Control': 'no-transform' },
  });
  assert.equal(rNoTrans.status, 200);
  assert.equal(rNoTrans.headers['content-encoding'], undefined, 'no-transform 不得返回 Content-Encoding');
  assert.match(String(rNoTrans.headers.vary || ''), /\baccept-encoding\b/i, 'no-transform 回退须携带 Vary: Accept-Encoding');
  assert.ok(rNoTrans.body.equals(jsOrig), 'no-transform 正文须为完整原文');

  // 4) SPA 入口 / 与 /index.html -> no-store / no-cache / must-revalidate
  const diskIndexHtml = fs.readFileSync(path.join(CLIENT_DIST_DIR, 'index.html'));
  const buildMetaRe = /<meta name="cgui-build" content="\d+">/g;
  for (const spaPath of ['/', '/index.html']) {
    const rSpa = await httpRaw(srv.port, { path: spaPath, headers: { 'Accept-Encoding': 'br' } });
    assert.equal(rSpa.status, 200, `${spaPath} 应返 200`);
    const cc = String(rSpa.headers['cache-control'] || '').toLowerCase();
    assert.ok(
      cc.includes('no-store') && cc.includes('no-cache') && cc.includes('must-revalidate'),
      `${spaPath} 须保持 no-cache, no-store, must-revalidate，实际=${rSpa.headers['cache-control']}`,
    );
    const body = rSpa.headers['content-encoding'] === 'br'
      ? zlib.brotliDecompressSync(rSpa.body)
      : (rSpa.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(rSpa.body) : rSpa.body);
    const html = body.toString('utf8');
    assert.match(html, /<!doctype html>/i, `${spaPath} 须返回合法 HTML 文档`);
    assert.match(html, /<\/head>/i, `${spaPath} 须包含 </head> 闭合标签`);
    const buildMetaMatches = html.match(buildMetaRe) || [];
    assert.ok(
      buildMetaMatches.length <= 1,
      `${spaPath} 动态构建标签 <meta name="cgui-build" content="\\d+"> 仅允许出现 0 或 1 次，实际=${buildMetaMatches.length}`,
    );
    if (buildMetaMatches.length === 1) {
      assert.ok(
        html.indexOf(buildMetaMatches[0]) < html.search(/<\/head>/i),
        `${spaPath} 动态构建标签须注入在 </head> 之前`,
      );
    }
    const normalizedBody = Buffer.from(html.replace(buildMetaRe, ''), 'utf8');
    assert.ok(normalizedBody.equals(diskIndexHtml), `${spaPath} 剥离动态构建标签后须与磁盘最新 index.html 逐字节一致`);
  }

  // 5) 直接请求 .br / .BR / .gz / .GZ -> 一律 404（绝不暴露预压文件也不落入 SPA HTML）
  for (const suffix of ['.br', '.BR', '.gz', '.GZ']) {
    const rDirect = await httpRaw(srv.port, { path: `${jsUrl}${suffix}`, headers: { 'Accept-Encoding': 'br' } });
    assert.equal(rDirect.status, 404, `直访 ${jsUrl}${suffix} 必须返 404，实际 ${rDirect.status}`);
    assert.equal(/<!doctype html>/i.test(rDirect.text), false, `直访 ${suffix} 不得落入 SPA 回退`);
  }
});

// ===========================================================================
// T05 [BH-08] 静态发布目录全路径前置隔离（目录/文件级软链与编码穿越跨方法/头全拒绝）
// ===========================================================================
test('T05 [BH-08] 静态目录级/文件级软链与 ../%2e/%2f/%5c/控制字符在 GET/HEAD/Range/no-transform 下全拦截零泄密', async () => {
  const secretToken = `R398_OUTSIDE_SECRET_${uniq()}`;
  const outsideSub = path.join(srv.outsideDir, `static-escape-${uniq()}`);
  const secretWithBr = writeFileEnsure(path.join(outsideSub, 'with-br.js'), `export const s = "${secretToken}";\n`);
  writeFileEnsure(`${secretWithBr}.br`, zlib.brotliCompressSync(Buffer.from(`export const s = "${secretToken}";\n`)));
  const secretPlain = writeFileEnsure(path.join(outsideSub, 'plain-only.js'), `export const p = "${secretToken}";\n`);

  const linkFilePath = path.join(CLIENT_DIST_DIR, 'assets', `__r398-flink-${uniq()}.js`);
  const linkDirName = `__r398-dlink-${uniq()}`;
  const linkDirPath = path.join(CLIENT_DIST_DIR, 'assets', linkDirName);

  try {
    safeSymlink(secretWithBr, linkFilePath, 'file');
    safeSymlink(outsideSub, linkDirPath, 'dir');

    const symlinkTargets = [
      ['文件级软链（含外部 .br）', `/assets/${path.basename(linkFilePath)}`],
      ['目录级软链访问无 .br 目标', `/assets/${linkDirName}/plain-only.js`],
      ['目录级软链访问有 .br 目标', `/assets/${linkDirName}/with-br.js`],
    ];

    const variantHeaders = [
      ['GET br', 'GET', { 'Accept-Encoding': 'br' }],
      ['GET identity', 'GET', { 'Accept-Encoding': 'identity' }],
      ['GET no-transform', 'GET', { 'Accept-Encoding': 'br', 'Cache-Control': 'no-transform' }],
      ['GET Range', 'GET', { 'Accept-Encoding': 'br', Range: 'bytes=0-31' }],
      ['HEAD br', 'HEAD', { 'Accept-Encoding': 'br' }],
    ];

    for (const [label, urlPath] of symlinkTargets) {
      for (const [vLabel, method, hdrs] of variantHeaders) {
        const res = await httpRaw(srv.port, { method, path: urlPath, headers: hdrs });
        assert.ok(
          [400, 403, 404].includes(res.status),
          `${label} [${vLabel}] 必须拒绝 (400/403/404)，实际 ${res.status}`,
        );
        assert.equal(res.text.includes(secretToken), false, `${label} [${vLabel}] 绝不可泄露目录外内容`);
        assert.equal(/<!doctype html>/i.test(res.text), false, `${label} [${vLabel}] 不得落入 SPA 回退`);
      }
    }

    // 原始 TCP 未规范化路径穿越：.. / %2e%2e / %2f / %5c / 畸形百分号 / 空字节 / 反斜杠
    const rawAttackPaths = [
      '/assets/../../../package.json',
      '/assets/%2e%2e/%2e%2e/package.json',
      '/assets/%2E%2E%2F%2E%2E%2Fpackage.json',
      '/assets/foo%2f..%2f..%2fpackage.json',
      '/assets/..%5c..%5cpackage.json',
      '/assets/%ZZbad.js',
      '/assets/a%00.js',
      '/assets/..\\..\\package.json',
    ];
    for (const rawPath of rawAttackPaths) {
      for (const method of ['GET', 'HEAD']) {
        const r = await tcpRawHttp(srv.port, rawPath, { method, headers: { 'Accept-Encoding': 'br' } });
        assert.ok(
          [400, 403, 404].includes(r.status),
          `穿越路径 ${method} ${rawPath} 必须拒绝 (400/403/404)，实际 ${r.status}`,
        );
        assert.equal(r.text.includes('"name": "cc-gui"'), false, `穿越路径 ${rawPath} 绝不得泄露 package.json`);
        assert.equal(/<!doctype html>/i.test(r.text), false, `穿越路径 ${rawPath} 绝不得落入 SPA 回退`);
      }
    }
  } finally {
    try { fs.unlinkSync(linkFilePath); } catch { /* ignore */ }
    try { fs.unlinkSync(linkDirPath); } catch { /* ignore */ }
  }
});
