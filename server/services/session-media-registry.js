// r361b: 纯本机模式通道 ⑤ — 本会话权威单文件授权注册表（零新增第三方依赖）。
// 严格限定 5 项白名单工具（Write / Edit / MultiEdit / SendUserFile / present_files），
// 支持轨 A 实时流（含 init 前暂存迁移与在途 Promise 等待）与轨 B 分文件增量水合（含子代理与 64 MiB 冷读窗口）。
import os from 'node:os';
import path from 'node:path';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { scanJsonlRange } from '../utils/jsonl-parser.js';
import {
  PATH_GATE_TIMEOUT_MS,
  projectDirNameOf,
  realpathOutcome,
  statWithin,
  stripWin32LongPrefix,
} from '../utils/safe-path.js';
import {
  INLINE_MEDIA_MAX_PATH_LEN,
  getInlineMediaSpec,
  hasControlChars,
  hasDisallowedAdsOrColon,
  hasDotDotRawSegment,
  hasEncodedPathSeparator,
  hasReservedWindowsDeviceName,
  hasUnsafeDoubleSlashOrDevicePrefix,
  isProtectedInlineMediaPath,
  isProtectedRuntimeLexical,
  normalizeRealPathForMatch,
} from '../utils/inline-media-policy.js';

export const SESSION_MEDIA_ALLOWED_TOOLS = Object.freeze(new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'SendUserFile',
  'present_files',
]));

const DELIVERY_TOOLS = new Set(['SendUserFile', 'present_files']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SESSIONS = 64;
const MAX_FILES_PER_SESSION = 256;
const MAX_PENDING_TOOL_USES = 512;
const MAX_FILE_WATERMARKS = 128;
const MAX_FILE_PATH_CACHE = 256;
const MAX_NEG_CACHE = 128;
const NEG_CACHE_TTL_MS = 30_000;
const MAX_SUBAGENT_FILES = 64;
const COLD_READ_MAX_BYTES = 64 * 1024 * 1024;
const COLD_HEAD_BYTES = 256 * 1024;
const DEFAULT_INFLIGHT_WAIT_MS = 1500;

// 字节级快筛关键字（任一命中才 JSON.parse，大幅降低超大 JSONL 扫描开销）
const FAST_LINE_NEEDLES = [
  Buffer.from('"Write"'),
  Buffer.from('"Edit"'),
  Buffer.from('"MultiEdit"'),
  Buffer.from('"SendUserFile"'),
  Buffer.from('"present_files"'),
  Buffer.from('"tool_result"'),
  Buffer.from('"cwd"'),
];

// 依赖反转注册桥：由 session-reader.js 顶层注入 findSessionFile，规避 ESM 循环导入 TDZ
let sessionFileLocatorBridge = null;
export function registerSessionFileLocator(fn) {
  sessionFileLocatorBridge = typeof fn === 'function' ? fn : null;
}

export function isUuidSessionId(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

// ── 有界内存结构 ──────────────────────────────────────────────────────────────
// sessionId (lowercase) -> {
//   expectedReals: Map<string, number>,  // LRU/FIFO (上限 256，命中或重写移至队尾)
//   pendingToolUses: Map<string, { toolName, paths, cwd }>, // FIFO 上限 512
//   fileWatermarks: Map<string, { mtimeMs: number, size: number, endOffset: number, lastCwd: string | null }>,
// }
const sessionEntries = new Map();
// slot 对象 -> { pendingToolUses: Map, bufferedDeliveries: Array<{ rawPath, cwd }> }（init 前暂存）
const preInitSlotBuffers = new WeakMap();
// sessionId (lowercase) -> Set<Promise<void>>（轨 A 异步 realpath 入表竞态护栏）
const inFlightRegistrations = new Map();
// sessionId (lowercase) -> Promise<void>（轨 B single-flight 并发合并）
const inFlightHydrations = new Map();
// sessionId (lowercase) -> mainFilePath（上限 256 项 LRU）
const sessionFilePathCache = new Map();
// sessionId (lowercase) -> expiresAt（30s 负缓存，上限 128 项 LRU）
const sessionNotFoundNegCache = new Map();

function sidKeyOf(sessionId) {
  return typeof sessionId === 'string' ? sessionId.toLowerCase() : '';
}

function getOrCreateSessionEntry(sessionId) {
  const key = sidKeyOf(sessionId);
  if (!key) return null;
  let entry = sessionEntries.get(key);
  if (entry) {
    // 命中保鲜（LRU）
    sessionEntries.delete(key);
    sessionEntries.set(key, entry);
    return entry;
  }
  while (sessionEntries.size >= MAX_SESSIONS) {
    const oldestKey = sessionEntries.keys().next().value;
    if (oldestKey === undefined) break;
    sessionEntries.delete(oldestKey);
  }
  entry = {
    expectedReals: new Map(),
    pendingToolUses: new Map(),
    fileWatermarks: new Map(),
  };
  sessionEntries.set(key, entry);
  return entry;
}

function addExpectedRealToEntry(entry, normalizedReal) {
  if (!entry || !normalizedReal) return;
  if (entry.expectedReals.has(normalizedReal)) {
    entry.expectedReals.delete(normalizedReal);
  } else if (entry.expectedReals.size >= MAX_FILES_PER_SESSION) {
    const oldest = entry.expectedReals.keys().next().value;
    if (oldest !== undefined) entry.expectedReals.delete(oldest);
  }
  entry.expectedReals.set(normalizedReal, Date.now());
}

function setPendingToolUse(pendingMap, toolUseId, payload) {
  if (!pendingMap || typeof toolUseId !== 'string' || !toolUseId) return;
  if (pendingMap.has(toolUseId)) {
    pendingMap.delete(toolUseId);
  } else if (pendingMap.size >= MAX_PENDING_TOOL_USES) {
    const oldest = pendingMap.keys().next().value;
    if (oldest !== undefined) pendingMap.delete(oldest);
  }
  pendingMap.set(toolUseId, payload);
}

function setFileWatermark(entry, filePath, watermark) {
  if (!entry || typeof filePath !== 'string' || !filePath) return;
  if (entry.fileWatermarks.has(filePath)) {
    entry.fileWatermarks.delete(filePath);
  } else {
    while (entry.fileWatermarks.size >= MAX_FILE_WATERMARKS) {
      const oldest = entry.fileWatermarks.keys().next().value;
      if (oldest === undefined) break;
      entry.fileWatermarks.delete(oldest);
    }
  }
  entry.fileWatermarks.set(filePath, watermark);
}

export function rememberSessionFilePath(sessionId, filePath) {
  if (!isUuidSessionId(sessionId) || typeof filePath !== 'string' || !filePath) return;
  const key = sidKeyOf(sessionId);
  sessionNotFoundNegCache.delete(key);
  if (sessionFilePathCache.has(key)) {
    sessionFilePathCache.delete(key);
  } else if (sessionFilePathCache.size >= MAX_FILE_PATH_CACHE) {
    const oldest = sessionFilePathCache.keys().next().value;
    if (oldest !== undefined) sessionFilePathCache.delete(oldest);
  }
  sessionFilePathCache.set(key, filePath);
}

function getCachedSessionFilePath(sessionId) {
  const key = sidKeyOf(sessionId);
  if (!key || !sessionFilePathCache.has(key)) return null;
  const fp = sessionFilePathCache.get(key);
  sessionFilePathCache.delete(key);
  sessionFilePathCache.set(key, fp);
  return fp;
}

function markSessionNotFoundNeg(sessionId) {
  const key = sidKeyOf(sessionId);
  if (!key) return;
  const exp = Date.now() + NEG_CACHE_TTL_MS;
  if (sessionNotFoundNegCache.has(key)) {
    sessionNotFoundNegCache.delete(key);
  } else if (sessionNotFoundNegCache.size >= MAX_NEG_CACHE) {
    const oldest = sessionNotFoundNegCache.keys().next().value;
    if (oldest !== undefined) sessionNotFoundNegCache.delete(oldest);
  }
  sessionNotFoundNegCache.set(key, exp);
}

function isSessionNegCached(sessionId) {
  const key = sidKeyOf(sessionId);
  if (!key || !sessionNotFoundNegCache.has(key)) return false;
  const exp = sessionNotFoundNegCache.get(key);
  if (Date.now() < exp) {
    sessionNotFoundNegCache.delete(key);
    sessionNotFoundNegCache.set(key, exp);
    return true;
  }
  sessionNotFoundNegCache.delete(key);
  return false;
}

function trackInFlight(sessionId, promise) {
  const key = sidKeyOf(sessionId);
  if (!key || !promise) return;
  let set = inFlightRegistrations.get(key);
  if (!set) {
    set = new Set();
    inFlightRegistrations.set(key, set);
  }
  const tracked = Promise.resolve(promise).catch(() => {}).finally(() => {
    set.delete(tracked);
    if (set.size === 0) inFlightRegistrations.delete(key);
  });
  set.add(tracked);
}

/** 限时等待某会话全部轨 A 异步 realpath 入表 Promise 完成（默认上限 1500ms）。 */
export async function awaitInFlightSessionMedia(sessionId, maxWaitMs = DEFAULT_INFLIGHT_WAIT_MS) {
  if (!isUuidSessionId(sessionId)) return;
  const key = sidKeyOf(sessionId);
  const set = inFlightRegistrations.get(key);
  if (!set || set.size === 0) return;
  const pending = [...set];
  const waitMs = Number.isFinite(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : DEFAULT_INFLIGHT_WAIT_MS;
  let timer = null;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 精确查询规范化真实路径是否已在该会话授权表中（命中自动 LRU 保鲜）。 */
export function hasSessionMediaExpectedReal(sessionId, normalizedRealPath) {
  if (!isUuidSessionId(sessionId) || typeof normalizedRealPath !== 'string' || !normalizedRealPath) return false;
  const key = sidKeyOf(sessionId);
  const entry = sessionEntries.get(key);
  if (!entry) return false;
  if (!entry.expectedReals.has(normalizedRealPath)) return false;
  // 命中保鲜（LRU）
  sessionEntries.delete(key);
  sessionEntries.set(key, entry);
  entry.expectedReals.delete(normalizedRealPath);
  entry.expectedReals.set(normalizedRealPath, Date.now());
  return true;
}

// ── 5 工具精确路径字段抽取（绝不扫描自由文本，绝不用 Shell 占位符正则） ──────

function pushPathCandidate(out, v) {
  if (typeof v !== 'string') return;
  const s = v.trim();
  if (!s || s.length > INLINE_MEDIA_MAX_PATH_LEN) return;
  if (!out.includes(s)) out.push(s);
}

function collectDeliveryPathsFromObject(obj, out, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 2) return;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (typeof item === 'string') pushPathCandidate(out, item);
      else if (item && typeof item === 'object') collectDeliveryPathsFromObject(item, out, depth + 1);
    }
    return;
  }
  const singleKeys = ['file_path', 'path', 'filepath', 'file'];
  for (const k of singleKeys) {
    if (typeof obj[k] === 'string') pushPathCandidate(out, obj[k]);
  }
  const listKeys = ['files', 'paths'];
  for (const k of listKeys) {
    if (Array.isArray(obj[k])) {
      for (const item of obj[k]) {
        if (typeof item === 'string') pushPathCandidate(out, item);
        else if (item && typeof item === 'object') collectDeliveryPathsFromObject(item, out, depth + 1);
      }
    }
  }
}

export function extractWhitelistToolInputPaths(toolName, input) {
  if (!SESSION_MEDIA_ALLOWED_TOOLS.has(toolName) || !input || typeof input !== 'object') return [];
  const out = [];
  if (WRITE_TOOLS.has(toolName)) {
    if (typeof input.file_path === 'string') pushPathCandidate(out, input.file_path);
    else if (typeof input.path === 'string') pushPathCandidate(out, input.path);
    return out;
  }
  if (DELIVERY_TOOLS.has(toolName)) {
    collectDeliveryPathsFromObject(input, out, 0);
  }
  return out;
}

export function extractDeliveryResultJsonPaths(content) {
  const out = [];
  const tryJson = (text) => {
    if (typeof text !== 'string') return;
    const trimmed = text.trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return;
    try {
      const parsed = JSON.parse(trimmed);
      collectDeliveryPathsFromObject(parsed, out, 0);
    } catch {
      // 非 JSON 自由文本一律跳过
    }
  };
  if (typeof content === 'string') {
    tryJson(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        tryJson(block.text);
      }
    }
  } else if (content && typeof content === 'object') {
    collectDeliveryPathsFromObject(content, out, 0);
  }
  return out;
}

function isPlatformAbsPath(p, plat) {
  if (typeof p !== 'string' || !p) return false;
  return plat === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/');
}

function hasTrailingSlash(p, plat) {
  if (typeof p !== 'string' || !p) return false;
  if (plat === 'win32') return /[\\/]$/.test(p) && !/^[A-Za-z]:[\\/]+$/.test(p);
  return p.endsWith('/') && !/^\/+$/.test(p);
}

/**
 * 校验并归档单个原始路径到指定会话（异步限时 realpathOutcome）。
 * 严格前置拦截 `..` 段、19 类白名单、敏感目录黑名单，不使用 Shell 占位符正则。
 */
export async function registerSessionMediaPath(sessionId, rawPath, {
  cwd = null,
  platform: plat = process.platform,
  home = undefined,
  homeReal = null,
  timeoutMs = PATH_GATE_TIMEOUT_MS,
  realpathOutcomeFn = realpathOutcome,
  lstatFn = lstat,
} = {}) {
  if (!isUuidSessionId(sessionId) || typeof rawPath !== 'string' || !rawPath) return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > INLINE_MEDIA_MAX_PATH_LEN) return false;
  if (hasControlChars(trimmed)) return false;
  if (hasUnsafeDoubleSlashOrDevicePrefix(trimmed)) return false;
  if (hasEncodedPathSeparator(trimmed)) return false;
  if (hasReservedWindowsDeviceName(trimmed)) return false;
  if (hasDisallowedAdsOrColon(trimmed, plat)) return false;
  if (hasTrailingSlash(trimmed, plat)) return false;
  // 关键红线：无论相对还是绝对路径，原始入参含 `..` 跳转段立即丢弃
  if (hasDotDotRawSegment(trimmed)) return false;

  const isWin = plat === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  let absPath = trimmed;
  if (!isPlatformAbsPath(trimmed, plat)) {
    // 拦截无盘符根相对路径（如 Windows `\foo.png` 或 `/foo.png`），防止 path.win32.resolve(cwd, ...) 跳出 cwd 落至盘符根
    if (/^[\\/]/.test(trimmed)) return false;
    if (typeof cwd !== 'string' || !cwd || !isPlatformAbsPath(cwd, plat) || hasDotDotRawSegment(cwd)) {
      return false;
    }
    absPath = pathMod.resolve(cwd, trimmed);
  }
  if (hasUnsafeDoubleSlashOrDevicePrefix(absPath) || hasReservedWindowsDeviceName(absPath) || hasDisallowedAdsOrColon(absPath, plat)) {
    return false;
  }
  if (!getInlineMediaSpec(absPath)) return false;

  const effHome = typeof home === 'string' && home ? home : os.homedir();
  let effHomeReal = homeReal;
  if (!effHomeReal && effHome && isPlatformAbsPath(effHome, plat)) {
    const hr = await realpathOutcomeFn(effHome, { timeoutMs, platform: plat, stuckKind: 'probe' });
    if (hr?.real) effHomeReal = isWin ? stripWin32LongPrefix(hr.real) : hr.real;
  }

  if (
    isProtectedInlineMediaPath(absPath, { home: effHome, homeReal: effHomeReal, platform: plat })
    || isProtectedRuntimeLexical(absPath, { home: effHome, homeReal: effHomeReal, platform: plat })
  ) {
    return false;
  }

  const realRes = await realpathOutcomeFn(absPath, { timeoutMs, platform: plat, stuckKind: 'probe' });
  if (realRes?.timedOut) return false;

  let resolvedReal = null;
  if (typeof realRes?.real === 'string' && realRes.real) {
    resolvedReal = isWin ? stripWin32LongPrefix(realRes.real) : realRes.real;
  } else if (realRes?.error?.code === 'ENOENT') {
    // 历史冷读或文件刚被删的兜底：仅当目标自身 lstat 确为 ENOENT（严禁是悬空软链！）且父目录真实存在且非敏感时，
    // 按 parentReal + baseName 登记，使后续访问已删产出文件可精确返 404 MEDIA_NOT_FOUND（且父目录换软链仍必返 403）。
    const lst = await statWithin(absPath, { statOf: lstatFn, timeoutMs, platform: plat, stuckKind: 'probe' });
    if (lst?.error?.code !== 'ENOENT') return false;
    const parentDir = pathMod.dirname(absPath);
    const baseName = pathMod.basename(absPath);
    if (!parentDir || !baseName || baseName === '.' || baseName === '..') return false;
    const parentRes = await realpathOutcomeFn(parentDir, { timeoutMs, platform: plat, stuckKind: 'probe' });
    if (!parentRes?.real) return false;
    const parentReal = isWin ? stripWin32LongPrefix(parentRes.real) : parentRes.real;
    resolvedReal = pathMod.join(parentReal, baseName);
  } else {
    return false;
  }

  if (!getInlineMediaSpec(resolvedReal)) return false;
  if (
    hasUnsafeDoubleSlashOrDevicePrefix(resolvedReal)
    || hasEncodedPathSeparator(resolvedReal)
    || hasReservedWindowsDeviceName(resolvedReal)
    || hasDisallowedAdsOrColon(resolvedReal, plat)
    || isProtectedInlineMediaPath(resolvedReal, { home: effHome, homeReal: effHomeReal, platform: plat })
    || isProtectedRuntimeLexical(resolvedReal, { home: effHome, homeReal: effHomeReal, platform: plat })
  ) {
    return false;
  }

  const normReal = normalizeRealPathForMatch(resolvedReal, plat);
  if (!normReal) return false;
  const entry = getOrCreateSessionEntry(sessionId);
  addExpectedRealToEntry(entry, normReal);
  return true;
}

// ── 轨 A：实时流事件采集（chat.js 消息泵同级挂接） ────────────────────────────

function getOrCreatePreInitBuffer(slot) {
  let buf = preInitSlotBuffers.get(slot);
  if (!buf) {
    buf = { pendingToolUses: new Map(), bufferedDeliveries: [] };
    preInitSlotBuffers.set(slot, buf);
  }
  return buf;
}

function flushPreInitSlotBuffer(slot, sessionId) {
  const buf = preInitSlotBuffers.get(slot);
  if (!buf || !isUuidSessionId(sessionId)) return;
  preInitSlotBuffers.delete(slot);
  const entry = getOrCreateSessionEntry(sessionId);
  for (const [id, info] of buf.pendingToolUses.entries()) {
    setPendingToolUse(entry.pendingToolUses, id, info);
  }
  for (const item of buf.bufferedDeliveries) {
    const p = registerSessionMediaPath(sessionId, item.rawPath, { cwd: item.cwd });
    trackInFlight(sessionId, p);
  }
}

/**
 * 消费单条 SDK 实时消息（主代理与子代理均经此入口）。
 * 支持 CLI init 到达前在 slot 暂存，收到 m.session_id 后自动迁移并登记进 inFlightRegistrations。
 */
export function recordSessionMediaFromMessage(slot, m) {
  if (!slot || !m || typeof m !== 'object') return;
  const msgSid = typeof m.session_id === 'string' && isUuidSessionId(m.session_id) ? m.session_id : null;
  const slotSid = typeof slot.sessionId === 'string' && isUuidSessionId(slot.sessionId) ? slot.sessionId : null;
  const effectiveSid = slotSid || msgSid;
  if (effectiveSid) {
    flushPreInitSlotBuffer(slot, effectiveSid);
  }

  const cwd = (typeof m.cwd === 'string' && m.cwd) || (typeof slot.cwd === 'string' && slot.cwd) || null;
  const content = m.message?.content;
  if (!Array.isArray(content)) return;

  if (m.type === 'assistant') {
    const pendingMap = effectiveSid
      ? getOrCreateSessionEntry(effectiveSid).pendingToolUses
      : getOrCreatePreInitBuffer(slot).pendingToolUses;
    for (const block of content) {
      if (!block || block.type !== 'tool_use' || !block.id) continue;
      if (!SESSION_MEDIA_ALLOWED_TOOLS.has(block.name)) continue;
      const paths = extractWhitelistToolInputPaths(block.name, block.input);
      setPendingToolUse(pendingMap, block.id, { toolName: block.name, paths, cwd });
    }
    return;
  }

  if (m.type === 'user') {
    const pendingMap = effectiveSid
      ? getOrCreateSessionEntry(effectiveSid).pendingToolUses
      : preInitSlotBuffers.get(slot)?.pendingToolUses;
    if (!pendingMap || pendingMap.size === 0) return;
    for (const block of content) {
      if (!block || block.type !== 'tool_result' || !block.tool_use_id) continue;
      const tracked = pendingMap.get(block.tool_use_id);
      if (!tracked) continue;
      pendingMap.delete(block.tool_use_id);
      if (block.is_error === true) continue;
      const allPaths = [...tracked.paths];
      if (DELIVERY_TOOLS.has(tracked.toolName)) {
        for (const p of extractDeliveryResultJsonPaths(block.content)) {
          if (!allPaths.includes(p)) allPaths.push(p);
        }
      }
      const effCwd = cwd || tracked.cwd;
      if (effectiveSid) {
        for (const rawPath of allPaths) {
          const promise = registerSessionMediaPath(effectiveSid, rawPath, { cwd: effCwd });
          trackInFlight(effectiveSid, promise);
        }
      } else {
        const buf = getOrCreatePreInitBuffer(slot);
        for (const rawPath of allPaths) {
          if (buf.bufferedDeliveries.length < MAX_PENDING_TOOL_USES) {
            buf.bufferedDeliveries.push({ rawPath, cwd: effCwd });
          }
        }
      }
    }
  }
}

/** 回合结束或槽位回收时清理未闭环的 pendingToolUses。 */
export function clearSessionPendingToolUses(slotOrSessionId) {
  if (!slotOrSessionId) return;
  if (typeof slotOrSessionId === 'string') {
    const entry = sessionEntries.get(sidKeyOf(slotOrSessionId));
    if (entry) entry.pendingToolUses.clear();
    return;
  }
  preInitSlotBuffers.delete(slotOrSessionId);
  if (isUuidSessionId(slotOrSessionId.sessionId)) {
    const entry = sessionEntries.get(sidKeyOf(slotOrSessionId.sessionId));
    if (entry) entry.pendingToolUses.clear();
  }
}

// ── 轨 B：历史水合（getSessionMessages 预热）与惰性分文件增量追读 ──────────────

function extractClosedDeliveriesFromRecords(records, initialCwd = null, seedPending = null) {
  const pending = seedPending instanceof Map ? new Map(seedPending) : new Map();
  const deliveries = [];
  let currentCwd = initialCwd;
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    if (typeof rec.cwd === 'string' && rec.cwd) currentCwd = rec.cwd;
    const content = rec.message?.content;
    if (!Array.isArray(content)) continue;
    if (rec.type === 'assistant') {
      for (const b of content) {
        if (!b || b.type !== 'tool_use' || !b.id) continue;
        if (!SESSION_MEDIA_ALLOWED_TOOLS.has(b.name)) continue;
        const paths = extractWhitelistToolInputPaths(b.name, b.input);
        setPendingToolUse(pending, b.id, { toolName: b.name, paths, cwd: currentCwd });
      }
    } else if (rec.type === 'user') {
      for (const b of content) {
        if (!b || b.type !== 'tool_result' || !b.tool_use_id) continue;
        const tracked = pending.get(b.tool_use_id);
        if (!tracked) continue;
        pending.delete(b.tool_use_id);
        if (b.is_error === true) continue;
        const allPaths = [...tracked.paths];
        if (DELIVERY_TOOLS.has(tracked.toolName)) {
          for (const p of extractDeliveryResultJsonPaths(b.content)) {
            if (!allPaths.includes(p)) allPaths.push(p);
          }
        }
        const effCwd = currentCwd || tracked.cwd;
        for (const rawPath of allPaths) {
          deliveries.push({ rawPath, cwd: effCwd });
        }
      }
    }
  }
  return { deliveries, lastCwd: currentCwd, remainingPending: pending };
}

/**
 * 供 session-reader.js `getSessionMessages` 分页切片前调用：
 * 消费全量 records 预热授权表，且仅更新该文件的水位（不误标子代理文件已扫）。
 */
export function hydrateSessionMediaFromRecords(sessionId, records, {
  filePath = null,
  fileStat = null,
  isSubagent = false,
  platform: plat = process.platform,
  home = undefined,
} = {}) {
  if (!isUuidSessionId(sessionId) || !Array.isArray(records)) return;
  const entry = getOrCreateSessionEntry(sessionId);
  if (filePath && !isSubagent) {
    rememberSessionFilePath(sessionId, filePath);
  }
  const { deliveries, lastCwd, remainingPending } = extractClosedDeliveriesFromRecords(records, null, null);
  if (filePath && fileStat && Number.isFinite(fileStat.size)) {
    setFileWatermark(entry, filePath, {
      mtimeMs: Number(fileStat.mtimeMs) || 0,
      size: fileStat.size,
      endOffset: fileStat.size,
      lastCwd,
      pendingToolUses: remainingPending,
    });
  }
  if (deliveries.length === 0) return;
  const batchPromise = (async () => {
    for (const d of deliveries) {
      // 串行登记以保持文件内时间先后顺序写入 256 LRU
      await registerSessionMediaPath(sessionId, d.rawPath, { cwd: d.cwd, platform: plat, home });
    }
  })();
  trackInFlight(sessionId, batchPromise);
}

function shouldSkipMediaScanLine(type, rawLine) {
  if (type !== 'assistant' && type !== 'user' && type !== 'system' && type !== 'attachment') {
    return true;
  }
  if (!Buffer.isBuffer(rawLine) || rawLine.length === 0) return false;
  for (let i = 0; i < FAST_LINE_NEEDLES.length; i += 1) {
    if (rawLine.includes(FAST_LINE_NEEDLES[i])) return false;
  }
  return true;
}

async function scanSingleJsonlFileIncremental(sessionId, entry, filePath, {
  platform: plat = process.platform,
  home = undefined,
  timeoutMs = PATH_GATE_TIMEOUT_MS,
  realpathOutcomeFn = realpathOutcome,
  lstatFn = lstat,
} = {}) {
  const lstRes = await statWithin(filePath, { statOf: lstatFn, timeoutMs, platform: plat, stuckKind: 'probe' });
  if (lstRes.timedOut || lstRes.error || !lstRes.stat) return;
  const st = lstRes.stat;
  if (st.isSymbolicLink() || !st.isFile()) return;

  const prev = entry.fileWatermarks.get(filePath);
  if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
    setFileWatermark(entry, filePath, prev);
    return;
  }

  let start = 0;
  let initialCwd = null;
  let seedPending = null;
  if (prev && st.size >= prev.endOffset) {
    // 增量追读
    start = prev.endOffset;
    initialCwd = prev.lastCwd || null;
    seedPending = prev.pendingToolUses || null;
  } else {
    // 首次冷读或文件被截断重写（st.size < prev.endOffset）→ 重置从头或尾部 64 MiB 窗口
    if (st.size > COLD_READ_MAX_BYTES) {
      // 先读头部 256 KiB 取启动 cwd
      try {
        await scanJsonlRange(filePath, {
          start: 0,
          end: Math.min(COLD_HEAD_BYTES, st.size),
          requireNewline: false,
          onRecord: (rec) => {
            if (!initialCwd && typeof rec?.cwd === 'string' && rec.cwd) {
              initialCwd = rec.cwd;
            }
          },
        });
      } catch { /* ignore */ }
      start = Math.max(0, st.size - COLD_READ_MAX_BYTES);
    } else {
      start = 0;
    }
  }

  const collected = [];
  let endOffset = start;
  try {
    const res = await scanJsonlRange(filePath, {
      start,
      requireNewline: false,
      skipTypes: shouldSkipMediaScanLine,
      onRecord: (rec) => {
        collected.push(rec);
      },
    });
    endOffset = res.endOffset;
  } catch {
    return;
  }

  const { deliveries, lastCwd, remainingPending } = extractClosedDeliveriesFromRecords(collected, initialCwd, seedPending);
  setFileWatermark(entry, filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    endOffset,
    lastCwd: lastCwd || initialCwd,
    pendingToolUses: remainingPending,
  });

  for (const d of deliveries) {
    await registerSessionMediaPath(sessionId, d.rawPath, {
      cwd: d.cwd,
      platform: plat,
      home,
      timeoutMs,
      realpathOutcomeFn,
      lstatFn,
    });
  }
}

/**
 * 收集 `<sessionDir>/subagents/`（含 `workflows/wf_*`）下合法普通 `.jsonl` 子代理转写，
 * 全程 lstat 拒软链；按 mtimeMs 降序截断取最新 64 份后，按 mtimeMs 升序（旧→新）返回。
 */
async function collectSubagentJsonlFilesSafe(mainFilePath, sessionId, {
  platform: plat = process.platform,
  timeoutMs = PATH_GATE_TIMEOUT_MS,
  lstatFn = lstat,
  readdirFn = readdir,
} = {}) {
  const pathMod = plat === 'win32' ? path.win32 : path.posix;
  const projectDir = pathMod.dirname(mainFilePath);
  const sessDir = pathMod.join(projectDir, sessionId);
  const subDir = pathMod.join(sessDir, 'subagents');

  const checkSafeDir = async (dir) => {
    const r = await statWithin(dir, { statOf: lstatFn, timeoutMs, platform: plat, stuckKind: 'probe' });
    return !r.timedOut && !r.error && r.stat && !r.stat.isSymbolicLink() && r.stat.isDirectory();
  };

  if (!(await checkSafeDir(sessDir))) return [];
  if (!(await checkSafeDir(subDir))) return [];

  const found = [];
  const collectDirJsonls = async (dir) => {
    let names;
    try { names = await readdirFn(dir); } catch { return; }
    for (const name of names) {
      if (typeof name !== 'string' || !name.endsWith('.jsonl')) continue;
      const fp = pathMod.join(dir, name);
      const r = await statWithin(fp, { statOf: lstatFn, timeoutMs, platform: plat, stuckKind: 'probe' });
      if (r.timedOut || r.error || !r.stat) continue;
      if (r.stat.isSymbolicLink() || !r.stat.isFile()) continue;
      found.push({ filePath: fp, mtimeMs: Number(r.stat.mtimeMs) || 0 });
    }
  };

  await collectDirJsonls(subDir);

  const wfRoot = pathMod.join(subDir, 'workflows');
  if (await checkSafeDir(wfRoot)) {
    let wfDirs;
    try { wfDirs = await readdirFn(wfRoot); } catch { wfDirs = []; }
    for (const wfName of wfDirs) {
      if (typeof wfName !== 'string' || !wfName.startsWith('wf_')) continue;
      const wfDir = pathMod.join(wfRoot, wfName);
      if (await checkSafeDir(wfDir)) {
        await collectDirJsonls(wfDir);
      }
    }
  }

  // 按 mtimeMs 降序截断取最新 64 份，再按 mtimeMs 升序（旧→新）写入，保证最新产出最后淘汰
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const top = found.slice(0, MAX_SUBAGENT_FILES);
  top.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return top;
}

async function defaultLocateSessionFile(sessionId, {
  projectHash = undefined,
  strictProjectHash = false,
  projectsDir = undefined,
  platform: plat = process.platform,
  lstatFn = lstat,
  readdirFn = readdir,
} = {}) {
  if (!projectsDir && sessionFileLocatorBridge) {
    return sessionFileLocatorBridge(sessionId, {
      projectHash,
      strictProjectHash,
      rejectSymlink: true,
    });
  }
  const pathMod = plat === 'win32' ? path.win32 : path.posix;
  const baseDir = projectsDir || pathMod.join(os.homedir(), '.claude', 'projects');
  let baseReal;
  try { baseReal = await realpath(baseDir); } catch { return null; }

  const checkInDir = async (dirName) => {
    if (typeof dirName !== 'string' || !/^(?!\.+$)[A-Za-z0-9._-]+$/.test(dirName)) return null;
    const dirPath = pathMod.join(baseReal, dirName);
    const dStat = await lstatFn(dirPath).catch(() => null);
    if (!dStat || dStat.isSymbolicLink() || !dStat.isDirectory()) return null;
    const fp = pathMod.join(dirPath, `${sessionId}.jsonl`);
    const fStat = await lstatFn(fp).catch(() => null);
    if (!fStat || fStat.isSymbolicLink() || !fStat.isFile()) return null;
    return fp;
  };

  if (strictProjectHash) {
    return projectHash ? checkInDir(projectHash) : null;
  }
  if (projectHash) {
    const direct = await checkInDir(projectHash);
    if (direct) return direct;
  }
  let dirs;
  try { dirs = await readdirFn(baseReal); } catch { return null; }
  for (const d of dirs) {
    const hit = await checkInDir(d);
    if (hit) return hit;
  }
  return null;
}

async function locateMainSessionJsonl(sessionId, {
  withinReal = null,
  platform: plat = process.platform,
  projectsDir = undefined,
  findSessionFileFn = null,
  lstatFn = lstat,
  readdirFn = readdir,
} = {}) {
  // ① O(1) 缓存
  const cached = getCachedSessionFilePath(sessionId);
  if (cached) {
    const st = await lstatFn(cached).catch(() => null);
    if (st && !st.isSymbolicLink() && st.isFile()) return cached;
    sessionFilePathCache.delete(sidKeyOf(sessionId));
  }

  const locate = findSessionFileFn
    || ((sid, opts) => defaultLocateSessionFile(sid, { ...opts, projectsDir, platform: plat, lstatFn, readdirFn }));

  // ② 若已知工作区真实路径，先按 projectDirNameOf 定向单目录查找
  if (typeof withinReal === 'string' && withinReal) {
    const hash = projectDirNameOf(withinReal, plat);
    if (hash) {
      const hit = await locate(sessionId, { projectHash: hash, strictProjectHash: true, rejectSymlink: true });
      if (hit) {
        rememberSessionFilePath(sessionId, hit);
        return hit;
      }
    }
  }

  // ③ 30s 负缓存拦截全扫
  if (isSessionNegCached(sessionId)) return null;

  const fallback = await locate(sessionId, { rejectSymlink: true });
  if (fallback) {
    rememberSessionFilePath(sessionId, fallback);
    return fallback;
  }
  markSessionNotFoundNeg(sessionId);
  return null;
}

/**
 * 轨 B 惰性分文件增量水合（按 sessionId single-flight 并发合并）。
 */
export async function ensureSessionMediaHydrated(sessionId, {
  withinReal = null,
  platform: plat = process.platform,
  home = undefined,
  projectsDir = undefined,
  timeoutMs = PATH_GATE_TIMEOUT_MS,
  findSessionFileFn = null,
  realpathOutcomeFn = realpathOutcome,
  lstatFn = lstat,
  readdirFn = readdir,
} = {}) {
  if (!isUuidSessionId(sessionId)) return;
  const key = sidKeyOf(sessionId);
  const existing = inFlightHydrations.get(key);
  if (existing) {
    await existing;
    return;
  }

  const task = (async () => {
    await awaitInFlightSessionMedia(sessionId);
    const mainFilePath = await locateMainSessionJsonl(sessionId, {
      withinReal,
      platform: plat,
      projectsDir,
      findSessionFileFn,
      lstatFn,
      readdirFn,
    });
    if (!mainFilePath) return;
    const entry = getOrCreateSessionEntry(sessionId);
    await scanSingleJsonlFileIncremental(sessionId, entry, mainFilePath, {
      platform: plat,
      home,
      timeoutMs,
      realpathOutcomeFn,
      lstatFn,
    });
    const subFiles = await collectSubagentJsonlFilesSafe(mainFilePath, sessionId, {
      platform: plat,
      timeoutMs,
      lstatFn,
      readdirFn,
    });
    for (const sub of subFiles) {
      await scanSingleJsonlFileIncremental(sessionId, entry, sub.filePath, {
        platform: plat,
        home,
        timeoutMs,
        realpathOutcomeFn,
        lstatFn,
      });
    }
  })().finally(() => {
    inFlightHydrations.delete(key);
  });

  inFlightHydrations.set(key, task);
  await task;
}

/** 仅供白盒单元测试清理全局状态用。 */
export function resetSessionMediaRegistryForTests() {
  sessionEntries.clear();
  inFlightRegistrations.clear();
  inFlightHydrations.clear();
  sessionFilePathCache.clear();
  sessionNotFoundNegCache.clear();
}
