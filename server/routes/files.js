import { Router } from 'express';
import { readdir, stat, lstat, readFile, readlink, writeFile, rm, unlink } from 'fs/promises';
import { watch as fsWatch } from 'fs';
import { Readable } from 'node:stream';
import { broadcast } from '../broadcast.js';
import { basename, dirname, join, resolve, relative, extname, isAbsolute, posix, win32 } from 'path';
import { homedir, platform, tmpdir } from 'os';
import { execFile } from 'child_process';
import { isLocalReq } from '../services/auth.js';
import {
  isRemoteSensitiveHomePath,
  isRemoteSensitiveHomePathLexical,
  sendSensitiveLocalOnly,
} from '../services/local-only-gate.js';
import { isCuaRuntimePath } from '../computer-use/cu-common.js';
import { isManagedBrowserProtectedPath } from '../utils/managed-browser-guard.js';
import {
  PATH_GATE_TIMEOUT_MS,
  REALPATH_TIMED_OUT,
  UPLOAD_DIR,
  checkRegisteredWorkspaceRoot,
  checkWorkspacePath,
  isWindowsNetworkPath,
  realpathNative,
  realpathOutcome,
  realpathWithinLimit,
  shouldFollowListedLink,
  statWithin,
  stripWin32LongPrefix,
} from '../utils/safe-path.js';
import {
  INLINE_MEDIA_MAX_PATH_LEN,
  SVG_MAX_BYTES,
  collectLocalTmpdirRoots,
  collectProtectedRuntimeDirs,
  expandMacPathAliasesPolicy,
  getInlineMediaSpec,
  hasControlChars as hasInlineMediaControlChars,
  hasDisallowedAdsOrColon,
  hasDotDotRawSegment,
  hasEncodedPathSeparator,
  hasReservedWindowsDeviceName,
  hasUnsafeDoubleSlashOrDevicePrefix,
  inlineMediaSecurityHeaders,
  inspectInlineMediaHeader,
  isFilesystemRootPath,
  isHomeOrAncestorRoot,
  isInsideDirStrict,
  isLiteralHomeTildeSensitivePath,
  isProtectedInlineMediaPath,
  isProtectedRuntimeLexical,
  isSafeRegisteredRoot,
  normalizeRealPathForMatch,
  sortRootsByDepthDesc,
} from '../utils/inline-media-policy.js';
import {
  awaitInFlightSessionMedia,
  ensureSessionMediaHydrated,
  hasSessionMediaExpectedReal,
  isUuidSessionId,
} from '../services/session-media-registry.js';
import { readRegisteredImageSavePaths } from './image.js';
import { getActiveSessionWorkspaces } from './chat.js';
import { revealInFileManager } from '../utils/reveal-path.js';
import {
  hasUnsafeDotSegments,
  hasWindowsReservedOrAds,
  normalizeArtifactPathKey,
  stripLocalWinLongPrefix,
} from '../utils/artifact-id.js';
import {
  ensureHomeRealCached,
  getCachedHomeReal,
  isProtectedArtifactPath,
  isRuntimeDirPath,
} from '../services/session-artifacts.js';
import { gitIn } from '../services/launch-gate.js';
import { isWorkspaceTrusted } from '../services/workspace-trust.js';
import { rawResponseSecurityHeaders } from '../utils/raw-response-headers.js';
import {
  buildFileValidators,
  matchesIfNoneMatch,
  matchesIfRange,
  openRegularFileHandle,
  parseByteRange,
} from '../utils/byte-range.js';
import {
  getOrCreateThumbnail,
  isThumbCandidateExt,
  isThumbSourceSizeEligible,
  parseThumbQueryParams,
  peekThumbnailCache,
} from '../services/image-thumbnail.js';
import {
  ALLOWED_OFFICE_IMAGE_EXTS,
  MAX_OFFICE_ASSET_BYTES,
  OFFICE_PARSE_TIMEOUT_MS,
  OfficeAbortedError,
  OfficeError,
  assertNoMacroEntries,
  inspectImageHeader,
  isImageWithinLimits,
  isSafeZipEntryName,
  openSafeOoxmlArchive,
} from '../utils/ooxml-zip.js';
import { parseContentTypes } from '../utils/ooxml-xml.js';
import { parseDocxArchive } from '../utils/docx-parse.js';
import {
  DEFAULT_XLSX_COL_LIMIT,
  DEFAULT_XLSX_ROW_LIMIT,
  parseXlsxArchive,
} from '../utils/xlsx-parse.js';

const router = Router();

const HOME = homedir();
// 安全:这些文件存鉴权/provider 凭据或"启动即执行"的配置,各有专用安全端点,绝不允许
// 经通用文件写/删端点覆盖或删除 —— 否则已认证客户端(或 AI)可改写鉴权配置/把 provider
// 指向自己的中转截获 token/植入恶意 MCP,把"可写 $HOME"升级为持久化控制(安全审计)。
export const PROTECTED_WRITE_RELPATHS = new Set([
  join('.claude-gui', 'network.json'),        // 鉴权(passwordHash/tokenSecret)
  join('.claude-gui', 'tunnel-config.json'),  // r335: 命名隧道明文 token
  join('.claude-gui', 'remote-hosts.json'),   // r335: 远程 SSH 主机清单
  join('.claude-gui', 'custom-providers.json'), // 明文 provider apiKey
  // r22-②:生图 provider 同样明文存 apiKey(image.js 以 0600 落盘),此前漏在名单外 ——
  // 任何已认证客户端(公开版默认监听 0.0.0.0,含手机端)GET /files/read 就能拿到明文密钥,
  // 写端点还能把 baseURL 改到攻击者服务器,下次出图带着密钥打过去。
  join('.claude-gui', 'image-providers.json'), // 明文生图 apiKey
  join('.claude-gui', 'gemini-thought-sigs.json'), // r328b: 原生 Gemini 签名持久化索引
  join('.claude-gui', 'gemini-active.json'),       // r328b: 原生 Gemini 激活标记
  join('.claude-gui', 'openai-active.json'),       // r328b: OpenAI 激活路由状态
  join('.claude-gui', 'anthropic-active.json'),    // r328b: Anthropic 激活路由状态
  join('.claude-gui', 'active-provider.json'),     // r328b: 当前激活 Provider 状态
  join('.claude', 'settings.json'),           // provider env/token
  join('.claude', 'settings.local.json'),
  join('.claude', '.credentials.json'),       // 官方 OAuth token
  '.claude.json',                             // mcpServers(启动即连,可植恶意 MCP)
]);
const PROTECTED_WRITE_RELPATHS_LOWER = new Set(
  [...PROTECTED_WRITE_RELPATHS].map((p) => p.replace(/\\/g, '/').toLowerCase()),
);
const PROTECTED_HOME_DIR_PREFIXES = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.claude-gui/cu-runtime',
  '.claude-gui/browser-profiles',
  '.claude-gui/managed-browser',
];
const NTFS_ADS_RE = /::\$[A-Za-z0-9_]+|:\$DATA\b/i;

function normalizeProtectedRelForMatch(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/g, '')
    .split('/')
    .map((seg) => (seg === '.' || seg === '..' ? seg : seg.replace(/[. ]+$/g, '')))
    .join('/')
    .toLowerCase();
}

function matchProtectedHomeRel(rel, { includeAncestors = false } = {}) {
  if (typeof rel !== 'string') return false;
  if (rel === '') return includeAncestors;
  const normRel = normalizeProtectedRelForMatch(rel);
  if (!normRel || normRel === '.') return includeAncestors;
  if (normRel.startsWith('/')) return false;
  const segs = normRel.split('/');
  if (segs.every((s) => s === '..')) return includeAncestors;
  if (segs.includes('..')) return false;
  if (PROTECTED_WRITE_RELPATHS_LOWER.has(normRel)) return true;
  for (const dir of PROTECTED_HOME_DIR_PREFIXES) {
    if (normRel === dir || normRel.startsWith(`${dir}/`)) return true;
  }
  if (includeAncestors) {
    const prefix = `${normRel}/`;
    for (const prot of PROTECTED_WRITE_RELPATHS_LOWER) {
      if (prot.startsWith(prefix)) return true;
    }
    for (const dir of PROTECTED_HOME_DIR_PREFIXES) {
      if (dir.startsWith(prefix)) return true;
    }
  }
  return false;
}

// 跨平台归一后的受保护相对路径集合（严格限定 PROTECTED_WRITE_RELPATHS 核心凭据，
// 补齐软链 $HOME、macOS /var↔/private/var & /tmp↔/private/tmp 别名及 Windows 盘符/大小写/8.3 短名解析）
const PROTECTED_WRITE_RELPATHS_POSIX = new Set(
  [...PROTECTED_WRITE_RELPATHS].map((p) => p.replace(/\\/g, '/')),
);
const PROTECTED_WRITE_RELPATHS_NORM = new Set(
  [...PROTECTED_WRITE_RELPATHS_POSIX].map((p) => p.toLowerCase()),
);
const filesHomeRealCache = new Map();
const MAX_FILES_HOME_REAL_CACHE = 32;

function isNativeAbsoluteHome(p) {
  return typeof p === 'string' && (process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/'));
}

function expandMacPathAliases(normPath, plat) {
  if (!normPath) return [];
  if (plat !== 'darwin') return [normPath];
  const out = [normPath];
  const add = (p) => { if (p && !out.includes(p)) out.push(p); };
  const low = normPath.toLowerCase();
  if (low.startsWith('/private/var/') || low === '/private/var') {
    add(normPath.slice('/private'.length));
  } else if (low.startsWith('/var/') || low === '/var') {
    add(`/private${normPath}`);
  } else if (low.startsWith('/private/tmp/') || low === '/private/tmp') {
    add(normPath.slice('/private'.length));
  } else if (low.startsWith('/tmp/') || low === '/tmp') {
    add(`/private${normPath}`);
  }
  return out;
}

/** 异步限时解析并缓存 $HOME 真实路径（供 /api/files/read 在软链 $HOME / Windows 短名下精准识别核心凭据）。 */
export async function ensureFilesHomeRealCached(homeOverride = HOME) {
  const h = typeof homeOverride === 'string' && homeOverride ? homeOverride : HOME;
  if (!h) return { real: null, timedOut: false };
  if (filesHomeRealCache.has(h)) return { real: filesHomeRealCache.get(h), timedOut: false };
  if (!isNativeAbsoluteHome(h)) return { real: null, timedOut: false };
  const r = await realpathOutcome(h, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'probe' });
  if (r.timedOut) return { real: null, timedOut: true };
  if (r.real) {
    if (filesHomeRealCache.size >= MAX_FILES_HOME_REAL_CACHE && !filesHomeRealCache.has(h)) {
      filesHomeRealCache.delete(filesHomeRealCache.keys().next().value);
    }
    filesHomeRealCache.set(h, r.real);
    return { real: r.real, timedOut: false };
  }
  return { real: null, timedOut: false };
}

/**
 * 仅判定 candidatePath 是否命中 PROTECTED_WRITE_RELPATHS 核心凭据配置文件集合（§1.6 边界）：
 * 同时比对未展开 home 与真实 homeReal（并展开 macOS /var↔/private/var、/tmp↔/private/tmp 别名，
 * 以及 Windows/macOS 大小写与分隔符归一；非 win32 折叠前导连续 `/` 避免误走 UNC 分支）；
 * 绝不拦截用户工作区内的 .env / secrets.yaml / *.key 等普通项目文件。
 */
export function isProtectedCoreHomeFile(candidatePath, options = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath) return false;
  const plat = options.platform || process.platform;
  const ci = plat !== 'linux';
  const normOne = (p) => {
    const prepared = plat !== 'win32' && typeof p === 'string' ? p.trim().replace(/^\/+/, '/') : p;
    const k = normalizeArtifactPathKey(prepared);
    if (!k) return null;
    return ci ? k.toLowerCase() : k;
  };
  const targetNorm = normOne(candidatePath);
  if (!targetNorm) return false;

  const home = typeof options.home === 'string' && options.home ? options.home : HOME;
  const homeReal = typeof options.homeReal === 'string' && options.homeReal
    ? options.homeReal
    : filesHomeRealCache.get(home);

  const rootCandidates = [];
  const pushRoot = (raw) => {
    const n = normOne(raw);
    if (!n) return;
    for (const alias of expandMacPathAliases(n, plat)) {
      if (alias && !rootCandidates.includes(alias)) rootCandidates.push(alias);
    }
  };
  pushRoot(home);
  if (homeReal) pushRoot(homeReal);

  const targetCandidates = expandMacPathAliases(targetNorm, plat);
  const relSet = ci ? PROTECTED_WRITE_RELPATHS_NORM : PROTECTED_WRITE_RELPATHS_POSIX;

  for (const t of targetCandidates) {
    for (const root of rootCandidates) {
      const prefix = root.endsWith('/') ? root : `${root}/`;
      if (!t.startsWith(prefix)) continue;
      const rel = t.slice(prefix.length);
      if (relSet.has(rel)) return true;
    }
  }
  return false;
}

export function precheckProtectedLexical(rawPath, { includeAncestors = false, home = HOME, isWin = platform() === 'win32' } = {}) {
  if (typeof rawPath !== 'string' || !rawPath) return null;
  const stripped = stripLocalWinLongPrefix(rawPath);
  if (stripped.isUnsafeNetworkOrDevice || isWindowsNetworkPath(stripped.path, isWin ? 'win32' : 'posix')) {
    return { status: 403, code: 'FILE_READ_FORBIDDEN', error: '不支持访问网络共享或设备路径' };
  }
  // 仅在 Windows 检查保留设备名与冒号 ADS；非 Windows 只拦明确 NTFS ADS，不误拦 POSIX 合法冒号或名为 con 的文件。
  if (isWin ? hasWindowsReservedOrAds(rawPath) : NTFS_ADS_RE.test(rawPath)) {
    return { status: 403, code: 'FILE_READ_FORBIDDEN', error: '路径命中系统保留设备名或非法数据流' };
  }
  const pathMod = isWin ? win32 : posix;
  const basePath = isWin ? stripWin32LongPrefix(stripped.path) : stripped.path;
  if (isRuntimeDirPath(basePath, { includeAncestors, isWin }) || isManagedBrowserProtectedPath(rawPath, { includeAncestors, home, platform: isWin ? 'win32' : process.platform })) {
    return { status: 403, code: 'FILE_READ_FORBIDDEN', error: '该文件受安全策略保护,不提供通用文件访问' };
  }
  const homeLex = pathMod.resolve(isWin ? stripWin32LongPrefix(home) : home);
  const homeRoots = [homeLex];
  const cachedHomeReal = getCachedHomeReal(home);
  if (cachedHomeReal) {
    const homeRealNorm = pathMod.resolve(isWin ? stripWin32LongPrefix(cachedHomeReal) : cachedHomeReal);
    const sameRoot = isWin ? homeRealNorm.toLowerCase() === homeLex.toLowerCase() : homeRealNorm === homeLex;
    if (!sameRoot) homeRoots.push(homeRealNorm);
  }
  const candLex = pathMod.resolve(basePath);
  for (const root of homeRoots) {
    const lexRel = pathMod.relative(root, candLex);
    if (!pathMod.isAbsolute(lexRel) && matchProtectedHomeRel(lexRel, { includeAncestors })) {
      return { status: 403, code: 'FILE_READ_FORBIDDEN', error: '该文件受安全策略保护,不提供通用文件访问' };
    }
  }
  return null;
}

async function resolveBestEffortRealpath(targetPath, { realpathFn = realpathNative, timeoutMs = PATH_GATE_TIMEOUT_MS, isWin = platform() === 'win32' } = {}) {
  const pathMod = isWin ? win32 : posix;
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const rawNorm = isWin ? stripWin32LongPrefix(String(targetPath || '')) : String(targetPath || '');
  let cur = pathMod.resolve(rawNorm);
  const tail = [];
  for (;;) {
    const rem = deadline - Date.now();
    if (rem <= 0) return REALPATH_TIMED_OUT;
    const res = await realpathWithinLimit(realpathFn, cur, rem);
    if (res === REALPATH_TIMED_OUT) return REALPATH_TIMED_OUT;
    if (typeof res === 'string' && res) {
      const realBase = isWin ? stripWin32LongPrefix(res) : res;
      return tail.length ? pathMod.join(realBase, ...tail.reverse()) : realBase;
    }
    const parent = pathMod.dirname(cur);
    if (parent === cur) return rawNorm;
    tail.push(cur.slice(parent.length).replace(/^[/\\]+/, ''));
    cur = parent;
  }
}

export async function isProtectedHomePath(
  rawOrRealPath,
  resolvedPath = null,
  {
    includeAncestors = false,
    home = HOME,
    realpathFn = realpathNative,
    timeoutMs = PATH_GATE_TIMEOUT_MS,
    isWin = platform() === 'win32',
  } = {},
) {
  const pathMod = isWin ? win32 : posix;
  const candidates = [];
  if (typeof rawOrRealPath === 'string' && rawOrRealPath) candidates.push(rawOrRealPath);
  if (typeof resolvedPath === 'string' && resolvedPath && resolvedPath !== rawOrRealPath) candidates.push(resolvedPath);
  if (candidates.length === 0) return false;
  const homeLex = pathMod.resolve(isWin ? stripWin32LongPrefix(home) : home);
  const homeRealRaw = await realpathWithinLimit(realpathFn, homeLex, timeoutMs);
  if (homeRealRaw === REALPATH_TIMED_OUT) return true;
  const homeRoots = [homeLex];
  if (typeof homeRealRaw === 'string' && homeRealRaw) {
    const homeReal = pathMod.resolve(isWin ? stripWin32LongPrefix(homeRealRaw) : homeRealRaw);
    const sameRoot = isWin ? homeReal.toLowerCase() === homeLex.toLowerCase() : homeReal === homeLex;
    if (!sameRoot) homeRoots.push(homeReal);
  }
  for (const cand of candidates) {
    const stripped = stripLocalWinLongPrefix(cand);
    if (stripped.isUnsafeNetworkOrDevice || isWindowsNetworkPath(stripped.path, isWin ? 'win32' : 'posix')) return true;
    const candBase = isWin ? stripWin32LongPrefix(stripped.path) : stripped.path;
    const candLex = pathMod.resolve(candBase);
    if (isRuntimeDirPath(candLex, { includeAncestors, isWin }) || isManagedBrowserProtectedPath(cand, { includeAncestors, home, platform: isWin ? 'win32' : process.platform })) return true;
    const candReal = await resolveBestEffortRealpath(candBase, { realpathFn, timeoutMs, isWin });
    if (candReal === REALPATH_TIMED_OUT) return true;
    if (typeof candReal === 'string' && candReal && (isRuntimeDirPath(candReal, { includeAncestors, isWin }) || isManagedBrowserProtectedPath(candReal, { includeAncestors, home, platform: isWin ? 'win32' : process.platform }))) return true;
    for (const root of homeRoots) {
      for (const p of [candLex, candReal]) {
        if (typeof p !== 'string' || !p) continue;
        const rel = pathMod.relative(root, p);
        if (!pathMod.isAbsolute(rel) && matchProtectedHomeRel(rel, { includeAncestors })) {
          return true;
        }
      }
    }
  }
  return false;
}
const MAX_PREVIEW_BYTES = 256 * 1024; // 256KB cap for the read endpoint

// raw 字节入口的并发/时长边界(合同:普通全量最多 4 个、Range 分片最多 8 个,超出 429 FILE_READ_BUSY;
// 15 秒无读/写进展中止;HEAD 免占并发槽位)。
const MAX_PARALLEL_RAW_READS = 4;
const MAX_PARALLEL_RANGE_READS = 8;
const RAW_READ_IDLE_MS = 15_000;
const activeRawReads = new Set();
const activeRangeReads = new Set();

// 办公文档解析与内嵌位图并发桶（/docx 与 /xlsx 共用 2 槽位；/asset 独立 6 槽位）
const MAX_PARALLEL_OFFICE_PARSES = 2;
const MAX_PARALLEL_OFFICE_ASSETS = 6;
const activeOfficeParses = new Set();
const activeOfficeAssets = new Set();

// r343: 聊天内联媒体流独立并发桶（普通全量 8 槽 / 单区间 Range 8 槽，HEAD 免占槽，超限 429 带 Retry-After: 1）
const MAX_PARALLEL_INLINE_MEDIA_READS = 8;
const MAX_PARALLEL_INLINE_RANGE_READS = 8;
const activeInlineMediaReads = new Set();
const activeInlineRangeReads = new Set();

// files/read 的 JSON 失败统一 {ok:false,code,error}(stable code,error 不含凭证/路径细节之外的信息)。
function fileReadErrorCode(status) {
  if (status === 400) return 'FILE_READ_INVALID_PATH';
  if (status === 403) return 'FILE_READ_FORBIDDEN';
  if (status === 404) return 'FILE_READ_NOT_FOUND';
  if (status === 504) return 'FILE_READ_TIMEOUT';
  return 'FILE_READ_FAILED';
}

const FILES_READ_CTRL_RE = /[\x00-\x1f\x7f]/;
const EXPLICIT_UNC_OR_DEVICE_PREFIX_RE = /^(?:[\\/]{2}|\\\\\.\\|\\\\\?\\|\\\?\?\\|\\Device\\)/i;
const MAX_WITHIN_SYMLINK_HOPS = 40;

function sendFileReadError(req, res, status, code, error) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-CGUI-Error-Code', code);
  if (req.method === 'HEAD') {
    return res.status(status).end();
  }
  return res.status(status).json({ ok: false, code, error });
}

function isExplicitUncOrDevicePrefix(rawPath) {
  return typeof rawPath === 'string' && EXPLICIT_UNC_OR_DEVICE_PREFIX_RE.test(rawPath);
}

function hasTrailingDirIntent(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  if (isWin) {
    // 排除单纯盘符根 C:\ 或 C:/
    if (/^[A-Za-z]:[\\/]+$/.test(rawPath)) return false;
    return /[\\/](?:\.[\\/]*)*$/.test(rawPath);
  }
  if (/^\/+$/.test(rawPath)) return false;
  return /\/(?:\.\/*)*$/.test(rawPath);
}

function splitRawPreservingDotDot(p, isWin) {
  if (isWin) {
    const drive = p.slice(0, 2);
    const rest = p.slice(2);
    const rawSegs = rest.split(/[\\/]+/);
    const segs = [];
    for (const s of rawSegs) {
      if (!s || s === '.') continue;
      segs.push(s);
    }
    return { root: `${drive}\\`, driveLower: drive.toLowerCase(), segs };
  }
  const rawSegs = p.split(/\/+/);
  const segs = [];
  for (const s of rawSegs) {
    if (!s || s === '.') continue;
    segs.push(s);
  }
  return { root: '/', driveLower: '', segs };
}

function matchLeadingNoDotDotPrefix(pathParts, baseParts, isWin) {
  if (!baseParts || baseParts.segs.includes('..')) return null;
  if (isWin && pathParts.driveLower !== baseParts.driveLower) return null;
  if (pathParts.segs.length < baseParts.segs.length) return null;
  for (let i = 0; i < baseParts.segs.length; i += 1) {
    const ps = pathParts.segs[i];
    const bs = baseParts.segs[i];
    if (ps === '..') return null;
    const same = isWin ? ps.toLowerCase() === bs.toLowerCase() : ps === bs;
    if (!same) return null;
  }
  return pathParts.segs.slice(baseParts.segs.length);
}

async function readlinkWithin(readlinkOf, targetPath, timeoutMs) {
  if (!(timeoutMs > 0)) return { timedOut: true };
  let timer;
  const timedOut = new Promise((done) => { timer = setTimeout(done, timeoutMs, REALPATH_TIMED_OUT); });
  try {
    const r = await Promise.race([
      Promise.resolve().then(() => readlinkOf(targetPath)).then((target) => ({ target }), (error) => ({ error })),
      timedOut,
    ]);
    if (r === REALPATH_TIMED_OUT) return { timedOut: true };
    return r;
  } finally {
    clearTimeout(timer);
  }
}

function isPathInsideWithMod(pathMod, child, parent, isWin) {
  const base = pathMod.resolve(parent);
  const target = pathMod.resolve(child);
  const rel = pathMod.relative(base, target);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${pathMod.sep}`)) return false;
  if (isWin && rel.startsWith('../')) return false;
  return !pathMod.isAbsolute(rel);
}

/**
 * r339: `/api/files/read` 携带 `within` 参数时的 5 级安全门禁与逐段迭代展开解析器。
 * 支持注入文件系统与平台依赖，便于白盒单测同时全量覆盖 POSIX 与 Win32 4 形态软链规则。
 */
export async function resolveFilesReadWithWithin(rawPath, rawWithin, options = {}) {
  const plat = options.platform || process.platform;
  const isWin = plat === 'win32';
  const pathMod = isWin ? win32 : posix;
  const isLocal = options.isLocal !== undefined ? Boolean(options.isLocal) : true;
  const home = typeof options.home === 'string' && options.home ? options.home : HOME;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : PATH_GATE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const leftMs = () => Math.max(0, deadline - Date.now());

  const lstatFn = options.lstatFn || lstat;
  const statFn = options.statFn || stat;
  const readlinkFn = options.readlinkFn || readlink;
  const checkWithinDirFn = options.checkWithinDirFn
    || ((p) => checkWorkspacePath(p, { mustExist: true, allowUploadDir: true }));
  const ensureHomeRealFn = options.ensureHomeRealFn || ensureFilesHomeRealCached;
  const isProtectedHomePathFn = options.isProtectedHomePathFn
    || ((rawP, realP) => isProtectedHomePath(rawP, realP, { home, isWin }));
  const isRemoteSensitiveFn = options.isRemoteSensitiveFn
    || ((rawP, realP) => isRemoteSensitiveHomePath(rawP, realP, { home }));

  // ── 第 1 级：基础类型检、UNC/设备优先拦截、平台绝对路径格式与 within 目录门禁 ──
  if (
    typeof rawPath !== 'string' || !rawPath || FILES_READ_CTRL_RE.test(rawPath)
    || typeof rawWithin !== 'string' || !rawWithin || FILES_READ_CTRL_RE.test(rawWithin)
  ) {
    return { ok: false, status: 400, code: 'FILE_READ_INVALID_PATH', error: '路径或工作区范围参数无效' };
  }

  // 先于绝对路径正则校验拦截显式 UNC 与设备/卷前缀 → 403 FILE_READ_FORBIDDEN
  if (isExplicitUncOrDevicePrefix(rawPath) || isExplicitUncOrDevicePrefix(rawWithin)) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '不支持访问网络共享或设备路径' };
  }

  if (!isStrictAbsoluteOfficePath(rawPath, plat) || !isStrictAbsoluteOfficePath(rawWithin, plat)) {
    return { ok: false, status: 400, code: 'FILE_READ_INVALID_PATH', error: '必须提供合法的平台绝对路径' };
  }

  const homeRealState = await ensureHomeRealFn(home);
  if (homeRealState?.timedOut) {
    return { ok: false, status: 504, code: 'FILE_READ_TIMEOUT', error: '解析用户家目录超时，请稍后重试' };
  }
  const homeReal = homeRealState?.real || null;

  const isLexicalProtectedTarget = (rawCandidate) => {
    if (typeof rawCandidate !== 'string' || !rawCandidate) return false;
    if (isExplicitUncOrDevicePrefix(rawCandidate)) return true;
    if (hasWindowsReservedOrAds(rawCandidate)) return true;
    if (isProtectedCoreHomeFile(rawCandidate, { home, homeReal, platform: plat })) return true;
    const stripped = stripLocalWinLongPrefix(rawCandidate);
    if (stripped.isUnsafeNetworkOrDevice || isWindowsNetworkPath(stripped.path, isWin ? 'win32' : 'posix')) {
      return true;
    }
    const basePath = isWin ? stripWin32LongPrefix(stripped.path) : stripped.path;
    if (isRuntimeDirPath(basePath, { isWin })) return true;
    if (!isLocal && isRemoteSensitiveHomePathLexical(basePath, { home, homeReal })) return true;
    const homeLex = pathMod.resolve(isWin ? stripWin32LongPrefix(home) : home);
    const homeRoots = [homeLex];
    if (homeReal) {
      const hr = pathMod.resolve(isWin ? stripWin32LongPrefix(homeReal) : homeReal);
      const same = isWin ? hr.toLowerCase() === homeLex.toLowerCase() : hr === homeLex;
      if (!same) homeRoots.push(hr);
    }
    const candLex = pathMod.resolve(basePath);
    for (const root of homeRoots) {
      const lexRel = pathMod.relative(root, candLex);
      if (!pathMod.isAbsolute(lexRel) && matchProtectedHomeRel(lexRel)) {
        return true;
      }
    }
    return false;
  };

  const isTargetProtected = async (candidateRaw, candidateReal = null) => {
    const cands = [candidateRaw, candidateReal].filter((v) => typeof v === 'string' && v);
    for (const c of cands) {
      if (isLexicalProtectedTarget(c)) return true;
      if (precheckProtectedLexical(c, { home, isWin })) return true;
      if (isCuaRuntimePath(c) || isManagedBrowserProtectedPath(c, { home, platform: plat })) return true;
    }
    if (!isLocal && await isRemoteSensitiveFn(candidateRaw, candidateReal)) return true;
    if (await isProtectedHomePathFn(candidateRaw, candidateReal)) return true;
    return false;
  };

  // within 静态与真实目录门禁
  if (isLexicalProtectedTarget(rawWithin)) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '工作区范围命中受保护目录，拒绝访问' };
  }

  const withinGate = await checkWithinDirFn(rawWithin);
  if (!withinGate || !withinGate.ok) {
    if (withinGate?.code === 'TIMEOUT') {
      return { ok: false, status: 504, code: 'FILE_READ_TIMEOUT', error: '解析工作区目录超时，请稍后重试' };
    }
    if (withinGate?.status === 403) {
      return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '工作区目录受安全策略限制，拒绝访问' };
    }
    return { ok: false, status: 400, code: 'FILE_READ_INVALID_PATH', error: '工作区目录无效或不存在' };
  }

  const withinReal = isWin ? stripWin32LongPrefix(withinGate.real) : withinGate.real;
  if (await isTargetProtected(rawWithin, withinReal)) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '工作区范围命中受保护目录，拒绝访问' };
  }

  const withinStRes = await statWithin(withinReal, {
    statOf: statFn,
    timeoutMs: leftMs(),
    platform: plat,
    stuckKind: 'gate',
  });
  if (withinStRes.timedOut) {
    return { ok: false, status: 504, code: 'FILE_READ_TIMEOUT', error: '检查工作区目录超时，请稍后重试' };
  }
  if (withinStRes.error || !withinStRes.stat || !withinStRes.stat.isDirectory()) {
    return { ok: false, status: 400, code: 'FILE_READ_INVALID_PATH', error: 'within 参数必须指向有效目录' };
  }

  // ── 第 2 级：目标纯静态安全黑名单（不跟随软链、不碰磁盘，避免软链环/慢盘抢跑第 3 级） ──
  if (isLexicalProtectedTarget(rawPath)) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '该路径命中安全策略黑名单，禁止读取' };
  }

  // ── 第 3 级：统一逐段迭代展开校验 within 与终点全量复核 ──
  let trailingDirHint = hasTrailingDirIntent(rawPath, isWin);
  const pathParts = splitRawPreservingDotDot(rawPath, isWin);
  const withinRawParts = splitRawPreservingDotDot(rawWithin, isWin);
  const withinRealParts = splitRawPreservingDotDot(withinReal, isWin);

  let matchedSuffix = null;
  if (!withinRawParts.segs.includes('..')) {
    matchedSuffix = matchLeadingNoDotDotPrefix(pathParts, withinRawParts, isWin);
  }
  if (matchedSuffix === null) {
    matchedSuffix = matchLeadingNoDotDotPrefix(pathParts, withinRealParts, isWin);
  }

  let cur = matchedSuffix !== null ? withinReal : pathParts.root;
  const queue = matchedSuffix !== null ? matchedSuffix.slice() : pathParts.segs.slice();
  let hops = 0;
  let lastStat = null;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;

    if (seg === '..') {
      if (!isPathInsideWithMod(pathMod, cur, withinReal, isWin)) {
        return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
      }
      const parent = pathMod.dirname(cur);
      if (!isPathInsideWithMod(pathMod, parent, withinReal, isWin)) {
        return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
      }
      cur = parent;
      lastStat = null;
      continue;
    }

    const next = pathMod.join(cur, seg);
    const lstRes = await statWithin(next, {
      statOf: lstatFn,
      timeoutMs: leftMs(),
      platform: plat,
      stuckKind: 'gate',
    });
    if (lstRes.timedOut) {
      return { ok: false, status: 504, code: 'FILE_READ_TIMEOUT', error: '解析目标路径超时，请稍后重试' };
    }

    if (lstRes.error || !lstRes.stat) {
      const code = lstRes.error?.code;
      if (code === 'ENOTDIR') {
        if (!isPathInsideWithMod(pathMod, cur, withinReal, isWin) || !isPathInsideWithMod(pathMod, next, withinReal, isWin)) {
          return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
        }
        return { ok: false, status: 400, code: 'FILE_READ_INVALID_PATH', error: '目标路径无效' };
      }

      if (code === 'ENOENT') {
        // 先核查悬空终点是否命中受保护目录/核心凭据/保留名/ADS（优先返 403 FILE_READ_FORBIDDEN）
        if (isLexicalProtectedTarget(next)) {
          return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '目标路径命中安全策略黑名单，禁止读取' };
        }
        // 检查 cur 与 next 是否已落入非 withinReal 的独立外部分支
        const curOnTrack = isPathInsideWithMod(pathMod, cur, withinReal, isWin)
          || isPathInsideWithMod(pathMod, withinReal, cur, isWin);
        const nextOnTrack = isPathInsideWithMod(pathMod, next, withinReal, isWin)
          || isPathInsideWithMod(pathMod, withinReal, next, isWin);
        if (!curOnTrack || !nextOnTrack) {
          return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
        }

        // 以 next 为基准栈式折叠剩余 queue，每步 `..` 前后均验界
        let foldCur = next;
        for (const remSeg of queue) {
          if (!remSeg || remSeg === '.') continue;
          if (remSeg === '..') {
            if (!isPathInsideWithMod(pathMod, foldCur, withinReal, isWin)) {
              return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
            }
            const foldParent = pathMod.dirname(foldCur);
            if (!isPathInsideWithMod(pathMod, foldParent, withinReal, isWin)) {
              return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
            }
            foldCur = foldParent;
          } else {
            foldCur = pathMod.join(foldCur, remSeg);
          }
        }

        // 先做黑名单全量复核（防指向受保护目录/核心凭据/ADS/保留名的悬空软链被判 404 或越界）
        if (await isTargetProtected(foldCur, foldCur)) {
          return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '目标路径命中安全策略黑名单，禁止读取' };
        }

        if (!isPathInsideWithMod(pathMod, foldCur, withinReal, isWin)) {
          return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
        }

        return { ok: false, status: 404, code: 'FILE_READ_NOT_FOUND', error: '目标文件不存在' };
      }

      // EACCES / EPERM / ELOOP 等其余错误 fail-closed 返 403 FILE_OUTSIDE_WORKSPACE
      return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '无法安全访问目标路径，已拒绝' };
    }

    const st = lstRes.stat;
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_WITHIN_SYMLINK_HOPS) {
        return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '符号链接层级过深，已拒绝' };
      }
      const rlRes = await readlinkWithin(readlinkFn, next, leftMs());
      if (rlRes.timedOut) {
        return { ok: false, status: 504, code: 'FILE_READ_TIMEOUT', error: '解析符号链接超时，请稍后重试' };
      }
      if (rlRes.error || typeof rlRes.target !== 'string' || !rlRes.target) {
        return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '无法解析符号链接目标，已拒绝' };
      }
      const linkTarget = rlRes.target;

      // 尾跳软链目标自身带尾斜杠或 /. 时同步合并目录意图
      if (queue.length === 0 && hasTrailingDirIntent(linkTarget, isWin)) {
        trailingDirHint = true;
      }

      if (isWin) {
        if (FILES_READ_CTRL_RE.test(linkTarget)) {
          return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '符号链接目标包含非法控制字符' };
        }
        // 形态 ① 优先判定（严格限定 \\?\X:\... 或 \??\X:\...，不会误放 \\?\UNC\ 或 \\host\share）
        const m1 = /^(?:\\\\\?|\\\?\?)\\([A-Za-z]):([\\/][\s\S]*)$/.exec(linkTarget);
        if (m1) {
          const rest = m1[2] || '';
          if (rest.includes(':')) {
            return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '符号链接目标包含非法冒号或数据流' };
          }
          cur = `${m1[1]}:\\`;
          const segs = rest.split(/[\\/]+/).filter(Boolean);
          queue.unshift(...segs);
        } else if (/^(?:\\\\\?\\UNC\\|\\\?\?\\UNC\\|[\\/]{2}|\\\\\?\\|\\\?\?\\|\\\\\.\\|\\Device\\)/i.test(linkTarget)) {
          return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '禁止跟随网络共享、设备或卷路径符号链接' };
        } else {
          const m2 = /^([A-Za-z]):[\\/]([\s\S]*)$/.exec(linkTarget);
          if (m2) {
            const rest = m2[2] || '';
            if (rest.includes(':')) {
              return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '符号链接目标包含非法冒号或数据流' };
            }
            cur = `${m2[1]}:\\`;
            const segs = rest.split(/[\\/]+/).filter(Boolean);
            queue.unshift(...segs);
          } else if (/^[\\/](?![\\/])/.test(linkTarget)) {
            if (linkTarget.includes(':')) {
              return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '符号链接目标包含非法冒号或数据流' };
            }
            const dm = /^([A-Za-z]):/.exec(cur);
            if (!dm) {
              return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '无法确定符号链接所在盘符' };
            }
            cur = `${dm[1]}:\\`;
            const segs = linkTarget.slice(1).split(/[\\/]+/).filter(Boolean);
            queue.unshift(...segs);
          } else {
            // 形态 ④：常规相对路径（fail-closed 拦截一切前导分隔符、盘符相对路径 D:foo 与 ADS）
            if (/^[\\/]/.test(linkTarget)) {
              return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '符号链接目标包含非法前导路径分隔符' };
            }
            if (linkTarget.includes(':')) {
              return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '符号链接目标包含非法盘符相对路径或数据流' };
            }
            const segs = linkTarget.split(/[\\/]+/).filter(Boolean);
            queue.unshift(...segs);
          }
        }
      } else {
        // POSIX：对称拦截控制字符
        if (FILES_READ_CTRL_RE.test(linkTarget)) {
          return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '符号链接目标包含非法控制字符' };
        }
        if (linkTarget.startsWith('/')) {
          cur = '/';
          const segs = linkTarget.slice(1).split(/\/+/).filter(Boolean);
          queue.unshift(...segs);
        } else {
          const segs = linkTarget.split(/\/+/).filter(Boolean);
          queue.unshift(...segs);
        }
      }
      lastStat = null;
      continue;
    }

    // 存在且非软链
    if (queue.length > 0 && !st.isDirectory()) {
      if (!isPathInsideWithMod(pathMod, next, withinReal, isWin)) {
        return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
      }
      return { ok: false, status: 400, code: 'FILE_READ_INVALID_PATH', error: '目标路径包含非目录中间段' };
    }

    cur = next;
    lastStat = st;
  }

  // 若终点尚未取到 stat（如请求恰好指向 within 根目录），补做限时 lstat
  if (!lastStat) {
    const endRes = await statWithin(cur, {
      statOf: lstatFn,
      timeoutMs: leftMs(),
      platform: plat,
      stuckKind: 'gate',
    });
    if (endRes.timedOut) {
      return { ok: false, status: 504, code: 'FILE_READ_TIMEOUT', error: '检查目标文件超时，请稍后重试' };
    }
    if (endRes.error || !endRes.stat) {
      if (!isPathInsideWithMod(pathMod, cur, withinReal, isWin)) {
        return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
      }
      if (endRes.error?.code === 'ENOENT') {
        if (await isTargetProtected(cur, cur)) {
          return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '目标路径命中安全策略黑名单，禁止读取' };
        }
        return { ok: false, status: 404, code: 'FILE_READ_NOT_FOUND', error: '目标文件不存在' };
      }
      return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '无法安全访问目标路径，已拒绝' };
    }
    lastStat = endRes.stat;
  }

  // 展开终点安全复核：命中核心凭据/受保护目录/ADS/保留设备名优先返 403 FILE_READ_FORBIDDEN，再判越界返 403 FILE_OUTSIDE_WORKSPACE
  if (await isTargetProtected(cur, cur)) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '该文件受安全策略保护，不提供读取' };
  }
  if (!isPathInsideWithMod(pathMod, cur, withinReal, isWin)) {
    return { ok: false, status: 403, code: 'FILE_OUTSIDE_WORKSPACE', error: '目标路径超出当前工作区范围' };
  }

  // ── 第 5 级：目录与特殊文件细分 ──
  if (lastStat.isDirectory()) {
    return { ok: false, status: 400, code: 'FILE_IS_DIRECTORY', error: 'not a file' };
  }
  if (!lastStat.isFile() || trailingDirHint) {
    return { ok: false, status: 400, code: 'FILE_READ_INVALID_PATH', error: 'not a file' };
  }

  return { ok: true, real: cur };
}

// Extension → MIME for the raw byte endpoint (image/video/audio/pdf/office preview).
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  flac: 'audio/flac', aac: 'audio/aac',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

// Skip patterns — directories/files that explode the tree or just add noise.
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.cache', '__pycache__', '.venv', 'venv', '.idea', '.vscode']);
const SKIP_EXACT = new Set(['.DS_Store']);

// R08 修复(抽查第 1 条):上传附件落在 os.tmpdir()/cgui-attachments(与 upload.js/
// screenshot.js 同一个目录),而它在 $HOME 之外 —— 上传的大图 preview 被 96KiB 预算裁空后
// 只能回退到 raw 原图入口,于是真实拖进来的图刷新后永久「图片不可用」(只剩 name/path)。
// 这里只放行【这一个本服务自己写的目录】,不是整个 tmpdir;/tmp/cgui-r08-outside-* 之类
// 仍然 403。匹配用 realpath 后的 real(见下),目录里预埋的 symlink 指向外面照样被拒。
// r193:判定挪到 utils/safe-path.js 的 isInsideUploadDir:先和上传目录原写法比,不中再和它的
// 真实路径比(macOS /var → /private/var、Windows 短名),按 path.relative 比较。发送时读图
// (utils/image-attach-inline.js)另有一套先按字面判断的流程,不调用这个函数。

/**
 * Resolve+validate a user-provided path. Must be ABSOLUTE and resolve
 * (after realpath) under HOME(或本服务的上传目录 / 已知 claude 工作区)
 * — anything else is rejected. Returns the realpath on success, throws on rejection.
 */
export async function safePath(p) {
  // r243:判定交给路径门禁(按真实路径放行:家目录、上传目录、已登记工作区,含以链接为根的工作区;Windows 网络形态
  // 在任何文件系统调用之前拒绝;取真实路径限时 5 秒、按卷熔断)。原 400 / 404 / 403 文案不变,新增网络形态 403、
  // 无法解析 400、超时 504;文案都是固定常量,不回显路径。
  const g = await checkWorkspacePath(p, { mustExist: true, allowUploadDir: true });
  if (!g.ok) {
    const err = new Error(g.code === 'INVALID' ? 'absolute path required' : g.message);
    err.status = g.status;
    throw err;
  }
  // r250:电脑操控运行目录整棵子树一律拒绝(见 isCuaRuntimePath 注释)。
  if (isCuaRuntimePath(g.real)) {
    const err = new Error('该路径属于电脑操控运行目录,不提供访问');
    err.status = 403;
    throw err;
  }
  // r331b: 受管工作浏览器档案与独立内核目录整棵子树一律拒绝。
  if (isManagedBrowserProtectedPath(p) || isManagedBrowserProtectedPath(g.real)) {
    const err = new Error('该路径属于受管浏览器保护目录,不提供访问');
    err.status = 403;
    throw err;
  }
  return g.real;
}

/**
 * GET /api/files/search?cwd=<absolute-dir>&q=<query>
 * @ 引用选择器的文件搜索:返回 cwd 下匹配 q 的文件相对路径(最多 50 条)。
 * 有 git 时用 `git ls-files`(快且天然尊重 .gitignore);否则递归 readdir(限深/限量,
 * 应用 SKIP_DIRS)。全量清单按 cwd 缓存 15s,免得每敲一个字符扫一遍盘。
 */
const FILE_SEARCH_CACHE_TTL_MS = 15_000;
const FILE_SEARCH_CACHE_MAX = 32;
const _fileSearchCache = new Map(); // cacheKey -> { at, list, internalTruncated }
async function listProjectFiles(cwd, { isLocal = true } = {}) {
  const cacheKey = `${isLocal ? 'L' : 'R'}:${cwd}`;
  const now = Date.now();
  const c = _fileSearchCache.get(cacheKey);
  if (c && now - c.at < FILE_SEARCH_CACHE_TTL_MS) {
    // LRU 命中保鲜
    _fileSearchCache.delete(cacheKey);
    _fileSearchCache.set(cacheKey, c);
    return { files: c.list, truncated: Boolean(c.internalTruncated) };
  }
  if (c) _fileSearchCache.delete(cacheKey);
  const homeRealState = await ensureFilesHomeRealCached();
  const homeReal = homeRealState.real || null;
  let list = null;
  let internalTruncated = false;
  // r249a:未信任的工作区不跑 git ls-files(会执行仓库配置里的 fsmonitor),直接走目录遍历。
  if (await isWorkspaceTrusted(cwd)) {
    try {
      const { stdout } = await gitIn(cwd, ['ls-files', '--cached', '--others', '--exclude-standard'], { timeout: 8000, maxBuffer: 16 * 1024 * 1024 });
      list = String(stdout).split('\n').map((s) => s.trim()).filter(Boolean);
    } catch { /* 非 git 项目或超大仓触发 maxBuffer 走递归 */ }
  }
  if (!list) {
    list = [];
    const walk = async (dir, rel, depth) => {
      if (depth > 6 || list.length >= 5000) {
        internalTruncated = true;
        return;
      }
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (list.length >= 5000) {
          internalTruncated = true;
          return;
        }
        if (SKIP_EXACT.has(e.name)) continue;
        const full = join(dir, e.name);
        if (!isLocal) {
          if (isRemoteSensitiveHomePathLexical(full, { home: HOME, homeReal })) continue;
          if (e.isSymbolicLink() && await isRemoteSensitiveHomePath(full, null, { home: HOME })) continue;
        }
        if (e.isDirectory() && (SKIP_DIRS.has(e.name) || e.name.startsWith('.'))) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (depth + 1 > 6) {
            internalTruncated = true;
            continue;
          }
          await walk(full, r, depth + 1);
        } else {
          list.push(r);
        }
      }
    };
    await walk(cwd, '', 0);
  }
  // 统一过滤：非本机彻底隐藏四大敏感目录及指向它们的符号链接；本机同步过滤受保护凭据文件（含指向受保护凭据文件的符号链接）
  const filtered = [];
  for (const relPath of list) {
    const full = join(cwd, relPath);
    if (!isLocal && isRemoteSensitiveHomePathLexical(full, { home: HOME, homeReal })) continue;
    if (isProtectedCoreHomeFile(full, { home: HOME, homeReal }) || precheckProtectedLexical(full, { home: HOME })) {
      continue;
    }
    // 对符号链接做定向 lstat + realpath 复检，防止经软链绕过敏感目录（非本机）或受保护凭据文件（本机）过滤
    const lst = await lstat(full).catch(() => null);
    if (lst?.isSymbolicLink()) {
      if (!isLocal && await isRemoteSensitiveHomePath(full, null, { home: HOME })) continue;
      const targetReal = await realpathWithinLimit(realpathNative, full, PATH_GATE_TIMEOUT_MS);
      if (targetReal === REALPATH_TIMED_OUT) continue;
      if (typeof targetReal === 'string' && targetReal) {
        if (
          isProtectedCoreHomeFile(targetReal, { home: HOME, homeReal })
          || precheckProtectedLexical(targetReal, { home: HOME })
        ) {
          continue;
        }
      }
    }
    filtered.push(relPath);
  }
  const writeAt = Date.now();
  // 写入前清理过期项并执行 32 项 LRU 上限，防长驻内存缓慢增长
  for (const [k, entry] of _fileSearchCache.entries()) {
    if (!entry || writeAt - entry.at >= FILE_SEARCH_CACHE_TTL_MS) {
      _fileSearchCache.delete(k);
    }
  }
  if (_fileSearchCache.has(cacheKey)) _fileSearchCache.delete(cacheKey);
  while (_fileSearchCache.size >= FILE_SEARCH_CACHE_MAX) {
    const oldestKey = _fileSearchCache.keys().next().value;
    if (oldestKey === undefined) break;
    _fileSearchCache.delete(oldestKey);
  }
  _fileSearchCache.set(cacheKey, { at: writeAt, list: filtered, internalTruncated });
  return { files: filtered, truncated: internalTruncated };
}
router.get('/files/search', async (req, res) => {
  try {
    const isLocal = isLocalReq(req);
    if (!isLocal && typeof req.query.cwd === 'string' && await isRemoteSensitiveHomePath(req.query.cwd, null, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'GET /api/files/search (sensitive dir)');
    }
    const lexBlocked = precheckProtectedLexical(req.query.cwd);
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ error: lexBlocked.error });
    }
    const cwd = await safePath(req.query.cwd);
    if (!isLocal && await isRemoteSensitiveHomePath(req.query.cwd, cwd, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'GET /api/files/search (sensitive dir)');
    }
    if (isManagedBrowserProtectedPath(cwd)) {
      return res.status(403).json({ error: '访问拒绝：受管浏览器隔离目录禁止经通用文件接口读写' });
    }
    const q = String(req.query.q || '').toLowerCase();
    const { files: all, truncated: internalTruncated } = await listProjectFiles(cwd, { isLocal });
    const matched = q ? all.filter((p) => p.toLowerCase().includes(q)) : all;
    const rawLimit = req.query.limit;
    const hasValidLimit = typeof rawLimit === 'string' && /^[1-9]\d*$/.test(rawLimit);
    if (!hasValidLimit) {
      return res.json({ files: matched.slice(0, 50) });
    }
    const cap = Math.min(10000, Number(rawLimit));
    const hits = matched.slice(0, cap);
    res.json({
      files: hits,
      truncated: Boolean(internalTruncated || matched.length > cap),
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * GET /api/files/list?path=<absolute-dir>
 * Returns immediate-children entries with stat info. Directories first,
 * then files alphabetically. Skip-list applied.
 */
router.get('/files/list', async (req, res) => {
  try {
    const isLocal = isLocalReq(req);
    if (!isLocal && typeof req.query.path === 'string' && await isRemoteSensitiveHomePath(req.query.path, null, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'GET /api/files/list (sensitive dir)');
    }
    const lexBlocked = precheckProtectedLexical(req.query.path);
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ error: lexBlocked.error });
    }
    const real = await safePath(req.query.path);
    if (!isLocal && await isRemoteSensitiveHomePath(req.query.path, real, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'GET /api/files/list (sensitive dir)');
    }
    const st = await stat(real);
    if (!st.isDirectory()) return res.status(400).json({ error: 'not a directory' });

    const homeRealState = isLocal ? { real: null } : await ensureFilesHomeRealCached();
    const homeReal = homeRealState.real || null;
    // all=1 → 显示隐藏文件(所有 . 开头项 + node_modules/dist 等 SKIP_DIRS 也列出);.DS_Store 纯噪音永远跳。
    const showAll = req.query.all === '1';
    const raw = await readdir(real, { withFileTypes: true });
    const entries = [];
    for (const e of raw) {
      if (SKIP_EXACT.has(e.name)) continue;
      const full = join(real, e.name);
      if (!isLocal) {
        if (isRemoteSensitiveHomePathLexical(full, { home: HOME, homeReal })) continue;
        if (e.isSymbolicLink() && await isRemoteSensitiveHomePath(full, null, { home: HOME })) continue;
      }
      if (!showAll && (e.name.startsWith('.') || (e.isDirectory() && SKIP_DIRS.has(e.name)))) continue;
      let s;
      try {
        // r243:子项是链接时,Windows 上目标是网络共享形态就不跟随(stat 会连到路径里的主机),按链接项返回;
        // 其余照旧 stat 取类型与大小(只取元数据,打开该子项仍过门禁)。
        // readlink 失败时(Windows 上 readdir 把所有重解析点都报成链接,OneDrive 按需文件、去重文件等读不出目标)同样不跟随、
        // 不丢弃,按 lstat 结果返回链接项(r243 审计后定案第 3 条)。isDir 取 lstat 的 isDirectory():真链接的 lstat 报链接、为 false;
        // 读不出目标的重解析点(OneDrive 只在云端的文件夹等)lstat 照实报目录,界面上能点进去(复审后定案第 3 条)。
        if (e.isSymbolicLink()) {
          const target = await readlink(full).catch(() => null);
          if (target === null || !shouldFollowListedLink(target, platform())) {
            const ls = await lstat(full);
            entries.push({ name: e.name, path: full, isDir: ls.isDirectory(), isLink: true, size: ls.size, mtimeMs: ls.mtimeMs });
            continue;
          }
        }
        s = await stat(full);
      } catch { continue; }
      entries.push({
        name: e.name,
        path: full,
        isDir: s.isDirectory(),
        size: s.size,
        mtimeMs: s.mtimeMs,
      });
    }
    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    res.json({ path: real, entries });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * GET / HEAD /api/files/read?path=<absolute-file>[&raw=1]
 * Returns up to 256KB of the file as utf-8, plus stat metadata. Binary
 * detection (NUL byte in first 4KB) → returns { binary: true } without body.
 * raw=1 supports HTTP Range (206/416), ETag/Last-Modified/If-Range, HEAD short-circuit,
 * anti-TOCTOU handle open, 4 full / 8 range concurrency limits, and 15s idle timeout.
 */
async function handleFilesRead(req, res) {
  try {
    await ensureHomeRealCached();
    const rawQueryPath = req.query.path;
    const hasWithin = Object.prototype.hasOwnProperty.call(req.query, 'within');
    const isLocal = isLocalReq(req);
    let real;

    if (hasWithin) {
      const withinRes = await resolveFilesReadWithWithin(rawQueryPath, req.query.within, { isLocal });
      if (!withinRes.ok) {
        return sendFileReadError(req, res, withinRes.status, withinRes.code, withinRes.error);
      }
      real = withinRes.real;
    } else {
      if (!isLocal && typeof rawQueryPath === 'string' && await isRemoteSensitiveHomePath(rawQueryPath, null, { home: HOME })) {
        res.setHeader('X-CGUI-Error-Code', 'FILE_READ_FORBIDDEN');
        return sendSensitiveLocalOnly(req, res, 'GET /api/files/read (sensitive dir)');
      }
      // 异步预热 $HOME 真实路径缓存（覆盖软链 $HOME、macOS /var↔/private/var、Windows 短名）；
      // 瞬态超时 fail-closed 返 504，防止软链 $HOME 在超时窗口漏检核心凭据。
      const homeRealState = await ensureFilesHomeRealCached();
      if (homeRealState.timedOut) {
        return sendFileReadError(req, res, 504, 'FILE_READ_TIMEOUT', '解析用户家目录超时，请稍后重试');
      }
      if (typeof rawQueryPath === 'string') {
        let prePath = rawQueryPath;
        let canPrecheck = true;
        if (process.platform === 'win32') {
          const strippedPre = stripLocalWinLongPrefix(rawQueryPath);
          if (strippedPre.isUnsafeNetworkOrDevice) canPrecheck = false;
          else prePath = strippedPre.path;
        } else {
          prePath = rawQueryPath.replace(/^\/+/, '/');
        }
        if (
          canPrecheck
          && isStrictAbsoluteOfficePath(prePath)
          && isProtectedCoreHomeFile(prePath)
        ) {
          return sendFileReadError(req, res, 403, 'FILE_READ_FORBIDDEN', '该文件含敏感凭据,不提供预览');
        }
      }
      const lexBlocked = precheckProtectedLexical(rawQueryPath);
      if (lexBlocked) {
        return sendFileReadError(req, res, lexBlocked.status, lexBlocked.code, lexBlocked.error);
      }
      real = await safePath(rawQueryPath);
      if (!isLocal && await isRemoteSensitiveHomePath(rawQueryPath, real, { home: HOME })) {
        res.setHeader('X-CGUI-Error-Code', 'FILE_READ_FORBIDDEN');
        return sendSensitiveLocalOnly(req, res, 'GET /api/files/read (sensitive dir)');
      }
      // 凭据/鉴权配置不经通用读端点吐明文:write/delete 早有 PROTECTED_WRITE_RELPATHS 拦,read
      // 之前没有 → authed 客户端/文件树预览能读出 .credentials.json(OAuth token)、network.json
      // (passwordHash)、custom-providers.json(明文 apiKey)。这些各有专用端点,通用读一律 403；
      // 按 §1.6 严格仅拦截核心凭据集合 + 受保护家目录（.ssh/.gnupg/.aws/cu-runtime），
      // 不拦截工作区内的 .env / secrets.yaml / *.key 等普通项目文件。
      if (
        PROTECTED_WRITE_RELPATHS.has(relative(HOME, real))
        || isProtectedCoreHomeFile(real)
        || await isProtectedHomePath(rawQueryPath, real)
      ) {
        return sendFileReadError(req, res, 403, 'FILE_READ_FORBIDDEN', '该文件含敏感凭据,不提供预览');
      }
    }

    // raw=1 → stream the actual bytes (images/video/audio/pdf/office preview), not JSON.
    if (req.query.raw === '1') {
      const opened = await openRegularFileHandle(real);
      if (!opened.ok) {
        if (opened.kind === 'forbidden') {
          return sendFileReadError(req, res, 403, 'FILE_READ_FORBIDDEN', '该路径受安全策略保护，禁止读取');
        }
        if (opened.kind === 'not_found') {
          return sendFileReadError(req, res, 404, 'FILE_READ_NOT_FOUND', '目标文件不存在');
        }
        if (opened.kind === 'not_regular') {
          if (hasWithin) {
            const stCheck = await stat(real).catch(() => null);
            if (stCheck?.isDirectory()) {
              return sendFileReadError(req, res, 400, 'FILE_IS_DIRECTORY', 'not a file');
            }
          }
          return sendFileReadError(req, res, 400, 'FILE_READ_INVALID_PATH', 'not a file');
        }
        return sendFileReadError(req, res, 500, 'FILE_READ_FAILED', '读取失败');
      }

      const { fh, stat: stBig } = opened;
      const totalSize = Number(stBig.size);
      const validators = buildFileValidators(stBig);
      const e = extname(real).slice(1).toLowerCase();
      const contentType = MIME[e] || 'application/octet-stream';
      const secHeaders = rawResponseSecurityHeaders(contentType);

      const applyCommonHeaders = () => {
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        // 本机直连维持 no-cache（保 r330 锁定断言），非本机远程下发 private 协商缓存并清除全局 Pragma
        res.setHeader('Cache-Control', isLocal ? 'no-cache' : 'private, max-age=0, must-revalidate');
        if (!isLocal) {
          res.removeHeader('Pragma');
        }
        res.setHeader('ETag', validators.etag);
        res.setHeader('Last-Modified', validators.lastModified);
        for (const [name, value] of Object.entries(secHeaders)) {
          res.setHeader(name, value);
        }
      };

      // If-Range 条件匹配：不匹配或弱 ETag 时忽略 Range，回退 200 全量并归入普通并发桶
      const hasRangeHeader = req.headers.range !== undefined;
      const ifRangeOk = !hasRangeHeader || matchesIfRange(req.headers['if-range'], validators);
      const rangeRes = hasRangeHeader
        ? (ifRangeOk ? parseByteRange(req.headers.range, totalSize) : { kind: 'ignore' })
        : { kind: 'none' };

      if (rangeRes.kind === 'unsatisfiable') {
        try {
          res.setHeader('Content-Range', `bytes */${totalSize}`);
          res.setHeader('Accept-Ranges', 'bytes');
          return sendFileReadError(req, res, 416, 'FILE_RANGE_NOT_SATISFIABLE', '请求的字节范围超出文件大小');
        } finally {
          await fh.close().catch(() => {});
        }
      }

      const isPartial = rangeRes.kind === 'partial';
      const expectedBytes = isPartial ? rangeRes.length : totalSize;

      // r398 M4: 非分片请求执行 RFC 9110 If-None-Match 弱比较 304 短路（不占并发桶）
      if (!isPartial && matchesIfNoneMatch(req.headers['if-none-match'], validators.etag)) {
        try {
          applyCommonHeaders();
          return res.status(304).end();
        } finally {
          await fh.close().catch(() => {});
        }
      }

      // HEAD 短路：不创建流、不占任何并发桶，严格 try/finally 释放句柄
      if (req.method === 'HEAD') {
        try {
          applyCommonHeaders();
          res.setHeader('Content-Length', expectedBytes);
          if (isPartial) {
            res.setHeader('Content-Range', `bytes ${rangeRes.start}-${rangeRes.end}/${totalSize}`);
            return res.status(206).end();
          }
          return res.status(200).end();
        } finally {
          await fh.close().catch(() => {});
        }
      }

      // 并发槽位分桶：合法单区间 206 -> 8 槽位分片桶；无 Range / 多区间 / 畸形 / If-Range 不匹配回退 200 -> 4 槽位普通桶
      const bucket = isPartial ? activeRangeReads : activeRawReads;
      const maxParallel = isPartial ? MAX_PARALLEL_RANGE_READS : MAX_PARALLEL_RAW_READS;
      if (bucket.size >= maxParallel) {
        try {
          return sendFileReadError(req, res, 429, 'FILE_READ_BUSY', '并发文件读取已达上限，请稍后重试');
        } finally {
          await fh.close().catch(() => {});
        }
      }

      // 0 字节 200 全量快路径：直接收尾释放句柄，不建流
      if (!isPartial && totalSize === 0) {
        try {
          applyCommonHeaders();
          res.setHeader('Content-Length', 0);
          return res.status(200).end();
        } finally {
          await fh.close().catch(() => {});
        }
      }

      const ticket = Symbol(isPartial ? 'range-read' : 'raw-read');
      bucket.add(ticket);
      let idleTimer = null;
      let released = false;
      let stream = null;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(idleTimer);
        bucket.delete(ticket);
      };

      const streamOpts = isPartial
        ? { start: rangeRes.start, end: rangeRes.end, autoClose: true }
        : { start: 0, end: totalSize - 1, autoClose: true };

      try {
        stream = fh.createReadStream(streamOpts);
      } catch {
        release();
        await fh.close().catch(() => {});
        return res.status(500).json({ ok: false, code: 'FILE_READ_FAILED', error: '读取失败' });
      }

      const onIdle = () => {
        if (res.headersSent) res.destroy();
        else res.status(504).json({ ok: false, code: 'FILE_READ_TIMEOUT', error: '读取超时' });
        stream.destroy();
        release();
      };
      idleTimer = setTimeout(onIdle, RAW_READ_IDLE_MS);

      let sentBytes = 0;
      res.on('close', () => {
        stream.destroy();
        release();
      });
      res.on('finish', release);

      stream.on('data', (chunk) => {
        sentBytes += chunk.length;
        if (idleTimer) idleTimer.refresh();
      });
      stream.on('error', () => {
        if (res.headersSent) res.destroy();
        else res.status(500).json({ ok: false, code: 'FILE_READ_FAILED', error: '读取失败' });
        release();
      });
      stream.on('end', () => {
        // 读取过程中文件被缩短导致短读：立即中止连接，不交付残缺 200/206；
        // 正常结束不提前释放槽位，统一由 res.on('finish') / res.on('close') 回收。
        if (sentBytes !== expectedBytes) {
          res.destroy();
          release();
        }
      });

      res.status(isPartial ? 206 : 200);
      applyCommonHeaders();
      res.setHeader('Content-Length', expectedBytes);
      if (isPartial) {
        res.setHeader('Content-Range', `bytes ${rangeRes.start}-${rangeRes.end}/${totalSize}`);
      }
      return stream.pipe(res);
    }

    const st = await stat(real);
    if (st.isDirectory()) {
      return sendFileReadError(
        req,
        res,
        400,
        hasWithin ? 'FILE_IS_DIRECTORY' : 'FILE_READ_INVALID_PATH',
        'not a file',
      );
    }

    if (req.method === 'HEAD') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(200).end();
    }

    if (st.size === 0) {
      return res.json({ path: real, size: 0, content: '', truncated: false, binary: false });
    }

    // Read first preview cap; sniff for binary by NUL byte.
    // r347: 本地 .html/.htm 沙箱预览放宽至 1 MiB，避免 512 KiB+ 内联 SVG 在注释中段被腰斩为半截伪小图。
    const previewCap = /\.html?$/i.test(real) ? (1024 * 1024) : MAX_PREVIEW_BYTES;
    const buf = Buffer.alloc(Math.min(st.size, previewCap));
    const fd = await (await import('node:fs/promises')).open(real, 'r');
    let bytesRead = 0;
    try {
      const r = await fd.read(buf, 0, buf.length, 0);
      bytesRead = r.bytesRead;
    } finally {
      await fd.close();
    }
    const head = buf.subarray(0, Math.min(bytesRead, 4096));
    const isBinary = head.includes(0);
    if (isBinary) {
      return res.json({ path: real, size: st.size, binary: true, truncated: bytesRead < st.size });
    }
    const content = buf.subarray(0, bytesRead).toString('utf-8');
    res.json({
      path: real,
      size: st.size,
      content,
      truncated: bytesRead < st.size,
      binary: false,
    });
  } catch (err) {
    const status = err.status || 500;
    sendFileReadError(req, res, status, fileReadErrorCode(status), err.message);
  }
}
router.get('/files/read', handleFilesRead);
router.head('/files/read', handleFilesRead);

// ── r343: 聊天内联媒体安全只读流式接口（GET / HEAD /api/files/inline-media）─────

function sendInlineMediaError(req, res, status, code, error, extraHeaders = null) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-CGUI-Error-Code', code);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  if (req.method === 'HEAD') {
    return res.status(status).end();
  }
  return res.status(status).json({ ok: false, code, error });
}

/**
 * r343: 与 r339 同源的逐段迭代软链展开原语，针对单一已验证允许根 `{ raw, real }` 展开 `rawPath`。
 * 返回：
 *   - `{ status: 'found', real, stat, trailingDirHint }`
 *   - `{ status: 'enoent', resolvedTarget, trailingDirHint }`（严格确认落于 `root.real` 之内）
 *   - `{ status: 'outside' }`（越界、软链逃逸、经外部目录折回、超跳上限、EACCES/ELOOP 等）
 *   - `{ status: 'forbidden', reason }`（软链目标含控制符/非法前缀/保留名/ADS/编码分隔符）
 *   - `{ status: 'invalid', reason }`（允许根内非目录中间段 ENOTDIR）
 *   - `{ status: 'timeout' }`
 */
export async function resolvePathWithinStrict(rawPath, root, options = {}) {
  const plat = options.platform || process.platform;
  const isWin = plat === 'win32';
  const pathMod = isWin ? win32 : posix;
  const maxHops = Number.isFinite(options.maxHops) && options.maxHops > 0 ? options.maxHops : MAX_WITHIN_SYMLINK_HOPS;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : PATH_GATE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const leftMs = () => Math.max(0, deadline - Date.now());
  const lstatFn = options.lstatFn || lstat;
  const readlinkFn = options.readlinkFn || readlink;
  const realpathOutcomeFn = options.realpathOutcomeFn || null;

  const rootReal = isWin ? stripWin32LongPrefix(root.real) : root.real;
  const rootRaw = isWin ? stripWin32LongPrefix(root.raw || root.real) : (root.raw || root.real);
  const inside = (child, parent) => isInsideDirStrict(pathMod, child, parent);
  const onTrack = (p) => inside(p, rootReal) || inside(rootReal, p);

  let trailingDirHint = hasTrailingDirIntent(rawPath, isWin);
  const pathParts = splitRawPreservingDotDot(rawPath, isWin);
  const rootRawParts = splitRawPreservingDotDot(rootRaw, isWin);
  const rootRealParts = splitRawPreservingDotDot(rootReal, isWin);

  let matchedSuffix = null;
  if (!rootRawParts.segs.includes('..')) {
    matchedSuffix = matchLeadingNoDotDotPrefix(pathParts, rootRawParts, isWin);
  }
  if (matchedSuffix === null) {
    matchedSuffix = matchLeadingNoDotDotPrefix(pathParts, rootRealParts, isWin);
  }

  let cur = matchedSuffix !== null ? rootReal : pathParts.root;
  const queue = matchedSuffix !== null ? matchedSuffix.slice() : pathParts.segs.slice();
  let hops = 0;
  let lastStat = null;
  const hopsVisited = [];

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;

    if (seg === '..') {
      if (!inside(cur, rootReal)) return { status: 'outside', hopsVisited };
      const parent = pathMod.dirname(cur);
      if (!inside(parent, rootReal)) return { status: 'outside', hopsVisited };
      cur = parent;
      lastStat = null;
      continue;
    }

    const next = pathMod.join(cur, seg);
    const lstRes = await statWithin(next, {
      statOf: lstatFn,
      timeoutMs: leftMs(),
      platform: plat,
      stuckKind: 'gate',
    });
    if (lstRes.timedOut) return { status: 'timeout', hopsVisited };

    if (lstRes.error || !lstRes.stat) {
      const errCode = lstRes.error?.code;
      if (errCode === 'ENOTDIR') {
        if (!inside(cur, rootReal) || !inside(next, rootReal)) return { status: 'outside', hopsVisited };
        return { status: 'invalid', reason: 'not-dir', resolvedReal: cur, hopsVisited };
      }
      if (errCode === 'ENOENT') {
        if (!onTrack(cur) || !onTrack(next)) return { status: 'outside', hopsVisited };
        let foldCur = next;
        for (const remSeg of queue) {
          if (!remSeg || remSeg === '.') continue;
          if (remSeg === '..') {
            if (!inside(foldCur, rootReal)) return { status: 'outside', hopsVisited };
            const foldParent = pathMod.dirname(foldCur);
            if (!inside(foldParent, rootReal)) return { status: 'outside', hopsVisited };
            foldCur = foldParent;
          } else {
            foldCur = pathMod.join(foldCur, remSeg);
          }
        }
        if (!inside(foldCur, rootReal)) return { status: 'outside', resolvedTarget: foldCur, hopsVisited };
        return { status: 'enoent', resolvedTarget: foldCur, trailingDirHint, hopsVisited };
      }
      return { status: 'outside', hopsVisited };
    }

    const st = lstRes.stat;
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > maxHops) return { status: 'outside', hopsVisited };
      hopsVisited.push(next);
      const rlRes = await readlinkWithin(readlinkFn, next, leftMs());
      if (rlRes.timedOut) return { status: 'timeout', hopsVisited };
      if (rlRes.error || typeof rlRes.target !== 'string' || !rlRes.target) {
        return { status: 'outside', hopsVisited };
      }
      const linkTarget = rlRes.target;
      if (queue.length === 0 && hasTrailingDirIntent(linkTarget, isWin)) {
        trailingDirHint = true;
      }
      if (hasInlineMediaControlChars(linkTarget)) {
        return { status: 'forbidden', reason: 'symlink-ctrl', hopsVisited };
      }
      if (hasEncodedPathSeparator(linkTarget)) {
        return { status: 'forbidden', reason: 'symlink-encoded-sep', hopsVisited };
      }

      if (isWin) {
        // Win32 readlink 4 形态白名单（盘符后严禁 `:`，并做保留名检查）
        const m1 = /^(?:\\\\\?|\\\?\?)\\([A-Za-z]):([\\/][\s\S]*)$/.exec(linkTarget);
        if (m1) {
          const rest = m1[2] || '';
          if (rest.includes(':') || hasReservedWindowsDeviceName(`${m1[1]}:${rest}`)) {
            return { status: 'forbidden', reason: 'symlink-win-illegal', hopsVisited };
          }
          const targetFull = `${m1[1]}:${rest}`;
          hopsVisited.push(pathMod.resolve(targetFull));
          cur = `${m1[1]}:\\`;
          queue.unshift(...rest.split(/[\\/]+/).filter(Boolean));
        } else if (/^(?:\\\\\?\\UNC\\|\\\?\?\\UNC\\|[/\\]{2}|\\\\\?\\|\\\?\?\\|\\\\\.\\|[/\\]\?\?[/\\]|[/\\]device[/\\])/i.test(linkTarget)) {
          return { status: 'forbidden', reason: 'symlink-network-or-device', hopsVisited };
        } else {
          const m2 = /^([A-Za-z]):[\\/]([\s\S]*)$/.exec(linkTarget);
          if (m2) {
            const rest = m2[2] || '';
            if (rest.includes(':') || hasReservedWindowsDeviceName(`${m2[1]}:${rest}`)) {
              return { status: 'forbidden', reason: 'symlink-win-illegal', hopsVisited };
            }
            hopsVisited.push(pathMod.resolve(linkTarget));
            cur = `${m2[1]}:\\`;
            queue.unshift(...rest.split(/[\\/]+/).filter(Boolean));
          } else if (/^[\\/](?![\\/])/.test(linkTarget)) {
            if (linkTarget.includes(':') || hasReservedWindowsDeviceName(linkTarget)) {
              return { status: 'forbidden', reason: 'symlink-win-illegal', hopsVisited };
            }
            const dm = /^([A-Za-z]):/.exec(cur);
            if (!dm) return { status: 'forbidden', reason: 'symlink-no-drive', hopsVisited };
            hopsVisited.push(pathMod.resolve(`${dm[1]}:${linkTarget}`));
            cur = `${dm[1]}:\\`;
            queue.unshift(...linkTarget.slice(1).split(/[\\/]+/).filter(Boolean));
          } else {
            if (/^[\\/]/.test(linkTarget) || linkTarget.includes(':') || hasReservedWindowsDeviceName(linkTarget)) {
              return { status: 'forbidden', reason: 'symlink-win-illegal', hopsVisited };
            }
            hopsVisited.push(pathMod.resolve(cur, linkTarget));
            queue.unshift(...linkTarget.split(/[\\/]+/).filter(Boolean));
          }
        }
      } else {
        if (hasUnsafeDoubleSlashOrDevicePrefix(linkTarget) || hasReservedWindowsDeviceName(linkTarget) || hasDisallowedAdsOrColon(linkTarget, plat)) {
          return { status: 'forbidden', reason: 'symlink-posix-illegal', hopsVisited };
        }
        if (linkTarget.startsWith('/')) {
          hopsVisited.push(pathMod.resolve(linkTarget));
          cur = '/';
          queue.unshift(...linkTarget.slice(1).split(/\/+/).filter(Boolean));
        } else {
          hopsVisited.push(pathMod.resolve(cur, linkTarget));
          queue.unshift(...linkTarget.split(/\/+/).filter(Boolean));
        }
      }
      lastStat = null;
      continue;
    }

    // Windows 8.3 短路径规范长名还原（非软链目录段经异步限时 realpath 消除短名差异）
    let resolvedNext = next;
    if (isWin && st.isDirectory() && realpathOutcomeFn) {
      const rpRes = await realpathOutcomeFn(next, { timeoutMs: leftMs(), platform: plat, stuckKind: 'gate' });
      if (rpRes?.timedOut) return { status: 'timeout', hopsVisited };
      if (typeof rpRes?.real === 'string' && rpRes.real) {
        resolvedNext = stripWin32LongPrefix(rpRes.real);
      }
    }

    // 实体目录/文件若既不在 rootReal 内也不是 rootReal 祖先，则已跳出轨道（杜绝经外部目录再折回工作区）
    if (!onTrack(resolvedNext)) {
      return { status: 'outside', resolvedReal: resolvedNext, hopsVisited };
    }
    if (queue.length > 0 && !st.isDirectory()) {
      if (!inside(resolvedNext, rootReal)) return { status: 'outside', resolvedReal: resolvedNext, hopsVisited };
      return { status: 'invalid', reason: 'not-dir', resolvedReal: resolvedNext, hopsVisited };
    }
    cur = resolvedNext;
    lastStat = st;
  }

  if (!lastStat) {
    const endRes = await statWithin(cur, {
      statOf: lstatFn,
      timeoutMs: leftMs(),
      platform: plat,
      stuckKind: 'gate',
    });
    if (endRes.timedOut) return { status: 'timeout', hopsVisited };
    if (endRes.error || !endRes.stat) {
      if (!inside(cur, rootReal)) return { status: 'outside', resolvedTarget: cur, hopsVisited };
      if (endRes.error?.code === 'ENOENT') {
        return { status: 'enoent', resolvedTarget: cur, trailingDirHint, hopsVisited };
      }
      return { status: 'outside', resolvedTarget: cur, hopsVisited };
    }
    lastStat = endRes.stat;
  }

  if (!inside(cur, rootReal)) return { status: 'outside', resolvedReal: cur, hopsVisited };
  return { status: 'found', real: cur, resolvedReal: cur, stat: lastStat, trailingDirHint, hopsVisited };
}

/**
 * r361b: 解析软链目标并推进 (cur, queue) 的跨平台公共步骤。
 */
function applySymlinkTargetToWalker(linkTarget, cur, queue, { isWin, plat, pathMod }) {
  if (hasInlineMediaControlChars(linkTarget)) {
    return { ok: false, reason: 'symlink-ctrl' };
  }
  if (hasEncodedPathSeparator(linkTarget)) {
    return { ok: false, reason: 'symlink-encoded-sep' };
  }
  if (isWin) {
    const m1 = /^(?:\\\\\?|\\\?\?)\\([A-Za-z]):([\\/][\s\S]*)$/.exec(linkTarget);
    if (m1) {
      const rest = m1[2] || '';
      if (rest.includes(':') || hasReservedWindowsDeviceName(`${m1[1]}:${rest}`)) {
        return { ok: false, reason: 'symlink-win-illegal' };
      }
      const nextCur = `${m1[1]}:\\`;
      const added = rest.split(/[\\/]+/).filter(Boolean);
      queue.unshift(...added);
      return { ok: true, cur: nextCur, targetFull: pathMod.resolve(`${m1[1]}:${rest}`) };
    }
    if (/^(?:\\\\\?\\UNC\\|\\\?\?\\UNC\\|[/\\]{2}|\\\\\?\\|\\\?\?\\|\\\\\.\\|[/\\]\?\?[/\\]|[/\\]device[/\\])/i.test(linkTarget)) {
      return { ok: false, reason: 'symlink-network-or-device' };
    }
    const m2 = /^([A-Za-z]):[\\/]([\s\S]*)$/.exec(linkTarget);
    if (m2) {
      const rest = m2[2] || '';
      if (rest.includes(':') || hasReservedWindowsDeviceName(`${m2[1]}:${rest}`)) {
        return { ok: false, reason: 'symlink-win-illegal' };
      }
      const nextCur = `${m2[1]}:\\`;
      const added = rest.split(/[\\/]+/).filter(Boolean);
      queue.unshift(...added);
      return { ok: true, cur: nextCur, targetFull: pathMod.resolve(linkTarget) };
    }
    if (/^[\\/](?![\\/])/.test(linkTarget)) {
      if (linkTarget.includes(':') || hasReservedWindowsDeviceName(linkTarget)) {
        return { ok: false, reason: 'symlink-win-illegal' };
      }
      const dm = /^([A-Za-z]):/.exec(cur);
      if (!dm) return { ok: false, reason: 'symlink-no-drive' };
      const nextCur = `${dm[1]}:\\`;
      const added = linkTarget.slice(1).split(/[\\/]+/).filter(Boolean);
      queue.unshift(...added);
      return { ok: true, cur: nextCur, targetFull: pathMod.resolve(`${dm[1]}:${linkTarget}`) };
    }
    if (/^[\\/]/.test(linkTarget) || linkTarget.includes(':') || hasReservedWindowsDeviceName(linkTarget)) {
      return { ok: false, reason: 'symlink-win-illegal' };
    }
    const added = linkTarget.split(/[\\/]+/).filter(Boolean);
    queue.unshift(...added);
    return { ok: true, cur, targetFull: pathMod.resolve(cur, linkTarget) };
  }
  if (hasUnsafeDoubleSlashOrDevicePrefix(linkTarget) || hasReservedWindowsDeviceName(linkTarget) || hasDisallowedAdsOrColon(linkTarget, plat)) {
    return { ok: false, reason: 'symlink-posix-illegal' };
  }
  if (linkTarget.startsWith('/')) {
    const added = linkTarget.slice(1).split(/\/+/).filter(Boolean);
    queue.unshift(...added);
    return { ok: true, cur: '/', targetFull: pathMod.resolve(linkTarget) };
  }
  const added = linkTarget.split(/\/+/).filter(Boolean);
  queue.unshift(...added);
  return { ok: true, cur, targetFull: pathMod.resolve(cur, linkTarget) };
}

/**
 * r361b: 公网受限模式阶段 1 逐段展开敏感路径复核（6 类敏感目录全变形：绝对路径、双根 homeReal、
 * Windows 8.3 短名、软链中间跳点与悬空终值、ENOENT/ENOTDIR 无条件拼接剩余段词法折叠）。
 */
async function checkRemoteSensitiveStepwise(rawTarget, {
  home,
  homeReal,
  platform: plat,
  timeoutMs,
  lstatFn,
  readlinkFn,
  realpathOutcomeFn,
}) {
  const isWin = plat === 'win32';
  const pathMod = isWin ? win32 : posix;
  const deadline = Date.now() + timeoutMs;
  const leftMs = () => Math.max(0, deadline - Date.now());
  const isSensitive = (p) => (
    typeof p === 'string' && p.length > 0
    && isProtectedInlineMediaPath(p, { home, homeReal, platform: plat })
  );
  const foldAndCheck = (baseCur, remQueue) => {
    if (isSensitive(baseCur)) return true;
    let foldCur = baseCur;
    for (let i = 0; i < remQueue.length; i += 1) {
      const s = remQueue[i];
      if (!s || s === '.') continue;
      if (s === '..') {
        foldCur = pathMod.dirname(foldCur);
      } else {
        foldCur = pathMod.join(foldCur, s);
      }
      if (isSensitive(foldCur)) return true;
    }
    return false;
  };

  if (isSensitive(rawTarget)) return true;
  const parts = splitRawPreservingDotDot(rawTarget, isWin);
  let cur = parts.root;
  const queue = parts.segs.slice();
  if (foldAndCheck(cur, queue)) return true;

  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      cur = pathMod.dirname(cur);
      if (isSensitive(cur) || foldAndCheck(cur, queue)) return true;
      continue;
    }
    const next = pathMod.join(cur, seg);
    if (isSensitive(next)) return true;

    const lstRes = await statWithin(next, {
      statOf: lstatFn,
      timeoutMs: leftMs(),
      platform: plat,
      stuckKind: 'gate',
    });
    if (lstRes.timedOut) return true; // Fail-Closed
    if (lstRes.error || !lstRes.stat) {
      // ENOENT / ENOTDIR 或任意截断：无条件将已解析规范祖先 + 剩余未展开后缀词法折叠并比对双根 6 类敏感前缀
      return foldAndCheck(next, queue);
    }

    const st = lstRes.stat;
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_WITHIN_SYMLINK_HOPS) return true; // Fail-Closed
      const rlRes = await readlinkWithin(readlinkFn, next, leftMs());
      if (rlRes.timedOut) return true;
      if (rlRes.error || typeof rlRes.target !== 'string' || !rlRes.target) {
        return foldAndCheck(next, queue);
      }
      const step = applySymlinkTargetToWalker(rlRes.target, cur, queue, { isWin, plat, pathMod });
      if (!step.ok) return false;
      cur = step.cur;
      if (isSensitive(step.targetFull) || isSensitive(cur) || foldAndCheck(cur, queue)) {
        return true;
      }
      continue;
    }

    if (isWin && st.isDirectory() && realpathOutcomeFn) {
      const rpRes = await realpathOutcomeFn(next, { timeoutMs: leftMs(), platform: plat, stuckKind: 'gate' });
      if (rpRes?.timedOut) return true;
      if (typeof rpRes?.real === 'string' && rpRes.real) {
        cur = stripWin32LongPrefix(rpRes.real);
        if (isSensitive(cur) || foldAndCheck(cur, queue)) return true;
        continue;
      }
    }
    cur = next;
  }
  return isSensitive(cur);
}

/**
 * r361b: 通道 ① 防工作区逃逸复活守卫 — 判定 rawPath 词法或全祖先逐段展开过程（展开前、软链每跳、
 * 展开后及 Windows 8.3 短路径还原）是否途经 withinRoot。
 */
async function touchesWithinRootViaAncestors(rawPath, withinRoot, {
  platform: plat,
  timeoutMs,
  lstatFn,
  readlinkFn,
  realpathOutcomeFn,
}) {
  const isWin = plat === 'win32';
  const pathMod = isWin ? win32 : posix;
  const deadline = Date.now() + timeoutMs;
  const leftMs = () => Math.max(0, deadline - Date.now());

  const rootNorms = [];
  const addRootNorm = (p) => {
    const n = normalizeRealPathForMatch(p, plat);
    if (!n) return;
    for (const a of expandMacPathAliasesPolicy(n, plat)) {
      if (a && !rootNorms.includes(a)) rootNorms.push(a);
    }
  };
  addRootNorm(withinRoot.raw);
  addRootNorm(withinRoot.real);

  const hitsWithin = (cand) => {
    const n = normalizeRealPathForMatch(cand, plat);
    if (!n) return false;
    for (const a of expandMacPathAliasesPolicy(n, plat)) {
      for (const r of rootNorms) {
        if (a === r || a.startsWith(`${r}/`)) return true;
      }
    }
    return false;
  };

  if (hitsWithin(rawPath)) return { touched: true, timedOut: false };
  if (hasDotDotRawSegment(rawPath)) return { touched: true, timedOut: false };

  const parts = splitRawPreservingDotDot(rawPath, isWin);
  let cur = parts.root;
  const queue = parts.segs.slice();
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') return { touched: true, timedOut: false };

    const next = pathMod.join(cur, seg);
    if (hitsWithin(next)) return { touched: true, timedOut: false };

    const lstRes = await statWithin(next, {
      statOf: lstatFn,
      timeoutMs: leftMs(),
      platform: plat,
      stuckKind: 'gate',
    });
    if (lstRes.timedOut) return { touched: false, timedOut: true };
    if (lstRes.error || !lstRes.stat) {
      return { touched: false, timedOut: false };
    }

    const st = lstRes.stat;
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_WITHIN_SYMLINK_HOPS) return { touched: false, timedOut: false };
      const rlRes = await readlinkWithin(readlinkFn, next, leftMs());
      if (rlRes.timedOut) return { touched: false, timedOut: true };
      if (rlRes.error || typeof rlRes.target !== 'string' || !rlRes.target) {
        return { touched: false, timedOut: false };
      }
      const step = applySymlinkTargetToWalker(rlRes.target, cur, queue, { isWin, plat, pathMod });
      if (!step.ok) return { touched: false, timedOut: false };
      if (hitsWithin(step.targetFull) || hitsWithin(step.cur)) {
        return { touched: true, timedOut: false };
      }
      cur = step.cur;
      continue;
    }

    let resolvedNext = next;
    if (isWin && st.isDirectory() && realpathOutcomeFn) {
      const rpRes = await realpathOutcomeFn(next, { timeoutMs: leftMs(), platform: plat, stuckKind: 'gate' });
      if (rpRes?.timedOut) return { touched: false, timedOut: true };
      if (typeof rpRes?.real === 'string' && rpRes.real) {
        resolvedNext = stripWin32LongPrefix(rpRes.real);
        if (hitsWithin(resolvedNext)) return { touched: true, timedOut: false };
      }
    }
    cur = resolvedNext;
  }
  return { touched: hitsWithin(cur), timedOut: false };
}

/**
 * r361b: 通道 ⑤ 单文件逐段展开（无统一根限制，严格拒 .. / 敏感目录 / 非法软链，还原 Windows 8.3 短名，
 * 并精确区分「文件存在」与「父目录合法且末段 ENOENT」）。
 */
async function resolveSessionSingleFileStrict(rawPath, {
  home,
  homeReal,
  platform: plat,
  timeoutMs,
  lstatFn,
  readlinkFn,
  realpathOutcomeFn,
}) {
  const isWin = plat === 'win32';
  const pathMod = isWin ? win32 : posix;
  const deadline = Date.now() + timeoutMs;
  const leftMs = () => Math.max(0, deadline - Date.now());
  const isBlocked = (p) => (
    hasUnsafeDoubleSlashOrDevicePrefix(p)
    || hasEncodedPathSeparator(p)
    || hasReservedWindowsDeviceName(p)
    || hasDisallowedAdsOrColon(p, plat)
    || isProtectedInlineMediaPath(p, { home, homeReal, platform: plat })
    || isProtectedRuntimeLexical(p, { home, homeReal, platform: plat })
  );

  let trailingDirHint = hasTrailingDirIntent(rawPath, isWin);
  const parts = splitRawPreservingDotDot(rawPath, isWin);
  let cur = parts.root;
  const queue = parts.segs.slice();
  let hops = 0;
  let lastStat = null;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') return { status: 'forbidden' };

    const next = pathMod.join(cur, seg);
    if (isBlocked(next)) return { status: 'forbidden' };

    const lstRes = await statWithin(next, {
      statOf: lstatFn,
      timeoutMs: leftMs(),
      platform: plat,
      stuckKind: 'gate',
    });
    if (lstRes.timedOut) return { status: 'timeout' };

    if (lstRes.error || !lstRes.stat) {
      if (lstRes.error?.code === 'ENOENT' && queue.length === 0) {
        return { status: 'leaf_enoent', parentReal: cur, baseName: seg, trailingDirHint };
      }
      if (lstRes.error?.code === 'ENOTDIR') {
        return { status: 'invalid' };
      }
      return { status: 'forbidden' };
    }

    const st = lstRes.stat;
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_WITHIN_SYMLINK_HOPS) return { status: 'forbidden' };
      const rlRes = await readlinkWithin(readlinkFn, next, leftMs());
      if (rlRes.timedOut) return { status: 'timeout' };
      if (rlRes.error || typeof rlRes.target !== 'string' || !rlRes.target) {
        return { status: 'forbidden' };
      }
      if (queue.length === 0 && hasTrailingDirIntent(rlRes.target, isWin)) {
        trailingDirHint = true;
      }
      const step = applySymlinkTargetToWalker(rlRes.target, cur, queue, { isWin, plat, pathMod });
      if (!step.ok || isBlocked(step.targetFull)) return { status: 'forbidden' };
      cur = step.cur;
      lastStat = null;
      continue;
    }

    let resolvedNext = next;
    if (isWin && st.isDirectory() && realpathOutcomeFn) {
      const rpRes = await realpathOutcomeFn(next, { timeoutMs: leftMs(), platform: plat, stuckKind: 'gate' });
      if (rpRes?.timedOut) return { status: 'timeout' };
      if (typeof rpRes?.real === 'string' && rpRes.real) {
        resolvedNext = stripWin32LongPrefix(rpRes.real);
        if (isBlocked(resolvedNext)) return { status: 'forbidden' };
      }
    }
    if (queue.length > 0 && !st.isDirectory()) {
      return { status: 'invalid' };
    }
    cur = resolvedNext;
    lastStat = st;
  }

  if (!lastStat) {
    const endRes = await statWithin(cur, {
      statOf: lstatFn,
      timeoutMs: leftMs(),
      platform: plat,
      stuckKind: 'gate',
    });
    if (endRes.timedOut) return { status: 'timeout' };
    if (endRes.error || !endRes.stat) return { status: 'forbidden' };
    lastStat = endRes.stat;
  }

  if (isBlocked(cur)) return { status: 'forbidden' };
  return { status: 'found', real: cur, stat: lastStat, trailingDirHint };
}

/**
 * r343/r361b: `/api/files/inline-media` 阶段 1–3 核心路径安全裁决（导出供白盒单测与路由共用）。
 * 返回 `{ ok: true, real, spec }` | `{ ok: false, status, code, error, isLocalOnly? }`。
 */
export async function resolveInlineMediaRequest(rawPath, {
  hasWithin = false,
  rawWithin = undefined,
  rawSessionId = undefined,
  isLocal = true,
  platform: plat = process.platform,
  home = homedir(),
  uploadDir = UPLOAD_DIR,
  tmpdirFn = tmpdir,
  timeoutMs = PATH_GATE_TIMEOUT_MS,
  activeWorkspacesFn = getActiveSessionWorkspaces,
  savePathsFn = readRegisteredImageSavePaths,
  checkRegisteredWorkspaceRootFn = checkRegisteredWorkspaceRoot,
  ensureHomeRealFn = ensureFilesHomeRealCached,
  isRemoteSensitiveFn = isRemoteSensitiveHomePath,
  realpathOutcomeFn = realpathOutcome,
  lstatFn = lstat,
  statFn = stat,
  readlinkFn = readlink,
  sessionMediaRegistry = null,
} = {}) {
  const isWin = plat === 'win32';
  const pathMod = isWin ? win32 : posix;
  const sessionReg = sessionMediaRegistry || {
    awaitInFlightSessionMedia,
    ensureSessionMediaHydrated,
    hasSessionMediaExpectedReal,
    isUuidSessionId,
  };

  // ── 阶段 1：基础参数 + 双斜杠/设备前缀优先 403 + 非本机 6 类敏感目录全变形最先 403 LOCAL_ONLY + within 严检 ──
  if (
    typeof rawPath !== 'string'
    || !rawPath
    || rawPath.length > INLINE_MEDIA_MAX_PATH_LEN
    || hasInlineMediaControlChars(rawPath)
  ) {
    return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '媒体路径参数无效' };
  }
  if (
    hasWithin
    && (
      typeof rawWithin !== 'string'
      || !rawWithin
      || rawWithin.length > INLINE_MEDIA_MAX_PATH_LEN
      || hasInlineMediaControlChars(rawWithin)
    )
  ) {
    return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '工作区范围参数无效' };
  }

  // 优先拦截纯/混合双斜杠与设备/卷前缀 → 403 MEDIA_FORBIDDEN
  if (
    hasUnsafeDoubleSlashOrDevicePrefix(rawPath)
    || (hasWithin && hasUnsafeDoubleSlashOrDevicePrefix(rawWithin))
  ) {
    return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '不支持访问网络共享或设备路径' };
  }

  // 预热 $HOME 真实路径缓存（仅平台与 home 同宿主时回退宿主缓存；超时返 504）
  const currentHostHome = homedir();
  const useHostHomeCache = plat === process.platform && home === currentHostHome;
  const [homeStateA, homeStateB] = await Promise.all([
    useHostHomeCache ? ensureHomeRealCached().catch(() => null) : Promise.resolve(null),
    ensureHomeRealFn(home),
  ]);
  if (homeStateB?.timedOut) {
    return { ok: false, status: 504, code: 'MEDIA_TIMEOUT', error: '解析用户家目录超时，请稍后重试' };
  }
  const homeReal = homeStateB?.real || (useHostHomeCache && typeof homeStateA === 'string' ? homeStateA : null);

  // ① 非本机 6 类敏感目录零磁盘 I/O 词法快速拦截：
  //    a) 字面 `~/` / `~\` 双根替换折叠前置拦截（早于平台绝对路径 400 校验）
  //    b) 平台绝对路径词法拦截（覆盖 .claude-gui / .ssh / .gnupg / .aws / .claude / .claude.json）
  if (!isLocal) {
    if (
      isLiteralHomeTildeSensitivePath(rawPath, { home, homeReal, platform: plat })
      || (hasWithin && isLiteralHomeTildeSensitivePath(rawWithin, { home, homeReal, platform: plat }))
    ) {
      return { ok: false, status: 403, code: 'LOCAL_ONLY', error: '敏感配置与密钥目录仅限电脑本机访问', isLocalOnly: true };
    }
    if (
      isStrictAbsoluteOfficePath(rawPath, plat)
      && (
        isProtectedInlineMediaPath(rawPath, { home, homeReal, platform: plat })
        || isRemoteSensitiveHomePathLexical(rawPath, { home, homeReal, platform: plat })
      )
    ) {
      return { ok: false, status: 403, code: 'LOCAL_ONLY', error: '敏感配置与密钥目录仅限电脑本机访问', isLocalOnly: true };
    }
    if (
      hasWithin
      && isStrictAbsoluteOfficePath(rawWithin, plat)
      && (
        isProtectedInlineMediaPath(rawWithin, { home, homeReal, platform: plat })
        || isRemoteSensitiveHomePathLexical(rawWithin, { home, homeReal, platform: plat })
      )
    ) {
      return { ok: false, status: 403, code: 'LOCAL_ONLY', error: '敏感配置与密钥目录仅限电脑本机访问', isLocalOnly: true };
    }
  }

  // ② 跨平台安全拦截（编码分隔符 / 5 步保留名 / ADS）与严格绝对路径检查（纯词法、零磁盘 I/O，先于异步触盘）
  if (
    hasEncodedPathSeparator(rawPath)
    || hasReservedWindowsDeviceName(rawPath)
    || hasDisallowedAdsOrColon(rawPath, plat)
    || (hasWithin && (
      hasEncodedPathSeparator(rawWithin)
      || hasReservedWindowsDeviceName(rawWithin)
      || hasDisallowedAdsOrColon(rawWithin, plat)
    ))
  ) {
    return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '路径命中安全策略黑名单，拒绝访问' };
  }

  if (!isStrictAbsoluteOfficePath(rawPath, plat)) {
    return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '必须提供合法的平台绝对路径' };
  }
  if (hasWithin && !isStrictAbsoluteOfficePath(rawWithin, plat)) {
    return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '工作区范围必须为合法的平台绝对路径' };
  }

  // ③ 对已通过格式与黑名单校验的合法绝对路径，逐段展开并复核 6 类敏感目录（含 Windows 8.3 短名、中间跳点、悬空终值与 ENOENT/ENOTDIR 折叠）→ 403 LOCAL_ONLY
  if (!isLocal) {
    if (
      await checkRemoteSensitiveStepwise(rawPath, {
        home, homeReal, platform: plat, timeoutMs, lstatFn, readlinkFn, realpathOutcomeFn,
      })
      || await isRemoteSensitiveFn(rawPath, null, { home, platform: plat })
    ) {
      return { ok: false, status: 403, code: 'LOCAL_ONLY', error: '敏感配置与密钥目录仅限电脑本机访问', isLocalOnly: true };
    }
    if (
      hasWithin
      && (
        await checkRemoteSensitiveStepwise(rawWithin, {
          home, homeReal, platform: plat, timeoutMs, lstatFn, readlinkFn, realpathOutcomeFn,
        })
        || await isRemoteSensitiveFn(rawWithin, null, { home, platform: plat })
      )
    ) {
      return { ok: false, status: 403, code: 'LOCAL_ONLY', error: '敏感配置与密钥目录仅限电脑本机访问', isLocalOnly: true };
    }
  }

  let withinRoot = null;
  if (hasWithin) {
    if (
      hasEncodedPathSeparator(rawWithin)
      || hasReservedWindowsDeviceName(rawWithin)
      || hasDisallowedAdsOrColon(rawWithin, plat)
      || isFilesystemRootPath(rawWithin, plat)
      || isHomeOrAncestorRoot(rawWithin, { home, homeReal, platform: plat })
      || isProtectedInlineMediaPath(rawWithin, { home, homeReal, platform: plat })
      || isProtectedRuntimeLexical(rawWithin, { home, homeReal, platform: plat })
    ) {
      return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '工作区范围受安全策略限制，拒绝访问' };
    }

    const activeWorkspaces = typeof activeWorkspacesFn === 'function' ? activeWorkspacesFn() : [];
    const withinVerdict = await checkRegisteredWorkspaceRootFn(rawWithin, {
      activeWorkspaces,
      timeoutMs,
      platform: plat,
      home,
    });
    if (!withinVerdict || !withinVerdict.ok) {
      if (withinVerdict?.code === 'TIMEOUT') {
        return { ok: false, status: 504, code: 'MEDIA_TIMEOUT', error: '解析工作区范围超时，请稍后重试' };
      }
      if (withinVerdict?.status === 403) {
        return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '工作区范围未登记或受安全策略限制' };
      }
      return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '工作区范围目录无效或不存在' };
    }

    const withinReal = isWin ? stripWin32LongPrefix(withinVerdict.real) : withinVerdict.real;
    const workspaceReal = isWin ? stripWin32LongPrefix(withinVerdict.workspaceReal) : withinVerdict.workspaceReal;
    if (
      !isLocal
      && (
        isProtectedInlineMediaPath(withinReal, { home, homeReal, platform: plat })
        || await isRemoteSensitiveFn(rawWithin, withinReal, { home, platform: plat })
      )
    ) {
      return { ok: false, status: 403, code: 'LOCAL_ONLY', error: '敏感配置与密钥目录仅限电脑本机访问', isLocalOnly: true };
    }
    if (
      isFilesystemRootPath(withinReal, plat)
      || isHomeOrAncestorRoot(withinReal, { home, homeReal, platform: plat })
      || isProtectedInlineMediaPath(withinReal, { home, homeReal, platform: plat })
      || isProtectedRuntimeLexical(withinReal, { home, homeReal, platform: plat })
      || !isInsideDirStrict(pathMod, withinReal, workspaceReal)
    ) {
      return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '工作区真实目录命中安全限制，拒绝访问' };
    }
    withinRoot = { raw: rawWithin, real: withinReal };
  }

  // ── 阶段 2：目标静态黑名单 + 尾斜杠拒绝（纯词法、零同步 FS） ──
  if (
    hasEncodedPathSeparator(rawPath)
    || hasReservedWindowsDeviceName(rawPath)
    || hasDisallowedAdsOrColon(rawPath, plat)
    || isProtectedInlineMediaPath(rawPath, { home, homeReal, platform: plat })
    || isProtectedRuntimeLexical(rawPath, { home, homeReal, platform: plat })
  ) {
    return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '目标路径命中安全黑名单，拒绝访问' };
  }

  // 双平台统一拦截尾斜杠与尾目录意图（/、\、/.、\.）→ 400 MEDIA_INVALID_PATH
  if (hasTrailingDirIntent(rawPath, true) || hasTrailingDirIntent(rawPath, false)) {
    return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '媒体路径不得指向目录' };
  }

  // ── 阶段 3：按序惰性逐段软链校验 + ENOENT 立即短路 + 黑名单与 19 类扩展名双复核 ──
  const statBigintFn = (p) => statFn(p, { bigint: true });
  const checkProtectedRuntimeDevInoAsync = async (resolvedReal) => {
    const protectedDirs = collectProtectedRuntimeDirs({ home, homeReal, platform: plat });
    if (protectedDirs.length === 0) return null;
    const perStatMs = Math.min(timeoutMs, 1000);
    const ids = new Set();
    const statResults = await Promise.all(
      protectedDirs.map((d) => statWithin(d, { statOf: statBigintFn, timeoutMs: perStatMs, platform: plat, stuckKind: 'probe' })),
    );
    for (const r of statResults) {
      if (r?.timedOut) {
        return { ok: false, status: 504, code: 'MEDIA_TIMEOUT', error: '复核安全目录身份超时，请稍后重试' };
      }
      const st = r?.stat;
      if (st && st.isDirectory?.() && st.dev != null && st.ino != null && String(st.ino) !== '0') {
        ids.add(`${st.dev}:${st.ino}`);
      }
    }
    if (ids.size === 0) return null;

    let cur = pathMod.resolve(resolvedReal);
    let reachedRoot = false;
    for (let i = 0; i < 64; i += 1) {
      const r = await statWithin(cur, { statOf: statBigintFn, timeoutMs: perStatMs, platform: plat, stuckKind: 'probe' });
      if (r?.timedOut) {
        return { ok: false, status: 504, code: 'MEDIA_TIMEOUT', error: '复核目标目录身份超时，请稍后重试' };
      }
      if (r?.error) {
        if (r.error.code !== 'ENOENT' && r.error.code !== 'ENOTDIR') {
          return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '目标路径命中安全策略限制，拒绝访问' };
        }
      } else if (r?.stat && r.stat.dev != null && r.stat.ino != null && ids.has(`${r.stat.dev}:${r.stat.ino}`)) {
        return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '目标路径命中受保护运行时目录，拒绝访问' };
      }
      const parent = pathMod.dirname(cur);
      if (parent === cur) {
        reachedRoot = true;
        break;
      }
      cur = parent;
    }
    if (!reachedRoot) {
      return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '目标路径超出安全目录深度限制，拒绝访问' };
    }
    return null;
  };

  const checkResolvedTargetSecurity = async (targetPath, { verifyDevIno = false } = {}) => {
    if (
      !isLocal
      && (
        isProtectedInlineMediaPath(targetPath, { home, homeReal, platform: plat })
        || await isRemoteSensitiveFn(targetPath, null, { home, platform: plat })
      )
    ) {
      return { ok: false, status: 403, code: 'LOCAL_ONLY', error: '敏感配置与密钥目录仅限电脑本机访问', isLocalOnly: true };
    }
    if (
      hasUnsafeDoubleSlashOrDevicePrefix(targetPath)
      || hasEncodedPathSeparator(targetPath)
      || hasReservedWindowsDeviceName(targetPath)
      || hasDisallowedAdsOrColon(targetPath, plat)
      || isProtectedInlineMediaPath(targetPath, { home, homeReal, platform: plat })
      || isProtectedRuntimeLexical(targetPath, { home, homeReal, platform: plat })
    ) {
      return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '目标路径命中安全策略限制，拒绝访问' };
    }
    if (verifyDevIno) {
      return checkProtectedRuntimeDevInoAsync(targetPath);
    }
    return null;
  };

  const homeNormAliases = [];
  const addHomeNorm = (p) => {
    const n = normalizeRealPathForMatch(p, plat);
    if (!n) return;
    for (const a of expandMacPathAliasesPolicy(n, plat)) {
      if (a && !homeNormAliases.includes(a)) homeNormAliases.push(a);
    }
  };
  addHomeNorm(home);
  if (homeReal) addHomeNorm(homeReal);

  const isPathUnderHome = (cand) => {
    if (typeof cand !== 'string' || !cand) return false;
    const n = normalizeRealPathForMatch(cand, plat);
    if (!n) return false;
    for (const a of expandMacPathAliasesPolicy(n, plat)) {
      for (const hr of homeNormAliases) {
        if (a === hr || a.startsWith(`${hr}/`)) return true;
      }
    }
    return false;
  };

  const isRootSharedContainingHome = (rootRealPath) => {
    const n = normalizeRealPathForMatch(rootRealPath, plat);
    if (!n) return false;
    for (const tr of expandMacPathAliasesPolicy(n, plat)) {
      for (const hr of homeNormAliases) {
        if (hr === tr || hr.startsWith(`${tr}/`)) return true;
      }
    }
    return false;
  };

  let hadTimeout = false;

  const tryAllowRoot = async (rootObj, { rejectHomeSubtree = false } = {}) => {
    const r = await resolvePathWithinStrict(rawPath, rootObj, {
      platform: plat,
      maxHops: MAX_WITHIN_SYMLINK_HOPS,
      timeoutMs,
      lstatFn,
      readlinkFn,
      realpathOutcomeFn,
    });
    if (r.status === 'timeout') {
      hadTimeout = true;
      return null;
    }
    // 共享临时根 $HOME 复核严格先于 MEDIA_UNSUPPORTED_TYPE 与 404/200
    if (rejectHomeSubtree) {
      if (
        isPathUnderHome(r.real)
        || isPathUnderHome(r.resolvedReal)
        || isPathUnderHome(r.resolvedTarget)
        || (Array.isArray(r.hopsVisited) && r.hopsVisited.some((hp) => isPathUnderHome(hp)))
      ) {
        return null;
      }
    }
    if (r.status === 'outside') return null;
    if (r.status === 'forbidden') {
      return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '符号链接目标或路径命中安全策略限制' };
    }
    if (r.status === 'invalid') {
      return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '目标路径无效' };
    }
    if (r.status === 'enoent') {
      // 允许根内 ENOENT：先复核黑名单，再复核 19 类媒体扩展名白名单（消除悬空非媒体软链 404/403 差分），随后立即短路 404
      const secErr = await checkResolvedTargetSecurity(r.resolvedTarget);
      if (secErr) return secErr;
      if (!getInlineMediaSpec(r.resolvedTarget)) {
        return { ok: false, status: 403, code: 'MEDIA_UNSUPPORTED_TYPE', error: '符号链接指向不支持的文件类型' };
      }
      if (r.trailingDirHint) {
        return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '媒体路径不得指向目录' };
      }
      return { ok: false, status: 404, code: 'MEDIA_NOT_FOUND', error: '目标媒体文件不存在' };
    }
    if (r.status === 'found') {
      const secErr = await checkResolvedTargetSecurity(r.real, { verifyDevIno: true });
      if (secErr) return secErr;
      if (r.trailingDirHint || !r.stat?.isFile?.()) {
        return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '目标不是普通媒体文件' };
      }
      const realSpec = getInlineMediaSpec(r.real);
      if (!realSpec) {
        return { ok: false, status: 403, code: 'MEDIA_UNSUPPORTED_TYPE', error: '不支持的媒体文件类型' };
      }
      return { ok: true, real: r.real, spec: realSpec };
    }
    return null;
  };

  // ① withinRoot（优先命中并短路；若目标词法/全祖先逐段展开触及 withinRoot 或含 .. 段且越界逃逸，直接短路 403 绝不回落复活）
  if (withinRoot) {
    const touchInfo = await touchesWithinRootViaAncestors(rawPath, withinRoot, {
      platform: plat,
      timeoutMs,
      lstatFn,
      readlinkFn,
      realpathOutcomeFn,
    });
    if (touchInfo.timedOut) hadTimeout = true;
    const verdict = await tryAllowRoot(withinRoot);
    if (verdict) return verdict;
    if (touchInfo.touched) {
      return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '目标路径试图逃逸工作区范围，拒绝访问' };
    }
    if (touchInfo.timedOut) {
      return { ok: false, status: 504, code: 'MEDIA_TIMEOUT', error: '解析工作区范围超时，请稍后重试' };
    }
  }

  // ② 本机上传附件目录 UPLOAD_DIR（命中存在或根内 ENOENT 立即短路）
  if (typeof uploadDir === 'string' && uploadDir) {
    const upRealRes = await realpathOutcomeFn(uploadDir, { timeoutMs, platform: plat, stuckKind: 'probe' });
    if (upRealRes?.timedOut) {
      hadTimeout = true;
    } else if (upRealRes?.real) {
      const upReal = isWin ? stripWin32LongPrefix(upRealRes.real) : upRealRes.real;
      const verdict = await tryAllowRoot({ raw: uploadDir, real: upReal });
      if (verdict) return verdict;
    }
  }

  // ③ 惰性逐条遍历已登记生图配置保存目录 savePath（纯词法预检、零同步 FS，单条超时跳过不阻断其余合法根）
  const rawSavePaths = typeof savePathsFn === 'function' ? await savePathsFn() : [];
  if (Array.isArray(rawSavePaths) && rawSavePaths.length > 0) {
    for (const sp of rawSavePaths) {
      if (!isSafeRegisteredRoot(sp, { home, homeReal, platform: plat })) continue;
      if (!isLocal && await isRemoteSensitiveFn(sp, null, { home, platform: plat })) continue;

      const spRealRes = await realpathOutcomeFn(sp, { timeoutMs, platform: plat, stuckKind: 'probe' });
      if (spRealRes?.timedOut) {
        hadTimeout = true;
        continue;
      }
      if (!spRealRes?.real) continue;

      const spReal = isWin ? stripWin32LongPrefix(spRealRes.real) : spRealRes.real;
      if (!isSafeRegisteredRoot(spReal, { home, homeReal, platform: plat })) continue;
      if (!isLocal && await isRemoteSensitiveFn(sp, spReal, { home, platform: plat })) continue;
      // 对已解析的允许根同步做异步限时 dev:ino 复核，消除受保护运行时目录经硬链/别名挂载后的 404/403 差分
      const spDevInoErr = await checkProtectedRuntimeDevInoAsync(spReal);
      if (spDevInoErr) {
        if (spDevInoErr.status === 504) hadTimeout = true;
        continue;
      }

      const verdict = await tryAllowRoot({ raw: sp, real: spReal });
      if (verdict) return verdict;
    }
  }

  // ④ 纯本机系统临时目录 os.tmpdir() 通道（严格仅 isLocal === true，公网零信任关闭）
  if (isLocal && !hasDotDotRawSegment(rawPath)) {
    let rawTmpVal;
    try { rawTmpVal = typeof tmpdirFn === 'function' ? tmpdirFn() : tmpdir(); } catch { rawTmpVal = ''; }
    const rawTmpCandidates = collectLocalTmpdirRoots({ platform: plat, tmpdir: rawTmpVal });
    const resolvedTmpRoots = [];
    const seenTmpReal = new Set();
    for (const cand of rawTmpCandidates) {
      const rpRes = await realpathOutcomeFn(cand, { timeoutMs, platform: plat, stuckKind: 'probe' });
      if (rpRes?.timedOut) {
        hadTimeout = true;
        continue;
      }
      if (!rpRes?.real) continue;
      const realRoot = isWin ? stripWin32LongPrefix(rpRes.real) : rpRes.real;
      if (isFilesystemRootPath(realRoot, plat)) continue;
      if (
        isProtectedInlineMediaPath(realRoot, { home, homeReal, platform: plat })
        || isProtectedRuntimeLexical(realRoot, { home, homeReal, platform: plat })
      ) {
        continue;
      }
      const normReal = normalizeRealPathForMatch(realRoot, plat);
      if (!normReal || seenTmpReal.has(normReal)) continue;
      seenTmpReal.add(normReal);
      resolvedTmpRoots.push({ raw: cand, real: realRoot });
    }
    const orderedTmpRoots = sortRootsByDepthDesc(resolvedTmpRoots, plat);

    // 预解析父目录以消除 Windows 8.3 短名差异；若父目录 ENOENT 不提前拒 403，交由 resolvePathWithinStrict 判定 404/403
    let parentReal = null;
    const rawParent = pathMod.dirname(rawPath);
    if (rawParent && rawParent !== rawPath) {
      const pRes = await realpathOutcomeFn(rawParent, { timeoutMs, platform: plat, stuckKind: 'probe' });
      if (pRes?.timedOut) {
        hadTimeout = true;
      } else if (typeof pRes?.real === 'string' && pRes.real) {
        parentReal = isWin ? stripWin32LongPrefix(pRes.real) : pRes.real;
      }
    }

    for (const tmpRoot of orderedTmpRoots) {
      const isSharedContainingHome = isRootSharedContainingHome(tmpRoot.real);
      if (isSharedContainingHome) {
        if (isPathUnderHome(rawPath) || (parentReal && isPathUnderHome(parentReal))) {
          continue;
        }
      }
      const verdict = await tryAllowRoot(tmpRoot, { rejectHomeSubtree: isSharedContainingHome });
      if (verdict) return verdict;
    }
  }

  // ⑤ 纯本机本会话 5 工具白名单单文件授权表通道（严格仅 isLocal === true 且 sessionId 为标准 UUID）
  if (isLocal && sessionReg.isUuidSessionId(rawSessionId) && !hasDotDotRawSegment(rawPath)) {
    const single = await resolveSessionSingleFileStrict(rawPath, {
      home,
      homeReal,
      platform: plat,
      timeoutMs,
      lstatFn,
      readlinkFn,
      realpathOutcomeFn,
    });
    if (single.status === 'timeout') {
      hadTimeout = true;
    } else if (single.status === 'found' || single.status === 'leaf_enoent') {
      // 未授权路径的 invalid 与 forbidden 统一落回最终 403 MEDIA_FORBIDDEN，消除存在性状态码差分
      const matchTarget = single.status === 'found'
        ? single.real
        : pathMod.join(single.parentReal, single.baseName);
      const matchNorm = normalizeRealPathForMatch(matchTarget, plat);
      let authorized = sessionReg.hasSessionMediaExpectedReal(rawSessionId, matchNorm);
      if (!authorized) {
        await sessionReg.awaitInFlightSessionMedia(rawSessionId);
        authorized = sessionReg.hasSessionMediaExpectedReal(rawSessionId, matchNorm);
      }
      if (!authorized) {
        await sessionReg.ensureSessionMediaHydrated(rawSessionId, {
          withinReal: withinRoot?.real || null,
          platform: plat,
          home,
          timeoutMs,
          realpathOutcomeFn,
          lstatFn,
        });
        authorized = sessionReg.hasSessionMediaExpectedReal(rawSessionId, matchNorm);
      }
      if (authorized) {
        if (single.status === 'leaf_enoent') {
          if (!getInlineMediaSpec(matchTarget)) {
            return { ok: false, status: 403, code: 'MEDIA_UNSUPPORTED_TYPE', error: '不支持的媒体文件类型' };
          }
          if (single.trailingDirHint) {
            return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '媒体路径不得指向目录' };
          }
          return { ok: false, status: 404, code: 'MEDIA_NOT_FOUND', error: '目标媒体文件不存在' };
        }
        const secErr = await checkResolvedTargetSecurity(single.real, { verifyDevIno: true });
        if (secErr) return secErr;
        if (single.trailingDirHint || !single.stat?.isFile?.()) {
          return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH', error: '目标不是普通媒体文件' };
        }
        const realSpec = getInlineMediaSpec(single.real);
        if (!realSpec) {
          return { ok: false, status: 403, code: 'MEDIA_UNSUPPORTED_TYPE', error: '不支持的媒体文件类型' };
        }
        return { ok: true, real: single.real, spec: realSpec };
      }
    }
  }

  if (hadTimeout) {
    return { ok: false, status: 504, code: 'MEDIA_TIMEOUT', error: '解析媒体路径超时，请稍后重试' };
  }
  return { ok: false, status: 403, code: 'MEDIA_FORBIDDEN', error: '目标媒体不在允许访问的安全目录范围内' };
}

async function handleInlineMedia(req, res) {
  try {
    const thumbParam = parseThumbQueryParams(req);
    if (!thumbParam.ok) {
      return sendInlineMediaError(req, res, 400, 'MEDIA_INVALID_PARAM', thumbParam.error);
    }

    const isLocal = isLocalReq(req);
    const hasWithin = Object.prototype.hasOwnProperty.call(req.query, 'within');
    const rawSessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const resolved = await resolveInlineMediaRequest(req.query.path, {
      hasWithin,
      rawWithin: req.query.within,
      rawSessionId,
      isLocal,
    });
    if (!resolved.ok) {
      if (resolved.isLocalOnly) {
        return sendSensitiveLocalOnly(req, res, `${req.method} /api/files/inline-media (sensitive dir)`);
      }
      return sendInlineMediaError(req, res, resolved.status, resolved.code, resolved.error);
    }

    const { real, spec } = resolved;

    // ── 阶段 4：防 TOCTOU 打开普通文件 + 魔数/容器头校验 ──
    const opened = await openRegularFileHandle(real);
    if (!opened.ok) {
      if (opened.kind === 'forbidden') {
        return sendInlineMediaError(req, res, 403, 'MEDIA_FORBIDDEN', '目标媒体受安全策略保护，禁止访问');
      }
      if (opened.kind === 'not_found') {
        return sendInlineMediaError(req, res, 404, 'MEDIA_NOT_FOUND', '目标媒体文件不存在');
      }
      if (opened.kind === 'not_regular') {
        return sendInlineMediaError(req, res, 400, 'MEDIA_INVALID_PATH', '目标不是普通媒体文件');
      }
      return sendInlineMediaError(req, res, 500, 'MEDIA_READ_FAILED', '读取媒体失败');
    }

    const { fh, stat: stBig } = opened;
    let handedOff = false;
    try {
      const totalSize = Number(stBig.size);
      if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
        return sendInlineMediaError(req, res, 415, 'MEDIA_CONTENT_MISMATCH', '媒体文件为空或内容不合法');
      }
      if (spec.ext === 'svg' && totalSize > SVG_MAX_BYTES) {
        return sendInlineMediaError(req, res, 415, 'MEDIA_CONTENT_MISMATCH', 'SVG 文件超过 2 MiB 安全上限');
      }

      const headLen = Math.min(spec.ext === 'svg' ? 8192 : 512, totalSize);
      const headBuf = Buffer.alloc(headLen);
      const { bytesRead } = await fh.read(headBuf, 0, headLen, 0);
      if (!inspectInlineMediaHeader(spec.ext, headBuf.subarray(0, bytesRead), totalSize)) {
        return sendInlineMediaError(req, res, 415, 'MEDIA_CONTENT_MISMATCH', '文件内容与声明的媒体格式不匹配');
      }

      // ── 阶段 5：304 协商缓存 / 缩略图变体 / Range 206 / If-Range / HEAD / 安全响应头 ──
      const validators = buildFileValidators(stBig);
      const secHeaders = inlineMediaSecurityHeaders(spec);
      // 本机无 thumb=1 维持 no-store（保 r343/r361b 锁定断言）；非本机远程或缩略图使用 private 协商缓存且不发 Pragma
      const useRevalidateCache = !isLocal || thumbParam.requested;

      const applyHeaders = ({
        contentType = null,
        etag = validators.etag,
        variant = null,
        allowRanges = true,
      } = {}) => {
        for (const [k, v] of Object.entries(secHeaders)) {
          if (useRevalidateCache && k === 'Pragma') continue;
          if (useRevalidateCache && k === 'Cache-Control') {
            res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
            continue;
          }
          res.setHeader(k, v);
        }
        if (useRevalidateCache) {
          // 清除外层 /api 中间件预设的 Pragma: no-cache，避免远程与缩略图响应破坏协商缓存
          res.removeHeader('Pragma');
        }
        if (contentType) {
          res.setHeader('Content-Type', contentType);
        }
        if (allowRanges) {
          res.setHeader('Accept-Ranges', 'bytes');
        }
        res.setHeader('ETag', etag);
        res.setHeader('Last-Modified', validators.lastModified);
        if (variant) {
          res.setHeader('X-CGUI-Image-Variant', variant);
        }
      };

      const hasRangeHeader = req.headers.range !== undefined;
      const ifRangeOk = !hasRangeHeader || matchesIfRange(req.headers['if-range'], validators);
      const rangeRes = hasRangeHeader
        ? (ifRangeOk ? parseByteRange(req.headers.range, totalSize) : { kind: 'ignore' })
        : { kind: 'none' };

      if (rangeRes.kind === 'unsatisfiable') {
        return sendInlineMediaError(
          req,
          res,
          416,
          'MEDIA_RANGE_NOT_SATISFIABLE',
          '请求的字节范围超出媒体文件大小',
          {
            'Content-Range': `bytes */${totalSize}`,
            'Accept-Ranges': 'bytes',
          },
        );
      }

      const isPartial = rangeRes.kind === 'partial';
      const defaultVariant = (thumbParam.requested || spec.kind === 'image') ? 'original' : null;

      // 缩略图分支：仅对非 Range、非 SVG、平台支持位图且大小在 (64 KiB, 25 MiB] 内的请求生效
      const canTryThumb = thumbParam.requested
        && !isPartial
        && spec.kind === 'image'
        && isThumbCandidateExt(spec.ext)
        && isThumbSourceSizeEligible(totalSize);

      if (canTryThumb) {
        const cached = peekThumbnailCache(real, stBig, thumbParam.width);
        if (cached?.kind === 'thumb') {
          applyHeaders({
            contentType: cached.contentType,
            etag: cached.etag,
            variant: 'thumb',
            allowRanges: false,
          });
          if (matchesIfNoneMatch(req.headers['if-none-match'], cached.etag)) {
            return res.status(304).end();
          }
          res.setHeader('Content-Length', cached.buffer.length);
          if (req.method === 'HEAD') {
            return res.status(200).end();
          }
          return res.status(200).end(cached.buffer);
        }

        if (req.method === 'HEAD') {
          // HEAD + thumb=1 冷态绝不启动转码子进程，即时返回原图元信息
          applyHeaders({ etag: validators.etag, variant: 'original' });
          if (matchesIfNoneMatch(req.headers['if-none-match'], validators.etag)) {
            return res.status(304).end();
          }
          res.setHeader('Content-Length', totalSize);
          return res.status(200).end();
        }

        if (!cached) {
          if (req.destroyed || res.destroyed || res.writableEnded) {
            return undefined;
          }
          const thumbRes = await getOrCreateThumbnail({
            realPath: real,
            fh,
            stat: stBig,
            ext: spec.ext,
            totalSize,
            width: thumbParam.width,
          });
          if (req.destroyed || res.destroyed || res.writableEnded) {
            return undefined;
          }
          if (thumbRes.kind === 'thumb') {
            applyHeaders({
              contentType: thumbRes.contentType,
              etag: thumbRes.etag,
              variant: 'thumb',
              allowRanges: false,
            });
            if (matchesIfNoneMatch(req.headers['if-none-match'], thumbRes.etag)) {
              return res.status(304).end();
            }
            res.setHeader('Content-Length', thumbRes.buffer.length);
            return res.status(200).end(thumbRes.buffer);
          }
        }
      }

      // 原图 / 确定直通原图 / 缩略图回退原图路径：非 Range 时执行 304 校验
      if (!isPartial && matchesIfNoneMatch(req.headers['if-none-match'], validators.etag)) {
        applyHeaders({ etag: validators.etag, variant: defaultVariant });
        return res.status(304).end();
      }

      const expectedBytes = isPartial ? rangeRes.length : totalSize;

      // HEAD 短路：不占并发桶，保留精确 Content-Length 与全部安全头
      if (req.method === 'HEAD') {
        applyHeaders({ etag: validators.etag, variant: defaultVariant });
        res.setHeader('Content-Length', expectedBytes);
        if (isPartial) {
          res.setHeader('Content-Range', `bytes ${rangeRes.start}-${rangeRes.end}/${totalSize}`);
          return res.status(206).end();
        }
        return res.status(200).end();
      }

      if (req.destroyed || res.destroyed || res.writableEnded) {
        return undefined;
      }

      const bucket = isPartial ? activeInlineRangeReads : activeInlineMediaReads;
      const maxParallel = isPartial ? MAX_PARALLEL_INLINE_RANGE_READS : MAX_PARALLEL_INLINE_MEDIA_READS;
      if (bucket.size >= maxParallel) {
        return sendInlineMediaError(
          req,
          res,
          429,
          'MEDIA_READ_BUSY',
          '并发媒体读取已达上限，请稍后重试',
          { 'Retry-After': '1' },
        );
      }

      const ticket = Symbol(isPartial ? 'inline-range' : 'inline-full');
      bucket.add(ticket);
      let idleTimer = null;
      let released = false;
      let stream = null;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(idleTimer);
        bucket.delete(ticket);
      };

      if (req.destroyed || res.destroyed || res.writableEnded) {
        release();
        return undefined;
      }

      const streamOpts = isPartial
        ? { start: rangeRes.start, end: rangeRes.end, autoClose: true }
        : { start: 0, end: totalSize - 1, autoClose: true };

      try {
        stream = fh.createReadStream(streamOpts);
        handedOff = true;
      } catch {
        release();
        return sendInlineMediaError(req, res, 500, 'MEDIA_READ_FAILED', '创建媒体读取流失败');
      }

      const onIdle = () => {
        if (res.headersSent) res.destroy();
        else sendInlineMediaError(req, res, 504, 'MEDIA_TIMEOUT', '读取媒体流超时');
        stream.destroy();
        release();
      };
      idleTimer = setTimeout(onIdle, RAW_READ_IDLE_MS);

      let sentBytes = 0;
      res.on('close', () => {
        stream.destroy();
        release();
      });
      res.on('finish', release);

      stream.on('data', (chunk) => {
        sentBytes += chunk.length;
        if (idleTimer) idleTimer.refresh();
      });
      stream.on('error', () => {
        if (res.headersSent) res.destroy();
        else sendInlineMediaError(req, res, 500, 'MEDIA_READ_FAILED', '读取媒体流失败');
        release();
      });
      stream.on('end', () => {
        if (sentBytes !== expectedBytes) {
          res.destroy();
          release();
        }
      });

      res.status(isPartial ? 206 : 200);
      applyHeaders({ etag: validators.etag, variant: defaultVariant });
      res.setHeader('Content-Length', expectedBytes);
      if (isPartial) {
        res.setHeader('Content-Range', `bytes ${rangeRes.start}-${rangeRes.end}/${totalSize}`);
      }
      return stream.pipe(res);
    } finally {
      if (!handedOff) {
        await fh.close().catch(() => {});
      }
    }
  } catch {
    return sendInlineMediaError(req, res, 500, 'MEDIA_READ_FAILED', '读取媒体失败');
  }
}
router.get('/files/inline-media', handleInlineMedia);
router.head('/files/inline-media', handleInlineMedia);

// ── r330: 纯本地零依赖办公文档离线预览端点（/docx、/xlsx、/asset）─────────────
const OFFICE_CTRL_RE = /[\x00-\x1f\x7f]/;
const OFFICE_ASCII_UINT_RE = /^\d+$/;

function setOfficeNoStoreHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
}

function sendOfficeError(res, err) {
  if (res.headersSent || res.writableEnded) {
    try { res.destroy(); } catch {}
    return;
  }
  setOfficeNoStoreHeaders(res);
  if (err instanceof OfficeError) {
    return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
  }
  return res.status(500).json({ ok: false, code: 'OFFICE_CORRUPT_ARCHIVE', error: '办公文档解析失败' });
}

function parseOptionalOfficeUint(raw, defaultVal, { min = 0 } = {}) {
  if (raw === undefined) return defaultVal;
  if (typeof raw !== 'string' || !OFFICE_ASCII_UINT_RE.test(raw)) {
    throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '分页或工作表索引参数必须为非负整数');
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '分页或工作表索引参数超出有效范围');
  }
  return n;
}

/** 按平台严格校验绝对路径：Windows 拒绝无盘符根相对路径（\foo / /foo），仅接受 X:\ 或 X:/；POSIX 须以 / 开头。 */
export function isStrictAbsoluteOfficePath(rawPath, plat = process.platform) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  return plat === 'win32' ? /^[A-Za-z]:[\\/]/.test(rawPath) : rawPath.startsWith('/');
}

/**
 * 固定 3 阶段校验顺序（契约 §1.5）：
 * 1. 基础参数校验（单字符串、非空、无控制字符；调用方已先行校验自身可选/必填参数）；
 * 2. 路径与敏感文件门禁（网络/设备/扩展前缀 -> 保留设备名/ADS -> 相对段 -> 严格绝对路径 ->
 *    ensureHomeRealCached + 预判敏感文件 -> checkWorkspacePath + CUA + 复判敏感文件 -> 限时 lstat 拒符号链/非普通文件）；
 * 3. 扩展名白名单校验。
 */
async function resolveOfficeRequestPath(rawPath, expectedExt) {
  if (typeof rawPath !== 'string' || !rawPath || OFFICE_CTRL_RE.test(rawPath)) {
    throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '文件路径参数无效或包含非法字符');
  }

  // 阶段 2：网络共享 / 设备 / Windows 扩展长路径前缀一律 403 OFFICE_FORBIDDEN
  const stripped = stripLocalWinLongPrefix(rawPath);
  if (stripped.isUnsafeNetworkOrDevice || stripped.stripped || /^[\\/]{2}/.test(rawPath)) {
    throw new OfficeError(403, 'OFFICE_FORBIDDEN', '不支持访问网络共享、设备或扩展前缀路径');
  }
  if (hasWindowsReservedOrAds(rawPath)) {
    throw new OfficeError(403, 'OFFICE_FORBIDDEN', '路径命中系统保留设备名或非法数据流');
  }
  if (hasUnsafeDotSegments(rawPath)) {
    throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '路径不允许包含相对路径段');
  }
  if (!isStrictAbsoluteOfficePath(rawPath)) {
    throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '必须提供绝对文件路径');
  }

  await ensureHomeRealCached();
  if (isProtectedArtifactPath(rawPath, null)) {
    throw new OfficeError(403, 'OFFICE_FORBIDDEN', '该路径受安全策略保护，禁止访问');
  }

  const gate = await checkWorkspacePath(rawPath, { mustExist: true, allowUploadDir: true });
  if (!gate.ok) {
    if (gate.code === 'NOT_FOUND') {
      throw new OfficeError(404, 'OFFICE_NOT_FOUND', '目标办公文档不存在');
    }
    if (gate.code === 'TIMEOUT') {
      throw new OfficeError(504, 'OFFICE_TIMEOUT', '解析工作区路径超时，请稍后重试');
    }
    if (gate.status === 403) {
      throw new OfficeError(403, 'OFFICE_FORBIDDEN', '目标路径不在允许访问的工作区范围内');
    }
    throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '无法解析目标文件路径');
  }

  if (isCuaRuntimePath(gate.real) || isManagedBrowserProtectedPath(rawPath) || isManagedBrowserProtectedPath(gate.real) || isProtectedArtifactPath(rawPath, gate.real)) {
    throw new OfficeError(403, 'OFFICE_FORBIDDEN', '该路径受安全策略保护，禁止访问');
  }

  // 限时 lstat 校验目标自身非符号链接且为普通文件（慢速卷限时保护，先于扩展名校验保持 403/400/404 固定优先级）
  const lexRes = await statWithin(gate.lexical, {
    statOf: lstat,
    timeoutMs: PATH_GATE_TIMEOUT_MS,
    stuckKind: 'gate',
  });
  if (lexRes.timedOut) {
    throw new OfficeError(504, 'OFFICE_TIMEOUT', '检查目标文件状态超时，请稍后重试');
  }
  if (lexRes.error || !lexRes.stat) {
    if (lexRes.error?.code === 'ENOENT') {
      throw new OfficeError(404, 'OFFICE_NOT_FOUND', '目标办公文档不存在');
    }
    throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '无法检查目标文件状态');
  }
  const lexSt = lexRes.stat;
  if (lexSt.isSymbolicLink()) {
    throw new OfficeError(403, 'OFFICE_FORBIDDEN', '禁止直接预览符号链接目标');
  }
  if (!lexSt.isFile()) {
    throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '仅支持预览普通办公文档文件');
  }

  // 阶段 3：扩展名白名单（大小写不敏感）
  if (extname(gate.real).toLowerCase() !== expectedExt) {
    throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', `不支持的文件格式，仅支持 ${expectedExt} 文档`);
  }

  return gate.real;
}

router.get('/files/office/docx', async (req, res) => {
  setOfficeNoStoreHeaders(res);
  if (!isLocalReq(req) && typeof req.query.path === 'string' && await isRemoteSensitiveHomePath(req.query.path, null, { home: HOME })) {
    return sendSensitiveLocalOnly(req, res, 'GET /api/files/office/docx (sensitive dir)');
  }
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on('close', onClose);

  let ticket = null;
  let archive = null;
  try {
    const real = await resolveOfficeRequestPath(req.query.path, '.docx');
    if (activeOfficeParses.size >= MAX_PARALLEL_OFFICE_PARSES) {
      throw new OfficeError(429, 'OFFICE_PARSE_BUSY', '文档解析并发已达上限，请稍后重试');
    }
    ticket = Symbol('office-docx');
    activeOfficeParses.add(ticket);

    const deadline = Date.now() + OFFICE_PARSE_TIMEOUT_MS;
    archive = await openSafeOoxmlArchive(real, { deadline, signal: ac.signal });
    const result = await parseDocxArchive(archive, { filePath: req.query.path });
    if (ac.signal.aborted || res.writableEnded) return;
    setOfficeNoStoreHeaders(res);
    return res.status(200).json(result);
  } catch (err) {
    if (err instanceof OfficeAbortedError || ac.signal.aborted) return;
    return sendOfficeError(res, err);
  } finally {
    res.removeListener('close', onClose);
    if (archive) await archive.close().catch(() => {});
    if (ticket) activeOfficeParses.delete(ticket);
  }
});

router.get('/files/office/xlsx', async (req, res) => {
  setOfficeNoStoreHeaders(res);
  if (!isLocalReq(req) && typeof req.query.path === 'string' && await isRemoteSensitiveHomePath(req.query.path, null, { home: HOME })) {
    return sendSensitiveLocalOnly(req, res, 'GET /api/files/office/xlsx (sensitive dir)');
  }
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on('close', onClose);

  let ticket = null;
  let archive = null;
  try {
    // 阶段 1：先校验全部查询参数，再进入路径与扩展名门禁
    const rawPath = req.query.path;
    if (typeof rawPath !== 'string' || !rawPath || OFFICE_CTRL_RE.test(rawPath)) {
      throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '文件路径参数无效或包含非法字符');
    }
    const sheetIndex = parseOptionalOfficeUint(req.query.sheet, 0, { min: 0 });
    const rowOffset = parseOptionalOfficeUint(req.query.rowOffset, 0, { min: 0 });
    const rowLimit = parseOptionalOfficeUint(req.query.rowLimit, DEFAULT_XLSX_ROW_LIMIT, { min: 1 });
    const colOffset = parseOptionalOfficeUint(req.query.colOffset, 0, { min: 0 });
    const colLimit = parseOptionalOfficeUint(req.query.colLimit, DEFAULT_XLSX_COL_LIMIT, { min: 1 });

    const real = await resolveOfficeRequestPath(rawPath, '.xlsx');
    if (activeOfficeParses.size >= MAX_PARALLEL_OFFICE_PARSES) {
      throw new OfficeError(429, 'OFFICE_PARSE_BUSY', '文档解析并发已达上限，请稍后重试');
    }
    ticket = Symbol('office-xlsx');
    activeOfficeParses.add(ticket);

    const deadline = Date.now() + OFFICE_PARSE_TIMEOUT_MS;
    archive = await openSafeOoxmlArchive(real, { deadline, signal: ac.signal });
    const result = await parseXlsxArchive(archive, {
      sheetIndex,
      rowOffset,
      rowLimit,
      colOffset,
      colLimit,
    });
    if (ac.signal.aborted || res.writableEnded) return;
    setOfficeNoStoreHeaders(res);
    return res.status(200).json(result);
  } catch (err) {
    if (err instanceof OfficeAbortedError || ac.signal.aborted) return;
    return sendOfficeError(res, err);
  } finally {
    res.removeListener('close', onClose);
    if (archive) await archive.close().catch(() => {});
    if (ticket) activeOfficeParses.delete(ticket);
  }
});

router.get('/files/office/asset', async (req, res) => {
  setOfficeNoStoreHeaders(res);
  if (!isLocalReq(req) && typeof req.query.path === 'string' && await isRemoteSensitiveHomePath(req.query.path, null, { home: HOME })) {
    return sendSensitiveLocalOnly(req, res, 'GET /api/files/office/asset (sensitive dir)');
  }
  const ac = new AbortController();
  let ticket = null;
  let released = false;
  let outStream = null;
  let writeIdleTimer = null;
  const releaseTicket = () => {
    if (released) return;
    released = true;
    clearTimeout(writeIdleTimer);
    writeIdleTimer = null;
    if (ticket) activeOfficeAssets.delete(ticket);
  };
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
    if (outStream) outStream.destroy();
    releaseTicket();
  };
  res.on('close', onClose);

  let archive = null;
  let streamingStarted = false;
  try {
    // 阶段 1：基础参数校验（path 与 entry 均为非空单字符串且无控制字符）
    const rawPath = req.query.path;
    const rawEntry = req.query.entry;
    if (
      typeof rawPath !== 'string' || !rawPath || OFFICE_CTRL_RE.test(rawPath)
      || typeof rawEntry !== 'string' || !rawEntry || OFFICE_CTRL_RE.test(rawEntry)
    ) {
      throw new OfficeError(400, 'OFFICE_INVALID_PARAM', '文档或内嵌图片条目参数无效');
    }

    // 阶段 2 + 3（文件门禁与 .docx 扩展名）
    const real = await resolveOfficeRequestPath(rawPath, '.docx');

    // 条目路径与位图扩展名白名单校验（word/media/ 前缀大小写敏感，扩展名大小写不敏感）
    if (!isSafeZipEntryName(rawEntry) || !rawEntry.startsWith('word/media/') || rawEntry.endsWith('/')) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_ARCHIVE', '内嵌图片条目路径非法或超出 word/media/ 目录');
    }
    const dotIdx = rawEntry.lastIndexOf('.');
    const ext = dotIdx > -1 ? rawEntry.slice(dotIdx + 1).toLowerCase() : '';
    if (!Object.hasOwn(ALLOWED_OFFICE_IMAGE_EXTS, ext)) {
      throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '仅支持读取 PNG/JPG/GIF/WebP/BMP 安全位图');
    }

    if (activeOfficeAssets.size >= MAX_PARALLEL_OFFICE_ASSETS) {
      throw new OfficeError(429, 'OFFICE_ASSET_BUSY', '内嵌图片并发读取已达上限，请稍后重试');
    }
    ticket = Symbol('office-asset');
    activeOfficeAssets.add(ticket);

    const deadline = Date.now() + OFFICE_PARSE_TIMEOUT_MS;
    archive = await openSafeOoxmlArchive(real, { deadline, signal: ac.signal });
    assertNoMacroEntries(archive);
    await parseContentTypes(archive);

    const entry = archive.getEntry(rawEntry);
    if (!entry) {
      throw new OfficeError(404, 'OFFICE_ASSET_NOT_FOUND', '文档内指定的图片条目不存在');
    }
    if (entry.uncompSize > MAX_OFFICE_ASSET_BYTES) {
      throw new OfficeError(413, 'OFFICE_ASSET_TOO_LARGE', '内嵌图片体积超过 5 MiB 上限');
    }

    const buf = await archive.readEntryBuffer(entry, {
      maxEntryBytes: MAX_OFFICE_ASSET_BYTES,
      tooLargeError: new OfficeError(413, 'OFFICE_ASSET_TOO_LARGE', '内嵌图片体积超过 5 MiB 上限'),
    });

    const dims = inspectImageHeader(buf, ext);
    if (!dims) {
      throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '内嵌图片文件头与声明格式不匹配');
    }
    if (!isImageWithinLimits(dims)) {
      throw new OfficeError(413, 'OFFICE_ASSET_TOO_LARGE', '内嵌图片尺寸超过 4096×4096 或 1600 万像素上限');
    }

    await archive.close().catch(() => {});
    archive = null;

    if (ac.signal.aborted || res.writableEnded) {
      releaseTicket();
      return;
    }

    setOfficeNoStoreHeaders(res);
    res.setHeader('Content-Type', dims.contentType);
    res.setHeader('Content-Length', buf.length);
    for (const [name, value] of Object.entries(rawResponseSecurityHeaders(dims.contentType))) {
      res.setHeader(name, value);
    }
    res.status(200);

    // 按 64 KiB 分块流式写出 + 15s 空闲写超时，确保慢速客户端背压期间有效占槽且超时自动销毁释放
    streamingStarted = true;
    let offset = 0;
    const chunkSize = 64 * 1024;
    outStream = new Readable({
      read() {
        if (offset >= buf.length) {
          this.push(null);
          return;
        }
        const end = Math.min(offset + chunkSize, buf.length);
        const slice = buf.subarray(offset, end);
        offset = end;
        this.push(slice);
      },
    });
    writeIdleTimer = setTimeout(() => {
      if (outStream) outStream.destroy();
      if (res.headersSent) res.destroy();
      releaseTicket();
    }, RAW_READ_IDLE_MS);
    outStream.on('data', () => {
      if (writeIdleTimer) writeIdleTimer.refresh();
    });
    res.once('finish', () => {
      res.removeListener('close', onClose);
      releaseTicket();
    });
    outStream.on('error', () => {
      if (res.headersSent) res.destroy();
      releaseTicket();
    });
    return outStream.pipe(res);
  } catch (err) {
    if (err instanceof OfficeAbortedError || ac.signal.aborted) return;
    return sendOfficeError(res, err);
  } finally {
    if (archive) await archive.close().catch(() => {});
    if (!streamingStarted) {
      res.removeListener('close', onClose);
      releaseTicket();
    }
  }
});

/**
 * POST /api/files/open  { path }
 * Open a file/dir with the OS default application (Finder/Explorer's
 * double-click behaviour). On macOS/Linux the path is a plain argv element to
 * `open`/`xdg-open` (no shell). On Windows `cmd /c start` IS parsed by cmd.exe,
 * so a HOME-internal filename containing cmd metachars (& | < > ^ ") could
 * inject — reject those before launching.
 */
router.post('/files/open', async (req, res) => {
  try {
    await ensureHomeRealCached();
    const lexBlocked = precheckProtectedLexical(req.body?.path);
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ error: lexBlocked.error });
    }
    const real = await safePath(req.body?.path);
    if (await isProtectedHomePath(req.body?.path, real)) {
      return res.status(403).json({ error: '该文件受保护,不可经通用文件打开接口访问' });
    }
    const os = platform();
    let cmd, args;
    // `--` 分隔符:文件名以 `-` 开头(如 -foo.txt)时 open/xdg-open 会把它当选项解析,加 -- 强制当路径。
    if (os === 'darwin') { cmd = 'open'; args = ['--', real]; }
    else if (os === 'win32') {
      if (/[&|<>^"]/.test(real)) { const e = new Error('unsafe path for Windows open'); e.status = 400; throw e; }
      cmd = 'cmd'; args = ['/c', 'start', '', real];
    }
    else { cmd = 'xdg-open'; args = ['--', real]; }
    execFile(cmd, args, (err) => {
      // execFile already returned to the event loop; the response was sent
      // optimistically below. Log failures only.
      if (err) console.error('[files/open]', err.message);
    });
    res.json({ ok: true, path: real });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * POST /api/files/reveal  { path }
 * r303: 在系统文件管理器中定位已存在的落盘普通文件。
 * 校验顺序：非法字符 → 剥本地长路径 / 拒 UNC 与设备路径 → 词法前拒 `.`/`..` 段 →
 * 拒 NTFS ADS 与 Windows DOS 保留设备名 → 绝对路径 → checkWorkspacePath 门禁 →
 * !isProtectedArtifactPath → lstat 非符号链与普通文件校验 → revealInFileManager。
 * 所有失败统一返回 { ok: false, code, error }，零路径回显。
 */
const REVEAL_ILLEGAL_CTRL_RE = /[\x00-\x1f\x7f"]/;
router.post('/files/reveal', async (req, res) => {
  const rawPath = req.body?.path;
  if (typeof rawPath !== 'string' || !rawPath || REVEAL_ILLEGAL_CTRL_RE.test(rawPath)) {
    return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: '目标路径无效或包含非法字符' });
  }
  const stripped = stripLocalWinLongPrefix(rawPath);
  if (stripped.isUnsafeNetworkOrDevice) {
    return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '不支持定位网络共享或设备路径' });
  }
  // 词法归一化之前拦截 `.` / `..` 路径段（放行普通文件名点号如 spec.md、v1..v2.md）
  if (hasUnsafeDotSegments(stripped.path)) {
    return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: '路径不允许包含相对路径段' });
  }
  // 拦截 NTFS ADS（非盘符冒号）与 Windows DOS 保留设备名（含多扩展名变体）
  if (hasWindowsReservedOrAds(stripped.path)) {
    return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '路径命中系统保留设备名或非法数据流' });
  }
  if (!isAbsolute(stripped.path)) {
    return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: '必须提供绝对文件路径' });
  }
  // 冷启预热 $HOME / RUNTIME_DIR 真实路径缓存（异步限时），避免自定义软链 $HOME 首调漏预检
  await ensureHomeRealCached();
  // 先于磁盘存在性探测拦截受保护凭据与受管浏览器目录路径，消除 403/404 存在性侧信道
  if (isProtectedArtifactPath(stripped.path, null) || precheckProtectedLexical(stripped.path) || isManagedBrowserProtectedPath(stripped.path)) {
    return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '该路径受安全策略保护，禁止定位' });
  }

  try {
    const gate = await checkWorkspacePath(stripped.path, {
      mustExist: true,
      requireCanonical: true,
      allowUploadDir: false,
    });
    if (!gate.ok) {
      if (gate.code === 'NOT_FOUND') {
        return res.status(404).json({ ok: false, code: 'FILE_REVEAL_NOT_FOUND', error: '目标文件不存在' });
      }
      if (gate.code === 'TIMEOUT') {
        return res.status(504).json({ ok: false, code: 'FILE_REVEAL_TIMEOUT', error: gate.message });
      }
      if (gate.status === 403) {
        return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: gate.message });
      }
      return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: gate.message });
    }

    if (isProtectedArtifactPath(stripped.path, gate.real) || isManagedBrowserProtectedPath(gate.real)) {
      return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '该路径受安全策略保护，禁止定位' });
    }

    // lstat 校验目标自身不是符号链且为普通文件（拒绝目录、FIFO、设备文件、套接字）
    let lexSt;
    try {
      lexSt = await lstat(gate.lexical);
    } catch (e) {
      if (e?.code === 'ENOENT') {
        return res.status(404).json({ ok: false, code: 'FILE_REVEAL_NOT_FOUND', error: '目标文件不存在' });
      }
      return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: '无法检查目标文件状态' });
    }
    if (lexSt.isSymbolicLink()) {
      return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '禁止直接定位符号链接目标' });
    }
    if (!lexSt.isFile()) {
      return res.status(400).json({ ok: false, code: 'FILE_REVEAL_NOT_REGULAR_FILE', error: '仅支持定位普通文件' });
    }

    let realSt;
    try {
      realSt = await lstat(gate.real);
    } catch {
      return res.status(404).json({ ok: false, code: 'FILE_REVEAL_NOT_FOUND', error: '目标文件不存在' });
    }
    if (!realSt.isFile()) {
      return res.status(400).json({ ok: false, code: 'FILE_REVEAL_NOT_REGULAR_FILE', error: '仅支持定位普通文件' });
    }

    await revealInFileManager(gate.real);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[files/reveal] failed:', err?.code || err?.name || 'Error');
    return res.status(500).json({ ok: false, code: 'FILE_REVEAL_FAILED', error: '在文件管理器中定位文件失败' });
  }
});

/**
 * PUT /api/files/write  { path, content }
 * Overwrite an EXISTING text file under $HOME. safePath() requires the path to
 * already resolve (realpath), so this never creates new files or follows a
 * symlink outside $HOME. Size-capped to match the read endpoint's intent.
 */
const MAX_WRITE_BYTES = 5 * 1024 * 1024; // 5MB
router.put('/files/write', async (req, res) => {
  try {
    const { path: p, content } = req.body || {};
    const isLocal = isLocalReq(req);
    if (!isLocal && typeof p === 'string' && await isRemoteSensitiveHomePath(p, null, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'PUT /api/files/write (sensitive dir)');
    }
    if (typeof content !== 'string') {
      return res.status(400).json({ error: 'content (string) required' });
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_WRITE_BYTES) {
      return res.status(413).json({ error: 'file too large to save (>5MB)' });
    }
    await ensureHomeRealCached();
    const lexBlocked = precheckProtectedLexical(p);
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ error: lexBlocked.error });
    }
    const real = await safePath(p);
    if (!isLocal && await isRemoteSensitiveHomePath(p, real, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'PUT /api/files/write (sensitive dir)');
    }
    if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, real)) || await isProtectedHomePath(p, real)) {
      return res.status(403).json({ error: '该文件受保护,请通过对应的设置界面修改(不可经通用文件写覆盖)' });
    }
    const st = await stat(real);
    if (st.isDirectory()) return res.status(400).json({ error: 'not a file' });
    await writeFile(real, content, 'utf-8');
    const after = await stat(real);
    res.json({ ok: true, path: real, size: after.size });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * POST /api/files/delete  { path }
 * Delete a file or directory (recursive). safePath() enforces $HOME / known-
 * workspace containment and requires the path to exist. Protected config
 * files (auth/provider) are refused, same as the write endpoint. The 10s
 * undo window lives in the CLIENT (delayed submit) — by the time this
 * endpoint is hit the deletion is final.
 */
router.post('/files/delete', async (req, res) => {
  try {
    const isLocal = isLocalReq(req);
    if (!isLocal && typeof req.body?.path === 'string' && await isRemoteSensitiveHomePath(req.body.path, null, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'POST /api/files/delete (sensitive dir)');
    }
    await ensureHomeRealCached();
    // 受保护凭据与核心配置文件绝对禁止经通用删除端点删除，优先返回 403（早于 confirm 校验）
    const lexBlocked = precheckProtectedLexical(req.body?.path, { includeAncestors: true });
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ error: lexBlocked.error });
    }
    // 服务端二次确认:删除不可逆,必须显式 confirm:true(前端删除流程带上)。防裸请求/误触发
    // 单发即删(P0 rebind 已由 Host 白名单堵,这是纵深防御)。
    if (req.body?.confirm !== true) {
      return res.status(400).json({ error: '删除需带 confirm:true 确认' });
    }
    const real = await safePath(req.body?.path);
    if (!isLocal && await isRemoteSensitiveHomePath(req.body?.path, real, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'POST /api/files/delete (sensitive dir)');
    }
    // 最后一段是符号链接:只删链接本身(unlink),绝不 rm -rf 其指向的目标目录 —— 即便
    // 目标在工作区内,用户点"删除"意图是删这个链接,不是清空它指向的真实目录。safePath 已
    // 挡住"链接指向工作区外"(逃逸防护),这里再保证指向工作区内的链接也只删链接。
    const orig = resolve(req.body?.path || '');
    const lst = await lstat(orig).catch(() => null);
    if (lst?.isSymbolicLink()) {
      if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, orig)) || await isProtectedHomePath(orig, real, { includeAncestors: true })) {
        return res.status(403).json({ error: '该文件受保护,不可删除' });
      }
      // 防双层软链绕过（如 ~/alias -> ~/.claude 后删除 ~/alias/settings.json 软链自身）
      const parentReal = await realpathWithinLimit(realpathNative, dirname(orig), PATH_GATE_TIMEOUT_MS);
      if (parentReal === REALPATH_TIMED_OUT || typeof parentReal !== 'string' || !parentReal) {
        return res.status(403).json({ error: '该文件受保护,不可删除' });
      }
      const origViaParentReal = join(stripWin32LongPrefix(parentReal), basename(orig));
      if (await isProtectedHomePath(origViaParentReal, real, { includeAncestors: true })) {
        return res.status(403).json({ error: '该文件受保护,不可删除' });
      }
      await unlink(orig);
      return res.json({ ok: true, path: orig });
    }
    if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, real)) || await isProtectedHomePath(req.body?.path, real, { includeAncestors: true })) {
      return res.status(403).json({ error: '该文件受保护,不可删除' });
    }
    // 拒绝删除 HOME 本身/已知工作区根:误触根节点的兜底(树 UI 不给根出删除项,双保险)。
    // Windows 大小写不敏感文件系统 + CLI cwd 常以小写盘符记录(d:\proj)→ real(realpath
    // 已规范盘符/大小写)与 resolve(客户端原串)直接 === 可不匹配,第二道保险悄悄失效;
    // 故 win32 下剥除 \\?\ 前缀后不分大小写比较，并叠加展开后的 homeReal 形成双保险。
    const normCmp = (v) => (process.platform === 'win32' ? stripWin32LongPrefix(v).toLowerCase() : v);
    const sameFsPath = (a, b) => normCmp(a) === normCmp(b);
    const homeRealRaw = await realpathWithinLimit(realpathNative, HOME, PATH_GATE_TIMEOUT_MS);
    if (homeRealRaw === REALPATH_TIMED_OUT) {
      return res.status(403).json({ error: '该目录受保护,不可删除' });
    }
    const homeReal = typeof homeRealRaw === 'string' && homeRealRaw ? stripWin32LongPrefix(homeRealRaw) : null;
    // rootPath 缺失时 resolve('')=server cwd,拿它比较等于没比(P3):只在客户端确实传了 rootPath 时比。
    const rootReal = req.body?.rootPath ? resolve(req.body.rootPath) : null;
    // HOME 永远不许删;项目根目录默认拒绝,仅当前端根删除流程显式带 allowRoot:true
    // (走过"删除项目文件夹"危险确认框)才放行 —— 误触根节点的兜底保留,授权删除放开。
    if (sameFsPath(real, HOME) || (homeReal && sameFsPath(real, homeReal)) || (rootReal && sameFsPath(real, rootReal) && req.body?.allowRoot !== true)) {
      return res.status(400).json({ error: '不允许删除根目录' });
    }
    // maxRetries:Windows 上文件被占用(刚"用默认 App 打开"又删)EBUSY/EPERM 概率高,直接报错。
    await rm(real, { recursive: true, force: false, maxRetries: 3, retryDelay: 100 });
    res.json({ ok: true, path: real });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── 项目目录实时监听 ─────────────────────────────────────────────
// 文件浏览器打开时 POST 项目根,起一个递归 fs.watch(mac FSEvents / Windows
// ReadDirectoryChangesW,均为原生递归,开销小),事件按根聚合去抖 500ms 后走
// 全局 WS 广播 { type: 'project-file-change', root, paths },前端只刷已展开
// 目录。全局 ~/.claude watcher(file-watcher.js)不覆盖项目工作目录,故必须在
// 这里单独监听。
// ponytail: 无 unwatch 端点,watcher 常驻靠 LRU 上限(5 个根)回收;若用户并行
// 开超过 5 个项目的文件树,最久未 watch 的根停止实时刷新(手动刷新仍可用)。
const PROJECT_WATCHERS = new Map(); // root -> { watcher, pending:Set, timer, lastUsed }
const MAX_PROJECT_WATCHERS = 5;
const WATCH_FLUSH_MS = 500;
const WATCH_MAX_PATHS = 200; // 单次 flush 上限(npm install 等风暴场景丢弃多余路径)

function flushProjectEvents(root) {
  const w = PROJECT_WATCHERS.get(root);
  if (!w || !w.pending.size) return;
  const paths = [...w.pending];
  w.pending.clear();
  broadcast({ type: 'project-file-change', root, paths });
}

router.post('/files/watch', async (req, res) => {
  try {
    const isLocal = isLocalReq(req);
    if (!isLocal && typeof req.body?.path === 'string' && await isRemoteSensitiveHomePath(req.body.path, null, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'POST /api/files/watch (sensitive dir)');
    }
    const lexBlocked = precheckProtectedLexical(req.body?.path);
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ error: lexBlocked.error });
    }
    const real = await safePath(req.body?.path);
    if (!isLocal && await isRemoteSensitiveHomePath(req.body?.path, real, { home: HOME })) {
      return sendSensitiveLocalOnly(req, res, 'POST /api/files/watch (sensitive dir)');
    }
    if (isManagedBrowserProtectedPath(real)) {
      return res.status(403).json({ error: '访问拒绝：受管浏览器隔离目录禁止经通用文件接口读写' });
    }
    const st = await stat(real);
    if (!st.isDirectory()) return res.status(400).json({ error: 'not a directory' });
    const existing = PROJECT_WATCHERS.get(real);
    if (existing) { existing.lastUsed = Date.now(); return res.json({ ok: true, root: real }); }
    // LRU 淘汰最久未用的根
    if (PROJECT_WATCHERS.size >= MAX_PROJECT_WATCHERS) {
      let oldest = null;
      for (const [k, v] of PROJECT_WATCHERS) if (!oldest || v.lastUsed < PROJECT_WATCHERS.get(oldest).lastUsed) oldest = k;
      if (oldest) {
        const o = PROJECT_WATCHERS.get(oldest);
        try { o.watcher.close(); } catch {}
        if (o.timer) clearTimeout(o.timer);
        PROJECT_WATCHERS.delete(oldest);
      }
    }
    let watcher;
    try {
      watcher = fsWatch(real, { recursive: true }, (_evt, name) => {
        const w = PROJECT_WATCHERS.get(real);
        if (!w) return;
        if (w.pending.size < WATCH_MAX_PATHS) w.pending.add(name ? join(real, name) : real);
        if (!w.timer) w.timer = setTimeout(() => { w.timer = null; flushProjectEvents(real); }, WATCH_FLUSH_MS);
      });
      watcher.on('error', () => { // 目录被删/权限变化:关掉并移除,前端退回手动刷新
        const w = PROJECT_WATCHERS.get(real);
        if (w) { try { w.watcher.close(); } catch {} if (w.timer) clearTimeout(w.timer); PROJECT_WATCHERS.delete(real); }
      });
    } catch (e) {
      // Linux 不支持 recursive fs.watch 等:实时刷新降级为不可用,不报错砸面板
      return res.json({ ok: false, reason: e.message });
    }
    PROJECT_WATCHERS.set(real, { watcher, pending: new Set(), timer: null, lastUsed: Date.now() });
    res.json({ ok: true, root: real });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

export default router;
