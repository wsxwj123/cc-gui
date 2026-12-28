// r327: 公共真背压纯流式 TAR 安全解包与归档路径校验模块。
// 供 server/services/cli-installer.js（324 MiB+ 平台分包，内存常驻 <= 16 MiB）
// 与 scripts/prepare-bundled-runtime.mjs 共用，彻底消除重复实现与 on('data', async...) 失控缓冲。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SYMLINK_DEPTH = 8;

const DEFAULT_MAX_PAX_BYTES = 64 * 1024;
const DEFAULT_MAX_GNU_LONG_NAME_BYTES = 4 * 1024;
const DEFAULT_MAX_TOTAL_META_BYTES = 256 * 1024;
const DEFAULT_MAX_META_BLOCKS = 128;
const DEFAULT_MAX_TRAILING_ZERO_BYTES = 64 * 1024;
const DEFAULT_STREAM_HIGH_WATER_MARK = 64 * 1024;
const FORBIDDEN_GLOBAL_PAX_KEYS = new Set(['path', 'linkpath', 'size']);

/**
 * 校验标准 USTAR / POSIX 512 字节 TAR 头部校验和（兼容无符号与历史有符号字节和）。
 */
export function verifyTarHeaderChecksum(headerBuf, { allowMissing = false } = {}) {
  if (!headerBuf || headerBuf.length < 512) {
    throw new ArchiveError('ARCHIVE_UNSAFE', 'TAR 头部长度不足 512 字节');
  }
  const chksumRaw = headerBuf.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim();
  if (!chksumRaw) {
    if (allowMissing) return;
    throw new ArchiveError('ARCHIVE_UNSAFE', 'TAR 头部校验和字段缺失或非法');
  }
  if (!/^[0-7]+$/.test(chksumRaw)) {
    throw new ArchiveError('ARCHIVE_UNSAFE', 'TAR 头部校验和字段缺失或非法');
  }
  const expected = parseInt(chksumRaw, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const b = (i >= 148 && i < 156) ? 0x20 : headerBuf[i];
    unsignedSum += b;
    signedSum += (b >= 128 ? b - 256 : b);
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw new ArchiveError('ARCHIVE_UNSAFE', 'TAR 头部校验和不匹配');
  }
}

export class ArchiveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ArchiveError';
    this.code = code; // 'ARCHIVE_UNSAFE' | 'ARCHIVE_TOO_LARGE' | 'CANCELLED' | 'DISK_OR_PERMISSION_ERROR'
    this.fatal = true;
  }
}

/**
 * 解析 TAR 头八进制或 GNU base-256 数值字段。
 * 拒绝负数 base-256、超出 Number.MAX_SAFE_INTEGER 及非法八进制字符。
 */
export function parseTarOctal(buf) {
  if (!buf || buf.length === 0) return 0;
  if ((buf[0] & 0x80) !== 0) {
    if ((buf[0] & 0x40) !== 0) {
      throw new ArchiveError('ARCHIVE_UNSAFE', 'TAR 头 GNU base-256 字段不支持负数编码');
    }
    let val = BigInt(buf[0] & 0x3f);
    for (let i = 1; i < buf.length; i += 1) {
      val = (val << 8n) | BigInt(buf[i]);
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ArchiveError('ARCHIVE_UNSAFE', `TAR 头 GNU base-256 数值超出安全整数上限: ${val.toString()}`);
    }
    return Number(val);
  }
  const s = buf.toString('ascii').replace(/\0.*$/, '').trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) {
    throw new ArchiveError('ARCHIVE_UNSAFE', `TAR 头八进制数值字段非法: ${s}`);
  }
  const n = parseInt(s, 8);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ArchiveError('ARCHIVE_UNSAFE', `TAR 头数值字段非法或溢出: ${s}`);
  }
  return n;
}

/**
 * 纯 Buffer UTF-8 字节偏移解析 PAX 扩展头（避免多字节字符按 UTF-16 长度错位）。
 */
export function parsePaxRecords(dataBuf) {
  const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
  const out = Object.create(null);
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp < 0) {
      throw new ArchiveError('ARCHIVE_UNSAFE', 'PAX 记录格式畸形: 缺少长度分隔空格');
    }
    const lenStr = buf.subarray(pos, sp).toString('ascii');
    const len = Number(lenStr);
    if (!Number.isInteger(len) || len <= 0 || pos + len > buf.length) {
      throw new ArchiveError('ARCHIVE_UNSAFE', `PAX 记录长度非法或越界: ${lenStr}`);
    }
    let recEnd = pos + len;
    if (recEnd > sp + 1 && buf[recEnd - 1] === 0x0a) recEnd -= 1;
    const rec = buf.subarray(sp + 1, recEnd);
    const eq = rec.indexOf(0x3d);
    if (eq > 0) {
      const k = rec.subarray(0, eq).toString('utf8');
      const v = rec.subarray(eq + 1).toString('utf8');
      if (!FORBIDDEN_JSON_KEYS.has(k)) out[k] = v;
    }
    pos += len;
  }
  return out;
}

/**
 * 归档条目路径、条目数、大小写碰撞、文件-目录前缀碰撞及符号链/硬链接安全校验器。
 */
export function createArchiveValidator(opts = {}) {
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : 64;
  const allowSymlinks = opts.allowSymlinks === true;
  const allowInternalHardLinks = opts.allowInternalHardLinks === true;

  const seenLower = new Map();
  const fileKeys = new Set();
  const dirKeys = new Set();
  const symlinks = [];
  const hardlinks = [];
  let entryCount = 0;

  function validateRawPath(rawName, { allowTrailingSlash = false } = {}) {
    if (typeof rawName !== 'string' || !rawName) {
      throw new ArchiveError('ARCHIVE_UNSAFE', '归档包含空路径条目');
    }
    if (CTRL_CHAR_RE.test(rawName)) {
      throw new ArchiveError('ARCHIVE_UNSAFE', '归档路径包含控制字符');
    }
    if (rawName.startsWith('/') || rawName.startsWith('\\')) {
      throw new ArchiveError('ARCHIVE_UNSAFE', `归档路径禁止绝对路径: ${rawName}`);
    }
    if (/^[A-Za-z]:/.test(rawName)) {
      throw new ArchiveError('ARCHIVE_UNSAFE', `归档路径禁止盘符路径: ${rawName}`);
    }
    let normalized = rawName.replace(/\\/g, '/');
    let trailingSlash = false;
    if (normalized.endsWith('/')) {
      if (!allowTrailingSlash) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档文件路径非法尾斜杠: ${rawName}`);
      }
      trailingSlash = true;
      normalized = normalized.slice(0, -1);
      if (!normalized || normalized.endsWith('/')) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档目录路径非法: ${rawName}`);
      }
    }
    const parts = normalized.split('/');
    for (const seg of parts) {
      if (!seg) throw new ArchiveError('ARCHIVE_UNSAFE', `归档路径含空段: ${rawName}`);
      if (seg === '.' || seg === '..') {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档路径禁止 . 或 .. 段: ${rawName}`);
      }
      if (seg.includes(':')) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档路径禁止 NTFS 备用数据流 (ADS) / 冒号: ${rawName}`);
      }
      if (/[ .]$/.test(seg)) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档路径禁止尾部点或空格: ${rawName}`);
      }
      if (WIN_RESERVED_RE.test(seg)) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档路径禁止 Windows 保留设备名: ${rawName}`);
      }
    }
    return { normPath: parts.join('/'), parts, trailingSlash };
  }

  function registerEntry(rawName, kind, linkname = '') {
    const { normPath, parts } = validateRawPath(rawName, { allowTrailingSlash: kind === 'dir' });
    const lowerKey = normPath.toLowerCase();

    if (kind === 'file' || kind === 'dir' || kind === 'symlink' || kind === 'hardlink') {
      entryCount += 1;
      if (entryCount > maxEntries) {
        throw new ArchiveError('ARCHIVE_TOO_LARGE', `归档条目数超出上限 (${entryCount} > ${maxEntries})`);
      }
    }

    if (seenLower.has(lowerKey)) {
      throw new ArchiveError('ARCHIVE_UNSAFE', `归档存在大小写不敏感路径碰撞: ${normPath}`);
    }
    for (let i = 1; i < parts.length; i += 1) {
      const prefixLower = parts.slice(0, i).join('/').toLowerCase();
      if (fileKeys.has(prefixLower)) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档存在文件-目录前缀碰撞: ${normPath}`);
      }
      if (!dirKeys.has(prefixLower)) {
        dirKeys.add(prefixLower);
      }
    }
    if (kind === 'file' || kind === 'symlink' || kind === 'hardlink') {
      if (dirKeys.has(lowerKey)) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档存在文件-目录前缀碰撞: ${normPath}`);
      }
      fileKeys.add(lowerKey);
    } else if (kind === 'dir') {
      if (fileKeys.has(lowerKey)) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档存在文件-目录前缀碰撞: ${normPath}`);
      }
      dirKeys.add(lowerKey);
    }
    seenLower.set(lowerKey, kind);

    if (kind === 'symlink') {
      if (!allowSymlinks) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档包含禁止的符号链: ${normPath}`);
      }
      if (!linkname || CTRL_CHAR_RE.test(linkname) || linkname.startsWith('/') || linkname.startsWith('\\') || /^[A-Za-z]:/.test(linkname)) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档符号链目标非法或指向根目录外: ${normPath} -> ${linkname}`);
      }
      symlinks.push({ normPath, linkname: linkname.replace(/\\/g, '/') });
    } else if (kind === 'hardlink') {
      if (!allowInternalHardLinks) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档包含默认禁止的硬链接: ${normPath} -> ${linkname}`);
      }
      const targetCheck = validateRawPath(linkname, { allowTrailingSlash: false });
      hardlinks.push({ normPath, linkname: targetCheck.normPath });
    }
    return normPath;
  }

  function validateSymlinkTargets() {
    if (symlinks.length === 0) return;
    const linkMap = new Map();
    for (const s of symlinks) linkMap.set(s.normPath.toLowerCase(), s.linkname);

    const resolveVirtual = (startPath, depth = 0, visiting = new Set()) => {
      if (depth > MAX_SYMLINK_DEPTH) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `归档存在符号链环路或跳数超限 (>${MAX_SYMLINK_DEPTH}): ${startPath}`);
      }
      const parts = startPath.split('/');
      const acc = [];
      for (let i = 0; i < parts.length; i += 1) {
        const seg = parts[i];
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          if (acc.length === 0) {
            throw new ArchiveError('ARCHIVE_UNSAFE', `归档符号链越界逃逸出解压根: ${startPath}`);
          }
          acc.pop();
          continue;
        }
        acc.push(seg);
        const curKey = acc.join('/').toLowerCase();
        if (linkMap.has(curKey)) {
          if (visiting.has(curKey)) {
            throw new ArchiveError('ARCHIVE_UNSAFE', `归档存在符号链环路: ${curKey}`);
          }
          const nextVisiting = new Set(visiting);
          nextVisiting.add(curKey);
          const rawTarget = linkMap.get(curKey);
          if (rawTarget.startsWith('/') || /^[A-Za-z]:/.test(rawTarget)) {
            throw new ArchiveError('ARCHIVE_UNSAFE', `归档符号链指向解压根外: ${curKey} -> ${rawTarget}`);
          }
          const parentParts = acc.slice(0, -1);
          const combined = [...parentParts, ...rawTarget.split('/')];
          const resolvedMid = [];
          for (const cp of combined) {
            if (!cp || cp === '.') continue;
            if (cp === '..') {
              if (resolvedMid.length === 0) {
                throw new ArchiveError('ARCHIVE_UNSAFE', `归档链式符号链越界逃逸: ${curKey} -> ${rawTarget}`);
              }
              resolvedMid.pop();
            } else {
              resolvedMid.push(cp);
            }
          }
          const restParts = parts.slice(i + 1);
          const expanded = [...resolvedMid, ...restParts].join('/');
          return resolveVirtual(expanded, depth + 1, nextVisiting);
        }
      }
      return acc.join('/');
    };

    for (const s of symlinks) {
      const parentParts = s.normPath.split('/').slice(0, -1);
      const targetCombined = [...parentParts, ...s.linkname.split('/')].join('/');
      resolveVirtual(targetCombined, 0, new Set([s.normPath.toLowerCase()]));
    }
    for (const [lowerKey, kind] of seenLower.entries()) {
      if (kind === 'symlink') continue;
      resolveVirtual(lowerKey, 0, new Set());
    }
  }

  return { registerEntry, validateRawPath, validateSymlinkTargets, hardlinks, symlinks };
}

/**
 * 真正纯流式异步背压 TAR 解包引擎（for await + 固定 512B 头滑窗 + try/finally 释放句柄）。
 *
 * - 严禁 `on('data', async ...)`，天然与 Node Readable / Gunzip 背压联动，324 MiB–1 GiB 解包内存常驻 <= 16 MiB；
 * - 每个解压 chunk 到达瞬间即累计 totalDecompressedBytes，超限或 signal.aborted 立即 destroy 流并关闭当前 FileHandle；
 * - 默认严格模式（给 CLI 安装器使用）：仅放行普通文件 ('0'/'\0')、目录 ('5')、PAX ('x'/'g', <= 64 KiB)、GNU LongName ('L', <= 4 KiB)；
 *   拒绝硬链接 ('1')、软链 ('2')、设备 ('3'/'4')、FIFO ('6')、稀疏 ('S')、未知类型与一切路径攻击；
 * - 可选通过 `fileFilter(normPath)` 仅白名单落盘指定文件，其余合规普通文件直接流式跳过不写盘。
 *
 * @param {import('node:stream').Readable} tarStream 未压缩的 TAR 字节流（如 gunzip 输出流或原始 TAR 流）
 * @param {string} destDir 解压目标根目录
 * @param {object} [opts]
 */
export async function extractTarStreamSafely(tarStream, destDir, opts = {}) {
  const maxExtractedBytes = Number.isInteger(opts.maxExtractedBytes) && opts.maxExtractedBytes > 0
    ? opts.maxExtractedBytes
    : 1024 * 1024 * 1024; // 1024 MiB
  const maxDecompressedBytes = Number.isInteger(opts.maxDecompressedBytes) && opts.maxDecompressedBytes > 0
    ? opts.maxDecompressedBytes
    : maxExtractedBytes + 8 * 1024 * 1024;
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : 64;
  const allowSymlinks = opts.allowSymlinks === true;
  const allowInternalHardLinks = opts.allowInternalHardLinks === true;
  const allowGnuLongLink = opts.allowGnuLongLink === true;
  const allowContiguous = opts.allowContiguous === true; // typeflag '7'，仅兼容旧归档
  const maxPaxBytes = Number.isInteger(opts.maxPaxBytes) && opts.maxPaxBytes > 0
    ? opts.maxPaxBytes
    : DEFAULT_MAX_PAX_BYTES;
  const maxGnuLongNameBytes = Number.isInteger(opts.maxGnuLongNameBytes) && opts.maxGnuLongNameBytes > 0
    ? opts.maxGnuLongNameBytes
    : DEFAULT_MAX_GNU_LONG_NAME_BYTES;
  const maxTotalMetaBytes = Number.isInteger(opts.maxTotalMetaBytes) && opts.maxTotalMetaBytes > 0
    ? opts.maxTotalMetaBytes
    : DEFAULT_MAX_TOTAL_META_BYTES;
  const maxMetaBlocks = Number.isInteger(opts.maxMetaBlocks) && opts.maxMetaBlocks > 0
    ? opts.maxMetaBlocks
    : DEFAULT_MAX_META_BLOCKS;
  const maxTrailingZeroBytes = Number.isInteger(opts.maxTrailingZeroBytes) && opts.maxTrailingZeroBytes > 0
    ? opts.maxTrailingZeroBytes
    : DEFAULT_MAX_TRAILING_ZERO_BYTES;
  const fileFilter = typeof opts.fileFilter === 'function' ? opts.fileFilter : null;
  const createDirectories = opts.createDirectories !== false;
  const allowMissingChecksum = opts.verifyChecksum === 'if-present';
  const signal = opts.signal || null;

  const validator = createArchiveValidator({
    maxEntries,
    allowSymlinks,
    allowInternalHardLinks,
  });

  const entries = [];
  const headerBuf = Buffer.allocUnsafe(512);
  let headerFill = 0;

  let state = 'header'; // 'header' | 'meta' | 'file' | 'skip' | 'pad' | 'done'
  let remaining = 0;
  let pad = 0;
  let metaType = '';
  let metaBuf = null;
  let metaFill = 0;
  let globalPax = Object.create(null);
  let nextPax = Object.create(null);
  let gnuLongName = null;
  let gnuLongLink = null;

  let currentFh = null;
  let totalDecompressed = 0;
  let totalExtracted = 0;
  let totalMetaBytes = 0;
  let metaBlockCount = 0;
  let trailingZeroBytes = 0;
  let sawEof = false;

  const closeCurrentFh = async () => {
    const fh = currentFh;
    currentFh = null;
    if (fh) {
      try { await fh.close(); } catch {}
    }
  };

  const checkAborted = () => {
    if (signal?.aborted) {
      throw new ArchiveError('CANCELLED', '归档解压已取消');
    }
  };

  const onAbort = () => {
    try { tarStream.destroy(new ArchiveError('CANCELLED', '归档解压已取消')); } catch {}
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      throw new ArchiveError('CANCELLED', '归档解压已取消');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    for await (const rawChunk of tarStream) {
      checkAborted();
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;

      totalDecompressed += chunk.length;
      if (totalDecompressed > maxDecompressedBytes) {
        throw new ArchiveError('ARCHIVE_TOO_LARGE', `归档解压流总字节超出上限 (${totalDecompressed} > ${maxDecompressedBytes})`);
      }

      let offset = 0;
      while (offset < chunk.length) {
        checkAborted();
        if (state === 'done') {
          const rest = chunk.subarray(offset);
          trailingZeroBytes += rest.length;
          if (!rest.every((b) => b === 0) || trailingZeroBytes > maxTrailingZeroBytes) {
            throw new ArchiveError('ARCHIVE_UNSAFE', 'TAR EOF 之后存在非法非零数据或尾随零字节超限');
          }
          offset = chunk.length;
          break;
        }

        if (state === 'header') {
          const need = 512 - headerFill;
          const take = Math.min(need, chunk.length - offset);
          chunk.copy(headerBuf, headerFill, offset, offset + take);
          headerFill += take;
          offset += take;
          if (headerFill < 512) break;
          headerFill = 0;

          if (headerBuf.every((b) => b === 0)) {
            sawEof = true;
            state = 'done';
            continue;
          }

          verifyTarHeaderChecksum(headerBuf, { allowMissing: allowMissingChecksum });

          const rawNameField = headerBuf.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
          const prefixField = headerBuf.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
          const magic = headerBuf.subarray(257, 263).toString('ascii');
          const baseName = (magic.startsWith('ustar') && prefixField) ? `${prefixField}/${rawNameField}` : rawNameField;
          const rawLinkField = headerBuf.subarray(157, 257).toString('utf8').replace(/\0.*$/, '');
          const mode = parseTarOctal(headerBuf.subarray(100, 108)) & 0o777;
          const hdrSize = parseTarOctal(headerBuf.subarray(124, 136));
          const typeflag = String.fromCharCode(headerBuf[156]);
          const hdrPad = (512 - (hdrSize % 512)) % 512;

          if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L' || (typeflag === 'K' && allowGnuLongLink)) {
            const singleLimit = (typeflag === 'L' || typeflag === 'K') ? maxGnuLongNameBytes : maxPaxBytes;
            metaBlockCount += 1;
            totalMetaBytes += Math.max(512, hdrSize);
            if (metaBlockCount > maxMetaBlocks || hdrSize > singleLimit || totalMetaBytes > maxTotalMetaBytes) {
              throw new ArchiveError(
                'ARCHIVE_UNSAFE',
                `TAR 扩展元数据块超出安全上限: size=${hdrSize}, blocks=${metaBlockCount}/${maxMetaBlocks}, total=${totalMetaBytes}/${maxTotalMetaBytes}`,
              );
            }
            metaType = typeflag;
            metaBuf = Buffer.allocUnsafe(hdrSize);
            metaFill = 0;
            remaining = hdrSize;
            pad = hdrPad;
            state = 'meta';
            if (remaining === 0 && pad === 0) {
              // 0 字节扩展块立即消费（已按 512 字节与块数计费，防止空扩展头炸弹）
              if (metaType === 'L') gnuLongName = '';
              else if (metaType === 'K') gnuLongLink = '';
              metaBuf = null;
              state = 'header';
            }
            continue;
          }

          const pax = Object.assign(Object.create(null), globalPax, nextPax);
          nextPax = Object.create(null);

          if (typeflag === 'S' || Object.keys(pax).some((k) => k.startsWith('GNU.sparse.'))) {
            throw new ArchiveError('ARCHIVE_UNSAFE', '归档包含禁止的稀疏文件 (sparse)');
          }
          if (pax['SCHILY.filetype'] && pax['SCHILY.filetype'] === 'socket') {
            throw new ArchiveError('ARCHIVE_UNSAFE', '归档包含禁止的 Unix socket');
          }

          let size = hdrSize;
          if (pax.size !== undefined) {
            const pSize = Number(pax.size);
            if (!Number.isSafeInteger(pSize) || pSize < 0) {
              throw new ArchiveError('ARCHIVE_UNSAFE', `PAX size 字段非法: ${pax.size}`);
            }
            size = pSize;
          }
          const dataPad = (512 - (size % 512)) % 512;

          const fullName = pax.path ?? gnuLongName ?? baseName;
          const fullLink = pax.linkpath ?? gnuLongLink ?? rawLinkField;
          gnuLongName = null;
          gnuLongLink = null;

          if (typeflag === '5') {
            if (size !== 0) {
              throw new ArchiveError('ARCHIVE_UNSAFE', `TAR 目录条目不得携带非零数据体 (${size}): ${fullName}`);
            }
            const normPath = validator.registerEntry(fullName, 'dir');
            if (createDirectories && !fileFilter) {
              await fsp.mkdir(path.join(destDir, ...normPath.split('/')), { recursive: true });
            }
            entries.push({ normPath, kind: 'dir', mode: mode || 0o755, size: 0 });
            state = 'header';
          } else if (typeflag === '2') {
            if (size !== 0) {
              throw new ArchiveError('ARCHIVE_UNSAFE', `TAR 符号链条目不得携带非零数据体 (${size}): ${fullName}`);
            }
            const normPath = validator.registerEntry(fullName, 'symlink', fullLink);
            entries.push({ normPath, kind: 'symlink', mode: 0o777, size: 0, linkname: fullLink });
            state = 'header';
          } else if (typeflag === '1') {
            if (size !== 0) {
              throw new ArchiveError('ARCHIVE_UNSAFE', `TAR 硬链接条目不得携带非零数据体 (${size}): ${fullName}`);
            }
            const normPath = validator.registerEntry(fullName, 'hardlink', fullLink);
            entries.push({ normPath, kind: 'hardlink', mode, size: 0, linkname: fullLink });
            state = 'header';
          } else if (typeflag === '0' || typeflag === '\0' || (typeflag === '7' && allowContiguous)) {
            if (totalExtracted + size > maxExtractedBytes) {
              throw new ArchiveError('ARCHIVE_TOO_LARGE', `归档解压总字节超出上限 (${totalExtracted + size} > ${maxExtractedBytes})`);
            }
            const normPath = validator.registerEntry(fullName, 'file');
            let targetRel = normPath;
            let shouldWrite = true;
            if (fileFilter) {
              const mapped = fileFilter(normPath);
              if (!mapped) {
                shouldWrite = false;
              } else if (typeof mapped === 'string') {
                // 对调用方 fileFilter 返回的自定义落盘路径再次强校验防穿越
                targetRel = validator.validateRawPath(mapped, { allowTrailingSlash: false }).normPath;
              }
            }

            if (shouldWrite) {
              const targetPath = path.join(destDir, ...targetRel.split('/'));
              const safeMode = (mode & 0o755) || 0o644;
              const openFlags = fs.constants.O_WRONLY
                | fs.constants.O_CREAT
                | fs.constants.O_TRUNC
                | (process.platform !== 'win32' && fs.constants.O_NOFOLLOW ? fs.constants.O_NOFOLLOW : 0);
              await fsp.mkdir(path.dirname(targetPath), { recursive: true });
              currentFh = await fsp.open(targetPath, openFlags, safeMode);
              entries.push({ normPath, targetRel, extractedPath: targetPath, kind: 'file', mode: safeMode, size, written: true });
              remaining = size;
              pad = dataPad;
              if (remaining === 0) {
                await closeCurrentFh();
                state = pad > 0 ? 'pad' : 'header';
              } else {
                state = 'file';
              }
            } else {
              entries.push({ normPath, kind: 'file', mode: mode || 0o644, size, written: false });
              remaining = size;
              pad = dataPad;
              state = (remaining > 0 || pad > 0) ? 'skip' : 'header';
            }
          } else if (typeflag === '3' || typeflag === '4') {
            throw new ArchiveError('ARCHIVE_UNSAFE', `归档包含禁止的设备节点 (typeflag=${typeflag}): ${fullName}`);
          } else if (typeflag === '6') {
            throw new ArchiveError('ARCHIVE_UNSAFE', `归档包含禁止的 FIFO 命名管道: ${fullName}`);
          } else {
            throw new ArchiveError('ARCHIVE_UNSAFE', `归档包含不支持或危险的特殊文件类型 (typeflag=${typeflag}): ${fullName}`);
          }
        } else if (state === 'meta') {
          if (remaining > 0) {
            const take = Math.min(remaining, chunk.length - offset);
            chunk.copy(metaBuf, metaFill, offset, offset + take);
            metaFill += take;
            offset += take;
            remaining -= take;
            if (remaining > 0) break;
          }
          if (pad > 0) {
            const take = Math.min(pad, chunk.length - offset);
            offset += take;
            pad -= take;
            if (pad > 0) break;
          }
          const combined = metaBuf;
          metaBuf = null;
          if (metaType === 'x') {
            Object.assign(nextPax, parsePaxRecords(combined));
          } else if (metaType === 'g') {
            const parsedGlobal = parsePaxRecords(combined);
            for (const key of Object.keys(parsedGlobal)) {
              if (FORBIDDEN_GLOBAL_PAX_KEYS.has(key)) {
                throw new ArchiveError('ARCHIVE_UNSAFE', `全局 PAX 扩展头禁止覆写 ${key} 字段`);
              }
            }
            Object.assign(globalPax, parsedGlobal);
          } else if (metaType === 'L') {
            gnuLongName = combined.toString('utf8').replace(/\0.*$/, '');
          } else if (metaType === 'K') {
            gnuLongLink = combined.toString('utf8').replace(/\0.*$/, '');
          }
          state = 'header';
        } else if (state === 'file') {
          const take = Math.min(remaining, chunk.length - offset);
          const slice = chunk.subarray(offset, offset + take);
          offset += take;
          remaining -= take;
          totalExtracted += slice.length;
          if (totalExtracted > maxExtractedBytes) {
            throw new ArchiveError('ARCHIVE_TOO_LARGE', `归档解压实际字节超出上限 (${totalExtracted} > ${maxExtractedBytes})`);
          }
          let written = 0;
          while (written < slice.length) {
            const res = await currentFh.write(slice, written, slice.length - written);
            written += res.bytesWritten;
          }
          if (remaining === 0) {
            await closeCurrentFh();
            state = pad > 0 ? 'pad' : 'header';
          }
        } else if (state === 'skip') {
          if (remaining > 0) {
            const take = Math.min(remaining, chunk.length - offset);
            offset += take;
            remaining -= take;
            totalExtracted += take;
            if (totalExtracted > maxExtractedBytes) {
              throw new ArchiveError('ARCHIVE_TOO_LARGE', `归档解压实际字节超出上限 (${totalExtracted} > ${maxExtractedBytes})`);
            }
            if (remaining > 0) break;
          }
          if (pad > 0) {
            const take = Math.min(pad, chunk.length - offset);
            offset += take;
            pad -= take;
            if (pad > 0) break;
          }
          state = 'header';
        } else if (state === 'pad') {
          const take = Math.min(pad, chunk.length - offset);
          offset += take;
          pad -= take;
          if (pad === 0) state = 'header';
        }
      }
    }

    checkAborted();
    await closeCurrentFh();

    if (!sawEof || state !== 'done' || headerFill !== 0 || remaining !== 0 || pad !== 0) {
      throw new ArchiveError(
        'ARCHIVE_UNSAFE',
        `TAR 归档截断或不完整: 缺少 EOF 全零结束块 (state=${state}, remaining=${remaining}, headerFill=${headerFill})`,
      );
    }

    validator.validateSymlinkTargets();

    // 仅在允许符号链/硬链接的场景（如 prepare-bundled-runtime.mjs）才会在全部验证完成后落盘
    for (const s of validator.symlinks) {
      const full = path.join(destDir, ...s.normPath.split('/'));
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await fsp.symlink(s.linkname, full);
    }
    for (const h of validator.hardlinks) {
      const dst = path.join(destDir, ...h.normPath.split('/'));
      const src = path.join(destDir, ...h.linkname.split('/'));
      let srcSt;
      try {
        srcSt = await fsp.lstat(src);
      } catch {
        throw new ArchiveError('ARCHIVE_UNSAFE', `硬链接源不存在: ${h.linkname}`);
      }
      if (srcSt.isSymbolicLink() || !srcSt.isFile()) {
        throw new ArchiveError('ARCHIVE_UNSAFE', `硬链接源必须是普通文件且非符号链: ${h.linkname}`);
      }
      totalExtracted += srcSt.size;
      if (totalExtracted > maxExtractedBytes) {
        throw new ArchiveError('ARCHIVE_TOO_LARGE', `硬链接实体拷贝后总字节超出上限 (${totalExtracted} > ${maxExtractedBytes})`);
      }
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst);
    }

    return entries;
  } catch (err) {
    try { tarStream.destroy(); } catch {}
    if (err instanceof ArchiveError) throw err;
    if (signal?.aborted) throw new ArchiveError('CANCELLED', '归档解压已取消');
    throw new ArchiveError('ARCHIVE_UNSAFE', `归档流解压失败: ${err?.message || err}`);
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    await closeCurrentFh();
  }
}

/**
 * 流式解压 .tar.gz / .tgz 文件到目标目录（全程真背压 + 实时解压总量止损 + try/finally 释放句柄）。
 */
export async function extractTarGzFileSafely(archivePath, destDir, opts = {}) {
  const hwm = DEFAULT_STREAM_HIGH_WATER_MARK;
  const fileStream = fs.createReadStream(archivePath, { highWaterMark: hwm });
  const gunzip = zlib.createGunzip({ chunkSize: hwm });

  const forwardError = (err) => {
    if (!gunzip.destroyed) gunzip.destroy(err);
  };
  fileStream.on('error', forwardError);
  fileStream.pipe(gunzip);

  try {
    return await extractTarStreamSafely(gunzip, destDir, opts);
  } finally {
    fileStream.off('error', forwardError);
    if (!fileStream.destroyed) fileStream.destroy();
    if (!gunzip.destroyed) gunzip.destroy();
  }
}

/**
 * 兼容 scripts/prepare-bundled-runtime.mjs 的适配入口：保持原有调用签名与语义（允许包内安全软链与可选内部硬链接），
 * 底层直接走真背压流式引擎 extractTarStreamSafely。
 */
export async function extractTarBufferSafely(tarStream, destDir, tool = {}) {
  return extractTarStreamSafely(tarStream, destDir, {
    maxExtractedBytes: tool.maxExtractedBytes ?? 500 * 1024 * 1024,
    maxDecompressedBytes: (tool.maxExtractedBytes ?? 500 * 1024 * 1024) + 32 * 1024 * 1024,
    maxEntries: tool.maxEntries ?? 20_000,
    allowSymlinks: true,
    allowInternalHardLinks: tool.allowInternalHardLinks === true,
    allowGnuLongLink: true,
    allowContiguous: true,
    maxPaxBytes: 1024 * 1024,
    maxGnuLongNameBytes: 1024 * 1024,
    maxTotalMetaBytes: 4 * 1024 * 1024,
    maxMetaBlocks: 4096,
    verifyChecksum: 'if-present',
  });
}
