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

function normalizeUnicodeForCompare(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFC').toLowerCase();
}

function splitPathSegments(rawPath) {
  const clean = normalizeRawPath(rawPath);
  if (!clean) return [];
  // 按 / 与 \ 拆分，剔除空段及尾部冗余分隔符
  return clean.split(/[/\\]+/).filter(Boolean);
}

function normalizePathForCompare(rawPath) {
  return normalizeUnicodeForCompare(
    normalizeRawPath(rawPath)
      .replace(/\\+/g, '/')
      .replace(/\/+/g, '/')
      .replace(/\/+$/g, ''),
  );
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
    const baseLower = normalizeUnicodeForCompare(segments[segments.length - 1]);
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
  const lower = normalizeUnicodeForCompare(basename);
  if (duplicateBasenames instanceof Set) {
    if (duplicateBasenames.has(lower) || duplicateBasenames.has(basename)) return true;
    for (const item of duplicateBasenames) {
      if (typeof item === 'string' && normalizeUnicodeForCompare(item) === lower) return true;
    }
    return false;
  }
  if (Array.isArray(duplicateBasenames)) {
    return duplicateBasenames.some((item) => typeof item === 'string' && normalizeUnicodeForCompare(item) === lower);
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

function isWideDisplayCodePoint(code) {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

/**
 * 估算字符串的等宽视觉列宽：先 NFC 归一化避免 NFD 组合音标被重复计列，CJK / 全角字符按 2 列计，其余按 1 列计。
 */
export function estimateDisplayColumns(str) {
  if (typeof str !== 'string' || !str) return 0;
  let cols = 0;
  for (const ch of str.normalize('NFC')) {
    const code = ch.codePointAt(0);
    cols += code !== undefined && isWideDisplayCodePoint(code) ? 2 : 1;
  }
  return cols;
}

/**
 * 判断文件标签是否需要拆分为「截断主干 + 固定扩展名」渲染：
 * 仅当存在扩展名且按显示列宽估算的展示名超过容器阈值 maxCols 时才拆分，
 * 短文件名保持单节点连续渲染，避免 WebKit flex 子项在 innerText 中插入空格。
 */
export function shouldSplitFileExt(fileParts, maxCols = 16) {
  if (!fileParts || !fileParts.ext) return false;
  const limit = Number.isFinite(maxCols) ? maxCols : 16;
  return estimateDisplayColumns(fileParts.displayName || fileParts.basename || '') > limit;
}

/**
 * 解析附件用于展示标签与重名检测的路径来源：
 * - 校验 attachment.name 经路径切分后非空（过滤 `'/'` 等纯分隔符畸形值，不采信时回落 path）；
 * - 若有效 name 为单段文件名，且与 attachment.path 的最后一段（basename）经 NFC 归一化并忽略大小写后相等，
 *   说明 path 是用户真实本地路径（而非临时上传 UUID 路径），返回 path 以保留同名文件的父目录区分能力；
 * - 否则优先返回规范化后的 name（避免临时上传 UUID 覆盖原始文件名）；
 * - 若 attachment.name 无效或为空，回落返回 attachment.path 或空串。
 */
export function resolveAttachmentLabelSource(attachment) {
  if (!attachment || typeof attachment !== 'object') return '';
  const name = normalizeRawPath(attachment.name);
  const rawPath = normalizeRawPath(attachment.path);
  const nameSegments = splitPathSegments(name);
  if (nameSegments.length > 0) {
    const effectiveName = nameSegments.length === 1 ? nameSegments[0] : nameSegments.join('/');
    if (rawPath && nameSegments.length === 1) {
      const pathSegments = splitPathSegments(rawPath);
      const pathBasename = pathSegments.length > 0 ? pathSegments[pathSegments.length - 1] : '';
      if (pathBasename && normalizeUnicodeForCompare(pathBasename) === normalizeUnicodeForCompare(effectiveName)) {
        return rawPath;
      }
    }
    return effectiveName;
  }
  return rawPath;
}

/**
 * 生成附件卡片悬停 title：
 * - 若附件同时存在非空 path 与不同的有效原文件名（如上传后的临时 UUID 路径），
 *   返回 `${label}\n${trimmedPath}`，确保超长原文件名截断后悬停仍可完整查看原名与路径；
 * - 若两者一致（真实本地路径）或仅有一侧非空，原样返回该非空值，避免纯空白 path 短路覆盖 name。
 */
export function formatAttachmentTitle(attachment, fileParts) {
  const trimmedPath = normalizeRawPath(attachment?.path);
  const label = normalizeRawPath(fileParts?.fullPath) || normalizeRawPath(attachment?.name);
  if (trimmedPath && label && trimmedPath !== label) {
    return `${label}\n${trimmedPath}`;
  }
  return trimmedPath || label || '';
}
