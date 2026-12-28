// r332: 纯 Node.js（node:zlib + 纯 JS IEEE 802.3 CRC32）ZIP 安全解析器与统一远程技能提取守卫。
// 零第三方依赖；严格校验 EOCD/CD/LFH、单卷、hostOS 软链白名单、祖先目录大小写交叉判重、防炸弹与 3 级 ID 推导。
import zlib from 'node:zlib';
import { matchFrontmatterLine } from '../services/native-catalog-parse.js';

export const SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const MAX_ZIP_BYTES = 15 * 1024 * 1024;
export const MAX_ZIP_TOTAL_ENTRIES = 1000;
export const MAX_SKILL_FILES = 200;
export const MAX_SKILL_DEPTH = 8;
export const MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_UNPACKED_BYTES = 20 * 1024 * 1024;
export const MAX_REL_PATH_LEN = 180;
// 2 MiB 起检高压缩比(>100x)防炸弹：避免 1–2 MiB 重复纯文本被误拦，确保其能进入扫描器触发 1 MiB 文本超限（struct-limit-exceeded）报告
export const ZIP_BOMB_MIN_BYTES = 2 * 1024 * 1024;
export const ZIP_BOMB_RATIO = 100;

const SIG_EOCD = 0x06054b50;
const SIG_CDH = 0x02014b50;
const SIG_LFH = 0x04034b50;

const CTRL_RE = /[\x00-\x1f\x7f]/;
const WIN_ILLEGAL_CHAR_RE = /[<>:"|?*]/;
const WIN_DRIVE_RE = /^[A-Za-z]:/;
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]|CONIN\$|CONOUT\$)$/i;
const TRAILING_DOT_SPACE_RE = /[. ]$/;
const SKILL_MD_NAME_RE = /^SKILL\.md$/i;
const FORBIDDEN_PROTO_IDS = new Set(['__proto__', 'prototype', 'constructor']);

export class SkillArchiveError extends Error {
  constructor(code, status, message, { reason = null } = {}) {
    super(message);
    this.name = 'SkillArchiveError';
    this.code = code;
    this.status = status;
    this.reason = reason;
  }
}

// ── 256 项预生成 IEEE 802.3 CRC32（兼容 Node 20，零依赖） ─────────────────────────
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buf) {
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let c = 0xffffffff;
  for (let i = 0; i < view.length; i += 1) {
    c = CRC_TABLE[(c ^ view[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function isWindowsReservedName(seg) {
  if (typeof seg !== 'string' || !seg) return false;
  // 剥离首个点后的扩展名及尾部空格（封堵 "CON .txt"、"COM0"、"CONIN$" 等绕过）
  const stem = seg.split('.')[0].replace(/[ ]+$/, '');
  return WIN_RESERVED_RE.test(stem);
}

export function isValidSkillId(id) {
  if (typeof id !== 'string' || id.length < 1 || id.length > 128) return false;
  if (!SKILL_ID_RE.test(id)) return false;
  if (TRAILING_DOT_SPACE_RE.test(id)) return false;
  if (FORBIDDEN_PROTO_IDS.has(id.toLowerCase())) return false;
  if (isWindowsReservedName(id)) return false;
  return true;
}

/**
 * 清洗候选技能名称为合法技能 ID（纯非 ASCII 如纯中文清洗后返回 null，触发下一级回退）。
 */
export function sanitizeIdCandidate(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  // 按跨平台分隔符取末段，绝不保留目录前缀
  const segs = s.split(/[/\\]+/).filter(Boolean);
  s = segs.length ? segs[segs.length - 1] : '';
  s = s.replace(/\.(?:zip|git|md)$/i, '');
  s = s.replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '');
  s = s.replace(/^[-._]+|[-.]+$/g, '');
  if (!s || s.length > 128) return null;
  return isValidSkillId(s) ? s : null;
}

/**
 * 解码并清洗 X-Upload-Name 请求头（支持 URL 编码中文名，仅取跨平台 basename）。
 */
export function decodeUploadName(rawHeader) {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return '';
  let decoded = rawHeader.trim();
  try { decoded = decodeURIComponent(decoded); } catch { /* 保留原串继续清洗 */ }
  decoded = decoded.replace(/[\x00-\x1f\x7f]/g, '');
  const parts = decoded.split(/[/\\]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * 判断条目路径是否为操作系统打包杂质（调用前必须先过路径穿越检查）。
 */
export function isOsJunkPath(relPath) {
  if (!relPath) return true;
  const parts = relPath.split('/');
  if (parts[0].toLowerCase() === '__macosx') return true;
  const base = parts[parts.length - 1];
  const low = base.toLowerCase();
  return low === '.ds_store'
    || low.startsWith('._')
    || low === 'thumbs.db'
    || low === 'ehthumbs.db'
    || low === 'desktop.ini';
}

/**
 * 校验单条包内相对路径（供 ZIP 与 Git ls-tree 与远端仓库树共用）。
 * 返回规范化后的 POSIX 相对路径；违规抛 SkillArchiveError(422 SKILL_ARCHIVE_REJECTED)。
 */
export function validateEntryPath(rawPath, { allowDirTrailingSlash = false, skipJunkNameChecks = false } = {}) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含空路径条目', { reason: 'invalid_filename' });
  }
  if (CTRL_RE.test(rawPath)) {
    throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含非法控制字符路径', { reason: 'invalid_filename' });
  }
  if (rawPath.includes('\\') || rawPath.startsWith('/') || WIN_DRIVE_RE.test(rawPath)) {
    throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含非法绝对路径或反斜杠路径穿越', { reason: 'path_traversal' });
  }
  let p = rawPath;
  if (allowDirTrailingSlash && p.endsWith('/')) {
    p = p.slice(0, -1);
    if (!p || p.endsWith('/')) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含非法空目录路径', { reason: 'path_traversal' });
    }
  }
  if (p.length > MAX_REL_PATH_LEN) {
    throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, `压缩包路径长度超过 ${MAX_REL_PATH_LEN} 字符限制`, { reason: 'invalid_filename' });
  }
  const parts = p.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含路径穿越段（.. 或 .）', { reason: 'path_traversal' });
    }
  }
  if (skipJunkNameChecks && isOsJunkPath(p)) {
    return p;
  }
  if (parts.length - 1 > MAX_SKILL_DEPTH) {
    throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, `压缩包目录深度超过 ${MAX_SKILL_DEPTH} 层限制`, { reason: 'unpacked_too_large' });
  }
  for (const seg of parts) {
    if (WIN_ILLEGAL_CHAR_RE.test(seg) || TRAILING_DOT_SPACE_RE.test(seg)) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含跨平台非法文件名字符或尾随点/空格', { reason: 'invalid_filename' });
    }
    if (isWindowsReservedName(seg)) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含 Windows 保留设备名', { reason: 'invalid_filename' });
    }
  }
  return parts.join('/');
}

/**
 * 文件路径与全部祖先目录跨平台大小写交叉判重：
 * 拦截 ① 文件间小写碰撞 ② 文件与祖先目录同名碰撞 ③ 同祖先目录不同大小写拼写。
 */
export function assertNoCaseCollisions(relPaths) {
  const lowerFilePaths = new Set();
  const lowerDirAncestors = new Map(); // lowerDir -> originalDir
  for (const p of relPaths) {
    const lp = p.toLowerCase();
    if (lowerFilePaths.has(lp) || lowerDirAncestors.has(lp)) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包存在大小写或文件/目录路径冲突，已拒绝加载', { reason: 'case_collision' });
    }
    lowerFilePaths.add(lp);
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const anc = parts.slice(0, i).join('/');
      const la = anc.toLowerCase();
      if (lowerFilePaths.has(la)) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包存在文件与目录同名路径冲突，已拒绝加载', { reason: 'case_collision' });
      }
      const prev = lowerDirAncestors.get(la);
      if (prev !== undefined && prev !== anc) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包存在同祖先目录大小写不一致冲突，已拒绝加载', { reason: 'case_collision' });
      }
      lowerDirAncestors.set(la, anc);
    }
  }
}

function findEocdOffset(buf) {
  const minOff = Math.max(0, buf.length - (65535 + 22));
  for (let pos = buf.length - 22; pos >= minOff; pos -= 1) {
    if (buf.readUInt32LE(pos) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        return pos;
      }
    }
  }
  return -1;
}

/**
 * 纯 Node 安全 ZIP 解析器（严格遵循 r332 方案 §3.2）。
 * 返回 { entries: Array<{ path: string, content: Buffer, size: number, mode: number }>, totalUnpackedBytes: number }
 */
export function parseSkillZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, '不是有效的 ZIP 压缩包');
  }
  if (buf.length > MAX_ZIP_BYTES) {
    throw new SkillArchiveError('SKILL_ARCHIVE_TOO_LARGE', 413, `上传压缩包体积超过 ${MAX_ZIP_BYTES / (1024 * 1024)} MiB 上限`);
  }

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 尾部目录定位失败或文件已损坏');
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  // 拒绝非法多卷与无支持的 ZIP64 哨兵
  if (
    diskNumber === 0xffff || cdStartDisk === 0xffff || diskEntries === 0xffff || totalEntries === 0xffff
    || cdSize === 0xffffffff || cdOffset === 0xffffffff
  ) {
    throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, '不支持多卷或 ZIP64 扩展压缩包');
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, '不支持多卷 ZIP 压缩包');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 中央目录边界越界');
  }
  if (totalEntries > MAX_ZIP_TOTAL_ENTRIES) {
    throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, `压缩包总条目数超过 ${MAX_ZIP_TOTAL_ENTRIES} 上限`, { reason: 'entries_exceeded' });
  }

  const cdEnd = cdOffset + cdSize;
  let cursor = cdOffset;
  let parsedCount = 0;
  let totalUnpackedBytes = 0;
  const entries = [];

  while (cursor < cdEnd) {
    if (cursor + 46 > cdEnd || buf.readUInt32LE(cursor) !== SIG_CDH) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 中央目录结构损坏');
    }
    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const cdFlags = buf.readUInt16LE(cursor + 8);
    const cdMethod = buf.readUInt16LE(cursor + 10);
    const cdCrc = buf.readUInt32LE(cursor + 16);
    const cdCompSize = buf.readUInt32LE(cursor + 20);
    const cdUncompSize = buf.readUInt32LE(cursor + 24);
    const cdNameLen = buf.readUInt16LE(cursor + 28);
    const cdExtraLen = buf.readUInt16LE(cursor + 30);
    const cdCommentLen = buf.readUInt16LE(cursor + 32);
    const diskStart = buf.readUInt16LE(cursor + 34);
    const extAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + cdNameLen + cdExtraLen + cdCommentLen;
    if (recordEnd > cdEnd || diskStart !== 0) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 中央目录条目越界或跨卷');
    }
    if (cdCompSize === 0xffffffff || cdUncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, '不支持 ZIP64 超大条目');
    }
    const cdNameBuf = buf.subarray(cursor + 46, cursor + 46 + cdNameLen);
    cursor = recordEnd;
    parsedCount += 1;

    // 定位并核验 Local File Header
    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== SIG_LFH) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 本地文件头越界或魔数无效');
    }
    const lfhFlags = buf.readUInt16LE(localHeaderOffset + 6);
    const lfhMethod = buf.readUInt16LE(localHeaderOffset + 8);
    const lfhCrc = buf.readUInt32LE(localHeaderOffset + 14);
    const lfhCompSize = buf.readUInt32LE(localHeaderOffset + 18);
    const lfhUncompSize = buf.readUInt32LE(localHeaderOffset + 22);
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);

    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart > cdOffset || dataStart + cdCompSize > cdOffset) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 本地文件数据区越界');
    }
    const lfhNameBuf = buf.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + lfhNameLen);
    if (!cdNameBuf.equals(lfhNameBuf)) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 本地文件头与中央目录文件名不一致');
    }
    if (lfhMethod !== cdMethod) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 本地文件头与中央目录压缩方式不一致');
    }

    // 加密条目强阻断
    if (((cdFlags | lfhFlags) & 0x0041) !== 0 || cdMethod === 99) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '不支持加密的 ZIP 压缩包条目', { reason: 'encrypted_forbidden' });
    }
    if (cdMethod !== 0 && cdMethod !== 8) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 使用了不支持的压缩算法');
    }
    // bit 3 (Data Descriptor) 必须双侧一致；为 0 时强验全等，为 1 时 LFH 字段须全 0 或与 CD 一致
    const cdBit3 = (cdFlags & 0x0008) !== 0;
    const lfhBit3 = (lfhFlags & 0x0008) !== 0;
    if (cdBit3 !== lfhBit3) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 本地头与中央目录 Data Descriptor 标志位不一致');
    }
    if (!cdBit3) {
      if (
        lfhCrc !== cdCrc
        || lfhCompSize !== cdCompSize
        || lfhUncompSize !== cdUncompSize
        || (lfhFlags & 0x0041) !== (cdFlags & 0x0041)
      ) {
        throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 本地头与中央目录元数据交叉核验失败');
      }
    } else {
      const lfhZeroed = lfhCrc === 0 && lfhCompSize === 0 && lfhUncompSize === 0;
      const lfhMatchesCd = lfhCrc === cdCrc && lfhCompSize === cdCompSize && lfhUncompSize === cdUncompSize;
      if (!lfhZeroed && !lfhMatchesCd) {
        throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP bit 3 条目本地头长度/校验字段非法');
      }
    }
    if (cdMethod === 0 && cdCompSize !== cdUncompSize) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP STORE 条目压缩前后尺寸不一致');
    }

    // 全平台软链与 POSIX 文件类型白名单
    const hostOS = versionMadeBy >>> 8;
    const posixType = (extAttrs >>> 16) & 0o170000;
    if (posixType === 0o120000) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含符号链接，已拒绝加载', { reason: 'symlink_forbidden' });
    }
    if (hostOS === 3 || hostOS === 19) {
      if (posixType !== 0 && posixType !== 0o100000 && posixType !== 0o040000) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含非常规特殊文件或符号链接，已拒绝加载', { reason: 'symlink_forbidden' });
      }
    }
    if ((extAttrs & 0x08) !== 0) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包包含非法 DOS 卷标条目', { reason: 'invalid_filename' });
    }

    const rawName = cdNameBuf.toString('utf8');
    const isDir = rawName.endsWith('/') || posixType === 0o040000 || ((extAttrs & 0x10) !== 0 && cdUncompSize === 0 && cdCompSize === 0);

    // 先过路径安全检验（阻断 __MACOSX/../../evil 等伪装杂质穿越）
    const normPath = validateEntryPath(rawName, { allowDirTrailingSlash: isDir, skipJunkNameChecks: true });
    if (isDir) {
      if (cdCompSize > 0 || cdUncompSize > 0) {
        throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 目录条目不应包含数据体');
      }
      continue;
    }

    // 防炸弹与解包预算硬检查（预检）
    if (cdCompSize === 0 && cdUncompSize > 0) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '检测到异常零压缩体积炸弹条目', { reason: 'zip_bomb' });
    }
    if (cdUncompSize > ZIP_BOMB_MIN_BYTES && cdCompSize > 0 && (cdUncompSize / cdCompSize) > ZIP_BOMB_RATIO) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '检测到高压缩比 ZIP 炸弹，已拒绝解包', { reason: 'zip_bomb' });
    }
    if (cdUncompSize > MAX_SINGLE_FILE_BYTES) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包单文件体积超出 5 MiB 上限', { reason: 'unpacked_too_large' });
    }
    const remainingBudget = MAX_TOTAL_UNPACKED_BYTES - totalUnpackedBytes;
    if (cdUncompSize > remainingBudget) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包解压总体积超出 20 MiB 上限', { reason: 'unpacked_too_large' });
    }

    const compSlice = buf.subarray(dataStart, dataStart + cdCompSize);
    let out;
    if (cdMethod === 0) {
      out = Buffer.from(compSlice);
    } else {
      const maxOutputLength = Math.min(remainingBudget, MAX_SINGLE_FILE_BYTES);
      try {
        out = zlib.inflateRawSync(compSlice, { maxOutputLength });
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(String(err?.message || ''))) {
          const isBomb = cdCompSize > 0 && (maxOutputLength / cdCompSize) > ZIP_BOMB_RATIO;
          throw new SkillArchiveError(
            'SKILL_ARCHIVE_REJECTED',
            422,
            isBomb ? '解压时检测到 ZIP 炸弹超限，已中止' : '压缩包解压体积超限，已中止',
            { reason: isBomb ? 'zip_bomb' : 'unpacked_too_large' },
          );
        }
        throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 数据流解压失败');
      }
    }

    // 解压后长度、实测炸弹比与 CRC32 强断言
    if (out.length > ZIP_BOMB_MIN_BYTES && cdCompSize > 0 && (out.length / cdCompSize) > ZIP_BOMB_RATIO) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '实测压缩比超限（ZIP 炸弹），已拒绝', { reason: 'zip_bomb' });
    }
    if (out.length !== cdUncompSize) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 条目解压长度与头部声明不匹配');
    }
    if (crc32(out) !== cdCrc) {
      throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 条目 CRC32 完整性校验失败');
    }

    totalUnpackedBytes += out.length;
    if (totalUnpackedBytes > MAX_TOTAL_UNPACKED_BYTES) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包解压总体积超出 20 MiB 上限', { reason: 'unpacked_too_large' });
    }
    // 整包全局压缩比拦截：封堵多个 950 KiB 全零条目拼接绕过单条目检查
    if (totalUnpackedBytes > ZIP_BOMB_MIN_BYTES && buf.length > 0 && (totalUnpackedBytes / buf.length) > ZIP_BOMB_RATIO) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包整体膨胀率超限（ZIP 炸弹），已拒绝', { reason: 'zip_bomb' });
    }

    entries.push({
      path: normPath,
      content: out,
      size: out.length,
      mode: (extAttrs >>> 16) & 0o777,
    });
  }

  if (parsedCount !== totalEntries || cursor !== cdEnd) {
    throw new SkillArchiveError('SKILL_ARCHIVE_INVALID', 400, 'ZIP 中央目录条目计数与边界不一致');
  }
  return { entries, totalUnpackedBytes };
}

function parseFrontmatterNameOnly(text) {
  if (typeof text !== 'string' || text.slice(0, 3) !== '---') return null;
  const end = text.indexOf('\n---', 3);
  if (end === -1) return null;
  for (const line of text.slice(3, end).replace(/\r/g, '').split('\n')) {
    const kv = matchFrontmatterLine(line);
    if (kv && kv.key === 'name') {
      return kv.value.trim().replace(/^["']|["']$/g, '') || null;
    }
  }
  return null;
}

/**
 * 统一技能根目录探测、配额检查与 ID 三级推导（适用于 .zip 与公网 Git 仓库）。
 * rawEntries: Array<{ path, content?, size, mode?, oid?, specialKind? }>
 * 返回: Array<{ id: string, root: string, files: Array<entry>, specialEntries: Array<entry> }>
 */
export function extractSkillPackages(rawEntries, { packageNameHint = '', resolveFrontmatterName = null } = {}) {
  const validated = [];
  for (const raw of rawEntries) {
    const normPath = validateEntryPath(raw.path, { allowDirTrailingSlash: false, skipJunkNameChecks: true });
    if (isOsJunkPath(normPath)) continue;
    // 非杂质再次完整检查跨平台文件名规则
    validateEntryPath(normPath, { allowDirTrailingSlash: false, skipJunkNameChecks: false });
    validated.push({ ...raw, path: normPath });
  }

  if (validated.length === 0) {
    throw new SkillArchiveError('SKILL_EMPTY_PACKAGE', 422, '包内未发现包含 SKILL.md 的合法技能');
  }

  // 全包常规文件路径与祖先目录大小写交叉判重
  assertNoCaseCollisions(validated.map((e) => e.path));

  // 若所有剩余文件共享唯一顶层包装目录（排除 node_modules 与点开头隐藏目录），先剥离并保留该目录名作候选
  let strippedWrapper = null;
  let working = validated;
  const firstSegs = new Set(validated.map((e) => (e.path.includes('/') ? e.path.split('/')[0] : null)));
  if (firstSegs.size === 1 && !firstSegs.has(null)) {
    const candidateTop = [...firstSegs][0];
    if (candidateTop && candidateTop !== 'node_modules' && !candidateTop.startsWith('.')) {
      strippedWrapper = candidateTop;
      const prefix = `${candidateTop}/`;
      working = validated.map((e) => ({ ...e, path: e.path.slice(prefix.length) }));
    }
  }

  const rootSkillMd = working.find((e) => !e.specialKind && SKILL_MD_NAME_RE.test(e.path));
  const packages = [];

  if (rootSkillMd) {
    // 根目录单技能包：3 级优先级推导 ① 仓库名/上传压缩包名 → ② 唯一顶层包装目录名 → ③ frontmatter name
    let fmName = null;
    if (Buffer.isBuffer(rootSkillMd.content)) {
      fmName = parseFrontmatterNameOnly(rootSkillMd.content.toString('utf8'));
    } else if (typeof rootSkillMd.content === 'string') {
      fmName = parseFrontmatterNameOnly(rootSkillMd.content);
    } else if (typeof resolveFrontmatterName === 'function') {
      fmName = resolveFrontmatterName(rootSkillMd);
    }
    const id = sanitizeIdCandidate(packageNameHint)
      || sanitizeIdCandidate(strippedWrapper)
      || sanitizeIdCandidate(fmName);
    if (!id) {
      throw new SkillArchiveError(
        'SKILL_ARCHIVE_REJECTED',
        422,
        '无法推导出合法技能标识（请使用包含 ASCII 字符的文件名、包装目录或 frontmatter name）',
        { reason: 'invalid_filename' },
      );
    }
    packages.push({
      id,
      root: '',
      files: working.filter((e) => !e.specialKind),
      specialEntries: working.filter((e) => !!e.specialKind),
    });
  } else {
    // 浅度优先（BFS）定位最浅层含 SKILL.md 的目录（排除 node_modules 与点开头隐藏目录）
    const dirSet = new Set();
    for (const e of working) {
      if (e.specialKind) continue;
      const idx = e.path.lastIndexOf('/');
      if (idx === -1) continue;
      const base = e.path.slice(idx + 1);
      if (!SKILL_MD_NAME_RE.test(base)) continue;
      const dir = e.path.slice(0, idx);
      const segs = dir.split('/');
      if (segs.some((s) => s === 'node_modules' || s.startsWith('.'))) continue;
      dirSet.add(dir);
    }
    const sortedDirs = [...dirSet].sort((a, b) => {
      const da = a.split('/').length;
      const db = b.split('/').length;
      return da !== db ? da - db : a.localeCompare(b);
    });
    const chosenRoots = [];
    for (const d of sortedDirs) {
      if (chosenRoots.some((p) => d.startsWith(`${p}/`))) continue;
      chosenRoots.push(d);
    }
    if (chosenRoots.length === 0) {
      throw new SkillArchiveError('SKILL_EMPTY_PACKAGE', 422, '包内未发现包含 SKILL.md 的合法技能');
    }

    const seenLowerIds = new Set();
    for (const dir of chosenRoots) {
      const id = dir.split('/').pop();
      if (!isValidSkillId(id)) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, `技能目录名「${id}」不符合合法标识规范`, { reason: 'invalid_filename' });
      }
      const lower = id.toLowerCase();
      if (seenLowerIds.has(lower)) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '压缩包内存在大小写冲突的同名技能', { reason: 'case_collision' });
      }
      seenLowerIds.add(lower);
      const prefix = `${dir}/`;
      const memberEntries = working
        .filter((e) => e.path.startsWith(prefix))
        .map((e) => ({ ...e, path: e.path.slice(prefix.length) }));
      packages.push({
        id,
        root: dir,
        files: memberEntries.filter((e) => !e.specialKind),
        specialEntries: memberEntries.filter((e) => !!e.specialKind),
      });
    }
  }

  // 对每个技能复核文件数、路径深度、单文件与总解包字节配额
  let totalBytes = 0;
  for (const pkg of packages) {
    if (pkg.files.length > MAX_SKILL_FILES) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, `单技能文件数超过 ${MAX_SKILL_FILES} 上限`, { reason: 'unpacked_too_large' });
    }
    for (const f of pkg.files) {
      const depth = f.path.split('/').length - 1;
      if (depth > MAX_SKILL_DEPTH) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, `技能目录深度超过 ${MAX_SKILL_DEPTH} 层上限`, { reason: 'unpacked_too_large' });
      }
      const sz = typeof f.size === 'number' ? f.size : (f.content?.length || 0);
      if (sz > MAX_SINGLE_FILE_BYTES) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '技能单文件体积超出 5 MiB 上限', { reason: 'unpacked_too_large' });
      }
      totalBytes += sz;
      if (totalBytes > MAX_TOTAL_UNPACKED_BYTES) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '技能包总解包体积超出 20 MiB 上限', { reason: 'unpacked_too_large' });
      }
    }
  }

  return packages;
}
