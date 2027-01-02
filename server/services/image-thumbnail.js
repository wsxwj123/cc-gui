// r398 M4: 跨平台零依赖按需图片缩略图服务。
// - 基于已验证 fh 按段跳读解析 JPEG(SOF0-SOF3)/PNG(IHDR+tRNS)/WebP(含动画直通)/BMP(Math.abs 负高防护)，
//   严格拦截单边 > 16384 或总像素 > 25MP 的解压炸弹；
// - SVG、GIF、AVIF、动画 WebP、<=64 KiB、>25 MiB 与转码未变小全部确定性回退原图；
// - macOS 使用 /usr/bin/sips（透明 PNG/WebP 保留 PNG Alpha，不透明转 JPEG q78，物理烘焙 EXIF 2..8 并归位 ori=1）；
// - Windows 使用 powershellExePath + PowerShell 5.1 兼容 GDI+ 脚本（环境变量传参、EXIF 0x0112 RotateFlip、
//   显式 Dispose 防 EBUSY、超时异步 taskkillExePath 杀树）；
// - mkdtemp 随机 0700 临时目录（ENOENT 自动重建）+ 显式 fh.read 分块拷贝 0600 文件（不销毁外部 fh）+ shutdown 清理；
// - 2 并发 / 4 排队、128 条 / 32 MiB 内存 LRU（确定性回退写轻量负缓存，瞬时满载/超时/读异常绝不入 LRU）。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, mkdtemp, open, readFile, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildScopedMediaEtag } from '../utils/byte-range.js';
import { registerShutdownTask } from '../utils/shutdown.js';
import { powershellExePath, taskkillExePath } from '../utils/win-cmd.js';

export const ALLOWED_THUMB_WIDTHS = Object.freeze(new Set([320, 640, 960, 1280]));
export const ALLOWED_THUMB_WIDTH_STRINGS = Object.freeze(new Set(['320', '640', '960', '1280']));
export const DEFAULT_THUMB_WIDTH = 640;
export const THUMB_JPEG_QUALITY = 78;

export const MIN_THUMB_SOURCE_BYTES = 64 * 1024;          // <= 64 KiB 直接返回原图
export const MAX_THUMB_SOURCE_BYTES = 25 * 1024 * 1024;   // > 25 MiB 直接返回原图
export const MAX_IMAGE_SIDE = 16384;                      // 单边最大像素
export const MAX_IMAGE_PIXELS = 25_000_000;               // 总像素最大 25MP

export const THUMB_CACHE_MAX_ENTRIES = 128;
export const THUMB_CACHE_MAX_BYTES = 32 * 1024 * 1024;    // 32 MiB
export const THUMB_MAX_CONCURRENCY = 2;
export const THUMB_MAX_QUEUE = 4;
export const THUMB_TIMEOUT_DARWIN_MS = 4000;
export const THUMB_TIMEOUT_WIN32_MS = 5000;

const HEADER_SCAN_MAX_OFFSET = 2 * 1024 * 1024;           // 按段跳读最大偏移 2 MiB
const JPEG_MAX_SEGMENTS = 128;
const PNG_MAX_CHUNKS = 64;
const MACOS_SIPS_BIN = '/usr/bin/sips';

const DARWIN_THUMB_EXTS = Object.freeze(new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp']));
const WIN32_THUMB_EXTS = Object.freeze(new Set(['png', 'jpg', 'jpeg', 'bmp']));

// Windows PowerShell 5.1 严格兼容（禁用 PS 7+ `?.` / `??`），所有路径与参数通过环境变量传入
export const WINDOWS_GDI_THUMB_SCRIPT = [
  '[Console]::OutputEncoding = $OutputEncoding = [System.Text.Encoding]::UTF8',
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Drawing',
  '$inPath = $env:CGUI_THUMB_IN',
  '$outPath = $env:CGUI_THUMB_OUT',
  '$maxEdge = [int]$env:CGUI_THUMB_W',
  '$fmt = $env:CGUI_THUMB_FMT',
  '$quality = [long]$env:CGUI_THUMB_Q',
  '$img = $null',
  '$bmp = $null',
  '$g = $null',
  '$encParams = $null',
  '$ep = $null',
  'try {',
  '  $img = [System.Drawing.Image]::FromFile($inPath)',
  '  if ($null -ne $img.PropertyIdList -and ($img.PropertyIdList -contains 0x0112)) {',
  '    $prop = $img.GetPropertyItem(0x0112)',
  '    if ($null -ne $prop -and $null -ne $prop.Value -and $prop.Value.Length -ge 2) {',
  '      $ori = [System.BitConverter]::ToUInt16($prop.Value, 0)',
  '      switch ($ori) {',
  '        2 { $img.RotateFlip([System.Drawing.RotateFlipType]::RotateNoneFlipX) }',
  '        3 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipNone) }',
  '        4 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipX) }',
  '        5 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipX) }',
  '        6 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone) }',
  '        7 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipX) }',
  '        8 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipNone) }',
  '      }',
  '    }',
  '  }',
  '  $srcW = $img.Width',
  '  $srcH = $img.Height',
  '  $maxSrc = [Math]::Max($srcW, $srcH)',
  "  if ($maxSrc -le 0) { throw 'invalid dimensions' }",
  '  $scale = if ($maxSrc -gt $maxEdge) { $maxEdge / [double]$maxSrc } else { 1.0 }',
  '  $dstW = [Math]::Max(1, [int][Math]::Round($srcW * $scale))',
  '  $dstH = [Math]::Max(1, [int][Math]::Round($srcH * $scale))',
  "  $pixFmt = if ($fmt -eq 'png') { [System.Drawing.Imaging.PixelFormat]::Format32bppArgb } else { [System.Drawing.Imaging.PixelFormat]::Format24bppRgb }",
  '  $bmp = New-Object System.Drawing.Bitmap($dstW, $dstH, $pixFmt)',
  '  $g = [System.Drawing.Graphics]::FromImage($bmp)',
  '  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality',
  '  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
  '  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
  '  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
  "  if ($fmt -eq 'png') {",
  '    $g.Clear([System.Drawing.Color]::Transparent)',
  '  } else {',
  '    $g.Clear([System.Drawing.Color]::White)',
  '  }',
  '  $g.DrawImage($img, 0, 0, $dstW, $dstH)',
  "  if ($fmt -eq 'png') {",
  '    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)',
  '  } else {',
  "    $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1",
  "    if ($null -eq $jpegCodec) { throw 'jpeg codec not found' }",
  '    $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)',
  '    $ep = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)',
  '    $encParams.Param[0] = $ep',
  '    $bmp.Save($outPath, $jpegCodec, $encParams)',
  '  }',
  '} finally {',
  '  if ($null -ne $ep) { $ep.Dispose() }',
  '  if ($null -ne $encParams) { $encParams.Dispose() }',
  '  if ($null -ne $g) { $g.Dispose() }',
  '  if ($null -ne $bmp) { $bmp.Dispose() }',
  '  if ($null -ne $img) { $img.Dispose() }',
  '}',
].join('\n');

// ── 参数校验与平台支持判定 ───────────────────────────────────────────────────

/**
 * 严格解析与校验 `thumb` / `w` 查询参数：
 * - `thumb` 仅接受单值 `"1"`（省略表示原图）；
 * - `w` 仅接受单值 `"320" | "640" | "960" | "1280"`，未带 `thumb=1` 单独传 `w` 判非法；
 * - 拦截重复键、空值、数组、对象与嵌套键。
 */
export function parseThumbQueryParams(req) {
  const rawUrl = typeof req?.originalUrl === 'string'
    ? req.originalUrl
    : (typeof req?.url === 'string' ? req.url : '');
  const query = req?.query && typeof req.query === 'object' ? req.query : {};

  // 先在原始 query 串检查 thumb / w 是否重复或以裸键/编码键变体重复出现
  const qIdx = rawUrl.indexOf('?');
  if (qIdx >= 0) {
    const hashIdx = rawUrl.indexOf('#', qIdx + 1);
    const rawQuery = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
    if (rawQuery) {
      let thumbCount = 0;
      let wCount = 0;
      for (const seg of rawQuery.split('&')) {
        if (!seg) continue;
        const eqIdx = seg.indexOf('=');
        const rawKey = eqIdx >= 0 ? seg.slice(0, eqIdx) : seg;
        let decKey = rawKey;
        if (rawKey.includes('%')) {
          try { decKey = decodeURIComponent(rawKey); } catch { decKey = rawKey; }
        }
        if (decKey === 'thumb' || decKey.startsWith('thumb[')) {
          thumbCount += 1;
          if (eqIdx < 0 || decKey !== 'thumb') {
            return { ok: false, error: 'thumb 参数格式非法，仅支持 thumb=1' };
          }
        } else if (decKey === 'w' || decKey.startsWith('w[')) {
          wCount += 1;
          if (eqIdx < 0 || decKey !== 'w') {
            return { ok: false, error: 'w 参数格式非法，仅支持 320、640、960、1280' };
          }
        }
      }
      if (thumbCount > 1) {
        return { ok: false, error: '不允许重复传入 thumb 参数' };
      }
      if (wCount > 1) {
        return { ok: false, error: '不允许重复传入 w 参数' };
      }
    }
  }

  const hasThumb = Object.prototype.hasOwnProperty.call(query, 'thumb');
  const hasW = Object.prototype.hasOwnProperty.call(query, 'w');

  if (!hasThumb && !hasW) {
    return { ok: true, requested: false, width: null };
  }
  if (!hasThumb && hasW) {
    return { ok: false, error: '未指定 thumb=1 时不允许单独传入 w 参数' };
  }

  const rawThumb = query.thumb;
  if (typeof rawThumb !== 'string' || rawThumb !== '1') {
    return { ok: false, error: 'thumb 参数仅支持取值 1' };
  }

  if (!hasW) {
    return { ok: true, requested: true, width: DEFAULT_THUMB_WIDTH };
  }

  const rawW = query.w;
  if (typeof rawW !== 'string' || !ALLOWED_THUMB_WIDTH_STRINGS.has(rawW)) {
    return { ok: false, error: 'w 参数仅支持 320、640、960、1280' };
  }

  return { ok: true, requested: true, width: Number(rawW) };
}

export function isThumbCandidateExt(ext, platform = process.platform) {
  const e = String(ext || '').toLowerCase();
  if (!e || e === 'svg' || e === 'gif' || e === 'avif') return false;
  if (platform === 'darwin') return DARWIN_THUMB_EXTS.has(e);
  if (platform === 'win32') return WIN32_THUMB_EXTS.has(e);
  return false;
}

export function isThumbSourceSizeEligible(totalSize) {
  return Number.isSafeInteger(totalSize)
    && totalSize > MIN_THUMB_SOURCE_BYTES
    && totalSize <= MAX_THUMB_SOURCE_BYTES;
}

export function buildThumbCacheKey(realPath, stBig, width, platform = process.platform) {
  const normRealPath = platform === 'win32'
    ? String(realPath || '').toLowerCase()
    : String(realPath || '');
  const dev = typeof stBig?.dev === 'bigint' ? stBig.dev.toString() : String(stBig?.dev ?? 0);
  const ino = typeof stBig?.ino === 'bigint' ? stBig.ino.toString() : String(stBig?.ino ?? 0);
  const size = typeof stBig?.size === 'bigint' ? stBig.size.toString() : String(stBig?.size ?? 0);
  const mtimeNs = typeof stBig?.mtimeNs === 'bigint'
    ? stBig.mtimeNs.toString()
    : String(Math.round(Number(stBig?.mtimeMs || 0) * 1_000_000));
  return `${normRealPath}\0${dev}:${ino}:${size}:${mtimeNs}:${width}`;
}

// ── 基于 fh 的按段跳读图片尺寸 / Alpha / 动画解析（防解压炸弹，零整文件读入） ──────

async function readRangeFromHandle(fh, offset, length, totalSize) {
  if (offset < 0 || length <= 0 || offset >= totalSize) return null;
  const want = Math.min(length, totalSize - offset);
  if (want <= 0) return null;
  const buf = Buffer.allocUnsafe(want);
  let got = 0;
  while (got < want) {
    const { bytesRead } = await fh.read(buf, got, want - got, offset + got);
    if (bytesRead <= 0) break;
    got += bytesRead;
  }
  return got === want ? buf : buf.subarray(0, got);
}

function parseExifOrientationFromApp1(app1Payload) {
  if (!Buffer.isBuffer(app1Payload) || app1Payload.length < 14) return 1;
  if (app1Payload.subarray(0, 6).toString('ascii') !== 'Exif\0\0') return 1;
  const tiff = app1Payload.subarray(6);
  if (tiff.length < 8) return 1;
  const byteOrder = tiff.subarray(0, 2).toString('ascii');
  if (byteOrder !== 'II' && byteOrder !== 'MM') return 1;
  const le = byteOrder === 'II';
  const r16 = (off) => (le ? tiff.readUInt16LE(off) : tiff.readUInt16BE(off));
  const r32 = (off) => (le ? tiff.readUInt32LE(off) : tiff.readUInt32BE(off));
  if (r16(2) !== 42) return 1;
  const ifdOff = r32(4);
  if (ifdOff < 8 || ifdOff + 2 > tiff.length) return 1;
  const count = Math.min(r16(ifdOff), 256);
  for (let i = 0; i < count; i += 1) {
    const ent = ifdOff + 2 + i * 12;
    if (ent + 12 > tiff.length) break;
    const tag = r16(ent);
    const type = r16(ent + 2);
    const valCount = r32(ent + 4);
    if (tag === 0x0112 && type === 3 && valCount === 1) {
      const ori = r16(ent + 8);
      if (ori >= 1 && ori <= 8) return ori;
    }
  }
  return 1;
}

/**
 * 物理烘焙 EXIF 旋转后，将输出 JPEG 中残留的 APP1 Orientation(0x0112) 归位为 1，
 * 避免浏览器对已旋转像素再次按 EXIF 旋转导致方向翻转。
 */
export function resetJpegExifOrientationToNormal(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return buf;
  let pos = 2;
  let segments = 0;
  while (pos + 2 <= buf.length && segments < JPEG_MAX_SEGMENTS) {
    if (buf[pos] !== 0xff) break;
    while (pos < buf.length && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.length) break;
    const marker = buf[pos];
    pos += 1;
    if (marker === 0x00 || marker === 0xd9 || marker === 0xda) break;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xd8) {
      segments += 1;
      continue;
    }
    if (pos + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) break;
    segments += 1;
    if (marker === 0xe1 && segLen >= 16) {
      const payload = buf.subarray(pos + 2, pos + segLen);
      if (payload.subarray(0, 6).toString('ascii') === 'Exif\0\0') {
        const tiff = payload.subarray(6);
        const byteOrder = tiff.subarray(0, 2).toString('ascii');
        if (tiff.length >= 8 && (byteOrder === 'II' || byteOrder === 'MM')) {
          const le = byteOrder === 'II';
          const r16 = (off) => (le ? tiff.readUInt16LE(off) : tiff.readUInt16BE(off));
          const r32 = (off) => (le ? tiff.readUInt32LE(off) : tiff.readUInt32BE(off));
          const w16 = (off, val) => (le ? tiff.writeUInt16LE(val, off) : tiff.writeUInt16BE(val, off));
          if (r16(2) === 42) {
            const ifdOff = r32(4);
            if (ifdOff >= 8 && ifdOff + 2 <= tiff.length) {
              const count = Math.min(r16(ifdOff), 256);
              for (let i = 0; i < count; i += 1) {
                const ent = ifdOff + 2 + i * 12;
                if (ent + 12 > tiff.length) break;
                if (r16(ent) === 0x0112 && r16(ent + 2) === 3 && r32(ent + 4) === 1) {
                  w16(ent + 8, 1);
                }
              }
            }
          }
        }
      }
    }
    pos += segLen;
  }
  return buf;
}

async function inspectJpegFromHandle(fh, totalSize) {
  const soi = await readRangeFromHandle(fh, 0, 2, totalSize);
  if (!soi || soi.length < 2 || soi[0] !== 0xff || soi[1] !== 0xd8) {
    return { ok: false, reason: 'invalid_jpeg_soi' };
  }
  const scanLimit = Math.min(totalSize, HEADER_SCAN_MAX_OFFSET);
  let pos = 2;
  let segments = 0;
  let orientation = 1;

  while (pos < scanLimit && segments < JPEG_MAX_SEGMENTS) {
    // 一次预读小块，用于跳过任意连续 0xFF 填充字节并读取标记与长度
    const probe = await readRangeFromHandle(fh, pos, 64, scanLimit);
    if (!probe || probe.length < 2) return { ok: false, reason: 'truncated_jpeg' };
    if (probe[0] !== 0xff) return { ok: false, reason: 'desync_jpeg_marker' };

    let idx = 0;
    while (idx < probe.length && probe[idx] === 0xff) {
      idx += 1;
    }
    // 罕见情况：连续 >= 64 个 0xFF 填充字节，保留末尾 0xFF 衔接后续标记并计入 segments 防 2MiB 全 0xFF 放大 syscall
    if (idx >= probe.length) {
      segments += 1;
      pos += probe.length - 1;
      continue;
    }

    const marker = probe[idx];
    const afterMarkerPos = pos + idx + 1;
    if (marker === 0x00) {
      return { ok: false, reason: 'invalid_jpeg_marker' };
    }
    // EOI 或 SOS：未遇到 SOF 即进入压缩数据区，停止扫描
    if (marker === 0xd9 || marker === 0xda) {
      return { ok: false, reason: 'jpeg_no_sof' };
    }
    // 独立无载荷标记（RST0-RST7, TEM, SOI）
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xd8) {
      segments += 1;
      pos = afterMarkerPos;
      continue;
    }

    // 读取 2 字节大端段长（包含自身 2 字节）
    let segLen;
    if (idx + 3 <= probe.length) {
      segLen = probe.readUInt16BE(idx + 1);
    } else {
      const lenBuf = await readRangeFromHandle(fh, afterMarkerPos, 2, scanLimit);
      if (!lenBuf || lenBuf.length < 2) return { ok: false, reason: 'truncated_jpeg_len' };
      segLen = lenBuf.readUInt16BE(0);
    }

    // 防 length < 2 引发负偏移或原地死循环
    if (segLen < 2) {
      return { ok: false, reason: 'invalid_jpeg_seg_len' };
    }
    segments += 1;

    // APP1 Exif：解析标准 Orientation (0x0112)
    if (marker === 0xe1 && orientation === 1 && segLen >= 16) {
      const exifReadLen = Math.min(segLen - 2, 65536);
      const app1Buf = await readRangeFromHandle(fh, afterMarkerPos + 2, exifReadLen, totalSize);
      if (app1Buf) {
        orientation = parseExifOrientationFromApp1(app1Buf);
      }
    }

    // SOF0 / SOF1 / SOF2 / SOF3
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
      if (segLen < 7) return { ok: false, reason: 'invalid_jpeg_sof_len' };
      const sofBuf = await readRangeFromHandle(fh, afterMarkerPos + 2, 5, totalSize);
      if (!sofBuf || sofBuf.length < 5) return { ok: false, reason: 'truncated_jpeg_sof' };
      const height = sofBuf.readUInt16BE(1);
      const width = sofBuf.readUInt16BE(3);
      if (width <= 0 || height <= 0) return { ok: false, reason: 'zero_jpeg_dim' };
      return { ok: true, width, height, hasAlpha: false, animated: false, orientation };
    }

    const nextPos = afterMarkerPos + segLen;
    if (nextPos <= pos || nextPos > totalSize) {
      return { ok: false, reason: 'jpeg_seg_oob' };
    }
    pos = nextPos;
  }

  return { ok: false, reason: 'jpeg_scan_limit' };
}

async function inspectPngFromHandle(fh, totalSize) {
  const sig = await readRangeFromHandle(fh, 0, 8, totalSize);
  if (
    !sig || sig.length < 8
    || sig[0] !== 0x89 || sig[1] !== 0x50 || sig[2] !== 0x4e || sig[3] !== 0x47
    || sig[4] !== 0x0d || sig[5] !== 0x0a || sig[6] !== 0x1a || sig[7] !== 0x0a
  ) {
    return { ok: false, reason: 'invalid_png_sig' };
  }

  const scanLimit = Math.min(totalSize, HEADER_SCAN_MAX_OFFSET);
  let pos = 8;
  let chunks = 0;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let sawIhdr = false;
  let hasTrns = false;

  while (pos + 8 <= scanLimit && chunks < PNG_MAX_CHUNKS) {
    const hdr = await readRangeFromHandle(fh, pos, 8, scanLimit);
    if (!hdr || hdr.length < 8) return { ok: false, reason: 'truncated_png_chunk' };
    const chunkLen = hdr.readUInt32BE(0);
    const chunkType = hdr.subarray(4, 8).toString('latin1');
    chunks += 1;

    if (chunkType === 'IHDR') {
      if (chunkLen < 13) return { ok: false, reason: 'invalid_png_ihdr' };
      const ihdr = await readRangeFromHandle(fh, pos + 8, 13, totalSize);
      if (!ihdr || ihdr.length < 13) return { ok: false, reason: 'truncated_png_ihdr' };
      width = ihdr.readUInt32BE(0);
      height = ihdr.readUInt32BE(4);
      colorType = ihdr[9];
      if (width <= 0 || height <= 0) return { ok: false, reason: 'zero_png_dim' };
      sawIhdr = true;
    } else if (chunkType === 'tRNS') {
      hasTrns = true;
    } else if (chunkType === 'IDAT' || chunkType === 'IEND') {
      break;
    }

    const nextPos = pos + 12 + chunkLen;
    if (!Number.isSafeInteger(nextPos) || nextPos <= pos || nextPos > totalSize) {
      return { ok: false, reason: 'png_chunk_oob' };
    }
    pos = nextPos;
  }

  if (!sawIhdr) return { ok: false, reason: 'png_no_ihdr' };
  const hasAlpha = colorType === 4 || colorType === 6 || hasTrns;
  return { ok: true, width, height, hasAlpha, animated: false };
}

async function inspectWebpFromHandle(fh, totalSize) {
  const buf = await readRangeFromHandle(fh, 0, 30, totalSize);
  if (!buf || buf.length < 24) return { ok: false, reason: 'truncated_webp' };
  if (buf.subarray(0, 4).toString('latin1') !== 'RIFF' || buf.subarray(8, 12).toString('latin1') !== 'WEBP') {
    return { ok: false, reason: 'invalid_webp_sig' };
  }
  const fourCC = buf.subarray(12, 16).toString('latin1');
  const chunkSize = buf.readUInt32LE(16);

  if (fourCC === 'VP8X') {
    if (buf.length < 30 || chunkSize < 10) return { ok: false, reason: 'invalid_webp_vp8x' };
    const flags = buf[20];
    const animated = Boolean(flags & 0x02);
    const hasAlpha = Boolean(flags & 0x10);
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    if (width <= 0 || height <= 0) return { ok: false, reason: 'zero_webp_dim' };
    return { ok: true, width, height, hasAlpha, animated };
  }

  if (fourCC === 'VP8L') {
    if (buf.length < 25 || buf[20] !== 0x2f) return { ok: false, reason: 'invalid_webp_vp8l' };
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    const hasAlpha = Boolean((bits >>> 28) & 1);
    if (width <= 0 || height <= 0) return { ok: false, reason: 'zero_webp_dim' };
    return { ok: true, width, height, hasAlpha, animated: false };
  }

  if (fourCC === 'VP8 ') {
    if (buf.length < 30) return { ok: false, reason: 'invalid_webp_vp8' };
    if ((buf[20] & 0x01) !== 0) return { ok: false, reason: 'webp_vp8_not_keyframe' };
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) {
      return { ok: false, reason: 'invalid_webp_vp8_startcode' };
    }
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    if (width <= 0 || height <= 0) return { ok: false, reason: 'zero_webp_dim' };
    return { ok: true, width, height, hasAlpha: false, animated: false };
  }

  return { ok: false, reason: 'unsupported_webp_chunk' };
}

async function inspectBmpFromHandle(fh, totalSize) {
  const buf = await readRangeFromHandle(fh, 0, 26, totalSize);
  if (!buf || buf.length < 26) return { ok: false, reason: 'truncated_bmp' };
  if (buf[0] !== 0x42 || buf[1] !== 0x4d) return { ok: false, reason: 'invalid_bmp_sig' };
  const dibSize = buf.readUInt32LE(14);
  let width = 0;
  let height = 0;
  if (dibSize === 12) {
    width = buf.readUInt16LE(18);
    height = buf.readUInt16LE(20);
  } else if (dibSize >= 40) {
    width = buf.readInt32LE(18);
    height = Math.abs(buf.readInt32LE(22));
  } else {
    return { ok: false, reason: 'unsupported_bmp_dib' };
  }
  if (width <= 0 || height <= 0) return { ok: false, reason: 'zero_bmp_dim' };
  return { ok: true, width, height, hasAlpha: false, animated: false };
}

export async function inspectImageMetaFromHandle(fh, ext, totalSize) {
  const e = String(ext || '').toLowerCase();
  if (!fh || !Number.isSafeInteger(totalSize) || totalSize <= 0) {
    return { ok: false, reason: 'invalid_input' };
  }
  try {
    if (e === 'jpg' || e === 'jpeg') return await inspectJpegFromHandle(fh, totalSize);
    if (e === 'png') return await inspectPngFromHandle(fh, totalSize);
    if (e === 'webp') return await inspectWebpFromHandle(fh, totalSize);
    if (e === 'bmp') return await inspectBmpFromHandle(fh, totalSize);
    return { ok: false, reason: 'unsupported_ext' };
  } catch {
    return { ok: false, reason: 'read_error' };
  }
}

export function isImageMetaSafeForThumb(meta) {
  if (!meta || !meta.ok) return false;
  if (meta.animated) return false;
  const w = meta.width;
  const h = meta.height;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w <= 0 || h <= 0) return false;
  if (w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE) return false;
  if (w * h > MAX_IMAGE_PIXELS) return false;
  return true;
}

// ── 进程级随机受控临时目录、并发池、在途子进程追踪与 128 条 / 32 MiB LRU ──────────

let shuttingDown = false;
let shutdownRegistered = false;
let thumbTempDir = null;
let thumbTempDirPromise = null;

const activeThumbChildren = new Set();
const thumbCache = new Map();       // cacheKey -> entry
let thumbCacheBytes = 0;
const inFlightThumbJobs = new Map(); // cacheKey -> Promise<result>
let activeThumbJobs = 0;
const waitingThumbQueue = [];       // Array<{ resolve: (acquired: boolean) => void }>

function ensureShutdownHooksRegistered() {
  if (shutdownRegistered) return;
  shutdownRegistered = true;
  registerShutdownTask('image-thumb-drain', async () => {
    await shutdownThumbnailService();
  }, { phase: 'release' });
  registerShutdownTask('image-thumb-cleanup', () => {
    shutdownThumbnailServiceSync();
  }, { phase: 'kill' });
}

function killChildTreeAsync(child, platform = process.platform) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (platform === 'win32' && child.pid) {
    try {
      const killer = spawn(
        taskkillExePath(process.env),
        ['/PID', String(child.pid), '/T', '/F'],
        { stdio: 'ignore', windowsHide: true },
      );
      killer.on('error', () => {});
    } catch { /* ignore */ }
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch { /* ignore */ }
}

function drainWaitingQueueOnShutdown() {
  while (waitingThumbQueue.length > 0) {
    const waiter = waitingThumbQueue.shift();
    try { waiter.resolve(false); } catch { /* ignore */ }
  }
}

export function shutdownThumbnailServiceSync() {
  shuttingDown = true;
  drainWaitingQueueOnShutdown();
  for (const child of Array.from(activeThumbChildren)) {
    killChildTreeAsync(child);
  }
  activeThumbChildren.clear();
  if (thumbTempDir) {
    const dir = thumbTempDir;
    thumbTempDir = null;
    thumbTempDirPromise = null;
    void rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function shutdownThumbnailService() {
  shuttingDown = true;
  drainWaitingQueueOnShutdown();
  const pendingChildren = Array.from(activeThumbChildren);
  const exitWaits = pendingChildren.map((child) => new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, 600);
    if (typeof timer.unref === 'function') timer.unref();
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    killChildTreeAsync(child);
  }));
  if (exitWaits.length > 0) {
    await Promise.all(exitWaits);
  }
  activeThumbChildren.clear();
  const dirToRemove = thumbTempDir || (thumbTempDirPromise ? await thumbTempDirPromise.catch(() => null) : null);
  thumbTempDir = null;
  thumbTempDirPromise = null;
  if (dirToRemove) {
    await rm(dirToRemove, { recursive: true, force: true }).catch(() => {});
  }
}

async function ensureThumbTempDir() {
  if (shuttingDown) return null;
  if (thumbTempDir) return thumbTempDir;
  if (!thumbTempDirPromise) {
    ensureShutdownHooksRegistered();
    thumbTempDirPromise = (async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'cgui-thumb-'));
      if (process.platform !== 'win32') {
        await chmod(dir, 0o700).catch(() => {});
      }
      if (shuttingDown) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        return null;
      }
      thumbTempDir = dir;
      return dir;
    })().catch((err) => {
      thumbTempDirPromise = null;
      throw err;
    });
  }
  return thumbTempDirPromise;
}

function lruGet(key) {
  const hit = thumbCache.get(key);
  if (!hit) return null;
  thumbCache.delete(key);
  thumbCache.set(key, hit);
  return hit;
}

function lruSet(key, entry) {
  const bytes = Number.isFinite(entry.bytes) && entry.bytes > 0 ? entry.bytes : 0;
  if (bytes > THUMB_CACHE_MAX_BYTES) return;
  const prev = thumbCache.get(key);
  if (prev) {
    thumbCacheBytes = Math.max(0, thumbCacheBytes - (prev.bytes || 0));
    thumbCache.delete(key);
  }
  thumbCache.set(key, entry);
  thumbCacheBytes += bytes;

  while (thumbCache.size > THUMB_CACHE_MAX_ENTRIES || thumbCacheBytes > THUMB_CACHE_MAX_BYTES) {
    const oldestKey = thumbCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = thumbCache.get(oldestKey);
    thumbCache.delete(oldestKey);
    thumbCacheBytes = Math.max(0, thumbCacheBytes - (oldest?.bytes || 0));
  }
}

export function peekThumbnailCache(realPath, stBig, width, { platform = process.platform } = {}) {
  const key = buildThumbCacheKey(realPath, stBig, width, platform);
  return lruGet(key);
}

async function acquireThumbSlot({ maxConcurrency = THUMB_MAX_CONCURRENCY, maxQueue = THUMB_MAX_QUEUE } = {}) {
  if (shuttingDown) return false;
  if (activeThumbJobs < maxConcurrency) {
    activeThumbJobs += 1;
    return true;
  }
  if (waitingThumbQueue.length >= maxQueue) {
    return false;
  }
  return new Promise((resolve) => {
    waitingThumbQueue.push({ resolve });
  });
}

function releaseThumbSlot({ maxConcurrency = THUMB_MAX_CONCURRENCY } = {}) {
  activeThumbJobs = Math.max(0, activeThumbJobs - 1);
  if (shuttingDown) {
    drainWaitingQueueOnShutdown();
    return;
  }
  while (activeThumbJobs < maxConcurrency && waitingThumbQueue.length > 0) {
    const next = waitingThumbQueue.shift();
    activeThumbJobs += 1;
    next.resolve(true);
  }
}

function isValidOutputMagic(buf, outputFormat) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
  if (outputFormat === 'png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  }
  return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

const COPY_CHUNK_BYTES = 64 * 1024;
const OUT_TEMP_FLAGS = fsConstants.O_WRONLY
  | fsConstants.O_CREAT
  | fsConstants.O_EXCL
  | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

/**
 * 显式按偏移分块将外部 fh 拷贝至 0600 临时文件：
 * 绝不把外部 fh 交给 createReadStream/pipeline，避免写失败/中止时误关调用方句柄。
 */
async function copyHandleToTempFile(fh, totalSize, destPath) {
  const outFh = await open(destPath, OUT_TEMP_FLAGS, 0o600);
  try {
    const buf = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, totalSize));
    let offset = 0;
    while (offset < totalSize) {
      if (shuttingDown) {
        const err = new Error('shutdown_aborted');
        err.code = 'ESHUTDOWN';
        throw err;
      }
      const toRead = Math.min(buf.length, totalSize - offset);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) {
        throw new Error('unexpected_eof');
      }
      let written = 0;
      while (written < bytesRead) {
        const { bytesWritten } = await outFh.write(buf, written, bytesRead - written);
        if (bytesWritten <= 0) {
          throw new Error('short_write');
        }
        written += bytesWritten;
      }
      offset += bytesRead;
    }
  } finally {
    await outFh.close().catch(() => {});
  }
}

function invalidateThumbTempDirIfMatch(expectedDir) {
  if (thumbTempDir && thumbTempDir === expectedDir) {
    thumbTempDir = null;
    thumbTempDirPromise = null;
  }
}

function sipsOrientationArgs(orientation) {
  // macOS /usr/bin/sips 单次命令固定先执行 -f 再执行 -r：
  // Ori 5(主对角转置) = 先 horizontal 再顺时针 270°；Ori 7(反对角转置) = 先 horizontal 再顺时针 90°。
  switch (orientation) {
    case 2: return ['-f', 'horizontal'];
    case 3: return ['-r', '180'];
    case 4: return ['-f', 'vertical'];
    case 5: return ['-r', '270', '-f', 'horizontal'];
    case 6: return ['-r', '90'];
    case 7: return ['-r', '90', '-f', 'horizontal'];
    case 8: return ['-r', '270'];
    default: return [];
  }
}

/**
 * 组装平台转码命令规格（纯函数导出便于白盒单元测试跨平台参数、环境变量与安全性）。
 */
export function buildTranscodeSpawnSpec({
  inFile,
  outFile,
  effectiveEdge,
  outputFormat,
  orientation = 1,
  platform = process.platform,
  env = process.env,
}) {
  if (platform === 'darwin') {
    const orientArgs = sipsOrientationArgs(orientation);
    const args = outputFormat === 'png'
      ? ['-Z', String(effectiveEdge), ...orientArgs, '-s', 'format', 'png', inFile, '--out', outFile]
      : [
        '-Z', String(effectiveEdge),
        ...orientArgs,
        '-s', 'format', 'jpeg',
        '-s', 'formatOptions', String(THUMB_JPEG_QUALITY),
        inFile,
        '--out', outFile,
      ];
    return {
      command: MACOS_SIPS_BIN,
      args,
      options: { stdio: ['ignore', 'ignore', 'pipe'] },
      timeoutMs: THUMB_TIMEOUT_DARWIN_MS,
    };
  }
  if (platform === 'win32') {
    return {
      command: powershellExePath(env),
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-Command', WINDOWS_GDI_THUMB_SCRIPT,
      ],
      options: {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        env: {
          ...env,
          CGUI_THUMB_IN: inFile,
          CGUI_THUMB_OUT: outFile,
          CGUI_THUMB_W: String(effectiveEdge),
          CGUI_THUMB_FMT: outputFormat,
          CGUI_THUMB_Q: String(THUMB_JPEG_QUALITY),
        },
      },
      timeoutMs: THUMB_TIMEOUT_WIN32_MS,
    };
  }
  return null;
}

function runTranscodeChild(spec, { platform = process.platform, timeoutMsOverride = null } = {}) {
  return new Promise((resolve) => {
    if (shuttingDown || !spec) {
      resolve({ ok: false, transient: true, reason: 'unavailable' });
      return;
    }

    let child;
    try {
      child = spawn(spec.command, spec.args, spec.options);
    } catch {
      resolve({ ok: false, transient: true, reason: 'spawn_failed' });
      return;
    }

    activeThumbChildren.add(child);
    let settled = false;
    let timedOut = false;
    const timeoutMs = (Number.isFinite(timeoutMsOverride) && timeoutMsOverride > 0)
      ? timeoutMsOverride
      : spec.timeoutMs;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killFallbackTimer);
      activeThumbChildren.delete(child);
      resolve(result);
    };

    let killFallbackTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killChildTreeAsync(child, platform);
      // 最多等待子进程 1500ms 释放文件句柄（Windows 防删除报 EBUSY）
      killFallbackTimer = setTimeout(() => {
        finish({ ok: false, transient: true, reason: 'timeout' });
      }, 1500);
      if (typeof killFallbackTimer.unref === 'function') killFallbackTimer.unref();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    // 排干 stderr 防止管道缓冲满阻塞子进程
    if (child.stderr) {
      child.stderr.on('data', () => {});
    }

    child.on('error', () => {
      finish({ ok: false, transient: true, reason: 'spawn_error' });
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish({ ok: false, transient: true, reason: 'timeout' });
        return;
      }
      if (code === 0) {
        finish({ ok: true });
      } else {
        finish({ ok: false, transient: true, reason: `exit_${code ?? 'signal'}` });
      }
    });
  });
}

/**
 * 获取或按需生成缩略图：
 * - 命中 LRU（含确定性负缓存）立即返回；
 * - 同 key 并发请求自动 single-flight 共享；
 * - 确定性回退（像素超限 / 动画 WebP / 不支持格式 / 转码未变小）写入轻量负缓存（0 Buffer）；
 * - 瞬时失败（停机 / 队列满载 / 超时 / I/O 异常）返回原图回退但绝不写入 LRU。
 */
export async function getOrCreateThumbnail({
  realPath,
  fh,
  stat,
  ext,
  totalSize,
  width,
  platform = process.platform,
  transcodeFn = null,
  maxConcurrency = THUMB_MAX_CONCURRENCY,
  maxQueue = THUMB_MAX_QUEUE,
  timeoutMsOverride = null,
}) {
  const origEtag = buildScopedMediaEtag(stat, null);
  const normExt = String(ext || '').toLowerCase();

  if (!isThumbCandidateExt(normExt, platform) || !isThumbSourceSizeEligible(totalSize)) {
    return { kind: 'original', etag: origEtag, deterministic: true };
  }

  const cacheKey = buildThumbCacheKey(realPath, stat, width, platform);
  const cached = lruGet(cacheKey);
  if (cached) {
    return cached;
  }

  const existingFlight = inFlightThumbJobs.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const jobPromise = (async () => {
    // 1. 先按段跳读检查图片宽高、Alpha 与动画标记（防解压炸弹，零整文件加载）
    const meta = await inspectImageMetaFromHandle(fh, normExt, totalSize);
    if (!meta.ok && meta.reason === 'read_error') {
      // 瞬时读取异常绝不写入 LRU 负缓存
      return { kind: 'original', etag: origEtag, transient: true };
    }
    if (!isImageMetaSafeForThumb(meta)) {
      const neg = { kind: 'original', fallbackOriginal: true, bytes: 0, etag: origEtag };
      lruSet(cacheKey, neg);
      return neg;
    }

    const outputFormat = meta.hasAlpha ? 'png' : 'jpg';
    const contentType = outputFormat === 'png' ? 'image/png' : 'image/jpeg';
    const effectiveEdge = Math.min(width, Math.max(meta.width, meta.height));

    // 2. 抢占 2 并发 / 4 排队槽位（满载瞬时降级不入 LRU）
    const acquired = await acquireThumbSlot({ maxConcurrency, maxQueue });
    if (!acquired) {
      return { kind: 'original', etag: origEtag, transient: true };
    }

    let inFile = '';
    let outFile = '';
    try {
      if (shuttingDown) {
        return { kind: 'original', etag: origEtag, transient: true };
      }

      let dir = await ensureThumbTempDir();
      if (!dir || shuttingDown) {
        return { kind: 'original', etag: origEtag, transient: true };
      }

      const token = `${Date.now().toString(36)}-${randomBytes(8).toString('hex')}`;
      inFile = path.join(dir, `${token}-in.${normExt}`);
      outFile = path.join(dir, `${token}-out.${outputFormat}`);

      // 显式分块拷贝至 0600 临时输入文件（不销毁外部 fh）；若系统清理器删除了 thumbTempDir 则清零缓存并立即重建重试一次
      try {
        await copyHandleToTempFile(fh, totalSize, inFile);
      } catch (copyErr) {
        if (copyErr?.code === 'ENOENT' && !shuttingDown) {
          invalidateThumbTempDirIfMatch(dir);
          dir = await ensureThumbTempDir();
          if (!dir || shuttingDown) {
            return { kind: 'original', etag: origEtag, transient: true };
          }
          inFile = path.join(dir, `${token}-in.${normExt}`);
          outFile = path.join(dir, `${token}-out.${outputFormat}`);
          await copyHandleToTempFile(fh, totalSize, inFile);
        } else {
          throw copyErr;
        }
      }

      if (shuttingDown) {
        return { kind: 'original', etag: origEtag, transient: true };
      }

      const orientation = Number.isInteger(meta.orientation) ? meta.orientation : 1;
      const runResult = typeof transcodeFn === 'function'
        ? await transcodeFn({ inFile, outFile, effectiveEdge, outputFormat, orientation, meta, platform })
        : await runTranscodeChild(
          buildTranscodeSpawnSpec({ inFile, outFile, effectiveEdge, outputFormat, orientation, platform }),
          { platform, timeoutMsOverride },
        );

      if (!runResult?.ok) {
        if (runResult?.deterministic) {
          const neg = { kind: 'original', fallbackOriginal: true, bytes: 0, etag: origEtag };
          lruSet(cacheKey, neg);
          return neg;
        }
        return { kind: 'original', etag: origEtag, transient: true };
      }

      const outBuf = await readFile(outFile);
      if (!isValidOutputMagic(outBuf, outputFormat)) {
        return { kind: 'original', etag: origEtag, transient: true };
      }

      // macOS sips 物理烘焙旋转后，将残留 EXIF Orientation 归位为 1，避免浏览器二次旋转
      if (platform === 'darwin' && outputFormat === 'jpg' && orientation >= 2 && orientation <= 8) {
        resetJpegExifOrientationToNormal(outBuf);
      }

      // 转换后体积未严格缩小 → 确定性回退原图并写轻负缓存
      if (outBuf.length >= totalSize) {
        const neg = { kind: 'original', fallbackOriginal: true, bytes: 0, etag: origEtag };
        lruSet(cacheKey, neg);
        return neg;
      }

      const thumbEtag = buildScopedMediaEtag(stat, {
        kind: 'thumb',
        width,
        quality: THUMB_JPEG_QUALITY,
        format: outputFormat,
      });

      const entry = {
        kind: 'thumb',
        buffer: outBuf,
        bytes: outBuf.length,
        format: outputFormat,
        contentType,
        width,
        etag: thumbEtag,
      };
      lruSet(cacheKey, entry);
      return entry;
    } catch {
      return { kind: 'original', etag: origEtag, transient: true };
    } finally {
      releaseThumbSlot({ maxConcurrency });
      if (inFile) await unlink(inFile).catch(() => {});
      if (outFile) await unlink(outFile).catch(() => {});
    }
  })();

  inFlightThumbJobs.set(cacheKey, jobPromise);
  try {
    return await jobPromise;
  } finally {
    if (inFlightThumbJobs.get(cacheKey) === jobPromise) {
      inFlightThumbJobs.delete(cacheKey);
    }
  }
}

export function getThumbnailRuntimeStats() {
  return {
    cacheEntries: thumbCache.size,
    cacheBytes: thumbCacheBytes,
    activeJobs: activeThumbJobs,
    queuedJobs: waitingThumbQueue.length,
    inFlightJobs: inFlightThumbJobs.size,
    activeChildren: activeThumbChildren.size,
    shuttingDown,
    tempDir: thumbTempDir,
  };
}

export async function resetThumbnailServiceForTest() {
  await shutdownThumbnailService();
  shuttingDown = false;
  thumbCache.clear();
  thumbCacheBytes = 0;
  inFlightThumbJobs.clear();
  activeThumbJobs = 0;
  waitingThumbQueue.length = 0;
}
