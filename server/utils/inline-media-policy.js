// r343: 聊天内联媒体只读流接口的纯函数策略模块（零第三方依赖）。
// 覆盖 19 类媒体白名单 MIME、严格魔数/容器头防伪装校验、精确段界 Containment、
// 跨平台双斜杠/设备前缀/编码分隔符/5 步逐段 Windows 保留名/ADS 校验与安全响应头构造。
import os from 'node:os';
import path from 'node:path';
import { stripWin32LongPrefix } from './safe-path.js';
import { stripLocalWinLongPrefix } from './artifact-id.js';

export const SVG_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
export const INLINE_MEDIA_MAX_PATH_LEN = 4096;

export const INLINE_MEDIA_SPECS = Object.freeze({
  // Images (8)
  png: Object.freeze({ ext: 'png', contentType: 'image/png', kind: 'image' }),
  jpg: Object.freeze({ ext: 'jpg', contentType: 'image/jpeg', kind: 'image' }),
  jpeg: Object.freeze({ ext: 'jpeg', contentType: 'image/jpeg', kind: 'image' }),
  webp: Object.freeze({ ext: 'webp', contentType: 'image/webp', kind: 'image' }),
  gif: Object.freeze({ ext: 'gif', contentType: 'image/gif', kind: 'image' }),
  bmp: Object.freeze({ ext: 'bmp', contentType: 'image/bmp', kind: 'image' }),
  avif: Object.freeze({ ext: 'avif', contentType: 'image/avif', kind: 'image' }),
  svg: Object.freeze({ ext: 'svg', contentType: 'image/svg+xml; charset=utf-8', kind: 'image' }),
  // Videos (5)
  mp4: Object.freeze({ ext: 'mp4', contentType: 'video/mp4', kind: 'video' }),
  webm: Object.freeze({ ext: 'webm', contentType: 'video/webm', kind: 'video' }),
  mov: Object.freeze({ ext: 'mov', contentType: 'video/quicktime', kind: 'video' }),
  m4v: Object.freeze({ ext: 'm4v', contentType: 'video/x-m4v', kind: 'video' }),
  ogv: Object.freeze({ ext: 'ogv', contentType: 'video/ogg', kind: 'video' }),
  // Audios (6)
  mp3: Object.freeze({ ext: 'mp3', contentType: 'audio/mpeg', kind: 'audio' }),
  wav: Object.freeze({ ext: 'wav', contentType: 'audio/wav', kind: 'audio' }),
  m4a: Object.freeze({ ext: 'm4a', contentType: 'audio/mp4', kind: 'audio' }),
  ogg: Object.freeze({ ext: 'ogg', contentType: 'audio/ogg', kind: 'audio' }),
  flac: Object.freeze({ ext: 'flac', contentType: 'audio/flac', kind: 'audio' }),
  aac: Object.freeze({ ext: 'aac', contentType: 'audio/aac', kind: 'audio' }),
});

export const INLINE_MEDIA_EXTS = Object.freeze(new Set(Object.keys(INLINE_MEDIA_SPECS)));

const CTRL_RE = /[\x00-\x1f\x7f]/;
const DOUBLE_SLASH_OR_DEVICE_RE = /^(?:[/\\]{2}|[/\\]{2}[.?][/\\]|[/\\]\?\?[/\\]|[/\\]device[/\\])/i;
const ENCODED_SEP_RE = /%2f|%5c/i;
const WIN_RESERVED_STEM_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9\u00B9\u00B2\u00B3]|LPT[0-9\u00B9\u00B2\u00B3])$/i;
const POSIX_ADS_RE = /::\$[A-Za-z0-9_]+|:\$DATA\b/i;

const BMP_DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);
const AVIF_BRANDS = new Set(['avif', 'avis', 'mif1', 'miaf']);
const MP4_TOP_BOXES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free']);
const MOV_TOP_BOXES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);

const PROTECTED_HOME_TOP_DIRS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.claude',
  '.claude-gui',
]);
const PROTECTED_HOME_TOP_FILES = new Set([
  '.claude.json',
]);

export function hasControlChars(s) {
  return typeof s === 'string' && CTRL_RE.test(s);
}

/** 提取文件扩展名（小写、无点号），命中 19 类白名单返回 spec，否则 null。 */
export function getInlineMediaSpec(filePathOrExt) {
  if (typeof filePathOrExt !== 'string' || !filePathOrExt) return null;
  const trimmed = filePathOrExt.trim();
  if (!trimmed) return null;
  const base = trimmed.split(/[/\\]/).pop() || '';
  if (!base || base === '.' || base === '..') return null;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return INLINE_MEDIA_SPECS[ext] || null;
}

/** 精确段界 Containment（保护 `..foo.png` 合法文件名不被误杀）。 */
export function isInsideDirStrict(pathMod, child, parent) {
  const base = pathMod.resolve(parent);
  const target = pathMod.resolve(child);
  const rel = pathMod.relative(base, target);
  return rel === ''
    || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !pathMod.isAbsolute(rel));
}

/** 纯/混合双斜杠或设备/卷前缀检测（`//`、`\\`、`/\`、`\/`、`\\.\`、`\\?\`、`//?/`、`\??\`、`/??/`、`\Device\`、`/Device/`）。 */
export function hasUnsafeDoubleSlashOrDevicePrefix(rawPath) {
  return typeof rawPath === 'string' && DOUBLE_SLASH_OR_DEVICE_RE.test(rawPath);
}

/** 原始或逐段编码路径分隔符检测（`%2f` / `%5c`，大小写不敏感）。 */
export function hasEncodedPathSeparator(rawPath) {
  return typeof rawPath === 'string' && ENCODED_SEP_RE.test(rawPath);
}

/**
 * 5 步逐段 Windows 保留设备名清洗（双平台统一拦截全部中间目录段与文件名）：
 * 1. 去整段尾空格/尾点；2. 截首个 `:`；3. 截首个 `.`；4. 再去主干尾空格/尾点；
 * 5. 匹配 `CON/PRN/AUX/NUL/COM[0-9¹²³]/LPT[0-9¹²³]`（保护 `..foo.png` 与 `console.png`）。
 */
export function hasReservedWindowsDeviceName(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const segs = rawPath.split(/[/\\]+/);
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg || seg === '.' || seg === '..') continue;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    const s1 = seg.replace(/[\s.]+$/g, '');
    const s2 = s1.split(':')[0];
    const s3 = s2.split('.')[0];
    const stem = s3.replace(/[\s.]+$/g, '');
    if (stem && WIN_RESERVED_STEM_RE.test(stem)) return true;
  }
  return false;
}

/**
 * 跨平台 ADS / 冒号检测：
 * - Windows（或跨平台收到显式 Windows 盘符路径 `X:\...` / `X:/...`）：跳过首段合法盘符 `X:` 后，禁止任意其余位置的 `:`；
 * - POSIX：仅拦截显式 NTFS ADS（`::$<stream>` / `:$DATA`），放行合法冒号文件名（如 `shot 12:30.png`）。
 */
export function hasDisallowedAdsOrColon(rawPath, plat = process.platform) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  if (plat === 'win32' || /^[A-Za-z]:[\\/]/.test(rawPath)) {
    const rest = /^[A-Za-z]:/.test(rawPath) ? rawPath.slice(2) : rawPath;
    return rest.includes(':');
  }
  return POSIX_ADS_RE.test(rawPath);
}

/** 判断路径是否为文件系统根（`/` 或 `X:\`）。 */
export function isFilesystemRootPath(p, plat = process.platform) {
  if (typeof p !== 'string' || !p) return false;
  const pathMod = plat === 'win32' ? path.win32 : path.posix;
  const clean = plat === 'win32' ? stripWin32LongPrefix(stripLocalWinLongPrefix(p).path) : p;
  const r = pathMod.resolve(clean);
  return pathMod.dirname(r) === r;
}

function expandMacAliases(norm, plat) {
  if (!norm) return [];
  const out = [norm];
  if (plat !== 'darwin') return out;
  const low = norm.toLowerCase();
  if (low === '/private/var' || low.startsWith('/private/var/')) {
    out.push(norm.slice('/private'.length));
  } else if (low === '/var' || low.startsWith('/var/')) {
    out.push(`/private${norm}`);
  } else if (low === '/private/tmp' || low.startsWith('/private/tmp/')) {
    out.push(norm.slice('/private'.length));
  } else if (low === '/tmp' || low.startsWith('/tmp/')) {
    out.push(`/private${norm}`);
  }
  return out;
}

export function expandMacPathAliasesPolicy(norm, plat = process.platform) {
  return expandMacAliases(norm, plat);
}

/** 原始路径中是否包含精确的 `..` 相对跳转段（不误伤 `..foo.png` 或 `a..b.png`）。 */
export function hasDotDotRawSegment(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const stripped = stripLocalWinLongPrefix(rawPath).path;
  const segs = stripped.split(/[/\\]+/);
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i] === '..') return true;
  }
  return false;
}

/**
 * 规范化真实路径用于跨平台精确匹配（去 Windows 长前缀、统一分隔符、去尾斜杠、NFC、大小写按平台规则）。
 */
export function normalizeRealPathForMatch(rawPath, plat = process.platform) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  const stripped = stripLocalWinLongPrefix(rawPath).path;
  const clean = plat === 'win32' ? stripWin32LongPrefix(stripped) : stripped;
  const pathMod = plat === 'win32' ? path.win32 : path.posix;
  const resolved = pathMod.resolve(clean).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const nfc = resolved.normalize('NFC');
  const segs = nfc.split('/').map((seg, i) => {
    if (seg === '' || seg === '.' || seg === '..' || (i === 0 && /^[A-Za-z]:$/.test(seg))) return seg;
    return plat === 'win32' ? seg.replace(/[. ]+$/g, '') : seg;
  });
  const joined = segs.join('/') || '/';
  return plat === 'linux' ? joined : joined.toLowerCase();
}

/** 计算路径深度（用于多临时目录根按深度降序匹配）。 */
export function getPathDepth(p, plat = process.platform) {
  const norm = normalizeRealPathForMatch(p, plat);
  if (!norm || norm === '/') return 0;
  const trimmed = norm.replace(/^[a-z]:/i, '').replace(/^\/+/, '');
  if (!trimmed) return 0;
  return trimmed.split('/').filter(Boolean).length;
}

/** 按真实路径深度降序排列允许根（深度相同按规范路径长度降序，确保最深独立根优先命中）。 */
export function sortRootsByDepthDesc(roots, plat = process.platform) {
  if (!Array.isArray(roots)) return [];
  return [...roots].sort((a, b) => {
    const pA = typeof a === 'string' ? a : (a?.real || a?.raw || '');
    const pB = typeof b === 'string' ? b : (b?.real || b?.raw || '');
    const dA = getPathDepth(pA, plat);
    const dB = getPathDepth(pB, plat);
    if (dB !== dA) return dB - dA;
    const nA = normalizeRealPathForMatch(pA, plat);
    const nB = normalizeRealPathForMatch(pB, plat);
    return nB.length - nA.length;
  });
}

/**
 * 动态收集本机系统临时目录原始候选根（零同步 FS 调用；剥离尾斜杠、直接丢弃文件系统根目录、按深度降序排列）。
 */
export function collectLocalTmpdirRoots({
  platform: plat = process.platform,
  tmpdir = undefined,
} = {}) {
  const isWin = plat === 'win32';
  const rawList = [];
  const add = (p) => {
    if (typeof p !== 'string') return;
    const t = p.trim();
    if (!t) return;
    const stripped = isWin ? stripWin32LongPrefix(stripLocalWinLongPrefix(t).path) : t;
    const isAbs = isWin ? /^[A-Za-z]:[\\/]/.test(stripped) : stripped.startsWith('/');
    if (!isAbs) return;
    if (isFilesystemRootPath(stripped, plat)) return;
    const trimmed = stripped.replace(/[/\\]+$/, '');
    if (!trimmed || isFilesystemRootPath(trimmed, plat)) return;
    const key = normalizeRealPathForMatch(trimmed, plat);
    if (!key) return;
    if (!rawList.some((x) => normalizeRealPathForMatch(x, plat) === key)) {
      rawList.push(trimmed);
    }
  };
  let osTmp = tmpdir;
  if (osTmp === undefined) {
    try { osTmp = os.tmpdir(); } catch { osTmp = ''; }
  }
  add(osTmp);
  if (plat === 'darwin') {
    add('/tmp');
    add('/private/tmp');
  } else if (plat === 'linux') {
    add('/tmp');
  }
  return sortRootsByDepthDesc(rawList, plat);
}

/**
 * 公网受限模式阶段 1 前置拦截：仅针对以 `~/` 或 `~\` 开头的字面家目录路径，
 * 将前导 `~/` 分别替换为 `home` 与 `homeReal` 并执行平台词法 `resolve` 折叠，
 * 再对照双根 6 类敏感目录/文件前缀（.ssh/.gnupg/.aws/.claude/.claude-gui/.claude.json）。
 */
export function isLiteralHomeTildeSensitivePath(rawPath, {
  home = os.homedir(),
  homeReal = null,
  platform: plat = process.platform,
} = {}) {
  if (typeof rawPath !== 'string' || !/^~[\\/]/.test(rawPath)) return false;
  const isWin = plat === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const rawRest = rawPath.replace(/^~[\\/]+/, '');
  // POSIX 上收到 `~\.SSH\id.png` 等混合反斜杠变形时，统一转 `/` 后折叠，确保跨平台敏感拦截无死角
  const rest = isWin ? rawRest : rawRest.replace(/\\/g, '/');
  const roots = [];
  if (typeof home === 'string' && home) roots.push(home);
  if (typeof homeReal === 'string' && homeReal && !roots.includes(homeReal)) roots.push(homeReal);
  for (const r of roots) {
    const cleanRoot = isWin ? stripWin32LongPrefix(stripLocalWinLongPrefix(r).path) : r;
    const folded = pathMod.resolve(cleanRoot, rest);
    if (isProtectedInlineMediaPath(folded, { home, homeReal, platform: plat })) {
      return true;
    }
  }
  return false;
}

function normalizeComparablePath(rawPath, plat = process.platform) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  const stripped = stripLocalWinLongPrefix(rawPath).path;
  const clean = plat === 'win32' ? stripWin32LongPrefix(stripped) : stripped;
  const pathMod = plat === 'win32' ? path.win32 : path.posix;
  const resolved = pathMod.resolve(clean).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const segs = resolved.split('/').map((seg, i) => {
    if (seg === '' || seg === '.' || seg === '..' || (i === 0 && /^[A-Za-z]:$/.test(seg))) return seg;
    return plat === 'win32' ? seg.replace(/[. ]+$/g, '') : seg;
  });
  const joined = segs.join('/') || '/';
  return plat === 'linux' ? joined : joined.toLowerCase();
}

function collectHomeRoots(home, homeReal, plat) {
  const roots = [];
  const add = (p) => {
    const n = normalizeComparablePath(p, plat);
    if (!n) return;
    for (const alias of expandMacAliases(n, plat)) {
      if (alias && !roots.includes(alias)) roots.push(alias);
    }
  };
  if (typeof home === 'string' && home) add(home);
  if (typeof homeReal === 'string' && homeReal) add(homeReal);
  return roots;
}

const PROTECTED_RUNTIME_REL_DIRS = Object.freeze([
  ['.claude-gui', 'cu-runtime'],
  ['.claude-gui', 'browser-profiles'],
  ['.claude-gui', 'managed-browser'],
]);

function isPlatformPathMatch(p, plat) {
  if (typeof p !== 'string' || !p) return false;
  return plat === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/');
}

function collectRuntimeHomes(home, homeReal, plat) {
  const out = [];
  const push = (p) => {
    if (!isPlatformPathMatch(p, plat)) return;
    if (!out.includes(p)) out.push(p);
  };
  push(home);
  push(homeReal);
  // 仅当目标平台与当前宿主一致时附带 os.userInfo().homedir 与 os.homedir()，
  // 覆盖 launcher/HOME 覆写双保险，同时避免跨平台单测混入宿主路径，且零同步 FS syscall。
  if (plat === process.platform) {
    try {
      const uh = os.userInfo()?.homedir;
      push(uh);
    } catch { /* ignore */ }
    try {
      push(os.homedir());
    } catch { /* ignore */ }
  }
  return out;
}

/** 收集 CUA 运行时与受管浏览器保护目录的纯词法路径候选（零同步 FS 调用）。 */
export function collectProtectedRuntimeDirs({
  home = os.homedir(),
  homeReal = null,
  platform: plat = process.platform,
} = {}) {
  const pathMod = plat === 'win32' ? path.win32 : path.posix;
  const homes = collectRuntimeHomes(home, homeReal, plat);
  const dirs = [];
  for (const h of homes) {
    for (const segs of PROTECTED_RUNTIME_REL_DIRS) {
      const d = pathMod.join(h, ...segs);
      if (d && !dirs.includes(d)) dirs.push(d);
    }
  }
  return dirs;
}

/**
 * 纯词法、零同步 I/O 的 CUA 运行时 / 受管浏览器受保护目录边界判定。
 * 用于请求热路径预检与 savePaths 过滤，彻底避免 `*Sync` syscall 卡死事件循环或破坏断连慢盘超时跳过。
 */
export function isProtectedRuntimeLexical(candidatePath, {
  home = os.homedir(),
  homeReal = null,
  platform: plat = process.platform,
} = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath) return false;
  const candNorm = normalizeComparablePath(candidatePath, plat);
  if (!candNorm) return false;
  const candAliases = expandMacAliases(candNorm, plat);
  const protectedDirs = collectProtectedRuntimeDirs({ home, homeReal, platform: plat });
  const normBases = [];
  for (const d of protectedDirs) {
    const n = normalizeComparablePath(d, plat);
    if (!n) continue;
    for (const a of expandMacAliases(n, plat)) {
      if (a && !normBases.includes(a)) normBases.push(a);
    }
  }
  for (const cand of candAliases) {
    for (const base of normBases) {
      if (cand === base || cand.startsWith(`${base}/`)) return true;
    }
  }
  return false;
}

/** 判断路径是否正好等于 `$HOME` 或 `homeReal` 本身（含 macOS `/var`↔`/private/var` 别名）。 */
export function isHomeRootItself(candidatePath, {
  home = os.homedir(),
  homeReal = null,
  platform: plat = process.platform,
} = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath) return false;
  const homeRoots = collectHomeRoots(home, homeReal, plat);
  const candNorm = normalizeComparablePath(candidatePath, plat);
  if (!candNorm) return false;
  for (const cand of expandMacAliases(candNorm, plat)) {
    if (homeRoots.includes(cand)) return true;
  }
  return false;
}

/** 判断路径是否等于 `$HOME`/`homeReal` 或为其任意真祖先目录（如 `/Users`、`/home`、`C:\Users`）。 */
export function isHomeOrAncestorRoot(candidatePath, {
  home = os.homedir(),
  homeReal = null,
  platform: plat = process.platform,
} = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath) return false;
  const homeRoots = collectHomeRoots(home, homeReal, plat);
  const candNorm = normalizeComparablePath(candidatePath, plat);
  if (!candNorm) return false;
  for (const cand of expandMacAliases(candNorm, plat)) {
    for (const hr of homeRoots) {
      if (hr === cand || cand === '/' || hr.startsWith(`${cand}/`)) return true;
    }
  }
  return false;
}

/**
 * 统一受保护家目录边界：仅保护 `$HOME`/`homeReal` 下的 `.ssh`/`.gnupg`/`.aws`/`.claude`/`.claude-gui` 与 `.claude.json`，
 * 绝不误伤工作区内部子目录（如 `<workspace>/.claude/diagrams/arch.svg`）。
 */
export function isProtectedInlineMediaPath(candidatePath, {
  home = os.homedir(),
  homeReal = null,
  platform: plat = process.platform,
} = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath) return false;
  const homeRoots = collectHomeRoots(home, homeReal, plat);
  const candNorm = normalizeComparablePath(candidatePath, plat);
  if (!candNorm) return false;
  const candAliases = expandMacAliases(candNorm, plat);
  for (const cand of candAliases) {
    for (const root of homeRoots) {
      const prefix = root.endsWith('/') ? root : `${root}/`;
      if (!cand.startsWith(prefix)) continue;
      const rel = cand.slice(prefix.length);
      if (!rel) continue;
      const segs = rel.split('/');
      const first = segs[0].toLowerCase();
      if (PROTECTED_HOME_TOP_DIRS.has(first)) return true;
      if (PROTECTED_HOME_TOP_FILES.has(first)) return true;
    }
  }
  return false;
}

/** 判断作为白名单根（`savePath` 或 `within`）的候选路径是否安全（不含根盘、`$HOME` 本身、受保护目录、保留名或非法前缀）。 */
export function isSafeRegisteredRoot(rootPath, {
  home = os.homedir(),
  homeReal = null,
  platform: plat = process.platform,
} = {}) {
  if (typeof rootPath !== 'string' || !rootPath || rootPath.length > INLINE_MEDIA_MAX_PATH_LEN) return false;
  if (hasControlChars(rootPath)) return false;
  if (hasUnsafeDoubleSlashOrDevicePrefix(rootPath)) return false;
  if (hasEncodedPathSeparator(rootPath)) return false;
  if (hasReservedWindowsDeviceName(rootPath)) return false;
  if (hasDisallowedAdsOrColon(rootPath, plat)) return false;
  const isAbs = plat === 'win32' ? /^[A-Za-z]:[\\/]/.test(rootPath) : rootPath.startsWith('/');
  if (!isAbs) return false;
  if (isFilesystemRootPath(rootPath, plat)) return false;
  if (isHomeOrAncestorRoot(rootPath, { home, homeReal, platform: plat })) return false;
  if (isProtectedInlineMediaPath(rootPath, { home, homeReal, platform: plat })) return false;
  if (isProtectedRuntimeLexical(rootPath, { home, homeReal, platform: plat })) return false;
  return true;
}

// ── 严格头部魔数 / 容器特征防伪装校验 ────────────────────────────────────────────

function looksLikeHtmlOrScript(buf) {
  if (!buf || buf.length === 0) return false;
  const slice = buf.subarray(0, Math.min(buf.length, 256));
  let s = slice.toString('utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.trimStart().toLowerCase();
  return (
    s.startsWith('<html')
    || s.startsWith('<!doctype')
    || s.startsWith('<script')
    || s.startsWith('<svg')
    || s.startsWith('<body')
    || s.startsWith('<head')
    || s.startsWith('<iframe')
    || s.startsWith('<!--')
    || s.startsWith('<?xml')
    || s.startsWith('<?php')
    || s.startsWith('<meta')
    || s.startsWith('<link')
  );
}

function isValidIsoBmffBox(buf, totalSize, allowedTypes) {
  if (looksLikeHtmlOrScript(buf)) return false;
  if (buf.length < 8) return false;
  const boxSize = buf.readUInt32BE(0);
  const type = buf.subarray(4, 8).toString('latin1');
  if (!allowedTypes.has(type)) return false;
  if (boxSize === 0) return totalSize >= 8;
  if (boxSize === 1) {
    if (buf.length < 16) return false;
    const largeSize = buf.readBigUInt64BE(8);
    return largeSize >= 16n && largeSize <= BigInt(totalSize);
  }
  return boxSize >= 8 && boxSize <= totalSize;
}

function isValidId3v2(buf, totalSize) {
  if (buf.length < 10) return false;
  if (buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return false; // 'ID3'
  const major = buf[3];
  const minor = buf[4];
  if (major !== 2 && major !== 3 && major !== 4) return false;
  if (minor === 0xff) return false;
  if (buf[6] >= 0x80 || buf[7] >= 0x80 || buf[8] >= 0x80 || buf[9] >= 0x80) return false;
  const tagSize = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];
  // 必须严格 `< totalSize`，排除无音频载荷的 10 字节空 ID3 头
  return 10 + tagSize < totalSize;
}

function hasUtf16Bom(buf) {
  return buf.length >= 2 && (
    (buf[0] === 0xff && buf[1] === 0xfe)
    || (buf[0] === 0xfe && buf[1] === 0xff)
  );
}

function isValidSvgHeader(buf, totalSize) {
  if (totalSize < 1 || totalSize > SVG_MAX_BYTES) return false;
  if (buf.includes(0x00)) return false;
  let str = buf.toString('utf8');
  if (str.charCodeAt(0) === 0xfeff) str = str.slice(1);
  if (/<!ENTITY\b/i.test(str)) return false;

  let pos = 0;
  let doctypeSeen = false;
  const len = str.length;
  while (pos < len) {
    // 跳过空白
    while (pos < len && /\s/.test(str[pos])) pos += 1;
    if (pos >= len) return false;

    const rest = str.slice(pos);
    // XML 声明 <?xml ...?>
    if (/^<\?xml(?=[\s?])/i.test(rest)) {
      const end = rest.indexOf('?>');
      if (end < 0) return false;
      pos += end + 2;
      continue;
    }
    // XML 注释 <!--...-->
    if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->');
      if (end < 0) return false;
      pos += end + 3;
      continue;
    }
    // 单个根为 svg 的 DOCTYPE，严格拒绝任何内部子集 `[`
    if (/^<!DOCTYPE\b/i.test(rest)) {
      if (doctypeSeen) return false;
      if (!/^<!DOCTYPE\s+svg(?=[\s>])/i.test(rest)) return false;
      const gt = rest.indexOf('>');
      const lb = rest.indexOf('[');
      if (lb !== -1 && (gt === -1 || lb < gt)) return false;
      if (gt < 0) return false;
      // 防止 DOCTYPE 内嵌额外 `<` 构造
      if (rest.slice(2, gt).includes('<')) return false;
      doctypeSeen = true;
      pos += gt + 1;
      continue;
    }
    return /^<svg(?=[\s>/])/i.test(rest);
  }
  return false;
}

/**
 * 19 类媒体全量严格魔数 / 容器头校验。
 * 0 字节文件、未知扩展名或头部特征不符均返回 false（对应 HTTP 415 MEDIA_CONTENT_MISMATCH）。
 */
export function inspectInlineMediaHeader(extInput, buf, totalSize) {
  const ext = String(extInput || '').toLowerCase();
  if (!INLINE_MEDIA_EXTS.has(ext)) return false;
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) return false;

  switch (ext) {
    case 'png':
      return buf.length >= 8
        && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;

    case 'jpg':
    case 'jpeg':
      return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;

    case 'webp':
      return buf.length >= 12
        && buf.subarray(0, 4).toString('latin1') === 'RIFF'
        && buf.subarray(8, 12).toString('latin1') === 'WEBP';

    case 'gif': {
      if (buf.length < 6) return false;
      const sig = buf.subarray(0, 6).toString('latin1');
      return sig === 'GIF87a' || sig === 'GIF89a';
    }

    case 'bmp': {
      if (buf.length < 26) return false;
      if (buf[0] !== 0x42 || buf[1] !== 0x4d) return false;
      if (buf[6] !== 0 || buf[7] !== 0 || buf[8] !== 0 || buf[9] !== 0) return false;
      const dibSize = buf.readUInt32LE(14);
      return BMP_DIB_HEADER_SIZES.has(dibSize);
    }

    case 'avif': {
      if (buf.length < 16) return false;
      const boxSize = buf.readUInt32BE(0);
      if (buf.subarray(4, 8).toString('latin1') !== 'ftyp') return false;
      if (boxSize < 16 || boxSize > totalSize || (boxSize % 4) !== 0) return false;
      const majorBrand = buf.subarray(8, 12).toString('latin1');
      if (AVIF_BRANDS.has(majorBrand)) return true;
      const scanEnd = Math.min(boxSize, buf.length);
      for (let off = 16; off + 4 <= scanEnd; off += 4) {
        const brand = buf.subarray(off, off + 4).toString('latin1');
        if (AVIF_BRANDS.has(brand)) return true;
      }
      return false;
    }

    case 'svg':
      return isValidSvgHeader(buf, totalSize);

    case 'mp4':
    case 'm4v':
    case 'm4a':
      return isValidIsoBmffBox(buf, totalSize, MP4_TOP_BOXES);

    case 'mov':
      return isValidIsoBmffBox(buf, totalSize, MOV_TOP_BOXES);

    case 'webm':
      return buf.length >= 4
        && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;

    case 'ogv':
    case 'ogg':
      return buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'OggS';

    case 'wav':
      return buf.length >= 12
        && buf.subarray(0, 4).toString('latin1') === 'RIFF'
        && buf.subarray(8, 12).toString('latin1') === 'WAVE';

    case 'flac':
      return buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'fLaC';

    case 'mp3': {
      if (hasUtf16Bom(buf) || looksLikeHtmlOrScript(buf)) return false;
      if (isValidId3v2(buf, totalSize)) return true;
      if (buf.length < 4) return false;
      if (buf[0] !== 0xff || (buf[1] & 0xe0) !== 0xe0) return false;
      const version = (buf[1] >> 3) & 0x03;
      const layer = (buf[1] >> 1) & 0x03;
      const bitrate = (buf[2] >> 4) & 0x0f;
      const samplerate = (buf[2] >> 2) & 0x03;
      return version !== 1 && layer !== 0 && bitrate !== 0 && bitrate !== 15 && samplerate !== 3;
    }

    case 'aac': {
      if (hasUtf16Bom(buf) || looksLikeHtmlOrScript(buf)) return false;
      if (isValidId3v2(buf, totalSize)) return true;
      if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'ADIF') return true;
      if (buf.length < 7) return false;
      if (buf[0] !== 0xff || (buf[1] & 0xf6) !== 0xf0) return false;
      const sampleRateIdx = (buf[2] >> 2) & 0x0f;
      if (sampleRateIdx >= 13) return false;
      const frameLen = ((buf[3] & 0x03) << 11) | (buf[4] << 3) | ((buf[5] >> 5) & 0x07);
      return frameLen >= 7 && frameLen <= totalSize;
    }

    default:
      return false;
  }
}

/** 构造 `/api/files/inline-media` 成功响应的安全与元数据响应头。 */
export function inlineMediaSecurityHeaders(spec) {
  const isSvg = spec?.ext === 'svg';
  return {
    'Content-Type': spec.contentType,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': isSvg
      ? "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
      : 'sandbox',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    'Cross-Origin-Resource-Policy': 'same-origin',
    Vary: 'Origin, Range',
    'X-CGUI-Media-Kind': spec.kind,
  };
}
