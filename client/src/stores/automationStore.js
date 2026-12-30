import { create } from 'zustand';
import {
  desktopNotifyEnabled,
  maybeNotify,
  planNotification,
} from '../utils/desktopNotify.js';

export const MAX_NOTIFY_BODY_LEN = 120;
export const MAX_RUNS_CACHE = 200;

export const EMPTY_SUMMARY = Object.freeze({
  unreadCount: 0,
  runningCount: 0,
  enabledCount: 0,
  totalTasks: 0,
  maxConcurrentRuns: 2,
  retainedWorktreeCount: 0,
});

const TERMINAL_NOTIFY_STATUSES = new Set(['succeeded', 'failed', 'timed_out']);
const SEEN_CAP = 512;
const DELETED_DEDUP_TTL_MS = 30_000;
const DELETED_DEDUP_MIN_CAP = 512;
const DELETED_DEDUP_MAX_CAP = 4096;
const DELETED_BATCH_FP_CAP = 64;
const DELETED_REFRESH_DEBOUNCE_MS = 150;

const defaultAdapters = {
  fetch: (...args) => globalThis.fetch(...args),
  maybeNotify: (notice) => maybeNotify(notice),
  planNotification: (opts) => planNotification(opts),
  desktopNotifyEnabled: () => desktopNotifyEnabled(),
  sendNotification: (plan) => {
    import('@tauri-apps/plugin-notification')
      .then(({ sendNotification }) => sendNotification(plan))
      .catch(() => {});
  },
  now: () => Date.now(),
  isDocumentHidden: () => (
    typeof document !== 'undefined'
    && (document.hidden === true || document.visibilityState === 'hidden')
  ),
  isDocumentFocused: () => (
    typeof document !== 'undefined' && typeof document.hasFocus === 'function'
      ? document.hasFocus()
      : true
  ),
};

let _adapters = { ...defaultAdapters };

export function setAutomationStoreAdapters(overrides = null) {
  _adapters = overrides ? { ...defaultAdapters, ...overrides } : { ...defaultAdapters };
}

// 追踪运行状态变迁与已推送终态通知，避免已读/归档/工作树清理二次推送桌面通知
const _seenRunStatus = new Map();
const _notifiedTerminalIds = new Set();
// r371: 双路（HTTP + WS）删除幂等去重表、批次指纹与防抖静默刷新定时器
const _handledDeletedRunIds = new Map();
const _handledDeletedBatchFps = new Map();
let _deletedRefreshTimer = null;
let _runsReqSeq = 0;
let _tasksReqSeq = 0;
let _reconcilePromise = null;

function clearDeletedRefreshTimer() {
  if (_deletedRefreshTimer !== null) {
    clearTimeout(_deletedRefreshTimer);
    _deletedRefreshTimer = null;
  }
}

function computeDeletedBatchFingerprint(ids, scope) {
  const sorted = [...ids].sort();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < sorted.length; i += 1) {
    const s = sorted[i];
    for (let j = 0; j < s.length; j += 1) {
      const c = s.charCodeAt(j);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ ((c + i) & 0xffff), 0x85ebca6b) >>> 0;
    }
    h1 = Math.imul(h1 ^ 0x1f, 0x01000193) >>> 0;
  }
  return `${scope || 'single'}:${sorted.length}:${sorted[0]}:${sorted[sorted.length - 1]}:${h1.toString(16)}:${h2.toString(16)}`;
}

function pruneDeletedDedupMaps(nowMs, desiredCap) {
  const cap = Math.min(DELETED_DEDUP_MAX_CAP, Math.max(DELETED_DEDUP_MIN_CAP, desiredCap || DELETED_DEDUP_MIN_CAP));
  for (const [id, ts] of _handledDeletedRunIds.entries()) {
    if (nowMs - ts >= DELETED_DEDUP_TTL_MS) _handledDeletedRunIds.delete(id);
  }
  while (_handledDeletedRunIds.size > cap) {
    const oldest = _handledDeletedRunIds.keys().next().value;
    if (oldest === undefined) break;
    _handledDeletedRunIds.delete(oldest);
  }
  for (const [fp, ts] of _handledDeletedBatchFps.entries()) {
    if (nowMs - ts >= DELETED_DEDUP_TTL_MS) _handledDeletedBatchFps.delete(fp);
  }
  while (_handledDeletedBatchFps.size > DELETED_BATCH_FP_CAP) {
    const oldest = _handledDeletedBatchFps.keys().next().value;
    if (oldest === undefined) break;
    _handledDeletedBatchFps.delete(oldest);
  }
}

export function _getAutomationStoreInternalForTest() {
  return {
    runsReqSeq: _runsReqSeq,
    handledDeletedSize: _handledDeletedRunIds.size,
    handledBatchFpSize: _handledDeletedBatchFps.size,
    hasPendingDeletedRefresh: _deletedRefreshTimer !== null,
  };
}

function rememberSeenStatus(runId, status) {
  if (!runId || !status) return;
  if (_seenRunStatus.has(runId)) _seenRunStatus.delete(runId);
  _seenRunStatus.set(runId, status);
  if (_seenRunStatus.size > SEEN_CAP) {
    const oldest = _seenRunStatus.keys().next().value;
    if (oldest !== undefined) _seenRunStatus.delete(oldest);
  }
}

function markNotifiedTerminal(runId) {
  if (!runId) return;
  if (_notifiedTerminalIds.has(runId)) return;
  _notifiedTerminalIds.add(runId);
  if (_notifiedTerminalIds.size > SEEN_CAP) {
    const oldest = _notifiedTerminalIds.values().next().value;
    if (oldest !== undefined) _notifiedTerminalIds.delete(oldest);
  }
}

export function resetAutomationStoreInternalState() {
  clearDeletedRefreshTimer();
  _seenRunStatus.clear();
  _notifiedTerminalIds.clear();
  _handledDeletedRunIds.clear();
  _handledDeletedBatchFps.clear();
  _runsReqSeq = 0;
  _tasksReqSeq = 0;
  _reconcilePromise = null;
}

export function truncateNotifyBody(text, maxLen = MAX_NOTIFY_BODY_LEN) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || maxLen <= 0) return '';
  if (clean.length <= maxLen) return clean;
  if (maxLen === 1) {
    const first = Array.from(clean)[0] || '';
    return first.length <= 1 ? first : '…';
  }
  const budget = maxLen - 1; // 预留 1 个 UTF-16 单元给省略号 '…'
  let out = '';
  for (const cp of clean) {
    if (out.length + cp.length > budget) break;
    out += cp;
  }
  return `${out}…`;
}

export function normalizeWorktreePath(p) {
  if (!p || typeof p !== 'string') return null;
  let norm = p.trim().replace(/\\/g, '/');
  if (!norm) return null;
  if (/^[a-zA-Z]:\/+$/.test(norm)) return `${norm[0].toLowerCase()}:/`;
  if (norm !== '/') norm = norm.replace(/\/+$/, '');
  return /^[a-zA-Z]:\//.test(norm) ? norm.toLowerCase() : norm;
}

export function buildAutomationNotification(run) {
  if (!run || !run.id || !TERMINAL_NOTIFY_STATUSES.has(run.status)) return null;
  const taskName = String(run.taskName || '自动化任务').replace(/\s+/g, ' ').trim() || '自动化任务';
  let titlePrefix = '自动化完成';
  let fallbackBody = '任务已完成，打开自动化收件箱查看详情';
  let rawBody = run.summary;

  if (run.status === 'failed') {
    titlePrefix = '自动化失败';
    fallbackBody = '任务执行失败，打开自动化收件箱查看原因';
    rawBody = run.error || run.summary;
  } else if (run.status === 'timed_out') {
    titlePrefix = '自动化超时';
    fallbackBody = '任务执行超时已自动中止，打开收件箱查看详情';
    rawBody = run.error || run.summary;
  }

  const body = truncateNotifyBody(rawBody, MAX_NOTIFY_BODY_LEN)
    || truncateNotifyBody(fallbackBody, MAX_NOTIFY_BODY_LEN);

  return {
    key: `automation:${run.id}:${run.status}`,
    title: truncateNotifyBody(`${titlePrefix} · ${taskName}`, 80),
    body,
  };
}

export function sendAutomationNotification(notice) {
  if (!notice) return null;
  const hidden = _adapters.isDocumentHidden();
  const focused = _adapters.isDocumentFocused();
  // 优先走 maybeNotify；页面不可见(document.hidden / visibilityState==='hidden')但宿主
  // hasFocus() 仍返回 true 时，经同源 planNotification(focused: false) 共用 60s 去重/限流桶。
  if (!hidden || !focused) {
    return _adapters.maybeNotify(notice);
  }
  const plan = _adapters.planNotification({
    key: notice.key,
    title: notice.title,
    body: notice.body,
    now: _adapters.now(),
    enabled: _adapters.desktopNotifyEnabled(),
    focused: false,
  });
  if (!plan) return null;
  _adapters.sendNotification(plan);
  return plan;
}

export function normalizeSummary(raw, prev = EMPTY_SUMMARY) {
  if (!raw || typeof raw !== 'object') return prev;
  return {
    unreadCount: Number.isFinite(raw.unreadCount) ? Math.max(0, Math.floor(raw.unreadCount)) : prev.unreadCount,
    runningCount: Number.isFinite(raw.runningCount) ? Math.max(0, Math.floor(raw.runningCount)) : prev.runningCount,
    enabledCount: Number.isFinite(raw.enabledCount) ? Math.max(0, Math.floor(raw.enabledCount)) : prev.enabledCount,
    totalTasks: Number.isFinite(raw.totalTasks) ? Math.max(0, Math.floor(raw.totalTasks)) : prev.totalTasks,
    maxConcurrentRuns: Number.isFinite(raw.maxConcurrentRuns) ? raw.maxConcurrentRuns : prev.maxConcurrentRuns,
    retainedWorktreeCount: Number.isFinite(raw.retainedWorktreeCount)
      ? Math.max(0, Math.floor(raw.retainedWorktreeCount))
      : prev.retainedWorktreeCount,
  };
}

export function filterMatchesRun(filter, run) {
  if (!run || !run.id) return false;
  if (filter === 'unread') {
    return run.status !== 'running' && run.read === false && run.archived === false;
  }
  if (filter === 'archived') {
    return run.archived === true;
  }
  return run.archived === false;
}

function isoTs(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
}

function sortTasksDesc(tasks) {
  return [...tasks].sort((a, b) => isoTs(b?.updatedAt || b?.createdAt) - isoTs(a?.updatedAt || a?.createdAt));
}

function sortRunsDesc(runs) {
  return [...runs].sort((a, b) => isoTs(b?.startedAt) - isoTs(a?.startedAt));
}

function upsertTaskList(tasks, incoming) {
  if (!incoming || !incoming.id) return tasks;
  const idx = tasks.findIndex((t) => t && t.id === incoming.id);
  if (idx < 0) {
    return sortTasksDesc([incoming, ...tasks]);
  }
  const existing = tasks[idx];
  const merged = {
    ...existing,
    ...incoming,
    // WS 精简广播不含 prompt 正文，保留本地已有完整 prompt（若有）
    prompt: incoming.prompt !== undefined ? incoming.prompt : existing.prompt,
  };
  const next = [...tasks];
  next[idx] = merged;
  return sortTasksDesc(next);
}

function patchTaskList(tasks, patch) {
  if (!patch || !patch.id) return tasks;
  const idx = tasks.findIndex((t) => t && t.id === patch.id);
  if (idx < 0) return tasks;
  const next = [...tasks];
  next[idx] = { ...next[idx], ...patch };
  return next;
}

function upsertRunList(runs, run, filter) {
  if (!run || !run.id) return runs;
  const matches = filterMatchesRun(filter, run);
  const idx = runs.findIndex((r) => r && r.id === run.id);
  if (!matches) {
    if (idx < 0) return runs;
    return runs.filter((r) => r && r.id !== run.id);
  }
  let next;
  if (idx >= 0) {
    next = [...runs];
    next[idx] = run;
  } else {
    next = [run, ...runs];
  }
  const sorted = sortRunsDesc(next);
  return sorted.length > MAX_RUNS_CACHE ? sorted.slice(0, MAX_RUNS_CACHE) : sorted;
}

async function requestJson(url, opts = {}) {
  const res = await _adapters.fetch(url, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok || (data && data.ok === false)) {
    return {
      ok: false,
      status: res.status,
      code: data?.code || `HTTP_${res.status}`,
      error: data?.error || `请求失败（HTTP ${res.status}）`,
      data,
    };
  }
  return { ok: true, status: res.status, data };
}

const initialState = {
  tasks: [],
  runs: [],
  runsTotal: 0,
  runsFilter: 'all',
  settings: { maxConcurrentRuns: 2 },
  summary: EMPTY_SUMMARY,
  loadingTasks: false,
  loadingRuns: false,
  initialized: false,
  error: null,
};

export const useAutomationStore = create((set, get) => ({
  ...initialState,

  reset: () => {
    resetAutomationStoreInternalState();
    set({ ...initialState });
  },

  setRunsFilter: (filter) => {
    const valid = filter === 'unread' || filter === 'archived' ? filter : 'all';
    clearDeletedRefreshTimer();
    if (get().runsFilter === valid) return;
    set({ runsFilter: valid });
  },

  fetchTasks: async ({ silent = false } = {}) => {
    const seq = ++_tasksReqSeq;
    if (!silent) set({ loadingTasks: true, error: null });
    try {
      const r = await requestJson('/api/automations');
      if (seq !== _tasksReqSeq) return r;
      if (!r.ok) {
        if (!silent) set({ loadingTasks: false, error: r.error });
        return r;
      }
      const d = r.data || {};
      const tasks = Array.isArray(d.tasks) ? sortTasksDesc(d.tasks) : [];
      const summary = normalizeSummary(d.summary, get().summary);
      const maxConcurrentRuns = Number.isFinite(d.settings?.maxConcurrentRuns)
        ? d.settings.maxConcurrentRuns
        : summary.maxConcurrentRuns;
      set({
        tasks,
        summary,
        settings: { maxConcurrentRuns },
        loadingTasks: false,
        initialized: true,
        error: null,
      });
      return r;
    } catch (err) {
      if (seq === _tasksReqSeq && !silent) {
        set({ loadingTasks: false, error: err?.message || '加载自动化任务失败' });
      }
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: err?.message || '网络异常' };
    }
  },

  fetchTaskDetail: async (id) => {
    if (!id) return { ok: false, status: 400, code: 'AUTO_INVALID_INPUT', error: '缺少任务 ID' };
    try {
      const r = await requestJson(`/api/automations/${encodeURIComponent(id)}`);
      if (r.ok && r.data?.task) {
        set((st) => ({ tasks: upsertTaskList(st.tasks, r.data.task) }));
      }
      return r;
    } catch (err) {
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: err?.message || '加载任务详情失败' };
    }
  },

  fetchRuns: async (filterOverride, { silent = false, limit = 50, offset = 0 } = {}) => {
    const filter = filterOverride === 'unread' || filterOverride === 'archived' || filterOverride === 'all'
      ? filterOverride
      : get().runsFilter;
    const seq = ++_runsReqSeq;
    if (filter !== get().runsFilter) {
      clearDeletedRefreshTimer();
      set({ runsFilter: filter });
    }
    if (!silent) set({ loadingRuns: true, error: null });
    try {
      const qs = new URLSearchParams({
        filter,
        limit: String(limit),
        offset: String(offset),
      });
      const r = await requestJson(`/api/automations/runs?${qs.toString()}`);
      if (seq !== _runsReqSeq || get().runsFilter !== filter) return r;
      if (!r.ok) {
        if (!silent) set({ loadingRuns: false, error: r.error });
        return r;
      }
      const d = r.data || {};
      const runs = Array.isArray(d.runs) ? sortRunsDesc(d.runs) : [];
      // 登记已知历史状态，避免历史已终态记录被后续操作误判为新落终态而重复通知
      for (const run of runs) {
        if (!run?.id) continue;
        rememberSeenStatus(run.id, run.status);
        if (TERMINAL_NOTIFY_STATUSES.has(run.status)) markNotifiedTerminal(run.id);
      }
      const summary = normalizeSummary(d.summary, get().summary);
      set({
        runs,
        runsTotal: Number.isFinite(d.total) ? d.total : runs.length,
        summary,
        loadingRuns: false,
        error: null,
      });
      return r;
    } catch (err) {
      if (seq === _runsReqSeq && !silent) {
        set({ loadingRuns: false, error: err?.message || '加载运行记录失败' });
      }
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: err?.message || '网络异常' };
    }
  },

  reconcileOnReconnect: () => {
    if (_reconcilePromise) return _reconcilePromise;
    const { fetchTasks, fetchRuns, runsFilter } = get();
    _reconcilePromise = Promise.allSettled([
      fetchTasks({ silent: true }),
      fetchRuns(runsFilter, { silent: true }),
    ]).finally(() => {
      _reconcilePromise = null;
    });
    return _reconcilePromise;
  },

  createTask: async (payload) => {
    const r = await requestJson('/api/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (r.ok && r.data?.task) {
      set((st) => ({
        tasks: upsertTaskList(st.tasks, r.data.task),
        summary: normalizeSummary(r.data.summary, st.summary),
      }));
    }
    return r;
  },

  updateTask: async (id, payload) => {
    const r = await requestJson(`/api/automations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (r.ok && r.data?.task) {
      set((st) => ({
        tasks: upsertTaskList(st.tasks, r.data.task),
        summary: normalizeSummary(r.data.summary, st.summary),
      }));
    }
    return r;
  },

  deleteTask: async (id, { force = false } = {}) => {
    const suffix = force ? '?force=1' : '';
    const r = await requestJson(`/api/automations/${encodeURIComponent(id)}${suffix}`, {
      method: 'DELETE',
    });
    if (r.ok) {
      set((st) => ({
        tasks: st.tasks.filter((t) => t && t.id !== id),
        summary: normalizeSummary(r.data?.summary, st.summary),
      }));
    }
    return r;
  },

  runTaskNow: async (id) => {
    const r = await requestJson(`/api/automations/${encodeURIComponent(id)}/run`, {
      method: 'POST',
    });
    if (r.ok && r.data?.run) {
      const run = r.data.run;
      rememberSeenStatus(run.id, run.status);
      set((st) => ({
        runs: upsertRunList(st.runs, run, st.runsFilter),
        summary: normalizeSummary(r.data.summary, st.summary),
      }));
    }
    return r;
  },

  previewSchedule: async (payload, signal) => {
    try {
      return await requestJson('/api/automations/preview-schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') return { ok: false, aborted: true, status: 0, code: 'ABORTED', error: '' };
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: err?.message || '预览日程失败' };
    }
  },

  updateSettings: async (maxConcurrentRuns) => {
    const r = await requestJson('/api/automations/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxConcurrentRuns }),
    });
    if (r.ok) {
      const nextMax = Number.isFinite(r.data?.settings?.maxConcurrentRuns)
        ? r.data.settings.maxConcurrentRuns
        : maxConcurrentRuns;
      set((st) => ({
        settings: { maxConcurrentRuns: nextMax },
        summary: normalizeSummary(r.data?.summary, st.summary),
      }));
    }
    return r;
  },

  patchRun: async (runId, patch) => {
    const r = await requestJson(`/api/automations/runs/${encodeURIComponent(runId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (r.ok && r.data?.run) {
      const run = r.data.run;
      rememberSeenStatus(run.id, run.status);
      if (TERMINAL_NOTIFY_STATUSES.has(run.status)) markNotifiedTerminal(run.id);
      set((st) => ({
        runs: upsertRunList(st.runs, run, st.runsFilter),
        summary: normalizeSummary(r.data.summary, st.summary),
      }));
    }
    return r;
  },

  markAllRead: async (taskId = null) => {
    const init = taskId
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId }) }
      : { method: 'POST' };
    const r = await requestJson('/api/automations/runs/mark-all-read', init);
    if (r.ok) {
      set((st) => {
        const nextSummary = normalizeSummary(r.data?.summary, st.summary);
        const nextRuns = st.runsFilter === 'unread'
          ? (taskId ? st.runs.filter((run) => run.taskId !== taskId) : [])
          : st.runs.map((run) => {
            if (!run || run.status === 'running' || run.archived) return run;
            if (taskId && run.taskId !== taskId) return run;
            return run.read ? run : { ...run, read: true };
          });
        return { runs: nextRuns, summary: nextSummary };
      });
    }
    return r;
  },

  cancelRun: async (runId) => {
    const r = await requestJson(`/api/automations/runs/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST',
    });
    if (r.ok && r.data?.run) {
      const run = r.data.run;
      rememberSeenStatus(run.id, run.status);
      set((st) => ({
        runs: upsertRunList(st.runs, run, st.runsFilter),
        summary: normalizeSummary(r.data.summary, st.summary),
      }));
    }
    return r;
  },

  retryRun: async (runId) => {
    const r = await requestJson(`/api/automations/runs/${encodeURIComponent(runId)}/retry`, {
      method: 'POST',
    });
    if (r.ok && r.data?.run) {
      const run = r.data.run;
      rememberSeenStatus(run.id, run.status);
      set((st) => ({
        runs: upsertRunList(st.runs, run, st.runsFilter),
        summary: normalizeSummary(r.data.summary, st.summary),
      }));
    }
    return r;
  },

  applyDeletedRunIds: (runIds, summary = null, scope = 'single') => {
    const nowMs = _adapters.now();
    const rawList = Array.isArray(runIds) ? runIds : [];
    const uniqueIncoming = [];
    const seenLocal = new Set();
    for (const id of rawList) {
      if (typeof id === 'string' && id && !seenLocal.has(id)) {
        seenLocal.add(id);
        uniqueIncoming.push(id);
      }
    }

    const dynamicCap = Math.min(DELETED_DEDUP_MAX_CAP, Math.max(DELETED_DEDUP_MIN_CAP, uniqueIncoming.length));
    pruneDeletedDedupMaps(nowMs, dynamicCap);

    const batchFp = uniqueIncoming.length > 0 ? computeDeletedBatchFingerprint(uniqueIncoming, scope) : null;
    const batchHit = Boolean(batchFp && _handledDeletedBatchFps.has(batchFp));
    const effectiveIncomingIds = batchHit
      ? []
      : uniqueIncoming.filter((id) => !_handledDeletedRunIds.has(id));

    if (effectiveIncomingIds.length === 0) {
      if (summary) {
        set((st) => {
          const nextSummary = normalizeSummary(summary, st.summary);
          return {
            summary: nextSummary,
            settings: {
              maxConcurrentRuns: Number.isFinite(nextSummary.maxConcurrentRuns)
                ? nextSummary.maxConcurrentRuns
                : st.settings.maxConcurrentRuns,
            },
          };
        });
      }
      return { applied: 0, removedHere: 0, scheduledRefresh: false };
    }

    if (batchFp) {
      if (_handledDeletedBatchFps.has(batchFp)) _handledDeletedBatchFps.delete(batchFp);
      _handledDeletedBatchFps.set(batchFp, nowMs);
    }
    for (const id of effectiveIncomingIds) {
      if (_handledDeletedRunIds.has(id)) _handledDeletedRunIds.delete(id);
      _handledDeletedRunIds.set(id, nowMs);
    }
    pruneDeletedDedupMaps(nowMs, dynamicCap);

    // 递增 _runsReqSeq 作废旧在途查询，杜绝晚到 GET 复活已删卡片
    _runsReqSeq += 1;

    const dropSet = new Set(effectiveIncomingIds);
    let removedHere = 0;
    let shouldSilentRefresh = false;
    let expectedFilter = get().runsFilter;

    set((st) => {
      expectedFilter = st.runsFilter;
      const nextRuns = st.runs.filter((r) => {
        if (r && dropSet.has(r.id)) {
          removedHere += 1;
          return false;
        }
        return true;
      });
      const nextRunsTotal = Math.max(nextRuns.length, st.runsTotal - removedHere);
      const nextSummary = summary ? normalizeSummary(summary, st.summary) : st.summary;

      shouldSilentRefresh = (
        (removedHere > 0 && nextRunsTotal > nextRuns.length)
        || (effectiveIncomingIds.length > removedHere && (scope === 'single' || st.runsFilter === 'archived' || st.runsFilter === 'all'))
      );

      return {
        runs: nextRuns,
        runsTotal: nextRunsTotal,
        summary: nextSummary,
        settings: {
          maxConcurrentRuns: Number.isFinite(nextSummary.maxConcurrentRuns)
            ? nextSummary.maxConcurrentRuns
            : st.settings.maxConcurrentRuns,
        },
      };
    });

    if (shouldSilentRefresh) {
      clearDeletedRefreshTimer();
      const targetFilter = expectedFilter;
      _deletedRefreshTimer = setTimeout(() => {
        _deletedRefreshTimer = null;
        if (get().runsFilter !== targetFilter) return;
        void get().fetchRuns(targetFilter, { silent: true });
      }, DELETED_REFRESH_DEBOUNCE_MS);
    }

    return { applied: effectiveIncomingIds.length, removedHere, scheduledRefresh: shouldSilentRefresh };
  },

  deleteRun: async (runId, { worktreePolicy = 'block', deleteBranch = true } = {}) => {
    try {
      const qs = new URLSearchParams();
      if (worktreePolicy && worktreePolicy !== 'block') qs.set('worktreePolicy', worktreePolicy);
      if (worktreePolicy === 'force_clean' && deleteBranch === false) qs.set('deleteBranch', '0');
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const r = await requestJson(`/api/automations/runs/${encodeURIComponent(runId)}${suffix}`, {
        method: 'DELETE',
      });
      if (r.ok) {
        get().applyDeletedRunIds([runId], r.data?.summary || null, 'single');
      }
      return r;
    } catch (err) {
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: err?.message || '网络异常' };
    }
  },

  clearArchivedRuns: async ({ taskId = null, keepWorktrees = false } = {}) => {
    try {
      const qs = new URLSearchParams({ scope: 'archived' });
      if (taskId) qs.set('taskId', taskId);
      if (keepWorktrees) qs.set('keepWorktrees', '1');
      const r = await requestJson(`/api/automations/runs?${qs.toString()}`, {
        method: 'DELETE',
      });
      if (r.ok) {
        const ids = Array.isArray(r.data?.deletedIds) ? r.data.deletedIds : [];
        get().applyDeletedRunIds(ids, r.data?.summary || null, 'archived');
      }
      return r;
    } catch (err) {
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: err?.message || '网络异常' };
    }
  },

  cleanWorktree: async (runId, { force = false, deleteBranch = true } = {}) => {
    const qs = new URLSearchParams();
    if (force) qs.set('force', '1');
    if (deleteBranch === false) qs.set('deleteBranch', '0');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await requestJson(`/api/automations/runs/${encodeURIComponent(runId)}/worktree${suffix}`, {
      method: 'DELETE',
    });
    if (r.ok && r.data?.run) {
      const updatedRun = r.data.run;
      const cleanedPathNorm = normalizeWorktreePath(updatedRun.worktree?.path);
      set((st) => {
        const nextRuns = st.runs.map((run) => {
          if (!run) return run;
          if (run.id === updatedRun.id) return updatedRun;
          if (
            cleanedPathNorm
            && run.worktree?.status === 'retained'
            && normalizeWorktreePath(run.worktree?.path) === cleanedPathNorm
          ) {
            return { ...run, worktree: { ...run.worktree, status: 'cleaned' } };
          }
          return run;
        });
        return {
          runs: nextRuns,
          summary: r.data.summary ? normalizeSummary(r.data.summary, st.summary) : st.summary,
        };
      });
    }
    return r;
  },

  handleWsEvent: (data) => {
    if (!data || typeof data !== 'object') return;
    const type = data.type;
    if (type === 'automation:task-changed') {
      set((st) => {
        const nextSummary = normalizeSummary(data.summary, st.summary);
        let nextTasks = st.tasks;
        if (data.action === 'deleted' && data.taskId) {
          nextTasks = st.tasks.filter((t) => t && t.id !== data.taskId);
        } else if (data.action === 'scheduled' && data.patch) {
          nextTasks = patchTaskList(st.tasks, data.patch);
        } else if (data.task && data.task.id) {
          nextTasks = upsertTaskList(st.tasks, data.task);
        }
        return {
          tasks: nextTasks,
          summary: nextSummary,
          settings: {
            maxConcurrentRuns: Number.isFinite(nextSummary.maxConcurrentRuns)
              ? nextSummary.maxConcurrentRuns
              : st.settings.maxConcurrentRuns,
          },
        };
      });
      return;
    }

    if (type === 'automation:run-updated') {
      const run = data.run;
      if (!run || !run.id) return;
      const st = get();
      const prevInList = st.runs.find((r) => r && r.id === run.id);
      const prevStatus = prevInList?.status || _seenRunStatus.get(run.id) || null;
      rememberSeenStatus(run.id, run.status);

      set((cur) => ({
        runs: upsertRunList(cur.runs, run, cur.runsFilter),
        summary: normalizeSummary(data.summary, cur.summary),
      }));

      // 仅在新进入 succeeded / failed / timed_out 终态（未读未归档且未通知过）时触发桌面通知
      if (
        TERMINAL_NOTIFY_STATUSES.has(run.status)
        && run.read === false
        && run.archived === false
        && !_notifiedTerminalIds.has(run.id)
        && (!prevStatus || prevStatus === 'running')
      ) {
        markNotifiedTerminal(run.id);
        const notice = buildAutomationNotification(run);
        if (notice) sendAutomationNotification(notice);
      }
      return;
    }

    if (type === 'automation:runs-deleted') {
      const ids = Array.isArray(data.runIds) ? data.runIds : [];
      const scope = data.scope === 'archived' ? 'archived' : 'single';
      get().applyDeletedRunIds(ids, data.summary || null, scope);
      return;
    }

    if (type === 'automation:summary') {
      set((st) => {
        const nextSummary = normalizeSummary(data.summary, st.summary);
        let nextRuns = st.runs;
        if (nextSummary.unreadCount === 0 && st.runs.length > 0) {
          nextRuns = st.runsFilter === 'unread'
            ? []
            : st.runs.map((run) => (
              run && run.status !== 'running' && !run.archived && !run.read
                ? { ...run, read: true }
                : run
            ));
        }
        return {
          runs: nextRuns,
          summary: nextSummary,
          settings: {
            maxConcurrentRuns: Number.isFinite(nextSummary.maxConcurrentRuns)
              ? nextSummary.maxConcurrentRuns
              : st.settings.maxConcurrentRuns,
          },
        };
      });
    }
  },
}));
