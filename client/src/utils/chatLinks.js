// r339: AI 回复正文链接分类、跨平台本地文件路径安全解析、风格 1 无底原生微标映射、
// 网页链接打开方式三态偏好存取与内置浏览器事件去重标记（纯 JS，无 React/Node 依赖，裸 node 可直接单测）。

export const CHAT_WEB_LINK_MODE_KEY = 'cgui-chat-web-link-open-mode';
export const CHAT_WEB_LINK_MODES = Object.freeze(['ask', 'builtin', 'external']);
export const MAX_CHAT_LINK_HREF_BYTES = 4096;
export const MAX_CHAT_LINK_LINE_NUMBER = 1_000_000;
export const PENDING_BROWSER_OPEN_TTL_MS = 15_000;
export const PENDING_FILE_SELECT_TTL_MS = 15_000;

const ASCII_CTRL_RE = /[\x00-\x1F\x7F]/;
const SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_DRIVE_SEG_RE = /^[A-Za-z]:$/;
const WIN_DOUBLE_SEP_RE = /^[/\\]{2}/;
const WIN_DEVICE_PREFIX_RE = /^(?:\\\\[.?]\\|\\\?\?\\|\\Device\\)/i;
const WINDOWS_RESERVED_BASE_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i;
const LINE_FRAGMENT_RE = /^#(?:L(\d+)(?:-L?(\d+))?|(\d+)-(\d+))$/i;
const COLON_LINE_RANGE_RE = /:(\d+)(?::(\d+)(?:-L?(\d+)(?::(\d+))?)?|-L?(\d+)(?::(\d+))?)?$/;
const FORBIDDEN_URI_SCHEMES = new Set([
  'javascript', 'vbscript', 'data', 'blob', 'about', 'chrome', 'edge',
  'view-source', 'ftp', 'ftps', 'smb', 'ssh', 'git', 'ws', 'wss',
  'tel', 'sms', 'callto', 'facetime', 'urn', 'cid', 'mid', 'filesystem',
  'jar', 'magnet', 'intent',
]);
const PCT_RUN_RE = /(?:%[0-9A-Fa-f]{2})+/g;

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(str) {
  if (utf8Encoder) return utf8Encoder.encode(str).length;
  return str.length;
}

/**
 * 单段安全解码：仅对合法连续 `%XX` 序列尝试 UTF-8 `decodeURIComponent`，
 * 兼容含字面 `%` 的文件名（如 `report_100%.md`）及孤立非法百分号序列；
 * 若解码后包含 `/` 或 `\`，立即返回 `{ ok: false, reason: 'encoded-separator' }`。
 */
export function safeDecodeSegment(seg) {
  if (typeof seg !== 'string') return { ok: false, value: '', reason: 'invalid-segment' };
  let decoded = seg;
  if (seg.includes('%')) {
    decoded = seg.replace(PCT_RUN_RE, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
  if (decoded.includes('/') || decoded.includes('\\')) {
    return { ok: false, value: '', reason: 'encoded-separator' };
  }
  return { ok: true, value: decoded };
}

/**
 * 解析尾部 `#L行号`、`#L起-L止` 或省略 L 的区间 `#起-止`（1 <= line <= 1_000_000，逆序自动交换）。
 */
export function parseLineFragment(fragment) {
  if (typeof fragment !== 'string' || !fragment) return null;
  const m = LINE_FRAGMENT_RE.exec(fragment);
  if (!m) return null;
  const n1 = m[1] !== undefined ? Number(m[1]) : Number(m[3]);
  const n2 = m[1] !== undefined
    ? (m[2] !== undefined ? Number(m[2]) : n1)
    : Number(m[4]);
  if (
    !Number.isInteger(n1) || !Number.isInteger(n2)
    || n1 < 1 || n1 > MAX_CHAT_LINK_LINE_NUMBER
    || n2 < 1 || n2 > MAX_CHAT_LINK_LINE_NUMBER
  ) {
    return null;
  }
  return {
    startLine: Math.min(n1, n2),
    endLine: Math.max(n1, n2),
  };
}

function isValidLineOrColNumber(rawNumStr) {
  if (typeof rawNumStr !== 'string' || !/^\d+$/.test(rawNumStr)) return false;
  if (rawNumStr.length > 7) return false;
  const n = Number(rawNumStr);
  return Number.isInteger(n) && n >= 1 && n <= MAX_CHAT_LINK_LINE_NUMBER;
}

/**
 * r352 M11: 在逐段解码完成后剥离末段合法冒号行号/列号区间，供 Markdown 链接与行内代码共享。
 * 支持：`:line`、`:line:col`、`:start-end`、`:start-Lend`、`:start:col-end`、`:start:col-end:col`。
 * 守卫：
 * - 仅作用于末 `/` 或 `\` 之后；
 * - 排除无斜杠 Windows 盘符开头 `^[A-Za-z]:`（如 `C:120` 绝不误剥成单字母文件 `C`）；
 * - 剥离后的基础文件名必须非空（拒绝 `:120`、`src/:120`）；
 * - 全部捕获的行号与列号均需在 `1..MAX_CHAT_LINK_LINE_NUMBER` 内，越界或非法不剥离，交由 validateDecodedLocalPath 拦截。
 */
export function stripTrailingColonLineRange(decodedPath) {
  if (typeof decodedPath !== 'string' || !decodedPath) {
    return { path: decodedPath || '', startLine: null, endLine: null, matched: false };
  }
  const lastSlash = Math.max(decodedPath.lastIndexOf('/'), decodedPath.lastIndexOf('\\'));
  const prefix = decodedPath.slice(0, lastSlash + 1);
  const tail = decodedPath.slice(lastSlash + 1);

  if (prefix === '' && /^[A-Za-z]:/.test(tail)) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }

  const m = COLON_LINE_RANGE_RE.exec(tail);
  if (!m) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }

  const baseTail = tail.slice(0, m.index);
  if (!baseTail) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }

  const line1Str = m[1];
  const col1Str = m[2];
  const line2Str = m[3] !== undefined ? m[3] : m[5];
  const col2Str = m[4] !== undefined ? m[4] : m[6];

  if (!isValidLineOrColNumber(line1Str)) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }
  if (col1Str !== undefined && !isValidLineOrColNumber(col1Str)) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }
  if (line2Str !== undefined && !isValidLineOrColNumber(line2Str)) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }
  if (col2Str !== undefined && !isValidLineOrColNumber(col2Str)) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }

  const n1 = Number(line1Str);
  const n2 = line2Str !== undefined ? Number(line2Str) : n1;
  return {
    path: prefix + baseTail,
    startLine: Math.min(n1, n2),
    endLine: Math.max(n1, n2),
    matched: true,
  };
}

/**
 * 仅在最后一个 `/` 或 `\` 之后拆分 `#fragment` 与 `?query`，保护中间路径段中的 `#`（如 `C#/app.cs#L5`）。
 */
function splitTailFragmentAndQuery(rawPath) {
  const lastSlash = Math.max(rawPath.lastIndexOf('/'), rawPath.lastIndexOf('\\'));
  const tailStart = lastSlash + 1;
  const prefix = rawPath.slice(0, tailStart);
  let tail = rawPath.slice(tailStart);

  let startLine = null;
  let endLine = null;
  let hasLineFragment = false;
  let docFragment = '';

  const hashIdx = tail.indexOf('#');
  if (hashIdx >= 0) {
    // 若末段含多个 `#`（例如文件名自带 `#` 又接 `#L5`），优先匹配末尾 `#L...`
    const lastHashIdx = tail.lastIndexOf('#');
    const lastFrag = tail.slice(lastHashIdx);
    const parsedLast = parseLineFragment(lastFrag);
    if (parsedLast) {
      startLine = parsedLast.startLine;
      endLine = parsedLast.endLine;
      hasLineFragment = true;
      tail = tail.slice(0, lastHashIdx);
    } else {
      const frag = tail.slice(hashIdx);
      const parsedFirst = parseLineFragment(frag);
      if (parsedFirst) {
        startLine = parsedFirst.startLine;
        endLine = parsedFirst.endLine;
        hasLineFragment = true;
      } else {
        docFragment = frag;
      }
      tail = tail.slice(0, hashIdx);
    }
  }

  const queryIdx = tail.indexOf('?');
  if (queryIdx >= 0) {
    tail = tail.slice(0, queryIdx);
  }

  return {
    pathPart: prefix + tail,
    startLine,
    endLine,
    hasLineFragment,
    docFragment,
  };
}

/**
 * 双平台统一检测单段是否命中 Windows 保留设备名：
 * 严格按 `seg.replace(/[\s.]+$/g, '').split(/[.:]/)[0].replace(/\s+$/g, '')` 清洗后匹配。
 */
export function isWindowsReservedSegmentName(seg) {
  if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..') return false;
  const base = seg.replace(/[\s.]+$/g, '').split(/[.:]/)[0].replace(/\s+$/g, '');
  if (!base) return false;
  return WINDOWS_RESERVED_BASE_RE.test(base);
}

/**
 * 统一后置全量安全复检管道（全形态本地路径共用）：
 * 1. 拒空串与 ASCII 控制字符；
 * 2. 拒双前导斜杠 / UNC / Windows 设备前缀；
 * 3. 拒非首段 Windows 盘符之外的冒号（NTFS ADS）；
 * 4. 双平台统一拦截 Windows 保留设备名（含 `nul .md` / `CON   .txt` 等变体）。
 */
export function validateDecodedLocalPath(decodedPath) {
  if (typeof decodedPath !== 'string' || !decodedPath) {
    return { ok: false, reason: 'empty-file-path' };
  }
  if (ASCII_CTRL_RE.test(decodedPath)) {
    return { ok: false, reason: 'control-char' };
  }
  if (WIN_DOUBLE_SEP_RE.test(decodedPath) || WIN_DEVICE_PREFIX_RE.test(decodedPath) || decodedPath.startsWith('\\')) {
    return { ok: false, reason: 'network-or-device' };
  }

  const segs = decodedPath.split('/');
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg || seg === '.' || seg === '..') continue;
    const isLeadingWinDrive = i === 0 && WIN_DRIVE_SEG_RE.test(seg);
    if (isLeadingWinDrive) continue;
    if (seg.includes(':')) {
      return { ok: false, reason: 'ads-or-colon' };
    }
    if (isWindowsReservedSegmentName(seg)) {
      return { ok: false, reason: 'reserved-device-name' };
    }
  }
  return { ok: true };
}

/**
 * 逐段解码并重组为 `/` 分隔路径。
 */
function decodeAndRejoinPath(rawPathPart) {
  if (!rawPathPart) return { ok: false, reason: 'empty-file-path', path: '' };
  if (WIN_DOUBLE_SEP_RE.test(rawPathPart) || WIN_DEVICE_PREFIX_RE.test(rawPathPart) || rawPathPart.startsWith('\\')) {
    return { ok: false, reason: 'network-or-device', path: '' };
  }

  const leadingSlash = rawPathPart.startsWith('/');
  const trailingSlash = rawPathPart.length > 1 && (rawPathPart.endsWith('/') || rawPathPart.endsWith('\\'));
  const rawSegs = rawPathPart.split(/[/\\]/);
  const decodedSegs = [];

  for (let i = 0; i < rawSegs.length; i += 1) {
    const rawSeg = rawSegs[i];
    if (rawSeg === '') {
      // 保留首尾空段逻辑外，检测内部异常双斜杠（允许常规冗余空段在重组时折叠，但首部双斜杠已在前拦截）
      continue;
    }
    const dec = safeDecodeSegment(rawSeg);
    if (!dec.ok) {
      return { ok: false, reason: dec.reason, path: '' };
    }
    decodedSegs.push(dec.value);
  }

  let rejoined = (leadingSlash ? '/' : '') + decodedSegs.join('/');
  if (!rejoined && leadingSlash) rejoined = '/';
  if (trailingSlash && rejoined && !rejoined.endsWith('/')) {
    rejoined += '/';
  }
  return { ok: true, path: rejoined };
}

/**
 * Markdown 链接协议白名单分类器。
 * 严格优先级：空串 -> 纯 #hash -> http/https -> mailto -> file:// -> 拒非白名单协议 -> 拒 // 与 \\ -> 本地文件路径。
 */
export function classifyMarkdownHref(rawHref) {
  if (typeof rawHref !== 'string') return { kind: 'blocked', reason: 'empty' };
  const trimmed = rawHref.trim();
  if (!trimmed) return { kind: 'blocked', reason: 'empty' };
  if (ASCII_CTRL_RE.test(trimmed)) return { kind: 'blocked', reason: 'control-char' };
  if (utf8ByteLength(trimmed) > MAX_CHAT_LINK_HREF_BYTES) {
    return { kind: 'blocked', reason: 'too-long' };
  }

  // 1. 纯页内锚点
  if (trimmed.startsWith('#')) {
    return { kind: 'hash', hash: trimmed };
  }

  // 2. http / https 网页链接
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
        return { kind: 'web', url: trimmed };
      }
    } catch {}
    return { kind: 'blocked', reason: 'invalid-web-url' };
  }

  // 3. mailto 邮件链接
  if (/^mailto:/i.test(trimmed)) {
    return { kind: 'mailto', url: trimmed };
  }

  // 4. file:// URI（严苛校验 authority / 空路径 / 四斜杠 UNC / 段内编码分隔符）
  if (/^file:\/\//i.test(trimmed)) {
    // 先把 file:// 之后拆为 authority 与剩余部分（注意先不截断中间段 #）
    const headMatch = /^file:\/\/([^/?#]*)([\s\S]*)$/i.exec(trimmed);
    if (!headMatch) return { kind: 'blocked', reason: 'invalid-file-uri' };
    const rawAuthority = headMatch[1] || '';
    const rest = headMatch[2] || '';

    if (rawAuthority.includes('@')) return { kind: 'blocked', reason: 'file-userinfo' };
    if (rawAuthority.includes(':')) return { kind: 'blocked', reason: 'file-port' };
    const hostLower = rawAuthority.toLowerCase();
    if (hostLower !== '' && hostLower !== 'localhost') {
      return { kind: 'blocked', reason: 'file-non-local-host' };
    }
    if (!rest || !rest.startsWith('/')) {
      return { kind: 'blocked', reason: 'empty-file-path' };
    }

    // 按末段规则剥离尾部 #fragment 与 ?query（保中间段 #）
    const tail = splitTailFragmentAndQuery(rest);
    const rawPathname = tail.pathPart;
    if (!rawPathname || !rawPathname.startsWith('/')) {
      return { kind: 'blocked', reason: 'empty-file-path' };
    }
    // 拦截 file:////evil/share/a.txt（rest 为 //evil/share/a.txt）以及 file:///\\evil\share
    if (WIN_DOUBLE_SEP_RE.test(rawPathname) || /^\/\\/.test(rawPathname)) {
      return { kind: 'blocked', reason: 'network-or-device' };
    }

    const decoded = decodeAndRejoinPath(rawPathname);
    if (!decoded.ok) {
      return { kind: 'blocked', reason: decoded.reason };
    }

    let finalPath = decoded.path;
    // 复检前导 //（防止编码绕过）
    if (WIN_DOUBLE_SEP_RE.test(finalPath)) {
      return { kind: 'blocked', reason: 'network-or-device' };
    }
    // Windows file:///C:/... 剥离前导 /；裸盘符 file:///C: 直接拒绝
    const winDriveMatch = /^\/([A-Za-z]:\/[\s\S]*)$/.exec(finalPath);
    if (winDriveMatch) {
      finalPath = winDriveMatch[1];
    } else if (/^\/([A-Za-z]:)$/.test(finalPath)) {
      return { kind: 'blocked', reason: 'ads-or-colon' };
    }

    let startLine = tail.startLine;
    let endLine = tail.endLine;
    let hasLineFragment = tail.hasLineFragment;
    if (!hasLineFragment) {
      const stripped = stripTrailingColonLineRange(finalPath);
      if (stripped.matched) {
        finalPath = stripped.path;
        startLine = stripped.startLine;
        endLine = stripped.endLine;
        hasLineFragment = true;
      }
    }

    const check = validateDecodedLocalPath(finalPath);
    if (!check.ok) {
      return { kind: 'blocked', reason: check.reason };
    }

    return {
      kind: 'local-file',
      rawHref: trimmed,
      filePath: finalPath,
      isAbsolute: true,
      isFileUri: true,
      startLine,
      endLine,
      hasLineFragment,
      docFragment: tail.docFragment,
    };
  }

  // 4.5 拒绝裸盘符 C:（无路径分隔符）
  if (/^[A-Za-z]:$/.test(trimmed)) {
    return { kind: 'blocked', reason: 'ads-or-colon' };
  }

  // 5. 拒绝其他带协议前缀（非单字母 Windows 盘符 X:/ 或 X:\，且排除本地相对文件名带冒号后缀如 README.md:120 / C:120 交由第 7 步统一安全裁决）
  if (SCHEME_PREFIX_RE.test(trimmed) && !WIN_DRIVE_ABS_RE.test(trimmed)) {
    const colonIdx = trimmed.indexOf(':');
    const schemePart = trimmed.slice(0, colonIdx);
    const schemeLower = schemePart.toLowerCase();
    const isExplicitProtocol = trimmed.includes('://') || FORBIDDEN_URI_SCHEMES.has(schemeLower);
    const looksLikeBareDriveOrFileColon = !isExplicitProtocol && (
      schemePart.length === 1
      || schemePart.includes('.')
      || stripTrailingColonLineRange(splitTailFragmentAndQuery(trimmed).pathPart).matched
    );
    if (!looksLikeBareDriveOrFileColon) {
      return { kind: 'blocked', reason: 'forbidden-protocol' };
    }
  }

  // 6. 拒绝协议相对 // 或 UNC \\ 或单反斜杠根相对/设备前缀
  if (trimmed.startsWith('//')) {
    return { kind: 'blocked', reason: 'protocol-relative' };
  }
  if (WIN_DOUBLE_SEP_RE.test(trimmed) || WIN_DEVICE_PREFIX_RE.test(trimmed) || trimmed.startsWith('\\')) {
    return { kind: 'blocked', reason: 'network-or-device' };
  }

  // 7. 本地路径（POSIX 绝对 / Windows 盘符绝对 / 工作区相对路径）
  const tail = splitTailFragmentAndQuery(trimmed);
  if (!tail.pathPart) {
    return { kind: 'blocked', reason: 'empty-file-path' };
  }
  const decoded = decodeAndRejoinPath(tail.pathPart);
  if (!decoded.ok) {
    return { kind: 'blocked', reason: decoded.reason };
  }
  let finalPath = decoded.path;
  let startLine = tail.startLine;
  let endLine = tail.endLine;
  let hasLineFragment = tail.hasLineFragment;
  if (!hasLineFragment) {
    const stripped = stripTrailingColonLineRange(finalPath);
    if (stripped.matched) {
      finalPath = stripped.path;
      startLine = stripped.startLine;
      endLine = stripped.endLine;
      hasLineFragment = true;
    }
  }
  const check = validateDecodedLocalPath(finalPath);
  if (!check.ok) {
    return { kind: 'blocked', reason: check.reason };
  }

  const isAbsolute = finalPath.startsWith('/') || /^[A-Za-z]:\//.test(finalPath);
  return {
    kind: 'local-file',
    rawHref: trimmed,
    filePath: finalPath,
    isAbsolute,
    isFileUri: false,
    startLine,
    endLine,
    hasLineFragment,
    docFragment: tail.docFragment,
  };
}

function isWindowsLikePath(p) {
  return typeof p === 'string' && /^[A-Za-z]:(?:[\\/]|$)/.test(p.trim());
}

/**
 * 词法归一化跨平台绝对路径（统一 `/` 分隔、折叠 `.` 与 `..`、检测越根）。
 * 返回 `{ ok: true, normalized, compareKey, isWin }` 或 `{ ok: false, reason }`。
 */
export function normalizeAbsoluteLexicalPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, reason: 'empty' };
  }
  const unified = rawPath.trim().replace(/\\/g, '/');
  const winDrive = /^([A-Za-z]:)(?:\/([\s\S]*))?$/.exec(unified);
  const isWin = Boolean(winDrive);

  if (!isWin && !unified.startsWith('/')) {
    return { ok: false, reason: 'not-absolute' };
  }

  const rootPrefix = isWin ? `${winDrive[1]}/` : '/';
  const rest = isWin ? (winDrive[2] || '') : unified.slice(1);
  const trailingSlash = unified.length > rootPrefix.length && unified.endsWith('/');
  const parts = rest.split('/');
  const stack = [];
  let escapedRoot = false;

  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) {
        escapedRoot = true;
      } else {
        stack.pop();
      }
      continue;
    }
    stack.push(part);
  }

  let normalized = stack.length > 0 ? `${rootPrefix}${stack.join('/')}` : rootPrefix;
  if (trailingSlash && !normalized.endsWith('/')) {
    normalized += '/';
  }
  const noTrail = normalized.length > rootPrefix.length ? normalized.replace(/\/+$/, '') : normalized;
  const compareKey = isWin ? noTrail.toLowerCase() : noTrail;

  return {
    ok: !escapedRoot,
    reason: escapedRoot ? 'escaped-root' : '',
    normalized,
    noTrail,
    compareKey,
    isWin,
  };
}

/**
 * 强制分隔符边界的跨平台包含判定：
 * - 阻断 `/repo` 擦边匹配 `/repo-secret/a.js`；
 * - 兼容 `/`、`C:/`、Windows 大小写不敏感；
 * - 目标与根的平台类型不一致（POSIX vs Windows 盘符）直接返回 false。
 */
export function isPathWithinRoot(targetPath, rootPath) {
  const t = normalizeAbsoluteLexicalPath(targetPath);
  const r = normalizeAbsoluteLexicalPath(rootPath);
  if (!t.ok || !r.ok) return false;
  if (t.isWin !== r.isWin) return false;
  if (t.compareKey === r.compareKey) return true;
  const prefix = r.compareKey.endsWith('/') ? r.compareKey : `${r.compareKey}/`;
  return t.compareKey.startsWith(prefix);
}

/**
 * 取路径父目录（统一兼容 `/` 与 `\`）。
 */
export function parentDirOfPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const cleaned = filePath.trim().replace(/[/\\]+$/, '');
  if (!cleaned) return '';
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (idx < 0) return '';
  if (idx === 0) return '/';
  const head = cleaned.slice(0, idx);
  if (/^[A-Za-z]:$/.test(head)) return `${head}${cleaned[idx]}`;
  return head;
}

/**
 * 将分类后的本地文件链接解析为工作区内的绝对路径并进行无工作区与越权前置拦截。
 */
export function resolveWorkspaceFileLink(classified, { workspaceRoot = '', baseDir = '' } = {}) {
  if (!classified || classified.kind !== 'local-file') {
    return { ok: false, code: 'BLOCKED', message: '该链接已被安全策略拦截' };
  }

  const trimmedRoot = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
  if (!trimmedRoot) {
    return {
      ok: false,
      code: 'NO_WORKSPACE',
      message: '当前未关联工作区，无法定位本地文件',
    };
  }

  const rootNorm = normalizeAbsoluteLexicalPath(trimmedRoot);
  if (!rootNorm.ok) {
    return {
      ok: false,
      code: 'INVALID_WORKSPACE',
      message: '当前工作区路径无效，无法定位本地文件',
    };
  }

  const trimmedBase = typeof baseDir === 'string' ? baseDir.trim() : '';
  const effectiveBase = trimmedBase && isPathWithinRoot(trimmedBase, trimmedRoot)
    ? trimmedBase
    : trimmedRoot;
  const baseNorm = normalizeAbsoluteLexicalPath(effectiveBase);
  if (!baseNorm.ok) {
    return {
      ok: false,
      code: 'INVALID_WORKSPACE',
      message: '当前工作区基准目录无效',
    };
  }

  let candidate = '';
  const rawTrailingDir = classified.filePath.length > 1
    && (classified.filePath.endsWith('/') || classified.filePath.endsWith('/.'));

  if (classified.isAbsolute) {
    candidate = classified.filePath;
  } else {
    const baseClean = baseNorm.noTrail.endsWith('/') ? baseNorm.noTrail : `${baseNorm.noTrail}/`;
    candidate = `${baseClean}${classified.filePath}`;
  }

  const targetNorm = normalizeAbsoluteLexicalPath(candidate);
  if (!targetNorm.ok) {
    return {
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
      message: '目标路径超出当前工作区边界，已拦截',
    };
  }

  const postCheck = validateDecodedLocalPath(targetNorm.noTrail);
  if (!postCheck.ok) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: '目标路径命中安全黑名单，已拦截',
    };
  }

  if (!isPathWithinRoot(targetNorm.noTrail, trimmedRoot)) {
    return {
      ok: false,
      code: 'OUTSIDE_WORKSPACE',
      message: '目标文件不在当前工作区内，已拦截',
    };
  }

  // 保留原始尾斜杠目录意图传给后端，让后端区分普通文件带尾斜杠返回 400 FILE_READ_INVALID_PATH
  let resolvedPath = rawTrailingDir && !targetNorm.normalized.endsWith('/')
    ? `${targetNorm.normalized}/`
    : targetNorm.normalized;

  if (isWindowsLikePath(trimmedRoot) && trimmedRoot.includes('\\')) {
    resolvedPath = resolvedPath.replace(/\//g, '\\');
  }

  return {
    ok: true,
    targetPath: resolvedPath,
    workspaceRoot: trimmedRoot,
    startLine: classified.startLine,
    endLine: classified.endLine,
    hasLineFragment: classified.hasLineFragment,
    docFragment: classified.docFragment,
  };
}

// ── 风格 1 · 无底原生微标（16 类常见文件格式，无原型查找表）────────────────────────
const EXT_ICON_MAP = Object.freeze(Object.assign(Object.create(null), {
  // 5 类代码等宽缩写标（CSS ::before { content: attr(data-file-badge); }，零文本节点）
  js: { kind: 'badge', badge: 'JS', tone: 'js', category: 'js' },
  mjs: { kind: 'badge', badge: 'JS', tone: 'js', category: 'js' },
  cjs: { kind: 'badge', badge: 'JS', tone: 'js', category: 'js' },
  ts: { kind: 'badge', badge: 'TS', tone: 'ts', category: 'ts' },
  mts: { kind: 'badge', badge: 'TS', tone: 'ts', category: 'ts' },
  cts: { kind: 'badge', badge: 'TS', tone: 'ts', category: 'ts' },
  jsx: { kind: 'badge', badge: 'JSX', tone: 'jsx', category: 'jsx' },
  tsx: { kind: 'badge', badge: 'JSX', tone: 'jsx', category: 'jsx' },
  py: { kind: 'badge', badge: 'PY', tone: 'py', category: 'py' },
  pyw: { kind: 'badge', badge: 'PY', tone: 'py', category: 'py' },
  pyi: { kind: 'badge', badge: 'PY', tone: 'py', category: 'py' },
  rs: { kind: 'badge', badge: 'RS', tone: 'rs', category: 'rs' },

  // 11 类标记/文档/办公/媒体/脚本/通用轻量内联 SVG 微标（aria-hidden="true"）
  html: { kind: 'svg', icon: 'html', tone: 'html', category: 'html' },
  htm: { kind: 'svg', icon: 'html', tone: 'html', category: 'html' },
  css: { kind: 'svg', icon: 'css', tone: 'css', category: 'css' },
  scss: { kind: 'svg', icon: 'css', tone: 'css', category: 'css' },
  sass: { kind: 'svg', icon: 'css', tone: 'css', category: 'css' },
  less: { kind: 'svg', icon: 'css', tone: 'css', category: 'css' },
  json: { kind: 'svg', icon: 'json', tone: 'json', category: 'json' },
  jsonc: { kind: 'svg', icon: 'json', tone: 'json', category: 'json' },
  yaml: { kind: 'svg', icon: 'json', tone: 'json', category: 'json' },
  yml: { kind: 'svg', icon: 'json', tone: 'json', category: 'json' },
  toml: { kind: 'svg', icon: 'json', tone: 'json', category: 'json' },
  xml: { kind: 'svg', icon: 'json', tone: 'json', category: 'json' },
  md: { kind: 'svg', icon: 'md', tone: 'md', category: 'md' },
  markdown: { kind: 'svg', icon: 'md', tone: 'md', category: 'md' },
  mdx: { kind: 'svg', icon: 'md', tone: 'md', category: 'md' },
  doc: { kind: 'svg', icon: 'docx', tone: 'docx', category: 'docx' },
  docx: { kind: 'svg', icon: 'docx', tone: 'docx', category: 'docx' },
  rtf: { kind: 'svg', icon: 'docx', tone: 'docx', category: 'docx' },
  xls: { kind: 'svg', icon: 'xlsx', tone: 'xlsx', category: 'xlsx' },
  xlsx: { kind: 'svg', icon: 'xlsx', tone: 'xlsx', category: 'xlsx' },
  csv: { kind: 'svg', icon: 'xlsx', tone: 'xlsx', category: 'xlsx' },
  tsv: { kind: 'svg', icon: 'xlsx', tone: 'xlsx', category: 'xlsx' },
  pdf: { kind: 'svg', icon: 'pdf', tone: 'pdf', category: 'pdf' },
  png: { kind: 'svg', icon: 'img', tone: 'img', category: 'img' },
  jpg: { kind: 'svg', icon: 'img', tone: 'img', category: 'img' },
  jpeg: { kind: 'svg', icon: 'img', tone: 'img', category: 'img' },
  gif: { kind: 'svg', icon: 'img', tone: 'img', category: 'img' },
  webp: { kind: 'svg', icon: 'img', tone: 'img', category: 'img' },
  svg: { kind: 'svg', icon: 'img', tone: 'img', category: 'img' },
  bmp: { kind: 'svg', icon: 'img', tone: 'img', category: 'img' },
  ico: { kind: 'svg', icon: 'img', tone: 'img', category: 'img' },
  avif: { kind: 'svg', icon: 'img', tone: 'img', category: 'img' },
  mp4: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  webm: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  mov: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  m4v: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  ogv: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  mkv: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  mp3: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  wav: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  m4a: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  ogg: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  flac: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  aac: { kind: 'svg', icon: 'vid', tone: 'vid', category: 'vid' },
  sh: { kind: 'svg', icon: 'sh', tone: 'sh', category: 'sh' },
  bash: { kind: 'svg', icon: 'sh', tone: 'sh', category: 'sh' },
  zsh: { kind: 'svg', icon: 'sh', tone: 'sh', category: 'sh' },
  fish: { kind: 'svg', icon: 'sh', tone: 'sh', category: 'sh' },
  ps1: { kind: 'svg', icon: 'sh', tone: 'sh', category: 'sh' },
  bat: { kind: 'svg', icon: 'sh', tone: 'sh', category: 'sh' },
  cmd: { kind: 'svg', icon: 'sh', tone: 'sh', category: 'sh' },
  txt: { kind: 'svg', icon: 'txt', tone: 'txt', category: 'txt' },
  log: { kind: 'svg', icon: 'txt', tone: 'txt', category: 'txt' },
  ini: { kind: 'svg', icon: 'txt', tone: 'txt', category: 'txt' },
  conf: { kind: 'svg', icon: 'txt', tone: 'txt', category: 'txt' },
  cfg: { kind: 'svg', icon: 'txt', tone: 'txt', category: 'txt' },
}));

const DEFAULT_FILE_ICON_SPEC = Object.freeze({
  kind: 'svg',
  icon: 'txt',
  tone: 'txt',
  category: 'txt',
});

/**
 * 返回文件链接对应的风格 1 无底原生微标规格（覆盖 16 类常见文件格式，确定性无副作用）。
 */
export function fileLinkIconSpec(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return DEFAULT_FILE_ICON_SPEC;
  const stripped = filePath.trim().replace(/[/\\]+$/, '');
  const base = stripped.split(/[/\\]+/).filter(Boolean).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return DEFAULT_FILE_ICON_SPEC;
  const ext = base.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXT_ICON_MAP, ext)
    ? EXT_ICON_MAP[ext]
    : DEFAULT_FILE_ICON_SPEC;
}

// ── 网页链接打开方式三态偏好存取与订阅 ────────────────────────────────────────────
const webLinkModeListeners = new Set();

export function normalizeChatWebLinkMode(raw) {
  return raw === 'builtin' || raw === 'external' || raw === 'ask' ? raw : 'ask';
}

export function getChatWebLinkMode() {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return 'ask';
  try {
    return normalizeChatWebLinkMode(localStorage.getItem(CHAT_WEB_LINK_MODE_KEY));
  } catch {
    return 'ask';
  }
}

export function setChatWebLinkMode(mode) {
  const next = normalizeChatWebLinkMode(mode);
  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(CHAT_WEB_LINK_MODE_KEY, next);
    } catch {}
  }
  for (const fn of [...webLinkModeListeners]) {
    try { fn(); } catch {}
  }
  return next;
}

export function subscribeChatWebLinkMode(listener) {
  if (typeof listener !== 'function') return () => {};
  webLinkModeListeners.add(listener);
  const onStorage = (e) => {
    if (!e || e.key === null || e.key === CHAT_WEB_LINK_MODE_KEY) {
      try { listener(); } catch {}
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage);
  }
  return () => {
    webLinkModeListeners.delete(listener);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage);
    }
  };
}

// ── 跨面板 cgui:open-in-browser 事件去重标记与 15s TTL 暂存槽助手 ────────────────
const handledBrowserOpenEvents = new WeakSet();

export function markBrowserOpenHandled(ev) {
  if (ev && typeof ev === 'object') {
    handledBrowserOpenEvents.add(ev);
  }
}

export function isBrowserOpenHandled(ev) {
  return Boolean(ev && typeof ev === 'object' && handledBrowserOpenEvents.has(ev));
}

export function createLinkEventNonce() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {}
  return `cgui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function isValidHttpWebUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || ASCII_CTRL_RE.test(trimmed) || utf8ByteLength(trimmed) > MAX_CHAT_LINK_HREF_BYTES) {
    return false;
  }
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

export function dispatchOpenInBrowser(url, { focus = true, source = 'chat-link' } = {}) {
  if (typeof window === 'undefined' || !isValidHttpWebUrl(url)) return false;
  const cleanUrl = url.trim();
  const detail = {
    url: cleanUrl,
    focus: focus !== false,
    source: source || 'chat-link',
    nonce: createLinkEventNonce(),
  };
  window.dispatchEvent(new CustomEvent('cgui:open-in-browser', { detail }));
  return true;
}

/**
 * 读取尚未过期的 `window.__cguiPendingBrowserOpen`；过期立即删除并返回 null。
 */
export function readPendingBrowserOpen(now = Date.now()) {
  if (typeof window === 'undefined') return null;
  const pending = window.__cguiPendingBrowserOpen;
  if (!pending || typeof pending !== 'object' || !isValidHttpWebUrl(pending.url)) {
    if (pending !== undefined) delete window.__cguiPendingBrowserOpen;
    return null;
  }
  const ts = Number(pending.ts);
  if (!Number.isFinite(ts) || now - ts > PENDING_BROWSER_OPEN_TTL_MS) {
    delete window.__cguiPendingBrowserOpen;
    return null;
  }
  return pending;
}

/**
 * 删除匹配给定 nonce（优先）或 url 的 `window.__cguiPendingBrowserOpen` 暂存槽。
 */
export function clearMatchingPendingBrowserOpen({ nonce = '', url = '' } = {}) {
  if (typeof window === 'undefined') return;
  const pending = window.__cguiPendingBrowserOpen;
  if (!pending || typeof pending !== 'object') return;
  if (nonce) {
    if (pending.nonce === nonce) delete window.__cguiPendingBrowserOpen;
    return;
  }
  if (url && pending.url === url) {
    delete window.__cguiPendingBrowserOpen;
  }
}

/**
 * 读取尚未过期的 `window.__cguiPendingFileSelect`；过期立即删除并返回 null。
 */
export function readPendingFileSelect(now = Date.now()) {
  if (typeof window === 'undefined') return null;
  const pending = window.__cguiPendingFileSelect;
  if (!pending || typeof pending !== 'object' || typeof pending.path !== 'string' || !pending.path.trim()) {
    if (pending !== undefined) delete window.__cguiPendingFileSelect;
    return null;
  }
  if (pending.ts !== undefined) {
    const ts = Number(pending.ts);
    if (!Number.isFinite(ts) || now - ts > PENDING_FILE_SELECT_TTL_MS) {
      delete window.__cguiPendingFileSelect;
      return null;
    }
  }
  return pending;
}

/**
 * 归一化路径比较键（对齐 FileExplorerPanel.normalizeFsPathCompare）：
 * - 仅对 Windows 风格路径（盘符 / UNC / 含反斜杠）转小写；
 * - POSIX 路径保留原有大小写，避免在区分大小写文件系统误判同文件。
 */
export function normalizePathKeyForCompare(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const trimmed = p.trim();
  const unified = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  const isWin = /^[A-Za-z]:/.test(unified) || /^[/\\]{2}[^/\\]/.test(trimmed) || trimmed.includes('\\');
  const key = isWin ? unified.toLowerCase() : unified;
  if (/^[a-z]:$/.test(key)) return `${key}/`;
  return key || '/';
}
