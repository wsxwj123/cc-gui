// r398-remote-tunnel-accel 黑盒验收（D 组）：3 端点 ETag/304 协商缓存、分域 Cache-Control、按需缩略图与安全边界
// 覆盖：T14–T17（BH-22 ~ BH-27）
// 依据：.devflow/INTERFACE-r398-remote-tunnel-accel.md §4、§7、§8 D
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  httpRaw,
  makeExifRotatedJpeg,
  makeLargeGif,
  makeNoisyPng,
  makePixelBombPng,
  makeSafeSvg,
  makeSmallPng,
  parseJpegInfo,
  parsePngInfo,
  startIsolatedServer,
  writeFileEnsure,
} from './helpers/harness.mjs';

const STRONG_ETAG_RE = /^"[0-9a-f]+-[0-9a-f]+"$/i;
const THUMB_ETAG_RE = (w, fmt) => new RegExp(`^"[0-9a-f]+-[0-9a-f]+-t${w}q78-${fmt}"$`, 'i');
const SUPPORTS_NATIVE_THUMB = process.platform === 'darwin' && fs.existsSync('/usr/bin/sips');

function inlineMediaPath(filePath, { within = undefined, thumb = undefined, w = undefined, extraQs = '' } = {}) {
  const qs = [`path=${encodeURIComponent(filePath)}`];
  if (within !== undefined) qs.push(`within=${encodeURIComponent(within)}`);
  if (thumb !== undefined) qs.push(`thumb=${encodeURIComponent(String(thumb))}`);
  if (w !== undefined) qs.push(`w=${encodeURIComponent(String(w))}`);
  if (extraQs) qs.push(extraQs);
  return `/api/files/inline-media?${qs.join('&')}`;
}

function artifactMediaPath(sid, fileName, hash, extraQs = '') {
  const base = `/api/sessions/${encodeURIComponent(sid)}/artifacts/media/${encodeURIComponent(fileName)}?projectHash=${encodeURIComponent(hash)}`;
  return extraQs ? `${base}&${extraQs}` : base;
}

let srv;
let ws;
let sess;
let tunStd;

test.before(async () => {
  srv = await startIsolatedServer({ tag: 'media-thumbs', enableFakeCloudflared: true });
  ws = srv.createWorkspace('media-ws');
  sess = srv.seedSession(ws, {
    title: 'R398媒体与缩略图会话',
    turns: [{ q: '准备媒体', a: 'MEDIA_READY' }],
  });
  tunStd = await srv.startTunnelAndLogin('standard', 'r398-media', 'R398!Media#2026', '203.0.113.60');
});

test.after(async () => {
  if (srv) await srv.stop();
});

// ===========================================================================
// T14 [BH-22 / BH-23] 3 端点强 ETag + 多形式 If-None-Match 304、修改失效与分域 Cache-Control
// ===========================================================================
test('T14 [BH-22/23] 3 端点强 ETag、多形式 304、文件修改后失效与本机/远程分域 Cache-Control', async () => {
  const pngV1 = makeSmallPng(80, 60, [0x25, 0x63, 0xeb]);
  const pngV2 = makeSmallPng(96, 72, [0x10, 0xb9, 0x81]);
  const cnFile = writeFileEnsure(path.join(ws.cwd, '中文 目录', '图表 报告.png'), pngV1);

  const up1 = await srv.uploadArtifactMedia(sess.sid, ws.hash, {
    fileName: 'art-etag.png',
    mimeType: 'image/png',
    bytes: pngV1,
  });
  assert.ok([200, 201].includes(up1.status), `上传 artifact 失败: ${up1.status} ${up1.text}`);

  const endpoints = [
    {
      name: 'inline-media (中文空格路径)',
      path: inlineMediaPath(cnFile, { within: ws.cwd }),
      localCcExpected: (cc) => cc.includes('no-store') && cc.includes('no-cache') && cc.includes('must-revalidate'),
      remoteCcExpected: (cc) => cc === 'private, max-age=0, must-revalidate',
      forbidRemotePragma: true,
      mutate: async () => {
        fs.writeFileSync(cnFile, pngV2);
        const fut = Date.now() / 1000 + 5;
        fs.utimesSync(cnFile, fut, fut);
      },
      expectedV2Bytes: pngV2,
    },
    {
      name: 'files/read?raw=1 (中文空格路径)',
      path: `/api/files/read?path=${encodeURIComponent(cnFile)}&raw=1`,
      localCcExpected: (cc) => cc === 'no-cache',
      remoteCcExpected: (cc) => cc === 'private, max-age=0, must-revalidate',
      forbidRemotePragma: false,
      mutate: async () => {
        const pngV3 = makeSmallPng(100, 80, [0xf5, 0x9e, 0x0b]);
        fs.writeFileSync(cnFile, pngV3);
        const fut = Date.now() / 1000 + 10;
        fs.utimesSync(cnFile, fut, fut);
        endpoints[1].expectedV2Bytes = pngV3;
      },
      expectedV2Bytes: null,
    },
    {
      name: 'artifacts/media',
      path: artifactMediaPath(sess.sid, 'art-etag.png', ws.hash),
      localCcExpected: (cc) => cc === 'private, max-age=0, must-revalidate',
      remoteCcExpected: (cc) => cc === 'private, max-age=0, must-revalidate',
      forbidRemotePragma: false,
      mutate: async () => {
        const up2 = await srv.uploadArtifactMedia(sess.sid, ws.hash, {
          fileName: 'art-etag.png',
          mimeType: 'image/png',
          bytes: pngV2,
        });
        assert.ok([200, 201].includes(up2.status));
      },
      expectedV2Bytes: pngV2,
    },
  ];

  for (const ep of endpoints) {
    // 本机首次 GET
    const rLocal = await httpRaw(srv.port, { path: ep.path });
    assert.equal(rLocal.status, 200, `${ep.name} 本机 GET 应返 200: ${rLocal.text}`);
    const localCc = String(rLocal.headers['cache-control'] || '').toLowerCase();
    assert.equal(ep.localCcExpected(localCc), true, `${ep.name} 本机 Cache-Control 不符合契约: ${rLocal.headers['cache-control']}`);

    const etag = rLocal.headers.etag;
    assert.match(String(etag || ''), STRONG_ETAG_RE, `${ep.name} 须返回强 ETag "<sizeHex>-<mtimeNsHex>"，实际=${etag}`);

    // 4 种 If-None-Match 形式均命中 304 Not Modified
    for (const inm of [etag, `W/${etag}`, `"deadbeef-0", ${etag}`, '*']) {
      const r304 = await httpRaw(srv.port, { path: ep.path, headers: { 'If-None-Match': inm } });
      assert.equal(r304.status, 304, `${ep.name} If-None-Match=${inm} 应返 304，实际 ${r304.status}`);
      assert.equal(r304.body.length, 0, `${ep.name} 304 响应体须为空`);
      assert.equal(r304.headers.etag, etag, `${ep.name} 304 须保留 ETag`);
      assert.ok(r304.headers['cache-control'], `${ep.name} 304 须保留 Cache-Control`);
    }

    // 远程隧道 GET -> private, max-age=0, must-revalidate
    const rRemote = await httpRaw(srv.port, { path: ep.path, headers: tunStd.headers() });
    assert.equal(rRemote.status, 200, `${ep.name} 远程 GET 应返 200: ${rRemote.text}`);
    const remoteCc = String(rRemote.headers['cache-control'] || '').toLowerCase();
    assert.equal(ep.remoteCcExpected(remoteCc), true, `${ep.name} 远程 Cache-Control 须为 private, max-age=0, must-revalidate，实际=${rRemote.headers['cache-control']}`);
    if (ep.forbidRemotePragma) {
      assert.equal(rRemote.headers.pragma, undefined, `${ep.name} 远程态不得发送 Pragma: no-cache`);
    }

    // 远程 304
    const rRemote304 = await httpRaw(srv.port, {
      path: ep.path,
      headers: tunStd.headers({ 'If-None-Match': rRemote.headers.etag }),
    });
    assert.equal(rRemote304.status, 304, `${ep.name} 远程 If-None-Match 须返 304`);
    assert.equal(rRemote304.body.length, 0);

    // 修改文件内容后持旧 ETag -> 200 与新 ETag
    await ep.mutate();
    const rMod = await httpRaw(srv.port, { path: ep.path, headers: { 'If-None-Match': etag } });
    assert.equal(rMod.status, 200, `${ep.name} 文件修改后持旧 ETag 必须返 200`);
    assert.notEqual(rMod.headers.etag, etag, `${ep.name} 文件修改后必须产出新 ETag`);
    if (ep.expectedV2Bytes) {
      assert.ok(rMod.body.equals(ep.expectedV2Bytes), `${ep.name} 修改后响应体须为最新字节`);
    }
  }
});

// ===========================================================================
// T15 [BH-24] 按需缩略图（不透明 PNG / 透明 RGBA PNG / EXIF=6 JPEG）、自动回退与并发宽档
// ===========================================================================
test('T15 [BH-24] 按需缩略图格式/Alpha/EXIF 纠偏/ETag 304、小图/GIF/超 25MP/Range 回退原图与并发多宽档', async () => {
  const bigOpaquePng = makeNoisyPng(1600, 1200, { alpha: false, seed: 0x11111 });
  const bigAlphaPng = makeNoisyPng(1600, 1200, { alpha: true, seed: 0x22222 });
  const exifRotJpeg = makeExifRotatedJpeg(1200, 800, 6);
  const smallPng = makeSmallPng(64, 48, [0xef, 0x44, 0x44]);
  const bigGif = makeLargeGif();
  const bombPng = makePixelBombPng(20000, 2000);

  assert.ok(bigOpaquePng.length > 100 * 1024, `测试前置: 不透明大图须 >100 KiB，实际=${bigOpaquePng.length}`);
  assert.ok(bigAlphaPng.length > 100 * 1024, `测试前置: 透明大图须 >100 KiB，实际=${bigAlphaPng.length}`);
  assert.ok(exifRotJpeg.length > 64 * 1024, `测试前置: EXIF JPEG 须 >64 KiB，实际=${exifRotJpeg.length}`);
  assert.ok(smallPng.length <= 64 * 1024, `测试前置: 小图须 <=64 KiB`);
  assert.ok(bigGif.length > 64 * 1024, `测试前置: GIF 须 >64 KiB 以独立验证 GIF 跳过逻辑`);
  assert.ok(bombPng.length > 64 * 1024, `测试前置: 像素炸弹 PNG 须 >64 KiB 以独立验证像素防爆`);

  const pOpaque = writeFileEnsure(path.join(ws.cwd, '中文 缩略', 'opaque big.png'), bigOpaquePng);
  const pAlpha = writeFileEnsure(path.join(ws.cwd, '中文 缩略', 'alpha big.png'), bigAlphaPng);
  const pExif = writeFileEnsure(path.join(ws.cwd, '中文 缩略', 'exif rot6.jpg'), exifRotJpeg);
  const pSmall = writeFileEnsure(path.join(ws.cwd, 'small.png'), smallPng);
  const pGif = writeFileEnsure(path.join(ws.cwd, 'anim.gif'), bigGif);
  const pBomb = writeFileEnsure(path.join(ws.cwd, 'bomb.png'), bombPng);

  // 同传一份不透明大图与透明大图到 artifacts/media 同步校验
  assert.ok([200, 201].includes((await srv.uploadArtifactMedia(sess.sid, ws.hash, { fileName: 'art-opaque.png', mimeType: 'image/png', bytes: bigOpaquePng })).status));
  assert.ok([200, 201].includes((await srv.uploadArtifactMedia(sess.sid, ws.hash, { fileName: 'art-alpha.png', mimeType: 'image/png', bytes: bigAlphaPng })).status));

  // 1) 不透明大图缩略（inline-media 与 artifacts/media，含省略 w 默认 640）
  for (const [label, origPath, thumbPath, defThumbPath] of [
    [
      'inline-media 不透明大图',
      inlineMediaPath(pOpaque, { within: ws.cwd }),
      inlineMediaPath(pOpaque, { within: ws.cwd, thumb: 1, w: 640 }),
      inlineMediaPath(pOpaque, { within: ws.cwd, thumb: 1 }),
    ],
    [
      'artifacts/media 不透明大图',
      artifactMediaPath(sess.sid, 'art-opaque.png', ws.hash),
      artifactMediaPath(sess.sid, 'art-opaque.png', ws.hash, 'thumb=1&w=640'),
      artifactMediaPath(sess.sid, 'art-opaque.png', ws.hash, 'thumb=1'),
    ],
  ]) {
    const rOrig = await httpRaw(srv.port, { path: origPath, headers: tunStd.headers() });
    const rThumb = await httpRaw(srv.port, { path: thumbPath, headers: tunStd.headers() });
    const rDef = await httpRaw(srv.port, { path: defThumbPath, headers: tunStd.headers() });
    assert.equal(rOrig.status, 200);
    assert.equal(rThumb.status, 200, `${label} thumb=1&w=640 应返 200: ${rThumb.text}`);
    assert.equal(rDef.status, 200, `${label} 省略 w 默认 640 应返 200`);

    if (SUPPORTS_NATIVE_THUMB) {
      assert.equal(rThumb.headers['x-cgui-image-variant'], 'thumb', `${label} 支持平台须返回 X-CGUI-Image-Variant: thumb`);
      assert.match(String(rThumb.headers['content-type'] || ''), /^image\/jpeg\b/i, `${label} 无透明通道须输出 image/jpeg`);
      assert.ok(rThumb.body.length < bigOpaquePng.length / 2, `${label} 缩略图体积 (${rThumb.body.length}) 须显著小于原图 (${bigOpaquePng.length})`);
      assert.match(String(rThumb.headers.etag || ''), THUMB_ETAG_RE(640, 'jpg'), `${label} 缩略图 ETag 须符合 -t640q78-jpg 格式，实际=${rThumb.headers.etag}`);
      assert.notEqual(rThumb.headers.etag, rOrig.headers.etag, `${label} 缩略图 ETag 须不同于原图 ETag`);
      assert.equal(rDef.headers.etag, rThumb.headers.etag, `${label} 省略 w 须与 w=640 一致`);

      const rThumb304 = await httpRaw(srv.port, {
        path: thumbPath,
        headers: tunStd.headers({ 'If-None-Match': rThumb.headers.etag }),
      });
      assert.equal(rThumb304.status, 304, `${label} 持缩略图 ETag 重发须返 304`);
      assert.equal(rThumb304.body.length, 0);
    }
  }

  // 2) 含透明通道 RGBA PNG -> 输出 image/png 且保留 Alpha
  const rAlpha = await httpRaw(srv.port, {
    path: inlineMediaPath(pAlpha, { within: ws.cwd, thumb: 1, w: 640 }),
    headers: tunStd.headers(),
  });
  assert.equal(rAlpha.status, 200);
  if (SUPPORTS_NATIVE_THUMB) {
    assert.equal(rAlpha.headers['x-cgui-image-variant'], 'thumb');
    assert.match(String(rAlpha.headers['content-type'] || ''), /^image\/png\b/i, '含透明通道 PNG 缩略图必须输出 image/png');
    assert.match(String(rAlpha.headers.etag || ''), THUMB_ETAG_RE(640, 'png'), `透明缩略图 ETag 须以 -t640q78-png 结尾，实际=${rAlpha.headers.etag}`);
    const info = parsePngInfo(rAlpha.body);
    assert.ok(info, '透明缩略图输出须为合法 PNG');
    assert.equal(info.hasAlpha, true, `透明 PNG 缩略图必须保留 Alpha 通道，实际 colorType=${info.colorType}`);
    assert.ok(Math.max(info.width, info.height) <= 640, `缩略图最大边须 <=640，实际 ${info.width}x${info.height}`);
  }

  // 3) EXIF Orientation=6 JPEG -> 纠偏为竖图（width < height）
  const rExif = await httpRaw(srv.port, {
    path: inlineMediaPath(pExif, { within: ws.cwd, thumb: 1, w: 640 }),
    headers: tunStd.headers(),
  });
  assert.equal(rExif.status, 200);
  if (SUPPORTS_NATIVE_THUMB) {
    assert.equal(rExif.headers['x-cgui-image-variant'], 'thumb');
    assert.match(String(rExif.headers['content-type'] || ''), /^image\/jpeg\b/i);
    const jInfo = parseJpegInfo(rExif.body);
    assert.ok(jInfo && jInfo.width > 0 && jInfo.height > 0, 'EXIF 纠偏缩略图须为合法 JPEG');
    assert.ok(
      jInfo.width < jInfo.height,
      `1200x800 EXIF Orientation=6 旋转纠偏后应为竖图 (width < height)，实际=${jInfo.width}x${jInfo.height} (ori=${jInfo.orientation})`,
    );
  }

  // 4) 自动无缝回退原图：小图 <=64KiB、GIF、超 25MP/16384px 像素炸弹 -> 200 + original + 原图 ETag
  for (const [label, filePath, origBytes] of [
    ['小图 <=64KiB', pSmall, smallPng],
    ['GIF 跳过缩略', pGif, bigGif],
    ['超 25MP 像素炸弹', pBomb, bombPng],
  ]) {
    const rOrig = await httpRaw(srv.port, { path: inlineMediaPath(filePath, { within: ws.cwd }), headers: tunStd.headers() });
    const rFb = await httpRaw(srv.port, { path: inlineMediaPath(filePath, { within: ws.cwd, thumb: 1, w: 640 }), headers: tunStd.headers() });
    assert.equal(rFb.status, 200, `${label} 必须无缝回退 200，绝不 500，实际 ${rFb.status}`);
    assert.equal(rFb.headers['x-cgui-image-variant'], 'original', `${label} X-CGUI-Image-Variant 须为 original`);
    assert.equal(rFb.headers.etag, rOrig.headers.etag, `${label} 回退原图须保持原图 ETag`);
    assert.ok(rFb.body.equals(origBytes), `${label} 回退正文须与原图逐字节一致`);
  }

  // 有效 Range + thumb=1 -> 206 原图分片
  const rRange = await httpRaw(srv.port, {
    path: inlineMediaPath(pOpaque, { within: ws.cwd, thumb: 1, w: 640 }),
    headers: tunStd.headers({ Range: 'bytes=0-63' }),
  });
  assert.equal(rRange.status, 206, `Range + thumb=1 须回退 206 原图分片，实际 ${rRange.status}`);
  assert.ok(rRange.body.equals(bigOpaquePng.subarray(0, 64)));

  // 5) 并发 8 路请求四档宽度（320/640/960/1280）-> 全部 200 且各档 ETag 互异
  const widths = [320, 640, 960, 1280, 320, 640, 960, 1280];
  const concRes = await Promise.all(
    widths.map((w) => httpRaw(srv.port, {
      path: inlineMediaPath(pOpaque, { within: ws.cwd, thumb: 1, w }),
      headers: tunStd.headers(),
    })),
  );
  for (const [i, res] of concRes.entries()) {
    assert.equal(res.status, 200, `并发缩略第 ${i} 路 (w=${widths[i]}) 须返 200`);
  }
  if (SUPPORTS_NATIVE_THUMB) {
    const etagSet = new Set(concRes.slice(0, 4).map((r) => r.headers.etag));
    assert.equal(etagSet.size, 4, `四档宽度 320/640/960/1280 缩略图 ETag 必须互不相同，实际=${JSON.stringify([...etagSet])}`);
  }
});

// ===========================================================================
// T16 [BH-25] HEAD + thumb=1 不触发转码：冷态返原图元信息、热态返缩略图元信息，均支持 304
// ===========================================================================
test('T16 [BH-25] HEAD + thumb=1 未缓存时即时返原图元信息不触发转码，缓存命中后返缩略图元信息并均支持 304', async () => {
  const freshBigPng = makeNoisyPng(1400, 1000, { alpha: false, seed: 0x556677 });
  const freshPath = writeFileEnsure(path.join(ws.cwd, 'head-cold-test.png'), freshBigPng);
  const origEp = inlineMediaPath(freshPath, { within: ws.cwd });
  const thumbEp = inlineMediaPath(freshPath, { within: ws.cwd, thumb: 1, w: 640 });

  const rOrig = await httpRaw(srv.port, { path: origEp, headers: tunStd.headers() });
  assert.equal(rOrig.status, 200);
  const origEtag = rOrig.headers.etag;

  // 1) 冷态 HEAD -> original + 原图 Content-Length + 原图 ETag + 空体
  const hCold = await httpRaw(srv.port, { method: 'HEAD', path: thumbEp, headers: tunStd.headers() });
  assert.equal(hCold.status, 200, `冷态 HEAD + thumb=1 应返 200，实际 ${hCold.status}`);
  assert.equal(hCold.body.length, 0, 'HEAD 响应体须为空');
  assert.equal(hCold.headers['x-cgui-image-variant'], 'original', '未命中缩略图缓存时 HEAD 必须返回 original');
  assert.equal(Number(hCold.headers['content-length']), freshBigPng.length, '冷态 HEAD Content-Length 须等于原图长度');
  assert.equal(hCold.headers.etag, origEtag, '冷态 HEAD ETag 须等于原图 ETag');

  // 冷态 HEAD + If-None-Match (原图 ETag) -> 304
  const hCold304 = await httpRaw(srv.port, {
    method: 'HEAD',
    path: thumbEp,
    headers: tunStd.headers({ 'If-None-Match': origEtag }),
  });
  assert.equal(hCold304.status, 304, '冷态 HEAD 匹配原图 ETag 须返 304');
  assert.equal(hCold304.body.length, 0);

  // 2) GET 触发缩略图生成并落入缓存
  const gWarm = await httpRaw(srv.port, { path: thumbEp, headers: tunStd.headers() });
  assert.equal(gWarm.status, 200);

  if (SUPPORTS_NATIVE_THUMB) {
    assert.equal(gWarm.headers['x-cgui-image-variant'], 'thumb');
    const thumbEtag = gWarm.headers.etag;
    const thumbLen = gWarm.body.length;

    // 3) 热态 HEAD -> thumb + 缩略图 Content-Length + 缩略图 ETag + 空体
    const hWarm = await httpRaw(srv.port, { method: 'HEAD', path: thumbEp, headers: tunStd.headers() });
    assert.equal(hWarm.status, 200);
    assert.equal(hWarm.body.length, 0);
    assert.equal(hWarm.headers['x-cgui-image-variant'], 'thumb', '缓存命中后 HEAD 须返回 thumb');
    assert.equal(Number(hWarm.headers['content-length']), thumbLen, '热态 HEAD Content-Length 须等于缩略图字节长度');
    assert.equal(hWarm.headers.etag, thumbEtag, '热态 HEAD ETag 须等于缩略图 ETag');

    // 热态 HEAD + If-None-Match (缩略图 ETag) -> 304
    const hWarm304 = await httpRaw(srv.port, {
      method: 'HEAD',
      path: thumbEp,
      headers: tunStd.headers({ 'If-None-Match': thumbEtag }),
    });
    assert.equal(hWarm304.status, 304, '热态 HEAD 匹配缩略图 ETag 须返 304');
    assert.equal(hWarm304.body.length, 0);
  }
});

// ===========================================================================
// T17 [BH-26 / BH-27] SVG 绝对直通严格 CSP 与非法/受限缩略参数 400 / 403
// ===========================================================================
test('T17 [BH-26/27] SVG 带 thumb=1 绝对直通保留严格隔离 CSP；非法参数返 400，公网受限多余/重复键返 403', async () => {
  const svgBytes = Buffer.from(makeSafeSvg('R398_SVG_PASSTHROUGH'), 'utf8');
  const svgFile = writeFileEnsure(path.join(ws.cwd, 'diagram.svg'), svgBytes);
  const samplePng = writeFileEnsure(path.join(ws.cwd, 'param-check.png'), makeSmallPng(64, 64));
  assert.ok([200, 201].includes((await srv.uploadArtifactMedia(sess.sid, ws.hash, { fileName: 'param-art.png', mimeType: 'image/png', bytes: makeSmallPng(64, 64) })).status));

  // 1) BH-26: SVG 带 thumb=1&w=640 绝对直通
  const rSvg = await httpRaw(srv.port, {
    path: inlineMediaPath(svgFile, { within: ws.cwd, thumb: 1, w: 640 }),
    headers: tunStd.headers(),
  });
  assert.equal(rSvg.status, 200, `SVG + thumb=1 应返 200: ${rSvg.text}`);
  assert.equal(String(rSvg.headers['content-type'] || '').toLowerCase(), 'image/svg+xml; charset=utf-8');
  assert.equal(rSvg.headers['x-cgui-image-variant'], 'original', 'SVG 必须直通 original');
  const csp = String(rSvg.headers['content-security-policy'] || '').toLowerCase();
  assert.ok(
    csp.includes('sandbox') && csp.includes("default-src 'none'") && csp.includes("base-uri 'none'") && csp.includes("form-action 'none'"),
    `SVG 必须保留严格隔离 CSP，实际=${rSvg.headers['content-security-policy']}`,
  );
  assert.ok(rSvg.body.equals(svgBytes), 'SVG 响应体须与原 SVG 逐字节一致');

  // 2) BH-27 (a): 本机态非法参数 -> 精确 400 + 对应错误码 + no-store
  const invalidQsList = [
    'thumb=2',
    'thumb=true',
    'thumb=1&w=999',
    'thumb=1&w=500',
    'w=640', // 未带 thumb=1 单传 w
    'thumb=1&thumb=1',
    'thumb=1&w=640&w=320',
  ];

  for (const qs of invalidQsList) {
    const rInline = await httpRaw(srv.port, { path: inlineMediaPath(samplePng, { within: ws.cwd, extraQs: qs }) });
    assert.equal(rInline.status, 400, `inline-media 非法参数 ${qs} 须返 400，实际 ${rInline.status}: ${rInline.text}`);
    assert.equal(rInline.json?.code, 'MEDIA_INVALID_PARAM', `inline-media ${qs} code 须为 MEDIA_INVALID_PARAM`);
    assert.match(String(rInline.headers['cache-control'] || ''), /no-store/i);

    const rArt = await httpRaw(srv.port, { path: artifactMediaPath(sess.sid, 'param-art.png', ws.hash, qs) });
    assert.equal(rArt.status, 400, `artifacts/media 非法参数 ${qs} 须返 400，实际 ${rArt.status}: ${rArt.text}`);
    assert.equal(rArt.json?.code, 'ARTIFACT_INVALID_PARAM', `artifacts/media ${qs} code 须为 ARTIFACT_INVALID_PARAM`);
    assert.match(String(rArt.headers['cache-control'] || ''), /no-store/i);
  }

  // 3) BH-27 (b): 公网受限态对 artifacts/media 携带白名单外键、重复键或空段 -> 优先 403
  for (const qs of ['foo=bar', 'thumb=1&thumb=1', 'thumb=1&w=640&extra=1', 'thumb=1&']) {
    const r403 = await httpRaw(srv.port, {
      path: artifactMediaPath(sess.sid, 'param-art.png', ws.hash, qs),
      headers: tunStd.headers(),
    });
    assert.equal(r403.status, 403, `公网受限态 artifacts/media ${qs} 须由受限门禁优先返 403，实际 ${r403.status}: ${r403.text}`);
    assert.match(String(r403.headers['cache-control'] || ''), /no-store/i);
  }

  // 公网受限态在白名单单值键子集 {projectHash, thumb, w} 内取值非法 -> 400 ARTIFACT_INVALID_PARAM
  const rRemoteBadVal = await httpRaw(srv.port, {
    path: artifactMediaPath(sess.sid, 'param-art.png', ws.hash, 'thumb=1&w=999'),
    headers: tunStd.headers(),
  });
  assert.equal(rRemoteBadVal.status, 400, `公网受限态白名单单值键内非法取值须返 400，实际 ${rRemoteBadVal.status}`);
  assert.equal(rRemoteBadVal.json?.code, 'ARTIFACT_INVALID_PARAM');
});
