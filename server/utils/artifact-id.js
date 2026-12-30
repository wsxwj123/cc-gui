// 跨端共享 Artifacts 确定性标识、路径安全预检与可预览围栏解析（单一真源）。
// 硬性约束：100% 零 Node 依赖纯 ESM JavaScript，严禁导入任何 node:* 模块、严禁访问 process / Buffer，
// 供 Node 后端与 Vite 浏览器前端直接同源导入并保证逐字节一致。

export const ARTIFACT_ID_RE = /^[a-z]+:[A-Za-z0-9_-]{1,64}$/;
export const PLAN_ARTIFACT_ID = 'plan:session';
export const TASK_ARTIFACT_ID = 'task:session';
export const DIFF_ARTIFACT_ID = 'diff:session';
export const ALLOWED_ARTIFACT_ID_PREFIXES = Object.freeze(new Set([
  'plan',
  'task',
  'diff',
  'file',
  'fence',
  'media',
]));

const WINDOWS_RESERVED_BASE_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i;
const WIN_LOCAL_LONG_RE = /^\\\\\?\\([A-Za-z]:\\.*)$/;
const WIN_UNC_LONG_RE = /^\\\\\?\\UNC\\/i;
const WIN_DOUBLE_SEP_RE = /^[\\/]{2}/;
const WIN_DRIVE_SEG_RE = /^[A-Za-z]:$/;
const WIN_DRIVE_PREFIX_RE = /^([A-Za-z]:)(\/.*)?$/;
const WIN_STYLE_PATH_RE = /^[A-Za-z]:(?:[\\/]|$)/;

// ── 同步纯 JS SHA-256（FIPS 180-4，UTF-8 TextEncoder）──────────────────────────────
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function sha256Words(bytes) {
  const len = bytes.length;
  const totalLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes, 0);
  padded[len] = 0x80;
  const bitLen = len * 8;
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  const dv = new DataView(padded.buffer);
  dv.setUint32(totalLen - 8, hi, false);
  dv.setUint32(totalLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7];
}

function hex8(n) {
  return (n >>> 0).toString(16).padStart(8, '0');
}

/**
 * 计算 UTF-8 字符串的完整 64 位小写十六进制 SHA-256 摘要。
 */
export function sha256Hex(str) {
  const bytes = textEncoder.encode(String(str ?? ''));
  return sha256Words(bytes).map(hex8).join('');
}

/**
 * 计算 UTF-8 字符串的前 16 位小写十六进制 SHA-256 短哈希。
 */
export function sha256Hex16(str) {
  const bytes = textEncoder.encode(String(str ?? ''));
  const words = sha256Words(bytes);
  return hex8(words[0]) + hex8(words[1]);
}

/**
 * 制品正文内容哈希：统一先裁剪末尾单个 '\n'，再算 16 位小写 SHA-256（与渲染端代码块裁剪规约一致）。
 */
export function contentHashOf(text) {
  const s = String(text ?? '');
  const trimmed = s.endsWith('\n') ? s.slice(0, -1) : s;
  return sha256Hex16(trimmed);
}

/**
 * 校验无斜杠 artifactId 白名单：/^[a-z]+:[A-Za-z0-9_-]{1,64}$/
 */
export function isValidArtifactId(id) {
  return typeof id === 'string' && ARTIFACT_ID_RE.test(id);
}

/**
 * 校验已知命名空间前缀的产物标识（兼容 plan/task/diff/file/fence/media 六类合法前缀）。
 */
export function isKnownArtifactId(id) {
  if (!isValidArtifactId(id)) return false;
  const colonIdx = id.indexOf(':');
  if (colonIdx <= 0) return false;
  const prefix = id.slice(0, colonIdx);
  return ALLOWED_ARTIFACT_ID_PREFIXES.has(prefix);
}

// ── 路径安全预检与跨平台纯 JS 路径归一化 ────────────────────────────────────────────

/**
 * 仅剥离本地盘符长路径前缀 `\\?\C:\...`；
 * 凡匹配 `\\?\UNC\...`、`\\host\...`、`//host/...`、`\\.\...`、`\\?\Volume{...}` 等双分隔符前缀，
 * 均标记 `isUnsafeNetworkOrDevice = true` 拒绝。
 */
export function stripLocalWinLongPrefix(rawPath) {
  if (typeof rawPath !== 'string') {
    return { path: '', isUnsafeNetworkOrDevice: false, stripped: false };
  }
  const m = WIN_LOCAL_LONG_RE.exec(rawPath);
  if (m) {
    return { path: m[1], isUnsafeNetworkOrDevice: false, stripped: true };
  }
  if (WIN_UNC_LONG_RE.test(rawPath) || WIN_DOUBLE_SEP_RE.test(rawPath)) {
    return { path: rawPath, isUnsafeNetworkOrDevice: true, stripped: false };
  }
  return { path: rawPath, isUnsafeNetworkOrDevice: false, stripped: false };
}

/**
 * 在任何词法归一化之前检查原始路径分段是否包含 `.` 或 `..` 段。
 * 允许普通文件名中的点号（如 `spec.md`、`v1..v2.md`、`.hidden`）。
 * 带本地长路径前缀的 `\\?\C:\Proj\..\a.md` 先剥前缀再检查，同样返回 true。
 */
export function hasUnsafeDotSegments(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const { path: p } = stripLocalWinLongPrefix(rawPath);
  const segs = p.split(/[/\\]/);
  for (const seg of segs) {
    if (seg === '.' || seg === '..' || /^[A-Za-z]:\.{1,2}$/.test(seg)) {
      return true;
    }
  }
  return false;
}

/**
 * 检测路径中是否包含 Windows NTFS ADS（非盘符首段出现冒号 `:`）
 * 或 Windows DOS 保留设备名（CON/PRN/AUX/NUL/COM0-9/LPT0-9 及其多扩展名/空格/点号变体）。
 */
export function hasWindowsReservedOrAds(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const { path: p } = stripLocalWinLongPrefix(rawPath);
  const segs = p.split(/[/\\]+/);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (!seg) continue;
    // 首段仅放行合法 Windows 盘符 `C:`
    if (i === 0 && WIN_DRIVE_SEG_RE.test(seg)) continue;
    // 拦截任何非盘符冒号（NTFS ADS，如 `CON:stream`、`doc.md:hidden`、`C:rel`）
    if (seg.includes(':')) return true;
    // 去尾空格与尾点号 → 截首个 `.` 或 `:` 之前并 trim 尾空格 → 匹配 DOS 保留设备名
    const strippedTail = seg.replace(/[ .]+$/, '');
    if (!strippedTail) continue;
    const dotIdx = strippedTail.search(/[.:]/);
    const base = (dotIdx === -1 ? strippedTail : strippedTail.slice(0, dotIdx)).replace(/ +$/, '');
    if (WINDOWS_RESERVED_BASE_RE.test(base)) return true;
  }
  return false;
}

/**
 * 纯 JS 词法路径归一化（零 node:path / process.platform 依赖）：
 * 按路径自身形态自动区分 Windows 风格（含盘符或反斜杠）与 POSIX 风格。
 * - Windows 风格：剥离本地 `\\?\` → `\` 转 `/` → 栈式消解 `.`/`..`（不越盘符根）→ 全路径小写 → 去非根尾斜杠（保留 `c:/`）；
 * - POSIX 风格：折叠连续 `/` → 栈式消解 `.`/`..`（不越 `/`）→ 保留大小写 → 去非根尾斜杠（保留 `/`）；
 * - UNC / 设备路径或空值返回 null。
 */
export function normalizeArtifactPathKey(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const { path: stripped, isUnsafeNetworkOrDevice } = stripLocalWinLongPrefix(trimmed);
  if (isUnsafeNetworkOrDevice || !stripped) return null;

  const isWinStyle = WIN_STYLE_PATH_RE.test(stripped) || stripped.includes('\\');
  if (isWinStyle) {
    const slash = stripped.replace(/\\/g, '/');
    const dm = WIN_DRIVE_PREFIX_RE.exec(slash);
    const drive = dm ? dm[1].toLowerCase() : '';
    const rest = dm ? (dm[2] || '') : slash;
    const isAbs = dm ? rest.startsWith('/') : slash.startsWith('/');
    const stack = [];
    for (const seg of rest.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length > 0 && stack[stack.length - 1] !== '..') {
          stack.pop();
        } else if (!isAbs) {
          stack.push('..');
        }
      } else {
        stack.push(seg.toLowerCase());
      }
    }
    if (drive) {
      if (isAbs) return stack.length ? `${drive}/${stack.join('/')}` : `${drive}/`;
      return stack.length ? `${drive}${stack.join('/')}` : drive;
    }
    if (isAbs) return `/${stack.join('/')}`;
    return stack.length ? stack.join('/') : '.';
  }

  // POSIX 风格（保留大小写）
  const isAbs = stripped.startsWith('/');
  const stack = [];
  for (const seg of stripped.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbs) {
        stack.push('..');
      }
    } else {
      stack.push(seg);
    }
  }
  if (isAbs) return `/${stack.join('/')}`;
  return stack.length ? stack.join('/') : '.';
}

/**
 * 跨平台取文件名（按 `[/\\]` 切分，跳过尾部分隔符）。
 */
export function artifactBasename(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  const { path: p } = stripLocalWinLongPrefix(rawPath);
  const segs = p.split(/[/\\]+/).filter(Boolean);
  return segs.length ? segs[segs.length - 1] : '';
}

/**
 * 落盘文件确定性无斜杠 artifactId：`file:<sha256_16(canonicalPathKey)>`。
 */
export function fileArtifactId(rawPath) {
  const key = normalizeArtifactPathKey(rawPath);
  if (!key) return null;
  return `file:${sha256Hex16(key)}`;
}

/**
 * 围栏代码块确定性无斜杠 artifactId：`fence:<langFamily>_<sha256_16(mergeKey)>`。
 */
export function fenceArtifactId(langFamily, mergeKey) {
  return `fence:${langFamily}_${sha256Hex16(mergeKey)}`;
}

/**
 * Write 零拷贝媒体产物确定性 ID：`media:<sha256_16("write:" + canonicalPathKey)>`。
 */
export function writeMediaArtifactId(rawPath) {
  const key = normalizeArtifactPathKey(rawPath);
  if (!key) return null;
  return `media:${sha256Hex16(`write:${key}`)}`;
}

/**
 * 归档上传媒体产物确定性 ID：`media:<sha256_16("stored:" + fileNameLower)>`。
 */
export function storedMediaArtifactId(fileName) {
  if (typeof fileName !== 'string') return null;
  const lower = fileName.trim().toLowerCase();
  if (!lower) return null;
  return `media:${sha256Hex16(`stored:${lower}`)}`;
}

// ── 可预览围栏语言族与 4 级标题 / mergeKey 提取 ──────────────────────────────────────

const FENCE_LANG_MAP = Object.freeze(Object.assign(Object.create(null), {
  html: { langFamily: 'html', renderKind: 'html', defaultTitle: 'HTML 预览' },
  htm: { langFamily: 'html', renderKind: 'html', defaultTitle: 'HTML 预览' },
  svg: { langFamily: 'svg', renderKind: 'svg', defaultTitle: 'SVG 图形' },
  mermaid: { langFamily: 'mermaid', renderKind: 'mermaid', defaultTitle: 'Mermaid 图表' },
  mmd: { langFamily: 'mermaid', renderKind: 'mermaid', defaultTitle: 'Mermaid 图表' },
  jsx: { langFamily: 'jsx', renderKind: 'jsx', defaultTitle: 'React 组件' },
  tsx: { langFamily: 'jsx', renderKind: 'tsx', defaultTitle: 'React 组件' },
  react: { langFamily: 'jsx', renderKind: 'jsx', defaultTitle: 'React 组件' },
}));

/**
 * 将围栏语言标识归一化到受支持的预览语言族（tsx/react 统一归一到 jsx）。
 */
export function normalizeFenceLangFamily(lang) {
  const token = String(lang || '').trim().split(/[\s{(:;,]+/)[0].toLowerCase();
  return Object.hasOwn(FENCE_LANG_MAP, token) ? FENCE_LANG_MAP[token].langFamily : null;
}

function parseFenceInfo(infoString) {
  const info = String(infoString || '').trim();
  if (!info) return { lang: '', langFamily: null, renderKind: null, defaultTitle: '', infoTitle: '' };
  // 支持 `jsx:Counter.jsx` / `jsx title="Counter"` / `tsx filename='App.tsx'`
  const firstTokenMatch = /^([^\s{(:;,]+)(.*)$/.exec(info);
  if (!firstTokenMatch) {
    return { lang: '', langFamily: null, renderKind: null, defaultTitle: '', infoTitle: '' };
  }
  const lang = firstTokenMatch[1].toLowerCase();
  const rest = firstTokenMatch[2] || '';
  const meta = Object.hasOwn(FENCE_LANG_MAP, lang) ? FENCE_LANG_MAP[lang] : null;
  if (!meta) {
    return { lang, langFamily: null, renderKind: null, defaultTitle: '', infoTitle: '' };
  }

  let infoTitle = '';
  // 1) `lang:path/to/File.jsx`
  const colonMatch = /^:([^\s"']+)/.exec(rest);
  if (colonMatch && colonMatch[1]) {
    infoTitle = artifactBasename(colonMatch[1]) || colonMatch[1].trim();
  }
  // 2) `title="..."` / `filename="..."` / `name="..."`
  if (!infoTitle) {
    const attrMatch = /(?:^|\s)(?:title|filename|name)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s}]+))/i.exec(rest);
    if (attrMatch) {
      infoTitle = (attrMatch[1] || attrMatch[2] || attrMatch[3] || '').trim();
    }
  }
  return {
    lang,
    langFamily: meta.langFamily,
    renderKind: meta.renderKind,
    defaultTitle: meta.defaultTitle,
    infoTitle,
  };
}

function stripInlineMd(text) {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPrecedingTitle(lines, startLineIdx, stopAtLineIdx) {
  let nonEmptySeen = 0;
  for (let i = startLineIdx - 1; i > stopAtLineIdx && nonEmptySeen < 3; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    // 分隔线阻断上文关联
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) break;
    nonEmptySeen += 1;
    // ATX 标题：# .. ######
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(line);
    if (headingMatch) {
      const cleaned = stripInlineMd(headingMatch[1]);
      if (cleaned) return cleaned;
    }
    // 紧邻上一非空行的独立粗体短标题：**标题** 或 **标题**：
    if (nonEmptySeen === 1) {
      const boldMatch = /^\*\*([^*]{1,60})\*\*[:：]?$/.exec(line);
      if (boldMatch) {
        const cleaned = stripInlineMd(boldMatch[1]);
        if (cleaned) return cleaned;
      }
    }
  }
  return '';
}

function extractCodeSemanticTitle(langFamily, code) {
  const src = String(code || '');
  if (!src.trim()) return '';
  if (langFamily === 'html') {
    const titleMatch = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(src);
    if (titleMatch && titleMatch[1].trim()) return titleMatch[1].trim().replace(/\s+/g, ' ');
    const h1Match = /<h1[^>]*>([^<]{1,120})<\/h1>/i.exec(src);
    if (h1Match && h1Match[1].trim()) return h1Match[1].trim().replace(/\s+/g, ' ');
    return '';
  }
  if (langFamily === 'svg') {
    const titleMatch = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(src);
    if (titleMatch && titleMatch[1].trim()) return titleMatch[1].trim().replace(/\s+/g, ' ');
    return '';
  }
  if (langFamily === 'mermaid') {
    // frontmatter `title: ...`
    const fmMatch = /^---\s*\n[\s\S]*?^\s*title\s*:\s*["']?([^\n"']{1,120})["']?\s*$/m.exec(src);
    if (fmMatch && fmMatch[1].trim()) return fmMatch[1].trim();
    // `pie title ...` 或 `title ...` 或 `accTitle: ...`
    for (const rawLine of src.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('%%')) continue;
      const pieMatch = /^pie(?:\s+showData)?\s+title\s+(.{1,120})$/i.exec(line);
      if (pieMatch && pieMatch[1].trim()) return pieMatch[1].trim();
      const accMatch = /^accTitle\s*:\s*(.{1,120})$/i.exec(line);
      if (accMatch && accMatch[1].trim()) return accMatch[1].trim();
      const tMatch = /^title\s+(.{1,120})$/i.exec(line);
      if (tMatch && tMatch[1].trim()) return tMatch[1].trim();
    }
    return '';
  }
  if (langFamily === 'jsx') {
    const defMatch = /\bexport\s+default\s+(?:function|class)\s+([A-Z][A-Za-z0-9_]*)\b/.exec(src);
    if (defMatch) return defMatch[1];
    const namedExportMatch = /\bexport\s+(?:function|class|const)\s+([A-Z][A-Za-z0-9_]*)\b/.exec(src);
    if (namedExportMatch) return namedExportMatch[1];
    const topCompMatch = /^(?:function|class|const)\s+([A-Z][A-Za-z0-9_]*)\s*(?:[=(<]|extends\b)/m.exec(src);
    if (topCompMatch) return topCompMatch[1];
    return '';
  }
  return '';
}

export function normalizeFenceTitle(title) {
  return String(title || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * 嵌套围栏状态机（支持反引号×3+ 与波浪线×3+，正确屏蔽外层非预览围栏内的示例块），
 * 并按 4 级优先级提取标题与确定性 `mergeKey`、`artifactId`。
 *
 * 4 级标题优先级：
 *   L1: 围栏 info string 显式 title/filename/name 或 lang:file
 *   L2: 围栏上方紧邻 Markdown ATX 标题或独立粗体标题
 *   L3: 代码自身语义标题（HTML <title>/<h1>、SVG <title>、Mermaid title、JSX 组件名）
 *   L4: 默认语言族标题（mergeKey 回退为槽位键 `slot:<langFamily>:<turnKey>:<order>`）
 *
 * @param {string} markdownText
 * @param {{ turnKey?: string, startOrder?: number }} [opts]
 */
export function extractPreviewFences(markdownText, { turnKey = '', startOrder = 0 } = {}) {
  const text = String(markdownText ?? '');
  if (!text) return [];
  const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  const results = [];

  let inFence = null; // { char, len, info, startLineIdx, codeLines }
  let lastFenceEndLine = -1;
  let fenceOrder = Number.isInteger(startOrder) && startOrder >= 0 ? startOrder : 0;

  const finalizeFence = (fence, closed) => {
    const parsed = parseFenceInfo(fence.info);
    if (!parsed.langFamily) return;
    const code = fence.codeLines.join('\n');
    const order = fenceOrder;
    fenceOrder += 1;

    // 4 级标题提取
    let rawTitle = parsed.infoTitle;
    let titleLevel = rawTitle ? 1 : 0;
    if (!rawTitle) {
      rawTitle = extractPrecedingTitle(lines, fence.startLineIdx, lastFenceEndLine);
      if (rawTitle) titleLevel = 2;
    }
    if (!rawTitle) {
      rawTitle = extractCodeSemanticTitle(parsed.langFamily, code);
      if (rawTitle) titleLevel = 3;
    }
    const normalizedTitle = normalizeFenceTitle(rawTitle);
    const title = rawTitle || parsed.defaultTitle;
    if (!titleLevel) titleLevel = 4;

    const mergeKey = normalizedTitle
      ? `title:${parsed.langFamily}:${normalizedTitle}`
      : (turnKey ? `slot:${parsed.langFamily}:${turnKey}:${order}` : `slot:${parsed.langFamily}:${order}`);

    const artifactId = fenceArtifactId(parsed.langFamily, mergeKey);
    results.push({
      lang: parsed.lang,
      langFamily: parsed.langFamily,
      renderKind: parsed.renderKind,
      code,
      closed,
      title,
      titleLevel,
      normalizedTitle,
      fenceOrderInTurn: order,
      mergeKey,
      artifactId,
      contentHash: contentHashOf(code),
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const openMatch = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2];
        // CommonMark: 反引号围栏的 info string 中不得包含反引号
        if (marker[0] === '`' && info.includes('`')) continue;
        inFence = {
          char: marker[0],
          len: marker.length,
          info,
          startLineIdx: i,
          codeLines: [],
        };
      }
      continue;
    }

    // 检查闭合围栏：同行首 0-3 空格、同字符且长度 >= 开围栏长度、其后仅空白
    const closeMatch = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (closeMatch && closeMatch[1][0] === inFence.char && closeMatch[1].length >= inFence.len) {
      finalizeFence(inFence, true);
      lastFenceEndLine = i;
      inFence = null;
      continue;
    }
    inFence.codeLines.push(line);
  }

  if (inFence) {
    finalizeFence(inFence, false);
  }

  return results;
}
