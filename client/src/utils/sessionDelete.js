// r352 M12: 单源会话永久删除辅助（UnifiedSidebar 撤销落定与 SessionMonitorDrawer 支线删除共用）
// 职责：
// 1. 由服务端 DELETE /api/sessions/:id 统一停常驻/续接进程并删盘，失败绝不前置误杀运行中支线或假删；
// 2. 维护 inFlightDeletes (Map<sid, Promise>) 复用同一在飞 Promise 不吞错 + cancelPendingUndo + 10s TTL recentlyDeletedIds 双向去重；
// 3. 200 后执行全量本地收尾，并将占格窗格安全清出（回退父会话前检查父会话是否已在其他活跃分屏打开，避免双开冲突）。
import { useStore } from '../stores/sessionStore.js';
import { useStreamProgressStore } from '../stores/streamProgressStore.js';
import { removeInputHistory } from './inputHistory.js';
import { dropRetained } from './retainedCopies.js';
import { completionTracker } from './sessionDots.js';

export const RECENTLY_DELETED_TTL_MS = 10_000;

const inFlightDeletes = new Map(); // sessionIdLower -> Promise<DeleteResult>
const recentlyDeletedIds = new Map(); // sessionIdLower -> timestamp
const pendingUndoCancellers = new Map(); // sessionIdLower -> () => void

function normSid(sid) {
  return typeof sid === 'string' ? sid.trim().toLowerCase() : '';
}

function pruneExpiredRecentlyDeleted(now) {
  for (const [k, ts] of recentlyDeletedIds.entries()) {
    if (now - ts > RECENTLY_DELETED_TTL_MS) {
      recentlyDeletedIds.delete(k);
    }
  }
}

export function registerPendingUndoCanceller(sessionId, cancelFn) {
  const key = normSid(sessionId);
  if (!key || typeof cancelFn !== 'function') return () => {};
  pendingUndoCancellers.set(key, cancelFn);
  return () => {
    if (pendingUndoCancellers.get(key) === cancelFn) {
      pendingUndoCancellers.delete(key);
    }
  };
}

export function cancelPendingUndo(sessionId) {
  const key = normSid(sessionId);
  if (!key) return false;
  const fn = pendingUndoCancellers.get(key);
  if (typeof fn !== 'function') return false;
  pendingUndoCancellers.delete(key);
  try { fn(); } catch {}
  return true;
}

export function isRecentlyDeleted(sessionId, now = Date.now()) {
  const key = normSid(sessionId);
  if (!key) return false;
  pruneExpiredRecentlyDeleted(now);
  const ts = recentlyDeletedIds.get(key);
  return typeof ts === 'number' && (now - ts) <= RECENTLY_DELETED_TTL_MS;
}

export function markSessionsRecentlyDeleted(sessionIds, now = Date.now()) {
  const list = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
  pruneExpiredRecentlyDeleted(now);
  let count = 0;
  for (const raw of list) {
    const key = normSid(raw);
    if (!key) continue;
    recentlyDeletedIds.set(key, now);
    count += 1;
  }
  return count;
}

/**
 * 永久删除指定会话（支线或普通会话），成功后执行全量本地清理与安全窗格清出。
 * @param {{ sessionId: string, projectHash: string, archived?: boolean, parentSessionId?: string }} session
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, idempotent?: boolean, status?: number, error?: string }>}
 */
export function deleteSessionPermanently(session, options = {}) {
  const rawSid = typeof session?.sessionId === 'string' ? session.sessionId.trim() : '';
  const projectHash = typeof session?.projectHash === 'string' ? session.projectHash.trim() : '';
  const key = normSid(rawSid);
  if (!rawSid || !projectHash) {
    return Promise.resolve({ ok: false, error: '缺少会话或工作区标识，无法删除。' });
  }

  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;

  // 若同一 sessionId 已有在飞删除请求，直接复用同一 Promise（不吞错、不假报成功）
  const existingPromise = inFlightDeletes.get(key);
  if (existingPromise) {
    return existingPromise;
  }

  // 10s 幂等集命中（例如侧栏倒计时落定撞上监控抽屉已删成功）
  if (isRecentlyDeleted(rawSid, nowFn())) {
    cancelPendingUndo(rawSid);
    return Promise.resolve({ ok: true, idempotent: true });
  }

  // 先取消侧栏可能挂起的撤销倒计时
  cancelPendingUndo(rawSid);

  const fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch : null);
  const storeApi = options.storeApi || useStore;
  const finalizeSessionAgentsFn = options.finalizeSessionAgentsFn || ((sid) => {
    const st = storeApi.getState?.();
    if (typeof st?.finalizeSessionAgents === 'function') {
      st.finalizeSessionAgents(sid);
      return;
    }
    if (typeof storeApi.setState === 'function' && st?.activeAgents) {
      const now = nowFn();
      const targetLow = normSid(sid);
      let changed = false;
      const nextAgents = { ...st.activeAgents };
      for (const [aid, ag] of Object.entries(nextAgents)) {
        if (ag && normSid(ag.sessionId) === targetLow && !['done', 'stopped', 'error'].includes(ag.status)) {
          nextAgents[aid] = { ...ag, status: 'stopped', finishedAt: ag.finishedAt || now };
          changed = true;
        }
      }
      if (changed) storeApi.setState({ activeAgents: nextAgents });
    }
  });
  const removeInputHistoryFn = options.removeInputHistoryFn || removeInputHistory;
  const dropRetainedFn = options.dropRetainedFn || dropRetained;
  const completionTrackerObj = options.completionTrackerObj || completionTracker;
  const storage = options.storage !== undefined ? options.storage : (typeof localStorage !== 'undefined' ? localStorage : null);
  const fallbackToParent = options.fallbackToParent !== false;
  const refreshProjectSessions = options.refreshProjectSessions || null;

  const task = (async () => {
    const stStart = storeApi.getState?.();
    stStart?.markSessionDeleting?.(rawSid);
    try {
      if (!fetchFn) {
        return { ok: false, error: '当前运行环境不支持网络请求。' };
      }
      // 绝不前置停进程：由服务端 DELETE /api/sessions/:id 统一停常驻/续接进程，防失败误杀
      const r = await fetchFn(
        `/api/sessions/${encodeURIComponent(rawSid)}?projectHash=${encodeURIComponent(projectHash)}`,
        { method: 'DELETE' },
      );
      if (!r || !r.ok) {
        const body = r && typeof r.json === 'function' ? await r.json().catch(() => ({})) : {};
        const status = r?.status || 0;
        return {
          ok: false,
          status,
          error: body?.error || (status ? `删除失败 (HTTP ${status})` : '删除失败'),
        };
      }

      // 200 成功后记入 10s 幂等集
      const doneTs = nowFn();
      pruneExpiredRecentlyDeleted(doneTs);
      recentlyDeletedIds.set(key, doneTs);

      // 本地全量收尾清理
      const st = storeApi.getState?.();
      try { finalizeSessionAgentsFn(rawSid); } catch {}
      try { st?.clearSessionStopped?.(rawSid); } catch {}
      try { st?.clearQueue?.(rawSid); } catch {}
      try { if (storage) removeInputHistoryFn(storage, rawSid); } catch {}
      try { st?.clearRoundAbnormal?.(rawSid); } catch {}
      try { dropRetainedFn(rawSid); } catch {}
      try { st?.removePinnedSessionMeta?.([rawSid]); } catch {}
      try { completionTrackerObj?.forget?.(rawSid); } catch {}

      // 读取支线元信息（用于判断父会话回退），然后同步从 sideBranchesById 移除
      const sideBranchesById = st?.sideBranchesById || {};
      const selfBranchMeta = sideBranchesById[rawSid] || sideBranchesById[key] || null;
      const parentSid = options.parentSessionId || session?.parentSessionId || selfBranchMeta?.parentSessionId || null;

      if (typeof storeApi.setState === 'function') {
        storeApi.setState((prev) => {
          const patch = {};
          // 1. 更新 sideBranchesById
          if (prev.sideBranchesById && (rawSid in prev.sideBranchesById || key in prev.sideBranchesById)) {
            const nextBranches = { ...prev.sideBranchesById };
            delete nextBranches[rawSid];
            delete nextBranches[key];
            patch.sideBranchesById = nextBranches;
          }
          // 2. 更新 sessionsByProject
          const loadedList = prev.sessionsByProject?.[projectHash];
          if (Array.isArray(loadedList)) {
            const updated = loadedList.filter((s) => normSid(s?.sessionId) !== key);
            patch.sessionsByProject = { ...prev.sessionsByProject, [projectHash]: updated };
          }
          // 3. 更新扁平 sessions（若指向同项目）
          if (Array.isArray(prev.sessions) && prev.sessions.some((s) => normSid(s?.sessionId) === key)) {
            patch.sessions = prev.sessions.filter((s) => normSid(s?.sessionId) !== key);
          }
          // 4. 若任一窗格 viewingAgentByTab 正在看属于该会话的子代理，置空对应窗格的 viewingAgent
          if (prev.viewingAgentByTab && typeof prev.viewingAgentByTab === 'object') {
            const nextViewing = { ...prev.viewingAgentByTab };
            let viewingChanged = false;
            for (const [tabKey, aid] of Object.entries(nextViewing)) {
              if (!aid) continue;
              const ag = prev.activeAgents?.[aid];
              const paneSess = prev.paneSessions?.[Number(tabKey)];
              if ((ag && normSid(ag.sessionId) === key) || (paneSess?.sessionId && normSid(paneSess.sessionId) === key)) {
                nextViewing[tabKey] = null;
                viewingChanged = true;
              }
            }
            if (viewingChanged) patch.viewingAgentByTab = nextViewing;
          }
          if (prev.viewingAgent && normSid(prev.viewingAgent.sessionId) === key) {
            patch.viewingAgent = null;
          }
          return Object.keys(patch).length > 0 ? patch : prev;
        });
      }

      const stAfterList = storeApi.getState?.();
      try { useStreamProgressStore.getState?.().clearSessionProgress?.(rawSid); } catch {}
      try { stAfterList?.clearSdkSessionStateForIds?.([rawSid]); } catch {}
      const updatedProjectSessions = stAfterList?.sessionsByProject?.[projectHash];
      if (Array.isArray(updatedProjectSessions)) {
        stAfterList?.syncProjectArchivedCount?.(projectHash, updatedProjectSessions);
        try { refreshProjectSessions?.(projectHash); } catch {}
      } else if (session?.archived === true) {
        stAfterList?.adjustProjectArchivedCount?.(projectHash, -1);
      }

      // 安全清出占格的主/分屏窗格（回退父会话前检查父会话是否已在其他活跃分屏打开，防双开冲突）
      const stPane = storeApi.getState?.();
      if (stPane && Array.isArray(stPane.paneSessions)) {
        const activeCount = Math.max(1, Number(stPane.paneCount) || 1);
        const targetPaneIndices = [];
        stPane.paneSessions.forEach((p, idx) => {
          if (p?.sessionId && normSid(p.sessionId) === key) {
            targetPaneIndices.push(idx);
          }
        });

        if (targetPaneIndices.length > 0) {
          const parentKey = normSid(parentSid);
          let parentAlreadyOpen = false;
          if (parentKey) {
            for (let i = 0; i < Math.min(activeCount, stPane.paneSessions.length); i += 1) {
              const ps = stPane.paneSessions[i];
              if (ps?.sessionId && normSid(ps.sessionId) === parentKey) {
                parentAlreadyOpen = true;
                break;
              }
            }
          }
          const parentSessionObj = (fallbackToParent && parentKey && !parentAlreadyOpen && Array.isArray(updatedProjectSessions))
            ? updatedProjectSessions.find((s) => normSid(s?.sessionId) === parentKey) || null
            : null;

          let parentAssigned = false;
          for (const idx of targetPaneIndices) {
            stPane.setViewingAgent?.(idx, null);
            if (parentSessionObj && !parentAssigned) {
              parentAssigned = true;
              stPane.setPaneSession?.(idx, parentSessionObj);
              stPane.fetchMessages?.(parentSessionObj.sessionId, parentSessionObj.projectHash, { tab: idx, silent: true });
            } else {
              stPane.setPaneSession?.(idx, null);
              stPane.setPaneMessages?.(idx, []);
            }
          }
        }
      }

      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || '网络异常，删除失败' };
    } finally {
      inFlightDeletes.delete(key);
      try { storeApi.getState?.()?.unmarkSessionDeleting?.(rawSid); } catch {}
    }
  })();

  inFlightDeletes.set(key, task);
  return task;
}

/** 测试辅助：清理模块级状态 */
export function _resetSessionDeleteStateForTest() {
  inFlightDeletes.clear();
  recentlyDeletedIds.clear();
  pendingUndoCancellers.clear();
}
