// r11-p2-3b:会话行状态点的数据层(纯 js,node 可测)。视觉语义(dsh 逆向定稿):
// 一行一点,优先级 等待用户(琥珀) > 运行中(accent 点阵) > 完成未读(绿) > 空闲(无点)。
// "完成未读"是边沿触发语义:running 真→假 且该会话非当前选中 → 置位;
// 首次观测(加载时已空闲)永不置位;清除 = 选中该会话 / 它再次运行 / forget(删除);
// 纯内存 per-device,不落盘。

/** 一行一点仲裁:→ 'waiting' | 'running' | 'done' | null。 */
export function resolveSessionDot({ waiting, running, completedUnread } = {}) {
  if (waiting) return 'waiting';
  if (running) return 'running';
  if (completedUnread) return 'done';
  return null;
}

/**
 * 完成未读边沿追踪器(工厂供单测,app 用下方单例)。
 * observe(sessionId, running, isSelected) 每次渲染态变化调用:
 *  - prev === true && running === false && !isSelected → 置位(真边沿);
 *  - 首次观测(prev === undefined)只记账不置位;
 *  - running 或 isSelected → 清位(再跑/选中即视为已读)。
 */
export function createCompletionTracker(onChange) {
  const prevRunning = new Map();
  const unread = new Set();
  // r342: 当前已选中会话手标未读时的选中态保护集合；仅在持续选中且未运行期间保留，
  // 切走(isSelected===false 或全局焦点切离)后释放保护但保留 unread，再次切回时自动清除。
  const manualHoldWhileSelected = new Set();
  const projectBySession = new Map();
  let lastFocusedSessionId = null;
  const emit = () => { try { onChange?.(); } catch {} };
  return {
    observe(sessionId, running, isSelected, projectHash) {
      if (!sessionId) return;
      if (typeof projectHash === 'string' && projectHash) {
        projectBySession.set(sessionId, projectHash);
      }
      const isRunning = !!running;
      const selected = !!isSelected;
      const prev = prevRunning.get(sessionId);
      prevRunning.set(sessionId, isRunning);
      if (isRunning) {
        manualHoldWhileSelected.delete(sessionId);
        if (unread.delete(sessionId)) emit();
        return;
      }
      if (selected) {
        if (manualHoldWhileSelected.has(sessionId)) return;
        if (unread.delete(sessionId)) emit();
        return;
      }
      manualHoldWhileSelected.delete(sessionId);
      // 边沿条件:上一观测确为运行中(首次观测 prev=undefined 不算)
      if (prev === true && !unread.has(sessionId)) {
        unread.add(sessionId);
        emit();
      }
    },
    /** 全局聚焦会话同步(由常驻根组件调用,脱离列表项挂载生命周期):切离时释放选中保护并保留 unread,切回非运行且无保护会话时自动清 unread。 */
    syncFocusedSession(focusedSessionId) {
      const nextFocus = typeof focusedSessionId === 'string' && focusedSessionId ? focusedSessionId : null;
      const prevFocus = lastFocusedSessionId;
      lastFocusedSessionId = nextFocus;
      if (prevFocus && prevFocus !== nextFocus) {
        manualHoldWhileSelected.delete(prevFocus);
      }
      for (const heldSid of [...manualHoldWhileSelected]) {
        if (heldSid !== nextFocus) manualHoldWhileSelected.delete(heldSid);
      }
      if (nextFocus && prevRunning.get(nextFocus) !== true && !manualHoldWhileSelected.has(nextFocus)) {
        if (unread.delete(nextFocus)) emit();
      }
    },
    rememberProject(sessionId, projectHash) {
      if (!sessionId || typeof projectHash !== 'string' || !projectHash) return;
      const prev = projectBySession.get(sessionId);
      projectBySession.set(sessionId, projectHash);
      if (prev !== projectHash && unread.has(sessionId)) emit();
    },
    markCompletedUnread(sessionId, projectHash) {
      if (!sessionId) return;
      if (typeof projectHash === 'string' && projectHash) {
        projectBySession.set(sessionId, projectHash);
      }
      manualHoldWhileSelected.delete(sessionId);
      prevRunning.set(sessionId, false);
      if (!unread.has(sessionId)) {
        unread.add(sessionId);
        emit();
      }
    },
    markManualUnread(sessionId, projectHash, { isSelected = false } = {}) {
      if (!sessionId) return;
      if (prevRunning.get(sessionId) === true) return;
      let changed = false;
      if (typeof projectHash === 'string' && projectHash) {
        if (projectBySession.get(sessionId) !== projectHash) {
          projectBySession.set(sessionId, projectHash);
          if (unread.has(sessionId)) changed = true;
        }
      }
      if (isSelected) {
        manualHoldWhileSelected.add(sessionId);
        lastFocusedSessionId = sessionId;
      } else {
        manualHoldWhileSelected.delete(sessionId);
      }
      if (!unread.has(sessionId)) {
        unread.add(sessionId);
        changed = true;
      }
      if (changed) emit();
    },
    markRead(sessionId) {
      if (!sessionId) return;
      manualHoldWhileSelected.delete(sessionId);
      if (unread.delete(sessionId)) emit();
    },
    has: (sessionId) => unread.has(sessionId),
    getProjectHash: (sessionId) => projectBySession.get(sessionId) || null,
    getUnreadSessionEntries: () => [...unread].map((sessionId) => ({
      sessionId,
      projectHash: projectBySession.get(sessionId) || null,
    })),
    /** 会话从库中移除(删除/清理)时的清理钩。 */
    forget(sessionId) {
      const had = unread.delete(sessionId);
      manualHoldWhileSelected.delete(sessionId);
      prevRunning.delete(sessionId);
      projectBySession.delete(sessionId);
      if (lastFocusedSessionId === sessionId) lastFocusedSessionId = null;
      if (had) emit();
    },
    /** r398 M2: 认证切域/登出幂等清空旧域全部未读会话与项目归属记录。 */
    reset() {
      const hadAny = unread.size > 0
        || prevRunning.size > 0
        || manualHoldWhileSelected.size > 0
        || projectBySession.size > 0
        || lastFocusedSessionId !== null;
      unread.clear();
      manualHoldWhileSelected.clear();
      prevRunning.clear();
      projectBySession.clear();
      lastFocusedSessionId = null;
      if (hadAny) emit();
    },
    _size: () => unread.size,
  };
}

// ── app 单例 + 订阅(useSyncExternalStore 挂点,与 iconOverrides 同款) ──
let version = 0;
const subs = new Set();
export const subscribeDots = (fn) => { subs.add(fn); return () => subs.delete(fn); };
export const getDotsVersion = () => version;
export const completionTracker = createCompletionTracker(() => {
  version++;
  for (const fn of subs) fn();
});

/** r398 M2: 认证切域/登出幂等清空全局完成未读追踪器单例。 */
export function resetCompletionTracker() {
  completionTracker.reset();
}

/** 运行中点阵的 8 格坐标(dsh 逆向:3×3 网格顺时针,2×2 格,viewBox 0 0 10 10)。 */
export const RUN_MATRIX_CELLS = [[0, 0], [4, 0], [8, 0], [8, 4], [8, 8], [4, 8], [0, 8], [0, 4]];
/** 每格负延迟预置相位:(i-8)*125ms。 */
export const runCellDelayMs = (i) => (i - 8) * 125;
