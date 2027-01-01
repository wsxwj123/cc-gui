// r375: 会话产物持久化存储引擎（审阅状态、评论乐观锁、媒体归档与魔数复核、配额与 30 天惰性清理）。
// 强约束：零第三方依赖、零同步 *Sync FS 调用、每次按调用动态求值 homedir()、零真实路径回显。
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rmdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import {
  isKnownArtifactId,
  storedMediaArtifactId,
} from '../utils/artifact-id.js';
import { openRegularFileHandle } from '../utils/byte-range.js';
import { inspectInlineMediaHeader } from '../utils/inline-media-policy.js';
import { renameWithWinRetry } from '../utils/public-disk-cache.js';
import {
  isPathInside,
  PATH_GATE_TIMEOUT_MS,
  realpathOutcome,
} from '../utils/safe-path.js';
import { registerShutdownTask } from '../utils/shutdown.js';
import { isWindowsReservedPathSegment } from '../utils/win-reserved.js';
import { isSessionIdShape } from '../utils/session-id-shape.js';

export const ARTIFACT_PROJECT_HASH_RE = /^[A-Za-z0-9-]+$/;

// 单源媒体注册表（仅 8 项：6 图 + 2 视频，不含音频与矢量图 .svg）
export const ALLOWED_MEDIA_SPECS = Object.freeze(Object.assign(Object.create(null), {
  png: Object.freeze({ ext: 'png', dotExt: '.png', mime: 'image/png', subtype: 'image', rangeSupport: false }),
  jpg: Object.freeze({ ext: 'jpg', dotExt: '.jpg', mime: 'image/jpeg', subtype: 'image', rangeSupport: false }),
  jpeg: Object.freeze({ ext: 'jpeg', dotExt: '.jpeg', mime: 'image/jpeg', subtype: 'image', rangeSupport: false }),
  webp: Object.freeze({ ext: 'webp', dotExt: '.webp', mime: 'image/webp', subtype: 'image', rangeSupport: false }),
  gif: Object.freeze({ ext: 'gif', dotExt: '.gif', mime: 'image/gif', subtype: 'image', rangeSupport: false }),
  avif: Object.freeze({ ext: 'avif', dotExt: '.avif', mime: 'image/avif', subtype: 'image', rangeSupport: false }),
  mp4: Object.freeze({ ext: 'mp4', dotExt: '.mp4', mime: 'video/mp4', subtype: 'video', rangeSupport: true }),
  webm: Object.freeze({ ext: 'webm', dotExt: '.webm', mime: 'video/webm', subtype: 'video', rangeSupport: true }),
}));

export const REVIEW_STATES = Object.freeze(new Set([
  'draft',
  'in_review',
  'approved',
  'changes_requested',
  'resolved',
]));

export const MAX_MEDIA_FILE_BYTES = 16 * 1024 * 1024;        // 单媒体文件上限 16 MiB
export const MAX_SESSION_MEDIA_BYTES = 64 * 1024 * 1024;     // 单会话媒体上限 64 MiB
export const MAX_SESSION_MEDIA_FILES = 100;                  // 单会话媒体文件数上限 100
export const MAX_GLOBAL_MEDIA_BYTES = 1024 * 1024 * 1024;    // 全局媒体上限 1 GiB
export const MAX_METADATA_JSON_BYTES = 1024 * 1024;          // comments.json / review-state.json 各自独立上限 1 MiB
export const MAX_COMMENTS_PER_SESSION = 100;
export const MAX_COMMENT_ID_CODEPOINTS = 64;
export const MAX_COMMENT_TEXT_CODEPOINTS = 2000;
export const MAX_SELECTED_TEXT_CODEPOINTS = 4000;
export const MAX_ANCHOR_SELECTOR_CODEPOINTS = 256;
export const MAX_MEDIA_CONCURRENT_UPLOADS = 2;
export const MEDIA_HEADER_SNIFF_BYTES = 64 * 1024;           // GET 魔数复核固定从偏移 0 读取前 64 KiB
export const EXPIRE_MEDIA_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 天
export const CLEANUP_THROTTLE_MS = 10 * 60 * 1000;           // 10 分钟全局节流
export const CLEANUP_BATCH_LIMIT = 20;                       // 单次惰性清理最多扫描 20 个会话
export const RECONCILE_TTL_MS = 60 * 1000;                   // 60s 后台对账 TTL
export const RECONCILE_TIMEOUT_MS = 2000;                    // 对账超时 2s
export const RECONCILE_MAX_DIRS = 500;
export const RECONCILE_MAX_FILES = 5000;

const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

const RAW_FORBIDDEN_ENC_RE = /%2f|%5c|%00|%2e%2e|\.%2e|%2e\.|%25|\\/i;
const SAFE_ASCII_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PROTO_POLLUTION_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));
const ALLOWED_COMMENT_KEYS = Object.freeze(new Set([
  'id',
  'artifactId',
  'comment',
  'selectedText',
  'anchor',
  'createdAt',
]));
const ALLOWED_ANCHOR_KEYS = Object.freeze(new Set([
  'lineStart',
  'lineEnd',
  'blockIndex',
  'selector',
]));
const ALLOWED_COMMENTS_BODY_KEYS = Object.freeze(new Set([
  'comments',
  'expectedRevision',
]));
const ALLOWED_REVIEW_BODY_KEYS = Object.freeze(new Set([
  'reviewState',
]));
const ALLOWED_MEDIA_BODY_KEYS = Object.freeze(new Set([
  'fileName',
  'mimeType',
  'contentBase64',
]));
const METADATA_FILE_NAMES = Object.freeze(new Set([
  'comments.json',
  'review-state.json',
  'manifest.json',
]));

// O(1) 查表校验标准 Base64 字符集 [A-Za-z0-9+/]（避免长字符串上跑重复分组正则）
const BASE64_CHAR_TABLE = (() => {
  const tbl = new Uint8Array(128);
  for (let c = 65; c <= 90; c += 1) tbl[c] = 1; // A-Z
  for (let c = 97; c <= 122; c += 1) tbl[c] = 1; // a-z
  for (let c = 48; c <= 57; c += 1) tbl[c] = 1; // 0-9
  tbl[43] = 1; // +
  tbl[47] = 1; // /
  return tbl;
})();

export class ArtifactStoreError extends Error {
  constructor(status, code, message, { extra = null, headers = null } = {}) {
    super(message);
    this.name = 'ArtifactStoreError';
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

export function sanitizeLogToken(raw, maxLen = 48) {
  const s = String(raw ?? '').replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}...` : s;
}

export function codePointLength(str) {
  if (typeof str !== 'string') return 0;
  let count = 0;
  for (const _ of str) count += 1;
  return count;
}

export function isPlainObjectNoProto(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(val)) {
    if (PROTO_POLLUTION_KEYS.has(key)) return false;
  }
  return true;
}

export function assertValidSessionStoreParams(projectHash, sessionId) {
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'sessionId 格式无效');
  }
  if (typeof projectHash !== 'string' || !ARTIFACT_PROJECT_HASH_RE.test(projectHash)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'projectHash 格式无效');
  }
}

/**
 * 动态求值产物根目录（永不在模块顶层静态固化 homedir()）。
 */
export function resolveArtifactsRoot(homeOverride = null) {
  const h = (typeof homeOverride === 'string' && homeOverride) ? homeOverride : homedir();
  return join(h, '.claude-gui', 'artifacts');
}

export function resolveSessionArtifactDir(projectHash, sessionId, { home = null } = {}) {
  return join(resolveArtifactsRoot(home), projectHash, sessionId);
}

export function normalizeHomeQueueKey(homeOverride = null, platform = process.platform) {
  const h = (typeof homeOverride === 'string' && homeOverride) ? homeOverride : homedir();
  const unified = h.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return (platform === 'win32' || platform === 'darwin') ? unified.toLowerCase() : unified;
}

// ── 进程内会话写队列、配额账本与并发解码槽位 ──────────────────────────────────────
const sessionWriteChains = new Map(); // queueKey -> Promise
const activeSessionLockKeys = new Set(); // 当前持有写锁的 queueKey
const homeQuotaStates = new Map(); // homeKey -> { globalMediaBytes, reservedBytes, reconciledAt, reconcileInflight, lastCleanupAt, cleanupCursor }
let activeMediaUploadCount = 0;

function getQuotaState(homeOverride = null, platform = process.platform) {
  const key = normalizeHomeQueueKey(homeOverride, platform);
  let state = homeQuotaStates.get(key);
  if (!state) {
    state = {
      globalMediaBytes: 0,
      reservedBytes: 0,
      mutationEpoch: 0,
      reconciledAt: 0,
      reconcileInflight: null,
      lastCleanupAt: 0,
      cleanupCursor: { projectIdx: 0, sessionIdx: 0 },
    };
    homeQuotaStates.set(key, state);
  }
  return state;
}

export function getArtifactStoreRuntimeStats(homeOverride = null) {
  const state = getQuotaState(homeOverride);
  return {
    globalMediaBytes: state.globalMediaBytes,
    reservedBytes: state.reservedBytes,
    mutationEpoch: state.mutationEpoch,
    reconciledAt: state.reconciledAt,
    activeMediaUploadCount,
    activeLockCount: activeSessionLockKeys.size,
  };
}

export function resetArtifactStoreRuntimeStateForTest(homeOverride = null) {
  if (homeOverride) {
    homeQuotaStates.delete(normalizeHomeQueueKey(homeOverride));
  } else {
    homeQuotaStates.clear();
  }
  activeMediaUploadCount = 0;
}

export function withSessionArtifactLock(homeOverride, projectHash, sessionId, fn) {
  const hKey = normalizeHomeQueueKey(homeOverride);
  const qKey = `${hKey}\0${projectHash}\0${sessionId}`;
  const prev = sessionWriteChains.get(qKey) || Promise.resolve();
  let releaseSelf;
  const selfDone = new Promise((resolve) => { releaseSelf = resolve; });
  const tail = prev.then(() => selfDone);
  sessionWriteChains.set(qKey, tail);

  const run = prev.then(async () => {
    activeSessionLockKeys.add(qKey);
    try {
      return await fn();
    } finally {
      activeSessionLockKeys.delete(qKey);
      releaseSelf();
      if (sessionWriteChains.get(qKey) === tail) {
        sessionWriteChains.delete(qKey);
      }
    }
  });
  return run;
}

/**
 * 进程内并发媒体解码槽位获取（上限 2，绑定 res.once('close') 幂等释放）。
 */
export function acquireMediaUploadSlot(res = null, { maxConcurrent = MAX_MEDIA_CONCURRENT_UPLOADS } = {}) {
  if (activeMediaUploadCount >= maxConcurrent) {
    throw new ArtifactStoreError(
      429,
      'ARTIFACT_UPLOAD_BUSY',
      '当前并发上传的媒体任务过多，请稍后重试',
      { headers: { 'Retry-After': '1' } },
    );
  }
  activeMediaUploadCount += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeMediaUploadCount = Math.max(0, activeMediaUploadCount - 1);
    if (res && typeof res.off === 'function') {
      res.off('close', release);
    }
  };
  if (res && typeof res.once === 'function') {
    res.once('close', release);
  }
  return release;
}

// ── 文件名校验、严格 Base64 与 Polyglot 防护 ──────────────────────────────────────

/**
 * 根据原始编码段（可选）与文件名执行确定性 403 / 400 校验，返回整串小写名与单源 spec。
 */
export function validateMediaFileName(rawFileName, { rawEncodedSegment = null } = {}) {
  if (typeof rawEncodedSegment === 'string' && rawEncodedSegment.length > 0) {
    if (RAW_FORBIDDEN_ENC_RE.test(rawEncodedSegment)) {
      throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '媒体文件名包含禁止的编码或路径分隔字符');
    }
  }
  if (typeof rawFileName !== 'string') {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '缺少有效的媒体文件名 fileName');
  }
  if (rawFileName.length === 0) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体文件名不能为空');
  }
  // 403 优先拦截：路径分隔、NUL、冒号/ADS、独立 .. 段、Windows DOS 保留设备名
  if (
    rawFileName.includes('/')
    || rawFileName.includes('\\')
    || rawFileName.includes('\0')
    || rawFileName.includes(':')
    || rawFileName === '..'
    || rawFileName === '.'
  ) {
    throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '媒体文件名包含禁止的路径或设备保留特征');
  }
  if (isWindowsReservedPathSegment(rawFileName)) {
    throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '媒体文件名命中系统保留设备名，已拒绝');
  }

  // 400 参数校验：控制符、前导点、尾点、尾空格、总长 <= 120、严格 ASCII 安全白名单
  if (
    CTRL_CHAR_RE.test(rawFileName)
    || rawFileName.startsWith('.')
    || rawFileName.endsWith('.')
    || rawFileName.endsWith(' ')
    || rawFileName.length > 120
    || !SAFE_ASCII_FILENAME_RE.test(rawFileName)
  ) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体文件名格式不合法（仅允许 ASCII 字母、数字、点、下划线与连字符，不超过 120 字符）');
  }

  const fileNameLower = rawFileName.toLowerCase();
  const lastDot = fileNameLower.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === fileNameLower.length - 1) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体文件缺少受支持的扩展名');
  }
  const ext = fileNameLower.slice(lastDot + 1);
  if (!Object.hasOwn(ALLOWED_MEDIA_SPECS, ext)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '不支持的媒体文件扩展名');
  }
  return {
    fileNameLower,
    spec: ALLOWED_MEDIA_SPECS[ext],
  };
}

/**
 * 拦截伪装为 HTML / SVG / XML / Script 的 Polyglot 头（含 UTF-8/UTF-16 BOM 与前导 ASCII 空白）。
 */
export function hasPolyglotMarkupPrefix(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const slice = buf.subarray(0, Math.min(buf.length, 512));
  let offset = 0;
  let utf16 = false;
  if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
    offset = 3;
  } else if (slice.length >= 2 && ((slice[0] === 0xff && slice[1] === 0xfe) || (slice[0] === 0xfe && slice[1] === 0xff))) {
    offset = 2;
    utf16 = true;
  }
  let text = '';
  if (utf16) {
    const chars = [];
    for (let i = offset; i < slice.length; i += 1) {
      const b = slice[i];
      if (b !== 0) chars.push(String.fromCharCode(b));
    }
    text = chars.join('');
  } else {
    text = slice.subarray(offset).toString('latin1');
  }
  const trimmed = text.replace(/^[\t\n\r\f ]+/, '').toLowerCase();
  return (
    trimmed.startsWith('<svg')
    || trimmed.startsWith('<?xml')
    || trimmed.startsWith('<!doctype')
    || trimmed.startsWith('<html')
    || trimmed.startsWith('<script')
  );
}

/**
 * 严格非空对齐 Base64 校验 + 解码字节上限检查 + MIME/魔数/Polyglot 校验。
 * 顺序：非空 & 禁 data: 前缀 → 严格对齐 Base64（400）→ 解码字节 > maxBytes（413）→ 解码 + MIME + Polyglot + 魔数（400）。
 */
export function decodeAndVerifyMediaUpload({
  fileName,
  mimeType,
  contentBase64,
  maxFileBytes = MAX_MEDIA_FILE_BYTES,
}) {
  const { fileNameLower, spec } = validateMediaFileName(fileName);

  if (typeof mimeType !== 'string' || mimeType.trim().toLowerCase() !== spec.mime) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体 MIME 类型与文件扩展名不匹配');
  }

  if (typeof contentBase64 !== 'string' || contentBase64.length === 0) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体内容 contentBase64 不能为空');
  }
  if (/^data:/i.test(contentBase64)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体内容不允许包含 data: URL 前缀');
  }

  const len = contentBase64.length;
  if ((len & 3) !== 0) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体 Base64 编码长度未按 4 字符对齐');
  }
  let pad = 0;
  if (contentBase64.charCodeAt(len - 1) === 61) {
    pad = 1;
    if (contentBase64.charCodeAt(len - 2) === 61) pad = 2;
  }
  const dataLen = len - pad;
  if (dataLen <= 0) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体 Base64 内容无效');
  }
  for (let i = 0; i < dataLen; i += 1) {
    const code = contentBase64.charCodeAt(i);
    if (code >= 128 || BASE64_CHAR_TABLE[code] !== 1) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体 Base64 内容包含非法字符');
    }
  }

  const decodedBytes = (len / 4) * 3 - pad;
  if (decodedBytes <= 0) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '解码后的媒体内容为空');
  }
  if (decodedBytes > maxFileBytes) {
    throw new ArtifactStoreError(413, 'ARTIFACT_QUOTA_EXCEEDED', '单个媒体文件大小超过 16 MiB 上限');
  }

  const buf = Buffer.from(contentBase64, 'base64');
  if (buf.length !== decodedBytes) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体 Base64 解码字节数校验失败');
  }
  if (hasPolyglotMarkupPrefix(buf)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '检测到疑似脚本或标记语言内容，已拒绝写入媒体产物');
  }
  if (!inspectInlineMediaHeader(spec.ext, buf, buf.length)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体文件内容魔数与扩展名不匹配');
  }

  return { fileNameLower, spec, buf };
}

// ── 路径链防软链 / Windows Junction 与原子落盘原语 ──────────────────────────────

async function ensureDirectoryNoSymlink(dirPath, { create = false } = {}) {
  try {
    const st = await lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '产物存储路径包含非法符号链接或非目录节点');
    }
    return true;
  } catch (err) {
    if (err instanceof ArtifactStoreError) throw err;
    if (err?.code !== 'ENOENT') {
      throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '产物存储路径不可访问');
    }
    if (!create) return false;
  }

  try {
    await mkdir(dirPath, { mode: 0o700 });
  } catch (err) {
    if (err?.code !== 'EEXIST') {
      throw new ArtifactStoreError(500, 'ARTIFACT_STORE_FAILED', '创建产物存储目录失败');
    }
  }
  let st;
  try {
    st = await lstat(dirPath);
  } catch {
    throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '产物存储路径状态校验失败');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '产物存储路径包含非法符号链接或非目录节点');
  }
  if (process.platform !== 'win32') {
    await chmod(dirPath, 0o700).catch(() => {});
  }
  return true;
}

/**
 * 每次读/写/删前对整个存储目录链执行：
 * 1. 逐级 lstat 拦截软链/Windows Junction 与非目录节点；
 * 2. 对最深已存在祖先执行 realpathOutcome 并用 isPathInside 校验锚定在 homeReal / artifactsRootReal 内；
 * 3. 若 create=true，逐级安全创建目录并再次校验 realpathOutcome + isPathInside；
 * 4. 若指定 fileNameLower，对目标文件存在时 lstat 校验 `!isSymbolicLink() && isFile()`。
 */
export async function assertSafeArtifactPathChain(
  homeOverride,
  projectHash,
  sessionId,
  fileNameLower = null,
  { create = false, timeoutMs = PATH_GATE_TIMEOUT_MS } = {},
) {
  const effHome = (typeof homeOverride === 'string' && homeOverride) ? homeOverride : homedir();
  const cguiDir = join(effHome, '.claude-gui');
  const artifactsRoot = join(cguiDir, 'artifacts');
  const projDir = join(artifactsRoot, projectHash);
  const sessDir = join(projDir, sessionId);

  const homeOut = await realpathOutcome(effHome, { timeoutMs, stuckKind: 'gate' });
  if (homeOut.timedOut || !homeOut.real) {
    throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '无法校验存储根路径安全性');
  }
  const homeReal = homeOut.real;

  const chain = [cguiDir, artifactsRoot, projDir, sessDir];
  let deepestExisting = effHome;
  let allExist = true;

  for (const dir of chain) {
    const exists = await ensureDirectoryNoSymlink(dir, { create });
    if (exists) {
      deepestExisting = dir;
    } else {
      allExist = false;
      break;
    }
  }

  const deepestOut = await realpathOutcome(deepestExisting, { timeoutMs, stuckKind: 'gate' });
  if (deepestOut.timedOut || !deepestOut.real) {
    throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '产物目录真实路径校验失败');
  }
  if (!isPathInside(deepestOut.real, homeReal)) {
    throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '产物存储路径越界，已拦截');
  }

  // 当 artifactsRoot 已存在时，进一步确认最深目录锚定在 artifactsRootReal 内（防 projDir/sessDir Junction 逃逸）
  if (deepestExisting === projDir || deepestExisting === sessDir) {
    const rootOut = await realpathOutcome(artifactsRoot, { timeoutMs, stuckKind: 'gate' });
    if (rootOut.timedOut || !rootOut.real || !isPathInside(deepestOut.real, rootOut.real)) {
      throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '会话产物目录越界或指向外部链接，已拦截');
    }
  }

  if (fileNameLower && allExist) {
    const filePath = join(sessDir, fileNameLower);
    try {
      const fst = await lstat(filePath);
      if (fst.isSymbolicLink() || !fst.isFile()) {
        throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '目标产物文件为符号链接或非普通文件，已拦截');
      }
      const fOut = await realpathOutcome(filePath, { timeoutMs, stuckKind: 'gate' });
      if (fOut.timedOut || !fOut.real || !isPathInside(fOut.real, deepestOut.real)) {
        throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '目标产物文件真实路径越界，已拦截');
      }
    } catch (err) {
      if (err instanceof ArtifactStoreError) throw err;
      if (err?.code !== 'ENOENT') {
        throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '目标产物文件状态不可访问');
      }
    }
    return { effHome, sessDir, sessDirReal: deepestOut.real, filePath, exists: allExist };
  }

  return { effHome, sessDir, sessDirReal: allExist ? deepestOut.real : null, filePath: fileNameLower ? join(sessDir, fileNameLower) : null, exists: allExist };
}

async function atomicWriteArtifactFile(sessDir, finalName, dataBufOrStr) {
  const tmpName = `.tmp-${randomUUID()}`;
  const tmpPath = join(sessDir, tmpName);
  const finalPath = join(sessDir, finalName);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
  let fh = null;
  try {
    fh = await open(tmpPath, flags, 0o600);
    await fh.writeFile(dataBufOrStr);
    await fh.sync().catch(() => {});
    if (process.platform !== 'win32') {
      await fh.chmod(0o600).catch(() => {});
    }
    await fh.close();
    fh = null;

    // 覆盖前最后一次核验目标文件不为软链/非普通文件
    try {
      const existing = await lstat(finalPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '目标产物文件为符号链接或非普通文件，已拒绝覆盖');
      }
    } catch (err) {
      if (err instanceof ArtifactStoreError) throw err;
      if (err?.code !== 'ENOENT') throw err;
    }

    await renameWithWinRetry(tmpPath, finalPath);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    if (err instanceof ArtifactStoreError) throw err;
    if (err?.code === 'ELOOP' || err?.code === 'EMLINK') {
      throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '检测到符号链接目标，已拒绝写入');
    }
    throw new ArtifactStoreError(500, 'ARTIFACT_STORE_FAILED', '写入产物文件失败，请稍后重试');
  }
}

async function readSmallJsonFileSafe(filePath, maxBytes = MAX_METADATA_JSON_BYTES) {
  const opened = await openRegularFileHandle(filePath);
  if (!opened.ok) {
    if (opened.kind === 'not_found') return null;
    if (opened.kind === 'forbidden' || opened.kind === 'not_regular') {
      throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '产物元数据文件类型受限');
    }
    return null;
  }
  const { fh, stat } = opened;
  try {
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
      return null;
    }
    const raw = await fh.readFile({ encoding: 'utf-8' });
    const cleaned = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

// ── 全局媒体配额对账（60s TTL + 2s 超时 + 目录/文件上限 + AbortController）────────

export async function reconcileGlobalMediaBytes(homeOverride = null, {
  force = false,
  timeoutMs = RECONCILE_TIMEOUT_MS,
  maxDirs = RECONCILE_MAX_DIRS,
  maxFiles = RECONCILE_MAX_FILES,
} = {}) {
  const state = getQuotaState(homeOverride);
  const now = Date.now();
  if (!force && state.reconciledAt > 0 && now - state.reconciledAt < RECONCILE_TTL_MS) {
    return { reconciled: false, bytes: state.globalMediaBytes };
  }
  if (state.reconcileInflight) {
    return state.reconcileInflight;
  }

  const run = (async () => {
    const epochBefore = state.mutationEpoch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const rootDir = resolveArtifactsRoot(homeOverride);
    let totalBytes = 0;
    let dirsVisited = 0;
    let filesVisited = 0;
    let complete = true;

    try {
      let rootSt;
      try {
        rootSt = await lstat(rootDir);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          if (epochBefore === state.mutationEpoch && state.reservedBytes === 0) {
            state.globalMediaBytes = 0;
            state.reconciledAt = Date.now();
            return { reconciled: true, bytes: 0 };
          }
          return { reconciled: false, bytes: state.globalMediaBytes, skippedByConcurrentMutation: true };
        }
        return { reconciled: false, bytes: state.globalMediaBytes };
      }
      if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
        return { reconciled: false, bytes: state.globalMediaBytes };
      }

      const projEntries = await readdir(rootDir);
      for (const proj of projEntries) {
        if (ac.signal.aborted || dirsVisited >= maxDirs || filesVisited >= maxFiles) {
          complete = false;
          break;
        }
        if (!ARTIFACT_PROJECT_HASH_RE.test(proj)) continue;
        const projPath = join(rootDir, proj);
        let pSt;
        try { pSt = await lstat(projPath); } catch { continue; }
        if (pSt.isSymbolicLink() || !pSt.isDirectory()) continue;
        dirsVisited += 1;

        let sessEntries;
        try { sessEntries = await readdir(projPath); } catch { continue; }
        for (const sid of sessEntries) {
          if (ac.signal.aborted || dirsVisited >= maxDirs || filesVisited >= maxFiles) {
            complete = false;
            break;
          }
          if (!isSessionIdShape(sid)) continue;
          const sessPath = join(projPath, sid);
          let sSt;
          try { sSt = await lstat(sessPath); } catch { continue; }
          if (sSt.isSymbolicLink() || !sSt.isDirectory()) continue;
          dirsVisited += 1;

          let fileEntries;
          try { fileEntries = await readdir(sessPath); } catch { continue; }
          for (const fname of fileEntries) {
            if (ac.signal.aborted || filesVisited >= maxFiles) {
              complete = false;
              break;
            }
            filesVisited += 1;
            if (!isManagedMediaFileName(fname)) continue;
            let fSt;
            try { fSt = await lstat(join(sessPath, fname)); } catch { continue; }
            if (fSt.isSymbolicLink() || !fSt.isFile()) continue;
            totalBytes += fSt.size;
          }
        }
      }

      if (complete) {
        if (epochBefore === state.mutationEpoch && state.reservedBytes === 0) {
          state.globalMediaBytes = Math.max(0, totalBytes);
          state.reconciledAt = Date.now();
          return { reconciled: true, bytes: state.globalMediaBytes };
        }
        return { reconciled: false, bytes: state.globalMediaBytes, skippedByConcurrentMutation: true };
      }
      return { reconciled: false, bytes: state.globalMediaBytes };
    } catch {
      return { reconciled: false, bytes: state.globalMediaBytes };
    } finally {
      clearTimeout(timer);
      state.reconcileInflight = null;
    }
  })();

  state.reconcileInflight = run;
  return run;
}

function isManagedMediaFileName(fname) {
  if (typeof fname !== 'string' || !fname || fname.startsWith('.')) return false;
  if (METADATA_FILE_NAMES.has(fname)) return false;
  const dot = fname.lastIndexOf('.');
  if (dot <= 0 || dot === fname.length - 1) return false;
  const ext = fname.slice(dot + 1).toLowerCase();
  return Object.hasOwn(ALLOWED_MEDIA_SPECS, ext);
}

// ── 一次性会话元数据读取（供 GET /artifacts 零 N+1 合并）────────────────────────

export async function readSessionArtifactMetadataBatch(projectHash, sessionId, { home = null } = {}) {
  const reviewMap = new Map();
  const commentCounts = new Map();
  const storedMedia = [];

  if (!ARTIFACT_PROJECT_HASH_RE.test(String(projectHash || '')) || !isSessionIdShape(String(sessionId || ''))) {
    return { reviewMap, commentCounts, storedMedia, commentsRevision: 0 };
  }

  let check;
  try {
    check = await assertSafeArtifactPathChain(home, projectHash, sessionId, null, { create: false });
  } catch {
    return { reviewMap, commentCounts, storedMedia, commentsRevision: 0 };
  }
  if (!check.exists) {
    return { reviewMap, commentCounts, storedMedia, commentsRevision: 0 };
  }

  const [reviewDoc, commentsDoc, manifestDoc] = await Promise.all([
    readSmallJsonFileSafe(join(check.sessDir, 'review-state.json')).catch(() => null),
    readSmallJsonFileSafe(join(check.sessDir, 'comments.json')).catch(() => null),
    readSmallJsonFileSafe(join(check.sessDir, 'manifest.json')).catch(() => null),
  ]);

  if (reviewDoc && isPlainObjectNoProto(reviewDoc.states)) {
    for (const [aid, entry] of Object.entries(reviewDoc.states)) {
      if (isKnownArtifactId(aid) && entry && REVIEW_STATES.has(entry.reviewState)) {
        reviewMap.set(aid, {
          reviewState: entry.reviewState,
          updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        });
      }
    }
  }

  let commentsRevision = 0;
  if (commentsDoc && Array.isArray(commentsDoc.comments)) {
    if (Number.isSafeInteger(commentsDoc.revision) && commentsDoc.revision >= 0) {
      commentsRevision = commentsDoc.revision;
    }
    for (const c of commentsDoc.comments) {
      if (c && typeof c.artifactId === 'string' && isKnownArtifactId(c.artifactId)) {
        commentCounts.set(c.artifactId, (commentCounts.get(c.artifactId) || 0) + 1);
      }
    }
  }

  // 合并归档媒体条目（以磁盘真实存在的普通非软链媒体为准，防止已被清理的幽灵条）
  const manifestFiles = (manifestDoc && isPlainObjectNoProto(manifestDoc.files)) ? manifestDoc.files : Object.create(null);
  let dirEntries = [];
  try {
    dirEntries = await readdir(check.sessDir);
  } catch {
    dirEntries = [];
  }
  for (const fname of dirEntries) {
    if (!isManagedMediaFileName(fname)) continue;
    const fLower = fname.toLowerCase();
    // 严格确保磁盘文件名本身符合小写安全规范
    if (fname !== fLower || !SAFE_ASCII_FILENAME_RE.test(fLower)) continue;
    let fst;
    try { fst = await lstat(join(check.sessDir, fname)); } catch { continue; }
    if (fst.isSymbolicLink() || !fst.isFile()) continue;
    const ext = fLower.slice(fLower.lastIndexOf('.') + 1);
    const spec = ALLOWED_MEDIA_SPECS[ext];
    if (!spec) continue;
    const mEntry = Object.hasOwn(manifestFiles, fLower) ? manifestFiles[fLower] : null;
    const updatedAtMs = Number.isFinite(mEntry?.updatedAt) ? mEntry.updatedAt : Math.round(fst.mtimeMs);
    storedMedia.push({
      artifactId: storedMediaArtifactId(fLower),
      fileName: fLower,
      mimeType: spec.mime,
      subtype: spec.subtype,
      sizeBytes: fst.size,
      updatedAt: new Date(updatedAtMs).toISOString(),
      mediaUrl: `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/media/${encodeURIComponent(fLower)}?projectHash=${encodeURIComponent(projectHash)}`,
    });
  }

  return { reviewMap, commentCounts, storedMedia, commentsRevision };
}

// ── 评论读写与 Schema 严格校验 ───────────────────────────────────────────────────

export function validateCommentsPayload(body) {
  if (!isPlainObjectNoProto(body)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '评论请求体必须为 JSON 对象');
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_COMMENTS_BODY_KEYS.has(key)) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '评论请求体包含未允许的字段');
    }
  }
  const { comments, expectedRevision } = body;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'expectedRevision 必须为非负整数');
  }
  if (!Array.isArray(comments)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'comments 必须为数组');
  }
  // 先判数量上限，再逐条校验（防超大数组消耗 CPU）
  if (comments.length > MAX_COMMENTS_PER_SESSION) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', `单会话评论数量不能超过 ${MAX_COMMENTS_PER_SESSION} 条`);
  }

  const seenIds = new Set();
  const cleanComments = [];

  for (const item of comments) {
    if (!isPlainObjectNoProto(item)) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '评论条目格式无效');
    }
    for (const key of Object.keys(item)) {
      if (!ALLOWED_COMMENT_KEYS.has(key)) {
        throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '评论条目包含未允许的字段');
      }
    }

    if (typeof item.id !== 'string' || item.id.trim().length === 0 || CTRL_CHAR_RE.test(item.id)) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '评论 id 必须为非空安全字符串');
    }
    if (codePointLength(item.id) > MAX_COMMENT_ID_CODEPOINTS) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', `评论 id 不能超过 ${MAX_COMMENT_ID_CODEPOINTS} 个字符`);
    }
    if (seenIds.has(item.id)) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '评论数组中存在重复的 id');
    }
    seenIds.add(item.id);

    if (!isKnownArtifactId(item.artifactId)) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '评论 artifactId 格式无效');
    }

    if (typeof item.comment !== 'string' || item.comment.trim().length === 0) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '评论正文不能为空');
    }
    if (codePointLength(item.comment) > MAX_COMMENT_TEXT_CODEPOINTS) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', `单条评论正文不能超过 ${MAX_COMMENT_TEXT_CODEPOINTS} 个字符`);
    }

    let cleanSelectedText;
    if (item.selectedText !== undefined) {
      if (typeof item.selectedText !== 'string') {
        throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'selectedText 必须为字符串');
      }
      if (codePointLength(item.selectedText) > MAX_SELECTED_TEXT_CODEPOINTS) {
        throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', `引用片段不能超过 ${MAX_SELECTED_TEXT_CODEPOINTS} 个字符`);
      }
      cleanSelectedText = item.selectedText;
    }

    let cleanAnchor;
    if (item.anchor !== undefined) {
      if (!isPlainObjectNoProto(item.anchor)) {
        throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'anchor 必须为合法对象');
      }
      for (const aKey of Object.keys(item.anchor)) {
        if (!ALLOWED_ANCHOR_KEYS.has(aKey)) {
          throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'anchor 包含未允许的字段');
        }
      }
      cleanAnchor = {};
      if (item.anchor.lineStart !== undefined) {
        if (typeof item.anchor.lineStart !== 'number' || !Number.isSafeInteger(item.anchor.lineStart) || item.anchor.lineStart < 0) {
          throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'anchor.lineStart 必须为非负整数');
        }
        cleanAnchor.lineStart = item.anchor.lineStart;
      }
      if (item.anchor.lineEnd !== undefined) {
        if (typeof item.anchor.lineEnd !== 'number' || !Number.isSafeInteger(item.anchor.lineEnd) || item.anchor.lineEnd < 0) {
          throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'anchor.lineEnd 必须为非负整数');
        }
        cleanAnchor.lineEnd = item.anchor.lineEnd;
      }
      if (cleanAnchor.lineStart !== undefined && cleanAnchor.lineEnd !== undefined && cleanAnchor.lineEnd < cleanAnchor.lineStart) {
        throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'anchor.lineEnd 不能小于 anchor.lineStart');
      }
      if (item.anchor.blockIndex !== undefined) {
        if (typeof item.anchor.blockIndex !== 'number' || !Number.isSafeInteger(item.anchor.blockIndex) || item.anchor.blockIndex < 0) {
          throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'anchor.blockIndex 必须为非负整数');
        }
        cleanAnchor.blockIndex = item.anchor.blockIndex;
      }
      if (item.anchor.selector !== undefined) {
        if (typeof item.anchor.selector !== 'string' || codePointLength(item.anchor.selector) > MAX_ANCHOR_SELECTOR_CODEPOINTS) {
          throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', `anchor.selector 必须为不超过 ${MAX_ANCHOR_SELECTOR_CODEPOINTS} 字符的字符串`);
        }
        cleanAnchor.selector = item.anchor.selector;
      }
    }

    if (typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt)) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'createdAt 必须为有限数字');
    }

    const entry = {
      id: item.id,
      artifactId: item.artifactId,
      comment: item.comment,
      createdAt: item.createdAt,
    };
    if (cleanSelectedText !== undefined) entry.selectedText = cleanSelectedText;
    if (cleanAnchor !== undefined) entry.anchor = cleanAnchor;
    cleanComments.push(entry);
  }

  return { expectedRevision, cleanComments };
}

export async function getSessionArtifactComments(projectHash, sessionId, { home = null } = {}) {
  assertValidSessionStoreParams(projectHash, sessionId);
  const check = await assertSafeArtifactPathChain(home, projectHash, sessionId, null, { create: false });
  if (!check.exists) {
    return { ok: true, revision: 0, updatedAt: 0, comments: [] };
  }
  const doc = await readSmallJsonFileSafe(join(check.sessDir, 'comments.json'));
  if (!doc || !Array.isArray(doc.comments)) {
    return { ok: true, revision: 0, updatedAt: 0, comments: [] };
  }
  return {
    ok: true,
    revision: Number.isSafeInteger(doc.revision) && doc.revision >= 0 ? doc.revision : 0,
    updatedAt: Number.isFinite(doc.updatedAt) ? doc.updatedAt : 0,
    comments: doc.comments,
  };
}

export async function saveSessionArtifactComments(projectHash, sessionId, body, {
  home = null,
  maxCommentsBytes = MAX_METADATA_JSON_BYTES,
} = {}) {
  assertValidSessionStoreParams(projectHash, sessionId);
  const { expectedRevision, cleanComments } = validateCommentsPayload(body);

  return withSessionArtifactLock(home, projectHash, sessionId, async () => {
    const check = await assertSafeArtifactPathChain(home, projectHash, sessionId, 'comments.json', { create: true });
    const commentsPath = join(check.sessDir, 'comments.json');
    const existing = await readSmallJsonFileSafe(commentsPath);
    const curRevision = (existing && Number.isSafeInteger(existing.revision) && existing.revision >= 0)
      ? existing.revision
      : 0;

    if (expectedRevision !== curRevision) {
      throw new ArtifactStoreError(
        409,
        'ARTIFACT_COMMENTS_CONFLICT',
        '评论列表已被其他窗口更新，请先刷新合并',
        { extra: { revision: curRevision } },
      );
    }

    const nextRevision = curRevision + 1;
    const updatedAt = Date.now();
    const nextDoc = {
      schemaVersion: 1,
      revision: nextRevision,
      updatedAt,
      comments: cleanComments,
    };
    const serialized = JSON.stringify(nextDoc);
    if (Buffer.byteLength(serialized, 'utf-8') > maxCommentsBytes) {
      throw new ArtifactStoreError(413, 'ARTIFACT_COMMENTS_TOO_LARGE', '评论草稿数据体积超过 1 MiB 上限');
    }

    await atomicWriteArtifactFile(check.sessDir, 'comments.json', serialized);
    return {
      ok: true,
      revision: nextRevision,
      updatedAt,
      count: cleanComments.length,
    };
  });
}

// ── 审阅状态读写 ─────────────────────────────────────────────────────────────────

export function validateReviewPayload(body) {
  if (!isPlainObjectNoProto(body)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '审阅状态请求体必须为 JSON 对象');
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_REVIEW_BODY_KEYS.has(key)) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '审阅状态请求体包含未允许的字段');
    }
  }
  if (typeof body.reviewState !== 'string' || !REVIEW_STATES.has(body.reviewState)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '审阅状态 reviewState 必须是受支持的五态枚举值');
  }
  return body.reviewState;
}

export async function saveArtifactReviewState(projectHash, sessionId, artifactId, reviewState, {
  home = null,
  maxReviewBytes = MAX_METADATA_JSON_BYTES,
} = {}) {
  assertValidSessionStoreParams(projectHash, sessionId);
  if (!isKnownArtifactId(artifactId)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', 'artifactId 格式无效');
  }
  if (typeof reviewState !== 'string' || !REVIEW_STATES.has(reviewState)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '审阅状态枚举值无效');
  }

  return withSessionArtifactLock(home, projectHash, sessionId, async () => {
    const check = await assertSafeArtifactPathChain(home, projectHash, sessionId, 'review-state.json', { create: true });
    const filePath = join(check.sessDir, 'review-state.json');
    const existing = await readSmallJsonFileSafe(filePath);
    const states = Object.create(null);
    if (existing && isPlainObjectNoProto(existing.states)) {
      for (const [k, v] of Object.entries(existing.states)) {
        if (isKnownArtifactId(k) && v && REVIEW_STATES.has(v.reviewState)) {
          states[k] = {
            reviewState: v.reviewState,
            updatedAt: Number.isFinite(v.updatedAt) ? v.updatedAt : 0,
          };
        }
      }
    }
    const updatedAt = Date.now();
    states[artifactId] = { reviewState, updatedAt };
    const nextDoc = {
      schemaVersion: 1,
      updatedAt,
      states,
    };
    const serialized = JSON.stringify(nextDoc);
    if (Buffer.byteLength(serialized, 'utf-8') > maxReviewBytes) {
      throw new ArtifactStoreError(413, 'ARTIFACT_QUOTA_EXCEEDED', '审阅状态记录超过 1 MiB 上限');
    }

    await atomicWriteArtifactFile(check.sessDir, 'review-state.json', serialized);
    return {
      ok: true,
      artifactId,
      reviewState,
      updatedAt,
    };
  });
}

// ── 媒体归档写入与安全流式读取 ───────────────────────────────────────────────────

export async function saveSessionArtifactMedia(projectHash, sessionId, payload, {
  home = null,
  limits = {},
} = {}) {
  assertValidSessionStoreParams(projectHash, sessionId);
  if (!isPlainObjectNoProto(payload)) {
    throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体上传请求体必须为 JSON 对象');
  }
  for (const key of Object.keys(payload)) {
    if (!ALLOWED_MEDIA_BODY_KEYS.has(key)) {
      throw new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '媒体上传请求体包含未允许的字段');
    }
  }
  const maxFileBytes = limits.maxFileBytes ?? MAX_MEDIA_FILE_BYTES;
  const maxSessionBytes = limits.maxSessionBytes ?? MAX_SESSION_MEDIA_BYTES;
  const maxSessionFiles = limits.maxSessionFiles ?? MAX_SESSION_MEDIA_FILES;
  const maxGlobalBytes = limits.maxGlobalBytes ?? MAX_GLOBAL_MEDIA_BYTES;

  const { fileNameLower, spec, buf } = decodeAndVerifyMediaUpload({
    fileName: payload.fileName,
    mimeType: payload.mimeType,
    contentBase64: payload.contentBase64,
    maxFileBytes,
  });

  // 触发后台/首次对账（仅在超 60s TTL 或首次时执行）
  await reconcileGlobalMediaBytes(home);

  return withSessionArtifactLock(home, projectHash, sessionId, async () => {
    const check = await assertSafeArtifactPathChain(home, projectHash, sessionId, fileNameLower, { create: true });
    const state = getQuotaState(home);

    // 扫描当前会话已有受控媒体文件，统计现有大小与文件数
    let entries = [];
    try {
      entries = await readdir(check.sessDir);
    } catch {
      entries = [];
    }
    let sessionMediaBytes = 0;
    let sessionMediaCount = 0;
    let existingFileSize = null;
    for (const fname of entries) {
      if (!isManagedMediaFileName(fname)) continue;
      let st;
      try { st = await lstat(join(check.sessDir, fname)); } catch { continue; }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      sessionMediaBytes += st.size;
      sessionMediaCount += 1;
      if (fname.toLowerCase() === fileNameLower) {
        existingFileSize = st.size;
      }
    }

    const isOverwrite = existingFileSize !== null;
    const delta = buf.length - (existingFileSize || 0);
    if (!isOverwrite && sessionMediaCount + 1 > maxSessionFiles) {
      throw new ArtifactStoreError(413, 'ARTIFACT_QUOTA_EXCEEDED', `单会话媒体文件数量已达上限（${maxSessionFiles} 个）`);
    }
    if (sessionMediaBytes + delta > maxSessionBytes) {
      throw new ArtifactStoreError(413, 'ARTIFACT_QUOTA_EXCEEDED', '单会话媒体缓存空间超过 64 MiB 上限');
    }

    // 关键不变式：预留量恒非负 Math.max(0, delta)，防止同名覆写变小令 reservedBytes 变负
    const reserve = Math.max(0, delta);
    if (state.globalMediaBytes + state.reservedBytes + reserve > maxGlobalBytes) {
      throw new ArtifactStoreError(413, 'ARTIFACT_QUOTA_EXCEEDED', '全局媒体缓存空间超过 1 GiB 上限');
    }

    state.reservedBytes += reserve;
    let committed = false;
    try {
      await atomicWriteArtifactFile(check.sessDir, fileNameLower, buf);

      // 媒体文件原子 rename 成功后立即同步扣减预留并按有符号 delta 更新全局配额与 mutationEpoch，
      // 避免后续 manifest.json 写失败导致已落盘字节漏算。
      state.reservedBytes = Math.max(0, state.reservedBytes - reserve);
      state.globalMediaBytes = Math.max(0, state.globalMediaBytes + delta);
      state.mutationEpoch += 1;
      committed = true;

      // 同步更新 manifest.json（写失败降级记脱敏日志，不回滚已落盘媒体与配额账本）
      try {
        const manifestPath = join(check.sessDir, 'manifest.json');
        const prevManifest = await readSmallJsonFileSafe(manifestPath);
        const filesMap = Object.create(null);
        if (prevManifest && isPlainObjectNoProto(prevManifest.files)) {
          for (const [k, v] of Object.entries(prevManifest.files)) {
            if (isManagedMediaFileName(k) && v && typeof v === 'object') {
              filesMap[k.toLowerCase()] = v;
            }
          }
        }
        const nowMs = Date.now();
        filesMap[fileNameLower] = {
          fileName: fileNameLower,
          mimeType: spec.mime,
          subtype: spec.subtype,
          sizeBytes: buf.length,
          updatedAt: nowMs,
        };
        const nextManifest = {
          schemaVersion: 1,
          updatedAt: nowMs,
          files: filesMap,
        };
        await atomicWriteArtifactFile(check.sessDir, 'manifest.json', JSON.stringify(nextManifest));
      } catch (manifestErr) {
        console.warn(`[artifacts/media] 更新 manifest.json 失败已降级 code=${sanitizeLogToken(manifestErr?.code || manifestErr?.name)}`);
      }
    } finally {
      if (!committed) {
        state.reservedBytes = Math.max(0, state.reservedBytes - reserve);
      }
    }

    const artifactId = storedMediaArtifactId(fileNameLower);
    const mediaUrl = `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/media/${encodeURIComponent(fileNameLower)}?projectHash=${encodeURIComponent(projectHash)}`;
    return {
      ok: true,
      artifactId,
      fileName: fileNameLower,
      sizeBytes: buf.length,
      mediaUrl,
    };
  });
}

/**
 * 打开归档媒体文件并固定从偏移 0 读取前 64 KiB 进行魔数复核。
 * 调用方负责在流式发送完成或错误后关闭返回的 `fh`。
 */
export async function openStoredMediaForRead(projectHash, sessionId, rawFileName, {
  rawEncodedSegment = null,
  home = null,
} = {}) {
  assertValidSessionStoreParams(projectHash, sessionId);
  const { fileNameLower, spec } = validateMediaFileName(rawFileName, { rawEncodedSegment });
  const check = await assertSafeArtifactPathChain(home, projectHash, sessionId, fileNameLower, { create: false });
  if (!check.exists || !check.filePath) {
    throw new ArtifactStoreError(404, 'ARTIFACT_NOT_FOUND', '指定的媒体产物不存在');
  }

  const opened = await openRegularFileHandle(check.filePath);
  if (!opened.ok) {
    if (opened.kind === 'not_found') {
      throw new ArtifactStoreError(404, 'ARTIFACT_NOT_FOUND', '指定的媒体产物不存在');
    }
    throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '目标媒体文件受安全策略拦截');
  }

  const { fh, stat } = opened;
  try {
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      await fh.close().catch(() => {});
      throw new ArtifactStoreError(403, 'ARTIFACT_FORBIDDEN', '目标媒体文件大小异常');
    }

    // 固定从文件偏移 0 读取前 64 KiB 头窗口复核魔数（与 Range 偏移无关）
    let headerValid = false;
    if (size > 0) {
      const readLen = Math.min(size, MEDIA_HEADER_SNIFF_BYTES);
      const headerBuf = Buffer.allocUnsafe(readLen);
      let totalRead = 0;
      while (totalRead < readLen) {
        const { bytesRead } = await fh.read(headerBuf, totalRead, readLen - totalRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      const actualBuf = totalRead === readLen ? headerBuf : headerBuf.subarray(0, totalRead);
      headerValid = !hasPolyglotMarkupPrefix(actualBuf)
        && inspectInlineMediaHeader(spec.ext, actualBuf, size);
    }

    return {
      fh,
      stat,
      size,
      spec,
      fileNameLower,
      headerValid,
    };
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

// ── 缓存媒体清理（DELETE .../storage）与会话永久删除联动清理 ─────────────────────

/**
 * 仅清理本会话受控缓存媒体文件与遗留 `.tmp-*` 临时文件（保留 comments.json 与 review-state.json）。
 */
export async function clearSessionArtifactMediaStorage(projectHash, sessionId, { home = null } = {}) {
  assertValidSessionStoreParams(projectHash, sessionId);

  return withSessionArtifactLock(home, projectHash, sessionId, async () => {
    const check = await assertSafeArtifactPathChain(home, projectHash, sessionId, null, { create: false });
    if (!check.exists) {
      return { ok: true, deletedFiles: 0, freedBytes: 0 };
    }

    let entries;
    try {
      entries = await readdir(check.sessDir);
    } catch (err) {
      if (err?.code === 'ENOENT') return { ok: true, deletedFiles: 0, freedBytes: 0 };
      throw new ArtifactStoreError(500, 'ARTIFACT_STORE_FAILED', '读取会话缓存目录失败');
    }

    let deletedFiles = 0;
    let freedBytes = 0;
    const state = getQuotaState(home);

    for (const fname of entries) {
      const isTmp = fname.startsWith('.tmp-');
      const isMedia = isManagedMediaFileName(fname);
      if (!isTmp && !isMedia) continue;

      const fullPath = join(check.sessDir, fname);
      let st;
      try { st = await lstat(fullPath); } catch { continue; }
      if (st.isSymbolicLink() || !st.isFile()) continue;

      try {
        await unlink(fullPath);
        if (isMedia) {
          deletedFiles += 1;
          // unlink 成功后立即同步扣减全局账本并递增 mutationEpoch，消除 manifest 写入前的对账竞态窗口
          state.globalMediaBytes = Math.max(0, state.globalMediaBytes - st.size);
          state.mutationEpoch += 1;
        }
        freedBytes += st.size;
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          console.warn(`[artifacts] 清理缓存文件失败 code=${sanitizeLogToken(err?.code || err?.name)}`);
        }
      }
    }

    // 同步清空 manifest.json 中的 files 索引，保留 comments.json 与 review-state.json
    const manifestPath = join(check.sessDir, 'manifest.json');
    let hasManifest = false;
    try {
      const mSt = await lstat(manifestPath);
      hasManifest = !mSt.isSymbolicLink() && mSt.isFile();
    } catch { /* ENOENT */ }
    if (hasManifest) {
      const nextManifest = { schemaVersion: 1, updatedAt: Date.now(), files: {} };
      await atomicWriteArtifactFile(check.sessDir, 'manifest.json', JSON.stringify(nextManifest)).catch(() => {});
    }

    return { ok: true, deletedFiles, freedBytes };
  });
}

/**
 * 永久删除会话时联动清理产物目录：
 * - 在写队列锁内执行；
 * - 强校验 projectHash/sessionId 与整条路径链防软链/Junction；
 * - 逐项 lstat 核验 `!isSymbolicLink() && isFile()`，仅删白名单文件（含 `.tmp-*`），绝不递归盲删未知子目录；
 * - 仅在空目录时执行 rmdir；立即扣减 globalMediaBytes。
 */
export async function deleteSessionArtifactStorage(projectHash, sessionId, { home = null } = {}) {
  if (typeof projectHash !== 'string' || !ARTIFACT_PROJECT_HASH_RE.test(projectHash)) {
    return { deletedFiles: 0, freedBytes: 0, skipped: true };
  }
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) {
    return { deletedFiles: 0, freedBytes: 0, skipped: true };
  }

  return withSessionArtifactLock(home, projectHash, sessionId, async () => {
    let check;
    try {
      check = await assertSafeArtifactPathChain(home, projectHash, sessionId, null, { create: false });
    } catch (err) {
      console.warn(`[artifacts] 删除会话产物目录安全预检拒绝 code=${sanitizeLogToken(err?.code || err?.name)}`);
      return { deletedFiles: 0, freedBytes: 0, skipped: true };
    }
    if (!check.exists) {
      return { deletedFiles: 0, freedBytes: 0, skipped: false };
    }

    let entries;
    try {
      entries = await readdir(check.sessDir);
    } catch {
      return { deletedFiles: 0, freedBytes: 0, skipped: true };
    }

    let deletedFiles = 0;
    let freedBytes = 0;
    const state = getQuotaState(home);

    for (const fname of entries) {
      const isAllowed = METADATA_FILE_NAMES.has(fname)
        || fname.startsWith('.tmp-')
        || isManagedMediaFileName(fname);
      if (!isAllowed) continue;

      const fullPath = join(check.sessDir, fname);
      let st;
      try { st = await lstat(fullPath); } catch { continue; }
      if (st.isSymbolicLink() || !st.isFile()) continue;

      try {
        await unlink(fullPath);
        deletedFiles += 1;
        freedBytes += st.size;
        if (isManagedMediaFileName(fname)) {
          state.globalMediaBytes = Math.max(0, state.globalMediaBytes - st.size);
          state.mutationEpoch += 1;
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          console.warn(`[artifacts] 删除会话产物文件失败 code=${sanitizeLogToken(err?.code || err?.name)}`);
        }
      }
    }

    // 仅空目录时执行 rmdir，绝不递归盲删未知子目录
    await rmdir(check.sessDir).catch(() => {});
    const projDir = dirname(check.sessDir);
    await rmdir(projDir).catch(() => {});

    return { deletedFiles, freedBytes, skipped: false };
  });
}

// ── 30 天惰性清理（10 分钟节流 + 二层轮转游标 + 归档 Fail-Safe）────────────────

function resolveArchiveCheckProjectsDirs(effHome, explicitHome, explicitProjectsDir) {
  if (typeof explicitProjectsDir === 'string' && explicitProjectsDir.trim()) {
    return [explicitProjectsDir.trim()];
  }
  const dirs = [join(effHome, '.claude', 'projects')];
  const hasExplicitHome = typeof explicitHome === 'string' && explicitHome.trim().length > 0;
  if (!hasExplicitHome) {
    const envCfg = typeof process.env.CLAUDE_CONFIG_DIR === 'string' ? process.env.CLAUDE_CONFIG_DIR.trim() : '';
    if (envCfg && isAbsolute(envCfg)) {
      const customProjectsDir = join(envCfg, 'projects');
      if (!dirs.includes(customProjectsDir)) {
        dirs.push(customProjectsDir);
      }
    }
  }
  return dirs;
}

async function isSessionArchivedFailSafe(projectsDirs, projectHash, sessionId) {
  const dirs = Array.isArray(projectsDirs) ? projectsDirs : [projectsDirs];
  for (const pDir of dirs) {
    if (!pDir) continue;
    const archivedMarker = join(pDir, projectHash, `${sessionId}.jsonl.archived`);
    try {
      await lstat(archivedMarker);
      return true; // 任一目录命中归档标记 → 豁免清理
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      return true; // 任一目录读出错（非 ENOENT）时 Fail-Safe 跳过，宁可不清理也不误清归档会话
    }
  }
  return false;
}

/**
 * 30 天惰性过期缓存媒体清理：
 * - 全局 10 分钟节流（可通过 force: true 绕过节流供单测调用）；
 * - (projectHash, sessionId) 二层轮转游标，单次最多扫 20 项；
 * - 跳过 currentSessionId、写锁活跃项与归档会话（兼容 CLAUDE_CONFIG_DIR 与默认目录双查，出错 Fail-Safe 跳过）；
 * - 仅当 manifest.updatedAt、所有缓存媒体 mtime、comments.json mtime、review-state.json mtime 均超过 30 天时才清理缓存媒体。
 */
export async function runLazyExpiredMediaCleanup({
  home = null,
  projectsDir = null,
  currentSessionId = null,
  nowMs = Date.now(),
  maxAgeMs = EXPIRE_MEDIA_AGE_MS,
  batchLimit = CLEANUP_BATCH_LIMIT,
  throttleMs = CLEANUP_THROTTLE_MS,
  force = false,
  fsOps = null,
} = {}) {
  const unlinkFile = typeof fsOps?.unlinkFile === 'function' ? fsOps.unlinkFile : unlink;
  const state = getQuotaState(home);
  if (!force && state.lastCleanupAt > 0 && nowMs - state.lastCleanupAt < throttleMs) {
    return { ran: false, scanned: 0, cleanedSessions: 0, deletedFiles: 0, freedBytes: 0 };
  }
  state.lastCleanupAt = nowMs;

  const effHome = (typeof home === 'string' && home) ? home : homedir();
  const archiveCheckDirs = resolveArchiveCheckProjectsDirs(effHome, home, projectsDir);
  const rootDir = resolveArtifactsRoot(effHome);

  let rootSt;
  try { rootSt = await lstat(rootDir); } catch { return { ran: true, scanned: 0, cleanedSessions: 0, deletedFiles: 0, freedBytes: 0 }; }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { ran: true, scanned: 0, cleanedSessions: 0, deletedFiles: 0, freedBytes: 0 };
  }

  let projList;
  try {
    projList = (await readdir(rootDir)).filter((p) => ARTIFACT_PROJECT_HASH_RE.test(p)).sort();
  } catch {
    return { ran: true, scanned: 0, cleanedSessions: 0, deletedFiles: 0, freedBytes: 0 };
  }
  if (projList.length === 0) {
    state.cleanupCursor = { projectIdx: 0, sessionIdx: 0 };
    return { ran: true, scanned: 0, cleanedSessions: 0, deletedFiles: 0, freedBytes: 0 };
  }

  let { projectIdx, sessionIdx } = state.cleanupCursor;
  if (projectIdx >= projList.length) {
    projectIdx = 0;
    sessionIdx = 0;
  }

  let scanned = 0;
  let cleanedSessions = 0;
  let deletedFiles = 0;
  let freedBytes = 0;
  const hKey = normalizeHomeQueueKey(effHome);
  const cutoffMs = nowMs - maxAgeMs;

  while (scanned < batchLimit && projectIdx < projList.length) {
    const projHash = projList[projectIdx];
    const projPath = join(rootDir, projHash);
    let pSt;
    try { pSt = await lstat(projPath); } catch { pSt = null; }
    if (!pSt || pSt.isSymbolicLink() || !pSt.isDirectory()) {
      projectIdx += 1;
      sessionIdx = 0;
      continue;
    }

    let sessList;
    try {
      sessList = (await readdir(projPath)).filter((s) => isSessionIdShape(s)).sort();
    } catch {
      projectIdx += 1;
      sessionIdx = 0;
      continue;
    }

    if (sessionIdx >= sessList.length) {
      projectIdx += 1;
      sessionIdx = 0;
      continue;
    }

    while (scanned < batchLimit && sessionIdx < sessList.length) {
      const sid = sessList[sessionIdx];
      sessionIdx += 1;
      scanned += 1;

      if (currentSessionId && sid.toLowerCase() === String(currentSessionId).toLowerCase()) continue;
      if (activeSessionLockKeys.has(`${hKey}\0${projHash}\0${sid}`)) continue;
      if (await isSessionArchivedFailSafe(archiveCheckDirs, projHash, sid)) continue;

      const res = await withSessionArtifactLock(effHome, projHash, sid, async () => {
        let check;
        try {
          check = await assertSafeArtifactPathChain(effHome, projHash, sid, null, { create: false });
        } catch {
          return { cleaned: false, deletedFiles: 0, freedBytes: 0 };
        }
        if (!check.exists) return { cleaned: false, deletedFiles: 0, freedBytes: 0 };

        let entries;
        try { entries = await readdir(check.sessDir); } catch { return { cleaned: false, deletedFiles: 0, freedBytes: 0 }; }

        const mediaTargets = [];
        const tmpTargets = [];
        let latestActivityMs = 0;

        // 1. manifest.updatedAt
        const manifestDoc = await readSmallJsonFileSafe(join(check.sessDir, 'manifest.json')).catch(() => null);
        if (manifestDoc && Number.isFinite(manifestDoc.updatedAt)) {
          latestActivityMs = Math.max(latestActivityMs, manifestDoc.updatedAt);
        }

        // 2. 检查所有媒体、comments.json 与 review-state.json 的 mtime
        for (const fname of entries) {
          const full = join(check.sessDir, fname);
          let st;
          try { st = await lstat(full); } catch { continue; }
          if (st.isSymbolicLink() || !st.isFile()) continue;

          if (fname === 'comments.json' || fname === 'review-state.json') {
            latestActivityMs = Math.max(latestActivityMs, st.mtimeMs);
          } else if (isManagedMediaFileName(fname)) {
            latestActivityMs = Math.max(latestActivityMs, st.mtimeMs);
            mediaTargets.push({ fname, full, size: st.size });
          } else if (fname.startsWith('.tmp-')) {
            tmpTargets.push({ fname, full, size: st.size, mtimeMs: st.mtimeMs });
          }
        }

        if (mediaTargets.length === 0 && tmpTargets.length === 0) {
          return { cleaned: false, deletedFiles: 0, freedBytes: 0 };
        }
        // 所有时间戳均必须早于 30 天前
        if (latestActivityMs > cutoffMs) {
          return { cleaned: false, deletedFiles: 0, freedBytes: 0 };
        }

        let sDeleted = 0;
        let sFreed = 0;
        const removedNames = new Set();
        const failedNames = new Set();
        for (const t of mediaTargets) {
          try {
            await unlinkFile(t.full);
            removedNames.add(t.fname);
            sDeleted += 1;
            sFreed += t.size;
            state.globalMediaBytes = Math.max(0, state.globalMediaBytes - t.size);
            state.mutationEpoch += 1;
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              removedNames.add(t.fname);
            } else {
              failedNames.add(t.fname);
            }
          }
        }
        for (const t of tmpTargets) {
          if (t.mtimeMs <= cutoffMs) {
            try {
              await unlinkFile(t.full);
              sFreed += t.size;
            } catch { /* ignore */ }
          }
        }

        if (sDeleted > 0 || removedNames.size > 0) {
          let nextFiles = {};
          if (failedNames.size > 0 && manifestDoc && isPlainObjectNoProto(manifestDoc.files)) {
            nextFiles = {};
            for (const [k, v] of Object.entries(manifestDoc.files)) {
              if (!removedNames.has(k)) {
                nextFiles[k] = v;
              }
            }
          }
          const nextManifest = { schemaVersion: 1, updatedAt: nowMs, files: nextFiles };
          await atomicWriteArtifactFile(check.sessDir, 'manifest.json', JSON.stringify(nextManifest)).catch(() => {});
        }
        return { cleaned: sDeleted > 0, deletedFiles: sDeleted, freedBytes: sFreed };
      });

      if (res.cleaned) cleanedSessions += 1;
      deletedFiles += res.deletedFiles;
      freedBytes += res.freedBytes;
    }

    if (sessionIdx >= sessList.length) {
      projectIdx += 1;
      sessionIdx = 0;
    }
  }

  if (projectIdx >= projList.length) {
    projectIdx = 0;
    sessionIdx = 0;
  }
  state.cleanupCursor = { projectIdx, sessionIdx };

  return { ran: true, scanned, cleanedSessions, deletedFiles, freedBytes };
}

// ── 周期清理定时器（.unref() + registerShutdownTask phase: 'kill'）───────────────
let periodicCleanupTimer = null;
let shutdownRegistered = false;

export function startPeriodicArtifactCleanup(intervalMs = CLEANUP_THROTTLE_MS) {
  if (periodicCleanupTimer) return;
  periodicCleanupTimer = setInterval(() => {
    void runLazyExpiredMediaCleanup().catch(() => {});
  }, intervalMs);
  if (typeof periodicCleanupTimer.unref === 'function') {
    periodicCleanupTimer.unref();
  }
  if (!shutdownRegistered) {
    shutdownRegistered = true;
    registerShutdownTask('artifact-store-cleanup-timer', () => {
      stopPeriodicArtifactCleanup();
    }, { phase: 'kill' });
  }
}

export function stopPeriodicArtifactCleanup() {
  if (periodicCleanupTimer) {
    clearInterval(periodicCleanupTimer);
    periodicCleanupTimer = null;
  }
}
