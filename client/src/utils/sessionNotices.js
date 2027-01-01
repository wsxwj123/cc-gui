// r319: 多宿主会话冲突与跨 Provider/账号续接提示的纯判定与有界存储模块。
// 零 React / DOM 硬依赖，可在 Node 环境直接 import 做单测与验收。

const STORAGE_MAX_ENTRIES = 200;
const SESSION_PROVIDER_STORAGE_KEY = 'cgui-session-provider-records-v1';
const DISMISSED_PROVIDER_STORAGE_KEY = 'cgui-session-provider-dismissed-v1';
const FORBIDDEN_STORAGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeStorageKey(key) {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_STORAGE_KEYS.has(key);
}

// 官方 Anthropic 下明确不属于 Claude 家族的第三方模型标识
const NON_CLAUDE_MODEL_RE = /(?:^|[/:_.-])(deepseek|glm|gpt-|o1(?:$|[._:-])|o3(?:$|[._:-])|o4(?:$|[._:-])|kimi|moonshot|qwen|gemini|mimo|minimax)/i;

// 明确非 Anthropic 原生的第三方 Provider（不涵盖 openrouter / bedrock / vertex / unknown 等可合法转发 Claude 的路由）
const NON_ANTHROPIC_NATIVE_HINTS = new Set(['deepseek', 'mimo', 'siliconflow']);

function isModelFamilyMismatch(providerHint, sessionModel) {
  const hint = typeof providerHint === 'string' ? providerHint.trim().toLowerCase() : '';
  const model = typeof sessionModel === 'string' ? sessionModel.trim() : '';
  if (!hint || !model || model.startsWith('<')) return false;

  if (hint === 'anthropic') {
    if (/claude/i.test(model)) return false;
    return NON_CLAUDE_MODEL_RE.test(model);
  }
  if (NON_ANTHROPIC_NATIVE_HINTS.has(hint)) {
    return /^claude-/i.test(model);
  }
  return false;
}

/**
 * 判定当前 Provider/账号与旧会话环境是否不一致。
 * - 无历史消息或无当前 providerFp -> { mismatch: false }
 * - 已忽略当前 providerFp -> { mismatch: false }
 * - 存在本地记录的 fp 且与当前 fp 不同 -> { mismatch: true, reason: 'provider_switched', fromLabel, toLabel }
 * - 存在本地记录且与当前 fp 一致 -> { mismatch: false }
 * - 无本地记录但历史模型与当前 providerHint 明显跨家族 -> { mismatch: true, reason: 'model_family_mismatch', fromModel, toLabel }
 */
export function detectProviderMismatch({
  hasHistory = false,
  currentProvider = null,
  recordedSessionProvider = null,
  sessionModel = null,
  dismissedFp = null,
} = {}) {
  const currentFp = typeof currentProvider?.providerFp === 'string' ? currentProvider.providerFp.trim() : '';
  if (!hasHistory || !currentFp) {
    return { mismatch: false };
  }
  if (typeof dismissedFp === 'string' && dismissedFp && dismissedFp === currentFp) {
    return { mismatch: false };
  }

  const toLabel = String(currentProvider?.label || currentProvider?.providerHint || '当前环境');
  const recordedFp = typeof recordedSessionProvider?.fp === 'string' ? recordedSessionProvider.fp.trim() : '';

  if (recordedFp) {
    if (recordedFp !== currentFp) {
      return {
        mismatch: true,
        reason: 'provider_switched',
        fromLabel: String(recordedSessionProvider?.label || '此前环境'),
        toLabel,
      };
    }
    return { mismatch: false };
  }

  const cleanModel = typeof sessionModel === 'string' ? sessionModel.trim() : '';
  if (cleanModel && isModelFamilyMismatch(currentProvider?.providerHint, cleanModel)) {
    return {
      mismatch: true,
      reason: 'model_family_mismatch',
      fromModel: cleanModel,
      toLabel,
    };
  }

  return { mismatch: false };
}

/**
 * 判定一次磁盘历史刷新是否来自外部进程/其他宿主的并发写入。
 * - 本端流式中 / 本端写入宽限期内 / 刷新后无有效新增或尾变更 -> false
 * - 否则在消息数增长或末尾消息 ID 变化时返回 true
 */
export function isExternalSessionWrite({
  isStreaming = false,
  lastSelfWriteAt = 0,
  now = Date.now(),
  graceMs = 5000,
  prevCount = 0,
  nextCount = 0,
  prevLastId = null,
  nextLastId = null,
} = {}) {
  if (isStreaming) return false;
  const selfAt = Number(lastSelfWriteAt) || 0;
  const currentNow = Number(now);
  const windowMs = Number(graceMs);
  if (selfAt > 0 && Number.isFinite(currentNow) && Number.isFinite(windowMs) && (currentNow - selfAt) < windowMs) {
    return false;
  }

  const pCount = Math.max(0, Number(prevCount) || 0);
  const nCount = Math.max(0, Number(nextCount) || 0);
  // 无历史基线（首屏加载或未完成归属建立）一律不判外部写入
  if (pCount <= 0) return false;
  // 尾部最新消息 ID 未变（例如顶部「加载更早消息」分页前插导致 count 增长）一律不判外部写入
  if (prevLastId && nextLastId && nextLastId === prevLastId) return false;
  if (nCount <= pCount && nextLastId === prevLastId) {
    return false;
  }
  if (nCount > pCount) return true;
  if (nCount > 0 && prevLastId && nextLastId && nextLastId !== prevLastId) return true;
  return false;
}

/**
 * r394: 多端同开与外部并发写入冲突横幅显隐判定：
 * - 无会话或草稿会话 -> { show: false, reason: null }
 * - 真实外部并发写入 -> { show: true, reason: peerCount >= 2 ? 'peer_and_external_write' : 'external_write' }
 * - 多端同开且本端有草稿或待发队列（未忽略） -> { show: true, reason: 'peer_composing' }
 * - 其余（含多端纯只读同看或已忽略且无外部写入） -> { show: false, reason: null }
 */
export function shouldShowSessionConflictNotice({
  hasSession = false,
  isDraft = false,
  peerCount = 1,
  peerConflictDismissed = false,
  externalWriteDetected = false,
  hasLocalComposerDraft = false,
  hasQueuedMessages = false,
} = {}) {
  if (!hasSession || isDraft) {
    return { show: false, reason: null };
  }
  const peers = Number(peerCount) || 1;
  if (externalWriteDetected === true) {
    return { show: true, reason: peers >= 2 ? 'peer_and_external_write' : 'external_write' };
  }
  if (peers >= 2 && !peerConflictDismissed && (hasLocalComposerDraft || hasQueuedMessages)) {
    return { show: true, reason: 'peer_composing' };
  }
  return { show: false, reason: null };
}

function getStorage(storage) {
  if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    return storage;
  }
  try {
    const ls = typeof globalThis !== 'undefined' ? globalThis.localStorage : null;
    if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
      return ls;
    }
  } catch { /* 无可用 localStorage（如隐私模式或 Node 环境） */ }
  return null;
}

function readBoundedMap(key, storage) {
  const out = Object.create(null);
  const ls = getStorage(storage);
  if (!ls) return out;
  try {
    const raw = ls.getItem(key);
    if (!raw) return out;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    for (const k of Object.keys(parsed)) {
      if (!isSafeStorageKey(k) || !Object.hasOwn(parsed, k)) continue;
      out[k] = parsed[k];
    }
    return out;
  } catch {
    return out;
  }
}

function writeBoundedMap(key, map, storage, maxEntries = STORAGE_MAX_ENTRIES) {
  const ls = getStorage(storage);
  if (!ls) return;
  try {
    const entries = Object.entries(map).filter(([k]) => isSafeStorageKey(k) && Object.hasOwn(map, k));
    if (entries.length > maxEntries) {
      // 按 updatedAt 升序（同时间戳按既有插入顺序）淘汰最旧项，保证始终 <= maxEntries
      entries.sort((a, b) => (Number(a[1]?.updatedAt) || 0) - (Number(b[1]?.updatedAt) || 0));
      const trimmed = entries.slice(entries.length - maxEntries);
      const next = Object.create(null);
      for (const [k, v] of trimmed) next[k] = v;
      ls.setItem(key, JSON.stringify(next));
      return;
    }
    const clean = Object.create(null);
    for (const [k, v] of entries) clean[k] = v;
    ls.setItem(key, JSON.stringify(clean));
  } catch { /* 存储不可写或超额时静默兜底，不影响主流程 */ }
}

export function readSessionProviderRecord(sessionId, storage) {
  if (!isSafeStorageKey(sessionId)) return null;
  const map = readBoundedMap(SESSION_PROVIDER_STORAGE_KEY, storage);
  if (!Object.hasOwn(map, sessionId)) return null;
  const entry = map[sessionId];
  if (!entry || typeof entry.fp !== 'string' || !entry.fp) return null;
  return {
    fp: entry.fp,
    label: typeof entry.label === 'string' ? entry.label : '',
    updatedAt: Number(entry.updatedAt) || 0,
  };
}

export function writeSessionProviderRecord(sessionId, record, storage) {
  if (!isSafeStorageKey(sessionId)) return;
  const fp = typeof record?.fp === 'string' ? record.fp.trim() : '';
  if (!fp) return;
  const label = typeof record?.label === 'string' ? record.label.trim().slice(0, 80) : '';
  const map = readBoundedMap(SESSION_PROVIDER_STORAGE_KEY, storage);
  // 删除后重插，保证最近写入排在末尾，同毫秒批量写入也可稳定淘汰最旧项
  if (Object.hasOwn(map, sessionId)) delete map[sessionId];
  map[sessionId] = { fp, label, updatedAt: Date.now() };
  writeBoundedMap(SESSION_PROVIDER_STORAGE_KEY, map, storage);
}

export function readDismissedProviderFp(sessionId, storage) {
  if (!isSafeStorageKey(sessionId)) return null;
  const map = readBoundedMap(DISMISSED_PROVIDER_STORAGE_KEY, storage);
  if (!Object.hasOwn(map, sessionId)) return null;
  const entry = map[sessionId];
  if (!entry || typeof entry.fp !== 'string' || !entry.fp) return null;
  return entry.fp;
}

export function writeDismissedProviderFp(sessionId, fp, storage) {
  if (!isSafeStorageKey(sessionId)) return;
  const map = readBoundedMap(DISMISSED_PROVIDER_STORAGE_KEY, storage);
  const cleanFp = typeof fp === 'string' ? fp.trim() : '';
  if (!cleanFp) {
    if (Object.hasOwn(map, sessionId)) {
      delete map[sessionId];
      writeBoundedMap(DISMISSED_PROVIDER_STORAGE_KEY, map, storage);
    }
    return;
  }
  if (Object.hasOwn(map, sessionId)) delete map[sessionId];
  map[sessionId] = { fp: cleanFp, updatedAt: Date.now() };
  writeBoundedMap(DISMISSED_PROVIDER_STORAGE_KEY, map, storage);
}

export {
  STORAGE_MAX_ENTRIES,
  SESSION_PROVIDER_STORAGE_KEY,
  DISMISSED_PROVIDER_STORAGE_KEY,
};
