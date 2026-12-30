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
const ANCHORED_COLON_LINE_RANGE_RE = /^:(\d+)(?::(\d+)(?:-L?(\d+)(?::(\d+))?)?|-L?(\d+)(?::(\d+))?)?$/;

function isAsciiDigitCode(code) {
  return code >= 48 && code <= 57;
}

/** 严格 O(N) 剥离尾部连续 `/`（避免 `/\/+$/` 未锚定尾部量词正则的多项式回溯）。 */
export function stripTrailingForwardSlashes(str) {
  if (typeof str !== 'string' || !str) return '';
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47) end -= 1;
  return end === str.length ? str : str.slice(0, end);
}

/** 严格 O(N) 剥离尾部连续 `/` 或 `\`（避免 `/[/\\]+$/` 未锚定尾部量词正则的多项式回溯）。 */
export function stripTrailingSlashes(str) {
  if (typeof str !== 'string' || !str) return '';
  let end = str.length;
  while (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code === 47 || code === 92) end -= 1;
    else break;
  }
  return end === str.length ? str : str.slice(0, end);
}
export const FORBIDDEN_URI_SCHEMES = Object.freeze(new Set([
  'javascript', 'vbscript', 'data', 'blob', 'about', 'chrome', 'edge',
  'view-source', 'ftp', 'ftps', 'smb', 'ssh', 'git', 'ws', 'wss',
  'tel', 'sms', 'callto', 'facetime', 'urn', 'cid', 'mid', 'filesystem',
  'jar', 'magnet', 'intent',
]));
const PCT_RUN_RE = /(?:%[0-9A-Fa-f]{2})+/g;
const RAW_ENCODED_SEP_RE = /%2f|%5c/i;
const VALID_FILE_EXT_RE = /^[a-z0-9][a-z0-9_-]{0,11}$/i;
const HARD_SPOOF_CODE_OP_RE = /[${}=<>|&;*?"'`]/;
const SPOOF_CJK_PUNCT_RE = /[、，。；：！？（）【】《》「」『』“”‘’—…]/;
const CONVENTIONAL_EXTLESS_LABELS = new Set([
  'makefile', 'dockerfile', 'license', 'licence', 'readme', 'changelog',
  'gemfile', 'procfile', 'rakefile', 'vagrantfile', 'justfile', 'jenkinsfile',
  'brewfile', 'podfile', 'cartfile', 'fastfile', 'cmakelists', 'kbuild',
  'build', 'workspace', 'authors', 'contributors', 'notice', 'copying',
  'codeowners',
]);

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(str) {
  if (utf8Encoder) return utf8Encoder.encode(str).length;
  return str.length;
}

/**
 * r354 M2: 唯一三类编码来源判定（按优先级首次命中即归类，零交叉）：
 * 1. `'raw-uri'`（最高优先）：任何以 `file://`（忽略大小写）开头的候选（含反引号内 `file://...`）；
 * 2. `'md-encoded-label'`：显式 Markdown `[label](href)` 的标签与非 `file://` 的 href；
 * 3. `'fs-literal'`：其余反引号路径、非 `file://` 句中裸路径、工作区索引项与本轮触达文件。
 */
export function determinePathSourceKind(raw, hintKind = 'fs-literal') {
  if (typeof raw === 'string' && /^file:\/\//i.test(raw.trim())) {
    return 'raw-uri';
  }
  if (hintKind === 'md-encoded-label') return 'md-encoded-label';
  return 'fs-literal';
}

/**
 * 单次安全解码：仅对连续 `%XX` 序列尝试 UTF-8 `decodeURIComponent` 恰好 1 次；
 * 遇到非法 `%` 或孤立百分号（如 `report_100%.md`、`%ZZ`）原样保留绝不抛错；
 * 绝不在此处复检编码分隔符（由 4 步流水线步骤 ① 对原始串前置检查，杜绝 `%252F` 误拒）。
 */
export function decodeLocalPathOnce(str) {
  if (typeof str !== 'string' || !str.includes('%')) return typeof str === 'string' ? str : '';
  return str.replace(PCT_RUN_RE, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/**
 * 单段安全解码：仅在步骤 ① 对原始串拦截 `%2f`/`%5c`（忽略大小写），
 * 随后执行恰好 1 次安全 UTF-8 解码；`%252F` 解码后保留字面 `%2F` 不触发误拒。
 */
export function safeDecodeSegment(seg) {
  if (typeof seg !== 'string') return { ok: false, value: '', reason: 'invalid-segment' };
  if (RAW_ENCODED_SEP_RE.test(seg)) {
    return { ok: false, value: '', reason: 'encoded-separator' };
  }
  const decoded = decodeLocalPathOnce(seg);
  return { ok: true, value: decoded };
}

/**
 * 解析尾部 `#L行号`、`#L起-L止` 或省略 L 的区间 `#起-止`（1 <= line <= 1_000_000）。
 * - 非行号格式的普通文档锚点（如 `#overview`、`#section-1`）返回 `null`；
 * - 命中行号格式但含零行号（`#L0`）、超上限（`#L99999999`）或逆序区间（`#L10-L5`、`#10-5`）时，
 *   不再吞入 `docFragment` 或静默交换（除非调用方显式传入 `allowReverse: true`），
 *   返回 `{ invalid: true, reversed, reason: 'invalid-line-range' }` 供上游按 P0 拦截。
 */
export function parseLineFragment(fragment, { allowReverse = false } = {}) {
  if (typeof fragment !== 'string' || !fragment) return null;
  const m = LINE_FRAGMENT_RE.exec(fragment);
  if (!m) return null;
  const s1 = m[1] !== undefined ? m[1] : m[3];
  const s2 = m[1] !== undefined ? (m[2] !== undefined ? m[2] : m[1]) : m[4];
  const hasSecond = m[1] !== undefined ? m[2] !== undefined : true;
  if (!isValidLineOrColNumber(s1) || (hasSecond && !isValidLineOrColNumber(s2))) {
    return { invalid: true, reversed: false, reason: 'invalid-line-range' };
  }
  const n1 = Number(s1);
  const n2 = Number(s2);
  if (hasSecond && n2 < n1) {
    if (!allowReverse) {
      return { invalid: true, reversed: true, reason: 'invalid-line-range' };
    }
    return { invalid: false, startLine: n2, endLine: n1 };
  }
  return {
    invalid: false,
    startLine: n1,
    endLine: n2,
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

  // 严格 O(N) 倒扫连续 `[0-9L:-]` 并提取末尾最多 3 个 `:` 位置，再以首尾双锚正则验证，彻底消除无前锚 `$` 回溯
  const tailLen = tail.length;
  if (tailLen < 3 || !isAsciiDigitCode(tail.charCodeAt(tailLen - 1))) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }
  const candColons = [];
  for (let p = tailLen - 1; p >= 0; p -= 1) {
    const code = tail.charCodeAt(p);
    if (code === 58) { // ':'
      candColons.push(p);
      if (candColons.length === 3) break;
    } else if (!isAsciiDigitCode(code) && code !== 76 && code !== 45) { // 'L', '-'
      break;
    }
  }
  if (candColons.length === 0) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }

  let m = null;
  let matchIdx = -1;
  for (let k = candColons.length - 1; k >= 0; k -= 1) {
    const idx = candColons[k];
    if (idx <= 0) continue;
    const hit = ANCHORED_COLON_LINE_RANGE_RE.exec(tail.slice(idx));
    if (hit) {
      m = hit;
      matchIdx = idx;
      break;
    }
  }
  if (!m) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false };
  }

  const baseTail = tail.slice(0, matchIdx);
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
  // r354 M2 P0: 冒号行号区间逆序（如 `:10-5`）明确判定为非法行号，不静默交换
  if (line2Str !== undefined && n2 < n1) {
    return { path: decodedPath, startLine: null, endLine: null, matched: false, invalidRange: true };
  }
  return {
    path: prefix + baseTail,
    startLine: n1,
    endLine: n2,
    matched: true,
    invalidRange: false,
  };
}

/**
 * r354 M2: 不可颠倒、严禁重入的 4 步本地路径输入流水线：
 * ① 原始串检查 `%2f`/`%5c`（仅对原始串检查，`%252F` 不被误拒）；
 * ② 原始字面行号提取（仅从原始串提取 `#L...`/`#start-end` 与字面 `:line`，`%23L8` 非字面 `#` 完整保留）；
 * ③ 仅对 `'raw-uri'` 与 `'md-encoded-label'` 逐段解码恰好 1 次（`'fs-literal'` 0 次解码）；
 * ④ 返回不可变 `{ ok, decodedPath, lineRange, startLine, endLine, hasLineFragment, docFragment, sourceKind, reason }`，
 *    下游直接消费，严禁重入 ①②③。
 */
export function parseLocalPathInput(raw, hintSourceKind = 'fs-literal', { allowReversedHashLine = false } = {}) {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'empty-file-path', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind: 'fs-literal' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty-file-path', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind: 'fs-literal' };
  }
  if (ASCII_CTRL_RE.test(trimmed)) {
    return { ok: false, reason: 'control-char', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind: 'fs-literal' };
  }

  const sourceKind = determinePathSourceKind(trimmed, hintSourceKind);

  // ① 仅对原始串检查编码分隔符 `%2f`/`%5c`（仅编码来源与原始路径段，且 `%252F` 不含 `%2f` 不误拒）
  let rawBody = trimmed;
  let isFileUri = false;
  if (sourceKind === 'raw-uri') {
    isFileUri = true;
    const headMatch = /^file:\/\/([^/?#]*)([\s\S]*)$/i.exec(trimmed);
    if (!headMatch) {
      return { ok: false, reason: 'invalid-file-uri', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
    }
    const rawAuthority = headMatch[1] || '';
    const rest = headMatch[2] || '';
    if (rawAuthority.includes('@')) return { ok: false, reason: 'file-userinfo', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
    if (rawAuthority.includes(':')) return { ok: false, reason: 'file-port', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
    const hostLower = rawAuthority.toLowerCase();
    if (hostLower !== '' && hostLower !== 'localhost') {
      return { ok: false, reason: 'file-non-local-host', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
    }
    if (!rest || !rest.startsWith('/')) {
      return { ok: false, reason: 'empty-file-path', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
    }
    rawBody = rest;
  }

  // 步骤 ②：先在解码前按原始字面提取 `#L` / `#start-end` 与 `?query`
  const tail = splitTailFragmentAndQuery(rawBody, { allowReversedHashLine });
  if (tail.invalidLineRange) {
    return { ok: false, reason: 'invalid-line-range', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
  }
  let rawPathPart = tail.pathPart;
  let startLine = tail.startLine;
  let endLine = tail.endLine;
  let hasLineFragment = tail.hasLineFragment;
  const docFragment = tail.docFragment;

  if (!rawPathPart || (isFileUri && !rawPathPart.startsWith('/'))) {
    return { ok: false, reason: 'empty-file-path', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
  }
  if (isFileUri && (WIN_DOUBLE_SEP_RE.test(rawPathPart) || /^\/\\/.test(rawPathPart))) {
    return { ok: false, reason: 'network-or-device', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
  }
  if (!isFileUri && (WIN_DOUBLE_SEP_RE.test(rawPathPart) || WIN_DEVICE_PREFIX_RE.test(rawPathPart) || rawPathPart.startsWith('\\'))) {
    return { ok: false, reason: 'network-or-device', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
  }

  // 步骤 ②（续）：解码前按原始字面提取尾部冒号行号（仅当尚未提取 `#L` 时）
  if (!hasLineFragment) {
    const colonSplit = stripTrailingColonLineRange(rawPathPart);
    if (colonSplit.invalidRange) {
      return { ok: false, reason: 'invalid-line-range', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
    }
    if (colonSplit.matched) {
      rawPathPart = colonSplit.path;
      startLine = colonSplit.startLine;
      endLine = colonSplit.endLine;
      hasLineFragment = true;
    }
  }

  // 步骤 ①（严格作用于未解码原始路径段）
  if (RAW_ENCODED_SEP_RE.test(rawPathPart)) {
    return { ok: false, reason: 'encoded-separator', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
  }

  // 步骤 ③：仅对 `'raw-uri'` 与 `'md-encoded-label'` 逐段解码恰好 1 次；`'fs-literal'` 执行 0 次解码
  const leadingSlash = rawPathPart.startsWith('/');
  const trailingSlash = rawPathPart.length > 1 && (rawPathPart.endsWith('/') || rawPathPart.endsWith('\\'));
  const rawSegs = rawPathPart.split(/[/\\]/);
  const outSegs = [];
  const shouldDecode = sourceKind === 'raw-uri' || sourceKind === 'md-encoded-label';
  for (let i = 0; i < rawSegs.length; i += 1) {
    const seg = rawSegs[i];
    if (seg === '') continue;
    outSegs.push(shouldDecode ? decodeLocalPathOnce(seg) : seg);
  }
  let decodedPath = (leadingSlash ? '/' : '') + outSegs.join('/');
  if (!decodedPath && leadingSlash) decodedPath = '/';
  if (trailingSlash && decodedPath && !decodedPath.endsWith('/')) {
    decodedPath += '/';
  }

  if (isFileUri) {
    if (WIN_DOUBLE_SEP_RE.test(decodedPath)) {
      return { ok: false, reason: 'network-or-device', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
    }
    const winDriveMatch = /^\/([A-Za-z]:\/[\s\S]*)$/.exec(decodedPath);
    if (winDriveMatch) {
      decodedPath = winDriveMatch[1];
    } else if (/^\/([A-Za-z]:)$/.test(decodedPath)) {
      return { ok: false, reason: 'ads-or-colon', decodedPath: '', lineRange: null, startLine: null, endLine: null, hasLineFragment: false, docFragment: '', sourceKind };
    }
  }

  // 步骤 ④：返回不可变结果（下游直接消费，严禁二次检查 `%2f`/`%5c`、二次剥离 `#L` 或二次解码）
  const lineRange = hasLineFragment && Number.isInteger(startLine)
    ? Object.freeze({ startLine, endLine: Number.isInteger(endLine) ? endLine : startLine })
    : null;
  return Object.freeze({
    ok: true,
    reason: '',
    decodedPath,
    lineRange,
    startLine,
    endLine,
    hasLineFragment,
    docFragment,
    sourceKind,
    isFileUri,
  });
}

/**
 * 仅在最后一个 `/` 或 `\` 之后拆分 `#fragment` 与 `?query`，保护中间路径段中的 `#`（如 `C#/app.cs#L5`）。
 */
function splitTailFragmentAndQuery(rawPath, { allowReversedHashLine = false } = {}) {
  const lastSlash = Math.max(rawPath.lastIndexOf('/'), rawPath.lastIndexOf('\\'));
  const tailStart = lastSlash + 1;
  const prefix = rawPath.slice(0, tailStart);
  let tail = rawPath.slice(tailStart);

  let startLine = null;
  let endLine = null;
  let hasLineFragment = false;
  let docFragment = '';
  let invalidLineRange = false;

  const hashIdx = tail.indexOf('#');
  if (hashIdx >= 0) {
    // 若末段含多个 `#`（例如文件名自带 `#` 又接 `#L5`），优先匹配末尾 `#L...`
    const lastHashIdx = tail.lastIndexOf('#');
    const lastFrag = tail.slice(lastHashIdx);
    const parsedLast = parseLineFragment(lastFrag, { allowReverse: allowReversedHashLine });
    if (parsedLast) {
      if (parsedLast.invalid) {
        invalidLineRange = true;
      } else {
        startLine = parsedLast.startLine;
        endLine = parsedLast.endLine;
        hasLineFragment = true;
      }
      tail = tail.slice(0, lastHashIdx);
    } else {
      const frag = tail.slice(hashIdx);
      const parsedFirst = parseLineFragment(frag, { allowReverse: allowReversedHashLine });
      if (parsedFirst) {
        if (parsedFirst.invalid) {
          invalidLineRange = true;
        } else {
          startLine = parsedFirst.startLine;
          endLine = parsedFirst.endLine;
          hasLineFragment = true;
        }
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
    invalidLineRange,
  };
}

function isSpaceCharCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 160;
}

/**
 * 双平台统一检测单段是否命中 Windows 保留设备名：
 * 倒序线性扫描去尾空白与点号再取首段，严格 O(N) 零正则回溯。
 */
export function isWindowsReservedSegmentName(seg) {
  if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..') return false;
  let end = seg.length;
  while (end > 0) {
    const code = seg.charCodeAt(end - 1);
    if (code === 46 || isSpaceCharCode(code)) {
      end -= 1;
    } else {
      break;
    }
  }
  if (end === 0) return false;
  let splitIdx = end;
  for (let i = 0; i < end; i += 1) {
    const code = seg.charCodeAt(i);
    if (code === 46 || code === 58) {
      splitIdx = i;
      break;
    }
  }
  while (splitIdx > 0 && isSpaceCharCode(seg.charCodeAt(splitIdx - 1))) {
    splitIdx -= 1;
  }
  if (splitIdx === 0) return false;
  const base = seg.slice(0, splitIdx);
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

  // 4. file:// URI（统一走 4 步不可重入流水线：原始串检 %2f/%5c → 原始字面提行号 → 单次逐段解码 → 后置复检）
  if (/^file:\/\//i.test(trimmed)) {
    const parsed = parseLocalPathInput(trimmed, 'raw-uri', { allowReversedHashLine: true });
    if (!parsed.ok) {
      return { kind: 'blocked', reason: parsed.reason };
    }
    const check = validateDecodedLocalPath(parsed.decodedPath);
    if (!check.ok) {
      return { kind: 'blocked', reason: check.reason };
    }
    return {
      kind: 'local-file',
      rawHref: trimmed,
      filePath: parsed.decodedPath,
      isAbsolute: true,
      isFileUri: true,
      startLine: parsed.startLine,
      endLine: parsed.endLine,
      hasLineFragment: parsed.hasLineFragment,
      docFragment: parsed.docFragment,
      sourceKind: parsed.sourceKind,
    };
  }

  // 4.5 拒绝裸盘符 C:（无路径分隔符）
  if (/^[A-Za-z]:$/.test(trimmed)) {
    return { kind: 'blocked', reason: 'ads-or-colon' };
  }

  // 5. 拒绝其他带协议前缀（非单字母 Windows 盘符 X:/ 或 X:\；无路径分隔符且无 `.` 时，
  // 仅允许 CONVENTIONAL_EXTLESS_LABELS 白名单惯例文件名如 Makefile:12 走本地路径，未知 scheme:数字如 ms-msdt:123 一律拦截）
  if (SCHEME_PREFIX_RE.test(trimmed) && !WIN_DRIVE_ABS_RE.test(trimmed)) {
    const colonIdx = trimmed.indexOf(':');
    const schemePart = trimmed.slice(0, colonIdx);
    const schemeLower = schemePart.toLowerCase();
    const isExplicitProtocol = trimmed.includes('://') || FORBIDDEN_URI_SCHEMES.has(schemeLower);
    const colonProbe = stripTrailingColonLineRange(splitTailFragmentAndQuery(trimmed).pathPart);
    const looksLikeBareDriveOrFileColon = !isExplicitProtocol && (
      schemePart.length === 1
      || schemePart.includes('.')
      || (CONVENTIONAL_EXTLESS_LABELS.has(schemeLower) && (colonProbe.matched || colonProbe.invalidRange))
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

  // 7. 本地路径（统一走 4 步不可重入流水线：原始串检 %2f/%5c → 原始字面提行号 → 单次逐段解码 → 后置复检）
  const parsed = parseLocalPathInput(trimmed, 'md-encoded-label');
  if (!parsed.ok) {
    return { kind: 'blocked', reason: parsed.reason };
  }
  const check = validateDecodedLocalPath(parsed.decodedPath);
  if (!check.ok) {
    return { kind: 'blocked', reason: check.reason };
  }

  const isAbsolute = parsed.decodedPath.startsWith('/') || /^[A-Za-z]:\//.test(parsed.decodedPath);
  return {
    kind: 'local-file',
    rawHref: trimmed,
    filePath: parsed.decodedPath,
    isAbsolute,
    isFileUri: false,
    startLine: parsed.startLine,
    endLine: parsed.endLine,
    hasLineFragment: parsed.hasLineFragment,
    docFragment: parsed.docFragment,
    sourceKind: parsed.sourceKind,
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
  const noTrail = normalized.length > rootPrefix.length ? stripTrailingForwardSlashes(normalized) : normalized;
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
  const cleaned = stripTrailingSlashes(filePath.trim());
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
  const stripped = stripTrailingSlashes(filePath.trim());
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
  const unified = stripTrailingForwardSlashes(trimmed.replace(/\\/g, '/'));
  const isWin = /^[A-Za-z]:/.test(unified) || /^[/\\]{2}[^/\\]/.test(trimmed) || trimmed.includes('\\');
  const key = isWin ? unified.toLowerCase() : unified;
  if (/^[a-z]:$/.test(key)) return `${key}/`;
  return key || '/';
}

// ── r354 M2: 安全短名折叠、尾段冲突保护与路径欺骗可见目标提示 ──────────────────────

/** 跨平台按 `[/\\]` 取文件短名（忽略尾斜杠）。 */
export function basenameOfFilePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const stripped = stripTrailingSlashes(filePath.trim());
  if (!stripped) return '';
  const parts = stripped.split(/[/\\]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

/** 将短文件名与可选行号区间格式化为 `短文件名` / `短文件名:42` / `短文件名:10-20`。 */
export function formatShortFileNameWithLine(filePath, startLine = null, endLine = null) {
  const base = basenameOfFilePath(filePath);
  if (!base) return '';
  if (Number.isInteger(startLine) && startLine >= 1) {
    if (Number.isInteger(endLine) && endLine > startLine) {
      return `${base}:${startLine}-${endLine}`;
    }
    return `${base}:${startLine}`;
  }
  return base;
}

function normalizeRelForCompare(p, ignoreCase = false) {
  if (typeof p !== 'string') return '';
  const s = stripTrailingForwardSlashes(
    p
      .trim()
      .replace(/\\/g, '/')
      .replace(/^(?:\.\/)+/, '')
      .replace(/\/{2,}/g, '/'),
  );
  return ignoreCase ? s.toLowerCase() : s;
}

function indexHasConflictingRelPath(indexEntry, relPathNorm, ignoreCase) {
  if (!indexEntry || indexEntry.status !== 'ready') return false;
  if (indexEntry.relPathExactMap?.has(relPathNorm)) return true;
  if (ignoreCase && indexEntry.relPathLowerMap?.has(relPathNorm.toLowerCase())) return true;
  if (!ignoreCase && indexEntry.relPathExactMap) {
    return indexEntry.relPathExactMap.has(relPathNorm);
  }
  return false;
}

const SPOOF_ZERO_WIDTH_RE = /[\p{Cf}\u034F\u115F\u1160\u180E\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
const ANCHORED_SPOOF_HASH_LINE_RE = /^#(?:L\d+(?:-L?\d+)?|\d+-\d+)$/i;

function isColonLineTailCharCode(code) {
  return (code >= 48 && code <= 57) // 0-9
    || code === 76 || code === 108  // L, l
    || code === 58 || code === 45;  // :, -
}

function isValidSpoofColonLineRemainder(afterColon) {
  const n = afterColon.length;
  if (n === 0) return true;
  if (n === 1 && (afterColon === 'L' || afterColon === 'l')) return true;
  let p = 0;
  if (afterColon[p] === 'L' || afterColon[p] === 'l') p += 1;
  const digitStart = p;
  while (p < n && isAsciiDigitCode(afterColon.charCodeAt(p))) p += 1;
  if (p === digitStart) return false;
  while (p < n) {
    const ch = afterColon[p];
    if (ch !== ':' && ch !== '-') return false;
    p += 1;
    if (p < n && (afterColon[p] === 'L' || afterColon[p] === 'l')) p += 1;
    while (p < n && isAsciiDigitCode(afterColon.charCodeAt(p))) p += 1;
  }
  return true;
}

function stripTailColonLineSuffix(tail) {
  const n = tail.length;
  if (n <= 1 || !isColonLineTailCharCode(tail.charCodeAt(n - 1))) return tail;
  let runStart = n - 1;
  while (runStart > 0 && isColonLineTailCharCode(tail.charCodeAt(runStart - 1))) {
    runStart -= 1;
  }
  const colonIdx = tail.indexOf(':', runStart);
  if (colonIdx <= 0) return tail;
  if (!isValidSpoofColonLineRemainder(tail.slice(colonIdx + 1))) return tail;
  return tail.slice(0, colonIdx);
}

function stripSpoofInvisibleAndLineSuffix(labelPath) {
  if (typeof labelPath !== 'string') return '';
  let s = labelPath.replace(SPOOF_ZERO_WIDTH_RE, '').trim();
  if (!s) return '';
  // 先剥离末尾合法或非法 #L / #start-end 行号后缀（lastIndexOf + 锚定校验，严格 O(N)）
  const hashIdx = s.lastIndexOf('#');
  if (hashIdx > 0 && ANCHORED_SPOOF_HASH_LINE_RE.test(s.slice(hashIdx))) {
    s = s.slice(0, hashIdx);
  }
  // 再单趟倒扫剥离末尾宽容冒号行号后缀（如 :L42、:42-L、:0、:10-5、:、:L，排除单字母盘符 C:，严格 O(N) 无回溯）
  const lastSlash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  const tail = s.slice(lastSlash + 1);
  if (!(lastSlash < 0 && /^[A-Za-z]:/.test(tail))) {
    const strippedTail = stripTailColonLineSuffix(tail);
    if (strippedTail.length < tail.length) {
      s = s.slice(0, lastSlash + 1) + strippedTail;
    }
  }
  return s.trim();
}

/**
 * 判定未命中安全折叠的显式 Markdown 标签是否属于「路径型欺骗标签」：
 * - 先剥离零宽不可见字符（\u200B-\u200D/\uFEFF/\u2060）与尾部行号后缀（含非法 #L0 / :0），防止欺骗绕过；
 * - 允许合法内部单空格路径（如 `docs/my notes.md`、`assets/hero banner.png`）；
 * - 排除明显概念型短语（含 ` / ` 两侧空格，或无扩展名且非 dotfile/惯例文件如 `前端/后端架构`、`HTTP/HTTPS 说明`）。
 */
export function isPathLikeSpoofLabel(labelPath) {
  if (typeof labelPath !== 'string') return false;
  const s = stripSpoofInvisibleAndLineSuffix(labelPath);
  if (!s || s.length > 512) return false;
  if (/[\r\n\t]/.test(s) || HARD_SPOOF_CODE_OP_RE.test(s) || SPOOF_CJK_PUNCT_RE.test(s)) return false;
  if (/\s\/\s|\s\/|\/\s/.test(s)) return false;
  if (/\s\s/.test(s)) return false;

  const normalized = stripTrailingForwardSlashes(s.replace(/\\/g, '/'));
  if (!normalized) return false;
  const hasSlash = normalized.includes('/');
  const segs = normalized.split('/').filter(Boolean);
  if (segs.length === 0) return false;

  const lastSeg = segs[segs.length - 1];
  const isDotfile = /^\.[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(lastSeg);
  const dotIdx = lastSeg.lastIndexOf('.');
  const hasValidExt = dotIdx > 0 && dotIdx < lastSeg.length - 1 && VALID_FILE_EXT_RE.test(lastSeg.slice(dotIdx + 1));
  const isConventional = CONVENTIONAL_EXTLESS_LABELS.has(lastSeg.toLowerCase());

  if (!hasValidExt && !isDotfile && !isConventional) {
    return false;
  }

  // 非含斜杠单段文件名：避免把整句如 "请查看 README.md" 误判为文件名欺骗
  if (!hasSlash) {
    if (/[\u4E00-\u9FFF]\s|\s[\u4E00-\u9FFF]/.test(lastSeg)) return false;
    // 最多允许 3 个内部单空格构成真实文件名（如 `my notes.md`、`Screenshot (1).png`）
    if ((lastSeg.match(/\s/g) || []).length > 3) return false;
  }
  return true;
}

/**
 * 统一文件链接展示裁决（安全短名折叠 + 尾段冲突保护 + 路径欺骗可见真实目标提示）：
 * - 精确等价（相对/绝对路径规范化后与目标一致）→ 折叠为 `短文件名`（+ 行号）；
 * - 受控尾段等价（仅当完整索引就绪 `!truncated` 且索引中无冲突同名路径时）→ 折叠为 `短文件名`；
 * - 尾段冲突或索引不完整/截断 → 禁止折叠并展示足以区分目录的相对目标路径提示（如 `other/src/App.jsx`）；
 * - 路径型欺骗标签（含合法内部单空格路径如 `[docs/my notes.md](./.env)`）→ 不折叠，尾部提示 `目标短名`（不同短名）或 `目标相对路径`（同名异目录）；
 * - 普通含 `/` 自定义标题（如 `[前端/后端架构](./docs/arch.md)`）→ 原样保留，无额外提示。
 */
export function formatFileLinkDisplay({
  rawLabel = '',
  parsedLabel = null,
  labelSourceKind = 'md-encoded-label',
  resolvedRelPath = '',
  resolvedAbsPath = '',
  lineRange = null,
  indexEntry = null,
  workspaceRoot = '',
} = {}) {
  const cleanRel = normalizeRelForCompare(resolvedRelPath, false);
  const targetBase = basenameOfFilePath(cleanRel || resolvedAbsPath);
  const labelText = typeof rawLabel === 'string' ? rawLabel.trim() : '';

  if (!labelText || !targetBase) {
    return { folded: false, displayText: null, isSpoof: false, targetHint: '' };
  }

  const ignoreCase = isWindowsLikePath(workspaceRoot)
    || isWindowsLikePath(resolvedAbsPath)
    || isWindowsLikePath(labelText);

  const labelParsed = parsedLabel || parseLocalPathInput(
    labelText,
    determinePathSourceKind(labelText, labelSourceKind),
  );
  const decodedLabel = labelParsed?.ok ? labelParsed.decodedPath : labelText;
  const labelLineRange = labelParsed?.ok && labelParsed.lineRange ? labelParsed.lineRange : null;
  const effectiveLineRange = lineRange || labelLineRange;

  const targetRelCmp = normalizeRelForCompare(cleanRel, ignoreCase);
  const targetAbsNorm = resolvedAbsPath ? normalizeAbsoluteLexicalPath(resolvedAbsPath) : null;
  const targetAbsCmp = targetAbsNorm?.ok ? targetAbsNorm.compareKey : '';

  // 归一化标签用于比较（支持相对路径、绝对路径、`file://`）
  const labelIsAbs = decodedLabel.startsWith('/') || /^[A-Za-z]:[\\/]/.test(decodedLabel);
  let labelAbsCmp = '';
  let labelRelCmp = '';
  if (labelIsAbs) {
    const absNorm = normalizeAbsoluteLexicalPath(decodedLabel);
    if (absNorm.ok) {
      labelAbsCmp = absNorm.compareKey;
      if (workspaceRoot && isPathWithinRoot(absNorm.noTrail, workspaceRoot)) {
        const wsNorm = normalizeAbsoluteLexicalPath(workspaceRoot);
        if (wsNorm.ok) {
          const prefix = wsNorm.compareKey.endsWith('/') ? wsNorm.compareKey : `${wsNorm.compareKey}/`;
          if (absNorm.compareKey.startsWith(prefix)) {
            labelRelCmp = absNorm.compareKey.slice(prefix.length);
          }
        }
      }
    }
  } else {
    labelRelCmp = normalizeRelForCompare(decodedLabel, ignoreCase);
  }

  // 1. 精确等价：相对路径或绝对路径完全等价 → 安全折叠为短文件名 + 行号
  const isExactRelMatch = Boolean(labelRelCmp && targetRelCmp && labelRelCmp === targetRelCmp);
  const isExactAbsMatch = Boolean(labelAbsCmp && targetAbsCmp && labelAbsCmp === targetAbsCmp);
  if (isExactRelMatch || isExactAbsMatch) {
    return {
      folded: true,
      displayText: formatShortFileNameWithLine(
        cleanRel || resolvedAbsPath,
        effectiveLineRange?.startLine ?? null,
        effectiveLineRange?.endLine ?? null,
      ),
      isSpoof: false,
      targetHint: '',
    };
  }

  // 2. 标签本身即是无路径分隔符的同短文件名（如 `[App.jsx](./src/App.jsx)`）：不是欺骗，保留不折叠
  const labelHasSlash = decodedLabel.includes('/') || decodedLabel.includes('\\');
  const labelBase = basenameOfFilePath(decodedLabel);
  const sameBase = Boolean(
    labelBase && targetBase
    && (ignoreCase ? labelBase.toLowerCase() === targetBase.toLowerCase() : labelBase === targetBase),
  );
  if (!labelHasSlash && sameBase) {
    return { folded: false, displayText: null, isSpoof: false, targetHint: '' };
  }

  // 3. 受控尾段等价（例如 `[src/App.jsx](/ws/other/src/App.jsx)`）
  const isStrictSuffix = Boolean(
    labelHasSlash && !labelIsAbs && labelRelCmp && targetRelCmp
    && targetRelCmp.endsWith(`/${labelRelCmp}`),
  );
  if (isStrictSuffix) {
    const indexComplete = Boolean(indexEntry && indexEntry.status === 'ready' && indexEntry.truncated === false);
    const labelRelOriginalCase = normalizeRelForCompare(decodedLabel, false);
    const hasConflict = indexComplete && indexHasConflictingRelPath(indexEntry, labelRelOriginalCase, ignoreCase);
    if (indexComplete && !hasConflict) {
      return {
        folded: true,
        displayText: formatShortFileNameWithLine(
          cleanRel || resolvedAbsPath,
          effectiveLineRange?.startLine ?? null,
          effectiveLineRange?.endLine ?? null,
        ),
        isSpoof: false,
        targetHint: '',
      };
    }
    // 索引未就绪、截断或存在冲突文件：禁止折叠并展示足以区分目录的相对路径提示
    return {
      folded: false,
      displayText: null,
      isSpoof: true,
      targetHint: cleanRel || targetBase,
    };
  }

  // 4. 路径型欺骗标签检测（允许合法内部单空格路径如 `[docs/my notes.md](./.env)`，防零宽字符与非法行号绕过）
  if (isPathLikeSpoofLabel(decodedLabel)) {
    const cleanedSpoofBase = basenameOfFilePath(stripSpoofInvisibleAndLineSuffix(decodedLabel));
    const sameSpoofBase = Boolean(
      cleanedSpoofBase && targetBase
      && (ignoreCase ? cleanedSpoofBase.toLowerCase() === targetBase.toLowerCase() : cleanedSpoofBase === targetBase),
    );
    const targetHint = (sameBase || sameSpoofBase) ? (cleanRel || targetBase) : targetBase;
    return {
      folded: false,
      displayText: null,
      isSpoof: true,
      targetHint,
    };
  }

  // 5. 普通自定义标题（含 `[前端/后端架构](./docs/arch.md)`）：原样保留，无额外提示
  return { folded: false, displayText: null, isSpoof: false, targetHint: '' };
}
