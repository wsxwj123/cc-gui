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
