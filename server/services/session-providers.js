// r376: 会话级服务商隔离存储、解析、HMAC 指纹、配置快照哈希、per-session 短锁、
// cc-switch.db WAL 探测、官方隔离判定、tmp-settings 私有回退与旁路任务追踪。
// 全部路径按调用动态求值 homedir()，零顶层固化；零静态导入 chat.js / settings.js，杜绝 ESM 循环依赖。
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteJson } from '../utils/atomic-json.js';
import { ApiKeyPool } from '../utils/api-key-pool.js';
import { cliConfigDir as resolveCliConfigDir } from './native-catalog.js';
import { PROVIDER_ROUTING_ENV_KEYS } from '../utils/provider-env.js';
import { SNAPSHOT_ENV_KEY, TOOL_SEARCH_ENV_KEY } from '../utils/prompt-cache-env.js';
import { isOfficialAnthropic } from './model-resolver.js';
import {
  validateAndNormalizeUpstreamURL,
  verifyUpstreamDnsForBinding,
  revokeRoutesByProvider,
  revokeRoutesBySession,
  revokeAllRoutes,
  revokeRouteById,
  getProviderRevision,
  registerRouteRevokeListener,
  ROUTE_REVOKED_ERROR_MESSAGE,
} from './proxy-route-registry.js';

const execFileP = promisify(execFile);

export const BUILTIN_OFFICIAL_ID = 'builtin-official';
export const SESSION_BINDING_ID_RE = /^(?!-)[A-Za-z0-9_-]{1,128}$/;
export const MODEL_BINDING_RE = /^[\w.:\-\[\]/]{1,128}$/;
export const MAX_SESSION_BINDINGS = 512;
export const MAX_DRAFT_BINDINGS = 256;
export const MAX_CORRUPT_QUARANTINE_FILES = 3;
export const MAX_STORE_FILE_BYTES = 8 * 1024 * 1024;
export const TMP_SETTINGS_ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// 29 键单源受控环境变量全集（Spike 2 已实证全量先置 "" 再覆写无报错）
export const SESSION_PROVIDER_ENV_KEYS = Object.freeze([
  ...new Set([
    ...PROVIDER_ROUTING_ENV_KEYS,
    'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_ATTRIBUTION_HEADER',
    'CLAUDE_CODE_AUTO_MODE_SERVER',
    'CLAUDE_CODE_AUTO_MODE_MODEL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    SNAPSHOT_ENV_KEY,
    TOOL_SEARCH_ENV_KEY,
  ]),
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_SOURCES = new Set(['official', 'custom', 'cc-switch']);
const WIN_RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 动态路径求值（按调用计算，零顶层固化） ────────────────────────────────────

export function getConfigDir() {
  return path.join(homedir(), '.claude-gui');
}

export function getSessionProvidersStorePath() {
  return path.join(getConfigDir(), 'session-providers.json');
}

export function getProviderFpKeyPath() {
  return path.join(getConfigDir(), 'provider-fp.key');
}

export function getTmpSettingsDir() {
  return path.join(getConfigDir(), 'tmp-settings');
}

export function getCcSwitchDbPath() {
  return path.join(homedir(), '.cc-switch', 'cc-switch.db');
}

function getCustomProvidersPath() {
  return path.join(getConfigDir(), 'custom-providers.json');
}

function getActiveProviderPath() {
  return path.join(getConfigDir(), 'active-provider.json');
}

function getProviderModelsPath() {
  return path.join(getConfigDir(), 'provider-models.json');
}

function getProviderOverridesPath() {
  return path.join(getConfigDir(), 'provider-overrides.json');
}

function getCcSwitchImportedFlagPath() {
  return path.join(getConfigDir(), 'ccswitch-imported.flag');
}

function getSettingsJsonPath() {
  const cfg = resolveCliConfigDir(process.env, homedir());
  return !cfg.unsafe ? cfg.settingsFile : path.join(homedir(), '.claude', 'settings.json');
}

function getCredentialsJsonPath() {
  return path.join(path.dirname(getSettingsJsonPath()), '.credentials.json');
}

// ── 结构化业务错误 ────────────────────────────────────────────────────────────

export class SessionProviderError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'SessionProviderError';
    this.status = status;
    this.code = code;
  }
}

export function isSessionProviderError(err) {
  return Boolean(err && err.name === 'SessionProviderError' && Number.isInteger(err.status) && typeof err.code === 'string');
}

function makeKeyCorruptError() {
  return new SessionProviderError(
    409,
    'PROVIDER_FP_KEY_CORRUPT',
    '本机摘要密钥文件异常，请排查并修复 ~/.claude-gui/provider-fp.key 后重试',
  );
}

function makeStoreCorruptError() {
  return new SessionProviderError(
    409,
    'SESSION_PROVIDER_STORE_CORRUPT',
    '会话服务商绑定存储已损坏，请确认重置绑定表后重试',
  );
}

// ── 安全目录与文件读写辅助 ────────────────────────────────────────────────────

function stripBom(str) {
  return String(str || '').replace(/^\uFEFF/, '');
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

async function ensureSafeDir(dirPath, { mode = 0o700, platform = process.platform } = {}) {
  try {
    const lst = await fsp.lstat(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`not a safe directory: ${path.basename(dirPath)}`);
    }
    return;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  await fsp.mkdir(dirPath, { recursive: true, mode });
  if (platform !== 'win32') {
    try { await fsp.chmod(dirPath, mode); } catch {}
  }
  const lst = await fsp.lstat(dirPath);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`not a safe directory: ${path.basename(dirPath)}`);
  }
}

async function openRegularFileNoFollow(filePath, { platform = process.platform } = {}) {
  // Windows 跳过 POSIX O_NOFOLLOW，先 lstat 验非软链并复核 realpath 归属父目录
  if (platform === 'win32') {
    const lst = await fsp.lstat(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      const e = new Error('symlink or non-regular file rejected');
      e.code = 'ELOOP';
      throw e;
    }
  }
  const flags = fsConstants.O_RDONLY | (platform !== 'win32' && fsConstants.O_NOFOLLOW ? fsConstants.O_NOFOLLOW : 0);
  const fh = await fsp.open(filePath, flags);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      await fh.close().catch(() => {});
      const e = new Error('not a regular file');
      e.code = 'EINVAL';
      throw e;
    }
    if (platform === 'win32') {
      const [realFile, realDir] = await Promise.all([
        fsp.realpath(filePath),
        fsp.realpath(path.dirname(filePath)),
      ]);
      const expectedPrefix = realDir.endsWith(path.sep) ? realDir : `${realDir}${path.sep}`;
      if (!realFile.toLowerCase().startsWith(expectedPrefix.toLowerCase())) {
        await fh.close().catch(() => {});
        const e = new Error('file escaped parent directory');
        e.code = 'ELOOP';
        throw e;
      }
    }
    return { fh, stat: st };
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

async function readRegularFileBuffer(filePath, maxBytes, { platform = process.platform } = {}) {
  const { fh, stat } = await openRegularFileNoFollow(filePath, { platform });
  try {
    if (stat.size > maxBytes) {
      const e = new Error('file exceeds size limit');
      e.code = 'EFBIG';
      throw e;
    }
    const buf = await fh.readFile();
    return { buf, stat };
  } finally {
    await fh.close().catch(() => {});
  }
}

async function readOptionalJson(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(stripBom(raw));
  } catch {
    return null;
  }
}

// ── 持久化 32 字节 HMAC 密钥 provider-fp.key（硬链原子排他落位，异常严格 409） ──

let fpKeyInitChain = Promise.resolve();

async function readValidatedFpKey(keyPath, { platform = process.platform } = {}) {
  const { fh, stat } = await openRegularFileNoFollow(keyPath, { platform });
  try {
    if (stat.size !== 32) throw makeKeyCorruptError();
    const buf = Buffer.alloc(32);
    let offset = 0;
    while (offset < 32) {
      const { bytesRead } = await fh.read(buf, offset, 32 - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset !== 32) throw makeKeyCorruptError();
    // 复核文件无额外尾部字节
    const extra = Buffer.alloc(1);
    const { bytesRead: tailRead } = await fh.read(extra, 0, 1, 32);
    if (tailRead > 0) throw makeKeyCorruptError();
    return buf;
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function loadOrCreateProviderFpKey({
  keyPath = getProviderFpKeyPath(),
  platform = process.platform,
  linkImpl = fsp.link,
} = {}) {
  // 先走快路径只读尝试（零串行阻塞）
  try {
    return await readValidatedFpKey(keyPath, { platform });
  } catch (err) {
    if (isSessionProviderError(err)) throw err;
    if (err?.code !== 'ENOENT') throw makeKeyCorruptError();
  }

  // 串行原子创建，避免同进程并发首次生成竞态
  const op = fpKeyInitChain.catch(() => {}).then(async () => {
    try {
      return await readValidatedFpKey(keyPath, { platform });
    } catch (err) {
      if (isSessionProviderError(err)) throw err;
      if (err?.code !== 'ENOENT') throw makeKeyCorruptError();
    }

    const dir = path.dirname(keyPath);
    try {
      await ensureSafeDir(dir, { mode: 0o700, platform });
    } catch {
      throw makeKeyCorruptError();
    }

    const secretBytes = crypto.randomBytes(32);
    const tmp = path.join(dir, `.provider-fp.key.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    let fh = null;
    try {
      fh = await fsp.open(tmp, 'wx', 0o600);
      await fh.writeFile(secretBytes);
      await fh.sync();
      await fh.close();
      fh = null;

      let linked = false;
      try {
        await linkImpl(tmp, keyPath);
        linked = true;
      } catch (linkErr) {
        if (linkErr?.code === 'EEXIST') {
          await fsp.unlink(tmp).catch(() => {});
          return await readValidatedFpKey(keyPath, { platform });
        }
        // 仅当底层文件系统不支持硬链时回退 wx 单 Buffer 写入（含 Windows 非 NTFS 卷如 FAT32/exFAT/漫游盘 CreateHardLinkW 映射的 EINVAL；读侧严格 Fail-Closed）
        if (
          linkErr?.code === 'ENOTSUP'
          || linkErr?.code === 'EXDEV'
          || linkErr?.code === 'EPERM'
          || linkErr?.code === 'EROFS'
          || linkErr?.code === 'EINVAL'
        ) {
          await fsp.unlink(tmp).catch(() => {});
          let directFh = null;
          try {
            directFh = await fsp.open(keyPath, 'wx', 0o600);
            await directFh.writeFile(secretBytes);
            await directFh.sync();
            await directFh.close();
            directFh = null;
            return secretBytes;
          } catch (wxErr) {
            await directFh?.close().catch(() => {});
            if (wxErr?.code === 'EEXIST') {
              return await readValidatedFpKey(keyPath, { platform });
            }
            throw makeKeyCorruptError();
          }
        }
        throw makeKeyCorruptError();
      }

      if (linked) {
        await fsp.unlink(tmp).catch(() => {});
        if (platform !== 'win32') {
          try { await fsp.chmod(keyPath, 0o600); } catch {}
          // best-effort fsync 父目录保证硬链目录项持久落盘
          let dirFh = null;
          try {
            dirFh = await fsp.open(dir, fsConstants.O_RDONLY);
            await dirFh.sync();
          } catch {} finally {
            await dirFh?.close().catch(() => {});
          }
        }
        return secretBytes;
      }
      throw makeKeyCorruptError();
    } catch (err) {
      await fh?.close().catch(() => {});
      await fsp.unlink(tmp).catch(() => {});
      if (isSessionProviderError(err)) throw err;
      throw makeKeyCorruptError();
    }
  });
  fpKeyInitChain = op.catch(() => {});
  return op;
}

// ── HMAC providerFp & 规范化 configSnapshotHash ───────────────────────────────

function hmacHex(keyBuf, data, len) {
  return crypto.createHmac('sha256', keyBuf).update(String(data)).digest('hex').slice(0, len);
}

function normalizeCustomHeadersObject(rawHeaders) {
  if (!rawHeaders) return [];
  const map = new Map();
  if (typeof rawHeaders === 'string') {
    for (const line of rawHeaders.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim().toLowerCase();
      const v = line.slice(idx + 1).trim();
      if (!k) continue;
      // 重复大小写键按固定后写覆盖规则归一
      map.set(k, v);
    }
  } else if (isPlainObject(rawHeaders)) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (FORBIDDEN_KEYS.has(k) || typeof v !== 'string') continue;
      const kl = k.trim().toLowerCase();
      if (!kl) continue;
      map.set(kl, v);
    }
  }
  return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function normalizeSortedRecordEntries(obj) {
  if (!isPlainObject(obj)) return [];
  return Object.entries(obj)
    .filter(([k]) => !FORBIDDEN_KEYS.has(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function computeDescriptorProviderFp(keyBuf, descriptor) {
  if (!descriptor || descriptor.isOfficial || descriptor.id === BUILTIN_OFFICIAL_ID) {
    return hmacHex(keyBuf, JSON.stringify(['official', BUILTIN_OFFICIAL_ID]), 16);
  }
  const activeKeySet = new Set();
  for (const k of (descriptor.activeKeys || [])) {
    if (typeof k === 'string' && k.trim()) {
      activeKeySet.add(hmacHex(keyBuf, k.trim(), 64));
    }
  }
  const sortedUniqueHmacKeys = [...activeKeySet].sort();
  return hmacHex(
    keyBuf,
    JSON.stringify(['v1', descriptor.protocol || 'anthropic', descriptor.originAndPath || '', sortedUniqueHmacKeys]),
    16,
  );
}

export function computeDescriptorSnapshotHash(keyBuf, descriptor) {
  if (!descriptor || descriptor.isOfficial || descriptor.id === BUILTIN_OFFICIAL_ID) {
    return hmacHex(keyBuf, JSON.stringify({ source: 'official', id: BUILTIN_OFFICIAL_ID }), 32);
  }
  // 与 providerFp 同口径：启用/停用密钥集合各自去重按字典序排序，仅交换顺序或重复项不触发误失效，实际增删改启停必变哈希
  const enabledKeySet = new Set();
  const disabledKeySet = new Set();
  for (const slot of (descriptor.allKeySlots || [])) {
    if (!slot || typeof slot.key !== 'string' || !slot.key) continue;
    const h = hmacHex(keyBuf, slot.key, 64);
    if (slot.enabled === false) disabledKeySet.add(h);
    else enabledKeySet.add(h);
  }
  const canonical = {
    source: descriptor.source,
    id: descriptor.id,
    protocol: descriptor.protocol,
    baseURL: descriptor.normalizedBaseURL || '',
    providerKind: descriptor.providerKind || null,
    keyPoolStrategy: descriptor.keyPoolStrategy || 'failover',
    enabledKeys: [...enabledKeySet].sort(),
    disabledKeys: [...disabledKeySet].sort(),
    models: Array.isArray(descriptor.models) ? descriptor.models : [],
    defaultModel: descriptor.defaultModel || null,
    contextWindow: descriptor.contextWindow ?? null,
    // r376 (R2-重要2): 剔除模型目录探测缓存 modelWindows（best-effort 写盘，不属用户修改凭据/端点/模型配置），避免打开模型列表误触发既有会话 409 失效
    customHeaders: normalizeCustomHeadersObject(descriptor.customHeaders),
    tierModels: normalizeSortedRecordEntries(descriptor.tierModels),
  };
  return hmacHex(keyBuf, JSON.stringify(canonical), 32);
}

// ── 绑定表独立串行写队列、内存缓存、LRU 淘汰与损坏隔离 ─────────────────────────

let storeWriteChain = Promise.resolve();
let storeState = 'unknown'; // 'unknown' | 'ok' | 'corrupt'
let storeCache = {
  path: '',
  mtimeMs: -1,
  size: -1,
  ino: -1,
  ctimeMs: -1,
  data: null,
};
// 仅在内存维护 LRU 访问序（不因 GET 读操作写盘）
const bindingsLru = new Map();
const draftsLru = new Map();

function withStoreWriteLock(fn) {
  const next = storeWriteChain.catch(() => {}).then(fn);
  storeWriteChain = next.catch(() => {});
  return next;
}

function emptyStoreObject() {
  return {
    version: 1,
    bindings: Object.create(null),
    drafts: Object.create(null),
  };
}

function validateBindingRecord(rec) {
  if (!isPlainObject(rec)) return null;
  if (typeof rec.providerId !== 'string' || !rec.providerId.trim()) return null;
  if (typeof rec.source !== 'string' || !VALID_SOURCES.has(rec.source)) return null;
  if (rec.model !== null && (typeof rec.model !== 'string' || !MODEL_BINDING_RE.test(rec.model))) return null;
  if (typeof rec.configSnapshotHash !== 'string' || !rec.configSnapshotHash) return null;
  if (typeof rec.providerFp !== 'string' || !rec.providerFp) return null;
  if (typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt)) return null;
  return {
    providerId: rec.providerId,
    source: rec.source,
    model: rec.model,
    configSnapshotHash: rec.configSnapshotHash,
    providerFp: rec.providerFp,
    updatedAt: rec.updatedAt,
  };
}

function parseAndValidateStoreJson(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(stripBom(rawText));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.version !== 1) return null;
  if (!isPlainObject(parsed.bindings) || !isPlainObject(parsed.drafts)) return null;

  const out = emptyStoreObject();
  for (const [k, v] of Object.entries(parsed.bindings)) {
    if (FORBIDDEN_KEYS.has(k) || !SESSION_BINDING_ID_RE.test(k)) return null;
    const clean = validateBindingRecord(v);
    if (!clean) return null;
    out.bindings[k] = clean;
  }
  for (const [k, v] of Object.entries(parsed.drafts)) {
    if (FORBIDDEN_KEYS.has(k) || !SESSION_BINDING_ID_RE.test(k)) return null;
    const clean = validateBindingRecord(v);
    if (!clean) return null;
    out.drafts[k] = clean;
  }
  return out;
}

function syncLruFromStore(data) {
  const bKeys = Object.keys(data.bindings);
  for (const k of [...bindingsLru.keys()]) {
    if (!Object.prototype.hasOwnProperty.call(data.bindings, k)) bindingsLru.delete(k);
  }
  for (const k of bKeys) {
    if (!bindingsLru.has(k)) bindingsLru.set(k, data.bindings[k].updatedAt || Date.now());
  }
  const dKeys = Object.keys(data.drafts);
  for (const k of [...draftsLru.keys()]) {
    if (!Object.prototype.hasOwnProperty.call(data.drafts, k)) draftsLru.delete(k);
  }
  for (const k of dKeys) {
    if (!draftsLru.has(k)) draftsLru.set(k, data.drafts[k].updatedAt || Date.now());
  }
}

function touchLru(lruMap, key) {
  if (lruMap.has(key)) lruMap.delete(key);
  lruMap.set(key, Date.now());
}

function statMatchesCache(filePath, st, platform = process.platform) {
  if (!storeCache.data || storeCache.path !== filePath) return false;
  if (st.mtimeMs !== storeCache.mtimeMs || st.size !== storeCache.size) return false;
  if (platform !== 'win32') {
    if (st.ino !== storeCache.ino || st.ctimeMs !== storeCache.ctimeMs) return false;
  }
  return true;
}

async function quarantineCorruptStore(storePath, rawBytes, { platform = process.platform } = {}) {
  const dir = path.dirname(storePath);
  try {
    await ensureSafeDir(dir, { mode: 0o700, platform });
  } catch {
    return null;
  }
  const payload = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(String(rawBytes || ''), 'utf8');
  const sha12 = crypto.createHash('sha256').update(payload).digest('hex').slice(0, 12);
  const prefix = 'session-providers.corrupt-';

  let existing = [];
  try {
    const names = await fsp.readdir(dir);
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
      const full = path.join(dir, name);
      try {
        const st = await fsp.lstat(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        existing.push({ name, full, mtimeMs: st.mtimeMs });
      } catch {}
    }
  } catch {}

  // SHA-256 去重：已有同哈希隔离副本则直接复用
  const dup = existing.find((it) => it.name.startsWith(`${prefix}${sha12}-`));
  if (dup) return dup.full;

  const targetName = `${prefix}${sha12}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}.json`;
  const targetPath = path.join(dir, targetName);
  let fh = null;
  try {
    fh = await fsp.open(targetPath, 'wx', 0o600);
    await fh.writeFile(payload);
    await fh.sync();
    await fh.close();
    fh = null;
    existing.push({ name: targetName, full: targetPath, mtimeMs: Date.now() });
  } catch {
    await fh?.close().catch(() => {});
  }

  // 超限（> 3 份）按最旧淘汰
  if (existing.length > MAX_CORRUPT_QUARANTINE_FILES) {
    existing.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : 1));
    const toRemove = existing.slice(0, existing.length - MAX_CORRUPT_QUARANTINE_FILES);
    for (const item of toRemove) {
      await fsp.unlink(item.full).catch(() => {});
    }
  }
  return targetPath;
}

function cloneStoreData(data) {
  const out = emptyStoreObject();
  for (const [k, v] of Object.entries(data.bindings)) out.bindings[k] = { ...v };
  for (const [k, v] of Object.entries(data.drafts)) out.drafts[k] = { ...v };
  return out;
}

export async function readSessionProvidersStore({ bypassCache = false, storePath = getSessionProvidersStorePath(), platform = process.platform } = {}) {
  let fh = null;
  try {
    const opened = await openRegularFileNoFollow(storePath, { platform });
    fh = opened.fh;
    const st = opened.stat;

    if (!bypassCache && storeState === 'ok' && statMatchesCache(storePath, st, platform)) {
      await fh.close().catch(() => {});
      fh = null;
      return cloneStoreData(storeCache.data);
    }

    if (st.size > MAX_STORE_FILE_BYTES) {
      await fh.close().catch(() => {});
      fh = null;
      storeState = 'corrupt';
      await quarantineCorruptStore(storePath, Buffer.from(`size-exceeded:${st.size}`), { platform });
      throw makeStoreCorruptError();
    }

    const buf = await fh.readFile();
    await fh.close().catch(() => {});
    fh = null;

    const parsed = parseAndValidateStoreJson(buf.toString('utf8'));
    if (!parsed) {
      storeState = 'corrupt';
      await quarantineCorruptStore(storePath, buf, { platform });
      throw makeStoreCorruptError();
    }

    storeState = 'ok';
    storeCache = {
      path: storePath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      ino: st.ino,
      ctimeMs: st.ctimeMs,
      data: parsed,
    };
    syncLruFromStore(parsed);
    return cloneStoreData(parsed);
  } catch (err) {
    await fh?.close().catch(() => {});
    if (isSessionProviderError(err)) throw err;
    if (err?.code === 'ENOENT') {
      const empty = emptyStoreObject();
      storeState = 'ok';
      storeCache = { path: storePath, mtimeMs: -1, size: -1, ino: -1, ctimeMs: -1, data: empty };
      syncLruFromStore(empty);
      return cloneStoreData(empty);
    }
    storeState = 'corrupt';
    await quarantineCorruptStore(storePath, Buffer.from(`read-error:${err?.code || err?.name || 'unknown'}`), { platform });
    throw makeStoreCorruptError();
  }
}

async function persistSessionProvidersStore(nextData, { storePath = getSessionProvidersStorePath(), platform = process.platform } = {}) {
  const dir = path.dirname(storePath);
  await ensureSafeDir(dir, { mode: 0o700, platform });
  const serializable = { version: 1, bindings: {}, drafts: {} };
  for (const [k, v] of Object.entries(nextData.bindings)) {
    if (FORBIDDEN_KEYS.has(k) || !SESSION_BINDING_ID_RE.test(k)) continue;
    serializable.bindings[k] = { ...v };
  }
  for (const [k, v] of Object.entries(nextData.drafts)) {
    if (FORBIDDEN_KEYS.has(k) || !SESSION_BINDING_ID_RE.test(k)) continue;
    serializable.drafts[k] = { ...v };
  }
  await atomicWriteJson(storePath, serializable, { mode: 0o600, dirMode: 0o700, platform });
  // r376 (R2-重要1): 本进程写盘成功后严格基于已过滤 FORBIDDEN_KEYS 的 serializable 克隆刷新内存缓存，杜绝内存与磁盘分裂
  const st = await fsp.stat(storePath);
  const stored = cloneStoreData(serializable);
  storeState = 'ok';
  storeCache = {
    path: storePath,
    mtimeMs: st.mtimeMs,
    size: st.size,
    ino: st.ino,
    ctimeMs: st.ctimeMs,
    data: stored,
  };
  syncLruFromStore(stored);
}

/**
 * 绑定存储损坏重置（POST /api/sessions/provider-bindings/reset）。
 * 判定顺序：
 * 1. confirmReset === true（否则 400 INVALID_PROVIDER_BINDING）
 * 2. 检查磁盘存储是否确为损坏态（不依赖 provider-fp.key；未损坏一律返 409 SESSION_PROVIDER_STORE_NOT_CORRUPT）
 * 3. 损坏态备份原文件、重建空表、同步吊销全部旧路由并清缓存 → { ok: true, reset: true }
 */
export async function resetSessionProviderStore({ confirmReset, storePath = getSessionProvidersStorePath(), platform = process.platform } = {}) {
  if (confirmReset !== true) {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', '缺少显式确认参数 confirmReset: true');
  }
  return withStoreWriteLock(async () => {
    let isCorrupt = false;
    try {
      await readSessionProvidersStore({ bypassCache: true, storePath, platform });
    } catch (err) {
      if (isSessionProviderError(err) && err.code === 'SESSION_PROVIDER_STORE_CORRUPT') {
        isCorrupt = true;
      } else {
        throw err;
      }
    }
    if (!isCorrupt) {
      throw new SessionProviderError(409, 'SESSION_PROVIDER_STORE_NOT_CORRUPT', '会话服务商绑定存储未处于损坏状态，无需重置');
    }
    const empty = emptyStoreObject();
    await persistSessionProvidersStore(empty, { storePath, platform });
    bindingsLru.clear();
    draftsLru.clear();
    invalidatedLiveSessions.clear();
    revokeAllRoutes();
    return { ok: true, reset: true };
  });
}

// ── per-session 短临界区锁（带前缀、字典序防死锁、prev.catch 防毒化、队尾回收） ──

const sessionBindingLocks = new Map();

function normalizeLockKeys(keys) {
  const arr = Array.isArray(keys) ? keys : [keys];
  const unique = new Set();
  for (const raw of arr) {
    if (typeof raw !== 'string' || !raw) continue;
    if (!raw.startsWith('draft:') && !raw.startsWith('session:')) {
      throw new TypeError(`lock key must start with draft: or session:, got ${raw}`);
    }
    unique.add(raw);
  }
  return [...unique].sort();
}

export async function withSessionBindingLock(keys, fn) {
  const ordered = normalizeLockKeys(keys);
  if (ordered.length === 0) return fn();

  const releases = [];
  try {
    for (const key of ordered) {
      const prev = sessionBindingLocks.get(key) || Promise.resolve();
      let releaseSelf;
      const selfGate = new Promise((resolve) => { releaseSelf = resolve; });
      const chained = prev.catch(() => {}).then(() => selfGate);
      sessionBindingLocks.set(key, chained);
      releases.push({ key, chained, releaseSelf });
      await prev.catch(() => {});
    }
    return await fn();
  } finally {
    for (let i = releases.length - 1; i >= 0; i -= 1) {
      const { key, chained, releaseSelf } = releases[i];
      releaseSelf();
      if (sessionBindingLocks.get(key) === chained) {
        sessionBindingLocks.delete(key);
      }
    }
  }
}

export function getActiveBindingLockCountForTest() {
  return sessionBindingLocks.size;
}

// ── 草稿发送中、不可中断旁路任务与活跃槽位桥接（依赖反转） ──────────────────────

const inFlightDraftCounts = new Map();
// sessionId -> Set<{ id, kind, routeId, abort }>
const activeSideTasks = new Map();
// 曾经因为服务商变更/删除而失效的活跃/空闲会话（用于重授权时精确返回 rebuildsProcess: true）
const invalidatedLiveSessions = new Set();
// r376 (M5): 已存在执行环境且因换绑立即关闭空闲常驻槽位、正待下次发消息按新绑定冷启重建的会话集合
const pendingRebuildSessions = new Set();

export function markSessionSlotStarted(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  pendingRebuildSessions.delete(sessionId);
  pendingRebuildSessions.delete(sessionId.toLowerCase());
}

let slotBridge = {
  isSessionBusy: () => false,
  hasLiveOrIdleSlot: () => false,
  closeIdleSlotsForSession: () => {},
};

export function registerSessionSlotBridge(bridge) {
  if (!bridge || typeof bridge !== 'object') return;
  slotBridge = {
    isSessionBusy: typeof bridge.isSessionBusy === 'function' ? bridge.isSessionBusy : () => false,
    hasLiveOrIdleSlot: typeof bridge.hasLiveOrIdleSlot === 'function' ? bridge.hasLiveOrIdleSlot : () => false,
    closeIdleSlotsForSession: typeof bridge.closeIdleSlotsForSession === 'function' ? bridge.closeIdleSlotsForSession : () => {},
  };
}

export function markDraftInFlight(draftId) {
  if (typeof draftId !== 'string' || !draftId) return;
  inFlightDraftCounts.set(draftId, (inFlightDraftCounts.get(draftId) || 0) + 1);
}

export function clearDraftInFlight(draftId) {
  if (typeof draftId !== 'string' || !draftId) return;
  const cur = (inFlightDraftCounts.get(draftId) || 0) - 1;
  if (cur <= 0) inFlightDraftCounts.delete(draftId);
  else inFlightDraftCounts.set(draftId, cur);
}

export function isDraftInFlight(draftId) {
  return typeof draftId === 'string' && (inFlightDraftCounts.get(draftId) || 0) > 0;
}

export function beginSideTask(sessionId, { kind = 'side', routeId = null, abort = null } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid) return { end: () => {}, setRouteId: () => {} };
  const rec = {
    id: crypto.randomUUID(),
    sessionId: sid,
    kind,
    routeId,
    abort,
    revoked: false,
  };
  let set = activeSideTasks.get(sid);
  if (!set) {
    set = new Set();
    activeSideTasks.set(sid, set);
  }
  set.add(rec);
  return {
    rec,
    setRouteId(rid) { rec.routeId = rid || null; },
    isRevoked() { return rec.revoked === true; },
    end() {
      const s = activeSideTasks.get(sid);
      if (s) {
        s.delete(rec);
        if (s.size === 0) activeSideTasks.delete(sid);
      }
    },
  };
}

export function hasActiveSideTask(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const s = activeSideTasks.get(sessionId);
  return Boolean(s && s.size > 0);
}

export function markSessionProviderInvalidated(sessionId) {
  if (typeof sessionId === 'string' && sessionId) {
    invalidatedLiveSessions.add(sessionId);
  }
}

// 监听路由吊销事件：同步中止全部关联不可中断旁路任务（btw / context / compact-segment）
registerRouteRevokeListener(({ revokedRouteIdSet }) => {
  if (!revokedRouteIdSet || revokedRouteIdSet.size === 0) return;
  for (const [sid, tasks] of activeSideTasks) {
    for (const task of [...tasks]) {
      if (task.routeId && revokedRouteIdSet.has(task.routeId)) {
        task.revoked = true;
        invalidatedLiveSessions.add(sid);
        try { task.abort?.(ROUTE_REVOKED_ERROR_MESSAGE); } catch {}
      }
    }
  }
});

// ── cc-switch.db WAL BigInt 探测与非阻塞短超时只读查询 ────────────────────────

export async function statCcSwitchDbSnapshot(dbPath = getCcSwitchDbPath()) {
  let mainSt;
  try {
    mainSt = await fsp.stat(dbPath, { bigint: true });
  } catch (err) {
    return { ok: false, exists: err?.code !== 'ENOENT', error: err?.code || 'STAT_FAILED' };
  }
  let wal = { walExists: false, mtimeNs: 0n, size: 0n, ino: 0n };
  try {
    const walSt = await fsp.stat(`${dbPath}-wal`, { bigint: true });
    wal = {
      walExists: true,
      mtimeNs: walSt.mtimeNs,
      size: walSt.size,
      ino: walSt.ino,
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      wal = { walExists: false, mtimeNs: 0n, size: 0n, ino: 0n };
    } else {
      return { ok: false, exists: true, error: err?.code || 'WAL_STAT_FAILED' };
    }
  }
  return {
    ok: true,
    exists: true,
    main: { mtimeNs: mainSt.mtimeNs, size: mainSt.size, ino: mainSt.ino },
    wal,
    signature: `${mainSt.mtimeNs}:${mainSt.size}:${mainSt.ino}|${wal.walExists ? `${wal.mtimeNs}:${wal.size}:${wal.ino}` : 'nowal'}`,
  };
}

let ccSwitchCache = { path: '', signature: '', rows: null };

export async function readCcSwitchRowsNonBlocking(dbPath = getCcSwitchDbPath(), { execFileImpl = execFileP } = {}) {
  const snap = await statCcSwitchDbSnapshot(dbPath);
  if (!snap.ok) {
    return { ok: false, missing: !snap.exists, reason: snap.exists ? 'read_error' : 'db_missing', rows: [], signature: '' };
  }
  if (ccSwitchCache.path === dbPath && ccSwitchCache.signature === snap.signature && Array.isArray(ccSwitchCache.rows)) {
    return { ok: true, missing: false, reason: null, rows: ccSwitchCache.rows, signature: snap.signature };
  }
  // 异步子进程短超时只读查询，避免同步 busy_timeout 阻塞主事件循环
  const sql = "SELECT id, name, app_type, category, is_current, settings_config FROM providers WHERE app_type IN ('claude','codex','opencode') ORDER BY sort_index";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { stdout } = await execFileImpl('sqlite3', ['-json', '-readonly', dbPath, sql], {
        timeout: 2000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      const t = String(stdout || '').trim();
      const rows = t ? JSON.parse(t) : [];
      if (!Array.isArray(rows)) return { ok: false, missing: false, reason: 'read_error', rows: [], signature: '' };
      ccSwitchCache = { path: dbPath, signature: snap.signature, rows };
      return { ok: true, missing: false, reason: null, rows, signature: snap.signature };
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { ok: false, missing: false, reason: 'sqlite3_missing', rows: [], signature: '' };
      }
      const msg = String(err?.stderr || err?.message || '');
      if (attempt === 0 && /locked|busy/i.test(msg)) {
        await sleep(80);
        continue;
      }
      return { ok: false, missing: false, reason: 'read_error', rows: [], signature: '' };
    }
  }
  return { ok: false, missing: false, reason: 'read_error', rows: [], signature: '' };
}

// ── 服务商描述符解析（custom > cc-switch，绑定后固定 source 绝不跨源回退） ────────

function normalizeModelList(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  const out = [];
  for (const item of rawModels) {
    const id = typeof item === 'string' ? item.trim() : (typeof item?.id === 'string' ? item.id.trim() : '');
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

function buildCustomDescriptor(raw, overrides = null) {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id.trim()) {
    return { found: true, valid: false, error: '自定义服务商配置结构损坏' };
  }
  const type = raw.type;
  if (type !== 'anthropic' && type !== 'openai' && type !== 'gemini') {
    return { found: true, valid: false, error: '自定义服务商协议类型不支持' };
  }
  const urlCheck = validateAndNormalizeUpstreamURL(raw.baseURL);
  if (!urlCheck.ok) {
    return { found: true, valid: false, error: urlCheck.error };
  }
  const primaryKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
  const backupSlots = Array.isArray(raw.apiKeys) ? raw.apiKeys : [];
  const allKeySlots = [];
  const activeKeys = [];
  if (primaryKey) {
    allKeySlots.push({ enabled: true, key: primaryKey });
    activeKeys.push(primaryKey);
  }
  for (const s of backupSlots) {
    if (!isPlainObject(s)) continue;
    const k = typeof s.key === 'string' ? s.key.trim() : '';
    if (!k) continue;
    const enabled = s.enabled !== false;
    allKeySlots.push({ enabled, key: k });
    if (enabled) activeKeys.push(k);
  }
  const isOllama = raw.providerKind === 'ollama';
  if (activeKeys.length === 0 && !isOllama) {
    return { found: true, valid: false, error: '服务商缺少有效的 API 密钥' };
  }

  const models = normalizeModelList(raw.models);
  const ov = isPlainObject(overrides?.[raw.id]) ? overrides[raw.id] : null;
  const defaultModel = (typeof ov?.defaultModel === 'string' && ov.defaultModel.trim())
    ? ov.defaultModel.trim()
    : (typeof raw.defaultModel === 'string' && raw.defaultModel.trim() ? raw.defaultModel.trim() : null);
  const tierModels = isPlainObject(ov?.tierModels)
    ? ov.tierModels
    : (isPlainObject(raw.tierModels) ? raw.tierModels : null);
  const contextWindow = (raw.contextWindow !== undefined && raw.contextWindow !== null && Number.isFinite(Number(raw.contextWindow)) && Number(raw.contextWindow) > 0)
    ? Math.floor(Number(raw.contextWindow))
    : null;
  const modelWindows = isPlainObject(raw.modelWindows) ? raw.modelWindows : null;
  const customHeaders = raw.customHeaders || null;
  const keyPoolStrategy = raw.keyPoolStrategy === 'round_robin' ? 'round_robin' : 'failover';

  return {
    found: true,
    valid: true,
    id: raw.id,
    source: 'custom',
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : raw.id,
    protocol: type,
    isOfficial: false,
    normalizedBaseURL: urlCheck.normalizedBaseURL,
    originAndPath: urlCheck.originAndPath,
    urlInfo: urlCheck,
    primaryKey,
    apiKeys: backupSlots,
    allKeySlots,
    activeKeys,
    keyPoolStrategy,
    providerKind: isOllama ? 'ollama' : undefined,
    models,
    defaultModel,
    tierModels,
    contextWindow,
    modelWindows,
    customHeaders,
    modelMeta: isPlainObject(raw.modelMeta) ? raw.modelMeta : null,
  };
}

function buildCcSwitchDescriptor(row, { providerModelsMap = {}, overrides = {} } = {}) {
  if (!isPlainObject(row) || typeof row.id !== 'string') {
    return { found: true, valid: false, error: 'cc-switch 服务商记录损坏' };
  }
  if (row.category === 'official') {
    return {
      found: true,
      valid: true,
      id: BUILTIN_OFFICIAL_ID,
      source: 'official',
      name: row.name || 'Claude 官方',
      protocol: 'official',
      isOfficial: true,
      models: [],
      defaultModel: null,
    };
  }
  let cfg;
  try {
    cfg = JSON.parse(row.settings_config || '{}');
  } catch {
    return { found: true, valid: false, error: 'cc-switch 服务商配置 JSON 解析失败' };
  }
  if (!isPlainObject(cfg)) {
    return { found: true, valid: false, error: 'cc-switch 服务商配置结构非法' };
  }

  const ov = isPlainObject(overrides?.[row.id]) ? overrides[row.id] : null;
  if (row.app_type === 'codex' || row.app_type === 'opencode') {
    const o = isPlainObject(cfg.options) ? cfg.options : {};
    const rawBase = o.baseURL || o.base_url || '';
    const apiKey = String(o.apiKey || o.api_key || '').trim();
    const urlCheck = validateAndNormalizeUpstreamURL(rawBase);
    if (!urlCheck.ok) return { found: true, valid: false, error: urlCheck.error };
    if (!apiKey) return { found: true, valid: false, error: '服务商缺少有效 API 密钥' };
    const rawModels = isPlainObject(cfg.models) ? Object.keys(cfg.models) : [];
    const selectedModels = Array.isArray(providerModelsMap?.[row.id]) && providerModelsMap[row.id].length
      ? normalizeModelList(providerModelsMap[row.id])
      : normalizeModelList(rawModels);
    const defaultModel = (typeof ov?.defaultModel === 'string' && ov.defaultModel.trim())
      ? ov.defaultModel.trim()
      : (selectedModels[0] || null);
    return {
      found: true,
      valid: true,
      id: row.id,
      source: 'cc-switch',
      name: row.name || row.id,
      protocol: 'openai',
      isOfficial: false,
      normalizedBaseURL: urlCheck.normalizedBaseURL,
      originAndPath: urlCheck.originAndPath,
      urlInfo: urlCheck,
      primaryKey: apiKey,
      apiKeys: [],
      allKeySlots: [{ enabled: true, key: apiKey }],
      activeKeys: [apiKey],
      keyPoolStrategy: 'failover',
      models: selectedModels,
      defaultModel,
      tierModels: isPlainObject(ov?.tierModels) ? ov.tierModels : null,
      contextWindow: null,
      modelWindows: null,
      customHeaders: null,
    };
  }

  // app_type === 'claude'
  const env = isPlainObject(cfg.env) ? cfg.env : {};
  const rawBase = String(env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_URL || '').trim();
  const apiKey = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
  const urlCheck = validateAndNormalizeUpstreamURL(rawBase);
  if (!urlCheck.ok) return { found: true, valid: false, error: urlCheck.error };
  if (!apiKey) return { found: true, valid: false, error: '服务商缺少有效鉴权凭据' };
  const envModels = [...new Set(
    Object.entries(env)
      .filter(([k, v]) => /_MODEL$/.test(k) && typeof v === 'string' && v.trim())
      .map(([, v]) => v.trim()),
  )];
  const selectedModels = Array.isArray(providerModelsMap?.[row.id]) && providerModelsMap[row.id].length
    ? normalizeModelList(providerModelsMap[row.id])
    : envModels;
  const defaultModel = (typeof ov?.defaultModel === 'string' && ov.defaultModel.trim())
    ? ov.defaultModel.trim()
    : (String(env.ANTHROPIC_MODEL || env.CLAUDE_MODEL || '').trim() || selectedModels[0] || null);
  return {
    found: true,
    valid: true,
    id: row.id,
    source: 'cc-switch',
    name: row.name || row.id,
    protocol: 'anthropic',
    isOfficial: false,
    normalizedBaseURL: urlCheck.normalizedBaseURL,
    originAndPath: urlCheck.originAndPath,
    urlInfo: urlCheck,
    primaryKey: apiKey,
    apiKeys: [],
    allKeySlots: [{ enabled: true, key: apiKey }],
    activeKeys: [apiKey],
    keyPoolStrategy: 'failover',
    models: selectedModels,
    defaultModel,
    tierModels: isPlainObject(ov?.tierModels) ? ov.tierModels : null,
    contextWindow: null,
    modelWindows: null,
    customHeaders: env.ANTHROPIC_CUSTOM_HEADERS || null,
  };
}

async function readCustomProvidersSafe() {
  const p = getCustomProvidersPath();
  try {
    const raw = await fsp.readFile(p, 'utf8');
    const parsed = JSON.parse(stripBom(raw));
    if (!Array.isArray(parsed)) return { ok: false, list: [] };
    return { ok: true, list: parsed };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, list: [] };
    return { ok: false, list: [] };
  }
}

async function isCcSwitchImportedFlagSet() {
  try {
    await fsp.access(getCcSwitchImportedFlagPath());
    return true;
  } catch {
    return false;
  }
}

/**
 * 按指定来源或默认优先级（custom > cc-switch）解析服务商描述符。
 * forcedSource 非空时绝不跨源静默回退。
 */
export async function resolveProviderDescriptor(providerId, { forcedSource = null, checkDns = false } = {}) {
  if (providerId === BUILTIN_OFFICIAL_ID) {
    if (forcedSource && forcedSource !== 'official') {
      return { found: false, valid: false, error: '服务商来源不匹配' };
    }
    return {
      found: true,
      valid: true,
      id: BUILTIN_OFFICIAL_ID,
      source: 'official',
      name: 'Claude 官方',
      protocol: 'official',
      isOfficial: true,
      models: [],
      defaultModel: null,
    };
  }

  const overrides = (await readOptionalJson(getProviderOverridesPath())) || {};

  if (!forcedSource || forcedSource === 'custom') {
    const customRes = await readCustomProvidersSafe();
    if (customRes.ok) {
      const hit = customRes.list.find((p) => p && typeof p === 'object' && p.id === providerId);
      if (hit) {
        const desc = buildCustomDescriptor(hit, overrides);
        if (desc.valid && checkDns) {
          const dnsRes = await verifyUpstreamDnsForBinding(desc.urlInfo);
          if (!dnsRes.ok) return { found: true, valid: false, error: dnsRes.error };
        }
        return desc;
      }
    } else if (forcedSource === 'custom') {
      return { found: true, valid: false, error: '自定义服务商配置文件不可读' };
    }
    if (forcedSource === 'custom') {
      return { found: false, valid: false, error: '服务商不存在' };
    }
  }

  if (!forcedSource || forcedSource === 'cc-switch') {
    const imported = forcedSource === 'cc-switch' ? false : await isCcSwitchImportedFlagSet();
    if (!imported) {
      const dbRes = await readCcSwitchRowsNonBlocking();
      if (!dbRes.ok) {
        if (dbRes.reason === 'sqlite3_missing') {
          return {
            found: true,
            valid: false,
            reason: 'sqlite3_missing',
            error: '无法读取外部 cc-switch 数据库：sqlite3 命令不可用',
          };
        }
        if (forcedSource === 'cc-switch') {
          return {
            found: true,
            valid: false,
            reason: dbRes.reason || 'read_error',
            error: '外部 cc-switch 数据库不可用',
          };
        }
        return { found: false, valid: false, error: '服务商不存在' };
      }
      const hit = dbRes.rows.find((r) => r && r.id === providerId);
      if (hit) {
        const providerModelsMap = (await readOptionalJson(getProviderModelsPath())) || {};
        const desc = buildCcSwitchDescriptor(hit, { providerModelsMap, overrides });
        if (desc.valid && checkDns && !desc.isOfficial) {
          const dnsRes = await verifyUpstreamDnsForBinding(desc.urlInfo);
          if (!dnsRes.ok) return { found: true, valid: false, error: dnsRes.error };
        }
        return desc;
      }
    }
  }

  return { found: false, valid: false, error: '服务商不存在' };
}

// ── 全局当前服务商状态与官方 OAuth 判定 ────────────────────────────────────────

export async function readLocalClaudeOAuthToken() {
  // 先读隔离/当前 HOME 下的 ~/.claude/.credentials.json，再查 macOS Keychain（仅当真实家目录一致且未覆写 CLAUDE_CONFIG_DIR 时查系统钥匙串，防止隔离环境越界）
  try {
    const raw = await fsp.readFile(getCredentialsJsonPath(), 'utf8');
    const tok = JSON.parse(stripBom(raw))?.claudeAiOauth?.accessToken;
    if (typeof tok === 'string' && tok.trim()) return tok.trim();
  } catch {}
  if (process.platform === 'darwin') {
    const customConfigDir = typeof process.env.CLAUDE_CONFIG_DIR === 'string' && process.env.CLAUDE_CONFIG_DIR.trim();
    let realUserHome = '';
    try { realUserHome = userInfo().homedir; } catch {}
    const currentHome = homedir();
    const sameRealHome = Boolean(realUserHome) && path.resolve(currentHome) === path.resolve(realUserHome);
    if (!customConfigDir && sameRealHome) {
      try {
        const { stdout } = await execFileP(
          'security',
          ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
          { timeout: 3000 },
        );
        const tok = JSON.parse(stdout)?.claudeAiOauth?.accessToken;
        if (typeof tok === 'string' && tok.trim()) return tok.trim();
      } catch {}
    }
  }
  return '';
}

export async function isGlobalProviderOfficial() {
  const settings = (await readOptionalJson(getSettingsJsonPath())) || {};
  const env = isPlainObject(settings.env) ? settings.env : {};
  const rawBase = String(env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_URL || '').trim();
  if (!isOfficialAnthropic(rawBase)) return false;
  // 若有任意第三方回环代理活跃标记且 settings 指向本地回环，已在 isOfficialAnthropic 判 false
  return true;
}

/**
 * 严格按方案 §4.1 & 契约 §2.2 & Spike 5 顺序校验目标官方服务商：
 * 1. 先判环境支持性（全局当前为第三方服务商时返 409 OFFICIAL_ISOLATION_UNSUPPORTED）；
 * 2. 再判本机登录态（readLocalClaudeOAuthToken() 为空返 409 OFFICIAL_AUTH_MISSING）。
 */
export async function checkOfficialTargetAvailability() {
  const globalOfficial = await isGlobalProviderOfficial();
  if (!globalOfficial) {
    return {
      ok: false,
      status: 409,
      code: 'OFFICIAL_ISOLATION_UNSUPPORTED',
      error: '全局当前使用第三方服务商，暂不支持单会话切换至 Claude 官方',
    };
  }
  const oauthTok = await readLocalClaudeOAuthToken();
  if (!oauthTok) {
    return {
      ok: false,
      status: 409,
      code: 'OFFICIAL_AUTH_MISSING',
      error: '未检测到本机 Claude 官方订阅登录态，请先完成官方登录后重试',
    };
  }
  return { ok: true };
}

export async function resolveGlobalEffectiveState(keyBuf) {
  const settings = (await readOptionalJson(getSettingsJsonPath())) || {};
  const env = isPlainObject(settings.env) ? settings.env : {};
  const rawBase = String(env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_URL || '').trim();
  const settingsModel = String(env.ANTHROPIC_MODEL || env.CLAUDE_MODEL || settings.model || '').trim() || null;

  const activeJson = await readOptionalJson(getActiveProviderPath());
  const activeId = typeof activeJson?.id === 'string' && activeJson.id.trim() ? activeJson.id.trim() : null;

  if (isOfficialAnthropic(rawBase)) {
    return {
      providerId: BUILTIN_OFFICIAL_ID,
      name: 'Claude 官方',
      model: settingsModel,
      providerFp: computeDescriptorProviderFp(keyBuf, { isOfficial: true, id: BUILTIN_OFFICIAL_ID }),
      available: true,
      isOfficial: true,
      descriptor: { id: BUILTIN_OFFICIAL_ID, source: 'official', isOfficial: true, name: 'Claude 官方', protocol: 'official', models: [], defaultModel: null },
    };
  }

  // 全局第三方：优先解析 active-provider.json 指向的服务商以复用一致指纹与名称
  if (activeId && activeId !== BUILTIN_OFFICIAL_ID) {
    const desc = await resolveProviderDescriptor(activeId, { checkDns: false });
    if (desc.found && desc.valid && !desc.isOfficial) {
      return {
        providerId: desc.id,
        name: desc.name,
        model: settingsModel || desc.defaultModel || desc.models[0] || null,
        providerFp: computeDescriptorProviderFp(keyBuf, desc),
        available: true,
        isOfficial: false,
        descriptor: desc,
      };
    }
  }

  // 兜底：直接基于 settings.json 计算稳定不可逆 HMAC 指纹（绝不回显明文）
  let protocol = 'anthropic';
  const oaMarker = await readOptionalJson(path.join(getConfigDir(), 'openai-active.json'));
  const gmMarker = await readOptionalJson(path.join(getConfigDir(), 'gemini-active.json'));
  const anMarker = await readOptionalJson(path.join(getConfigDir(), 'anthropic-active.json'));
  let originAndPath = rawBase;
  let activeKeys = [];
  const rawCred = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
  if (rawCred) activeKeys.push(rawCred);
  let fallbackName = '全局默认';

  const pickMarker = (m, proto) => {
    if (!isPlainObject(m)) return false;
    protocol = proto;
    if (typeof m.baseURL === 'string' && m.baseURL.trim()) {
      const u = validateAndNormalizeUpstreamURL(m.baseURL, { allowMainServerMissing: true });
      originAndPath = u.ok ? u.originAndPath : hmacHex(keyBuf, m.baseURL, 16);
    }
    if (typeof m.providerName === 'string' && m.providerName.trim()) fallbackName = m.providerName.trim();
    const k = String(m.apiKey || m.authToken || m.credHash || '').trim();
    if (k) activeKeys = [k];
    return true;
  };
  const normRaw = validateAndNormalizeUpstreamURL(rawBase, { allowMainServerMissing: true });
  if (normRaw.ok && normRaw.isExplicitLoopback) {
    if (normRaw.port === 8790 && gmMarker) pickMarker(gmMarker, 'gemini');
    else if ((normRaw.port === 8789 || normRaw.port === 8799) && anMarker) pickMarker(anMarker, 'anthropic');
    else if (oaMarker) pickMarker(oaMarker, 'openai');
    else if (anMarker) pickMarker(anMarker, 'anthropic');
    else if (gmMarker) pickMarker(gmMarker, 'gemini');
  } else if (normRaw.ok) {
    originAndPath = normRaw.originAndPath;
  } else {
    originAndPath = `opaque:${hmacHex(keyBuf, rawBase, 16)}`;
  }

  const fp = computeDescriptorProviderFp(keyBuf, {
    isOfficial: false,
    protocol,
    originAndPath,
    activeKeys,
  });
  return {
    providerId: activeId,
    name: fallbackName,
    model: settingsModel,
    providerFp: fp,
    available: true,
    isOfficial: false,
    descriptor: null,
  };
}

// ── 外部业务 API（GET / PUT / 迁移 / 删除 / 运行时上下文解析） ────────────────────

export function validateSessionBindingId(id) {
  return typeof id === 'string' && !FORBIDDEN_KEYS.has(id) && SESSION_BINDING_ID_RE.test(id);
}

function formatEffectiveOut(eff) {
  const out = {
    providerId: eff.providerId ?? null,
    name: eff.name || '',
    model: eff.model ?? null,
    providerFp: eff.providerFp || '',
    available: eff.available === true,
  };
  if (!out.available && typeof eff.unavailableReason === 'string' && eff.unavailableReason) {
    out.unavailableReason = eff.unavailableReason;
  }
  return out;
}

function formatBindingOut(binding) {
  if (!binding) return null;
  return {
    providerId: binding.providerId,
    model: binding.model ?? null,
    updatedAt: binding.updatedAt,
  };
}

/**
 * 评估已落盘绑定记录的当前有效性（不跨源回退、不写盘）。
 */
async function evaluateExistingBinding(keyBuf, binding) {
  if (binding.source === 'official' || binding.providerId === BUILTIN_OFFICIAL_ID) {
    const offCheck = await checkOfficialTargetAvailability();
    if (!offCheck.ok) {
      return {
        available: false,
        code: offCheck.code,
        unavailableReason: offCheck.error,
        providerId: BUILTIN_OFFICIAL_ID,
        name: 'Claude 官方',
        model: binding.model ?? null,
        providerFp: binding.providerFp,
        isOfficial: true,
        descriptor: null,
      };
    }
    return {
      available: true,
      code: null,
      unavailableReason: null,
      providerId: BUILTIN_OFFICIAL_ID,
      name: 'Claude 官方',
      model: binding.model ?? null,
      providerFp: binding.providerFp,
      isOfficial: true,
      descriptor: {
        id: BUILTIN_OFFICIAL_ID,
        source: 'official',
        name: 'Claude 官方',
        protocol: 'official',
        isOfficial: true,
        models: [],
        defaultModel: null,
      },
    };
  }

  // 严格按 binding.source 解析（绝不跨源回退）
  const desc = await resolveProviderDescriptor(binding.providerId, { forcedSource: binding.source, checkDns: false });
  if (!desc.found) {
    return {
      available: false,
      code: 'SESSION_PROVIDER_UNAVAILABLE',
      unavailableReason: '绑定的服务商已被删除，请重新选择或恢复跟随全局',
      providerId: binding.providerId,
      name: binding.providerId,
      model: binding.model ?? null,
      providerFp: binding.providerFp,
      isOfficial: false,
      descriptor: null,
    };
  }
  if (!desc.valid) {
    return {
      available: false,
      code: 'SESSION_PROVIDER_UNAVAILABLE',
      unavailableReason: desc.reason === 'sqlite3_missing'
        ? (desc.error || '无法读取外部 cc-switch 数据库：sqlite3 命令不可用')
        : '绑定的服务商配置已失效或未通过安全校验，请重新确认绑定',
      providerId: binding.providerId,
      name: desc.name || binding.providerId,
      model: binding.model ?? null,
      providerFp: binding.providerFp,
      isOfficial: false,
      descriptor: null,
    };
  }

  const curSnapshotHash = computeDescriptorSnapshotHash(keyBuf, desc);
  if (curSnapshotHash !== binding.configSnapshotHash) {
    return {
      available: false,
      code: 'SESSION_PROVIDER_UNAVAILABLE',
      unavailableReason: '服务商配置已变更，请重新确认绑定',
      providerId: binding.providerId,
      name: desc.name || binding.providerId,
      model: binding.model ?? null,
      // 契约 §2.1: 未重新授权前，effective.providerFp 保持上次授权指纹
      providerFp: binding.providerFp,
      isOfficial: false,
      descriptor: null,
    };
  }

  // 模型是否在当前非空模型列表中仍有效
  if (binding.model && desc.models.length > 0 && !desc.models.includes(binding.model)) {
    return {
      available: false,
      code: 'SESSION_PROVIDER_UNAVAILABLE',
      unavailableReason: '服务商模型列表已变更，请重新确认绑定',
      providerId: binding.providerId,
      name: desc.name || binding.providerId,
      model: binding.model ?? null,
      providerFp: binding.providerFp,
      isOfficial: false,
      descriptor: null,
    };
  }

  return {
    available: true,
    code: null,
    unavailableReason: null,
    providerId: desc.id,
    name: desc.name,
    model: binding.model ?? desc.defaultModel ?? desc.models[0] ?? null,
    providerFp: binding.providerFp,
    isOfficial: false,
    descriptor: desc,
  };
}

/**
 * GET /api/sessions/:sessionId/provider(?draft=true)
 */
export async function getSessionProviderBinding(sessionId, { draft = false } = {}) {
  if (!validateSessionBindingId(sessionId)) {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', '会话编号格式不合法');
  }
  if (typeof draft !== 'boolean') {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', 'draft 参数必须为布尔值');
  }
  // 全局错误优先级：参数校验 (400) -> PROVIDER_FP_KEY_CORRUPT (409) -> SESSION_PROVIDER_STORE_CORRUPT (409)
  const keyBuf = await loadOrCreateProviderFpKey();
  const store = await readSessionProvidersStore();

  const bucket = draft ? store.drafts : store.bindings;
  const binding = Object.prototype.hasOwnProperty.call(bucket, sessionId) ? bucket[sessionId] : null;
  if (!binding) {
    const globalEff = await resolveGlobalEffectiveState(keyBuf);
    return {
      ok: true,
      mode: 'global',
      binding: null,
      effective: formatEffectiveOut(globalEff),
    };
  }

  // 仅在内存刷新 LRU 访问序（不写盘）
  touchLru(draft ? draftsLru : bindingsLru, sessionId);
  const evalRes = await evaluateExistingBinding(keyBuf, binding);
  return {
    ok: true,
    mode: 'session',
    binding: formatBindingOut(binding),
    effective: formatEffectiveOut(evalRes),
  };
}

function resolveTargetModelForDescriptor(desc, rawModel) {
  if (rawModel === undefined || rawModel === null) {
    if (desc.isOfficial) return null;
    if (desc.defaultModel && (desc.models.length === 0 || desc.models.includes(desc.defaultModel))) {
      return desc.defaultModel;
    }
    if (desc.models.length > 0) return desc.models[0];
    throw new SessionProviderError(409, 'SESSION_PROVIDER_UNAVAILABLE', '该服务商未配置可用模型，无法绑定');
  }
  if (typeof rawModel !== 'string' || !rawModel.trim() || !MODEL_BINDING_RE.test(rawModel)) {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', 'model 格式不合法');
  }
  if (!desc.isOfficial && desc.models.length > 0 && !desc.models.includes(rawModel)) {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', '所选模型不在该服务商可用模型列表内');
  }
  return rawModel;
}

function tryEvictOneBinding(storeData) {
  const candidates = [...bindingsLru.keys()].filter((id) => Object.prototype.hasOwnProperty.call(storeData.bindings, id));
  // 若有未进 LRU 的条目也补入候选
  for (const id of Object.keys(storeData.bindings)) {
    if (!bindingsLru.has(id)) candidates.unshift(id);
  }
  for (const id of candidates) {
    if (slotBridge.hasLiveOrIdleSlot(id) || slotBridge.isSessionBusy(id) || hasActiveSideTask(id)) {
      continue;
    }
    delete storeData.bindings[id];
    bindingsLru.delete(id);
    console.warn(`[session-providers] bindings 容量达上限 (${MAX_SESSION_BINDINGS})，已按 LRU 淘汰 1 条冷会话绑定`);
    return true;
  }
  return false;
}

function tryEvictOneDraft(storeData) {
  const candidates = [...draftsLru.keys()].filter((id) => Object.prototype.hasOwnProperty.call(storeData.drafts, id));
  for (const id of Object.keys(storeData.drafts)) {
    if (!draftsLru.has(id)) candidates.unshift(id);
  }
  for (const id of candidates) {
    if (isDraftInFlight(id)) continue;
    delete storeData.drafts[id];
    draftsLru.delete(id);
    return true;
  }
  return false;
}

/**
 * PUT /api/sessions/:sessionId/provider
 */
export async function setSessionProviderBinding(sessionId, body) {
  if (!validateSessionBindingId(sessionId)) {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', '会话编号格式不合法');
  }
  if (!isPlainObject(body)) {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', '请求体必须是 JSON 对象');
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'providerId')) {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', '缺少必填字段 providerId');
  }
  const { providerId, model, draft = false } = body;
  if (typeof draft !== 'boolean') {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', 'draft 必须为布尔值');
  }
  if (providerId !== null && (typeof providerId !== 'string' || !providerId.trim())) {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', 'providerId 必须为非空字符串或 null');
  }
  if (model !== undefined && model !== null) {
    if (typeof model !== 'string' || !model.trim() || !MODEL_BINDING_RE.test(model)) {
      throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', 'model 必须为合法模型名称或 null');
    }
  }
  if (providerId === null && model !== undefined && model !== null) {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', '恢复跟随全局时不得同时指定 model');
  }

  // 全局错误优先级：400 参数校验 → 409 PROVIDER_FP_KEY_CORRUPT → 409 SESSION_PROVIDER_STORE_CORRUPT
  const keyBuf = await loadOrCreateProviderFpKey();
  // 先读一次校验存储未损坏
  await readSessionProvidersStore();

  const lockKey = `${draft ? 'draft' : 'session'}:${sessionId}`;
  const assertNotBusy = () => {
    // 忙碌检查：运行中主回合、冷启短占位、草稿发送中、或不可中断旁路任务（btw/context/compact-segment）
    if (draft) {
      if (isDraftInFlight(sessionId)) {
        throw new SessionProviderError(409, 'SESSION_BUSY', '草稿首条消息正在发送中，暂不可切换服务商');
      }
    } else if (slotBridge.isSessionBusy(sessionId) || hasActiveSideTask(sessionId)) {
      throw new SessionProviderError(409, 'SESSION_BUSY', '当前会话正在执行任务，请等待结束后再切换服务商');
    }
  };

  // r376 (R2-重要3): 两段短临界区锁——① 先在短锁内初检忙碌（快速拒绝已忙会话），② 锁外执行耗时外部 IO / DNS 校验，
  // ③ 重新进入短临界区二次复核忙碌与草稿状态并写盘，彻底闭合与主会话冷启/旁路任务并发 TOCTOU 竞态且零长持锁。
  await withSessionBindingLock(lockKey, () => {
    assertNotBusy();
  });

  // 预解析目标服务商（在写锁与会话锁外完成外部 IO / DNS 校验）
  let targetDescriptor = null;
  let resolvedModel = null;
  let nextFp = null;
  let nextSnapshotHash = null;

  if (providerId !== null) {
    if (providerId === BUILTIN_OFFICIAL_ID) {
      // 先判环境支持性，再判本机登录态
      const offCheck = await checkOfficialTargetAvailability();
      if (!offCheck.ok) {
        throw new SessionProviderError(offCheck.status, offCheck.code, offCheck.error);
      }
      targetDescriptor = {
        found: true,
        valid: true,
        id: BUILTIN_OFFICIAL_ID,
        source: 'official',
        name: 'Claude 官方',
        protocol: 'official',
        isOfficial: true,
        models: [],
        defaultModel: null,
      };
      resolvedModel = resolveTargetModelForDescriptor(targetDescriptor, model);
      nextFp = computeDescriptorProviderFp(keyBuf, targetDescriptor);
      nextSnapshotHash = computeDescriptorSnapshotHash(keyBuf, targetDescriptor);
    } else {
      const desc = await resolveProviderDescriptor(providerId, { checkDns: true });
      if (!desc.found) {
        throw new SessionProviderError(404, 'PROVIDER_NOT_FOUND', '指定的服务商不存在');
      }
      if (!desc.valid) {
        throw new SessionProviderError(409, 'SESSION_PROVIDER_UNAVAILABLE', desc.error || '指定的服务商不可用');
      }
      targetDescriptor = desc;
      resolvedModel = resolveTargetModelForDescriptor(desc, model);
      nextFp = computeDescriptorProviderFp(keyBuf, desc);
      nextSnapshotHash = computeDescriptorSnapshotHash(keyBuf, desc);
    }
  }

  return withSessionBindingLock(lockKey, async () => {
    // 二次复核忙碌态：防止锁外等待 DNS / IO 期间主会话冷启或旁路任务抢先进锁占位
    assertNotBusy();

    // r376 (R3-建议C): 在全局 withStoreWriteLock 外预评估原绑定有效性（可能触发外部 sqlite3 查询），避免阻塞其它会话写盘
    const preStore = await readSessionProvidersStore();
    const preBucket = draft ? preStore.drafts : preStore.bindings;
    const prePrev = Object.prototype.hasOwnProperty.call(preBucket, sessionId) ? preBucket[sessionId] : null;
    let prePrevWasInvalid = false;
    if (prePrev) {
      const prevEval = await evaluateExistingBinding(keyBuf, prePrev);
      prePrevWasInvalid = !prevEval.available;
    }

    const writeResult = await withStoreWriteLock(async () => {
      const store = await readSessionProvidersStore();
      const bucket = draft ? store.drafts : store.bindings;
      const prev = Object.prototype.hasOwnProperty.call(bucket, sessionId) ? bucket[sessionId] : null;
      const hasLive = !draft && slotBridge.hasLiveOrIdleSlot(sessionId);
      const wasInvalidated = !draft && invalidatedLiveSessions.has(sessionId);
      const hadPendingRebuild = !draft && pendingRebuildSessions.has(sessionId);
      const prevWasInvalid = Boolean(prev && prePrev && prev.configSnapshotHash === prePrev.configSnapshotHash && prePrevWasInvalid);

      if (providerId === null) {
        // 恢复跟随全局
        const hadBinding = Boolean(prev);
        if (hadBinding) {
          delete bucket[sessionId];
          (draft ? draftsLru : bindingsLru).delete(sessionId);
          await persistSessionProvidersStore(store);
        }
        const rebuildsProcess = Boolean(!draft && hadBinding && (hasLive || wasInvalidated || hadPendingRebuild));
        if (!draft && hadBinding) {
          // r376 (M5): 从独立绑定恢复跟随全局落盘后立即关闭空闲常驻槽位并吊销对应隔离路由
          try { slotBridge.closeIdleSlotsForSession(sessionId); } catch {}
        }
        if (!draft && wasInvalidated) {
          invalidatedLiveSessions.delete(sessionId);
        }
        if (!draft && hadPendingRebuild) {
          pendingRebuildSessions.delete(sessionId);
        }
        return { kind: 'global', rebuildsProcess };
      }

      // 绑定或更新绑定
      const isNewKey = !prev;
      if (isNewKey) {
        const cap = draft ? MAX_DRAFT_BINDINGS : MAX_SESSION_BINDINGS;
        while (Object.keys(bucket).length >= cap) {
          const evicted = draft ? tryEvictOneDraft(store) : tryEvictOneBinding(store);
          if (!evicted) {
            throw new SessionProviderError(409, 'SESSION_PROVIDER_CAPACITY_FULL', '会话服务商绑定数量已达上限且无可回收记录');
          }
        }
      }

      const sameBindingValue = Boolean(
        prev
        && prev.providerId === targetDescriptor.id
        && prev.source === targetDescriptor.source
        && (prev.model ?? null) === (resolvedModel ?? null)
        && prev.configSnapshotHash === nextSnapshotHash
        && prev.providerFp === nextFp,
      );

      const nextRecord = {
        providerId: targetDescriptor.id,
        source: targetDescriptor.source,
        model: resolvedModel ?? null,
        configSnapshotHash: nextSnapshotHash,
        providerFp: nextFp,
        updatedAt: Date.now(),
      };
      bucket[sessionId] = nextRecord;
      touchLru(draft ? draftsLru : bindingsLru, sessionId);
      await persistSessionProvidersStore(store);

      // rebuildsProcess 精确规则：
      // 存在活跃/空闲执行环境且实际配置变化，或此前执行环境已因服务商变更失效/待重建而重新授权绑定 → true；
      // 冷会话、草稿或未失效同值重复提交 → false。
      // r376 (M5): 发生有效变更落盘后立即关闭该会话全部空闲常驻槽位并吊销对应隔离路由，防止旁路快路径复用旧服务商。
      const configChanged = !sameBindingValue;
      const hasExecutionHistory = hasLive || hadPendingRebuild;
      const reauthorizedAfterInvalidation = Boolean(!draft && (wasInvalidated || (hasExecutionHistory && prevWasInvalid)));
      const rebuildsProcess = Boolean(!draft && ((hasExecutionHistory && configChanged) || reauthorizedAfterInvalidation));
      if (!draft && (configChanged || reauthorizedAfterInvalidation)) {
        try { slotBridge.closeIdleSlotsForSession(sessionId); } catch {}
        if (hasLive || hadPendingRebuild) {
          pendingRebuildSessions.add(sessionId);
        }
      }
      if (!draft && wasInvalidated) {
        invalidatedLiveSessions.delete(sessionId);
      }

      return { kind: 'session', nextRecord, rebuildsProcess };
    });

    if (writeResult.kind === 'global') {
      const globalEff = await resolveGlobalEffectiveState(keyBuf);
      return {
        ok: true,
        mode: 'global',
        binding: null,
        effective: formatEffectiveOut(globalEff),
        rebuildsProcess: writeResult.rebuildsProcess,
      };
    }

    return {
      ok: true,
      mode: 'session',
      binding: formatBindingOut(writeResult.nextRecord),
      effective: formatEffectiveOut({
        providerId: targetDescriptor.id,
        name: targetDescriptor.name,
        model: resolvedModel ?? targetDescriptor.defaultModel ?? targetDescriptor.models[0] ?? null,
        providerFp: nextFp,
        available: true,
      }),
      rebuildsProcess: writeResult.rebuildsProcess,
    };
  });
}

/**
 * CLI init 返回正式 sessionId 时原子迁移草稿绑定（按字典序锁 draft:/session:）：
 * - 若正式会话已有手动绑定，保留正式会话绑定并删除草稿绑定；
 * - 若无草稿绑定，空操作；
 * - 若首条消息失败/中断不调用此函数，保留草稿绑定。
 */
export async function migrateDraftBindingToSession(draftId, sessionId) {
  if (!validateSessionBindingId(draftId) || !validateSessionBindingId(sessionId)) return { migrated: false };
  return withSessionBindingLock([`draft:${draftId}`, `session:${sessionId}`], () => withStoreWriteLock(async () => {
    let store;
    try {
      store = await readSessionProvidersStore();
    } catch {
      return { migrated: false };
    }
    if (!Object.prototype.hasOwnProperty.call(store.drafts, draftId)) {
      return { migrated: false };
    }
    const draftRec = store.drafts[draftId];
    delete store.drafts[draftId];
    draftsLru.delete(draftId);

    const hasExistingSessionBinding = Object.prototype.hasOwnProperty.call(store.bindings, sessionId);
    if (!hasExistingSessionBinding) {
      while (Object.keys(store.bindings).length >= MAX_SESSION_BINDINGS) {
        if (!tryEvictOneBinding(store)) break;
      }
      if (Object.keys(store.bindings).length < MAX_SESSION_BINDINGS) {
        store.bindings[sessionId] = { ...draftRec, updatedAt: Date.now() };
        touchLru(bindingsLru, sessionId);
      }
    }
    await persistSessionProvidersStore(store);
    return { migrated: !hasExistingSessionBinding, keptExisting: hasExistingSessionBinding };
  }));
}

/**
 * 删除会话时同步清理对应绑定记录与残留孤儿隔离路由（归档不调用此函数，保留绑定）。
 * r376 (S3): 按精确键 + 大小写无关匹配删除，避免会话删盘路径小写化后漏删混合大小写键；同步吊销关联孤儿隔离路由。
 */
export async function deleteSessionProviderBinding(sessionId) {
  if (!validateSessionBindingId(sessionId)) return false;
  const targetLower = sessionId.toLowerCase();
  for (const k of [...invalidatedLiveSessions]) {
    if (k.toLowerCase() === targetLower) invalidatedLiveSessions.delete(k);
  }
  for (const k of [...pendingRebuildSessions]) {
    if (k.toLowerCase() === targetLower) pendingRebuildSessions.delete(k);
  }
  try { revokeRoutesBySession(sessionId); } catch {}
  return withSessionBindingLock(`session:${sessionId}`, () => withStoreWriteLock(async () => {
    let store;
    try {
      store = await readSessionProvidersStore();
    } catch {
      return false;
    }
    const matchedKeys = Object.keys(store.bindings).filter((k) => k === sessionId || k.toLowerCase() === targetLower);
    if (!matchedKeys.length) {
      return false;
    }
    for (const k of matchedKeys) {
      delete store.bindings[k];
      bindingsLru.delete(k);
    }
    await persistSessionProvidersStore(store);
    return true;
  }));
}

/**
 * 为 POST /api/chat 或旁路任务解析会话运行时服务商上下文（单包派生真相源）。
 * - 若未绑定且存储完好：返回 { mode: 'global', isOfficial, providerFp, descriptor, model, expectedRevision: 0 }
 * - 若已绑定且有效：返回 { mode: 'session', binding, descriptor, isOfficial, providerFp, model, expectedRevision, upstreamForProxy }
 * - 若密钥损坏 / 存储损坏 / 绑定失效 / 官方不支持 / 缺 OAuth：直接抛出对应 409 SessionProviderError（绝不回落全局！）
 */
export async function resolveSessionRuntimeContext({ sessionId = null, draftId = null, requestedModel = null } = {}) {
  // 当同时携带正式 sessionId 与 draftId 时，严格忽略 draftId
  const effectiveSid = (typeof sessionId === 'string' && sessionId.trim()) ? sessionId.trim() : null;
  const effectiveDraftId = (!effectiveSid && typeof draftId === 'string' && draftId.trim()) ? draftId.trim() : null;

  // 若存储文件损坏或密钥损坏：在发消息路径同样严格 Fail-Closed（检查绑定文件是否存在/可读）
  let store;
  try {
    store = await readSessionProvidersStore();
  } catch (err) {
    // 若同时密钥也损坏，按全局错误优先级返回 PROVIDER_FP_KEY_CORRUPT
    try { await loadOrCreateProviderFpKey(); } catch (keyErr) {
      if (isSessionProviderError(keyErr)) throw keyErr;
    }
    throw err;
  }

  let binding = null;
  let lookupKey = null;
  let isDraft = false;
  if (effectiveSid && Object.prototype.hasOwnProperty.call(store.bindings, effectiveSid)) {
    binding = store.bindings[effectiveSid];
    lookupKey = effectiveSid;
  } else if (effectiveDraftId && Object.prototype.hasOwnProperty.call(store.drafts, effectiveDraftId)) {
    binding = store.drafts[effectiveDraftId];
    lookupKey = effectiveDraftId;
    isDraft = true;
  }

  if (!binding) {
    // 未绑定会话：跟随全局（零回归）
    // 注意：仅在存在损坏 fp key 且显式查询/绑定态时需阻断；如果 provider-fp.key 存在但已损坏，
    // 按安全守卫依然做一次验键（若根本不存在则会安全自动创建；损坏即抛 409 PROVIDER_FP_KEY_CORRUPT）
    const keyBuf = await loadOrCreateProviderFpKey();
    const globalEff = await resolveGlobalEffectiveState(keyBuf);
    return {
      mode: 'global',
      isDraft,
      lookupKey,
      binding: null,
      descriptor: globalEff.descriptor,
      isOfficial: globalEff.isOfficial,
      providerId: globalEff.providerId,
      providerFp: globalEff.providerFp,
      model: requestedModel || globalEff.model || null,
      expectedRevision: 0,
      upstreamForProxy: null,
    };
  }

  const keyBuf = await loadOrCreateProviderFpKey();
  touchLru(isDraft ? draftsLru : bindingsLru, lookupKey);
  // r376 (R3-重要1): 在所有异步读盘/WAL/DNS 之前提前采样 providerRevision，返回前复核闭合并发删改 TOCTOU 窗口
  const expectedRevision = getProviderRevision(binding.providerId);

  // 对 cc-switch.db 来源，先做一次非阻塞 WAL stat 探测，若缺失或不可读立即失效
  if (binding.source === 'cc-switch') {
    const snap = await statCcSwitchDbSnapshot();
    if (!snap.ok) {
      revokeRoutesByProvider(binding.providerId);
      throw new SessionProviderError(409, 'SESSION_PROVIDER_UNAVAILABLE', '外部 cc-switch 数据库不可用，请重新绑定或恢复跟随全局');
    }
  }

  const evalRes = await evaluateExistingBinding(keyBuf, binding);
  if (!evalRes.available) {
    // r376 (M6): cc-switch.db 快照变更/记录删除或第三方配置失效时，同步吊销旧隔离路由并推进双池墓碑
    if (binding.source !== 'official' && binding.providerId) {
      revokeRoutesByProvider(binding.providerId);
    }
    const code = evalRes.code || 'SESSION_PROVIDER_UNAVAILABLE';
    throw new SessionProviderError(409, code, evalRes.unavailableReason || '当前会话绑定的服务商已不可用');
  }

  // 第三方目标在准入时再做一次 DNS 复核防绑定后 DNS 切换
  if (!evalRes.isOfficial && evalRes.descriptor?.urlInfo) {
    const dnsRes = await verifyUpstreamDnsForBinding(evalRes.descriptor.urlInfo);
    if (!dnsRes.ok) {
      if (binding.providerId) revokeRoutesByProvider(binding.providerId);
      throw new SessionProviderError(409, 'SESSION_PROVIDER_UNAVAILABLE', dnsRes.error || '服务商地址未通过安全校验');
    }
  }

  // r376 (R3-重要1): 异步读盘与 DNS 完成后复核 providerRevision，若期间服务商被删改立即吊销并拒绝
  if (getProviderRevision(binding.providerId) !== expectedRevision) {
    if (!evalRes.isOfficial && binding.providerId) {
      revokeRoutesByProvider(binding.providerId);
    }
    throw new SessionProviderError(409, 'SESSION_PROVIDER_UNAVAILABLE', '服务商配置在校验期间已变更，请重新确认绑定');
  }

  const desc = evalRes.descriptor;
  const effectiveModel = requestedModel || binding.model || desc?.defaultModel || desc?.models?.[0] || null;

  let upstreamForProxy = null;
  if (!evalRes.isOfficial && desc) {
    const pool = new ApiKeyPool({
      primaryKey: desc.primaryKey || '',
      apiKeys: Array.isArray(desc.apiKeys) ? desc.apiKeys : [],
      strategy: desc.keyPoolStrategy || 'failover',
    });
    upstreamForProxy = {
      baseURL: desc.normalizedBaseURL,
      providerName: desc.name,
      apiKey: desc.primaryKey || '',
      authToken: desc.primaryKey || '',
      apiKeys: Array.isArray(desc.apiKeys) ? desc.apiKeys : [],
      keyPoolStrategy: desc.keyPoolStrategy || 'failover',
      providerKind: desc.providerKind,
      contextWindow: desc.contextWindow ?? null,
      modelWindows: desc.modelWindows || null,
      pool,
      model: effectiveModel || desc.defaultModel || '',
      defaultModel: desc.defaultModel || effectiveModel || '',
      models: Array.isArray(desc.models) ? [...desc.models] : [],
    };
  }

  return {
    mode: 'session',
    isDraft,
    lookupKey,
    binding,
    descriptor: desc,
    isOfficial: evalRes.isOfficial,
    providerId: binding.providerId,
    providerFp: binding.providerFp,
    configSnapshotHash: binding.configSnapshotHash,
    model: effectiveModel,
    expectedRevision,
    upstreamForProxy,
    customHeaders: desc?.customHeaders ? Object.fromEntries(normalizeCustomHeadersObject(desc.customHeaders)) : null,
  };
}

/**
 * 构建单会话隔离 CLI env 覆写对象：
 * 先将全部 29 个 SESSION_PROVIDER_ENV_KEYS 置 ""，再按目标服务商精准写入。
 * r376 (M4): 单会话第三方独立计算 CLAUDE_CODE_AUTO_MODE_SERVER / CLAUDE_CODE_AUTO_MODE_MODEL 与 CLAUDE_CODE_ATTRIBUTION_HEADER='0'，
 * 严禁透传全局 settings.json 派生的自动审核变量；独立绑定官方时三者保持空串清空第三方残留。
 */
export function buildSessionProviderEnvOverlay({
  runtimeCtx,
  proxyBaseUrl = null,
  reqSecret = null,
  model = null,
  promptCacheOn = false,
  thirdPartyAutoEnabled = false,
} = {}) {
  const env = {};
  for (const k of SESSION_PROVIDER_ENV_KEYS) {
    env[k] = '';
  }

  const effModel = model || runtimeCtx?.model || '';
  if (runtimeCtx?.isOfficial) {
    if (effModel) env.ANTHROPIC_MODEL = effModel;
    return env;
  }

  // 第三方会话隔离：指向本地代理无状态 /p/<capToken> 前缀 + reqSecret（零真实上游 Key，零 x-api-key）
  if (proxyBaseUrl) env.ANTHROPIC_BASE_URL = proxyBaseUrl;
  if (reqSecret) env.ANTHROPIC_AUTH_TOKEN = reqSecret;
  env.ANTHROPIC_API_KEY = '';
  env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
  if (effModel) env.ANTHROPIC_MODEL = effModel;

  const tm = runtimeCtx?.descriptor?.tierModels;
  if (isPlainObject(tm)) {
    if (typeof tm.haiku === 'string' && tm.haiku) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = tm.haiku;
    if (typeof tm.sonnet === 'string' && tm.sonnet) env.ANTHROPIC_DEFAULT_SONNET_MODEL = tm.sonnet;
    if (typeof tm.opus === 'string' && tm.opus) env.ANTHROPIC_DEFAULT_OPUS_MODEL = tm.opus;
    if (typeof tm.fable === 'string' && tm.fable) env.ANTHROPIC_DEFAULT_FABLE_MODEL = tm.fable;
  }
  if (promptCacheOn) {
    env[SNAPSHOT_ENV_KEY] = '1';
    env[TOOL_SEARCH_ENV_KEY] = 'false';
  }
  if (thirdPartyAutoEnabled === true) {
    env.CLAUDE_CODE_AUTO_MODE_SERVER = '0';
    const autoModel = (isPlainObject(tm) && typeof tm.sonnet === 'string' && tm.sonnet)
      || effModel
      || (typeof runtimeCtx?.descriptor?.defaultModel === 'string' ? runtimeCtx.descriptor.defaultModel : '')
      || '';
    if (autoModel) env.CLAUDE_CODE_AUTO_MODE_MODEL = autoModel;
  }

  return env;
}

/**
 * 服务商配置变更或删除时的统一入口（由 settings.js 经 registerCustomProviderChangedHook 触发）。
 */
export function handleProviderConfigChanged(providerId) {
  if (typeof providerId !== 'string' || !providerId) return { revision: 0, revokedRouteIds: [] };
  return revokeRoutesByProvider(providerId);
}

// ── 低版本 CLI 私有临时 --settings 文件与启动清扫（区分 EPERM / ESRCH） ────────

export async function writePrivateTmpSettingsFile(cliLayer, { dir = getTmpSettingsDir(), platform = process.platform } = {}) {
  await ensureSafeDir(dir, { mode: 0o700, platform });
  const fileName = `cgui-sp-${process.pid}-${crypto.randomUUID()}.json`;
  const target = path.join(dir, fileName);
  let fh = null;
  try {
    fh = await fsp.open(target, 'wx', 0o600);
    await fh.writeFile(JSON.stringify(cliLayer), 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    return target;
  } catch (err) {
    await fh?.close().catch(() => {});
    await fsp.unlink(target).catch(() => {});
    throw err;
  }
}

export async function removeTmpSettingsFileWithRetry(filePath, { retryDelaysMs = [50, 100, 200] } = {}) {
  if (typeof filePath !== 'string' || !filePath) return;
  for (let i = 0; i <= retryDelaysMs.length; i += 1) {
    try {
      await fsp.unlink(filePath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (i < retryDelaysMs.length && WIN_RETRYABLE.has(err?.code)) {
        await sleep(retryDelaysMs[i]);
        continue;
      }
      return;
    }
  }
}

export function checkPidAliveForSweep(pid, killImpl = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killImpl(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true; // 进程存活但无权发信号 → 必须跳过
    if (err?.code === 'ESRCH') return false; // 进程已退出 → 可安全清理
    return true; // 未知错误保守跳过
  }
}

const TMP_SETTINGS_NAME_RE = /^cgui-sp-(\d+)-[A-Za-z0-9-]+\.json$/;

export async function sweepOrphanTmpSettings({
  dir = getTmpSettingsDir(),
  now = Date.now(),
  maxAgeMs = TMP_SETTINGS_ORPHAN_MAX_AGE_MS,
  killImpl = process.kill,
} = {}) {
  let entries;
  try {
    const dirLst = await fsp.lstat(dir);
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return { removed: 0, skipped: 0 };
    entries = await fsp.readdir(dir);
  } catch {
    return { removed: 0, skipped: 0 };
  }

  let removed = 0;
  let skipped = 0;
  for (const name of entries) {
    const m = TMP_SETTINGS_NAME_RE.exec(name);
    if (!m) {
      skipped += 1;
      continue;
    }
    const full = path.join(dir, name);
    let st;
    try {
      st = await fsp.lstat(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      skipped += 1;
      continue;
    }
    const pid = Number(m[1]);
    const alive = checkPidAliveForSweep(pid, killImpl);
    const expired = (now - st.mtimeMs) > maxAgeMs;
    if (!alive || expired) {
      await removeTmpSettingsFileWithRetry(full);
      removed += 1;
    } else {
      skipped += 1;
    }
  }
  return { removed, skipped };
}

export function resetSessionProvidersMemoryStateForTest() {
  storeState = 'unknown';
  storeCache = { path: '', mtimeMs: -1, size: -1, ino: -1, ctimeMs: -1, data: null };
  ccSwitchCache = { path: '', signature: '', rows: null };
  bindingsLru.clear();
  draftsLru.clear();
  inFlightDraftCounts.clear();
  activeSideTasks.clear();
  invalidatedLiveSessions.clear();
  pendingRebuildSessions.clear();
  sessionBindingLocks.clear();
}

export { revokeRouteById, revokeRoutesBySession };
