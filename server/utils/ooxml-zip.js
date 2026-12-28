// r330: 只读流式安全 OOXML ZIP 解析器（零第三方依赖、零临时落盘）。
// 严格落实：防 TOCTOU / FIFO 打开、OLE2 魔数分流与现代密码加密区分、EOCD/ZIP64/CD/物理区间重叠与头部一致校验、
// 流式 deflate + 单条/整请求双闸字节与压缩比限制 + 事件循环让出 + CRC32、宏与主部件校验、位图头解析（含 BMP）。
import zlib from 'node:zlib';
import { openRegularFileHandle } from './byte-range.js';

// ── 安全硬限常量 ─────────────────────────────────────────────────────────────
export const MAX_OFFICE_ZIP_BYTES = 25 * 1024 * 1024;           // 源包上限 25 MiB
export const MAX_OFFICE_ENTRIES = 512;                          // ZIP 条目上限
export const MAX_OFFICE_ENTRY_UNCOMPRESSED = 16 * 1024 * 1024;  // 单条目解压上限 16 MiB
export const MAX_OFFICE_TOTAL_UNCOMPRESSED = 64 * 1024 * 1024;  // 单请求总解压上限 64 MiB
export const MAX_OFFICE_COMPRESSION_RATIO = 100;                // 单条/整请求压缩比上限 100:1
export const OFFICE_PARSE_TIMEOUT_MS = 10_000;                  // 文档解析硬限时 10s
export const MAX_OFFICE_ASSET_BYTES = 5 * 1024 * 1024;          // 单张内嵌位图上限 5 MiB
export const MAX_OFFICE_ASSET_DIM = 4096;                       // 单边像素上限
export const MAX_OFFICE_ASSET_PIXELS = 16_000_000;              // 总像素上限
export const MAX_IMAGE_HEADER_PROBE_BYTES = 256 * 1024;         // 单图头探测最大前导字节
export const MAX_OFFICE_PROBE_TOTAL_BYTES = 16 * 1024 * 1024;   // 单请求图片头探测总字节上限

const MAX_OLE2_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_OLE2_DIR_ENTRIES = 128;
const MAX_OLE2_DIFAT_HOPS = 64;
const STREAM_CHUNK_BYTES = 64 * 1024;
const PROBE_INPUT_CHUNK_BYTES = 8 * 1024;
const YIELD_INTERVAL_BYTES = 1024 * 1024;

// 鉴权并取得 fstat 后使用的轻量 CD 元数据缓存（不缓存解压正文）
const CD_CACHE_MAX = 16;
const CD_CACHE_TTL_MS = 15_000;
const cdCache = new Map(); // fingerprint -> { expiresAt, cdOffset, entries, byName, byLower }

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const CTRL_RE = /[\x00-\x1f\x7f]/;

export const ALLOWED_OFFICE_IMAGE_EXTS = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
});

// ── 统一错误类（零路径泄露）──────────────────────────────────────────────────
export class OfficeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'OfficeError';
    this.status = status;
    this.code = code;
  }
}

export class OfficeAbortedError extends Error {
  constructor() {
    super('client aborted');
    this.name = 'OfficeAbortedError';
  }
}

// ── 标准 IEEE 802.3 CRC32（纯 JS 查表，兼容 Node 18/20/22+）──────────────────
const CRC32_TABLE = (() => {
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

export function crc32Update(crc, buf) {
  let c = crc >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

export function crc32Buf(buf) {
  return (crc32Update(0xffffffff, buf) ^ 0xffffffff) >>> 0;
}

export function checkDeadlineAndSignal(deadline, signal) {
  if (signal?.aborted) throw new OfficeAbortedError();
  if (deadline && Date.now() > deadline) {
    throw new OfficeError(504, 'OFFICE_TIMEOUT', '文档解析超时，请稍后重试');
  }
}

async function readExact(fh, buf, offset, length, position) {
  let total = 0;
  while (total < length) {
    const r = await fh.read(buf, offset + total, length - total, position + total);
    if (r.bytesRead === 0) break;
    total += r.bytesRead;
  }
  return total;
}

function toSafeInt(bigVal, overLimitErr = null) {
  if (bigVal < 0n || bigVal > BigInt(Number.MAX_SAFE_INTEGER)) {
    if (overLimitErr) throw overLimitErr;
    throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '办公文档压缩包结构损坏');
  }
  return Number(bigVal);
}

// ── OLE2 魔数分流：精准区分加密现代 Office 与旧版二进制 .doc/.xls ──────────────
async function classifyOle2Archive(fh, fileSize, deadline, signal) {
  if (fileSize < 512) {
    throw new OfficeError(400, 'OFFICE_LEGACY_FORMAT', '暂不支持旧版二进制 Office 文档，请用默认应用打开');
  }
  const header = Buffer.alloc(512);
  const gotHeader = await readExact(fh, header, 0, 512, 0);
  if (gotHeader < 512) {
    throw new OfficeError(400, 'OFFICE_LEGACY_FORMAT', '暂不支持旧版二进制 Office 文档，请用默认应用打开');
  }

  const sectorShift = header.readUInt16LE(30);
  if (sectorShift !== 9 && sectorShift !== 12) {
    throw new OfficeError(400, 'OFFICE_LEGACY_FORMAT', '暂不支持旧版二进制 Office 文档，请用默认应用打开');
  }
  const sectorSize = 1 << sectorShift;
  const entriesPerFatSector = sectorSize >>> 2;
  const firstDirSector = header.readUInt32LE(48);
  const firstDifatSector = header.readUInt32LE(68);
  const numDifatSectors = header.readUInt32LE(72);

  let bytesScanned = 512;
  const readSector = async (secId) => {
    checkDeadlineAndSignal(deadline, signal);
    if (secId >= 0xfffffffa) return null;
    const pos = 512 + secId * sectorSize;
    if (pos < 512 || pos + sectorSize > fileSize) return null;
    if (bytesScanned + sectorSize > MAX_OLE2_SCAN_BYTES) return null;
    const buf = Buffer.alloc(sectorSize);
    const n = await readExact(fh, buf, 0, sectorSize, pos);
    bytesScanned += n;
    return n === sectorSize ? buf : null;
  };

  // 1. 收集 DIFAT 中的 FAT 扇区号列表（先读 Header 内前 109 项）
  const fatSectors = [];
  for (let i = 0; i < 109; i += 1) {
    const s = header.readUInt32LE(76 + i * 4);
    if (s < 0xfffffffa) fatSectors.push(s);
  }
  const visitedDifat = new Set();
  let curDifat = firstDifatSector;
  let difatHops = 0;
  const maxDifat = Math.min(numDifatSectors || 0, MAX_OLE2_DIFAT_HOPS);
  while (curDifat < 0xfffffffa && difatHops < maxDifat) {
    if (visitedDifat.has(curDifat)) break;
    visitedDifat.add(curDifat);
    const secBuf = await readSector(curDifat);
    if (!secBuf) break;
    const slots = entriesPerFatSector - 1;
    for (let i = 0; i < slots; i += 1) {
      const s = secBuf.readUInt32LE(i * 4);
      if (s < 0xfffffffa) fatSectors.push(s);
    }
    curDifat = secBuf.readUInt32LE(slots * 4);
    difatHops += 1;
  }

  const fatCache = new Map();
  const getNextSector = async (secId) => {
    const fatIdx = Math.floor(secId / entriesPerFatSector);
    const offsetInFat = secId % entriesPerFatSector;
    if (fatIdx < 0 || fatIdx >= fatSectors.length) return 0xfffffffe;
    const fatSecId = fatSectors[fatIdx];
    let fatBuf = fatCache.get(fatSecId);
    if (!fatBuf) {
      fatBuf = await readSector(fatSecId);
      if (!fatBuf) return 0xfffffffe;
      fatCache.set(fatSecId, fatBuf);
    }
    return fatBuf.readUInt32LE(offsetInFat * 4);
  };

  // 2. 扫描 Directory 扇区链（最多 128 个 128B 目录项）
  let hasEncryptionInfo = false;
  let hasEncryptedPackage = false;
  let hasStrongEncryptionDataSpace = false;

  const visitedDir = new Set();
  let curDir = firstDirSector;
  let scannedEntries = 0;
  while (curDir < 0xfffffffa && scannedEntries < MAX_OLE2_DIR_ENTRIES) {
    if (visitedDir.has(curDir)) break;
    visitedDir.add(curDir);
    const dirBuf = await readSector(curDir);
    if (!dirBuf) break;
    const perSector = sectorSize >>> 7;
    for (let i = 0; i < perSector && scannedEntries < MAX_OLE2_DIR_ENTRIES; i += 1) {
      scannedEntries += 1;
      const off = i * 128;
      const objType = dirBuf[off + 66];
      if (objType !== 2) continue; // 仅匹配 Stream
      const nameByteLen = dirBuf.readUInt16LE(off + 64);
      if (nameByteLen < 2 || nameByteLen > 64 || (nameByteLen & 1) !== 0) continue;
      const nameStr = dirBuf
        .subarray(off, off + nameByteLen)
        .toString('utf16le')
        .replace(/\0+$/, '')
        .toLowerCase();
      if (nameStr === 'encryptioninfo') hasEncryptionInfo = true;
      else if (nameStr === 'encryptedpackage') hasEncryptedPackage = true;
      else if (nameStr === 'strongencryptiondataspace') hasStrongEncryptionDataSpace = true;
    }
    curDir = await getNextSector(curDir);
  }

  if ((hasEncryptionInfo && hasEncryptedPackage) || hasStrongEncryptionDataSpace) {
    throw new OfficeError(400, 'OFFICE_ENCRYPTED', '文档已加密受密码保护，不支持离线预览');
  }
  throw new OfficeError(400, 'OFFICE_LEGACY_FORMAT', '暂不支持旧版二进制 Office 文档，请用默认应用打开');
}

// ── ZIP 条目路径安全校验（POSIX 风格 + 严禁穿越/反斜杠/盘符/控制字符）───────────
export function isSafeZipEntryName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (CTRL_RE.test(name)) return false;
  if (name.startsWith('/') || name.startsWith('\\') || name.includes('\\')) return false;
  if (/^[A-Za-z]:/.test(name)) return false;
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!trimmed) return false;
  const segs = trimmed.split('/');
  for (const s of segs) {
    if (!s || s === '.' || s === '..') return false;
  }
  return true;
}

function parseZip64ExtraField(extraBuf, { needUncomp, needComp, needOffset, needDisk }) {
  let pos = 0;
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos);
    const dataSize = extraBuf.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + dataSize > extraBuf.length) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '办公文档压缩包扩展字段损坏');
    }
    if (headerId === 0x0001) {
      let cur = pos;
      const end = pos + dataSize;
      const out = {};
      if (needUncomp) {
        if (cur + 8 > end) throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'ZIP64 扩展字段缺失未压缩大小');
        out.uncompSizeBig = extraBuf.readBigUInt64LE(cur);
        cur += 8;
      }
      if (needComp) {
        if (cur + 8 > end) throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'ZIP64 扩展字段缺失压缩大小');
        out.compSizeBig = extraBuf.readBigUInt64LE(cur);
        cur += 8;
      }
      if (needOffset) {
        if (cur + 8 > end) throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'ZIP64 扩展字段缺失偏移量');
        out.localOffsetBig = extraBuf.readBigUInt64LE(cur);
        cur += 8;
      }
      if (needDisk) {
        if (cur + 4 > end) throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'ZIP64 扩展字段缺失分卷号');
        out.diskStart = extraBuf.readUInt32LE(cur);
        cur += 4;
      }
      return out;
    }
    pos += dataSize;
  }
  throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '缺少必需的 ZIP64 扩展字段');
}

function statFingerprint(st) {
  return `${st.dev}:${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`;
}

function getCachedCd(fp) {
  const hit = cdCache.get(fp);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cdCache.delete(fp);
    return null;
  }
  // LRU refresh
  cdCache.delete(fp);
  cdCache.set(fp, hit);
  return hit;
}

function setCachedCd(fp, data) {
  if (cdCache.size >= CD_CACHE_MAX && !cdCache.has(fp)) {
    const oldest = cdCache.keys().next().value;
    cdCache.delete(oldest);
  }
  cdCache.set(fp, { ...data, expiresAt: Date.now() + CD_CACHE_TTL_MS });
}

export function clearOfficeCdCache() {
  cdCache.clear();
}

// ── 解析 EOCD / ZIP64 / Central Directory ────────────────────────────────────
async function parseCentralDirectory(fh, fileSize, deadline, signal) {
  checkDeadlineAndSignal(deadline, signal);

  // 1. 魔数分流
  const magic = Buffer.alloc(Math.min(8, fileSize));
  if (magic.length > 0) {
    await readExact(fh, magic, 0, magic.length, 0);
  }
  if (magic.length >= 8 && magic.equals(OLE2_MAGIC)) {
    await classifyOle2Archive(fh, fileSize, deadline, signal);
  }
  if (magic.length < 4 || magic.readUInt32LE(0) !== 0x04034b50) {
    throw new OfficeError(400, 'OFFICE_NOT_OOXML', '文件不是有效的 OOXML 办公文档');
  }
  if (fileSize < 22) {
    throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '办公文档压缩包结构损坏');
  }

  // 2. 扫描尾部最多 65557 字节定位 EOCD，并严格核对精确尾长
  const tailLen = Math.min(fileSize, 65557);
  const tailPos = fileSize - tailLen;
  const tail = Buffer.alloc(tailLen);
  const gotTail = await readExact(fh, tail, 0, tailLen, tailPos);
  if (gotTail !== tailLen) {
    throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '读取压缩包尾部失败');
  }

  let eocdRel = -1;
  for (let i = tailLen - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (tailPos + i + 22 + commentLen === fileSize) {
        eocdRel = i;
        break;
      }
    }
  }
  if (eocdRel === -1) {
    throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '办公文档压缩包已损坏，无法解析结束目录记录');
  }
  const eocdOffset = tailPos + eocdRel;

  let diskNumber = tail.readUInt16LE(eocdRel + 4);
  let cdStartDisk = tail.readUInt16LE(eocdRel + 6);
  let diskEntries = tail.readUInt16LE(eocdRel + 8);
  let totalEntries = tail.readUInt16LE(eocdRel + 10);
  let cdSize = tail.readUInt32LE(eocdRel + 12);
  let cdOffset = tail.readUInt32LE(eocdRel + 16);
  let cdUpperBound = eocdOffset;

  // 3. ZIP64 解析必须先于 Multi-disk 校验
  let hasZip64 = false;
  if (eocdOffset >= 20) {
    const locOffset = eocdOffset - 20;
    const locBuf = Buffer.alloc(20);
    const gotLoc = await readExact(fh, locBuf, 0, 20, locOffset);
    if (gotLoc === 20 && locBuf.readUInt32LE(0) === 0x07064b50) {
      hasZip64 = true;
      const locDiskStart = locBuf.readUInt32LE(4);
      const z64EocdOffsetBig = locBuf.readBigUInt64LE(8);
      const totalDisks = locBuf.readUInt32LE(16);
      if (totalDisks !== 1 || locDiskStart !== 0) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '不支持多分卷办公文档压缩包');
      }
      const locOffsetBig = BigInt(locOffset);
      if (z64EocdOffsetBig + 56n > locOffsetBig) {
        throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'ZIP64 目录结构损坏');
      }
      const z64Offset = toSafeInt(z64EocdOffsetBig);
      const z64Buf = Buffer.alloc(56);
      const gotZ64 = await readExact(fh, z64Buf, 0, 56, z64Offset);
      if (gotZ64 !== 56 || z64Buf.readUInt32LE(0) !== 0x06064b50) {
        throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'ZIP64 结束记录签名无效');
      }
      const sizeOfZ64 = z64Buf.readBigUInt64LE(4);
      if (z64EocdOffsetBig + 12n + sizeOfZ64 !== locOffsetBig) {
        throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'ZIP64 结束记录长度异常');
      }
      diskNumber = z64Buf.readUInt32LE(16);
      cdStartDisk = z64Buf.readUInt32LE(20);
      const diskEntriesBig = z64Buf.readBigUInt64LE(24);
      const totalEntriesBig = z64Buf.readBigUInt64LE(32);
      const cdSizeBig = z64Buf.readBigUInt64LE(40);
      const cdOffsetBig = z64Buf.readBigUInt64LE(48);

      if (diskNumber !== 0 || cdStartDisk !== 0 || diskEntriesBig !== totalEntriesBig) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '不支持多分卷办公文档压缩包');
      }
      if (totalEntriesBig > BigInt(MAX_OFFICE_ENTRIES)) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '压缩包条目数量超出安全上限');
      }
      if (cdOffsetBig + cdSizeBig > z64EocdOffsetBig) {
        throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'ZIP64 中央目录越界');
      }
      diskEntries = Number(diskEntriesBig);
      totalEntries = Number(totalEntriesBig);
      cdSize = toSafeInt(cdSizeBig);
      cdOffset = toSafeInt(cdOffsetBig);
      cdUpperBound = z64Offset;
    }
  }

  // 4. 统一 Multi-disk 与条目上限检查
  if (!hasZip64) {
    if (diskNumber !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '不支持多分卷办公文档压缩包');
    }
    if (
      diskEntries === 0xffff
      || totalEntries === 0xffff
      || cdSize === 0xffffffff
      || cdOffset === 0xffffffff
    ) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '缺少 ZIP64 定位记录');
    }
    if (totalEntries > MAX_OFFICE_ENTRIES) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '压缩包条目数量超出安全上限');
    }
    if (cdOffset + cdSize > cdUpperBound) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '压缩包中央目录区间越界');
    }
  }

  // 5. 读取并解析完整 Central Directory
  const cdBuf = Buffer.alloc(cdSize);
  const gotCd = await readExact(fh, cdBuf, 0, cdSize, cdOffset);
  if (gotCd !== cdSize) {
    throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '读取中央目录失败');
  }

  const entries = [];
  const byName = new Map();
  const byLower = new Map();
  let cursor = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    checkDeadlineAndSignal(deadline, signal);
    if (cursor + 46 > cdSize || cdBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '压缩包中央目录条目损坏');
    }
    const versionMadeBy = cdBuf.readUInt16LE(cursor + 4);
    const flags = cdBuf.readUInt16LE(cursor + 8);
    const method = cdBuf.readUInt16LE(cursor + 10);
    const crc32 = cdBuf.readUInt32LE(cursor + 16);
    let compSize = cdBuf.readUInt32LE(cursor + 20);
    let uncompSize = cdBuf.readUInt32LE(cursor + 24);
    const nameLen = cdBuf.readUInt16LE(cursor + 28);
    const extraLen = cdBuf.readUInt16LE(cursor + 30);
    const commentLen = cdBuf.readUInt16LE(cursor + 32);
    let diskStart = cdBuf.readUInt16LE(cursor + 34);
    const extAttr = cdBuf.readUInt32LE(cursor + 38);
    let localHeaderOffset = cdBuf.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdSize) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '中央目录条目长度越界');
    }

    // 加密与危险标志位检查
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
      throw new OfficeError(400, 'OFFICE_ENCRYPTED', '文档压缩包已加密，不支持离线预览');
    }
    if ((flags & 0x2000) !== 0) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '文档压缩包含屏蔽本地头标志，已拒绝');
    }
    if (method !== 0 && method !== 8) {
      throw new OfficeError(400, 'OFFICE_UNSUPPORTED_METHOD', '文档使用了不支持的压缩算法');
    }

    const nameBuf = Buffer.from(cdBuf.subarray(cursor + 46, cursor + 46 + nameLen));
    const extraBuf = cdBuf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);

    if (
      uncompSize === 0xffffffff
      || compSize === 0xffffffff
      || localHeaderOffset === 0xffffffff
      || diskStart === 0xffff
    ) {
      const z64 = parseZip64ExtraField(extraBuf, {
        needUncomp: uncompSize === 0xffffffff,
        needComp: compSize === 0xffffffff,
        needOffset: localHeaderOffset === 0xffffffff,
        needDisk: diskStart === 0xffff,
      });
      if (z64.uncompSizeBig !== undefined) {
        if (z64.uncompSizeBig > BigInt(MAX_OFFICE_ENTRY_UNCOMPRESSED)) {
          throw new OfficeError(413, 'OFFICE_TOO_LARGE', '文档单条目解压体积超过 16 MiB 上限');
        }
        uncompSize = Number(z64.uncompSizeBig);
      }
      if (z64.compSizeBig !== undefined) {
        compSize = toSafeInt(
          z64.compSizeBig,
          new OfficeError(413, 'OFFICE_TOO_LARGE', '文档体积超出安全上限'),
        );
      }
      if (z64.localOffsetBig !== undefined) {
        localHeaderOffset = toSafeInt(z64.localOffsetBig);
      }
      if (z64.diskStart !== undefined) {
        diskStart = z64.diskStart;
      }
    }

    if (diskStart !== 0) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '不支持多分卷办公文档压缩包');
    }
    if (uncompSize > MAX_OFFICE_ENTRY_UNCOMPRESSED) {
      throw new OfficeError(413, 'OFFICE_TOO_LARGE', '文档单条目解压体积超过 16 MiB 上限');
    }
    if (method === 0 && compSize !== uncompSize) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '无压缩条目声明尺寸不一致');
    }

    // 严格 UTF-8 解码条目名（含未置 bit11 且带 >0x7F 字节同样严格校验，拒绝替换字符混淆）
    let name;
    try {
      name = UTF8_FATAL_DECODER.decode(nameBuf);
    } catch {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '压缩包条目名称编码无效');
    }

    // 跨平台符号链接、重解析点与特殊设备条目拦截（Unix=3 / macOS Darwin=19 / Windows DOS=0, NTFS=10）
    const hostOs = versionMadeBy >>> 8;
    if (hostOs === 3 || hostOs === 19) {
      const unixType = (extAttr >>> 16) & 0o170000;
      if (
        unixType === 0o120000 // symlink
        || unixType === 0o010000 // FIFO
        || unixType === 0o060000 // block device
        || unixType === 0o020000 // char device
        || unixType === 0o140000 // socket
      ) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '压缩包含符号链接或特殊设备条目，已拒绝');
      }
    } else if (hostOs === 0 || hostOs === 10) {
      if ((extAttr & 0x0400) !== 0) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '压缩包含 Windows 重解析点或符号链接条目，已拒绝');
      }
    }

    if (!isSafeZipEntryName(name)) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '压缩包含非法条目路径，已拒绝');
    }

    const lower = name.toLowerCase();
    if (byLower.has(lower)) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '压缩包存在重复或大小写碰撞条目，已拒绝');
    }

    const entry = {
      name,
      lower,
      nameBuf,
      flags,
      method,
      crc32,
      compSize,
      uncompSize,
      localHeaderOffset,
      nextBoundary: cdOffset,
    };
    entries.push(entry);
    byName.set(name, entry);
    byLower.set(lower, entry);
    cursor = recordEnd;
  }

  // 遍历完 CD 精确收尾核验
  if (entries.length !== totalEntries || cursor !== cdSize) {
    throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '压缩包中央目录条目数与长度不匹配');
  }

  // 物理字节区间唯一性与不重叠初检
  const sorted = [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
  for (let i = 0; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const nextOff = i + 1 < sorted.length ? sorted[i + 1].localHeaderOffset : cdOffset;
    if (cur.localHeaderOffset < 0 || cur.localHeaderOffset >= nextOff) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '压缩包条目物理区间重叠，已拒绝');
    }
    const minEnd = cur.localHeaderOffset + 30 + cur.nameBuf.length + cur.compSize;
    if (minEnd > nextOff) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '压缩包条目数据区间越界或重叠，已拒绝');
    }
    cur.nextBoundary = nextOff;
  }

  return { cdOffset, entries, byName, byLower };
}

// ── 宏文件清单预检 ──────────────────────────────────────────────────────────
const MACRO_BASENAMES = new Set(['vbaproject.bin', 'vbadata.xml']);

export function assertNoMacroEntries(archive) {
  for (const entry of archive.entries) {
    const low = entry.lower;
    const base = low.includes('/') ? low.slice(low.lastIndexOf('/') + 1) : low;
    if (
      MACRO_BASENAMES.has(base)
      || low.startsWith('xl/macrosheets/')
      || low.startsWith('xl/intlmacrosheets/')
    ) {
      throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '暂不支持包含宏的办公文档，请用默认应用打开');
    }
  }
}

// ── 位图文件头尺寸与魔数校验（支持 png/jpg/jpeg/gif/webp/bmp）──────────────────
export function inspectImageHeader(buf, ext) {
  const b = buf instanceof Uint8Array ? buf : null;
  if (!b || b.length < 10) return null;
  const e = String(ext || '').toLowerCase();
  const u16be = (i) => (b[i] << 8) | b[i + 1];
  const u32be = (i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  const u16le = (i) => b[i] | (b[i + 1] << 8);
  const u24le = (i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
  const u32le = (i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
  const i32le = (i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) | 0;

  if (e === 'png') {
    if (
      b.length < 24
      || b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4e || b[3] !== 0x47
      || b[4] !== 0x0d || b[5] !== 0x0a || b[6] !== 0x1a || b[7] !== 0x0a
      || b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52
    ) return null;
    const w = u32be(16);
    const h = u32be(20);
    return (w > 0 && h > 0) ? { w, h, contentType: 'image/png' } : null;
  }

  if (e === 'gif') {
    if (
      b.length < 10
      || b[0] !== 0x47 || b[1] !== 0x49 || b[2] !== 0x46
      || b[3] !== 0x38 || (b[4] !== 0x37 && b[4] !== 0x39) || b[5] !== 0x61
    ) return null;
    const w = u16le(6);
    const h = u16le(8);
    return (w > 0 && h > 0) ? { w, h, contentType: 'image/gif' } : null;
  }

  if (e === 'webp') {
    if (
      b.length < 16
      || b[0] !== 0x52 || b[1] !== 0x49 || b[2] !== 0x46 || b[3] !== 0x46
      || b[8] !== 0x57 || b[9] !== 0x45 || b[10] !== 0x42 || b[11] !== 0x50
    ) return null;
    const four = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (four === 'VP8X' && b.length >= 30) {
      const w = u24le(24) + 1;
      const h = u24le(27) + 1;
      return (w > 0 && h > 0) ? { w, h, contentType: 'image/webp' } : null;
    }
    if (four === 'VP8 ' && b.length >= 30) {
      const w = u16le(26) & 0x3fff;
      const h = u16le(28) & 0x3fff;
      return (w > 0 && h > 0) ? { w, h, contentType: 'image/webp' } : null;
    }
    if (four === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
      const n = u32le(21);
      const w = (n & 0x3fff) + 1;
      const h = ((n >>> 14) & 0x3fff) + 1;
      return (w > 0 && h > 0) ? { w, h, contentType: 'image/webp' } : null;
    }
    return null;
  }

  if (e === 'bmp') {
    if (b.length < 26 || b[0] !== 0x42 || b[1] !== 0x4d) return null;
    const dibSize = u32le(14);
    if (dibSize >= 40) {
      const w = i32le(18);
      const rawH = i32le(22);
      if (w <= 0 || rawH === 0 || rawH === -2147483648) return null;
      return { w, h: Math.abs(rawH), contentType: 'image/bmp' };
    }
    if (dibSize === 12) {
      const w = u16le(18);
      const h = u16le(20);
      return (w > 0 && h > 0) ? { w, h, contentType: 'image/bmp' } : null;
    }
    return null;
  }

  if (e === 'jpg' || e === 'jpeg') {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
    let i = 2;
    while (i + 1 < b.length) {
      while (i < b.length && b[i] !== 0xff) i += 1;
      while (i < b.length && b[i] === 0xff) i += 1;
      if (i >= b.length) return null;
      const marker = b[i];
      i += 1;
      if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS without SOF
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (i + 2 > b.length) return null;
      const segLen = u16be(i);
      if (segLen < 2) return null;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (i + 7 > b.length) return null;
        const h = u16be(i + 3);
        const w = u16be(i + 5);
        return (w > 0 && h > 0) ? { w, h, contentType: 'image/jpeg' } : null;
      }
      i += segLen;
    }
    return null;
  }

  return null;
}

export function isImageWithinLimits(dims) {
  if (!dims) return false;
  return (
    dims.w > 0
    && dims.h > 0
    && dims.w <= MAX_OFFICE_ASSET_DIM
    && dims.h <= MAX_OFFICE_ASSET_DIM
    && dims.w * dims.h <= MAX_OFFICE_ASSET_PIXELS
  );
}

// ── 供业务层调用的只读安全 ZIP 句柄封装 ──────────────────────────────────────
export class SafeOoxmlArchive {
  constructor(fh, stat, cd, { deadline, signal }) {
    this.fh = fh;
    this.stat = stat;
    this.cdOffset = cd.cdOffset;
    this.entries = cd.entries;
    this.byName = cd.byName;
    this.byLower = cd.byLower;
    this.deadline = deadline;
    this.signal = signal;
    this.closed = false;
    // 本次 HTTP 请求累计实测解压与已提交密文字节（单请求 64 MiB / 16 MiB 探头 & 100:1 双闸）
    this.budget = {
      totalOut: 0,
      probeTotalOut: 0,
      totalCompCommitted: 0,
      committedEntries: new Set(),
      maxTotalOut: MAX_OFFICE_TOTAL_UNCOMPRESSED,
      maxProbeTotalOut: MAX_OFFICE_PROBE_TOTAL_BYTES,
    };
  }

  getEntry(name) {
    if (typeof name !== 'string' || !name) return null;
    const clean = name.startsWith('/') ? name.slice(1) : name;
    return this.byName.get(clean) || null;
  }

  hasEntry(name) {
    return this.getEntry(name) !== null;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.fh.close().catch(() => {});
  }

  async _verifyAndLocateLocalData(entry) {
    checkDeadlineAndSignal(this.deadline, this.signal);
    const lfh = Buffer.alloc(30);
    const gotLfh = await readExact(this.fh, lfh, 0, 30, entry.localHeaderOffset);
    if (gotLfh !== 30 || lfh.readUInt32LE(0) !== 0x04034b50) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '本地文件头签名损坏');
    }
    const lfhFlags = lfh.readUInt16LE(6);
    const lfhMethod = lfh.readUInt16LE(8);
    const lfhCrc = lfh.readUInt32LE(14);
    let lfhComp = lfh.readUInt32LE(18);
    let lfhUncomp = lfh.readUInt32LE(22);
    const lfhNameLen = lfh.readUInt16LE(26);
    const lfhExtraLen = lfh.readUInt16LE(28);

    // 关键标志位（加密/强加密/Data Descriptor/UTF-8/屏蔽本地头）与方法、原始名称须与 CD 严格一致
    const FLAG_MASK = 0x2849;
    if (
      (lfhFlags & FLAG_MASK) !== (entry.flags & FLAG_MASK)
      || lfhMethod !== entry.method
      || lfhNameLen !== entry.nameBuf.length
    ) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '本地文件头与中央目录元数据不一致');
    }

    const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataStart > entry.nextBoundary || dataEnd > entry.nextBoundary) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '本地条目数据区间与相邻条目重叠');
    }

    const lfhNameBuf = Buffer.alloc(lfhNameLen);
    const gotName = await readExact(this.fh, lfhNameBuf, 0, lfhNameLen, entry.localHeaderOffset + 30);
    if (gotName !== lfhNameLen || !lfhNameBuf.equals(entry.nameBuf)) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '本地文件头条目名与中央目录不一致');
    }

    if (lfhExtraLen > 0 && (lfhComp === 0xffffffff || lfhUncomp === 0xffffffff)) {
      const lfhExtra = Buffer.alloc(lfhExtraLen);
      const gotExtra = await readExact(this.fh, lfhExtra, 0, lfhExtraLen, entry.localHeaderOffset + 30 + lfhNameLen);
      if (gotExtra !== lfhExtraLen) {
        throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '读取本地扩展字段失败');
      }
      const z64 = parseZip64ExtraField(lfhExtra, {
        needUncomp: lfhUncomp === 0xffffffff,
        needComp: lfhComp === 0xffffffff,
        needOffset: false,
        needDisk: false,
      });
      if (z64.uncompSizeBig !== undefined) {
        lfhUncomp = toSafeInt(
          z64.uncompSizeBig,
          new OfficeError(413, 'OFFICE_TOO_LARGE', '文档单条目体积超限'),
        );
      }
      if (z64.compSizeBig !== undefined) {
        lfhComp = toSafeInt(z64.compSizeBig);
      }
    }

    const hasDataDescriptor = (entry.flags & 0x0008) !== 0;
    if (!hasDataDescriptor) {
      if (lfhCrc !== entry.crc32 || lfhComp !== entry.compSize || lfhUncomp !== entry.uncompSize) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '本地文件头与中央目录长度或校验和不一致');
      }
    } else {
      const crcOk = lfhCrc === 0 || lfhCrc === entry.crc32;
      const compOk = lfhComp === 0 || lfhComp === entry.compSize;
      const uncompOk = lfhUncomp === 0 || lfhUncomp === entry.uncompSize;
      if (!crcOk || !compOk || !uncompOk) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', 'Data Descriptor 条目本地头与中央目录不一致');
      }
    }

    return { dataStart, dataEnd };
  }

  /**
   * 按分块流式解压条目并喂给 onChunk(chunk)。
   * - 支持 stopAfterBytes 硬截断（在 inflater.on('data') 立即截断并销毁解压流，消除早停延迟放大）；
   * - onChunk 可返回 { stop: true } 触发有界主动早停（立即销毁解压流并跳过未读尾部 CRC 核对）；
   * - 熔断与 signal.abort 一律以错误对象 destroy 解压流，并同时监听 close 事件防止 Promise 挂起；
   * - 完整消费路径结束时严格核对实际字节数与 CRC32；每累计产出 1 MiB 让出事件循环。
   */
  async streamEntry(entryOrName, onChunk, {
    maxEntryBytes = MAX_OFFICE_ENTRY_UNCOMPRESSED,
    tooLargeError = null,
    countInBudget = true,
    isProbe = false,
    stopAfterBytes = null,
    inputChunkBytes = STREAM_CHUNK_BYTES,
  } = {}) {
    const entry = typeof entryOrName === 'string' ? this.getEntry(entryOrName) : entryOrName;
    if (!entry) {
      throw new OfficeError(404, 'OFFICE_ASSET_NOT_FOUND', '文档内指定条目不存在');
    }
    const overErr = tooLargeError || new OfficeError(413, 'OFFICE_TOO_LARGE', '文档单条目解压体积超过 16 MiB 上限');
    if (entry.uncompSize > maxEntryBytes) {
      throw overErr;
    }

    const { dataStart } = await this._verifyAndLocateLocalData(entry);

    if (countInBudget && !this.budget.committedEntries.has(entry.name)) {
      this.budget.committedEntries.add(entry.name);
      this.budget.totalCompCommitted += entry.compSize;
    }

    const effectiveStopAfter = (typeof stopAfterBytes === 'number' && stopAfterBytes > 0) ? stopAfterBytes : null;
    const chunkSize = Math.max(1024, Math.min(STREAM_CHUNK_BYTES, inputChunkBytes || STREAM_CHUNK_BYTES));

    let entryOut = 0;
    let crc = 0xffffffff;
    let sinceYield = 0;
    let stoppedEarly = false;

    const entryRatioLimit = MAX_OFFICE_COMPRESSION_RATIO * Math.max(entry.compSize, 1024);
    const probeBudgetErr = () => new OfficeError(413, 'OFFICE_ASSET_TOO_LARGE', '文档内嵌图片头探测累计体积超过 16 MiB 上限');

    const handleOutputChunk = async (chunk) => {
      if (!chunk || chunk.length === 0 || stoppedEarly) return;
      checkDeadlineAndSignal(this.deadline, this.signal);
      let slice = chunk;
      let hitLimitHere = false;
      if (effectiveStopAfter !== null && entryOut + slice.length >= effectiveStopAfter) {
        const need = Math.max(0, effectiveStopAfter - entryOut);
        slice = need < slice.length ? slice.subarray(0, need) : slice;
        hitLimitHere = true;
      }
      if (slice.length > 0) {
        entryOut += slice.length;
        if (countInBudget) {
          this.budget.totalOut += slice.length;
        }
        if (isProbe) {
          this.budget.probeTotalOut += slice.length;
          if (this.budget.probeTotalOut > this.budget.maxProbeTotalOut) {
            throw probeBudgetErr();
          }
        }
        if (entryOut > maxEntryBytes) throw overErr;
        if (countInBudget && this.budget.totalOut > this.budget.maxTotalOut) {
          throw new OfficeError(413, 'OFFICE_TOO_LARGE', '文档总解压体积超过 64 MiB 安全上限');
        }
        if (entryOut > entryRatioLimit) {
          throw new OfficeError(400, 'OFFICE_ZIP_BOMB', '检测到异常高压缩比压缩炸弹，已中止解析');
        }
        if (countInBudget) {
          const globalRatioLimit = MAX_OFFICE_COMPRESSION_RATIO * Math.max(this.budget.totalCompCommitted, 1024);
          if (this.budget.totalOut > globalRatioLimit) {
            throw new OfficeError(400, 'OFFICE_ZIP_BOMB', '检测到累计高压缩比压缩炸弹，已中止解析');
          }
        }

        crc = crc32Update(crc, slice);
        const res = await onChunk(slice);
        if (res && res.stop === true) {
          stoppedEarly = true;
          return;
        }
      }
      if (hitLimitHere) {
        stoppedEarly = true;
        return;
      }

      sinceYield += slice.length;
      if (sinceYield >= YIELD_INTERVAL_BYTES) {
        sinceYield = 0;
        await new Promise((r) => setImmediate(r));
        checkDeadlineAndSignal(this.deadline, this.signal);
      }
    };

    if (entry.method === 0) {
      // Stored: 直接按分块读取，并在达到 stopAfterBytes 时立即停止
      let remaining = entry.compSize;
      let pos = dataStart;
      const chunkBuf = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(remaining, 1)));
      while (remaining > 0 && !stoppedEarly) {
        checkDeadlineAndSignal(this.deadline, this.signal);
        let toRead = Math.min(chunkSize, remaining);
        if (effectiveStopAfter !== null) {
          const leftNeeded = effectiveStopAfter - entryOut;
          if (leftNeeded <= 0) {
            stoppedEarly = true;
            break;
          }
          toRead = Math.min(toRead, leftNeeded);
        }
        const n = await readExact(this.fh, chunkBuf, 0, toRead, pos);
        if (n !== toRead) {
          throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '读取压缩包条目时提前遇到文件尾');
        }
        pos += n;
        remaining -= n;
        await handleOutputChunk(Buffer.from(chunkBuf.subarray(0, n)));
      }
    } else {
      // Deflate (method === 8): 流式 InflateRaw，在 data 事件即刻熔断（带错误对象 destroy）并支持 stopAfterBytes 立即早停
      const inflater = zlib.createInflateRaw({ chunkSize });
      let inflateErr = null;
      let limitErr = null;
      let abortErr = null;
      let hitByteLimit = false;
      let previewEntryOut = 0;
      let previewBudgetOut = this.budget.totalOut;
      let previewProbeOut = this.budget.probeTotalOut;
      const globalRatioLimit = MAX_OFFICE_COMPRESSION_RATIO * Math.max(this.budget.totalCompCommitted, 1024);
      const pendingChunks = [];

      const onSignalAbort = () => {
        abortErr = new OfficeAbortedError();
        if (!inflater.destroyed) {
          try { inflater.destroy(abortErr); } catch {}
        }
      };
      if (this.signal) {
        if (this.signal.aborted) {
          onSignalAbort();
        } else {
          this.signal.addEventListener('abort', onSignalAbort, { once: true });
        }
      }

      const failInflate = (err) => {
        limitErr = err;
        pendingChunks.length = 0;
        if (!inflater.destroyed) {
          try { inflater.destroy(err); } catch {}
        }
      };

      inflater.on('data', (c) => {
        if (limitErr || abortErr || hitByteLimit || stoppedEarly) return;
        let piece = c;
        let reachedStop = false;
        if (effectiveStopAfter !== null && previewEntryOut + piece.length >= effectiveStopAfter) {
          const need = Math.max(0, effectiveStopAfter - previewEntryOut);
          piece = need < piece.length ? piece.subarray(0, need) : piece;
          reachedStop = true;
        }
        previewEntryOut += piece.length;
        if (countInBudget) previewBudgetOut += piece.length;
        if (isProbe) {
          previewProbeOut += piece.length;
          if (previewProbeOut > this.budget.maxProbeTotalOut) {
            failInflate(probeBudgetErr());
            return;
          }
        }
        if (previewEntryOut > maxEntryBytes) {
          failInflate(overErr);
          return;
        }
        if (countInBudget && previewBudgetOut > this.budget.maxTotalOut) {
          failInflate(new OfficeError(413, 'OFFICE_TOO_LARGE', '文档总解压体积超过 64 MiB 安全上限'));
          return;
        }
        if (previewEntryOut > entryRatioLimit) {
          failInflate(new OfficeError(400, 'OFFICE_ZIP_BOMB', '检测到异常高压缩比压缩炸弹，已中止解析'));
          return;
        }
        if (countInBudget && previewBudgetOut > globalRatioLimit) {
          failInflate(new OfficeError(400, 'OFFICE_ZIP_BOMB', '检测到累计高压缩比压缩炸弹，已中止解析'));
          return;
        }
        if (piece.length > 0) pendingChunks.push(piece);
        if (reachedStop) {
          hitByteLimit = true;
          if (!inflater.destroyed) {
            try { inflater.destroy(); } catch {}
          }
        }
      });
      inflater.on('error', (err) => { inflateErr = err; });

      const drainPending = async () => {
        if (abortErr) throw abortErr;
        if (limitErr) throw limitErr;
        while (pendingChunks.length > 0 && !stoppedEarly) {
          if (abortErr) throw abortErr;
          if (limitErr) throw limitErr;
          const next = pendingChunks.shift();
          await handleOutputChunk(next);
        }
        if (abortErr) throw abortErr;
        if (limitErr) throw limitErr;
        if (hitByteLimit) stoppedEarly = true;
      };

      const feedSlice = (slice) => new Promise((resolve, reject) => {
        if (abortErr) return reject(abortErr);
        if (limitErr) return reject(limitErr);
        if (hitByteLimit || stoppedEarly || inflater.destroyed) return resolve();
        if (inflateErr) return reject(inflateErr);

        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          inflater.removeListener('error', onErr);
          inflater.removeListener('close', onClose);
          if (err) reject(err);
          else resolve();
        };
        const onErr = (e) => finish(abortErr || limitErr || e);
        const onClose = () => {
          if (abortErr) finish(abortErr);
          else if (limitErr) finish(limitErr);
          else if (hitByteLimit || stoppedEarly) finish(null);
          else finish(inflateErr || new Error('inflate stream closed unexpectedly'));
        };
        inflater.once('error', onErr);
        inflater.once('close', onClose);
        inflater.write(slice, (err) => {
          if (abortErr) finish(abortErr);
          else if (limitErr) finish(limitErr);
          else if (hitByteLimit || stoppedEarly) finish(null);
          else if (err) finish(err);
          else finish(null);
        });
      });

      const finishInflate = () => new Promise((resolve, reject) => {
        if (abortErr) return reject(abortErr);
        if (limitErr) return reject(limitErr);
        if (hitByteLimit || stoppedEarly || inflater.destroyed) return resolve();
        if (inflateErr) return reject(inflateErr);

        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          inflater.removeListener('error', onErr);
          inflater.removeListener('end', onEnd);
          inflater.removeListener('close', onClose);
          if (err) reject(err);
          else resolve();
        };
        const onErr = (e) => finish(abortErr || limitErr || e);
        const onEnd = () => finish(abortErr || limitErr || null);
        const onClose = () => {
          if (abortErr) finish(abortErr);
          else if (limitErr) finish(limitErr);
          else if (hitByteLimit || stoppedEarly) finish(null);
          else finish(inflateErr || null);
        };
        inflater.once('error', onErr);
        inflater.once('end', onEnd);
        inflater.once('close', onClose);
        inflater.end();
      });

      try {
        let remaining = entry.compSize;
        let pos = dataStart;
        const readBuf = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(remaining, 1)));
        while (remaining > 0 && !stoppedEarly && !hitByteLimit) {
          checkDeadlineAndSignal(this.deadline, this.signal);
          const toRead = Math.min(chunkSize, remaining);
          const n = await readExact(this.fh, readBuf, 0, toRead, pos);
          if (n !== toRead) {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '读取压缩数据流时提前遇到文件尾');
          }
          pos += n;
          remaining -= n;
          try {
            await feedSlice(Buffer.from(readBuf.subarray(0, n)));
          } catch (err) {
            if (abortErr) throw abortErr;
            if (limitErr) throw limitErr;
            if (err instanceof OfficeError || err instanceof OfficeAbortedError) throw err;
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '办公文档压缩流损坏，无法解压');
          }
          if (abortErr) throw abortErr;
          if (limitErr) throw limitErr;
          if (inflateErr && !hitByteLimit) {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '办公文档压缩流损坏，无法解压');
          }
          await drainPending();
        }
        if (!stoppedEarly && !hitByteLimit) {
          try {
            await finishInflate();
          } catch (err) {
            if (abortErr) throw abortErr;
            if (limitErr) throw limitErr;
            if (err instanceof OfficeError || err instanceof OfficeAbortedError) throw err;
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '办公文档压缩流不完整');
          }
          if (abortErr) throw abortErr;
          if (limitErr) throw limitErr;
          if (inflateErr && !hitByteLimit) {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '办公文档压缩流损坏');
          }
          await drainPending();
        }
      } finally {
        if (this.signal) {
          try { this.signal.removeEventListener('abort', onSignalAbort); } catch {}
        }
        try { if (!inflater.destroyed) inflater.destroy(); } catch {}
      }
    }

    if (!stoppedEarly) {
      const actualCrc = (crc ^ 0xffffffff) >>> 0;
      if (entryOut !== entry.uncompSize || actualCrc !== entry.crc32) {
        throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', '压缩包条目校验和或解压长度不匹配');
      }
    }

    return { bytesOut: entryOut, stoppedEarly };
  }

  /** 读取条目全部字节到 Buffer（受 maxEntryBytes 与整次请求 64 MiB / 100:1 双闸保护）。 */
  async readEntryBuffer(entryOrName, opts = {}) {
    const chunks = [];
    await this.streamEntry(entryOrName, (chunk) => {
      chunks.push(chunk);
    }, opts);
    return Buffer.concat(chunks);
  }

  /**
   * 仅读取条目用于识别位图头的前导字节后在 inflater.on('data') 立即早停（8 KiB 小输入分块，
   * 计入单请求 16 MiB 探头预算与 64 MiB 总解压预算，防止放大 DoS）。
   */
  async probeEntryHeader(entryOrName, maxProbeBytes = MAX_IMAGE_HEADER_PROBE_BYTES) {
    const cap = Math.max(64, Math.min(MAX_IMAGE_HEADER_PROBE_BYTES, maxProbeBytes));
    const chunks = [];
    await this.streamEntry(entryOrName, (chunk) => {
      chunks.push(chunk);
    }, {
      maxEntryBytes: MAX_OFFICE_ASSET_BYTES,
      tooLargeError: new OfficeError(413, 'OFFICE_ASSET_TOO_LARGE', '内嵌图片体积超过 5 MiB 上限'),
      countInBudget: true,
      isProbe: true,
      stopAfterBytes: cap,
      inputChunkBytes: PROBE_INPUT_CHUNK_BYTES,
    });
    return Buffer.concat(chunks);
  }
}

/**
 * 打开并校验 OOXML 压缩包（防 TOCTOU 打开 + 25 MiB 上限 + OLE2/ZIP64/CD 校验 + 15s CD 轻量缓存）。
 */
export async function openSafeOoxmlArchive(realPath, {
  deadline = Date.now() + OFFICE_PARSE_TIMEOUT_MS,
  signal = null,
  platform = process.platform,
} = {}) {
  checkDeadlineAndSignal(deadline, signal);
  const opened = await openRegularFileHandle(realPath, { platform });
  if (!opened.ok) {
    if (opened.kind === 'forbidden') {
      throw new OfficeError(403, 'OFFICE_FORBIDDEN', '该路径受安全策略保护或指向符号链接，禁止访问');
    }
    if (opened.kind === 'not_found') {
      throw new OfficeError(404, 'OFFICE_NOT_FOUND', '目标办公文档不存在');
    }
    throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '目标路径不是可读取的普通文件');
  }

  const { fh, stat } = opened;
  try {
    if (stat.size > BigInt(MAX_OFFICE_ZIP_BYTES)) {
      throw new OfficeError(413, 'OFFICE_TOO_LARGE', '办公文档文件体积超过 25 MiB 上限');
    }
    const fileSize = Number(stat.size);
    const fp = statFingerprint(stat);
    let cd = getCachedCd(fp);
    if (!cd) {
      cd = await parseCentralDirectory(fh, fileSize, deadline, signal);
      setCachedCd(fp, cd);
    }
    return new SafeOoxmlArchive(fh, stat, cd, { deadline, signal });
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}
