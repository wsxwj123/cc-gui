// r331b: 免 VPN 按锁受管 Chromium 下载器 + 流式两趟安全 ZIP 解压器（零第三方依赖）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  ManagedBrowserError,
  isAllowedDownloadIp,
  isPureIpHost,
  lookupWithTimeout,
  managedRuntimeRoot,
  parseSafeJson,
} from '../utils/managed-browser-guard.js';
import { detectBrowsers } from './managed-browser-detect.js';
import { isWindowsReservedPathSegment } from '../utils/win-reserved.js';
import { atomicWriteJsonSync } from '../utils/atomic-json.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCK_FILE_PATH = path.resolve(__dirname, '..', '..', 'vendor', 'managed-browser.lock.json');

const MIN_DISK_FREE_BYTES = 1024 * 1024 * 1024; // 1024 MiB
const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024;   // 400 MiB
const HEADERS_TIMEOUT_MS = 8_000;
const STREAM_STALL_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const MAX_PROGRESS_STREAMS = 8;
const SSE_HEARTBEAT_MS = 25_000;

// ZIP 安全边界默认上限（锁文件仅可在有界区间内覆写：单文件 <= 512 MiB，压缩比 <= 32:1）
const DEFAULT_MAX_ZIP_ENTRIES = 10_000;
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const HARD_MAX_ENTRY_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_RATIO = 20;
const HARD_MAX_RATIO = 32;
const MAX_SYMLINK_HOPS = 16;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

// ── 纯 JS CRC32 兜底（当 Node 无 zlib.crc32 时使用）───────────────────────────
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

export function updateCrc32(buf, prev = 0) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf, prev) >>> 0;
  }
  let crc = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ── 锁文件解析 ────────────────────────────────────────────────────────────────

export function currentPlatformLockKey(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  if (platform === 'win32') return 'win64';
  return 'linux64';
}

export function loadRuntimeLock(lockPath = LOCK_FILE_PATH) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch {
    return null;
  }
  try {
    return parseSafeJson(raw);
  } catch {
    return null;
  }
}

export function getLockedPlatformEntry(lockPath = LOCK_FILE_PATH) {
  const lock = loadRuntimeLock(lockPath);
  if (!lock) return null;
  const platKey = currentPlatformLockKey();
  const entry = lock.platforms?.[platKey];
  if (!entry || typeof entry !== 'object') return null;
  const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim() : '';
  if (!SHA256_HEX_RE.test(sha256)) return null;
  const allowedHosts = new Set();
  for (const list of Object.values(lock.allowedHosts || {})) {
    if (Array.isArray(list)) {
      for (const h of list) {
        if (typeof h === 'string' && h.trim()) allowedHosts.add(h.trim().toLowerCase());
      }
    }
  }
  const maxEntryBytes = Number.isInteger(entry.maxEntryBytes) && entry.maxEntryBytes > 0
    ? Math.min(entry.maxEntryBytes, HARD_MAX_ENTRY_BYTES)
    : DEFAULT_MAX_ENTRY_BYTES;
  const maxCompressionRatio = Number.isFinite(entry.maxCompressionRatio) && entry.maxCompressionRatio > 0
    ? Math.min(entry.maxCompressionRatio, HARD_MAX_RATIO)
    : DEFAULT_MAX_RATIO;

  const size = Number.isInteger(entry.size) && entry.size > 0 ? entry.size : null;

  return {
    platKey,
    version: String(entry.version || lock.version || ''),
    archivePath: String(entry.archivePath || ''),
    executableRelPath: String(entry.executableRelPath || ''),
    size,
    sha256,
    mirrors: lock.mirrors || {},
    allowedHosts,
    maxEntryBytes,
    maxCompressionRatio,
  };
}

// ── 两趟流式安全 ZIP 解压器（支持 bit 3、Zip64、防炸弹、Windows 非法名、NFC 碰撞、POSIX 软链）──

function archiveError(msg) {
  return new ManagedBrowserError(422, 'MB_ARCHIVE_INVALID', msg);
}

/** 校验 ZIP 条目名称合法性并返回规范化相对路径（硬拒 Windows 保留名/盘符/尾点空格/反斜杠/穿越）。 */
export function validateZipEntryName(rawName) {
  if (typeof rawName !== 'string' || !rawName) {
    throw archiveError('ZIP 条目名为空');
  }
  if (rawName.includes('\0') || rawName.includes('\\')) {
    throw archiveError('ZIP 条目名包含非法字符（空字节或反斜杠）');
  }
  if (rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
    throw archiveError(`ZIP 条目名不得为绝对路径或含盘符: ${rawName}`);
  }
  const isDir = rawName.endsWith('/');
  const trimmed = isDir ? rawName.replace(/\/+$/, '') : rawName;
  if (!trimmed) {
    throw archiveError('ZIP 条目名无效');
  }
  const segs = trimmed.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') {
      throw archiveError(`ZIP 条目含非法路径段: ${rawName}`);
    }
    if (/[.\s]$/.test(seg)) {
      throw archiveError(`ZIP 条目段含非法尾点或尾空格: ${rawName}`);
    }
    if (isWindowsReservedPathSegment(seg)) {
      throw archiveError(`ZIP 条目命中 Windows 保留设备名: ${rawName}`);
    }
    if (/[\x00-\x1f<>:"|?*]/.test(seg)) {
      throw archiveError(`ZIP 条目含非法控制或保留字符: ${rawName}`);
    }
  }
  return { relPath: segs.join('/'), segs, isDir };
}

function readUInt64LEChecked(buf, offset) {
  const lo = buf.readUInt32LE(offset);
  const hi = buf.readUInt32LE(offset + 4);
  if (hi > 0x1fffff) throw archiveError('Zip64 尺寸超出安全整数范围');
  return (hi * 0x100000000) + lo;
}

function parseZipCentralDirectory(fd, fileSize) {
  if (fileSize < 22) throw archiveError('ZIP 文件过小或损坏');
  const tailLen = Math.min(fileSize, 65557);
  const tailBuf = Buffer.allocUnsafe(tailLen);
  fs.readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen);

  let eocdOff = -1;
  for (let i = tailLen - 22; i >= 0; i -= 1) {
    if (tailBuf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = tailBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tailLen) {
        eocdOff = i;
        break;
      }
    }
  }
  if (eocdOff < 0) throw archiveError('找不到有效的 ZIP EOCD 记录');

  let totalEntries = tailBuf.readUInt16LE(eocdOff + 10);
  let cdSize = tailBuf.readUInt32LE(eocdOff + 12);
  let cdOffset = tailBuf.readUInt32LE(eocdOff + 16);

  // 处理 Zip64 EOCD Locator
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locPos = eocdOff - 20;
    if (locPos < 0 || tailBuf.readUInt32LE(locPos) !== 0x07064b50) {
      throw archiveError('缺失 Zip64 EOCD 定位器');
    }
    const z64Off = readUInt64LEChecked(tailBuf, locPos + 8);
    if (z64Off + 56 > fileSize) throw archiveError('Zip64 EOCD 偏移越界');
    const z64 = Buffer.allocUnsafe(56);
    fs.readSync(fd, z64, 0, 56, z64Off);
    if (z64.readUInt32LE(0) !== 0x06064b50) throw archiveError('Zip64 EOCD 签名无效');
    totalEntries = readUInt64LEChecked(z64, 32);
    cdSize = readUInt64LEChecked(z64, 40);
    cdOffset = readUInt64LEChecked(z64, 48);
  }

  if (totalEntries > DEFAULT_MAX_ZIP_ENTRIES) {
    throw archiveError(`ZIP 条目数超限 (${totalEntries} > ${DEFAULT_MAX_ZIP_ENTRIES})`);
  }
  if (cdOffset + cdSize > fileSize || cdSize > 64 * 1024 * 1024) {
    throw archiveError('ZIP 中央目录范围越界');
  }

  const cdBuf = Buffer.allocUnsafe(cdSize);
  fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

  const entries = [];
  let pos = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdSize || cdBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw archiveError('ZIP 中央目录条目损坏');
    }
    const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
    const gpFlags = cdBuf.readUInt16LE(pos + 8);
    const method = cdBuf.readUInt16LE(pos + 10);
    const crc32 = cdBuf.readUInt32LE(pos + 16);
    let compSize = cdBuf.readUInt32LE(pos + 20);
    let uncompSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    const externalAttr = cdBuf.readUInt32LE(pos + 38);
    let lfhOffset = cdBuf.readUInt32LE(pos + 42);

    const endPos = pos + 46 + nameLen + extraLen + commentLen;
    if (endPos > cdSize) throw archiveError('ZIP 中央目录条目长度越界');

    const rawName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    const extra = cdBuf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);

    // 解析 Zip64 Extra Field (0x0001)
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || lfhOffset === 0xffffffff) {
      let ePos = 0;
      while (ePos + 4 <= extra.length) {
        const hdrId = extra.readUInt16LE(ePos);
        const dataLen = extra.readUInt16LE(ePos + 2);
        const fieldEnd = ePos + 4 + dataLen;
        if (fieldEnd > extra.length) {
          throw archiveError('ZIP Extra Field 长度越界');
        }
        if (hdrId === 0x0001) {
          let zPos = ePos + 4;
          if (uncompSize === 0xffffffff) {
            if (zPos + 8 > fieldEnd) throw archiveError('Zip64 uncompSize 字段越界');
            uncompSize = readUInt64LEChecked(extra, zPos);
            zPos += 8;
          }
          if (compSize === 0xffffffff) {
            if (zPos + 8 > fieldEnd) throw archiveError('Zip64 compSize 字段越界');
            compSize = readUInt64LEChecked(extra, zPos);
            zPos += 8;
          }
          if (lfhOffset === 0xffffffff) {
            if (zPos + 8 > fieldEnd) throw archiveError('Zip64 lfhOffset 字段越界');
            lfhOffset = readUInt64LEChecked(extra, zPos);
            zPos += 8;
          }
          break;
        }
        ePos = fieldEnd;
      }
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || lfhOffset === 0xffffffff) {
        throw archiveError('ZIP 缺少有效的 Zip64 扩展字段');
      }
    }

    entries.push({
      rawName,
      versionMadeBy,
      gpFlags,
      method,
      crc32,
      compSize,
      uncompSize,
      externalAttr,
      lfhOffset,
    });
    pos = endPos;
  }

  return entries;
}

function readLocalHeader(fd, fileSize, entry) {
  if (entry.lfhOffset + 30 > fileSize) throw archiveError('ZIP LFH 偏移越界');
  const lfh = Buffer.allocUnsafe(30);
  fs.readSync(fd, lfh, 0, 30, entry.lfhOffset);
  if (lfh.readUInt32LE(0) !== 0x04034b50) throw archiveError('ZIP LFH 签名无效');

  const lfhFlags = lfh.readUInt16LE(6);
  const lfhMethod = lfh.readUInt16LE(8);
  const lfhCrc = lfh.readUInt32LE(14);
  const lfhComp = lfh.readUInt32LE(18);
  const lfhUncomp = lfh.readUInt32LE(22);
  const nameLen = lfh.readUInt16LE(26);
  const extraLen = lfh.readUInt16LE(28);
  const dataOffset = entry.lfhOffset + 30 + nameLen + extraLen;

  if ((lfhFlags & 0x0001) !== 0 || (lfhFlags & 0x0040) !== 0) {
    throw archiveError('ZIP LFH 标记加密条目');
  }
  if (lfhMethod !== entry.method) throw archiveError('ZIP LFH 与 CD 压缩方法不一致');
  if (entry.lfhOffset + 30 + nameLen > fileSize || dataOffset + entry.compSize > fileSize) {
    throw archiveError('ZIP 条目数据范围越界');
  }
  const lfhNameBuf = Buffer.allocUnsafe(nameLen);
  if (nameLen > 0) {
    fs.readSync(fd, lfhNameBuf, 0, nameLen, entry.lfhOffset + 30);
  }
  const lfhName = lfhNameBuf.toString('utf8');
  if (lfhName !== entry.rawName) {
    throw archiveError('ZIP LFH 与 CD 文件名不一致');
  }

  const hasBit3 = (lfhFlags & 0x0008) !== 0 || (entry.gpFlags & 0x0008) !== 0;
  if (hasBit3) {
    // 置 bit 3 时强制 LFH 三字段全为 0
    if (lfhCrc !== 0 || lfhComp !== 0 || lfhUncomp !== 0) {
      throw archiveError('ZIP 置位 bit 3 但 LFH 尺寸或校验和字段非零');
    }
  } else {
    // 未置 bit 3 时强制 LFH 与 CD 三字段精确一致（兼容 Zip64 占位 0xffffffff）
    if (
      lfhCrc !== entry.crc32
      || (lfhComp !== 0xffffffff && lfhComp !== entry.compSize)
      || (lfhUncomp !== 0xffffffff && lfhUncomp !== entry.uncompSize)
    ) {
      throw archiveError('ZIP LFH 与 CD 校验和或长度不一致');
    }
  }

  return { dataOffset, lfhFlags };
}

function classifyUnixEntry(entry, isDirName, platform = process.platform) {
  const isUnix = (entry.versionMadeBy >>> 8) === 3;
  if (!isUnix) {
    return {
      kind: isDirName ? 'dir' : 'file',
      mode: isDirName ? 0o755 : 0o644,
    };
  }
  const fullMode = (entry.externalAttr >>> 16) & 0xffff;
  const ftype = fullMode & 0o170000;
  // 剥离 setuid/setgid/sticky 高危权限位 (0o7000)
  const perm = fullMode & 0o0777;
  if (ftype === 0o120000) {
    if (platform === 'win32') {
      throw archiveError('Windows 平台禁止解压符号链接条目');
    }
    return { kind: 'symlink', mode: 0o777 };
  }
  if (ftype === 0o040000 || isDirName) {
    return { kind: 'dir', mode: perm || 0o755 };
  }
  if (ftype === 0o100000 || ftype === 0) {
    return { kind: 'file', mode: perm || 0o644 };
  }
  // 拒绝设备/FIFO/socket 等特殊文件类型
  throw archiveError(`ZIP 包含禁止的特殊文件类型: 0o${ftype.toString(8)}`);
}

async function streamExtractFile({
  fd,
  dataOffset,
  compSize,
  expectedUncompSize,
  expectedCrc,
  method,
  destPath,
  mode,
  maxEntryBytes,
  maxCompressionRatio,
  totalTracker,
  maxTotalBytes,
}) {
  const outStream = fs.createWriteStream(destPath, { flags: 'wx', mode });
  let crc = 0;
  let written = 0;
  let compressedFed = 0;

  const checkBudgets = (outDelta, inDelta) => {
    compressedFed += inDelta;
    written += outDelta;
    totalTracker.bytes += outDelta;
    if (written > maxEntryBytes) {
      throw archiveError(`单文件解压体积超过上限 (${maxEntryBytes} 字节)`);
    }
    if (totalTracker.bytes > maxTotalBytes) {
      throw archiveError(`归档总解压体积超过上限 (${maxTotalBytes} 字节)`);
    }
    if (written > 256 * 1024 && (written / Math.max(1, compressedFed)) > maxCompressionRatio) {
      throw archiveError(`检测到异常高压缩比 ZIP 炸弹 (>${maxCompressionRatio}:1)`);
    }
  };

  try {
    if (method === 0) {
      // STORE
      let rem = compSize;
      let pos = dataOffset;
      const buf = Buffer.allocUnsafe(64 * 1024);
      while (rem > 0) {
        const toRead = Math.min(rem, buf.length);
        const n = fs.readSync(fd, buf, 0, toRead, pos);
        if (n <= 0) throw archiveError('ZIP 存储条目数据提前截断');
        const slice = buf.subarray(0, n);
        checkBudgets(n, n);
        crc = updateCrc32(slice, crc);
        if (!outStream.write(slice)) {
          await new Promise((res, rej) => {
            outStream.once('drain', res);
            outStream.once('error', rej);
          });
        }
        pos += n;
        rem -= n;
      }
    } else if (method === 8) {
      // DEFLATE 流式解压并实时监测压缩比与体积
      await new Promise((resolve, reject) => {
        const inflater = zlib.createInflateRaw();
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          try { inflater.destroy(); } catch { /* ignore */ }
          try { outStream.destroy(); } catch { /* ignore */ }
          reject(err instanceof ManagedBrowserError ? err : archiveError(`ZIP 解压失败: ${err?.message || err}`));
        };

        inflater.on('error', fail);
        outStream.on('error', fail);
        inflater.on('data', (chunk) => {
          if (failed) return;
          try {
            checkBudgets(chunk.length, 0);
            crc = updateCrc32(chunk, crc);
            if (!outStream.write(chunk)) {
              inflater.pause();
              outStream.once('drain', () => {
                if (!failed) inflater.resume();
              });
            }
          } catch (e) {
            fail(e);
          }
        });
        inflater.on('end', () => {
          if (!failed) resolve();
        });

        let rem = compSize;
        let pos = dataOffset;
        const buf = Buffer.allocUnsafe(32 * 1024);
        const pump = () => {
          if (failed) return;
          while (rem > 0) {
            const toRead = Math.min(rem, buf.length);
            const n = fs.readSync(fd, buf, 0, toRead, pos);
            if (n <= 0) {
              fail(archiveError('ZIP Deflate 条目提前截断'));
              return;
            }
            compressedFed += n;
            pos += n;
            rem -= n;
            const copy = Buffer.from(buf.subarray(0, n));
            if (!inflater.write(copy)) {
              inflater.once('drain', pump);
              return;
            }
          }
          inflater.end();
        };
        pump();
      });
    } else {
      throw archiveError(`不支持的 ZIP 压缩方法: ${method}`);
    }

    await new Promise((resolve, reject) => {
      outStream.once('finish', resolve);
      outStream.once('error', reject);
      outStream.end();
    });

    if (written !== expectedUncompSize) {
      throw archiveError(`ZIP 条目解压长度与中央目录不符 (${written} !== ${expectedUncompSize})`);
    }
    if (written > 64 * 1024 && (written / Math.max(1, compSize)) > maxCompressionRatio) {
      throw archiveError(`ZIP 条目最终压缩比超过上限 (>${maxCompressionRatio}:1)`);
    }
    if ((crc >>> 0) !== (expectedCrc >>> 0)) {
      throw archiveError('ZIP 条目 CRC-32 校验和不匹配');
    }
    if (process.platform !== 'win32') {
      try { fs.chmodSync(destPath, mode & 0o0777); } catch { /* ignore */ }
    }
  } catch (err) {
    try { outStream.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

async function readSmallEntryBuffer({ fd, dataOffset, compSize, expectedUncompSize, expectedCrc, method, maxBytes = 4096 }) {
  if (expectedUncompSize > maxBytes || compSize > maxBytes * 2) {
    throw archiveError('ZIP 软链目标长度超限');
  }
  const raw = Buffer.allocUnsafe(compSize);
  if (compSize > 0) {
    const n = fs.readSync(fd, raw, 0, compSize, dataOffset);
    if (n !== compSize) throw archiveError('ZIP 软链条目数据截断');
  }
  let out;
  try {
    out = method === 0 ? raw : zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
  } catch (err) {
    throw archiveError(`ZIP 软链条目解压失败: ${err?.message || err}`);
  }
  if (out.length !== expectedUncompSize) throw archiveError('ZIP 软链长度与目录头不符');
  if ((updateCrc32(out, 0) >>> 0) !== (expectedCrc >>> 0)) throw archiveError('ZIP 软链 CRC-32 不匹配');
  return out;
}

function verifySymlinkBounded(extractRootReal, linkFullPath, targetStr) {
  if (!targetStr || targetStr.includes('\0') || path.isAbsolute(targetStr) || targetStr.includes('\\')) {
    throw archiveError(`ZIP 符号链接目标不合法: ${targetStr}`);
  }
  // 静态路径边界检查
  let cur = path.resolve(path.dirname(linkFullPath), targetStr);
  const rootPrefix = extractRootReal.endsWith(path.sep) ? extractRootReal : `${extractRootReal}${path.sep}`;
  if (cur !== extractRootReal && !cur.startsWith(rootPrefix)) {
    throw archiveError(`ZIP 符号链接越界逃逸解包根目录: ${targetStr}`);
  }
  // 追踪最多 MAX_SYMLINK_HOPS 跳防循环软链与间接逃逸
  const visited = new Set([linkFullPath]);
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    if (cur !== extractRootReal && !cur.startsWith(rootPrefix)) {
      throw archiveError(`ZIP 符号链接跳转越界: ${targetStr}`);
    }
    if (visited.has(cur)) {
      throw archiveError(`ZIP 检测到循环符号链接: ${targetStr}`);
    }
    visited.add(cur);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch {
      return; // 目标尚在同批或为合法根内相对路径
    }
    if (!lst.isSymbolicLink()) return;
    const nextTarget = fs.readlinkSync(cur);
    if (path.isAbsolute(nextTarget)) {
      throw archiveError('ZIP 符号链接链指向绝对路径');
    }
    cur = path.resolve(path.dirname(cur), nextTarget);
  }
  throw archiveError('ZIP 符号链接跳转超过最大深度（疑似循环软链）');
}

function ensureSafeParentDirs(rootReal, relPath, includeLeafDir = false) {
  const segs = relPath.split('/');
  const limit = includeLeafDir ? segs.length : segs.length - 1;
  let cur = rootReal;
  for (let i = 0; i < limit; i += 1) {
    cur = path.join(cur, segs[i]);
    let lst = null;
    try {
      lst = fs.lstatSync(cur);
    } catch (e) {
      if (e?.code !== 'ENOENT') throw archiveError(`无法检查目录分量: ${relPath}`);
    }
    if (lst) {
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw archiveError(`ZIP 父路径分量冲突或为符号链接: ${relPath}`);
      }
    } else {
      fs.mkdirSync(cur, { mode: 0o755 });
    }
  }
}

function verifyWholeTreeRealpath(rootReal) {
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  const stack = [rootReal];
  while (stack.length) {
    const dir = stack.pop();
    const ents = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        let realTarget;
        try {
          realTarget = fs.realpathSync(full);
        } catch {
          throw archiveError(`解包后复核发现悬空或循环软链: ${ent.name}`);
        }
        if (realTarget !== rootReal && !realTarget.startsWith(prefix)) {
          throw archiveError(`解包后复核发现越界软链: ${ent.name}`);
        }
      } else if (ent.isDirectory()) {
        stack.push(full);
      }
    }
  }
}

/**
 * 流式两趟安全 ZIP 解压入口（同时导出供白盒单测验证全部 7 类安全边界）。
 */
export async function extractSafeZip(zipPath, destDir, {
  maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  maxCompressionRatio = DEFAULT_MAX_RATIO,
  platform = process.platform,
} = {}) {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const rootReal = fs.realpathSync(destDir);
  const fd = fs.openSync(zipPath, fs.constants.O_RDONLY);
  try {
    const st = fs.fstatSync(fd);
    const entries = parseZipCentralDirectory(fd, st.size);

    // 预检所有条目（加密、压缩方法、非法名、大小写与 NFC/NFD 双重归一碰撞，含目录与文件同名冲突）
    const seenKindByKey = new Map(); // normalizedKey -> 'dir' | 'entry'
    const planned = [];
    for (const entry of entries) {
      if ((entry.gpFlags & 0x0001) !== 0 || (entry.gpFlags & 0x0040) !== 0) {
        throw archiveError(`ZIP 包含加密条目: ${entry.rawName}`);
      }
      if (entry.method !== 0 && entry.method !== 8) {
        throw archiveError(`ZIP 包含不支持的压缩方法 (${entry.method}): ${entry.rawName}`);
      }
      const { relPath, isDir } = validateZipEntryName(entry.rawName);
      const nfcKey = relPath.normalize('NFC').toLowerCase();
      const nfdKey = relPath.normalize('NFD').toLowerCase();
      const classified = classifyUnixEntry(entry, isDir, platform);
      const kindTag = classified.kind === 'dir' ? 'dir' : 'entry';

      const prevNfc = seenKindByKey.get(nfcKey);
      const prevNfd = seenKindByKey.get(nfdKey);
      if (kindTag === 'entry') {
        if (prevNfc !== undefined || prevNfd !== undefined) {
          throw archiveError(`ZIP 检测到重名、目录冲突或大小写/Unicode 归一碰撞: ${relPath}`);
        }
        seenKindByKey.set(nfcKey, 'entry');
        seenKindByKey.set(nfdKey, 'entry');
      } else {
        if (prevNfc === 'entry' || prevNfd === 'entry') {
          throw archiveError(`ZIP 检测到目录与文件重名碰撞: ${relPath}`);
        }
        seenKindByKey.set(nfcKey, 'dir');
        seenKindByKey.set(nfdKey, 'dir');
      }

      if (entry.uncompSize > maxEntryBytes) {
        throw archiveError(`ZIP 条目声明体积超限: ${relPath}`);
      }
      const lfh = readLocalHeader(fd, st.size, entry);
      planned.push({ entry, relPath, classified, dataOffset: lfh.dataOffset });
    }

    const totalTracker = { bytes: 0 };
    const symlinks = [];

    // 第一趟：逐级校验非软链父目录并流式解压全部普通文件
    for (const item of planned) {
      const targetFull = path.join(rootReal, ...item.relPath.split('/'));
      if (item.classified.kind === 'dir') {
        ensureSafeParentDirs(rootReal, item.relPath, true);
      } else if (item.classified.kind === 'symlink') {
        const targetBuf = await readSmallEntryBuffer({
          fd,
          dataOffset: item.dataOffset,
          compSize: item.entry.compSize,
          expectedUncompSize: item.entry.uncompSize,
          expectedCrc: item.entry.crc32,
          method: item.entry.method,
        });
        symlinks.push({
          relPath: item.relPath,
          fullPath: targetFull,
          target: targetBuf.toString('utf8'),
        });
      } else {
        ensureSafeParentDirs(rootReal, item.relPath, false);
        await streamExtractFile({
          fd,
          dataOffset: item.dataOffset,
          compSize: item.entry.compSize,
          expectedUncompSize: item.entry.uncompSize,
          expectedCrc: item.entry.crc32,
          method: item.entry.method,
          destPath: targetFull,
          mode: item.classified.mode,
          maxEntryBytes,
          maxCompressionRatio,
          totalTracker,
          maxTotalBytes,
        });
      }
    }

    // 第二趟：创建 POSIX 相对软链并逐级核验父路径非软链、lstat 未占用（捕获悬空软链）、无越界与循环软链
    for (const sym of symlinks) {
      ensureSafeParentDirs(rootReal, sym.relPath, false);
      const parentDir = path.dirname(sym.fullPath);
      const parentReal = fs.realpathSync(parentDir);
      const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
      if (parentReal !== rootReal && !parentReal.startsWith(rootPrefix)) {
        throw archiveError(`ZIP 软链父目录越界: ${sym.relPath}`);
      }
      let occupied = false;
      try {
        fs.lstatSync(sym.fullPath);
        occupied = true;
      } catch (e) {
        if (e?.code !== 'ENOENT') throw archiveError(`ZIP 软链目标检查失败: ${sym.relPath}`);
      }
      if (occupied) {
        throw archiveError(`ZIP 软链路径已被占用: ${sym.relPath}`);
      }
      verifySymlinkBounded(rootReal, sym.fullPath, sym.target);
      fs.symlinkSync(sym.target, sym.fullPath);
    }

    // 全树 realpath 终检
    for (const sym of symlinks) {
      verifySymlinkBounded(rootReal, sym.fullPath, sym.target);
    }
    verifyWholeTreeRealpath(rootReal);
    return { entriesCount: planned.length, totalBytes: totalTracker.bytes };
  } catch (err) {
    if (err instanceof ManagedBrowserError) throw err;
    throw archiveError(`ZIP 解压异常: ${err?.message || err}`);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

// ── 下载网络栈（每跳重定向白名单校验 + 1 次安全 CONNECT 代理回退）─────────────

function getConfiguredProxyUrl() {
  const raw = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY || '';
  if (!raw || typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { hostname: u.hostname, port, protocol: u.protocol };
  } catch {
    return null;
  }
}

async function validateDownloadHop(rawUrl, allowedHosts, { skipDns = false } = {}) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new ManagedBrowserError(403, 'MB_REDIRECT_BLOCKED', '下载跳转地址无效');
  }
  if (u.protocol !== 'https:') {
    throw new ManagedBrowserError(403, 'MB_REDIRECT_BLOCKED', '下载源仅允许 HTTPS 协议');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host || isPureIpHost(host)) {
    throw new ManagedBrowserError(403, 'MB_REDIRECT_BLOCKED', '下载源禁止纯 IP 地址');
  }
  if (!allowedHosts.has(host)) {
    throw new ManagedBrowserError(403, 'MB_REDIRECT_BLOCKED', `下载重定向至非白名单域名: ${host}`);
  }
  if (skipDns) {
    return { url: u, pinnedRecords: [] };
  }
  let records;
  try {
    records = await lookupWithTimeout(host, 4000);
  } catch {
    throw new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', `下载源域名解析失败: ${host}`, { networkFailure: true });
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', `下载源未返回有效 IP: ${host}`, { networkFailure: true });
  }
  for (const rec of records) {
    // 仅在非纯 IP + 精确白名单 + TLS rejectUnauthorized: true 三条件成立时放行 198.18.0.0/15
    if (!isAllowedDownloadIp(rec.address, { allowBenchmark: true })) {
      throw new ManagedBrowserError(403, 'MB_REDIRECT_BLOCKED', `下载源解析至非公网地址: ${host}`);
    }
  }
  return { url: u, pinnedRecords: records };
}

function makePinnedLookup(pinnedRecords) {
  return (_hostname, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const options = typeof opts === 'function' ? {} : (opts || {});
    if (!Array.isArray(pinnedRecords) || pinnedRecords.length === 0) {
      callback(new Error('No pinned DNS records available'));
      return;
    }
    const filtered = options.family === 4 || options.family === 6
      ? pinnedRecords.filter((r) => r.family === options.family)
      : pinnedRecords;
    const list = filtered.length > 0 ? filtered : pinnedRecords;
    if (options.all) {
      callback(null, list.map((r) => ({ address: r.address, family: r.family })));
    } else {
      callback(null, list[0].address, list[0].family);
    }
  };
}

function openConnectTunnel(proxyCfg, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    const transport = proxyCfg.protocol === 'https:' ? https : http;
    const req = transport.request({
      host: proxyCfg.hostname,
      port: proxyCfg.port,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: {
        Host: `${targetHost}:${targetPort}`,
      },
      agent: false,
      timeout: HEADERS_TIMEOUT_MS,
      ...(proxyCfg.protocol === 'https:' ? { rejectUnauthorized: true } : {}),
    });
    const onAbort = () => {
      req.destroy(new Error('ABORTED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener('abort', onAbort);

    req.on('connect', (res, socket) => {
      cleanup();
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT status ${res.statusCode}`));
        return;
      }
      const tlsSock = tls.connect({
        socket,
        servername: targetHost,
        rejectUnauthorized: true,
      });
      tlsSock.once('secureConnect', () => resolve(tlsSock));
      tlsSock.once('error', (err) => {
        socket.destroy();
        reject(err);
      });
    });
    req.on('timeout', () => {
      cleanup();
      req.destroy(new Error('Proxy CONNECT timeout'));
    });
    req.on('error', (err) => {
      cleanup();
      reject(err);
    });
    req.end();
  });
}

async function fetchDownloadOnce({ url, allowedHosts, destPath, signal, onChunk, useProxy = false, expectedSize = null }) {
  let currentUrl = url;
  const maxAllowedBytes = Number.isInteger(expectedSize) && expectedSize > 0
    ? Math.min(MAX_DOWNLOAD_BYTES, expectedSize)
    : MAX_DOWNLOAD_BYTES;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (signal?.aborted) throw new Error('ABORTED');
    const { url: u, pinnedRecords } = await validateDownloadHop(currentUrl, allowedHosts, { skipDns: useProxy });
    const port = u.port ? Number(u.port) : 443;

    let tunnelSocket = null;
    if (useProxy) {
      const proxyCfg = getConfiguredProxyUrl();
      if (!proxyCfg) throw new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', '未配置可用本地代理');
      tunnelSocket = await openConnectTunnel(proxyCfg, u.hostname, port, signal);
    }

    const result = await new Promise((resolve, reject) => {
      let settled = false;
      let stallTimer = null;
      let outStream = null;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        if (stallTimer) clearTimeout(stallTimer);
        signal?.removeEventListener('abort', onAbort);
        fn(val);
      };

      const reqOpts = {
        hostname: u.hostname,
        port,
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        agent: false,
        rejectUnauthorized: true,
        servername: u.hostname,
        timeout: HEADERS_TIMEOUT_MS,
        headers: {
          'User-Agent': 'CC-GUI-ManagedBrowser/1.0',
          Connection: 'close',
        },
        ...(tunnelSocket
          ? { createConnection: () => tunnelSocket }
          : { lookup: makePinnedLookup(pinnedRecords) }),
      };

      const req = https.request(reqOpts, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, u.href).href;
          } catch {
            done(reject, new ManagedBrowserError(403, 'MB_REDIRECT_BLOCKED', '下载重定向 Location 地址格式无效'));
            return;
          }
          done(resolve, { redirect: nextUrl });
          return;
        }
        if (status !== 200) {
          res.resume();
          done(reject, new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', `下载源返回 HTTP ${status}`, { httpStatus: status }));
          return;
        }

        const totalHeader = Number(res.headers['content-length'] || 0);
        const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 && totalHeader <= MAX_DOWNLOAD_BYTES
          ? totalHeader
          : 0;
        const hash = crypto.createHash('sha256');
        let received = 0;
        outStream = fs.createWriteStream(destPath, { mode: 0o600 });

        const resetStall = () => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            req.destroy(new Error('STREAM_STALL'));
            outStream?.destroy();
            done(reject, new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', '下载流停滞超时'));
          }, STREAM_STALL_TIMEOUT_MS);
          stallTimer.unref?.();
        };
        resetStall();

        res.on('data', (chunk) => {
          if (settled) return;
          resetStall();
          received += chunk.length;
          if (received > maxAllowedBytes) {
            req.destroy();
            outStream.destroy();
            const isLockedOverflow = Number.isInteger(expectedSize) && expectedSize > 0 && received > expectedSize && received <= MAX_DOWNLOAD_BYTES;
            done(
              reject,
              isLockedOverflow
                ? new ManagedBrowserError(409, 'MB_CHECKSUM_UNAVAILABLE', '下载包体字节数超过锁文件约定大小')
                : new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', '下载包体超过 400 MiB 硬上限'),
            );
            return;
          }
          hash.update(chunk);
          onChunk?.(received, totalBytes);
          if (!outStream.write(chunk)) {
            res.pause();
            outStream.once('drain', () => {
              if (!settled) res.resume();
            });
          }
        });

        res.on('aborted', () => {
          outStream?.destroy();
          done(reject, new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', '下载连接异常中断'));
        });
        res.on('error', (err) => {
          outStream?.destroy();
          done(reject, new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', `下载流读取失败: ${err?.message || err}`));
        });
        res.on('end', () => {
          if (settled) return;
          if (res.complete === false) {
            outStream?.destroy();
            done(reject, new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', '下载响应未完整接收'));
            return;
          }
          if (totalHeader > 0 && received < totalHeader) {
            outStream?.destroy();
            done(reject, new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', '下载响应提前截断'));
            return;
          }
          outStream.end(() => {
            done(resolve, {
              redirect: null,
              bytes: received,
              sha256: hash.digest('hex'),
            });
          });
        });
        outStream.on('error', (err) => {
          req.destroy();
          done(reject, new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', `写入临时下载文件失败: ${err?.message || err}`));
        });
      });

      const onAbort = () => {
        req.destroy();
        outStream?.destroy();
        done(reject, new Error('ABORTED'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('timeout', () => {
        req.destroy(new Error('HEADERS_TIMEOUT'));
      });
      req.on('error', (err) => {
        outStream?.destroy();
        if (signal?.aborted) {
          done(reject, new Error('ABORTED'));
          return;
        }
        done(reject, new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', `下载网络失败: ${err?.message || err}`, { networkFailure: true }));
      });
      req.end();
    });

    if (result.redirect) {
      currentUrl = result.redirect;
      continue;
    }
    return result;
  }
  throw new ManagedBrowserError(403, 'MB_REDIRECT_BLOCKED', '下载重定向次数超过上限 (5)');
}

// ── 下载状态机、SSE 进度广播与清理 ────────────────────────────────────────────

const progressStreams = new Set();

const dlState = {
  jobId: null,
  state: 'idle',
  phase: 'idle',
  source: null,
  downloadedBytes: 0,
  totalBytes: 0,
  speedBytesPerSec: 0,
  etaSeconds: null,
  error: null,
  abortController: null,
  activeStageDir: null,
  startedAtMs: 0,
};

const ACTIVE_STATES = new Set(['resolving', 'downloading', 'verifying', 'extracting', 'activating', 'cancelling']);
let downloadStartingLock = false;
let startAbortRequested = false;

export function isDownloadActive() {
  return downloadStartingLock || ACTIVE_STATES.has(dlState.state);
}

export function getRuntimeProgressSnapshot() {
  return {
    ok: true,
    jobId: dlState.jobId,
    state: dlState.state,
    phase: dlState.phase,
    source: dlState.source,
    downloadedBytes: dlState.downloadedBytes,
    totalBytes: dlState.totalBytes,
    speedBytesPerSec: dlState.speedBytesPerSec,
    etaSeconds: dlState.etaSeconds,
    error: dlState.error,
  };
}

function broadcastProgress(endIfTerminal = false) {
  const snap = getRuntimeProgressSnapshot();
  const payload = `event: progress\ndata: ${JSON.stringify(snap)}\n\n`;
  const isTerminal = snap.state === 'ready' || snap.state === 'error' || snap.state === 'idle';
  for (const entry of [...progressStreams]) {
    try {
      if (!entry.res.writableEnded) {
        entry.res.write(payload);
        if (endIfTerminal && isTerminal) {
          entry.close();
        }
      }
    } catch {
      entry.close();
    }
  }
}

export function attachProgressSse(req, res) {
  if (progressStreams.size >= MAX_PROGRESS_STREAMS) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(429).json({ ok: false, code: 'MB_TOO_MANY_STREAMS', error: '下载进度事件流并发连接已达上限 (8)' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });

  const entry = {
    res,
    timer: null,
    closed: false,
    close() {
      if (entry.closed) return;
      entry.closed = true;
      if (entry.timer) clearInterval(entry.timer);
      progressStreams.delete(entry);
      try { if (!res.writableEnded) res.end(); } catch { /* ignore */ }
    },
  };
  progressStreams.add(entry);

  entry.timer = setInterval(() => {
    if (entry.closed || res.writableEnded) {
      entry.close();
      return;
    }
    try { res.write(': ping\n\n'); } catch { entry.close(); }
  }, SSE_HEARTBEAT_MS);
  entry.timer.unref?.();

  res.on('close', () => entry.close());
  req.socket?.on('close', () => entry.close());

  const snap = getRuntimeProgressSnapshot();
  try {
    res.write(`event: progress\ndata: ${JSON.stringify(snap)}\n\n`);
    if (snap.state === 'ready' || snap.state === 'error') {
      entry.close();
    }
  } catch {
    entry.close();
  }
}

async function checkDiskFreeBytes(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const statfsFn = fs.promises?.statfs;
  if (typeof statfsFn !== 'function') return Infinity;
  const st = await statfsFn(targetDir);
  return Number(st.bavail) * Number(st.bsize);
}

export function verifyExtractedExecutable(extractDir, executableRelPath) {
  if (typeof executableRelPath !== 'string' || !executableRelPath.trim()) {
    throw archiveError('锁文件缺少有效的可执行文件相对路径');
  }
  const { relPath, isDir } = validateZipEntryName(executableRelPath);
  if (isDir) {
    throw archiveError('锁文件可执行路径不得为目录');
  }
  const rootReal = fs.realpathSync(extractDir);
  const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  const execFull = path.join(rootReal, ...relPath.split('/'));

  // 逐级检查所有祖先分量（允许 macOS .app 内标准相对软链不越界，但最终可执行文件自身绝不可为软链）
  let lst;
  try {
    lst = fs.lstatSync(execFull);
  } catch {
    throw archiveError(`受管浏览器归档缺少锁定可执行文件: ${relPath}`);
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw archiveError(`受管浏览器可执行文件非法（必须为普通文件且非软链）: ${relPath}`);
  }
  let execReal;
  try {
    execReal = fs.realpathSync(execFull);
  } catch {
    throw archiveError(`无法解析受管浏览器可执行文件真实路径: ${relPath}`);
  }
  if (!execReal.startsWith(rootPrefix)) {
    throw archiveError(`受管浏览器可执行文件真实路径越界解包目录: ${relPath}`);
  }
  if (process.platform !== 'win32' && (lst.mode & 0o111) === 0) {
    try {
      fs.chmodSync(execReal, (lst.mode & 0o0777) | 0o755);
    } catch {
      throw archiveError(`无法为受管浏览器可执行文件补齐执行权限: ${relPath}`);
    }
  }
  return execReal;
}

async function renameWithRetry(fromPath, toPath) {
  let delay = 80;
  for (let i = 0; i < 5; i += 1) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (err) {
      if (i === 4) throw err;
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
    }
  }
}

export async function startRuntimeDownload({ source = 'auto', body = null, homeOverride = null } = {}) {
  // 拒绝任何自定义下载 URL 字段
  if (body && typeof body === 'object') {
    for (const k of ['url', 'downloadUrl', 'mirrorUrl', 'customUrl']) {
      if (Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined) {
        throw new ManagedBrowserError(400, 'MB_INVALID_SOURCE', '禁止传入自定义下载 URL');
      }
    }
  }
  if (source !== 'auto' && source !== 'npmmirror' && source !== 'official') {
    throw new ManagedBrowserError(400, 'MB_INVALID_SOURCE', '下载源须为 auto、npmmirror 或 official');
  }
  // 在进入任何 await 之前同步抢占启动锁，彻底消除并发穿透 TOCTOU
  if (isDownloadActive()) {
    throw new ManagedBrowserError(409, 'MB_DOWNLOAD_IN_PROGRESS', '已有进行中的受管浏览器下载任务');
  }
  downloadStartingLock = true;
  startAbortRequested = false;

  try {
    const detected = await detectBrowsers({ homeOverride });
    if (detected.hasVerifiedSystem) {
      throw new ManagedBrowserError(409, 'MB_SYSTEM_BROWSER_EXISTS', '本机已安装通过权威验证的 Chrome 或 Edge，无需重复下载');
    }

    const lockEntry = getLockedPlatformEntry();
    if (!lockEntry) {
      throw new ManagedBrowserError(409, 'MB_CHECKSUM_UNAVAILABLE', '当前平台缺失有效的锁定校验哈希，无法自动下载');
    }

    const runtimeRoot = managedRuntimeRoot(homeOverride);
    try {
      const freeBytes = await checkDiskFreeBytes(runtimeRoot);
      if (Number.isFinite(freeBytes) && freeBytes < MIN_DISK_FREE_BYTES) {
        throw new ManagedBrowserError(507, 'MB_DISK_FULL', '目标磁盘剩余空间不足 1024 MiB');
      }
    } catch (err) {
      if (err instanceof ManagedBrowserError) throw err;
    }

    const jobId = `mbdl-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const initialSource = source === 'auto' ? 'npmmirror' : source;
    const ac = new AbortController();
    if (startAbortRequested) {
      // 启动窗口内已收到取消请求：直接保持 idle 避免卡在 cancelling
      Object.assign(dlState, {
        jobId: null,
        state: 'idle',
        phase: 'idle',
        source: null,
        downloadedBytes: 0,
        totalBytes: 0,
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: null,
        abortController: null,
        activeStageDir: null,
      });
      broadcastProgress(true);
      return { ok: true, jobId, source: initialSource, state: 'idle', phase: 'idle' };
    }

    Object.assign(dlState, {
      jobId,
      state: 'resolving',
      phase: 'resolving',
      source: initialSource,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      error: null,
      abortController: ac,
      activeStageDir: null,
      startedAtMs: Date.now(),
    });
    broadcastProgress(false);

    // 后台异步推进状态机
    void runDownloadPipeline({
      jobId,
      requestedSource: source,
      lockEntry,
      runtimeRoot,
      signal: ac.signal,
    });

    return {
      ok: true,
      jobId,
      source: initialSource,
      state: 'resolving',
      phase: 'resolving',
    };
  } finally {
    downloadStartingLock = false;
    startAbortRequested = false;
  }
}

async function runDownloadPipeline({ jobId, requestedSource, lockEntry, runtimeRoot, signal }) {
  const stageDir = path.join(runtimeRoot, `.s-${crypto.randomBytes(4).toString('hex')}`);
  dlState.activeStageDir = stageDir;

  const setPhase = (state, phase = state, patch = {}) => {
    if (dlState.jobId !== jobId) return;
    Object.assign(dlState, { state, phase, ...patch });
    broadcastProgress(true);
  };

  try {
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    const zipPath = path.join(stageDir, 'archive.zip');
    const sourceOrder = requestedSource === 'auto' ? ['npmmirror', 'official'] : [requestedSource];

    let dlResult = null;
    let lastError = null;
    for (let i = 0; i < sourceOrder.length; i += 1) {
      if (signal.aborted) throw new Error('ABORTED');
      const srcName = sourceOrder[i];
      const baseMirror = lockEntry.mirrors[srcName];
      if (!baseMirror) continue;
      const targetUrl = `${baseMirror.replace(/\/+$/, '')}/${lockEntry.archivePath.replace(/^\/+/, '')}`;

      setPhase('downloading', 'downloading', {
        source: srcName,
        downloadedBytes: 0,
        totalBytes: 0,
        speedBytesPerSec: 0,
        etaSeconds: null,
      });

      const started = Date.now();
      let lastEmit = 0;
      const onChunk = (received, total) => {
        const now = Date.now();
        if (now - lastEmit < 120 && received !== total) return;
        lastEmit = now;
        const elapsedSec = Math.max(0.1, (now - started) / 1000);
        const speed = Math.round(received / elapsedSec);
        const eta = total > received && speed > 0 ? Math.ceil((total - received) / speed) : null;
        if (dlState.jobId === jobId) {
          dlState.downloadedBytes = received;
          dlState.totalBytes = total;
          dlState.speedBytesPerSec = speed;
          dlState.etaSeconds = eta;
          broadcastProgress(false);
        }
      };

      try {
        dlResult = await fetchDownloadOnce({
          url: targetUrl,
          allowedHosts: lockEntry.allowedHosts,
          destPath: zipPath,
          signal,
          onChunk,
          useProxy: false,
          expectedSize: lockEntry.size,
        });
        break;
      } catch (err) {
        if (signal.aborted || err?.message === 'ABORTED') throw new Error('ABORTED');
        // 直连网络失败且本机存在可用代理时，仅做 1 次安全代理回退（不覆盖重定向拦截错误）
        if (err?.networkFailure && getConfiguredProxyUrl()) {
          try {
            dlResult = await fetchDownloadOnce({
              url: targetUrl,
              allowedHosts: lockEntry.allowedHosts,
              destPath: zipPath,
              signal,
              onChunk,
              useProxy: true,
              expectedSize: lockEntry.size,
            });
            break;
          } catch (proxyErr) {
            if (signal.aborted || proxyErr?.message === 'ABORTED') throw new Error('ABORTED');
            lastError = proxyErr;
            continue;
          }
        }
        lastError = err;
        // 若为重定向拦截且无更多源可切则立即报错
        if (i === sourceOrder.length - 1) throw err;
      }
    }

    if (!dlResult) {
      throw lastError || new ManagedBrowserError(502, 'MB_DOWNLOAD_FAILED', '受管浏览器下载失败');
    }
    if (signal.aborted) throw new Error('ABORTED');

    // verifying：先校验精确字节数再常量时间校验 SHA-256 与锁文件精确一致
    setPhase('verifying', 'verifying');
    if (Number.isInteger(lockEntry.size) && lockEntry.size > 0 && dlResult.bytes !== lockEntry.size) {
      throw new ManagedBrowserError(409, 'MB_CHECKSUM_UNAVAILABLE', '下载文件字节数与锁文件不匹配');
    }
    const actualBuf = Buffer.from(dlResult.sha256, 'utf8');
    const expectBuf = Buffer.from(lockEntry.sha256, 'utf8');
    const hashOk = actualBuf.length === expectBuf.length && crypto.timingSafeEqual(actualBuf, expectBuf);
    if (!hashOk) {
      throw new ManagedBrowserError(409, 'MB_CHECKSUM_UNAVAILABLE', '下载文件 SHA-256 校验与锁文件不匹配');
    }

    // extracting：两趟流式安全 ZIP 解压
    setPhase('extracting', 'extracting');
    const extractDir = path.join(stageDir, 'unpacked');
    await extractSafeZip(zipPath, extractDir, {
      maxEntryBytes: lockEntry.maxEntryBytes,
      maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
      maxCompressionRatio: lockEntry.maxCompressionRatio,
    });
    if (signal.aborted) throw new Error('ABORTED');

    // activating：激活前强校验锁定的可执行文件存在、非软链、为普通文件且位于解包根内
    setPhase('activating', 'activating');
    verifyExtractedExecutable(extractDir, lockEntry.executableRelPath);
    const currentDir = path.join(runtimeRoot, 'current');
    const backupDir = path.join(runtimeRoot, `.old-${crypto.randomBytes(3).toString('hex')}`);
    const meta = {
      version: lockEntry.version,
      platKey: lockEntry.platKey,
      executableRelPath: lockEntry.executableRelPath,
      sha256: lockEntry.sha256,
      installedAt: new Date().toISOString(),
    };
    activateStagedRuntime({
      currentDir,
      stageDir: extractDir,
      backupDir,
      metaPath: path.join(runtimeRoot, 'current.json'),
      metaPayload: meta,
    });

    setPhase('ready', 'done', { error: null });
  } catch (err) {
    if (signal.aborted || err?.message === 'ABORTED') {
      if (dlState.jobId === jobId) {
        Object.assign(dlState, {
          state: 'idle',
          phase: 'idle',
          downloadedBytes: 0,
          totalBytes: 0,
          speedBytesPerSec: 0,
          etaSeconds: null,
          error: null,
        });
        broadcastProgress(true);
      }
    } else {
      const code = err instanceof ManagedBrowserError ? err.code : 'MB_DOWNLOAD_FAILED';
      const message = err instanceof ManagedBrowserError ? err.error : `下载或解包失败: ${err?.message || err}`;
      setPhase('error', 'error', { error: { code, message } });
    }
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    if (dlState.jobId === jobId) {
      dlState.abortController = null;
      dlState.activeStageDir = null;
    }
  }
}

export function cancelRuntimeDownload() {
  if (downloadStartingLock && !ACTIVE_STATES.has(dlState.state)) {
    // 尚在同步启动前置校验窗口：仅置标志，不写入无法推进的 cancelling 态
    startAbortRequested = true;
    return { ok: true, cancelled: true, state: 'idle' };
  }
  if (!ACTIVE_STATES.has(dlState.state)) {
    return { ok: true, cancelled: false, state: 'idle' };
  }
  dlState.state = 'cancelling';
  dlState.phase = 'cancelling';
  broadcastProgress(false);
  try { dlState.abortController?.abort(); } catch { /* ignore */ }
  return { ok: true, cancelled: true, state: dlState.state };
}

export function deleteManagedRuntime({ isBrowserRunning = false, homeOverride = null } = {}) {
  if (isBrowserRunning) {
    throw new ManagedBrowserError(409, 'MB_BROWSER_RUNNING', '专属工作浏览器运行中，请先关闭再卸载受管内核');
  }
  if (isDownloadActive()) {
    throw new ManagedBrowserError(409, 'MB_DOWNLOAD_IN_PROGRESS', '下载进行中，无法卸载受管内核');
  }
  const root = managedRuntimeRoot(homeOverride);
  if (!fs.existsSync(root)) {
    return { ok: true, removed: false };
  }
  const rootLst = fs.lstatSync(root);
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', '受管内核目录异常，拒绝卸载');
  }
  const rootReal = fs.realpathSync(root);
  const targets = [path.join(rootReal, 'current'), path.join(rootReal, 'current.json')];
  let removed = false;
  for (const t of targets) {
    let lst;
    try {
      lst = fs.lstatSync(t);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) continue;
    const realT = fs.realpathSync(t);
    if (!realT.startsWith(`${rootReal}${path.sep}`)) continue;
    fs.rmSync(realT, { recursive: true, force: true });
    removed = true;
  }
  return { ok: true, removed };
}

/**
 * 同步激活暂存的托管浏览器运行时目录：
 * - 升级场景（currentDir 已存在）：先移至 backupDir，再将 stageDir 移至 currentDir 并写 metaPath；
 *   若写 metaPath 失败，清理半成品 currentDir 并恢复 backupDir -> currentDir；成功后清理 backupDir。
 * - 首次安装场景（currentDir 不存在）：将 stageDir 移至 currentDir 后若写 metaPath 失败，清理半成品 currentDir。
 */
export function activateStagedRuntime({
  currentDir,
  stageDir,
  backupDir,
  metaPath,
  metaPayload,
  writeMetaSync = (p, data) => atomicWriteJsonSync(p, data),
} = {}) {
  if (backupDir && fs.existsSync(backupDir)) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  let hadBackup = false;
  let promoted = false;
  if (fs.existsSync(currentDir)) {
    fs.renameSync(currentDir, backupDir);
    hadBackup = true;
  }
  try {
    fs.renameSync(stageDir, currentDir);
    promoted = true;
    writeMetaSync(metaPath, metaPayload);
  } catch (err) {
    let rollbackError = null;
    if (promoted && fs.existsSync(currentDir)) {
      try {
        fs.rmSync(currentDir, { recursive: true, force: true });
      } catch (rmErr) {
        rollbackError = rmErr;
      }
    }
    if (hadBackup && fs.existsSync(backupDir) && !fs.existsSync(currentDir)) {
      try {
        fs.renameSync(backupDir, currentDir);
      } catch (restoreErr) {
        rollbackError = rollbackError || restoreErr;
      }
    }
    if (rollbackError && err && typeof err === 'object') {
      err.rollbackError = rollbackError;
    }
    throw err;
  }
  if (hadBackup && backupDir && fs.existsSync(backupDir)) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
