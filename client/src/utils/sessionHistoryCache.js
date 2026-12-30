// r364: 前端纯内存会话历史 LRU 缓存 + 窗格独立滚动记忆表（零 Web Storage / 磁盘持久化）。
// 预算：
//   - snapshotMap：最多 15 个会话 / 48 MiB 总堆估算 / 单条上限 12 MiB；
//   - paneScrollMap：最多 64 条（按 paneId + sessionId 独立存储，多窗格同开互不覆盖）。
// 安全域隔离：
//   - 初始 scope === 'pending' Fail-Closed 禁读写缓存；
//   - pending -> 'local' 首次初始化不递增 scopeEpoch，仅解封缓存读写，保障冷启在飞本机首屏正常落地；
//   - 其余一切跨安全域或切入受限域立即递增 scopeEpoch 并清空双表。

import { estimateValueBytes } from '../../../server/utils/turn-index.js';

export const SESSION_HISTORY_CACHE_MAX_ENTRIES = 15;
export const SESSION_HISTORY_CACHE_MAX_BYTES = 48 * 1024 * 1024;
export const SESSION_HISTORY_CACHE_SINGLE_MAX_BYTES = 12 * 1024 * 1024;
export const PANE_SCROLL_CACHE_MAX_ENTRIES = 64;

export function makeSessionHistoryKey(projectHash, sessionId) {
  if (!sessionId) return '';
  return `${projectHash || ''}\u0000${sessionId}`;
}

export function makePaneScrollKey(paneId, sessionId) {
  if (!paneId || !sessionId) return '';
  return `${paneId}\u0000${sessionId}`;
}

export function createSessionHistoryCache({
  maxEntries = SESSION_HISTORY_CACHE_MAX_ENTRIES,
  maxBytes = SESSION_HISTORY_CACHE_MAX_BYTES,
  singleMaxBytes = SESSION_HISTORY_CACHE_SINGLE_MAX_BYTES,
  maxScrollEntries = PANE_SCROLL_CACHE_MAX_ENTRIES,
  initialScope = 'pending',
  now = Date.now,
} = {}) {
  const snapshotMap = new Map();
  const paneScrollMap = new Map();
  let totalBytes = 0;
  let currentScope = typeof initialScope === 'string' && initialScope ? initialScope : 'pending';
  let scopeEpoch = 0;

  function isAllowed() {
    return currentScope !== 'pending';
  }

  function removeSnapshotKey(key) {
    const prev = snapshotMap.get(key);
    if (!prev) return false;
    snapshotMap.delete(key);
    totalBytes = Math.max(0, totalBytes - (prev.estimatedBytes || 0));
    return true;
  }

  function clearAll() {
    snapshotMap.clear();
    paneScrollMap.clear();
    totalBytes = 0;
  }

  /** 权限撤销（403）全局收口：原子递增 scopeEpoch 并清空全部快照与窗格滚位，拦截所有旧代次在途响应回写。 */
  function revokeAll() {
    scopeEpoch += 1;
    clearAll();
    return scopeEpoch;
  }

  function handleScopeChange(nextScope, prevScope = currentScope) {
    const next = typeof nextScope === 'string' && nextScope ? nextScope : 'pending';
    const prev = typeof prevScope === 'string' && prevScope ? prevScope : currentScope;
    if (next === currentScope) {
      return { changed: false, cleared: false, scopeEpoch, scope: currentScope };
    }
    currentScope = next;
    // 冷启 pending -> local 仅解除读写封锁，不递增 scopeEpoch，避免误杀冷启本机首屏在飞请求
    if (prev === 'pending' && next === 'local') {
      return { changed: true, cleared: false, scopeEpoch, scope: currentScope };
    }
    scopeEpoch += 1;
    clearAll();
    return { changed: true, cleared: true, scopeEpoch, scope: currentScope };
  }

  function peek(projectHash, sessionId) {
    if (!isAllowed()) return null;
    const key = makeSessionHistoryKey(projectHash, sessionId);
    if (!key) return null;
    const hit = snapshotMap.get(key);
    if (!hit) return null;
    snapshotMap.delete(key);
    snapshotMap.set(key, hit);
    return hit;
  }

  function put(projectHash, sessionId, payload, {
    reqScopeEpoch = undefined,
    preserveTailMeta = false,
  } = {}) {
    if (!isAllowed()) return false;
    if (reqScopeEpoch !== undefined && reqScopeEpoch !== scopeEpoch) return false;
    if (!payload || typeof payload !== 'object') return false;
    // anchorMode 严禁写入常规快照缓存
    if (payload.paging?.anchorMode === true) return false;

    const key = makeSessionHistoryKey(projectHash, sessionId);
    if (!key) return false;

    const existing = snapshotMap.get(key) || null;
    const nextEntry = {
      projectHash: projectHash || '',
      sessionId,
      messages: Array.isArray(payload.messages) ? payload.messages : [],
      paging: payload.paging ? { ...payload.paging, loading: false, anchorMode: false, hasNewer: false } : null,
      turnIndex: Array.isArray(payload.turnIndex)
        ? payload.turnIndex
        : (existing?.turnIndex || null),
      turnIndexTotal: Number.isInteger(payload.turnIndexTotal)
        ? payload.turnIndexTotal
        : (existing?.turnIndexTotal ?? null),
      turnIndexTruncated: typeof payload.turnIndexTruncated === 'boolean'
        ? payload.turnIndexTruncated
        : (existing?.turnIndexTruncated ?? false),
      usageTotals: payload.usageTotals !== undefined ? payload.usageTotals : (existing?.usageTotals ?? null),
      historyStats: payload.historyStats !== undefined ? payload.historyStats : (existing?.historyStats ?? null),
      inheritanceSummary: payload.inheritanceSummary !== undefined
        ? payload.inheritanceSummary
        : (existing?.inheritanceSummary ?? null),
      // 成对版本锁：loadOlderMessages 写回时绝对不动 tailVersion 与 tailRequestLimit
      tailVersion: preserveTailMeta
        ? (existing?.tailVersion ?? null)
        : (payload.tailVersion ?? null),
      tailRequestLimit: preserveTailMeta
        ? (existing?.tailRequestLimit ?? null)
        : (Number.isInteger(payload.tailRequestLimit) ? payload.tailRequestLimit : null),
      dirty: preserveTailMeta ? Boolean(existing?.dirty) : Boolean(payload.dirty),
      estimatedBytes: 0,
      updatedAt: now(),
    };

    const est = estimateValueBytes(
      {
        messages: nextEntry.messages,
        turnIndex: nextEntry.turnIndex,
        usageTotals: nextEntry.usageTotals,
        historyStats: nextEntry.historyStats,
        inheritanceSummary: nextEntry.inheritanceSummary,
      },
      singleMaxBytes,
    );
    if (est > singleMaxBytes || est > maxBytes) {
      // 单条超 12 MiB 不入缓存，并移除同键旧快照防陈旧内容残留
      removeSnapshotKey(key);
      return false;
    }
    nextEntry.estimatedBytes = est;

    removeSnapshotKey(key);
    while (
      snapshotMap.size >= maxEntries
      || (totalBytes + est > maxBytes && snapshotMap.size > 0)
    ) {
      const oldestKey = snapshotMap.keys().next().value;
      removeSnapshotKey(oldestKey);
    }

    snapshotMap.set(key, nextEntry);
    totalBytes += est;
    return true;
  }

  function markDirty(sessionId, projectHash = null) {
    if (!sessionId) return 0;
    let marked = 0;
    for (const entry of snapshotMap.values()) {
      if (entry.sessionId !== sessionId) continue;
      if (projectHash && entry.projectHash !== projectHash) continue;
      entry.dirty = true;
      marked += 1;
    }
    return marked;
  }

  function invalidateSession(sessionId, projectHash = null) {
    if (!sessionId) return 0;
    let removed = 0;
    for (const [k, entry] of [...snapshotMap.entries()]) {
      if (entry.sessionId !== sessionId) continue;
      if (projectHash && entry.projectHash !== projectHash) continue;
      if (removeSnapshotKey(k)) removed += 1;
    }
    for (const [sk, sEntry] of [...paneScrollMap.entries()]) {
      if (sEntry.sessionId === sessionId) {
        paneScrollMap.delete(sk);
      }
    }
    return removed;
  }

  function getScroll(paneId, sessionId) {
    if (!isAllowed()) return null;
    const key = makePaneScrollKey(paneId, sessionId);
    if (!key) return null;
    const hit = paneScrollMap.get(key);
    if (!hit) return null;
    paneScrollMap.delete(key);
    paneScrollMap.set(key, hit);
    return hit;
  }

  function setScroll(paneId, sessionId, record) {
    if (!isAllowed() || !record || typeof record !== 'object') return false;
    // anchorMode 严禁覆写正常阅读滚位
    if (record.anchorMode === true) return false;
    const key = makePaneScrollKey(paneId, sessionId);
    if (!key) return false;
    const entry = {
      paneId,
      sessionId,
      scrollTop: Number.isFinite(record.scrollTop) ? Math.max(0, record.scrollTop) : 0,
      atBottom: record.atBottom === true,
      anchorUuid: typeof record.anchorUuid === 'string' && record.anchorUuid ? record.anchorUuid : null,
      anchorOffsetTop: Number.isFinite(record.anchorOffsetTop) ? record.anchorOffsetTop : 0,
      mountFrom: Number.isInteger(record.mountFrom) && record.mountFrom >= 0 ? record.mountFrom : null,
      listSignature: record.listSignature && typeof record.listSignature === 'object'
        ? {
            len: Number.isInteger(record.listSignature.len) ? record.listSignature.len : 0,
            firstKey: record.listSignature.firstKey || '',
            lastKey: record.listSignature.lastKey || '',
          }
        : null,
      updatedAt: now(),
    };
    paneScrollMap.delete(key);
    while (paneScrollMap.size >= maxScrollEntries) {
      paneScrollMap.delete(paneScrollMap.keys().next().value);
    }
    paneScrollMap.set(key, entry);
    return true;
  }

  function deleteScroll(paneId, sessionId) {
    const key = makePaneScrollKey(paneId, sessionId);
    if (!key) return false;
    return paneScrollMap.delete(key);
  }

  function getStats() {
    return {
      scope: currentScope,
      scopeEpoch,
      entries: snapshotMap.size,
      bytes: totalBytes,
      scrollEntries: paneScrollMap.size,
      keys: [...snapshotMap.keys()],
    };
  }

  return {
    peek,
    put,
    markDirty,
    invalidateSession,
    clearAll,
    revokeAll,
    getScroll,
    setScroll,
    deleteScroll,
    handleScopeChange,
    getScope: () => currentScope,
    getScopeEpoch: () => scopeEpoch,
    isAllowed,
    getStats,
  };
}

export const sessionHistoryCache = createSessionHistoryCache({ initialScope: 'pending' });
