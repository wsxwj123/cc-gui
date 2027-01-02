// r330: 音视频与原始文件流式读取的 Byte-Range 解析、强 ETag / Last-Modified / If-Range 验证
// 以及防 TOCTOU / FIFO 阻塞的安全普通文件打开原语（零第三方依赖）。
import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

const ASCII_DIGITS_RE = /^\d+$/;
const BYTE_RANGE_PREFIX_RE = /^\s*bytes=/i;

/**
 * 基于 BigInt stat 生成强 ETag 与秒级 Last-Modified。
 * @param {import('node:fs').BigIntStats} st
 */
export function buildFileValidators(st) {
  const size = typeof st.size === 'bigint' ? st.size : BigInt(st.size || 0);
  const mtimeNs = typeof st.mtimeNs === 'bigint'
    ? st.mtimeNs
    : BigInt(Math.round(Number(st.mtimeMs || 0) * 1_000_000));
  const mtimeMs = Number(mtimeNs / 1_000_000n);
  const mtimeSec = Math.floor(Number(mtimeNs / 1_000_000_000n));
  const etag = `"${size.toString(16)}-${mtimeNs.toString(16)}"`;
  const lastModified = new Date(mtimeMs).toUTCString();
  return { etag, lastModified, mtimeSec };
}

/**
 * 变体感知强 ETag 构造器（r398 M4）：
 * - 原图 / 回退原图："<origSizeHex>-<origMtimeNsHex>"
 * - 实际缩略图："<origSizeHex>-<origMtimeNsHex>-t<w>q<q>-<fmt>"
 * @param {import('node:fs').BigIntStats} st
 * @param {{ kind?: 'original'|'thumb', width?: number, quality?: number, format?: 'jpg'|'png' } | null} [variant]
 */
export function buildScopedMediaEtag(st, variant = null) {
  const size = typeof st.size === 'bigint' ? st.size : BigInt(st.size || 0);
  const mtimeNs = typeof st.mtimeNs === 'bigint'
    ? st.mtimeNs
    : BigInt(Math.round(Number(st.mtimeMs || 0) * 1_000_000));
  const base = `${size.toString(16)}-${mtimeNs.toString(16)}`;
  if (variant && variant.kind === 'thumb') {
    const w = Number(variant.width);
    const q = Number.isInteger(variant.quality) && variant.quality > 0 ? variant.quality : 78;
    const fmt = variant.format === 'png' ? 'png' : 'jpg';
    if (Number.isInteger(w) && w > 0) {
      return `"${base}-t${w}q${q}-${fmt}"`;
    }
  }
  return `"${base}"`;
}

function normalizeOpaqueEntityTag(rawTag) {
  if (typeof rawTag !== 'string') return '';
  let s = rawTag.trim();
  if (!s) return '';
  if (s.startsWith('W/') || s.startsWith('w/')) {
    s = s.slice(2).trim();
  }
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return '';
  return s;
}

/**
 * RFC 9110 §13.1.2 If-None-Match 弱比较：
 * 支持单个强/弱 ETag、引号感知逗号分隔多值列表与通配符 `*`。
 */
export function matchesIfNoneMatch(ifNoneMatchHeader, currentEtag) {
  if (typeof ifNoneMatchHeader !== 'string' || typeof currentEtag !== 'string') return false;
  const header = ifNoneMatchHeader.trim();
  if (!header) return false;
  const targetOpaque = normalizeOpaqueEntityTag(currentEtag);
  if (!targetOpaque) return false;
  if (header === '*') return true;

  // 按双引号外的逗号切分 entity-tag 列表，避免误切引号内字符
  let inQuotes = false;
  let tokenStart = 0;
  for (let i = 0; i <= header.length; i += 1) {
    const ch = i < header.length ? header[i] : ',';
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ',' && !inQuotes) {
      const part = header.slice(tokenStart, i).trim();
      tokenStart = i + 1;
      if (!part) continue;
      if (part === '*') return true;
      if (normalizeOpaqueEntityTag(part) === targetOpaque) return true;
    }
  }
  return false;
}

/**
 * RFC 9110 §13.1.5 If-Range 条件匹配：
 * - 无 If-Range 头：允许执行 Range（返回 true）；
 * - 弱 ETag（W/...）：一律判不匹配（返回 false）；
 * - 强 ETag（"..."）：须与当前强 ETag 精确相等；
 * - HTTP-date：解析成功且精确秒级时间戳严格等于文件修改秒数时匹配；
 * - 其余非法格式或非字符串：返回 false（忽略 Range，回退 200 全量）。
 */
export function matchesIfRange(ifRangeHeader, { etag, mtimeSec }) {
  if (ifRangeHeader === undefined || ifRangeHeader === null) return true;
  if (typeof ifRangeHeader !== 'string') return false;
  const raw = ifRangeHeader.trim();
  if (!raw) return false;
  if (raw.startsWith('W/') || raw.startsWith('w/')) return false;
  if (raw.startsWith('"')) {
    return raw === etag;
  }
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs)) return false;
  const parsedSec = Math.floor(parsedMs / 1000);
  return parsedSec === mtimeSec;
}

/**
 * 解析 HTTP Range 请求头（仅支持单区间 bytes 范围）。
 * 返回：
 *   - { kind: 'none' }            未携带 Range
 *   - { kind: 'ignore' }          非 bytes= / 多区间 / 畸形语法 -> 回退 200 全量（归入普通并发桶）
 *   - { kind: 'unsatisfiable' }   越界或 totalSize === 0 -> 416 Range Not Satisfiable
 *   - { kind: 'partial', start, end, length }  合法单区间 -> 206 Partial Content（归入分片并发桶）
 */
export function parseByteRange(rangeHeader, totalSize) {
  if (rangeHeader === undefined || rangeHeader === null) {
    return { kind: 'none' };
  }
  if (typeof rangeHeader !== 'string') {
    return { kind: 'ignore' };
  }
  if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
    return { kind: 'unsatisfiable' };
  }
  if (!BYTE_RANGE_PREFIX_RE.test(rangeHeader)) {
    return { kind: 'ignore' };
  }
  const spec = rangeHeader.replace(BYTE_RANGE_PREFIX_RE, '').trim();
  if (!spec || spec.includes(',')) {
    return { kind: 'ignore' };
  }
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1 || spec.indexOf('-', dashIdx + 1) !== -1) {
    return { kind: 'ignore' };
  }
  const startPart = spec.slice(0, dashIdx).trim();
  const endPart = spec.slice(dashIdx + 1).trim();

  // bytes=-suffix
  if (startPart === '') {
    if (!ASCII_DIGITS_RE.test(endPart)) return { kind: 'ignore' };
    const suffix = Number(endPart);
    if (!Number.isSafeInteger(suffix)) return { kind: 'ignore' };
    if (suffix === 0 || totalSize === 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, totalSize - suffix);
    const end = totalSize - 1;
    return { kind: 'partial', start, end, length: end - start + 1 };
  }

  if (!ASCII_DIGITS_RE.test(startPart)) return { kind: 'ignore' };
  const start = Number(startPart);
  if (!Number.isSafeInteger(start)) return { kind: 'ignore' };

  // bytes=start-
  if (endPart === '') {
    if (totalSize === 0 || start >= totalSize) return { kind: 'unsatisfiable' };
    const end = totalSize - 1;
    return { kind: 'partial', start, end, length: end - start + 1 };
  }

  // bytes=start-end
  if (!ASCII_DIGITS_RE.test(endPart)) return { kind: 'ignore' };
  const rawEnd = Number(endPart);
  if (!Number.isSafeInteger(rawEnd)) return { kind: 'ignore' };
  if (totalSize === 0 || start >= totalSize || start > rawEnd) {
    return { kind: 'unsatisfiable' };
  }
  const end = Math.min(rawEnd, totalSize - 1);
  return { kind: 'partial', start, end, length: end - start + 1 };
}

/**
 * 防 TOCTOU 与 FIFO 阻塞的安全普通文件打开原语。
 * - POSIX: open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK) -> fh.stat({ bigint: true }) 验 isFile()
 * - Windows: lstat({ bigint: true }) 拒符号链/非普通文件 -> open(O_RDONLY) -> fh.stat 核对 dev/ino/size/ctimeNs 一致
 *
 * 返回 { ok: true, fh, stat } | { ok: false, kind: 'forbidden'|'not_found'|'not_regular'|'error' }
 */
export async function openRegularFileHandle(realPath, { platform = process.platform } = {}) {
  if (platform === 'win32') {
    let lst;
    try {
      lst = await lstat(realPath, { bigint: true });
    } catch (err) {
      if (err?.code === 'ENOENT') return { ok: false, kind: 'not_found' };
      if (err?.code === 'EACCES' || err?.code === 'EPERM') return { ok: false, kind: 'forbidden' };
      return { ok: false, kind: 'error' };
    }
    if (lst.isSymbolicLink()) return { ok: false, kind: 'forbidden' };
    if (!lst.isFile()) return { ok: false, kind: 'not_regular' };

    let fh;
    try {
      fh = await open(realPath, fsConstants.O_RDONLY);
    } catch (err) {
      if (err?.code === 'ENOENT') return { ok: false, kind: 'not_found' };
      if (err?.code === 'EACCES' || err?.code === 'EPERM') return { ok: false, kind: 'forbidden' };
      return { ok: false, kind: 'error' };
    }
    try {
      const st = await fh.stat({ bigint: true });
      if (!st.isFile()) {
        await fh.close().catch(() => {});
        return { ok: false, kind: 'not_regular' };
      }
      if (
        st.dev !== lst.dev
        || st.ino !== lst.ino
        || st.size !== lst.size
        || st.ctimeNs !== lst.ctimeNs
      ) {
        await fh.close().catch(() => {});
        return { ok: false, kind: 'forbidden' };
      }
      return { ok: true, fh, stat: st };
    } catch {
      await fh.close().catch(() => {});
      return { ok: false, kind: 'error' };
    }
  }

  // POSIX (macOS / Linux)
  const flags = fsConstants.O_RDONLY
    | (fsConstants.O_NOFOLLOW || 0)
    | (fsConstants.O_NONBLOCK || 0);
  let fh;
  try {
    fh = await open(realPath, flags);
  } catch (err) {
    const code = err?.code;
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') return { ok: false, kind: 'forbidden' };
    if (code === 'ENOENT') return { ok: false, kind: 'not_found' };
    if (code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENXIO') return { ok: false, kind: 'not_regular' };
    return { ok: false, kind: 'error' };
  }
  try {
    const st = await fh.stat({ bigint: true });
    if (!st.isFile()) {
      await fh.close().catch(() => {});
      return { ok: false, kind: 'not_regular' };
    }
    return { ok: true, fh, stat: st };
  } catch {
    await fh.close().catch(() => {});
    return { ok: false, kind: 'error' };
  }
}
