// r363 M1: 独立高频流式进度 Zustand Store（纯内存，按 sessionId 分桶节流，杜绝 App.jsx 重渲染风暴与多窗格串扰）。
import { create } from 'zustand';
import { formatThinkingTokensHint, sanitizeProgressText } from '../utils/streamProgress.js';

export const EMPTY_TOOL_SUMMARIES = Object.freeze({});
export const THINKING_HINT_THROTTLE_MS = 200;
export const TOOL_SUMMARIES_PER_SESSION_MAX = 64;
export const TOOL_SUMMARIES_SESSIONS_MAX = 128;

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeKey(k) {
  return typeof k === 'string' && k.length > 0 && !FORBIDDEN_PROTO_KEYS.has(k);
}

const rawThinkingBySid = new Map();
const lastFlushAtBySid = new Map();
const throttleTimersBySid = new Map();

function clearThinkingTimer(sid) {
  const t = throttleTimersBySid.get(sid);
  if (t != null) {
    clearTimeout(t);
    throttleTimersBySid.delete(sid);
  }
}

function capToolSummaryMap(map) {
  const keys = Object.keys(map);
  if (keys.length <= TOOL_SUMMARIES_PER_SESSION_MAX) return map;
  const trimCount = keys.length - TOOL_SUMMARIES_PER_SESSION_MAX;
  for (let i = 0; i < trimCount; i += 1) {
    delete map[keys[i]];
  }
  return map;
}

function putSessionSummariesLru(prevBySid, sid, nextMap) {
  const next = Object.create(null);
  for (const k of Object.keys(prevBySid || {})) {
    if (k === sid || FORBIDDEN_PROTO_KEYS.has(k)) continue;
    next[k] = prevBySid[k];
  }
  next[sid] = nextMap;
  const keys = Object.keys(next);
  if (keys.length > TOOL_SUMMARIES_SESSIONS_MAX) {
    const trimCount = keys.length - TOOL_SUMMARIES_SESSIONS_MAX;
    for (let i = 0; i < trimCount; i += 1) {
      delete next[keys[i]];
    }
  }
  return next;
}

export const useStreamProgressStore = create((set, get) => {
  const flushThinkingHint = (sid) => {
    const raw = rawThinkingBySid.get(sid);
    const hint = formatThinkingTokensHint(raw);
    if (!hint) return;
    lastFlushAtBySid.set(sid, Date.now());
    if (get().thinkingHintBySid[sid] === hint) return;
    set((s) => (
      s.thinkingHintBySid[sid] === hint
        ? s
        : { thinkingHintBySid: { ...s.thinkingHintBySid, [sid]: hint } }
    ));
  };

  return {
    thinkingHintBySid: {},
    toolSummariesBySid: Object.create(null),

    /**
     * 记录当前思考块的近似估算 token（同块单调递增防乱序，<=200ms 节流，非法/非正数静默忽略）。
     */
    noteThinkingTokens: (sid, estimatedTokens) => {
      if (!isSafeKey(sid)) return;
      if (typeof estimatedTokens !== 'number' || !Number.isFinite(estimatedTokens) || estimatedTokens <= 0) return;
      const prevRaw = rawThinkingBySid.get(sid) || 0;
      const nextRaw = Math.max(prevRaw, estimatedTokens);
      rawThinkingBySid.set(sid, nextRaw);
      const currentHint = get().thinkingHintBySid[sid];
      const nextHint = formatThinkingTokensHint(nextRaw);
      if (!nextHint) return;
      if (nextRaw === prevRaw && currentHint === nextHint) return;

      const now = Date.now();
      const lastAt = lastFlushAtBySid.get(sid) || 0;
      const elapsed = now - lastAt;
      if (!lastAt || elapsed >= THINKING_HINT_THROTTLE_MS) {
        clearThinkingTimer(sid);
        flushThinkingHint(sid);
        return;
      }
      if (!throttleTimersBySid.has(sid)) {
        const wait = Math.max(1, THINKING_HINT_THROTTLE_MS - elapsed);
        const timer = setTimeout(() => {
          throttleTimersBySid.delete(sid);
          flushThinkingHint(sid);
        }, wait);
        throttleTimersBySid.set(sid, timer);
      }
    },

    /**
     * 仅清空指定 sid 的思考估算状态并显式 clearTimeout；
     * 绝不清空 toolSummariesBySid[sid]，保证回合结束到历史接管窗口内工作组自然语言摘要不闪退。
     */
    resetThinkingTokens: (sid) => {
      if (!isSafeKey(sid)) return;
      clearThinkingTimer(sid);
      rawThinkingBySid.delete(sid);
      lastFlushAtBySid.delete(sid);
      set((s) => {
        if (!Object.prototype.hasOwnProperty.call(s.thinkingHintBySid, sid)) return s;
        const next = { ...s.thinkingHintBySid };
        delete next[sid];
        return { thinkingHintBySid: next };
      });
    },

    /**
     * 记录 SDK tool_use_summary 事件，单会话封顶 64 键。
     */
    noteToolUseSummary: (sid, event) => {
      if (!isSafeKey(sid) || !event || typeof event !== 'object') return;
      const summary = sanitizeProgressText(event.summary, 120);
      if (!summary) return;
      const ids = Array.isArray(event.preceding_tool_use_ids)
        ? event.preceding_tool_use_ids.filter((x) => typeof x === 'string' && isSafeKey(x.trim()))
        : [];
      if (ids.length === 0) return;

      set((s) => {
        const prevMap = s.toolSummariesBySid[sid] || null;
        const nextMap = Object.create(null);
        if (prevMap && typeof prevMap === 'object') {
          for (const k of Object.keys(prevMap)) {
            if (!FORBIDDEN_PROTO_KEYS.has(k)) nextMap[k] = prevMap[k];
          }
        }
        let changed = false;
        for (const rawId of ids) {
          const id = rawId.trim();
          if (!isSafeKey(id)) continue;
          if (nextMap[id] === summary) continue;
          if (Object.prototype.hasOwnProperty.call(nextMap, id)) delete nextMap[id];
          nextMap[id] = summary;
          changed = true;
        }
        if (!changed) return s;
        capToolSummaryMap(nextMap);
        return { toolSummariesBySid: putSessionSummariesLru(s.toolSummariesBySid, sid, nextMap) };
      });
    },

    /**
     * draft → 真实 sessionId 迁移：同步清除旧键挂起 timer，迁移 rawThinkingTokens 缓冲、thinkingHint 与 toolSummaries。
     */
    migrateProgressOwner: (fromKey, toSid) => {
      if (!isSafeKey(fromKey) || !isSafeKey(toSid) || fromKey === toSid) return;
      const hadTimer = throttleTimersBySid.has(fromKey);
      clearThinkingTimer(fromKey);
      const fromRaw = rawThinkingBySid.get(fromKey);
      rawThinkingBySid.delete(fromKey);
      lastFlushAtBySid.delete(fromKey);
      if (typeof fromRaw === 'number' && Number.isFinite(fromRaw) && fromRaw > 0) {
        const prevToRaw = rawThinkingBySid.get(toSid) || 0;
        rawThinkingBySid.set(toSid, Math.max(prevToRaw, fromRaw));
      }

      set((s) => {
        const hasHint = Object.prototype.hasOwnProperty.call(s.thinkingHintBySid, fromKey);
        const hasSummaries = Object.prototype.hasOwnProperty.call(s.toolSummariesBySid, fromKey);
        if (!hasHint && !hasSummaries) return s;
        const patch = {};
        if (hasHint) {
          const nextHints = { ...s.thinkingHintBySid };
          const movedHint = nextHints[fromKey];
          delete nextHints[fromKey];
          if (movedHint && !nextHints[toSid]) nextHints[toSid] = movedHint;
          patch.thinkingHintBySid = nextHints;
        }
        if (hasSummaries) {
          const base = Object.create(null);
          for (const k of Object.keys(s.toolSummariesBySid)) {
            if (k !== fromKey && !FORBIDDEN_PROTO_KEYS.has(k)) base[k] = s.toolSummariesBySid[k];
          }
          const merged = Object.create(null);
          const fromMap = s.toolSummariesBySid[fromKey];
          const toMap = s.toolSummariesBySid[toSid];
          if (fromMap && typeof fromMap === 'object') {
            for (const k of Object.keys(fromMap)) {
              if (isSafeKey(k)) merged[k] = fromMap[k];
            }
          }
          if (toMap && typeof toMap === 'object') {
            for (const k of Object.keys(toMap)) {
              if (isSafeKey(k)) merged[k] = toMap[k];
            }
          }
          capToolSummaryMap(merged);
          patch.toolSummariesBySid = putSessionSummariesLru(base, toSid, merged);
        }
        return patch;
      });

      if ((hadTimer || (typeof fromRaw === 'number' && fromRaw > 0)) && rawThinkingBySid.has(toSid)) {
        clearThinkingTimer(toSid);
        flushThinkingHint(toSid);
      }
    },

    /**
     * 仅在会话彻底删除或清理时调用，同步销毁挂起 timer、缓冲与两张分桶。
     */
    clearSessionProgress: (sid) => {
      if (!isSafeKey(sid)) return;
      const low = sid.toLowerCase();
      clearThinkingTimer(sid);
      rawThinkingBySid.delete(sid);
      lastFlushAtBySid.delete(sid);
      for (const k of [...throttleTimersBySid.keys()]) {
        if (k.toLowerCase() === low) clearThinkingTimer(k);
      }
      for (const k of [...rawThinkingBySid.keys()]) {
        if (k.toLowerCase() === low) rawThinkingBySid.delete(k);
      }
      for (const k of [...lastFlushAtBySid.keys()]) {
        if (k.toLowerCase() === low) lastFlushAtBySid.delete(k);
      }
      set((s) => {
        const matchedHintKeys = Object.keys(s.thinkingHintBySid || {}).filter((k) => k === sid || k.toLowerCase() === low);
        const matchedSummaryKeys = Object.keys(s.toolSummariesBySid || {}).filter((k) => k === sid || k.toLowerCase() === low);
        if (matchedHintKeys.length === 0 && matchedSummaryKeys.length === 0) return s;
        const patch = {};
        if (matchedHintKeys.length > 0) {
          const nextHints = { ...s.thinkingHintBySid };
          for (const k of matchedHintKeys) delete nextHints[k];
          patch.thinkingHintBySid = nextHints;
        }
        if (matchedSummaryKeys.length > 0) {
          const nextSummaries = Object.assign(Object.create(null), s.toolSummariesBySid);
          for (const k of matchedSummaryKeys) delete nextSummaries[k];
          patch.toolSummariesBySid = nextSummaries;
        }
        return patch;
      });
    },

    /** r398 M2: 认证切域/登出全量清理全部思考估算定时器与工具摘要缓存。 */
    resetAll: () => {
      for (const t of throttleTimersBySid.values()) {
        try { clearTimeout(t); } catch {}
      }
      throttleTimersBySid.clear();
      rawThinkingBySid.clear();
      lastFlushAtBySid.clear();
      set({
        thinkingHintBySid: {},
        toolSummariesBySid: Object.create(null),
      });
    },
  };
});

// 仅供单测观测内部挂起定时器数量（只读，不改变运行行为）
export function _getPendingThinkingTimerCountForTest() {
  return throttleTimersBySid.size;
}
