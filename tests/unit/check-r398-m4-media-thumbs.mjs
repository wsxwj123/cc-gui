#!/usr/bin/env node
// r398 M4 白盒单元测试：304 协商缓存 ETag/If-None-Match、跨平台零依赖缩略图服务、
// 防解压炸弹按段跳读、EXIF Orientation 物理烘焙与归位、门禁白名单、并发/负缓存/停机清理及前端纯函数。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  buildFileValidators,
  buildScopedMediaEtag,
  matchesIfNoneMatch,
} from '../../server/utils/byte-range.js';
import {
  checkStrictArtifactReadQuery,
  resolveArtifactReadAllowedQueryKeys,
} from '../../server/services/local-only-gate.js';
import {
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_SIDE,
  WINDOWS_GDI_THUMB_SCRIPT,
  buildThumbCacheKey,
  buildTranscodeSpawnSpec,
  getOrCreateThumbnail,
  getThumbnailRuntimeStats,
  inspectImageMetaFromHandle,
  isImageMetaSafeForThumb,
  isThumbCandidateExt,
  isThumbSourceSizeEligible,
  parseThumbQueryParams,
  peekThumbnailCache,
  resetJpegExifOrientationToNormal,
  resetThumbnailServiceForTest,
  shutdownThumbnailService,
} from '../../server/services/image-thumbnail.js';
import {
  REMOTE_BUBBLE_THUMB_WIDTH,
  appendInlineMediaThumbParams,
  isThumbnailableImagePath,
  stripInlineMediaThumbParams,
} from '../../client/src/utils/chatInlineMedia.js';

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${err?.stack || err}`);
  }
}

// ── 轻量 PNG / BMP / WebP / JPEG 夹具构造器（零外部依赖） ────────────────────────

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildSyntheticPng(width, height, { colorType = 2, addTrns = false, noisy = false, rawPayloadOnly = false } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = colorType;
  const chunks = [sig, pngChunk('IHDR', ihdr)];
  if (addTrns) {
    chunks.push(pngChunk('tRNS', Buffer.from([0x00, 0x80])));
  }
  if (rawPayloadOnly) {
    // 构造超大像素声明的轻型 PNG 头（用于防解压炸弹校验）
    const idat = zlib.deflateSync(Buffer.alloc(32, 0));
    chunks.push(pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0)));
    return Buffer.concat(chunks);
  }
  const bpp = colorType === 6 ? 4 : (colorType === 4 ? 2 : (colorType === 3 ? 1 : 3));
  const stride = 1 + width * bpp;
  const raw = Buffer.alloc(stride * height);
  let seed = 0x13579bdf;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowOff + 1 + x * bpp;
      if (noisy) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        raw[px] = (seed >>> 24) & 0xff;
        if (bpp >= 2) raw[px + 1] = (seed >>> 16) & 0xff;
        if (bpp >= 3) raw[px + 2] = (seed >>> 8) & 0xff;
        if (bpp === 4) raw[px + 3] = (x + y) % 2 === 0 ? 128 : 255;
      } else {
        raw[px] = (x * 7 + y * 3) & 0xff;
        if (bpp >= 2) raw[px + 1] = (y * 5) & 0xff;
        if (bpp >= 3) raw[px + 2] = (x * 11) & 0xff;
        if (bpp === 4) raw[px + 3] = 180;
      }
    }
  }
  chunks.push(pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })), pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

/** 严格按 TIFF/EXIF 规范构造 APP1 Orientation (tag=0x0112, type=SHORT, count=1, value 在 offset+8 处)。 */
function buildStandardExifApp1(orientation, { littleEndian = false } = {}) {
  const tiff = Buffer.alloc(26);
  if (littleEndian) {
    tiff.write('II', 0, 'ascii');
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(orientation, 18); // 标准 IFD Entry 值字段位于 ent+8 (= 10+8 = 18)
  } else {
    tiff.write('MM', 0, 'ascii');
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x0112, 10);
    tiff.writeUInt16BE(3, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt16BE(orientation, 18);
  }
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const hdr = Buffer.alloc(4);
  hdr[0] = 0xff;
  hdr[1] = 0xe1;
  hdr.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([hdr, payload]);
}

function parseJpegDimAndOrientation(buf) {
  let pos = 2;
  let width = 0;
  let height = 0;
  let orientation = 1;
  while (pos + 4 <= buf.length && buf[pos] === 0xff) {
    while (pos < buf.length && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.length) break;
    const marker = buf[pos];
    pos += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
      height = buf.readUInt16BE(pos + 3);
      width = buf.readUInt16BE(pos + 5);
    } else if (marker === 0xe1 && buf.subarray(pos + 2, pos + 8).toString('ascii') === 'Exif\0\0') {
      const t = pos + 8;
      const le = buf.subarray(t, t + 2).toString('ascii') === 'II';
      const r16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
      const r32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
      const ifd = t + r32(t + 4);
      const cnt = r16(ifd);
      for (let i = 0; i < cnt; i += 1) {
        const ent = ifd + 2 + i * 12;
        if (r16(ent) === 0x0112) orientation = r16(ent + 8);
      }
    }
    pos += segLen;
  }
  return { width, height, orientation };
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'check-r398-m4-'));
console.log('r398 M4 白盒单元测试（304 协商缓存 + 跨平台零依赖缩略图）');

try {
  await check('1. buildScopedMediaEtag 与 RFC 9110 matchesIfNoneMatch 全分支', () => {
    const st = { size: 123456n, mtimeNs: 1767340000123456789n };
    const orig = buildScopedMediaEtag(st, null);
    assert.equal(orig, buildFileValidators(st).etag);
    const tJpg = buildScopedMediaEtag(st, { kind: 'thumb', width: 640, format: 'jpg' });
    const tPng = buildScopedMediaEtag(st, { kind: 'thumb', width: 320, format: 'png' });
    assert.match(tJpg, /^"[0-9a-f]+-[0-9a-f]+-t640q78-jpg"$/);
    assert.match(tPng, /^"[0-9a-f]+-[0-9a-f]+-t320q78-png"$/);
    assert.notEqual(orig, tJpg);
    assert.notEqual(tJpg, tPng);

    assert.equal(matchesIfNoneMatch(orig, orig), true);
    assert.equal(matchesIfNoneMatch(`W/${orig}`, orig), true);
    assert.equal(matchesIfNoneMatch(`"other", ${orig}`, orig), true);
    assert.equal(matchesIfNoneMatch(`"a,b", W/${orig}, "c"`, orig), true);
    assert.equal(matchesIfNoneMatch('*', orig), true);
    assert.equal(matchesIfNoneMatch('"other"', orig), false);
    assert.equal(matchesIfNoneMatch('', orig), false);
    assert.equal(matchesIfNoneMatch(undefined, orig), false);
    assert.equal(matchesIfNoneMatch(orig, tJpg), false);
  });

  await check('2. parseThumbQueryParams 参数白名单与防重复/孤立 w/编码变体', () => {
    assert.deepEqual(parseThumbQueryParams({ originalUrl: '/api/files/inline-media?path=a.png', query: { path: 'a.png' } }), {
      ok: true,
      requested: false,
      width: null,
    });
    assert.deepEqual(parseThumbQueryParams({ originalUrl: '/api/files/inline-media?path=a.png&thumb=1', query: { path: 'a.png', thumb: '1' } }), {
      ok: true,
      requested: true,
      width: 640,
    });
    for (const w of ['320', '640', '960', '1280']) {
      const r = parseThumbQueryParams({ originalUrl: `/x?thumb=1&w=${w}`, query: { thumb: '1', w } });
      assert.equal(r.ok, true);
      assert.equal(r.width, Number(w));
    }
    const invalidCases = [
      { originalUrl: '/x?thumb=2', query: { thumb: '2' } },
      { originalUrl: '/x?thumb=0', query: { thumb: '0' } },
      { originalUrl: '/x?thumb', query: { thumb: '' } },
      { originalUrl: '/x?w=640', query: { w: '640' } },
      { originalUrl: '/x?thumb=1&w=999', query: { thumb: '1', w: '999' } },
      { originalUrl: '/x?thumb=1&w=640px', query: { thumb: '1', w: '640px' } },
      { originalUrl: '/x?thumb=1&thumb=1', query: { thumb: ['1', '1'] } },
      { originalUrl: '/x?thumb=1&w=320&w=640', query: { thumb: '1', w: ['320', '640'] } },
      { originalUrl: '/x?thumb[0]=1', query: { thumb: ['1'] } },
      { originalUrl: '/x?thumb=1&%74humb=1', query: { thumb: ['1', '1'] } },
    ];
    for (const tc of invalidCases) {
      assert.equal(parseThumbQueryParams(tc).ok, false, `must reject ${tc.originalUrl}`);
    }
  });

  await check('3. local-only-gate 仅对 /artifacts/media/:fileName 开放 {projectHash, thumb, w}', () => {
    const sid = '11111111-1111-4111-8111-111111111111';
    const mediaPath = `/api/sessions/${sid}/artifacts/media/a.png`;
    const keys = resolveArtifactReadAllowedQueryKeys('GET', mediaPath);
    assert.deepEqual([...keys].sort(), ['projectHash', 'thumb', 'w']);
    assert.equal(checkStrictArtifactReadQuery('GET', mediaPath, mediaPath, `${mediaPath}?projectHash=p1&thumb=1&w=640`).ok, true);
    assert.equal(checkStrictArtifactReadQuery('GET', mediaPath, mediaPath, `${mediaPath}?projectHash=p1&thumb=1&thumb=1`).ok, false);
    assert.equal(checkStrictArtifactReadQuery('GET', mediaPath, mediaPath, `${mediaPath}?projectHash=p1&foo=bar`).ok, false);
    // 其余产物端点继续锁定单键 projectHash
    const listPath = `/api/sessions/${sid}/artifacts`;
    assert.equal(checkStrictArtifactReadQuery('GET', listPath, listPath, `${listPath}?projectHash=p1&thumb=1`).ok, false);
    const fcPath = `/api/sessions/${sid}/file-changes`;
    assert.equal(checkStrictArtifactReadQuery('GET', fcPath, fcPath, `${fcPath}?projectHash=p1&thumb=1`).ok, false);
  });

  await check('4. inspectImageMetaFromHandle 按段跳读 JPEG(大 APPn/防死循环/EXIF)/PNG(tRNS/炸弹)/WebP(动画)/BMP(负高)', async () => {
    // 4a. JPEG 带 120 KiB APPn + 连续 0xFF + RST0 + EXIF Orientation=6 + SOF0
    const app2Payload = Buffer.alloc(60_000, 0x22);
    const makeSeg = (marker, payload) => {
      const b = Buffer.alloc(4 + payload.length);
      b[0] = 0xff; b[1] = marker; b.writeUInt16BE(payload.length + 2, 2);
      payload.copy(b, 4);
      return b;
    };
    const sof0 = Buffer.alloc(11);
    sof0[0] = 0xff; sof0[1] = 0xc0; sof0.writeUInt16BE(9, 2); sof0[4] = 8;
    sof0.writeUInt16BE(900, 5); // height
    sof0.writeUInt16BE(1600, 7); // width
    const bigJpg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      buildStandardExifApp1(6, { littleEndian: true }),
      makeSeg(0xe2, app2Payload),
      makeSeg(0xe2, app2Payload),
      Buffer.from([0xff, 0xff, 0xff, 0xd0]), // 连续 0xFF + RST0
      sof0,
      Buffer.from([0xff, 0xd9]),
    ]);
    const jpgPath = path.join(TMP, 'big-appn.jpg');
    fs.writeFileSync(jpgPath, bigJpg);
    let fh = await open(jpgPath, 'r');
    try {
      const meta = await inspectImageMetaFromHandle(fh, 'jpg', bigJpg.length);
      assert.equal(meta.ok, true);
      assert.equal(meta.width, 1600);
      assert.equal(meta.height, 900);
      assert.equal(meta.orientation, 6);
      assert.equal(isImageMetaSafeForThumb(meta), true);
    } finally {
      await fh.close();
    }

    // 4b. JPEG 恶意 length < 2 防死循环
    const badJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01, 0xff, 0xd9]);
    const badJpgPath = path.join(TMP, 'bad-len.jpg');
    fs.writeFileSync(badJpgPath, badJpg);
    fh = await open(badJpgPath, 'r');
    try {
      const meta = await inspectImageMetaFromHandle(fh, 'jpg', badJpg.length);
      assert.equal(meta.ok, false);
      assert.equal(meta.reason, 'invalid_jpeg_seg_len');
    } finally {
      await fh.close();
    }

    // 4c. PNG 索引色 + tRNS 识别 hasAlpha，超 25MP 与超 16384 像素炸弹拦截
    const trnsPng = buildSyntheticPng(100, 80, { colorType: 3, addTrns: true, rawPayloadOnly: true });
    const trnsPath = path.join(TMP, 'trns.png');
    fs.writeFileSync(trnsPath, trnsPng);
    fh = await open(trnsPath, 'r');
    try {
      const meta = await inspectImageMetaFromHandle(fh, 'png', trnsPng.length);
      assert.equal(meta.ok, true);
      assert.equal(meta.hasAlpha, true);
    } finally {
      await fh.close();
    }

    const bombPng = buildSyntheticPng(5001, 5001, { colorType: 2, rawPayloadOnly: true });
    const bombPath = path.join(TMP, 'bomb.png');
    fs.writeFileSync(bombPath, bombPng);
    fh = await open(bombPath, 'r');
    try {
      const meta = await inspectImageMetaFromHandle(fh, 'png', bombPng.length);
      assert.equal(meta.ok, true);
      assert.ok(meta.width * meta.height > MAX_IMAGE_PIXELS);
      assert.equal(isImageMetaSafeForThumb(meta), false);
    } finally {
      await fh.close();
    }

    const widePng = buildSyntheticPng(MAX_IMAGE_SIDE + 1, 10, { colorType: 2, rawPayloadOnly: true });
    const widePath = path.join(TMP, 'wide.png');
    fs.writeFileSync(widePath, widePng);
    fh = await open(widePath, 'r');
    try {
      const meta = await inspectImageMetaFromHandle(fh, 'png', widePng.length);
      assert.equal(meta.ok, true);
      assert.equal(isImageMetaSafeForThumb(meta), false);
    } finally {
      await fh.close();
    }

    // 4d. WebP VP8X 动画标志拦截 vs 静态含 Alpha 放行
    const makeVp8x = (flags, w, h) => {
      const b = Buffer.alloc(30);
      b.write('RIFF', 0, 'ascii');
      b.writeUInt32LE(22, 4);
      b.write('WEBP', 8, 'ascii');
      b.write('VP8X', 12, 'ascii');
      b.writeUInt32LE(10, 16);
      b[20] = flags;
      const wm1 = w - 1;
      const hm1 = h - 1;
      b[24] = wm1 & 0xff; b[25] = (wm1 >> 8) & 0xff; b[26] = (wm1 >> 16) & 0xff;
      b[27] = hm1 & 0xff; b[28] = (hm1 >> 8) & 0xff; b[29] = (hm1 >> 16) & 0xff;
      return b;
    };
    const animWebp = makeVp8x(0x02 | 0x10, 800, 600);
    const animPath = path.join(TMP, 'anim.webp');
    fs.writeFileSync(animPath, animWebp);
    fh = await open(animPath, 'r');
    try {
      const meta = await inspectImageMetaFromHandle(fh, 'webp', animWebp.length);
      assert.equal(meta.ok, true);
      assert.equal(meta.animated, true);
      assert.equal(isImageMetaSafeForThumb(meta), false);
    } finally {
      await fh.close();
    }

    const alphaWebp = makeVp8x(0x10, 1200, 800);
    const alphaWebpPath = path.join(TMP, 'alpha.webp');
    fs.writeFileSync(alphaWebpPath, alphaWebp);
    fh = await open(alphaWebpPath, 'r');
    try {
      const meta = await inspectImageMetaFromHandle(fh, 'webp', alphaWebp.length);
      assert.equal(meta.ok, true);
      assert.equal(meta.hasAlpha, true);
      assert.equal(meta.animated, false);
      assert.equal(isImageMetaSafeForThumb(meta), true);
    } finally {
      await fh.close();
    }

    // 4e. BMP 自顶向下负高度 Math.abs 防绕过
    const makeBmp = (w, hSigned) => {
      const b = Buffer.alloc(54);
      b.write('BM', 0, 'ascii');
      b.writeUInt32LE(54, 2);
      b.writeUInt32LE(40, 14);
      b.writeInt32LE(w, 18);
      b.writeInt32LE(hSigned, 22);
      return b;
    };
    const negBmp = makeBmp(1000, -20000);
    const negBmpPath = path.join(TMP, 'neg-bomb.bmp');
    fs.writeFileSync(negBmpPath, negBmp);
    fh = await open(negBmpPath, 'r');
    try {
      const meta = await inspectImageMetaFromHandle(fh, 'bmp', negBmp.length);
      assert.equal(meta.ok, true);
      assert.equal(meta.height, 20000);
      assert.equal(isImageMetaSafeForThumb(meta), false);
    } finally {
      await fh.close();
    }
  });

  await check('5. 跨平台缓存键、Windows PowerShell 5.1 安全规范与格式支持矩阵', () => {
    const st = { dev: 1n, ino: 2n, size: 100000n, mtimeNs: 999n };
    assert.equal(
      buildThumbCacheKey('C:\\Users\\Alice\\Pic.PNG', st, 640, 'win32'),
      buildThumbCacheKey('c:\\users\\alice\\pic.png', st, 640, 'win32'),
    );
    assert.notEqual(
      buildThumbCacheKey('/tmp/Pic.PNG', st, 640, 'darwin'),
      buildThumbCacheKey('/tmp/pic.png', st, 640, 'darwin'),
    );

    assert.equal(isThumbCandidateExt('svg', 'darwin'), false);
    assert.equal(isThumbCandidateExt('gif', 'darwin'), false);
    assert.equal(isThumbCandidateExt('avif', 'darwin'), false);
    assert.equal(isThumbCandidateExt('webp', 'darwin'), true);
    assert.equal(isThumbCandidateExt('webp', 'win32'), false);
    assert.equal(isThumbCandidateExt('png', 'win32'), true);
    assert.equal(isThumbCandidateExt('png', 'linux'), false);
    assert.equal(isThumbSourceSizeEligible(64 * 1024), false);
    assert.equal(isThumbSourceSizeEligible(64 * 1024 + 1), true);
    assert.equal(isThumbSourceSizeEligible(25 * 1024 * 1024 + 1), false);

    // 验证 Windows PowerShell 5.1 兼容与环境变量传参
    const winSpec = buildTranscodeSpawnSpec({
      inFile: 'C:\\Temp\\in.png',
      outFile: 'C:\\Temp\\out.jpg',
      effectiveEdge: 640,
      outputFormat: 'jpg',
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
    });
    assert.ok(winSpec.command.toLowerCase().endsWith('powershell.exe'));
    assert.ok(winSpec.args.includes('-NoProfile'));
    assert.ok(winSpec.args.includes('-NonInteractive'));
    assert.ok(winSpec.args.includes('-ExecutionPolicy'));
    assert.ok(winSpec.args.includes('Bypass'));
    assert.equal(winSpec.options.windowsHide, true);
    assert.equal(winSpec.options.env.CGUI_THUMB_IN, 'C:\\Temp\\in.png');
    assert.equal(winSpec.options.env.CGUI_THUMB_OUT, 'C:\\Temp\\out.jpg');
    assert.equal(winSpec.options.env.CGUI_THUMB_W, '640');
    assert.equal(winSpec.options.env.CGUI_THUMB_FMT, 'jpg');
    assert.equal(WINDOWS_GDI_THUMB_SCRIPT.includes('?.'), false, 'PowerShell 5.1 禁用 ?. 运算符');
    assert.equal(WINDOWS_GDI_THUMB_SCRIPT.includes('??'), false, 'PowerShell 5.1 禁用 ?? 运算符');
    assert.ok(WINDOWS_GDI_THUMB_SCRIPT.includes('0x0112'));
    assert.ok(WINDOWS_GDI_THUMB_SCRIPT.includes('RotateFlip'));
    assert.ok(WINDOWS_GDI_THUMB_SCRIPT.includes('if ($null -ne $img) { $img.Dispose() }'));
  });

  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
    await check('6. macOS sips 实测：标准 EXIF Orientation=6 物理烘焙纠偏+归位 ori=1、透明 PNG 与不透明 JPEG', async () => {
      await resetThumbnailServiceForTest();
      // 6a. 标准 EXIF Orientation=6 1200x800 JPEG
      const basePng = buildSyntheticPng(1200, 800, { colorType: 2, noisy: true });
      const tmpPng = path.join(TMP, 'ori-src.png');
      const tmpJpg = path.join(TMP, 'ori-base.jpg');
      fs.writeFileSync(tmpPng, basePng);
      execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '92', tmpPng, '--out', tmpJpg], { stdio: 'ignore' });
      const rawJpg = fs.readFileSync(tmpJpg);
      const exifJpg = Buffer.concat([rawJpg.subarray(0, 2), buildStandardExifApp1(6, { littleEndian: false }), rawJpg.subarray(2)]);
      const oriPath = path.join(TMP, 'ori6-valid.jpg');
      fs.writeFileSync(oriPath, exifJpg);
      assert.ok(exifJpg.length > 64 * 1024);

      const fhExif = await open(oriPath, 'r');
      try {
        const st = await fhExif.stat({ bigint: true });
        const res = await getOrCreateThumbnail({
          realPath: oriPath,
          fh: fhExif,
          stat: st,
          ext: 'jpg',
          totalSize: exifJpg.length,
          width: 640,
        });
        assert.equal(res.kind, 'thumb');
        assert.equal(res.format, 'jpg');
        assert.equal(res.contentType, 'image/jpeg');
        assert.ok(res.buffer.length < exifJpg.length);
        const info = parseJpegDimAndOrientation(res.buffer);
        assert.ok(info.width < info.height, `Orientation=6 纠偏后应为竖图，实际 ${info.width}x${info.height}`);
        assert.equal(info.orientation, 1, '物理烘焙后输出 EXIF Orientation 必须归位为 1 防浏览器双重旋转');
      } finally {
        await fhExif.close();
      }

      // 6b. 透明 RGBA PNG 保留 image/png 且保留 Alpha
      const alphaPng = buildSyntheticPng(1200, 900, { colorType: 6, noisy: true });
      const alphaPath = path.join(TMP, 'alpha-1200.png');
      fs.writeFileSync(alphaPath, alphaPng);
      const fhAlpha = await open(alphaPath, 'r');
      try {
        const st = await fhAlpha.stat({ bigint: true });
        const res = await getOrCreateThumbnail({
          realPath: alphaPath,
          fh: fhAlpha,
          stat: st,
          ext: 'png',
          totalSize: alphaPng.length,
          width: 640,
        });
        assert.equal(res.kind, 'thumb');
        assert.equal(res.format, 'png');
        assert.equal(res.contentType, 'image/png');
        assert.ok(res.etag.endsWith('-t640q78-png"'));
      } finally {
        await fhAlpha.close();
      }
    });
  }

  await check('7. resetJpegExifOrientationToNormal 归位大小端 APP1 Orientation=1', () => {
    for (const le of [false, true]) {
      const jpg = Buffer.concat([Buffer.from([0xff, 0xd8]), buildStandardExifApp1(6, { littleEndian: le }), Buffer.from([0xff, 0xd9])]);
      assert.equal(parseJpegDimAndOrientation(jpg).orientation, 6);
      resetJpegExifOrientationToNormal(jpg);
      assert.equal(parseJpegDimAndOrientation(jpg).orientation, 1);
    }
  });

  await check('8. 并发槽位(2+4)、single-flight、瞬时降级不入 LRU、确定性负缓存与停机清理', async () => {
    await resetThumbnailServiceForTest();
    const imgBuf = buildSyntheticPng(400, 300, { colorType: 2, noisy: true });
    assert.ok(imgBuf.length > 64 * 1024);

    // 8a. 转码结果 >= 原图 -> 写确定性轻量负缓存(0 bytes)，且 fh 仍可从偏移 0 完整读回原图
    const pBigger = path.join(TMP, 'bigger-out.png');
    fs.writeFileSync(pBigger, imgBuf);
    const fhBigger = await open(pBigger, 'r');
    try {
      const st = await fhBigger.stat({ bigint: true });
      const res = await getOrCreateThumbnail({
        realPath: pBigger,
        fh: fhBigger,
        stat: st,
        ext: 'png',
        totalSize: imgBuf.length,
        width: 640,
        platform: 'darwin',
        transcodeFn: async ({ outFile }) => {
          // 写出合法 JPEG 魔数但比原图更大
          const larger = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(imgBuf.length + 128, 0xaa)]);
          fs.writeFileSync(outFile, larger);
          return { ok: true };
        },
      });
      assert.equal(res.kind, 'original');
      const negHit = peekThumbnailCache(pBigger, st, 640, { platform: 'darwin' });
      assert.equal(negHit?.fallbackOriginal, true);
      assert.equal(getThumbnailRuntimeStats().cacheBytes, 0);
      // 确认调用方持有的 fh 未关闭且能从 0 完整读取全部原图字节
      const chunks = [];
      for await (const ch of fhBigger.createReadStream({ start: 0, end: imgBuf.length - 1, autoClose: false })) {
        chunks.push(ch);
      }
      assert.equal(Buffer.concat(chunks).equals(imgBuf), true);
    } finally {
      await fhBigger.close();
    }

    // 8b. single-flight 与瞬时满载不入 LRU
    const releases = [];
    const files = [];
    const handles = [];
    try {
      for (let i = 0; i < 7; i += 1) {
        const fp = path.join(TMP, `conc-${i}.png`);
        fs.writeFileSync(fp, imgBuf);
        files.push(fp);
        handles.push(await open(fp, 'r'));
      }
      const fakeSmallJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048, 0x55)]);
      let invokeCount = 0;
      const slowTranscode = async ({ outFile }) => {
        invokeCount += 1;
        await new Promise((r) => releases.push(r));
        fs.writeFileSync(outFile, fakeSmallJpg);
        return { ok: true };
      };

      // 同时发 6 个不同文件占满 2 并发 + 4 排队，并给第 0 个再发 1 个并发同 key (single-flight)
      const jobs = [];
      for (let i = 0; i < 6; i += 1) {
        const st = await handles[i].stat({ bigint: true });
        jobs.push(getOrCreateThumbnail({
          realPath: files[i],
          fh: handles[i],
          stat: st,
          ext: 'png',
          totalSize: imgBuf.length,
          width: 640,
          platform: 'darwin',
          transcodeFn: slowTranscode,
        }));
      }
      const st0 = await handles[0].stat({ bigint: true });
      const dupJob = getOrCreateThumbnail({
        realPath: files[0],
        fh: handles[0],
        stat: st0,
        ext: 'png',
        totalSize: imgBuf.length,
        width: 640,
        platform: 'darwin',
        transcodeFn: slowTranscode,
      });

      // 等 2 个活跃任务进入 transcodeFn、4 个进入等待队列
      for (let spin = 0; spin < 40 && getThumbnailRuntimeStats().queuedJobs < 4; spin += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(getThumbnailRuntimeStats().activeJobs, 2);
      assert.equal(getThumbnailRuntimeStats().queuedJobs, 4);

      // 第 7 个不同文件触发瞬时队列满载 -> 回退 original 且绝不写入 LRU
      const st6 = await handles[6].stat({ bigint: true });
      const overflowRes = await getOrCreateThumbnail({
        realPath: files[6],
        fh: handles[6],
        stat: st6,
        ext: 'png',
        totalSize: imgBuf.length,
        width: 640,
        platform: 'darwin',
        transcodeFn: slowTranscode,
      });
      assert.equal(overflowRes.kind, 'original');
      assert.equal(overflowRes.transient, true);
      assert.equal(peekThumbnailCache(files[6], st6, 640, { platform: 'darwin' }), null, '瞬时满载绝不能写入 LRU');

      // 逐个释放全部 6 个在途任务
      const flushAll = setInterval(() => {
        while (releases.length > 0) releases.shift()();
      }, 5);
      const settled = await Promise.all([...jobs, dupJob]);
      clearInterval(flushAll);
      assert.equal(invokeCount, 6, 'single-flight 应合并第 0 个文件的重复并发转码');
      assert.ok(settled.every((r) => r.kind === 'thumb'));

      // 8c. 停机清理删除随机临时目录并阻断后续新任务
      const tempDirBefore = getThumbnailRuntimeStats().tempDir;
      assert.ok(tempDirBefore && fs.existsSync(tempDirBefore));
      await shutdownThumbnailService();
      assert.equal(fs.existsSync(tempDirBefore), false, 'shutdown 后临时目录必须清理完毕');
      assert.equal(getThumbnailRuntimeStats().shuttingDown, true);
    } finally {
      for (const h of handles) await h.close().catch(() => {});
      await resetThumbnailServiceForTest();
    }
  });

  await check('9. 前端 chatInlineMedia 远程缩略图 URL 拼装与剥离纯函数', () => {
    assert.equal(REMOTE_BUBBLE_THUMB_WIDTH, 640);
    for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'bmp']) {
      assert.equal(isThumbnailableImagePath(`/ws/a.${ext}`), true);
    }
    for (const ext of ['svg', 'gif', 'avif', 'mp4', 'mp3', 'txt']) {
      assert.equal(isThumbnailableImagePath(`/ws/a.${ext}`), false);
    }
    const base = '/api/files/inline-media?path=%2Fws%2Fa.png&within=%2Fws&_v=etag1';
    const thumb = appendInlineMediaThumbParams(base, 640);
    assert.equal(thumb, '/api/files/inline-media?path=%2Fws%2Fa.png&within=%2Fws&_v=etag1&thumb=1&w=640');
    assert.equal(appendInlineMediaThumbParams(thumb, 320), '/api/files/inline-media?path=%2Fws%2Fa.png&within=%2Fws&_v=etag1&thumb=1&w=320');
    assert.equal(stripInlineMediaThumbParams(thumb), base);
    // 外部非同源媒体 URL 不追加 thumb
    assert.equal(appendInlineMediaThumbParams('https://example.com/a.png', 640), 'https://example.com/a.png');
  });

  await check('10. [重要-1] 删除 thumbTempDir 时外部 fh 保持打开且临时目录自动重建自愈', async () => {
    await resetThumbnailServiceForTest();
    const imgBuf = buildSyntheticPng(400, 300, { colorType: 2, noisy: true });
    assert.ok(imgBuf.length > 64 * 1024);
    const fakeSmallJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048, 0x66)]);

    const p1 = path.join(TMP, 'heal-1.png');
    const p2 = path.join(TMP, 'heal-2.png');
    const p3 = path.join(TMP, 'heal-3.png');
    fs.writeFileSync(p1, imgBuf);
    fs.writeFileSync(p2, imgBuf);
    fs.writeFileSync(p3, imgBuf);

    // 10a. 先建出第一个 thumbTempDir
    const fh1 = await open(p1, 'r');
    let dir1 = null;
    try {
      const st1 = await fh1.stat({ bigint: true });
      const r1 = await getOrCreateThumbnail({
        realPath: p1,
        fh: fh1,
        stat: st1,
        ext: 'png',
        totalSize: imgBuf.length,
        width: 640,
        platform: 'darwin',
        transcodeFn: async ({ outFile }) => {
          fs.writeFileSync(outFile, fakeSmallJpg);
          return { ok: true };
        },
      });
      assert.equal(r1.kind, 'thumb');
      dir1 = getThumbnailRuntimeStats().tempDir;
      assert.ok(dir1 && fs.existsSync(dir1));
    } finally {
      await fh1.close();
    }

    // 10b. 模拟系统 tmp_cleaner 删除 dir1：新任务遇 ENOENT 自动清零并重建新目录，且外部 fh 完好
    fs.rmSync(dir1, { recursive: true, force: true });
    assert.equal(fs.existsSync(dir1), false);

    const fh2 = await open(p2, 'r');
    try {
      const st2 = await fh2.stat({ bigint: true });
      const r2 = await getOrCreateThumbnail({
        realPath: p2,
        fh: fh2,
        stat: st2,
        ext: 'png',
        totalSize: imgBuf.length,
        width: 640,
        platform: 'darwin',
        transcodeFn: async ({ outFile }) => {
          fs.writeFileSync(outFile, fakeSmallJpg);
          return { ok: true };
        },
      });
      assert.equal(r2.kind, 'thumb', '删除 thumbTempDir 后应立即自愈重建并生成缩略图');
      const dir2 = getThumbnailRuntimeStats().tempDir;
      assert.ok(dir2 && dir2 !== dir1 && fs.existsSync(dir2), '应重建新的有效临时目录');
      assert.ok(fh2.fd >= 0, '外部 fh2 必须保持打开状态');
      const chunks2 = [];
      for await (const ch of fh2.createReadStream({ start: 0, end: imgBuf.length - 1, autoClose: false })) {
        chunks2.push(ch);
      }
      assert.equal(Buffer.concat(chunks2).equals(imgBuf), true, '外部 fh2 须仍能完整读取原图全部字节');
    } finally {
      await fh2.close();
    }

    // 10c. 即使拷贝/转码异常回退 original（例如目标目录不可写或转码抛错），外部 fh 仍严禁被关闭
    const fh3 = await open(p3, 'r');
    const dir2Now = getThumbnailRuntimeStats().tempDir;
    try {
      if (process.platform !== 'win32' && dir2Now) {
        fs.chmodSync(dir2Now, 0o500); // 触发 inFile 打开 EACCES 拷贝异常
      }
      const st3 = await fh3.stat({ bigint: true });
      const r3 = await getOrCreateThumbnail({
        realPath: p3,
        fh: fh3,
        stat: st3,
        ext: 'png',
        totalSize: imgBuf.length,
        width: 640,
        platform: 'darwin',
        transcodeFn: async () => {
          throw new Error('simulated_copy_or_transcode_fail');
        },
      });
      assert.equal(r3.kind, 'original');
      assert.equal(r3.transient, true);
      assert.ok(fh3.fd >= 0, '拷贝异常时绝不能关闭外部 fh');
      const chunks3 = [];
      for await (const ch of fh3.createReadStream({ start: 0, end: imgBuf.length - 1, autoClose: false })) {
        chunks3.push(ch);
      }
      assert.equal(Buffer.concat(chunks3).equals(imgBuf), true, '异常回退后路由须仍能经原 fh 完整流回原图');
    } finally {
      if (process.platform !== 'win32' && dir2Now && fs.existsSync(dir2Now)) {
        fs.chmodSync(dir2Now, 0o700);
      }
      await fh3.close();
      await resetThumbnailServiceForTest();
    }
  });

  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
    await check('11. [重要-2] macOS sips 四象限非对称色块全覆盖 EXIF Orientation 2..8 像素验证', async () => {
      await resetThumbnailServiceForTest();
      // 构造 800x500 四象限色块图（TL=红 R、TR=绿 G、BL=蓝 B、BR=黄 Y，混少量细噪保证 JPEG > 64KiB）
      const W = 800;
      const H = 500;
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(W, 0);
      ihdr.writeUInt32BE(H, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const stride = 1 + W * 3;
      const raw = Buffer.alloc(stride * H);
      let seed = 0x2468ace1;
      for (let y = 0; y < H; y += 1) {
        const rowOff = y * stride;
        raw[rowOff] = 0;
        const top = y < H / 2;
        for (let x = 0; x < W; x += 1) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          const jitter = (seed >>> 27) & 0x1f; // 0..31 细噪保证 JPEG > 64KiB 同时色块明确可辨
          const left = x < W / 2;
          const p = rowOff + 1 + x * 3;
          if (top && left) {
            raw[p] = 255 - jitter; raw[p + 1] = jitter; raw[p + 2] = jitter; // R
          } else if (top && !left) {
            raw[p] = jitter; raw[p + 1] = 255 - jitter; raw[p + 2] = jitter; // G
          } else if (!top && left) {
            raw[p] = jitter; raw[p + 1] = jitter; raw[p + 2] = 255 - jitter; // B
          } else {
            raw[p] = 255 - jitter; raw[p + 1] = 255 - jitter; raw[p + 2] = jitter; // Y
          }
        }
      }
      const quadPng = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })), pngChunk('IEND', Buffer.alloc(0))]);
      const quadPngPath = path.join(TMP, 'quad-src.png');
      const quadBaseJpgPath = path.join(TMP, 'quad-base.jpg');
      fs.writeFileSync(quadPngPath, quadPng);
      execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', quadPngPath, '--out', quadBaseJpgPath], { stdio: 'ignore' });
      const baseJpg = fs.readFileSync(quadBaseJpgPath);
      assert.ok(baseJpg.length > 64 * 1024, `四象限基准 JPEG 应 > 64KiB，实际=${baseJpg.length}`);

      const classifyColor = (r, g, b) => {
        if (r > 170 && g < 90 && b < 90) return 'R';
        if (r < 90 && g > 170 && b < 90) return 'G';
        if (r < 90 && g < 90 && b > 170) return 'B';
        if (r > 170 && g > 170 && b < 90) return 'Y';
        return `(${r},${g},${b})`;
      };

      const readCornersFromJpeg = (jpgBuf, tag) => {
        const tmpIn = path.join(TMP, `decode-${tag}.jpg`);
        const tmpBmp = path.join(TMP, `decode-${tag}.bmp`);
        fs.writeFileSync(tmpIn, jpgBuf);
        execFileSync('/usr/bin/sips', ['-s', 'format', 'bmp', tmpIn, '--out', tmpBmp], { stdio: 'ignore' });
        const b = fs.readFileSync(tmpBmp);
        const dataOff = b.readUInt32LE(10);
        const bw = b.readInt32LE(18);
        const bhSigned = b.readInt32LE(22);
        const bh = Math.abs(bhSigned);
        const topDown = bhSigned < 0;
        const bpp = b.readUInt16LE(28) / 8;
        const bmpStride = Math.ceil((bw * bpp) / 4) * 4;
        const px = (x, y) => {
          const row = topDown ? y : (bh - 1 - y);
          const off = dataOff + row * bmpStride + x * bpp;
          return classifyColor(b[off + 2], b[off + 1], b[off]);
        };
        const mx = Math.floor(bw / 4);
        const my = Math.floor(bh / 4);
        return {
          w: bw,
          h: bh,
          TL: px(mx, my),
          TR: px(bw - 1 - mx, my),
          BL: px(mx, bh - 1 - my),
          BR: px(bw - 1 - mx, bh - 1 - my),
        };
      };

      // EXIF 2.32 规范对应的四角期望颜色（原始 TL=R, TR=G, BL=B, BR=Y）
      const expectedByOri = {
        2: { portrait: false, TL: 'G', TR: 'R', BL: 'Y', BR: 'B' },
        3: { portrait: false, TL: 'Y', TR: 'B', BL: 'G', BR: 'R' },
        4: { portrait: false, TL: 'B', TR: 'Y', BL: 'R', BR: 'G' },
        5: { portrait: true,  TL: 'R', TR: 'B', BL: 'G', BR: 'Y' },
        6: { portrait: true,  TL: 'B', TR: 'R', BL: 'Y', BR: 'G' },
        7: { portrait: true,  TL: 'Y', TR: 'G', BL: 'B', BR: 'R' },
        8: { portrait: true,  TL: 'G', TR: 'Y', BL: 'R', BR: 'B' },
      };

      for (const [oriStr, exp] of Object.entries(expectedByOri)) {
        const ori = Number(oriStr);
        const withExif = Buffer.concat([
          baseJpg.subarray(0, 2),
          buildStandardExifApp1(ori, { littleEndian: ori % 2 === 1 }),
          baseJpg.subarray(2),
        ]);
        const fp = path.join(TMP, `quad-ori-${ori}.jpg`);
        fs.writeFileSync(fp, withExif);
        const fh = await open(fp, 'r');
        try {
          const st = await fh.stat({ bigint: true });
          const res = await getOrCreateThumbnail({
            realPath: fp,
            fh,
            stat: st,
            ext: 'jpg',
            totalSize: withExif.length,
            width: 320,
          });
          assert.equal(res.kind, 'thumb', `ori=${ori} 必须成功产出缩略图`);
          const jInfo = parseJpegDimAndOrientation(res.buffer);
          assert.equal(jInfo.orientation, 1, `ori=${ori} 烘焙后 EXIF Orientation 必须归位为 1`);
          const corners = readCornersFromJpeg(res.buffer, `ori${ori}`);
          if (exp.portrait) {
            assert.ok(corners.w < corners.h, `ori=${ori} 纠偏后应为竖图，实际 ${corners.w}x${corners.h}`);
          } else {
            assert.ok(corners.w > corners.h, `ori=${ori} 纠偏后应为横图，实际 ${corners.w}x${corners.h}`);
          }
          assert.deepEqual(
            { TL: corners.TL, TR: corners.TR, BL: corners.BL, BR: corners.BR },
            { TL: exp.TL, TR: exp.TR, BL: exp.BL, BR: exp.BR },
            `ori=${ori} 四象限像素不符，实际=${JSON.stringify(corners)}`,
          );
        } finally {
          await fh.close();
        }
      }
      await resetThumbnailServiceForTest();
    });
  }

  await check('12. [顺带加固-1] inspectJpegFromHandle 连续 >=64B 0xFF 填充不失步且 200KiB 全 0xFF 封顶 syscall', async () => {
    const sof0 = Buffer.alloc(11);
    sof0[0] = 0xff; sof0[1] = 0xc0; sof0.writeUInt16BE(9, 2); sof0[4] = 8;
    sof0.writeUInt16BE(720, 5); // height
    sof0.writeUInt16BE(1280, 7); // width

    // 12a. 恰好 64 字节和 130 字节连续 0xFF 填充后紧接 0xC0 均须精准解析不失步
    for (const padCount of [64, 130]) {
      const jpg = Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        Buffer.alloc(padCount, 0xff),
        sof0.subarray(1), // 紧接在连续 0xFF 之后的 0xC0...
        Buffer.from([0xff, 0xd9]),
      ]);
      const fp = path.join(TMP, `ff-pad-${padCount}.jpg`);
      fs.writeFileSync(fp, jpg);
      const fh = await open(fp, 'r');
      try {
        const meta = await inspectImageMetaFromHandle(fh, 'jpg', jpg.length);
        assert.equal(meta.ok, true, `${padCount}B 连续 0xFF 后接 SOF0 不得失步，实际=${JSON.stringify(meta)}`);
        assert.equal(meta.width, 1280);
        assert.equal(meta.height, 720);
      } finally {
        await fh.close();
      }
    }

    // 12b. 200 KiB 全 0xFF 畸形 JPEG 必须受 segments 上限封顶，防止数万次 syscall 放大
    const ffFlood = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(200 * 1024, 0xff)]);
    const floodPath = path.join(TMP, 'ff-flood.jpg');
    fs.writeFileSync(floodPath, ffFlood);
    const rawFh = await open(floodPath, 'r');
    let readCalls = 0;
    const countingFh = {
      read: (...args) => {
        readCalls += 1;
        return rawFh.read(...args);
      },
    };
    try {
      const meta = await inspectImageMetaFromHandle(countingFh, 'jpg', ffFlood.length);
      assert.equal(meta.ok, false);
      assert.equal(meta.reason, 'jpeg_scan_limit');
      assert.ok(readCalls <= 130, `200KiB 全 0xFF 读取次数须受 segments 上限封顶，实际=${readCalls}`);
    } finally {
      await rawFh.close();
    }
  });

  await check('13. [顺带加固-2] 瞬时 read_error 绝不写入 LRU 负缓存，恢复后可正常生成缩略图', async () => {
    await resetThumbnailServiceForTest();
    const imgBuf = buildSyntheticPng(400, 300, { colorType: 2, noisy: true });
    const fp = path.join(TMP, 'transient-read-err.png');
    fs.writeFileSync(fp, imgBuf);
    const fakeSmallJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048, 0x77)]);

    const realFh = await open(fp, 'r');
    try {
      const st = await realFh.stat({ bigint: true });
      const flakyFh = {
        read: async () => {
          const e = new Error('transient EIO');
          e.code = 'EIO';
          throw e;
        },
      };
      const rErr = await getOrCreateThumbnail({
        realPath: fp,
        fh: flakyFh,
        stat: st,
        ext: 'png',
        totalSize: imgBuf.length,
        width: 640,
        platform: 'darwin',
        transcodeFn: async ({ outFile }) => {
          fs.writeFileSync(outFile, fakeSmallJpg);
          return { ok: true };
        },
      });
      assert.equal(rErr.kind, 'original');
      assert.equal(rErr.transient, true);
      assert.equal(peekThumbnailCache(fp, st, 640, { platform: 'darwin' }), null, '瞬时 read_error 绝不能写入 LRU 负缓存');

      // 恢复正常 fh 后重试应立即生成缩略图
      const rOk = await getOrCreateThumbnail({
        realPath: fp,
        fh: realFh,
        stat: st,
        ext: 'png',
        totalSize: imgBuf.length,
        width: 640,
        platform: 'darwin',
        transcodeFn: async ({ outFile }) => {
          fs.writeFileSync(outFile, fakeSmallJpg);
          return { ok: true };
        },
      });
      assert.equal(rOk.kind, 'thumb');
    } finally {
      await realFh.close();
      await resetThumbnailServiceForTest();
    }
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\ncheck-r398-m4-media-thumbs: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
