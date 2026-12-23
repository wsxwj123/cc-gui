// r275: 跨平台智能文件名切分与重名父目录检测纯函数。
// 统一复合扩展名正则（保留 .test.tsx / .spec.mjs / .d.ts / .min.js / .module.css / .config.ts / .stories.tsx / .tar.gz 等），
// 同时兼容 POSIX `/` 与 Windows `\` 分隔符，且不误切纯版本号点号（如 release-v1.2.3）。

export const SMART_FILE_EXT_RE = /(\.(?:test|spec|d|min|module|config|stories|tar)\.[a-z0-9]{1,8}|\.[a-z0-9]{1,10})$/i;

const PURE_NUMERIC_EXT_RE = /^\.\d+$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:$/;

function normalizeRawPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  return rawPath.trim();
}

function splitPathSegments(rawPath) {
  const clean = normalizeRawPath(rawPath);
  if (!clean) return [];
  // 按 / 与 \ 拆分，剔除空段及尾部冗余分隔符
  return clean.split(/[/\\]+/).filter(Boolean);
}

function normalizePathForCompare(rawPath) {
  return normalizeRawPath(rawPath)
    .replace(/\\+/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/+$/g, '')
    .toLowerCase();
}

function extractParentDir(segments) {
  if (segments.length < 2) return '';
  const candidate = segments[segments.length - 2];
  // 根盘符（如 C:）不作为有意义的父目录名
  if (!candidate || WINDOWS_DRIVE_RE.test(candidate)) return '';
  return candidate;
}

/**
 * 扫描路径集合，找出在多个不同路径中重复出现的 basename（按小写归一化比较，兼容 Windows 大小写与正反斜杠）。
 * 返回 Set<string>（存小写 basename）。
 */
export function detectDuplicateBasenames(paths) {
  const dupes = new Set();
  if (!paths || typeof paths[Symbol.iterator] !== 'function') return dupes;

  const byBasename = new Map();
  for (const raw of paths) {
    const segments = splitPathSegments(raw);
    if (segments.length === 0) continue;
    const baseLower = segments[segments.length - 1].toLowerCase();
    const normPath = normalizePathForCompare(raw);
    let pathSet = byBasename.get(baseLower);
    if (!pathSet) {
      pathSet = new Set();
      byBasename.set(baseLower, pathSet);
    }
    pathSet.add(normPath);
    if (pathSet.size > 1) {
      dupes.add(baseLower);
    }
  }
  return dupes;
}

function splitStemAndExt(basename) {
  if (!basename) return { stem: '', ext: '' };
  const match = SMART_FILE_EXT_RE.exec(basename);
  if (!match) return { stem: basename, ext: '' };

  const ext = match[1];
  const stem = basename.slice(0, basename.length - ext.length);

  // 1) 点文件无主干（如 .gitignore / .env）：不切出扩展名，整串保留在 stem
  if (!stem) return { stem: basename, ext: '' };

  // 2) 单段纯数字尾缀（如 release-v1.2.3 的 .3、README.2026 的 .2026）：属于版本号/编号，不误切为扩展名
  if (PURE_NUMERIC_EXT_RE.test(ext)) {
    return { stem: basename, ext: '' };
  }

  return { stem, ext };
}

function isBasenameDuplicate(basename, duplicateBasenames) {
  if (!basename || !duplicateBasenames) return false;
  const lower = basename.toLowerCase();
  if (duplicateBasenames instanceof Set) {
    return duplicateBasenames.has(lower) || duplicateBasenames.has(basename);
  }
  if (Array.isArray(duplicateBasenames)) {
    return duplicateBasenames.some((item) => typeof item === 'string' && item.toLowerCase() === lower);
  }
  return false;
}

/**
 * 将原始文件路径拆解为智能展示部件：
 * - fullPath: 原始路径（trim 后，供 title 悬停展示完整路径）
 * - basename: 文件名（含扩展名）
 * - stem: 文件主干（可供省略号截断）
 * - ext: 完整单段或复合扩展名（含前导 `.`，无扩展名时为 ''）
 * - parentDir: 仅当重名且存在有效父目录时返回最近一级父目录名，否则为 ''
 * - rawParentDir: 实际最近一级父目录名（无论是否重名）
 * - isDuplicate: 是否命中重名集合
 * - displayName: 组合后的紧凑展示名（重名带 `parentDir/basename`，否则 `basename`）
 */
export function formatSmartFileParts(rawPath, duplicateBasenames = null) {
  const fullPath = normalizeRawPath(rawPath);
  if (!fullPath) {
    return {
      fullPath: '',
      basename: '',
      stem: '',
      ext: '',
      parentDir: '',
      rawParentDir: '',
      isDuplicate: false,
      displayName: '',
    };
  }

  const segments = splitPathSegments(fullPath);
  const basename = segments.length > 0 ? segments[segments.length - 1] : fullPath;
  const rawParentDir = extractParentDir(segments);
  const { stem, ext } = splitStemAndExt(basename);
  const isDuplicate = isBasenameDuplicate(basename, duplicateBasenames);
  const parentDir = isDuplicate && rawParentDir ? rawParentDir : '';
  const displayName = parentDir ? `${parentDir}/${basename}` : basename;

  return {
    fullPath,
    basename,
    stem,
    ext,
    parentDir,
    rawParentDir,
    isDuplicate,
    displayName,
  };
}

/**
 * 解析附件用于展示标签与重名检测的路径来源：
 * - 若 attachment.name 非空且与 attachment.path 的最后一段（basename）忽略大小写相等，
 *   说明 path 是用户真实本地路径（而非临时上传 UUID 路径），返回 path 以保留同名文件的父目录区分能力；
 * - 否则若 attachment.name 非空，优先返回 attachment.name（避免临时上传 UUID 覆盖原始文件名）；
 * - 若 attachment.name 为空，回落返回 attachment.path 或空串。
 */
export function resolveAttachmentLabelSource(attachment) {
  if (!attachment || typeof attachment !== 'object') return '';
  const name = normalizeRawPath(attachment.name);
  const rawPath = normalizeRawPath(attachment.path);
  if (name) {
    if (rawPath) {
      const segments = splitPathSegments(rawPath);
      const pathBasename = segments.length > 0 ? segments[segments.length - 1] : '';
      if (pathBasename && pathBasename.toLowerCase() === name.toLowerCase()) {
        return rawPath;
      }
    }
    return name;
  }
  return rawPath;
}
