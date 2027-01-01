// r352 M15: 后台任务（Bash run_in_background / movedToBackground）终态统一收口、
// tool_result 同步完结/前置报错短路分类与 WS 重连双键精确对账（纯函数，裸 node 可直接单测）。

export const BG_TASK_TERMINAL_STATUSES = Object.freeze(
  new Set(['done', 'failed', 'killed', 'stopped', 'error']),
);

export function isBgTaskTerminal(status) {
  return typeof status === 'string' && BG_TASK_TERMINAL_STATUSES.has(status);
}

/**
 * 归一化后台任务终态：
 * - 'completed' | 'done' | 'success' → 'done'
 * - 'failed' | 'error' → 'failed'
 * - 'killed' | 'stopped' | 'cancelled' | 'canceled' | 其余 → 'stopped'
 */
export function resolveBgTaskFinalStatus(rawStatus) {
  const s = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (s === 'completed' || s === 'done' || s === 'success') return 'done';
  if (s === 'failed' || s === 'error') return 'failed';
  return 'stopped';
}

export function bgTaskStatusLabel(status, livePhase = '', isServerAlive = false) {
  if (status === 'done') return '已完成';
  if (status === 'failed' || status === 'error') return '已失败';
  if (status === 'stopped' || status === 'killed') return '已停';
  if (livePhase === 'idle' && !isServerAlive) return '空闲';
  return '运行中';
}

function parseValidTs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

export function extractToolResultTextSafe(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function hasMovedBgFlag(toolUseResult) {
  if (!toolUseResult || typeof toolUseResult !== 'object') return false;
  return Boolean(
    toolUseResult.movedToBackground === true
    || toolUseResult.backgrounded === true
    || toolUseResult.background === true
    || toolUseResult.status === 'async_launched'
    || toolUseResult.isAsync === true,
  );
}

/**
 * 分类一条 tool_result 对应的后台任务状态：
 * - 前置报错短路：block.is_error === true 且无 backgroundTaskId / outputFile / movedToBackground / 后台落盘文本 → 'failed'（绝不因 run_in_background === true 僵死）；
 * - 非报错态：命中 run_in_background === true 或任一后台标志（outputFile / written to: ...output / movedToBackground / backgroundTaskId / isBackground / Command running in background）→ 'running'；
 * - 否则（同步短命令已完整返回）→ 'done'。
 */
export function classifyBgTaskToolResult(block, toolUseResult = null, toolUseInput = null) {
  const txt = extractToolResultTextSafe(block?.content);
  const hasExplicitBgMarker = Boolean(
    (toolUseResult && typeof toolUseResult === 'object' && (
      toolUseResult.backgroundTaskId
      || toolUseResult.isBackground === true
      || toolUseResult.outputFile
      || toolUseResult.outputPath
      || hasMovedBgFlag(toolUseResult)
    ))
    || /written to:\s*.+?\.output/i.test(txt)
    || /Command running in background/i.test(txt),
  );

  if (block?.is_error === true && !hasExplicitBgMarker) {
    return 'failed';
  }

  if (toolUseInput?.run_in_background === true || hasExplicitBgMarker) {
    return 'running';
  }

  return 'done';
}

/**
 * 判断一条 tool_result 是否表示该后台任务仍在后台运行（true = 保持运行不提前收口；false = 已完结或启动即失败）。
 */
export function isBgTaskStillRunningToolResult(block, toolUseResult = null, toolUseInput = null) {
  return classifyBgTaskToolResult(block, toolUseResult, toolUseInput) === 'running';
}

/**
 * 在 bgTasks 映射中幂等收口指定后台任务：
 * - 支持按 toolUseId 直接定位，或按 shellId === taskId 反查；
 * - 核对 sessionId 归属防跨会话误收；
 * - 优先采信事件自身时间 finishedAt ?? eventTimestamp ?? nowFn()；
 * - 已是终态幂等 no-op 返回原对象引用；收口时清除 livePhase。
 */
export function finalizeBgTaskInMap(
  bgTasks,
  {
    toolUseId = null,
    taskId = null,
    status = 'done',
    finishedAt = null,
    eventTimestamp = null,
    sessionId = null,
    nowFn = Date.now,
  } = {},
) {
  if (!bgTasks || typeof bgTasks !== 'object') return bgTasks;
  let targetKey = null;

  if (typeof toolUseId === 'string' && toolUseId && Object.prototype.hasOwnProperty.call(bgTasks, toolUseId)) {
    const cand = bgTasks[toolUseId];
    if (cand && (!sessionId || !cand.sessionId || cand.sessionId === sessionId)) {
      targetKey = toolUseId;
    }
  }

  if (!targetKey && typeof taskId === 'string' && taskId) {
    for (const [k, item] of Object.entries(bgTasks)) {
      if (!item || item.shellId !== taskId) continue;
      if (sessionId && item.sessionId && item.sessionId !== sessionId) continue;
      targetKey = k;
      break;
    }
  }

  if (!targetKey) return bgTasks;
  const cur = bgTasks[targetKey];
  if (!cur || isBgTaskTerminal(cur.status)) return bgTasks;

  const finalStatus = resolveBgTaskFinalStatus(status);
  const resolvedFinishedAt = parseValidTs(finishedAt) ?? parseValidTs(eventTimestamp) ?? nowFn();
  const nextEntry = {
    ...cur,
    status: finalStatus,
    finishedAt: resolvedFinishedAt,
  };
  delete nextEntry.livePhase;
  return {
    ...bgTasks,
    [targetKey]: nextEntry,
  };
}

/**
 * WS 断线重连后基于 GET /api/agents/active 的精确对账：
 * - 双键收集所有活跃 chat-process 的 liveBgTasks / movedTasks（item.toolUseId 与 item.taskId）；
 * - 若任务所属 chat-process 已退出且双键均未命中 → 保守收口 'stopped'；
 * - 若所属 chat-process 仍在运行，但任务已带 shellId、超过 reconcileStartTs 5s 缓冲且双键均未命中 → 保守收口 'stopped'。
 */
export function reconcileBgTasksAfterReconnect(
  bgTasks,
  activeAgentsList = [],
  { reconcileStartTs = Date.now(), graceMs = 5000 } = {},
) {
  if (!bgTasks || typeof bgTasks !== 'object') return bgTasks;
  const entries = Object.entries(bgTasks);
  if (entries.length === 0) return bgTasks;

  const liveIds = new Set();
  const runningSessionIds = new Set();

  for (const ag of Array.isArray(activeAgentsList) ? activeAgentsList : []) {
    if (!ag || ag.kind !== 'chat-process') continue;
    const procRunning = ag.status !== 'done' && ag.status !== 'error' && ag.status !== 'stopped';
    if (procRunning && typeof ag.sessionId === 'string' && ag.sessionId) {
      runningSessionIds.add(ag.sessionId);
    }
    for (const list of [ag.liveBgTasks, ag.movedTasks]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item) continue;
        if (typeof item === 'string' && item) {
          liveIds.add(item);
          continue;
        }
        if (typeof item.toolUseId === 'string' && item.toolUseId) liveIds.add(item.toolUseId);
        if (typeof item.taskId === 'string' && item.taskId) liveIds.add(item.taskId);
      }
    }
  }

  let changed = false;
  const next = { ...bgTasks };

  for (const [id, task] of entries) {
    if (!task || isBgTaskTerminal(task.status)) continue;
    const inLive = liveIds.has(id) || (typeof task.shellId === 'string' && task.shellId && liveIds.has(task.shellId));
    if (inLive) continue;

    const sessionStillRunning = Boolean(task.sessionId && runningSessionIds.has(task.sessionId));
    let shouldStop = false;
    if (!sessionStillRunning) {
      shouldStop = true;
    } else if (
      typeof task.shellId === 'string'
      && task.shellId
      && Number.isFinite(task.startedAt)
      && (reconcileStartTs - task.startedAt) > graceMs
    ) {
      shouldStop = true;
    }

    if (shouldStop) {
      const updated = {
        ...task,
        status: 'stopped',
        finishedAt: reconcileStartTs,
      };
      delete updated.livePhase;
      next[id] = updated;
      changed = true;
    }
  }

  return changed ? next : bgTasks;
}
