// r362: 浏览器偏好持久化（~/.claude-gui/browser-prefs.json）、全向量安全校验、防 OOM 损坏备份与 3 份剪枝。
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson } from './atomic-json.js';
import { parsePrefsJson } from './prefs-json.js';
import { withSettingsWriteLock } from './settings-lock.js';
import {
  CTRL_OR_BIDI_RE,
  buildProtectedPortSet,
  classifyIpAddress,
  isIpKindBlockedForTarget,
  isLoopbackPortBlocked,
  isMetadataReservedDomain,
  isPlainObject,
  sanitizeJsonValue,
  validateUrlSyntax,
} from './managed-browser-guard.js';

export const BROWSER_PREFS_MAX_BYTES = 64 * 1024;
export const MAX_HOMEPAGE_URL_BYTES = 2048;
export const MAX_QUICK_PORTS = 12;
export const MAX_QUICK_PORT_LABEL_LEN = 40;
export const MAX_CORRUPT_BACKUPS = 3;

export const HOMEPAGE_MODES = Object.freeze(['start-page', 'custom-url']);
export const SEARCH_ENGINES = Object.freeze(['bing', 'google', 'duckduckgo', 'baidu']);

export const DEFAULT_QUICK_PORTS = Object.freeze([
  Object.freeze({ label: 'Vite', port: 5173 }),
  Object.freeze({ label: 'Next / React', port: 3000 }),
  Object.freeze({ label: 'Vite Preview', port: 4173 }),
  Object.freeze({ label: 'Web Dev', port: 8080 }),
  Object.freeze({ label: 'Python / FastAPI', port: 8000 }),
]);

// 9 项内置开发服务候选端口表（单一真源，供 dev-servers 探活与起始页共用）
export const BUILTIN_DEV_PORT_CATALOG = Object.freeze([
  ...DEFAULT_QUICK_PORTS,
  Object.freeze({ label: 'Dev Server', port: 3001 }),
  Object.freeze({ label: 'Vite (5174)', port: 5174 }),
  Object.freeze({ label: 'Astro', port: 4321 }),
  Object.freeze({ label: 'Jupyter / Dev', port: 8888 }),
]);

const ALLOWED_PREF_KEYS = new Set([
  'homepageMode',
  'customHomepageUrl',
  'searchEngine',
  'quickPorts',
]);

const ALLOWED_QUICK_PORT_KEYS = new Set(['label', 'port']);
const LABEL_STRIP_CTRL_RE = /[\x00-\x1f\x7f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069\ufeff]/g;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

export class BrowserPrefsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'BrowserPrefsError';
    this.status = status;
    this.code = code;
    this.error = message;
  }
}

// 进程内最近有效值缓存（按完整文件路径分桶，隔离测试不同 HOME 互不污染）
const lastGoodByFile = new Map();
// 锁释放后通知钩子（如 dev-servers SWR 缓存主动失效）
const browserPrefsChangedHooks = new Set();
// 动态受保护端口提供者（依赖反转，避免 utils -> routes/services 循环导入）
const dynamicProtectedPortsProviders = new Set();
// 预览隔离代理源检查器（依赖反转，避免 prefs.js -> web-preview-proxy.js -> files.js -> settings.js -> prefs.js 间接环）
const previewProxyOriginCheckers = new Set();

export function registerPreviewProxyOriginChecker(fn) {
  if (typeof fn !== 'function') return () => {};
  previewProxyOriginCheckers.add(fn);
  return () => { previewProxyOriginCheckers.delete(fn); };
}

export function isRegisteredPreviewProxyOrigin(origin) {
  if (typeof origin !== 'string' || !origin) return false;
  for (const checker of [...previewProxyOriginCheckers]) {
    try {
      if (checker(origin) === true) return true;
    } catch { /* ignore */ }
  }
  return false;
}

let corruptBackupSeq = 0;

export function registerBrowserPrefsChangedHook(fn) {
  if (typeof fn !== 'function') return () => {};
  browserPrefsChangedHooks.add(fn);
  return () => { browserPrefsChangedHooks.delete(fn); };
}

export function registerDynamicProtectedPortsProvider(fn) {
  if (typeof fn !== 'function') return () => {};
  dynamicProtectedPortsProviders.add(fn);
  return () => { dynamicProtectedPortsProviders.delete(fn); };
}

export function collectRegisteredDynamicProtectedPorts(extraPorts = []) {
  const out = [];
  const push = (v) => {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) out.push(n);
  };
  for (const p of extraPorts) push(p);
  for (const provider of [...dynamicProtectedPortsProviders]) {
    try {
      const list = provider();
      if (Array.isArray(list)) {
        for (const p of list) push(p);
      }
    } catch { /* ignore */ }
  }
  return out;
}

/** 每次调用动态求值 os.homedir()，严禁顶层静态固化路径。 */
export function browserPrefsDir(homeOverride = null) {
  const home = typeof homeOverride === 'string' && homeOverride ? homeOverride : os.homedir();
  return path.join(home, '.claude-gui');
}

export function browserPrefsFilePath(homeOverride = null) {
  return path.join(browserPrefsDir(homeOverride), 'browser-prefs.json');
}

export function getDefaultBrowserPrefs() {
  return {
    homepageMode: 'start-page',
    customHomepageUrl: '',
    searchEngine: 'bing',
    quickPorts: DEFAULT_QUICK_PORTS.map((item) => ({ label: item.label, port: item.port })),
  };
}

function clonePrefs(prefs) {
  return {
    homepageMode: prefs.homepageMode,
    customHomepageUrl: prefs.customHomepageUrl,
    searchEngine: prefs.searchEngine,
    quickPorts: Array.isArray(prefs.quickPorts)
      ? prefs.quickPorts.map((item) => ({ label: item.label, port: item.port }))
      : DEFAULT_QUICK_PORTS.map((item) => ({ label: item.label, port: item.port })),
  };
}

/**
 * 强校验自定义主页 URL（前后端同构规则）：
 * - 仅剥首尾普通空格 0x20 后立即检控制字符与 BiDi/零宽字符（防 .trim() 吞 \t/\n/\uFEFF）；
 * - 拒反斜杠、超 2048 字节、非 http/https、authority `@`（放行路径 `@`）；
 * - 拒元数据保留域名及其子域（先剥尾随点）；
 * - 拒全形态未指定/元数据 IP，对回环族拦截静/动态受保护端口及非默认特权端口（<1024），放行高位本地开发端口。
 */
export function validateCustomHomepageUrl(rawUrl, { appPort = null, extraProtectedPorts = [] } = {}) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'customHomepageUrl 必须为字符串' };
  }
  const s = rawUrl.replace(/^ +| +$/g, '');
  if (!s) {
    return { ok: true, normalized: '' };
  }
  if (CTRL_OR_BIDI_RE.test(s)) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: '自定义主页地址不得包含控制字符或隐藏方向字符' };
  }
  if (Buffer.byteLength(s, 'utf8') > MAX_HOMEPAGE_URL_BYTES) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: '自定义主页地址超过 2048 字节上限' };
  }
  if (s.includes('\\')) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: '自定义主页地址不得包含反斜杠' };
  }

  const syntax = validateUrlSyntax(s, { allowAboutBlank: false, allowWs: false });
  if (!syntax.ok) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: syntax.error };
  }

  if (isMetadataReservedDomain(syntax.rawHost) || isMetadataReservedDomain(syntax.hostname)) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: '自定义主页禁止指向元数据保留域名' };
  }

  const protectedPorts = buildProtectedPortSet({
    appPort,
    extraPorts: collectRegisteredDynamicProtectedPorts(extraProtectedPorts),
  });

  if (syntax.hostname === 'localhost' || syntax.hostname.endsWith('.localhost')) {
    if (isLoopbackPortBlocked(syntax.port, syntax.protocol, protectedPorts)) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: `自定义主页禁止指向受保护或特权本地端口 (${syntax.port})` };
    }
    return { ok: true, normalized: syntax.normalized };
  }

  const ipKind = classifyIpAddress(syntax.rawHost) || classifyIpAddress(syntax.hostname);
  if (ipKind && isIpKindBlockedForTarget(ipKind, syntax.port, protectedPorts, syntax.protocol)) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: '自定义主页目标地址受安全策略禁止' };
  }

  return { ok: true, normalized: syntax.normalized };
}

/** 校验快捷本地开发端口列表（0..12 条、每项仅允许 label+port、1024..65535 且非受保护端口、按首次出现保序去重）。 */
export function validateQuickPorts(rawPorts, { appPort = null, extraProtectedPorts = [] } = {}) {
  if (!Array.isArray(rawPorts)) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'quickPorts 必须为数组' };
  }
  if (rawPorts.length > MAX_QUICK_PORTS) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: `quickPorts 最多支持 ${MAX_QUICK_PORTS} 项` };
  }

  const protectedPorts = buildProtectedPortSet({
    appPort,
    extraPorts: collectRegisteredDynamicProtectedPorts(extraProtectedPorts),
  });

  const result = [];
  const seenPorts = new Set();

  for (const item of rawPorts) {
    if (!isPlainObject(item)) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'quickPorts 每项必须为纯对象' };
    }
    const keys = Object.keys(item);
    for (const k of keys) {
      if (!ALLOWED_QUICK_PORT_KEYS.has(k)) {
        return { ok: false, status: 400, code: 'INVALID_INPUT', error: `quickPorts 包含不支持的字段: ${k}` };
      }
    }
    if (typeof item.label !== 'string') {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'quickPorts.label 必须为字符串' };
    }
    const label = item.label.replace(LABEL_STRIP_CTRL_RE, '').trim();
    if (!label || label.length > MAX_QUICK_PORT_LABEL_LEN) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: `快捷端口名称须为 1..${MAX_QUICK_PORT_LABEL_LEN} 个可见字符` };
    }
    if (typeof item.port !== 'number' || !Number.isInteger(item.port)) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'quickPorts.port 必须为整数' };
    }
    if (item.port < 1024 || item.port > 65535 || protectedPorts.has(item.port)) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: `快捷端口 ${item.port} 不在合法非受保护范围 (1024..65535)` };
    }
    if (seenPorts.has(item.port)) continue;
    seenPorts.add(item.port);
    result.push({ label, port: item.port });
  }

  return { ok: true, quickPorts: result };
}

/** 将磁盘原始对象保守归一化为安全合法偏好（单字段损坏或篡改回落默认，绝不信任未校验磁盘数据）。 */
function normalizeStoredPrefs(raw, { appPort = null, extraProtectedPorts = [] } = {}) {
  const defaults = getDefaultBrowserPrefs();
  if (!isPlainObject(raw)) return defaults;

  const searchEngine = typeof raw.searchEngine === 'string' && SEARCH_ENGINES.includes(raw.searchEngine)
    ? raw.searchEngine
    : defaults.searchEngine;

  let customHomepageUrl = '';
  if (typeof raw.customHomepageUrl === 'string' && raw.customHomepageUrl) {
    const check = validateCustomHomepageUrl(raw.customHomepageUrl, { appPort, extraProtectedPorts });
    if (check.ok) customHomepageUrl = check.normalized;
  }

  let homepageMode = typeof raw.homepageMode === 'string' && HOMEPAGE_MODES.includes(raw.homepageMode)
    ? raw.homepageMode
    : defaults.homepageMode;
  if (homepageMode === 'custom-url' && !customHomepageUrl) {
    homepageMode = 'start-page';
  }

  let quickPorts = defaults.quickPorts;
  if (Array.isArray(raw.quickPorts)) {
    const protectedPorts = buildProtectedPortSet({
      appPort,
      extraPorts: collectRegisteredDynamicProtectedPorts(extraProtectedPorts),
    });
    const cleaned = [];
    const seen = new Set();
    for (const item of raw.quickPorts) {
      if (cleaned.length >= MAX_QUICK_PORTS) break;
      if (!isPlainObject(item) || typeof item.label !== 'string' || typeof item.port !== 'number' || !Number.isInteger(item.port)) continue;
      const label = item.label.replace(LABEL_STRIP_CTRL_RE, '').trim();
      if (!label || label.length > MAX_QUICK_PORT_LABEL_LEN) continue;
      if (item.port < 1024 || item.port > 65535 || protectedPorts.has(item.port)) continue;
      if (seen.has(item.port)) continue;
      seen.add(item.port);
      cleaned.push({ label, port: item.port });
    }
    quickPorts = cleaned;
  }

  return {
    homepageMode,
    customHomepageUrl,
    searchEngine,
    quickPorts,
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeCorruptBackupPath(targetPath) {
  corruptBackupSeq += 1;
  const ts = Date.now();
  const rand = crypto.randomBytes(4).toString('hex');
  return `${targetPath}.corrupt-${ts}-${corruptBackupSeq}-${rand}`;
}

/** 解析同目录 corrupt 备份文件名并按 Number(ts)、Number(seq) 数值降序排序，仅保留最新 maxKeep 份。 */
export async function pruneCorruptBackups(targetPath, maxKeep = MAX_CORRUPT_BACKUPS) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const re = new RegExp(`^${escapeRegExp(base)}\\.corrupt-(\\d+)-(\\d+)-([0-9a-f]+)$`);
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return;
  }
  const matched = [];
  for (const name of names) {
    const m = re.exec(name);
    if (!m) continue;
    matched.push({
      name,
      ts: Number(m[1]),
      seq: Number(m[2]),
    });
  }
  if (matched.length <= maxKeep) return;
  matched.sort((a, b) => (b.ts - a.ts) || (b.seq - a.seq) || b.name.localeCompare(a.name));
  for (let i = maxKeep; i < matched.length; i += 1) {
    const full = path.join(dir, matched[i].name);
    try {
      const st = await fsp.lstat(full);
      if (st.isFile() || st.isSymbolicLink()) {
        await fsp.unlink(full);
      }
    } catch { /* ignore ENOENT / transient */ }
  }
}

async function writeBackupExclusive(backupPath, buf) {
  const flags = process.platform === 'win32'
    ? (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY)
    : (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW);
  let fh = null;
  try {
    fh = await fsp.open(backupPath, flags, 0o600);
    await fh.writeFile(buf);
    await fh.sync();
    if (process.platform !== 'win32') {
      try { await fh.chmod(0o600); } catch {}
    }
    await fh.close();
    fh = null;
  } catch (err) {
    try { await fh?.close(); } catch {}
    try { await fsp.unlink(backupPath); } catch {}
    throw err;
  }
}

async function checkDirAndTargetNotSymlink(dir, target) {
  try {
    const dirSt = await fsp.lstat(dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return { ok: false, reason: 'dir-invalid' };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') return { ok: false, reason: 'dir-unreadable', err };
    return { ok: true, dirExists: false, targetExists: false };
  }

  try {
    const fileSt = await fsp.lstat(target);
    if (fileSt.isSymbolicLink() || !fileSt.isFile()) {
      return { ok: false, reason: 'target-invalid' };
    }
    return { ok: true, dirExists: true, targetExists: true, targetStat: fileSt };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, dirExists: true, targetExists: false };
    return { ok: false, reason: 'target-unreadable', err };
  }
}

/**
 * 读取浏览器偏好（GET / 启动辅助用）：
 * - 仅 ENOENT 返回默认；
 * - 符号链接、非普通文件、超 64 KiB、损坏 JSON 或瞬时不可读保守返回内存最近有效值（无则默认），绝不破坏原盘。
 */
const RENAME_RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = Object.freeze([30, 60, 100, 150, 200]);

/** 上限受控读盘（最多读 maxBytes + 1 字节），消除 fh.stat() 与 readFile() 之间的 TOCTOU 竞态。 */
async function readHandleBounded(fh, maxBytes = BROWSER_PREFS_MAX_BYTES) {
  const limit = maxBytes + 1;
  const buf = Buffer.allocUnsafe(limit);
  let offset = 0;
  while (offset < limit) {
    const { bytesRead } = await fh.read(buf, offset, limit - offset, null);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  if (offset > maxBytes) {
    return { oversize: true, buffer: null };
  }
  return { oversize: false, buffer: buf.subarray(0, offset) };
}

/** 带 Windows EPERM/EBUSY/EACCES 瞬态锁退避重试的 rename。 */
async function renameWithRetry(src, dest, retryDelaysMs = RENAME_RETRY_DELAYS_MS) {
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (err) {
      if (!RENAME_RETRYABLE_CODES.has(err?.code) || attempt >= retryDelaysMs.length) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
    }
  }
}

export async function readBrowserPrefs({ homeOverride = null, appPort = null, extraProtectedPorts = [] } = {}) {
  const target = browserPrefsFilePath(homeOverride);
  const dir = path.dirname(target);
  const fallback = () => clonePrefs(lastGoodByFile.get(target) || getDefaultBrowserPrefs());

  const check = await checkDirAndTargetNotSymlink(dir, target);
  if (!check.ok) return fallback();
  if (!check.targetExists) {
    const def = getDefaultBrowserPrefs();
    lastGoodByFile.set(target, clonePrefs(def));
    return def;
  }

  const openFlags = process.platform === 'win32'
    ? fs.constants.O_RDONLY
    : (fs.constants.O_RDONLY | O_NOFOLLOW);
  let fh = null;
  try {
    fh = await fsp.open(target, openFlags);
    const st = await fh.stat();
    if (!st.isFile() || st.size > BROWSER_PREFS_MAX_BYTES) {
      return fallback();
    }
    const readRes = await readHandleBounded(fh, BROWSER_PREFS_MAX_BYTES);
    await fh.close();
    fh = null;
    if (readRes.oversize) return fallback();
    const rawBuf = readRes.buffer;

    let parsed;
    try {
      parsed = parsePrefsJson(rawBuf);
    } catch {
      return fallback();
    }
    if (!isPlainObject(parsed)) return fallback();
    const safeObj = sanitizeJsonValue(parsed);
    const normalized = normalizeStoredPrefs(safeObj, { appPort, extraProtectedPorts });
    lastGoodByFile.set(target, clonePrefs(normalized));
    return normalized;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      const def = getDefaultBrowserPrefs();
      lastGoodByFile.set(target, clonePrefs(def));
      return def;
    }
    return fallback();
  } finally {
    try { await fh?.close(); } catch {}
  }
}

/**
 * 严格校验并持久化浏览器偏好：
 * - 未知字段 / 非法值一律 400 INVALID_INPUT 且不碰磁盘；
 * - 软链 / 不可读（如 chmod 000）返 500 STORAGE_WRITE_FAILED 且原盘逐字节不变；
 * - 损坏（非纯 JSON 对象或超 64 KiB）先留存 0600 唯一备份（超 64 KiB 不读内存，先 chmod + close 再 rename）并剪枝限留 3 份，再重建落盘；
 * - 仅在 withSettingsWriteLock 释放后执行变更钩子，彻底杜绝不可重入死锁。
 */
export async function updateBrowserPrefs(patch, { homeOverride = null, appPort = null, extraProtectedPorts = [] } = {}) {
  if (!isPlainObject(patch)) {
    throw new BrowserPrefsError(400, 'INVALID_INPUT', '请求体必须为非空 JSON 纯对象');
  }
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    throw new BrowserPrefsError(400, 'INVALID_INPUT', '至少提供一个浏览器偏好字段');
  }
  for (const k of keys) {
    if (!ALLOWED_PREF_KEYS.has(k)) {
      throw new BrowserPrefsError(400, 'INVALID_INPUT', `不支持的配置字段: ${k}`);
    }
  }

  // 进锁前完成单字段强校验
  const validatedPatch = {};
  if (Object.prototype.hasOwnProperty.call(patch, 'homepageMode')) {
    if (typeof patch.homepageMode !== 'string' || !HOMEPAGE_MODES.includes(patch.homepageMode)) {
      throw new BrowserPrefsError(400, 'INVALID_INPUT', `homepageMode 须为 ${HOMEPAGE_MODES.join(' / ')} 之一`);
    }
    validatedPatch.homepageMode = patch.homepageMode;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'customHomepageUrl')) {
    const check = validateCustomHomepageUrl(patch.customHomepageUrl, { appPort, extraProtectedPorts });
    if (!check.ok) {
      throw new BrowserPrefsError(check.status, check.code, check.error);
    }
    validatedPatch.customHomepageUrl = check.normalized;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'searchEngine')) {
    if (typeof patch.searchEngine !== 'string' || !SEARCH_ENGINES.includes(patch.searchEngine)) {
      throw new BrowserPrefsError(400, 'INVALID_INPUT', `searchEngine 须为 ${SEARCH_ENGINES.join(' / ')} 之一`);
    }
    validatedPatch.searchEngine = patch.searchEngine;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'quickPorts')) {
    const check = validateQuickPorts(patch.quickPorts, { appPort, extraProtectedPorts });
    if (!check.ok) {
      throw new BrowserPrefsError(check.status, check.code, check.error);
    }
    validatedPatch.quickPorts = check.quickPorts;
  }

  const target = browserPrefsFilePath(homeOverride);
  const dir = path.dirname(target);

  const saved = await withSettingsWriteLock(async () => {
    const preCheck = await checkDirAndTargetNotSymlink(dir, target);
    if (!preCheck.ok) {
      throw new BrowserPrefsError(500, 'STORAGE_WRITE_FAILED', '浏览器偏好存储路径异常（符号链接、非普通文件或无权访问）');
    }

    const openFlags = process.platform === 'win32'
      ? fs.constants.O_RDONLY
      : (fs.constants.O_RDONLY | O_NOFOLLOW);

    let existing = getDefaultBrowserPrefs();
    let oversizeHandle = null;
    let corruptSmallBuf = null;

    if (preCheck.targetExists) {
      let fh = null;
      try {
        fh = await fsp.open(target, openFlags);
        const st = await fh.stat();
        if (!st.isFile()) {
          throw new BrowserPrefsError(500, 'STORAGE_WRITE_FAILED', '浏览器偏好目标不是普通文件');
        }
        if (st.size > BROWSER_PREFS_MAX_BYTES) {
          // 超 64 KiB 严禁读入内存：先保留句柄待合并校验通过后执行 chmod(0o600) + close + rename 备份
          oversizeHandle = fh;
          fh = null;
          existing = getDefaultBrowserPrefs();
        } else {
          const readRes = await readHandleBounded(fh, BROWSER_PREFS_MAX_BYTES);
          if (readRes.oversize) {
            // 读盘期间文件增长超 64 KiB（消 TOCTOU）：转超限句柄通道安全备份
            oversizeHandle = fh;
            fh = null;
            existing = getDefaultBrowserPrefs();
          } else {
            const rawBuf = readRes.buffer;
            await fh.close();
            fh = null;

            let parsed = null;
            try {
              const v = parsePrefsJson(rawBuf);
              if (isPlainObject(v)) parsed = sanitizeJsonValue(v);
            } catch {
              parsed = null;
            }
            if (!parsed) {
              corruptSmallBuf = rawBuf;
              existing = getDefaultBrowserPrefs();
            } else {
              existing = normalizeStoredPrefs(parsed, { appPort, extraProtectedPorts });
            }
          }
        }
      } catch (err) {
        try { await fh?.close(); } catch {}
        try { await oversizeHandle?.close(); } catch {}
        if (err instanceof BrowserPrefsError) throw err;
        if (err?.code === 'ENOENT') {
          existing = getDefaultBrowserPrefs();
        } else {
          throw new BrowserPrefsError(500, 'STORAGE_WRITE_FAILED', '读取浏览器偏好文件失败，拒绝覆盖原文件');
        }
      }
    }

    // 合并后做跨字段不变量校验（校验失败时绝不备份或改写原盘文件）
    const next = {
      homepageMode: Object.prototype.hasOwnProperty.call(validatedPatch, 'homepageMode')
        ? validatedPatch.homepageMode
        : existing.homepageMode,
      customHomepageUrl: Object.prototype.hasOwnProperty.call(validatedPatch, 'customHomepageUrl')
        ? validatedPatch.customHomepageUrl
        : existing.customHomepageUrl,
      searchEngine: Object.prototype.hasOwnProperty.call(validatedPatch, 'searchEngine')
        ? validatedPatch.searchEngine
        : existing.searchEngine,
      quickPorts: Object.prototype.hasOwnProperty.call(validatedPatch, 'quickPorts')
        ? validatedPatch.quickPorts
        : existing.quickPorts,
    };

    if (next.homepageMode === 'custom-url' && !next.customHomepageUrl) {
      try { await oversizeHandle?.close(); } catch {}
      throw new BrowserPrefsError(400, 'INVALID_INPUT', '启用自定义主页时必须提供合法的 customHomepageUrl');
    }

    // 合并校验全部通过，若原盘损坏则按防 OOM 策略安全留存备份并剪枝至最新 3 份
    try {
      if (oversizeHandle) {
        if (process.platform !== 'win32') {
          try { await oversizeHandle.chmod(0o600); } catch {}
        }
        await oversizeHandle.close();
        oversizeHandle = null;
        const backupPath = makeCorruptBackupPath(target);
        await renameWithRetry(target, backupPath);
        await pruneCorruptBackups(target, MAX_CORRUPT_BACKUPS);
      } else if (corruptSmallBuf !== null) {
        const backupPath = makeCorruptBackupPath(target);
        await writeBackupExclusive(backupPath, corruptSmallBuf);
        await pruneCorruptBackups(target, MAX_CORRUPT_BACKUPS);
      }

      // 落盘前再复核一次非软链并原子写 0600
      const writeCheck = await checkDirAndTargetNotSymlink(dir, target);
      if (!writeCheck.ok) {
        throw new BrowserPrefsError(500, 'STORAGE_WRITE_FAILED', '浏览器偏好写入前检测到路径异常，已中止');
      }
      await atomicWriteJson(target, next, { mode: 0o600, dirMode: 0o700 });
      lastGoodByFile.set(target, clonePrefs(next));
      return next;
    } catch (err) {
      try { await oversizeHandle?.close(); } catch {}
      if (err instanceof BrowserPrefsError) throw err;
      throw new BrowserPrefsError(500, 'STORAGE_WRITE_FAILED', '写入浏览器偏好失败，请重试');
    }
  });

  // 显式在 withSettingsWriteLock 释放后执行变更钩子（如清 dev-servers 缓存），杜绝不可重入死锁
  for (const hook of [...browserPrefsChangedHooks]) {
    try { hook(clonePrefs(saved)); } catch {}
  }

  return saved;
}
