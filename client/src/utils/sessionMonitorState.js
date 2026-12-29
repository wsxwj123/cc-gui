// r325 / r345: 输入框上方会话监控抽屉三独立折叠分组纯状态机（子智能体 / 后台任务 / 支线会话）
// 按会话隔离、智能默认、手折记忆、0->1 自展；向后兼容 2 参数调用。

export function createDefaultGroupState(count) {
  const n = Number.isFinite(Number(count)) ? Math.max(0, Number(count)) : 0;
  return { open: n > 0, userToggled: false };
}

export function createSessionMonitorState(subagentCount = 0, bgTaskCount = 0, sideBranchCount = 0) {
  return {
    subagents: createDefaultGroupState(subagentCount),
    bgtasks: createDefaultGroupState(bgTaskCount),
    sideBranches: createDefaultGroupState(sideBranchCount),
  };
}

/**
 * 根据实时计数协调分组状态：
 * - 首次无状态：按 count > 0 智能默认展开
 * - 用户未手动折展（userToggled === false）且任务数由 0 增至 > 0：自动展开
 * - 用户已手动折展（userToggled === true）：严格保留用户偏好，1s 定时刷新或新任务到达均不重置
 */
export function reconcileGroupState(prev, count) {
  const n = Number.isFinite(Number(count)) ? Math.max(0, Number(count)) : 0;
  if (!prev) return createDefaultGroupState(n);
  if (!prev.userToggled && n > 0 && !prev.open) {
    return { open: true, userToggled: false };
  }
  return prev;
}

export function toggleGroupState(prev) {
  return { open: !(prev?.open), userToggled: true };
}

export function reconcileSessionMonitorState(prev, subagentCount, bgTaskCount, sideBranchCount = 0) {
  if (!prev) return createSessionMonitorState(subagentCount, bgTaskCount, sideBranchCount);
  const nextSub = reconcileGroupState(prev.subagents, subagentCount);
  const nextBg = reconcileGroupState(prev.bgtasks, bgTaskCount);
  const nextSb = reconcileGroupState(prev.sideBranches, sideBranchCount);
  if (nextSub === prev.subagents && nextBg === prev.bgtasks && nextSb === prev.sideBranches) return prev;
  return { subagents: nextSub, bgtasks: nextBg, sideBranches: nextSb };
}

/** 汇总所有已知会话元数据中已归档（archived === true）的 sessionId 小写集合。 */
export function buildArchivedSessionIdSet({
  sessions = null,
  sessionsByProject = null,
  paneSessions = null,
  selectedSession = null,
} = {}) {
  const archived = new Set();
  const collect = (s) => {
    if (s && s.archived === true && typeof s.sessionId === 'string' && s.sessionId) {
      archived.add(s.sessionId.toLowerCase());
    }
  };
  collect(selectedSession);
  if (Array.isArray(paneSessions)) {
    for (const s of paneSessions) collect(s);
  }
  if (Array.isArray(sessions)) {
    for (const s of sessions) collect(s);
  }
  if (sessionsByProject && typeof sessionsByProject === 'object') {
    for (const list of Object.values(sessionsByProject)) {
      if (!Array.isArray(list)) continue;
      for (const s of list) collect(s);
    }
  }
  return archived;
}

/** 过滤当前会话同族未归档支线列表（按 updatedAt / createdAt 降序）。 */
export function filterActiveSideBranchesForFamily(sideBranchesById, sessionId, archivedIds = null) {
  if (!sessionId || !sideBranchesById || typeof sideBranchesById !== 'object') return [];
  const low = String(sessionId).toLowerCase();
  const selfBranch = Object.prototype.hasOwnProperty.call(sideBranchesById, low) ? sideBranchesById[low] : null;
  const familyParent = String(selfBranch?.parentSessionId || low).toLowerCase();
  if (!familyParent) return [];
  const out = [];
  for (const b of Object.values(sideBranchesById)) {
    if (!b || !b.sessionId) continue;
    const bSidLow = String(b.sessionId).toLowerCase();
    if (String(b.parentSessionId || '').toLowerCase() !== familyParent) continue;
    if (archivedIds && archivedIds.has(bSidLow)) continue;
    out.push(b);
  }
  out.sort((a, b) => {
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    return tb - ta;
  });
  return out;
}

/** 统计当前会话同族未归档支线数量（供输入框监控胶囊纯数字 selector 使用）。 */
export function countActiveSideBranchesForFamily(sideBranchesById, sessionId, archivedIds = null) {
  if (!sessionId || !sideBranchesById || typeof sideBranchesById !== 'object') return 0;
  const low = String(sessionId).toLowerCase();
  const selfBranch = Object.prototype.hasOwnProperty.call(sideBranchesById, low) ? sideBranchesById[low] : null;
  const familyParent = String(selfBranch?.parentSessionId || low).toLowerCase();
  if (!familyParent) return 0;
  let count = 0;
  for (const b of Object.values(sideBranchesById)) {
    if (!b || !b.sessionId) continue;
    const bSidLow = String(b.sessionId).toLowerCase();
    if (String(b.parentSessionId || '').toLowerCase() !== familyParent) continue;
    if (archivedIds && archivedIds.has(bSidLow)) continue;
    count += 1;
  }
  return count;
}

/** 支线四态元数据（优先级：待授权 > 运行中 > 未读 > 已完成）。 */
export function getSideBranchStatusMeta({ sessionId, running = false, pendingPermissions = null, isUnread = false } = {}) {
  const low = typeof sessionId === 'string' ? sessionId.toLowerCase() : '';
  const hasPending = Boolean(
    low
    && Array.isArray(pendingPermissions)
    && pendingPermissions.some((p) => typeof p?.sessionId === 'string' && p.sessionId.toLowerCase() === low),
  );
  if (hasPending) {
    return { key: 'pending', dot: 'bg-amber-500', text: '待授权', tone: 'text-amber-700' };
  }
  if (running) {
    return { key: 'running', dot: 'bg-accent animate-pulse', text: '运行中', tone: 'text-accent' };
  }
  if (isUnread) {
    return { key: 'unread', dot: 'bg-sky-500', text: '未读', tone: 'text-sky-700' };
  }
  return { key: 'done', dot: 'bg-emerald-500', text: '已完成', tone: 'text-emerald-700' };
}
