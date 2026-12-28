// r330-office-media-local-preview 纯黑盒动态夹具生成器
// 全部在测试运行时使用 Node 内置模块（node:zlib / node:crypto / node:fs）生成真实合法与恶意样本到临时目录，
// 绝不向仓库提交二进制文件，绝不导入任何项目内部源码。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ---------------------------------------------------------------------------
// 1. 通用 CRC32 与底层可控 ZIP 构造器（支持正常/ZIP64/炸弹/加密/损坏/穿越/符号链等）
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 底层可控 ZIP 构造器。
 * entries: [{
 *   name: string | Buffer,
 *   data: Buffer | string,
 *   method?: number (默认 8 deflate; 0 stored; 9/12 不支持算法),
 *   flags?: number (默认 0x0800 UTF-8; bit0=加密; bit3=data descriptor),
 *   crcOverride?: number,
 *   storedSizeOverride?: number,
 *   localNameOverride?: string | Buffer,
 *   localCrcOverride?: number,
 *   localCompSizeOverride?: number,
 *   localUncompSizeOverride?: number,
 *   externalAttr?: number (Unix symlink: (0o120777 << 16)),
 *   versionMadeBy?: number (Unix: 0x031e),
 *   diskNumberStart?: number,
 *   zip64?: boolean,
 *   rawCompressed?: Buffer, // 直接传入预压缩字节
 * }]
 * opts: {
 *   diskNumber?: number,
 *   cdStartDisk?: number,
 *   corruptEocd?: boolean,
 *   appendGarbage?: Buffer,
 *   overlapOffsetOfSecondEntry?: boolean,
 * }
 */
export function buildZip(entries, opts = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const nameBuf = Buffer.isBuffer(e.name) ? e.name : Buffer.from(String(e.name), 'utf8');
    const localNameBuf = e.localNameOverride !== undefined
      ? (Buffer.isBuffer(e.localNameOverride) ? e.localNameOverride : Buffer.from(String(e.localNameOverride), 'utf8'))
      : nameBuf;
    const rawData = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ''), 'utf8');
    const method = e.method ?? 8;
    const flags = e.flags ?? 0x0800;

    let compData;
    if (e.rawCompressed) {
      compData = e.rawCompressed;
    } else if (method === 8) {
      compData = zlib.deflateRawSync(rawData, { level: e.level ?? 6 });
    } else {
      compData = rawData;
    }

    const realCrc = crc32(rawData);
    const cdCrc = e.crcOverride ?? realCrc;
    const localCrc = e.localCrcOverride ?? cdCrc;
    const uncompSize = e.storedSizeOverride ?? rawData.length;
    const compSize = compData.length;

    const useZip64 = Boolean(e.zip64);
    let localExtra = Buffer.alloc(0);
    let cdExtra = Buffer.alloc(0);
    let lfhComp = e.localCompSizeOverride ?? compSize;
    let lfhUncomp = e.localUncompSizeOverride ?? uncompSize;
    let cdComp = compSize;
    let cdUncomp = uncompSize;
    let cdOffsetField = offset;

    if (useZip64) {
      // 标准 ZIP64 extra field (0x0001): uncompressed (8B) + compressed (8B)
      localExtra = Buffer.alloc(20);
      localExtra.writeUInt16LE(0x0001, 0);
      localExtra.writeUInt16LE(16, 2);
      localExtra.writeBigUInt64LE(BigInt(uncompSize), 4);
      localExtra.writeBigUInt64LE(BigInt(compSize), 12);
      lfhComp = 0xffffffff;
      lfhUncomp = 0xffffffff;

      cdExtra = Buffer.alloc(28);
      cdExtra.writeUInt16LE(0x0001, 0);
      cdExtra.writeUInt16LE(24, 2);
      cdExtra.writeBigUInt64LE(BigInt(uncompSize), 4);
      cdExtra.writeBigUInt64LE(BigInt(compSize), 12);
      cdExtra.writeBigUInt64LE(BigInt(offset), 20);
      cdComp = 0xffffffff;
      cdUncomp = 0xffffffff;
      cdOffsetField = 0xffffffff;
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(useZip64 ? 45 : 20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0x5821, 12); // mod date
    lfh.writeUInt32LE(localCrc >>> 0, 14);
    lfh.writeUInt32LE(lfhComp >>> 0, 18);
    lfh.writeUInt32LE(lfhUncomp >>> 0, 22);
    lfh.writeUInt16LE(localNameBuf.length, 26);
    lfh.writeUInt16LE(localExtra.length, 28);

    const recordStart = offset;
    localParts.push(lfh, localNameBuf, localExtra, compData);
    offset += lfh.length + localNameBuf.length + localExtra.length + compData.length;

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(e.versionMadeBy ?? (useZip64 ? 0x032d : 0x0314), 4);
    cd.writeUInt16LE(useZip64 ? 45 : 20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x5821, 14);
    cd.writeUInt32LE(cdCrc >>> 0, 16);
    cd.writeUInt32LE(cdComp >>> 0, 20);
    cd.writeUInt32LE(cdUncomp >>> 0, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(cdExtra.length, 30);
    cd.writeUInt16LE(0, 32); // comment len
    cd.writeUInt16LE(e.diskNumberStart ?? 0, 34);
    cd.writeUInt16LE(0, 36); // internal attr
    cd.writeUInt32LE((e.externalAttr ?? 0) >>> 0, 38);
    const effectiveOffset = (opts.overlapOffsetOfSecondEntry && i === 1) ? 0 : (useZip64 ? cdOffsetField : recordStart);
    cd.writeUInt32LE(effectiveOffset >>> 0, 42);

    cdParts.push(cd, nameBuf, cdExtra);
  }

  const cdStart = offset;
  const cdBuf = Buffer.concat(cdParts);
  const cdSize = cdBuf.length;

  const hasZip64 = entries.some((e) => e.zip64);
  const extraTail = [];
  if (hasZip64) {
    // ZIP64 End of Central Directory Record (56 bytes)
    const z64EocdOffset = cdStart + cdSize;
    const z64Eocd = Buffer.alloc(56);
    z64Eocd.writeUInt32LE(0x06064b50, 0);
    z64Eocd.writeBigUInt64LE(44n, 4);
    z64Eocd.writeUInt16LE(45, 12);
    z64Eocd.writeUInt16LE(45, 14);
    z64Eocd.writeUInt32LE(opts.diskNumber ?? 0, 16);
    z64Eocd.writeUInt32LE(opts.cdStartDisk ?? 0, 20);
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 24);
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 32);
    z64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
    z64Eocd.writeBigUInt64LE(BigInt(cdStart), 48);

    // ZIP64 End of Central Directory Locator (20 bytes)
    const z64Loc = Buffer.alloc(20);
    z64Loc.writeUInt32LE(0x07064b50, 0);
    z64Loc.writeUInt32LE(0, 4);
    z64Loc.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
    z64Loc.writeUInt32LE(1, 16);
    extraTail.push(z64Eocd, z64Loc);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(opts.corruptEocd ? 0x06054b51 : 0x06054b50, 0);
  eocd.writeUInt16LE(opts.diskNumber ?? 0, 4);
  eocd.writeUInt16LE(opts.cdStartDisk ?? 0, 6);
  eocd.writeUInt16LE(hasZip64 ? 0xffff : entries.length, 8);
  eocd.writeUInt16LE(hasZip64 ? 0xffff : entries.length, 10);
  eocd.writeUInt32LE(hasZip64 ? 0xffffffff : cdSize, 12);
  eocd.writeUInt32LE(hasZip64 ? 0xffffffff : cdStart, 16);
  eocd.writeUInt16LE(0, 20);

  const chunks = [...localParts, cdBuf, ...extraTail, eocd];
  if (opts.appendGarbage) chunks.push(opts.appendGarbage);
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// 2. OLE2 复合文档（非加密旧格式 / 加密现代 Office）构造器
// ---------------------------------------------------------------------------
function makeOle2DirEntry(name, type, startSector = 0xfffffffe, size = 0) {
  const entry = Buffer.alloc(128, 0);
  const u16 = Buffer.from(`${name}\0`, 'utf16le');
  u16.copy(entry, 0, 0, Math.min(64, u16.length));
  entry.writeUInt16LE(Math.min(64, u16.length), 64);
  entry[66] = type; // 5=Root, 2=Stream
  entry[67] = 1; // black
  entry.writeUInt32LE(0xffffffff, 68);
  entry.writeUInt32LE(0xffffffff, 72);
  entry.writeUInt32LE(type === 5 ? 1 : 0xffffffff, 76);
  entry.writeUInt32LE(startSector >>> 0, 116);
  entry.writeUInt32LE(size >>> 0, 120);
  return entry;
}

/** 构造最小合法 OLE2 复合文档：streams 为流名称数组。 */
export function makeOle2Compound(streamNames) {
  // 512B Header + Sector 0 (FAT) + Sector 1 (Directory)
  const header = Buffer.alloc(512, 0);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x003e, 24); // minor version
  header.writeUInt16LE(0x0003, 26); // major version 3 (512B sectors)
  header.writeUInt16LE(0xfffe, 28); // little endian
  header.writeUInt16LE(9, 30); // sector shift 2^9 = 512
  header.writeUInt16LE(6, 32); // mini sector shift
  header.writeUInt32LE(1, 44); // total FAT sectors
  header.writeUInt32LE(1, 48); // first directory sector = 1
  header.writeUInt32LE(4096, 56); // mini stream cutoff
  header.writeUInt32LE(0xfffffffe, 60); // first mini FAT sector = ENDOFCHAIN
  header.writeUInt32LE(0, 64);
  header.writeUInt32LE(0xfffffffe, 68); // first DIFAT sector = ENDOFCHAIN
  header.writeUInt32LE(0, 72);
  header.writeUInt32LE(0, 76); // DIFAT[0] = Sector 0
  for (let i = 1; i < 109; i += 1) header.writeUInt32LE(0xffffffff, 76 + i * 4);

  const fat = Buffer.alloc(512, 0xff);
  fat.writeUInt32LE(0xfffffffd, 0); // Sector 0 = FATSECT
  fat.writeUInt32LE(0xfffffffe, 4); // Sector 1 = ENDOFCHAIN (Dir)

  const dir = Buffer.alloc(512, 0);
  const root = makeOle2DirEntry('Root Entry', 5, 0xfffffffe, 0);
  root.copy(dir, 0);
  streamNames.slice(0, 3).forEach((name, idx) => {
    const e = makeOle2DirEntry(name, 2, 0xfffffffe, 0);
    if (idx + 1 < Math.min(3, streamNames.length)) {
      e.writeUInt32LE(idx + 2, 72); // right sibling
    }
    e.copy(dir, (idx + 1) * 128);
  });

  return Buffer.concat([header, fat, dir]);
}

// ---------------------------------------------------------------------------
// 3. 标准位图与音视频构造器（纯 Node 生成，零二进制大文件）
// ---------------------------------------------------------------------------
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

/** 用 Node 内置 zlib 构造标准合法 PNG（8-bit RGB，单色，支持任意宽高如 16x16 / 4097x1 / 4001x4001）。 */
export function makePng(width = 8, height = 8, rgb = [0x2a, 0x6f, 0xd6]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: Truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // 每行 1 字节 filter(0) + width * 3 字节；大尺寸时采用分块流式 deflate，避免分配巨型原始缓冲
  const rowLen = 1 + width * 3;
  const oneRow = Buffer.alloc(rowLen);
  oneRow[0] = 0;
  for (let x = 0; x < width; x += 1) {
    oneRow[1 + x * 3] = rgb[0];
    oneRow[2 + x * 3] = rgb[1];
    oneRow[3 + x * 3] = rgb[2];
  }

  let compressed;
  if (height * rowLen <= 2 * 1024 * 1024) {
    const raw = Buffer.alloc(height * rowLen);
    for (let y = 0; y < height; y += 1) oneRow.copy(raw, y * rowLen);
    compressed = zlib.deflateSync(raw, { level: 6 });
  } else {
    // 对于 4001x4001 超像素图：利用相同行的超强重复性，仅放第一行 + 全零 Up-filter 行（filter=2）
    const zeroUpRow = Buffer.alloc(rowLen, 0);
    zeroUpRow[0] = 2; // Up filter: 复制上一行
    // 分批重复压缩到 zlib buffer：为避免单次大分配，构造单块 128 行复用
    const batchRows = 64;
    const batchBuf = Buffer.alloc(batchRows * rowLen);
    for (let r = 0; r < batchRows; r += 1) zeroUpRow.copy(batchBuf, r * rowLen);
    // 同步通过 zlib.deflateSync 拼装：4001 行 * 12004B ≈ 48MB，太大？用 1-bit grayscale (colorType=0, bitDepth=1) 才 2 MiB！
    const ihdr1 = Buffer.alloc(13);
    ihdr1.writeUInt32BE(width, 0);
    ihdr1.writeUInt32BE(height, 4);
    ihdr1[8] = 1; // 1-bit grayscale
    ihdr1[9] = 0;
    const gRowLen = 1 + Math.ceil(width / 8);
    const gRaw = Buffer.alloc(height * gRowLen, 0);
    const gComp = zlib.deflateSync(gRaw, { level: 9 });
    return Buffer.concat([sig, pngChunk('IHDR', ihdr1), pngChunk('IDAT', gComp), pngChunk('IEND', Buffer.alloc(0))]);
  }

  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
}

/** 最小合法 1x1 JPEG（SOI/APP0/DQT/SOF0/DHT/SOS/EOI）。 */
export function makeJpeg() {
  return Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64',
  );
}

/** 最小合法 1x1 GIF89a。 */
export function makeGif() {
  return Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
}

/** 最小合法 1x1 VP8L Lossless WebP（RIFF....WEBPVP8L）。 */
export function makeWebp() {
  return Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');
}

/** 构造合法 24-bit BMP（无压缩 BI_RGB）。支持构造精确目标字节数（如 >5 MiB 或 4 MiB 流控图）。 */
export function makeBmp(width = 4, height = 4) {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const fileSize = 54 + pixelBytes;
  const buf = Buffer.alloc(fileSize, 0x42);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(0, 6);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14); // DIB header size
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // bpp
  buf.writeUInt32LE(0, 30); // BI_RGB
  buf.writeUInt32LE(pixelBytes, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);
  buf.writeUInt32LE(0, 46);
  buf.writeUInt32LE(0, 50);
  return buf;
}

/** 构造最小合法 PCM WAV（8000Hz 8-bit mono 正弦波）。 */
export function makeWav(durationSec = 1.0) {
  const sampleRate = 8000;
  const n = Math.max(800, Math.round(sampleRate * durationSec));
  const data = Buffer.alloc(n);
  for (let i = 0; i < n; i += 1) {
    data[i] = Math.round(128 + 90 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + n, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate, 28);
  h.writeUInt16LE(1, 32);
  h.writeUInt16LE(8, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(n, 40);
  return Buffer.concat([h, data]);
}

/** 构造大型合法 WAV（用于 Range 与慢速连接占满并发名额测试）。 */
export function makeLargeWav(approxBytes = 8 * 1024 * 1024) {
  const n = Math.max(4096, approxBytes - 44);
  const buf = Buffer.alloc(44 + n);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n, 40);
  // 填充确定性非重复模式，便于核验 Range 切片精确字节
  for (let i = 0; i < n; i += 1) {
    buf[44 + i] = (i * 31 + (i >>> 8)) & 0xff;
  }
  return buf;
}

/** 最小合法 PDF（用于既有回归守卫：nosniff 且不带 CSP sandbox）。 */
export function makePdf() {
  const stream = 'BT /F1 18 Tf 20 100 Td (r330-pdf-regression) Tj ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// 极小合法媒体样本（<2 KB 文本内联，零外部二进制文件依赖、跨平台无需 ffmpeg）
// 1 秒 64x64 H.264 Baseline MP4
const MINIMAL_MP4_B64 = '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';

// 1 秒 64x64 VP8 视频 WebM
const MINIMAL_VIDEO_WEBM_B64 = 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALgEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1OsggLK7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjIuMy4xMDBXQYxMYXZmNjIuMy4xMDBEiYhAj0AAAAAAABZUrmvIrgEAAAAAAAA/14EBc8WIwY+tui88KgCcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4JCwgUC6gUCagQJVsIRVuYEBElTDZ/tzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYyLjMuMTAwc3PWY8CLY8WIwY+tui88KgBnyKFFo4dFTkNPREVSRIeUTGF2YzYyLjExLjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1QSHngQCjxIEAAICQAwCdASpAAEAAAEcIhYWIhYSIAgICdaoD+AIG6EFcMdITAFVYAP75Ns//rzL68y+vMv+vMv/u837eb9vN/vyAo5aBAGQA0QEABhDEABgAGFgv9AAIjoAAo5aBAMgA0QEABhDEABgAGFgv9AAIjoAAo5aBASwA0QEABhDEABgAGFgv9AAIjoAAo5aBAZAA0QEABhDEABgAGFgv9AAIjoAAo5aBAfQA0QEABhDEABgAGFgv9AAIjoAAo5aBAlgA0QEABhDEABgAGFgv9AAIjoAAo5aBArwA0QEABhAQFGAAYWC/0AAiOgAAo5aBAyAA0QEABhDEABgAGFgv9AAIjoAAo5aBA4QA0QEABhDEABgAGFgv9AAIjoAAHFO7a5G7j7OBALeK94EB8YIBo/CBAw==';

// 0.4 秒 Opus 纯音轨 WebM（无视频轨道，用于验证自动切换紧凑音频外观并提示「纯音频 WebM 媒体」）
const MINIMAL_AUDIO_WEBM_B64 = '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';

export const makeMp4 = () => Buffer.from(MINIMAL_MP4_B64, 'base64');
export const makeVideoWebm = () => Buffer.from(MINIMAL_VIDEO_WEBM_B64, 'base64');
export const makeAudioOnlyWebm = () => Buffer.from(MINIMAL_AUDIO_WEBM_B64, 'base64');

// ---------------------------------------------------------------------------
// 4. XML 转义与 OOXML .docx 构造器
// ---------------------------------------------------------------------------
function xmlEsc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const WP_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PIC_NS = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

function drawingXml(relAttr, rId, alt = '内嵌位图', id = 1) {
  return `<w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="${id}" name="Img${id}" descr="${xmlEsc(alt)}"/><a:graphic><a:graphicData uri="${PIC_NS}"><pic:pic xmlns:pic="${PIC_NS}"><pic:nvPicPr><pic:cNvPr id="${id}" name="Img${id}" descr="${xmlEsc(alt)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip ${relAttr}="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

const DEFAULT_STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W_NS}">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style>
  <w:style w:type="character" w:styleId="Code"><w:name w:val="Code"/><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr></w:style>
</w:styles>`;

const DEFAULT_NUMBERING_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="${W_NS}">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl>
    <w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;

/** 构造标准可定制的 .docx ZIP Buffer。 */
export function buildDocx({
  bodyXml,
  docProps = { title: 'R330 离线演示文档', author: 'QA 验收作者', modified: '2026-12-28T09:00:00Z' },
  docRels = [],
  media = {},
  extraEntries = [],
  contentTypeOverrides = [],
  rootTarget = 'word/document.xml',
  mainContentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  documentXmlOverride = null,
  zipOpts = {},
  zip64 = false,
} = {}) {
  const relEntries = [
    `<Relationship Id="rIdStyles" Type="${R_NS}/styles" Target="styles.xml"/>`,
    `<Relationship Id="rIdNum" Type="${R_NS}/numbering" Target="numbering.xml"/>`,
    ...docRels.map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${xmlEsc(r.target)}"${r.external ? ' TargetMode="External"' : ''}/>`),
  ];

  const rootRels = [
    `<Relationship Id="rId1" Type="${R_NS}/officeDocument" Target="${xmlEsc(rootTarget)}"/>`,
  ];
  if (docProps) {
    rootRels.push('<Relationship Id="rIdCore" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>');
  }

  const ctOverrides = [
    `<Override PartName="/word/document.xml" ContentType="${mainContentType}"/>`,
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>',
    ...(docProps ? ['<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'] : []),
    ...contentTypeOverrides,
  ];

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  <Default Extension="jpeg" ContentType="image/jpeg"/>
  <Default Extension="gif" ContentType="image/gif"/>
  <Default Extension="webp" ContentType="image/webp"/>
  <Default Extension="bmp" ContentType="image/bmp"/>
  <Default Extension="svg" ContentType="image/svg+xml"/>
  ${ctOverrides.join('\n  ')}
</Types>`;

  const documentXml = documentXmlOverride ?? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}" xmlns:wp="${WP_NS}" xmlns:a="${A_NS}">
  <w:body>
    ${bodyXml}
    <w:sectPr/>
  </w:body>
</w:document>`;

  const entries = [
    { name: '[Content_Types].xml', data: contentTypes, zip64 },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rootRels.join('')}</Relationships>`, zip64 },
    { name: 'word/document.xml', data: documentXml, zip64 },
    { name: 'word/_rels/document.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relEntries.join('')}</Relationships>`, zip64 },
    { name: 'word/styles.xml', data: DEFAULT_STYLES_XML, zip64 },
    { name: 'word/numbering.xml', data: DEFAULT_NUMBERING_XML, zip64 },
  ];

  if (docProps) {
    entries.push({
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  ${docProps.title ? `<dc:title>${xmlEsc(docProps.title)}</dc:title>` : ''}
  ${docProps.author ? `<dc:creator>${xmlEsc(docProps.author)}</dc:creator>` : ''}
  ${docProps.modified ? `<dcterms:modified xsi:type="dcterms:W3CDTF">${xmlEsc(docProps.modified)}</dcterms:modified>` : ''}
</cp:coreProperties>`,
      zip64,
    });
  }

  for (const [entryName, data] of Object.entries(media)) {
    entries.push({ name: entryName, data, method: 0, zip64 });
  }
  for (const ex of extraEntries) {
    entries.push({ zip64, ...ex });
  }
  return buildZip(entries, zipOpts);
}

/** 构造包含全特性（标题/对齐/列表/行内样式/合并表/分页符/5种位图/占位/安全与危险链接/XSS文本）的标准演示 .docx。 */
export function makeFullDocx({ externalProbeUrl = 'http://127.0.0.1:9/r330-ext-never-fetch.png' } = {}) {
  const pngBuf = makePng(16, 16, [0x22, 0x66, 0xbb]);
  const jpgBuf = makeJpeg();
  const gifBuf = makeGif();
  const webpBuf = makeWebp();
  const bmpBuf = makeBmp(4, 4);
  const upperPngBuf = makePng(8, 8, [0x11, 0x99, 0x44]);
  const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>window.__r330Xss=99</script></svg>', 'utf8');
  const fakePngBuf = Buffer.from('<svg>not-a-png</svg>', 'utf8');

  const bodyXml = `
    <w:p><w:pPr><w:pStyle w:val="Heading1"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>R330 主标题演示</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/><w:jc w:val="left"/></w:pPr><w:r><w:t>第二级章节</w:t></w:r></w:p>
    <w:p><w:pPr><w:jc w:val="right"/></w:pPr>
      <w:r><w:t xml:space="preserve">普通正文 </w:t></w:r>
      <w:r><w:rPr><w:b/><w:i/><w:u w:val="single"/><w:strike/><w:color w:val="1A2B3C"/></w:rPr><w:t>复合样式文字</w:t></w:r>
      <w:r><w:br/></w:r>
      <w:r><w:rPr><w:rStyle w:val="Code"/></w:rPr><w:t>const codeSample = 42;</w:t></w:r>
    </w:p>
    <w:p><w:pPr><w:jc w:val="both"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>无序列表项目一</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>有序列表项目一</w:t></w:r></w:p>
    <w:p>
      <w:hyperlink r:id="rIdSafeLink"><w:r><w:t>安全外部链接</w:t></w:r></w:hyperlink>
      <w:r><w:t xml:space="preserve"> | </w:t></w:r>
      <w:hyperlink r:id="rIdBadJs"><w:r><w:t>危险JS链接</w:t></w:r></w:hyperlink>
      <w:r><w:t xml:space="preserve"> | </w:t></w:r>
      <w:hyperlink r:id="rIdBadFile"><w:r><w:t>危险File链接</w:t></w:r></w:hyperlink>
      <w:r><w:t xml:space="preserve"> | </w:t></w:r>
      <w:hyperlink r:id="rIdBadData"><w:r><w:t>危险Data链接</w:t></w:r></w:hyperlink>
      <w:r><w:t xml:space="preserve"> | </w:t></w:r>
      <w:hyperlink r:id="rIdBadMail"><w:r><w:t>禁用Mailto链接</w:t></w:r></w:hyperlink>
    </w:p>
    <w:p><w:r><w:t>&lt;script&gt;window.__r330Xss=1&lt;/script&gt;&lt;img src=x onerror="window.__r330Xss=2"&gt;</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>跨两列表头</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>第三列表头</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>跨两行首格</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>R2C2</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>R2C3</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t>R3C2</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>R3C3</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>${drawingXml('r:embed', 'rIdImgPng', '演示内嵌PNG', 1)}</w:p>
    <w:p>${drawingXml('r:link', 'rIdExtImg', '外部被拦图片', 2)}</w:p>
    <w:p>${drawingXml('r:embed', 'rIdSvgImg', 'SVG不支持图片', 3)}</w:p>
    <w:p><w:r><w:br w:type="page"/></w:r></w:p>
    <w:p><w:r><w:t>分页后正文结束</w:t></w:r></w:p>
  `;

  const buf = buildDocx({
    bodyXml,
    docRels: [
      { id: 'rIdSafeLink', type: `${R_NS}/hyperlink`, target: 'https://example.com/r330-safe', external: true },
      { id: 'rIdBadJs', type: `${R_NS}/hyperlink`, target: 'javascript:alert(1)', external: true },
      { id: 'rIdBadFile', type: `${R_NS}/hyperlink`, target: 'file:///etc/passwd', external: true },
      { id: 'rIdBadData', type: `${R_NS}/hyperlink`, target: 'data:text/html,<script>alert(1)</script>', external: true },
      { id: 'rIdBadMail', type: `${R_NS}/hyperlink`, target: 'mailto:user@example.com', external: true },
      { id: 'rIdImgPng', type: `${R_NS}/image`, target: 'media/image1.png' },
      { id: 'rIdExtImg', type: `${R_NS}/image`, target: externalProbeUrl, external: true },
      { id: 'rIdSvgImg', type: `${R_NS}/image`, target: 'media/vector.svg' },
    ],
    media: {
      'word/media/image1.png': pngBuf,
      'word/media/photo.jpg': jpgBuf,
      'word/media/anim.gif': gifBuf,
      'word/media/pic.webp': webpBuf,
      'word/media/flat.bmp': bmpBuf,
      'word/media/Pic.PNG': upperPngBuf,
      'word/media/vector.svg': svgBuf,
      'word/media/fake.png': fakePngBuf,
    },
  });

  return {
    buf,
    assets: {
      'word/media/image1.png': { bytes: pngBuf, contentType: 'image/png' },
      'word/media/photo.jpg': { bytes: jpgBuf, contentType: 'image/jpeg' },
      'word/media/anim.gif': { bytes: gifBuf, contentType: 'image/gif' },
      'word/media/pic.webp': { bytes: webpBuf, contentType: 'image/webp' },
      'word/media/flat.bmp': { bytes: bmpBuf, contentType: 'image/bmp' },
      'word/media/Pic.PNG': { bytes: upperPngBuf, contentType: 'image/png' },
    },
  };
}

// ---------------------------------------------------------------------------
// 5. OOXML .xlsx 构造器
// ---------------------------------------------------------------------------
export function colIndexToLetter(zeroBased) {
  let n = zeroBased + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const XLSX_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

const DEFAULT_XLSX_STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${XLSX_NS}">
  <numFmts count="3">
    <numFmt numFmtId="164" formatCode="#,##0.00"/>
    <numFmt numFmtId="165" formatCode="0.0%"/>
    <numFmt numFmtId="166" formatCode="yyyy-mm-dd"/>
  </numFmts>
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellXfs count="5">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right"/></xf>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right"/></xf>
    <xf numFmtId="166" fontId="0" fillId="0" borderId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" applyAlignment="1"><alignment horizontal="center"/></xf>
  </cellXfs>
</styleSheet>`;

/**
 * 构造标准 .xlsx Buffer。
 * sheets: [{ name, state?: 'visible'|'hidden'|'veryHidden', type?: 'worksheet'|'chartsheet', sheetXml?: string, rels?: [] }]
 */
export function buildXlsx({
  sheets,
  sharedStringsXml = null,
  stylesXml = DEFAULT_XLSX_STYLES,
  date1904 = false,
  extraEntries = [],
  contentTypeOverrides = [],
  rootTarget = 'xl/workbook.xml',
  mainContentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  zipOpts = {},
  zip64 = false,
} = {}) {
  const wbRels = [
    `<Relationship Id="rIdStyles" Type="${R_NS}/styles" Target="styles.xml"/>`,
  ];
  if (sharedStringsXml) {
    wbRels.push(`<Relationship Id="rIdSst" Type="${R_NS}/sharedStrings" Target="sharedStrings.xml"/>`);
  }

  const sheetTags = [];
  const ctOverrides = [
    `<Override PartName="/xl/workbook.xml" ContentType="${mainContentType}"/>`,
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    ...(sharedStringsXml ? ['<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'] : []),
    ...contentTypeOverrides,
  ];
  const sheetEntries = [];

  sheets.forEach((sh, idx) => {
    const rId = `rIdSh${idx + 1}`;
    const stateAttr = sh.state && sh.state !== 'visible' ? ` state="${sh.state}"` : '';
    sheetTags.push(`<sheet name="${xmlEsc(sh.name)}" sheetId="${idx + 1}"${stateAttr} r:id="${rId}"/>`);
    if (sh.type === 'chartsheet') {
      const target = `chartsheets/sheet${idx + 1}.xml`;
      wbRels.push(`<Relationship Id="${rId}" Type="${R_NS}/chartsheet" Target="${target}"/>`);
      ctOverrides.push(`<Override PartName="/xl/${target}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"/>`);
      sheetEntries.push({
        name: `xl/${target}`,
        data: sh.sheetXml ?? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><chartsheet xmlns="${XLSX_NS}"/>`,
        zip64,
      });
    } else {
      const target = `worksheets/sheet${idx + 1}.xml`;
      wbRels.push(`<Relationship Id="${rId}" Type="${R_NS}/worksheet" Target="${target}"/>`);
      ctOverrides.push(`<Override PartName="/xl/${target}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
      sheetEntries.push({
        name: `xl/${target}`,
        data: sh.sheetXml,
        zip64,
      });
      if (sh.rels && sh.rels.length > 0) {
        const relsXml = sh.rels
          .map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${xmlEsc(r.target)}"${r.external ? ' TargetMode="External"' : ''}/>`)
          .join('');
        sheetEntries.push({
          name: `xl/worksheets/_rels/sheet${idx + 1}.xml.rels`,
          data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relsXml}</Relationships>`,
          zip64,
        });
      }
    }
  });

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${XLSX_NS}" xmlns:r="${R_NS}">
  ${date1904 ? '<workbookPr date1904="1"/>' : '<workbookPr/>'}
  <sheets>${sheetTags.join('')}</sheets>
</workbook>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${ctOverrides.join('\n  ')}
</Types>`;

  const entries = [
    { name: '[Content_Types].xml', data: contentTypes, zip64 },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R_NS}/officeDocument" Target="${xmlEsc(rootTarget)}"/></Relationships>`, zip64 },
    { name: 'xl/workbook.xml', data: workbookXml, zip64 },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRels.join('')}</Relationships>`, zip64 },
    { name: 'xl/styles.xml', data: stylesXml, zip64 },
    ...(sharedStringsXml ? [{ name: 'xl/sharedStrings.xml', data: sharedStringsXml, zip64 }] : []),
    ...sheetEntries,
    ...extraEntries.map((x) => ({ zip64, ...x })),
  ];
  return buildZip(entries, zipOpts);
}

/** 构造完整演示工作簿：3 个 Sheet（visible/hidden/veryHidden）+ 图表表，覆盖全部 7 种单元格类型、注音过滤、超链接、合并格与公式只读。 */
export function makeFullXlsx() {
  // 共享字符串：含东亚注音 <rPh>（不得混入显示值）、XSS 文本与安全/危险链接文案
  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="${XLSX_NS}" count="6" uniqueCount="6">
  <si><t>研发部门</t></si>
  <si><t>东京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></si>
  <si><t>安全超链格</t></si>
  <si><t>危险超链格</t></si>
  <si><t>&lt;script&gt;window.__r330XlsxXss=1&lt;/script&gt;</t></si>
  <si><t>隐藏表首行数据</t></si>
</sst>`;

  // 2026-12-28 的 1900 序列号：46384；1900-02-29 特殊序列号：60
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${XLSX_NS}" xmlns:r="${R_NS}">
  <sheetData>
    <row r="1">
      <c r="A1" t="s" s="4"><v>0</v></c>
      <c r="D1" t="s"><v>1</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2" s="1"><v>1234.5</v></c>
      <c r="C2" s="2"><v>0.125</v></c>
      <c r="D2" s="3"><v>46384</v></c>
      <c r="E2" s="3"><v>60</v></c>
      <c r="F2" t="d"><v>2026-12-28</v></c>
      <c r="G2" t="b"><v>1</v></c>
      <c r="H2" t="e"><v>#DIV/0!</v></c>
    </row>
    <row r="4">
      <c r="A4" t="s"><v>3</v></c>
      <c r="B4"><f>SUM(B2:B3)</f><v>1234.5</v></c>
      <c r="C4"><f>SUM(A2:A5)</f></c>
      <c r="D4" t="b"><v>0</v></c>
      <c r="E4" t="s"><v>4</v></c>
      <c r="G4" t="inlineStr"><is><t>内联文本值</t></is></c>
    </row>
  </sheetData>
  <mergeCells count="2">
    <mergeCell ref="A1:C1"/>
    <mergeCell ref="A2:A3"/>
  </mergeCells>
  <hyperlinks>
    <hyperlink ref="A2" r:id="rIdSafeCellLink"/>
    <hyperlink ref="A4" r:id="rIdBadCellLink"/>
  </hyperlinks>
</worksheet>`;

  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${XLSX_NS}">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>5</v></c>
      <c r="B1"><v>999</v></c>
    </row>
  </sheetData>
</worksheet>`;

  const sheet3Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${XLSX_NS}">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>极隐表内容</t></is></c>
    </row>
  </sheetData>
</worksheet>`;

  return buildXlsx({
    sharedStringsXml,
    sheets: [
      {
        name: '汇总',
        state: 'visible',
        sheetXml: sheet1Xml,
        rels: [
          { id: 'rIdSafeCellLink', type: `${R_NS}/hyperlink`, target: 'https://example.com/xlsx-safe', external: true },
          { id: 'rIdBadCellLink', type: `${R_NS}/hyperlink`, target: 'javascript:alert(1)', external: true },
        ],
      },
      { name: '隐藏表', state: 'hidden', sheetXml: sheet2Xml },
      { name: '极隐表', state: 'veryHidden', sheetXml: sheet3Xml },
      { name: '趋势图表', state: 'visible', type: 'chartsheet' },
    ],
  });
}

/** 构造大型分页/跨页合并测试工作簿（默认 650 行 x 80 列）。 */
export function makeLargeGridXlsx(totalRows = 650, totalCols = 80) {
  const rowParts = [];
  for (let r = 1; r <= totalRows; r += 1) {
    const cells = [];
    // 为控制体积与生成速度，首行、每 50 行和分页边界行填满关键列；第 1 列与第 55 列（BC）每行都有值
    const keyCols = new Set([0, 1, 2, 49, 50, 51, totalCols - 1]);
    if (r <= 5 || r === 200 || r === 201 || r === 401) {
      for (let c = 0; c < totalCols; c += 1) keyCols.add(c);
    }
    for (const c of [...keyCols].sort((a, b) => a - b)) {
      const ref = `${colIndexToLetter(c)}${r}`;
      cells.push(`<c r="${ref}" t="inlineStr"><is><t>R${r}C${c + 1}</t></is></c>`);
    }
    rowParts.push(`<row r="${r}">${cells.join('')}</row>`);
  }

  // 含跨行页边界（第 199..203 行，跨 rowOffset=200）和跨列页边界（第 49..52 列即 AW..AZ，跨 colOffset=50）合并单元格
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${XLSX_NS}">
  <sheetData>${rowParts.join('')}</sheetData>
  <mergeCells count="2">
    <mergeCell ref="A199:B203"/>
    <mergeCell ref="AW1:AZ2"/>
  </mergeCells>
</worksheet>`;

  return buildXlsx({
    sheets: [{ name: '大型数据表', state: 'visible', sheetXml }],
  });
}

// ---------------------------------------------------------------------------
// 6. 隔离工作区与演示会话预置工具
// ---------------------------------------------------------------------------
export function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

export function encodeProjectHash(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

export function registerTrustedWorkspace(homeDir, wsPath) {
  fs.mkdirSync(wsPath, { recursive: true });
  const realWs = fs.realpathSync(wsPath);
  const hash = encodeProjectHash(realWs);
  const projDir = path.join(homeDir, '.claude', 'projects', hash);
  fs.mkdirSync(projDir, { recursive: true });
  writeFileEnsure(path.join(projDir, '.cgui-meta.json'), JSON.stringify({ cwd: realWs, addedAt: Date.now() }) + '\n');

  const claudeJson = path.join(homeDir, '.claude.json');
  let cj = { projects: {} };
  try { cj = JSON.parse(fs.readFileSync(claudeJson, 'utf8')); } catch {}
  cj.projects = cj.projects || {};
  cj.projects[realWs] = { ...(cj.projects[realWs] || {}), hasTrustDialogAccepted: true };
  writeFileEnsure(claudeJson, JSON.stringify(cj, null, 2) + '\n');

  const trustFile = path.join(homeDir, '.claude-gui', 'workspace-trust.json');
  let tr = { trusted: [] };
  try { tr = JSON.parse(fs.readFileSync(trustFile, 'utf8')); } catch {}
  const list = Array.isArray(tr.trusted) ? tr.trusted : [];
  if (!list.includes(realWs)) list.push(realWs);
  writeFileEnsure(trustFile, JSON.stringify({ ...tr, trusted: list }, null, 2) + '\n');

  return { wsPath: realWs, wsName: path.basename(realWs), hash, projDir };
}

/** 预置一个包含普通 Markdown 文档 Write 工具调用的演示会话，用于回归守卫与界面打开入口。 */
export function seedDemoSession({ homeDir, wsPath, label = 'R330_DEMO_SESSION', sid = '11111111-2222-4333-8444-555555553301', guidePath }) {
  const ws = registerTrustedWorkspace(homeDir, wsPath);
  const t0 = Date.now() - 120_000;
  const ts = (sec) => new Date(t0 + sec * 1000).toISOString();
  const base = {
    parentUuid: null,
    isSidechain: false,
    userType: 'external',
    entrypoint: 'cli',
    cwd: ws.wsPath,
    sessionId: sid,
    version: '2.1.341',
    gitBranch: 'main',
  };
  const guideContent = '# R330 既有指南\n\n这是用于回归验证的常规 Markdown 制品。\n';
  const targetGuide = guidePath || path.join(ws.wsPath, 'docs', 'guide.md');
  writeFileEnsure(targetGuide, guideContent);

  const lines = [
    { type: 'summary', summary: label, leafUuid: `a2-${sid}` },
    {
      ...base,
      type: 'user',
      isMeta: false,
      uuid: `u1-${sid}`,
      timestamp: ts(1),
      promptId: 'r330-p1',
      permissionMode: 'default',
      promptSource: 'sdk',
      message: { role: 'user', content: `${label} 生成文档指南` },
    },
    {
      ...base,
      parentUuid: `u1-${sid}`,
      type: 'assistant',
      uuid: `a1-${sid}`,
      timestamp: ts(4),
      requestId: 'req-r330-1',
      message: {
        id: 'msg_r330_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'toolu_r330_write_guide', name: 'Write', input: { file_path: targetGuide, content: guideContent } },
        ],
        usage: { input_tokens: 120, output_tokens: 45 },
      },
    },
    {
      ...base,
      parentUuid: `a1-${sid}`,
      type: 'user',
      uuid: `tr1-${sid}`,
      timestamp: ts(6),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_r330_write_guide', content: 'ok' }],
      },
      toolUseResult: { type: 'create', filePath: targetGuide },
    },
    {
      ...base,
      parentUuid: `tr1-${sid}`,
      type: 'assistant',
      uuid: `a2-${sid}`,
      timestamp: ts(8),
      requestId: 'req-r330-2',
      message: {
        id: 'msg_r330_2',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'R330_GUIDE_READY 已生成 docs/guide.md。' }],
        usage: { input_tokens: 130, output_tokens: 30 },
      },
    },
  ];
  writeFileEnsure(path.join(ws.projDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { ...ws, sid, label, guidePath: targetGuide };
}

/** 在指定临时工作区生成 UI 与基础 API 共用的一整套演示文件。 */
export function populateWorkspaceSamples(wsPath) {
  const files = {};
  files.readme = writeFileEnsure(path.join(wsPath, 'readme.md'), '# R330 工作区说明\n\n既有 Markdown 文本内容 `OK_README`。\n');
  files.samplePng = writeFileEnsure(path.join(wsPath, 'sample.png'), makePng(24, 24, [0x33, 0xaa, 0x55]));
  files.samplePdf = writeFileEnsure(path.join(wsPath, 'sample.pdf'), makePdf());

  const fullDocx = makeFullDocx();
  files.reportDocx = writeFileEnsure(path.join(wsPath, 'report.docx'), fullDocx.buf);
  files.reportDocxAssets = fullDocx.assets;

  files.workbookXlsx = writeFileEnsure(path.join(wsPath, 'workbook.xlsx'), makeFullXlsx());
  files.largeGridXlsx = writeFileEnsure(path.join(wsPath, 'large-grid.xlsx'), makeLargeGridXlsx(650, 80));

  files.clipMp4 = writeFileEnsure(path.join(wsPath, 'clip.mp4'), makeMp4());
  files.toneWav = writeFileEnsure(path.join(wsPath, 'tone.wav'), makeWav(1.0));
  files.videoWebm = writeFileEnsure(path.join(wsPath, 'video.webm'), makeVideoWebm());
  files.audioOnlyWebm = writeFileEnsure(path.join(wsPath, 'audio-only.webm'), makeAudioOnlyWebm());

  // 常见错误降级 UI 样本
  files.encryptedDocx = writeFileEnsure(path.join(wsPath, 'encrypted.docx'), makeOle2Compound(['EncryptionInfo', 'EncryptedPackage']));
  files.legacyDocx = writeFileEnsure(path.join(wsPath, 'legacy.docx'), makeOle2Compound(['WordDocument', '1Table']));
  files.corruptXlsx = writeFileEnsure(path.join(wsPath, 'corrupt.xlsx'), buildZip([{ name: 'xl/workbook.xml', data: '<workbook/>' }], { corruptEocd: true }));
  files.brokenMp4 = writeFileEnsure(path.join(wsPath, 'broken.mp4'), Buffer.from('NOT_A_VALID_MP4_STREAM_DATA_1234567890', 'utf8'));

  return files;
}
