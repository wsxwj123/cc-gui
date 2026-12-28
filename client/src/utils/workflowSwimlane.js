// 工作流泳道与监控面板子代理时间线的纯计算模块（零 React / DOM 导入，Node 单测可直跑）。
//
// 所有时间输入均先经有限性校验与安全解析，任何缺失、负数、非法字符串或逆序时间戳
// （queuedAt > startedAt / finishedAt < startedAt）都会安全降级，严禁输出 NaN / Infinity。

import { resolveOwnedAgent } from './agentOwner.js';
import { agentDisplayState } from './workflowView.js';

const ACTIVE_SWIMLANE_STATES = new Set(['running', 'queued']);
const MIN_RUN_BAR_PCT = 3;
const MIN_WAIT_BAR_PCT = 1.5;
const MIN_POINT_BAR_PCT = 6;
const MIN_SEQ_BAR_PCT = 12;

export const STATE_LABELS = {
  queued: '排队中',
  running: '运行中',
  done: '完成',
  cached: '缓存命中',
  error: '失败',
  blocked: '已拦截',
  skipped: '已跳过',
  stopped: '已停止',
  unknown: '未知',
};

function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function clamp(v, min, max) {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

/**
 * 安全解析时间戳为毫秒数。仅接受严格正的有限数字或可解析的日期字符串
 * （0、'0'、空串、负数、NaN/Infinity 与非法日期一律返回 null，避免把未开跑哨兵 0 当成 1970 年）。
 */
export function parseTimestampMs(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * 格式化时长（毫秒 → 紧凑文本）。非有限或负数返回 null。
 */
export function formatDurationCompact(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms === 0) return '0s';
  if (ms < 1000) return '<1s';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
  const hr = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return min > 0 ? `${hr}h ${min}m` : `${hr}h`;
}

/**
 * 解析泳道里单个工作流助手的显示状态：先复用 workflowView.agentDisplayState；
 * 若其因终态快照覆盖返回 unknown，则尊重条目自身明确记录的 blocked/skipped/queued 事实状态。
 */
export function resolveSwimlaneAgentState(entry, effStatus) {
  const base = agentDisplayState(entry, effStatus);
  if (base !== 'unknown') return base;
  const e = entry && typeof entry === 'object' ? entry : {};
  if (e.blocked === true || e.state === 'blocked') return 'blocked';
  if (e.skipped === true || e.state === 'skipped') return 'skipped';
  if (e.state === 'queued') return 'queued';
  if (e.state === 'cached' || e.cached === true) return 'cached';
  return base;
}

function buildTicks(totalMs) {
  if (!Number.isFinite(totalMs) || totalMs <= 0) return [];
  return [
    { pct: 0, label: '0s' },
    { pct: 50, label: formatDurationCompact(totalMs / 2) || '0s' },
    { pct: 100, label: formatDurationCompact(totalMs) || '0s' },
  ];
}

function normalizeBarPct(startMs, endMs, originMs, totalMs, minWidthPct) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(originMs) || !Number.isFinite(totalMs) || totalMs <= 0) {
    return { leftPct: 0, widthPct: 0 };
  }
  const safeStart = Math.max(originMs, startMs);
  const safeEnd = Math.max(safeStart, Math.min(originMs + totalMs, endMs));
  let leftPct = clamp(((safeStart - originMs) / totalMs) * 100, 0, 100);
  const rawWidth = clamp(((safeEnd - safeStart) / totalMs) * 100, 0, 100);
  let widthPct = clamp(Math.max(rawWidth, minWidthPct), 0, 100);
  if (leftPct + widthPct > 100) {
    leftPct = Math.max(0, 100 - widthPct);
  }
  return {
    leftPct: Number(leftPct.toFixed(2)),
    widthPct: Number(widthPct.toFixed(2)),
  };
}

function buildSequentialPct(phaseOrder, totalPhases) {
  const safeTotal = Math.max(1, totalPhases);
  const safeIndex = clamp(phaseOrder - 1, 0, safeTotal - 1);
  const slot = Math.max(MIN_SEQ_BAR_PCT, 100 / safeTotal);
  let widthPct = Math.min(slot, 100);
  let leftPct = safeIndex * (100 / safeTotal);
  if (leftPct + widthPct > 100) {
    leftPct = Math.max(0, 100 - widthPct);
  }
  return {
    leftPct: Number(leftPct.toFixed(2)),
    widthPct: Number(widthPct.toFixed(2)),
  };
}

/**
 * 计算工作流卡片的泳道视图模型。
 *
 * @param {Array} groups groupWorkflowPhases() 返回的阶段数组
 * @param {string} effStatus 工作流整体显示状态（running/done/error/stopped/unknown）
 * @param {number} [nowMs=Date.now()] 当前毫秒时间戳（仅运行中且缺 durationMs 时用于估算）
 */
export function buildWorkflowSwimlaneModel(groups, effStatus = 'unknown', nowMs = Date.now()) {
  const safeNowMs = parseTimestampMs(nowMs) ?? Date.now();
  const safeGroups = Array.isArray(groups) ? groups.filter((g) => g && typeof g === 'object') : [];
  const workflowRunning = effStatus === 'running';

  // 第一遍：为每个助手提取安全的时间区间与状态（不修改入参）
  const rawPhases = safeGroups.map((g, gi) => {
    const phaseOrder = gi + 1;
    const rawAgents = Array.isArray(g.agents) ? g.agents : [];
    const agents = rawAgents.map((entry, ai) => {
      const state = resolveSwimlaneAgentState(entry, effStatus);
      const isActive = ACTIVE_SWIMLANE_STATES.has(state);
      // 终态工作流（done/error/stopped/unknown）保留 queued/blocked 等状态文案，但严禁用 nowMs 估算假时长。
      const canEstimateFromNow = workflowRunning && isActive;
      const rawQueuedAt = parseTimestampMs(entry?.queuedAt);
      const rawStartedAt = parseTimestampMs(entry?.startedAt);
      const rawDur = finiteOrNull(entry?.durationMs);
      const explicitDurationMs = rawDur !== null && rawDur >= 0 ? rawDur : null;

      let durationMs = explicitDurationMs;
      if (durationMs === null && canEstimateFromNow && rawStartedAt !== null) {
        durationMs = Math.max(0, safeNowMs - rawStartedAt);
      }

      // 防御逆序时间戳：queuedAt > startedAt 视作异常排队时间，丢弃等待区段以避免负数或倒置。
      let waitStartMs = null;
      let waitEndMs = null;
      let waitMs = 0;
      let waitKind = null;
      if (rawQueuedAt !== null && rawStartedAt !== null) {
        if (rawQueuedAt <= rawStartedAt) {
          waitStartMs = rawQueuedAt;
          waitEndMs = rawStartedAt;
          waitMs = rawStartedAt - rawQueuedAt;
          if (waitMs > 0) waitKind = 'queue';
        }
      } else if (rawQueuedAt !== null && rawStartedAt === null && canEstimateFromNow) {
        waitStartMs = rawQueuedAt;
        waitEndMs = Math.max(rawQueuedAt, safeNowMs);
        waitMs = waitEndMs - rawQueuedAt;
        if (waitMs > 0) waitKind = 'queue';
      }

      let runStartMs = null;
      let runEndMs = null;
      if (rawStartedAt !== null) {
        runStartMs = rawStartedAt;
        runEndMs = rawStartedAt + (durationMs ?? 0);
      }

      const rawLabel = entry?.label == null ? '' : String(entry.label).trim();
      const label = rawLabel || `助手 ${ai + 1}`;
      const statusLabel = STATE_LABELS[state] || STATE_LABELS.unknown;

      return {
        key: entry?.agentId ? `${g.key ?? phaseOrder}:${entry.agentId}` : `${g.key ?? phaseOrder}:i${ai}`,
        entry,
        label,
        state,
        statusLabel,
        isActive,
        waitStartMs,
        waitEndMs,
        waitMs,
        waitKind,
        runStartMs,
        runEndMs,
        durationMs,
        explicitQueuedAt: rawQueuedAt,
        hasTimeData: waitStartMs !== null || runStartMs !== null,
      };
    });

    const phaseStartCandidates = [];
    const phaseEndCandidates = [];
    for (const a of agents) {
      if (a.waitStartMs !== null) phaseStartCandidates.push(a.waitStartMs);
      if (a.runStartMs !== null) phaseStartCandidates.push(a.runStartMs);
      if (a.waitEndMs !== null) phaseEndCandidates.push(a.waitEndMs);
      if (a.runEndMs !== null) phaseEndCandidates.push(a.runEndMs);
    }

    return {
      key: g.key ?? `p${g.index ?? phaseOrder}`,
      index: finiteOrNull(g.index),
      title: g.title == null || String(g.title).trim() === '' ? `阶段 ${phaseOrder}` : String(g.title).trim(),
      phaseOrder,
      phaseStartMs: phaseStartCandidates.length ? Math.min(...phaseStartCandidates) : null,
      phaseEndMs: phaseEndCandidates.length ? Math.max(...phaseEndCandidates) : null,
      agents,
    };
  });

  // 第二遍：补齐阶段间依赖元数据与跨阶段依赖等待区间（仅在前置阶段有明确结束时刻且本助手无显式等待时推导）
  let prevPhaseWithTime = null;
  for (let i = 0; i < rawPhases.length; i++) {
    const phase = rawPhases[i];
    const prevPhase = i > 0 ? rawPhases[i - 1] : null;
    phase.prevPhaseKey = prevPhase ? prevPhase.key : null;
    phase.prevPhaseOrder = prevPhase ? prevPhase.phaseOrder : null;
    phase.prevPhaseIndex = prevPhase ? prevPhase.index : null;
    phase.prevPhaseTitle = prevPhase ? prevPhase.title : null;
    // 未分阶段（index === null）恒排末尾且无真实阶段依赖语义，不生成依赖标签或依赖等待区间。
    phase.dependsLabel = prevPhase && phase.index !== null
      ? `阶段 ${prevPhase.index ?? prevPhase.phaseOrder} → 阶段 ${phase.index}`
      : null;

    if (phase.index !== null && prevPhaseWithTime && prevPhaseWithTime.phaseEndMs !== null) {
      for (const a of phase.agents) {
        if (a.waitMs === 0 && a.waitStartMs === null && a.runStartMs !== null && a.runStartMs > prevPhaseWithTime.phaseEndMs) {
          a.waitStartMs = prevPhaseWithTime.phaseEndMs;
          a.waitEndMs = a.runStartMs;
          a.waitMs = a.runStartMs - prevPhaseWithTime.phaseEndMs;
          a.waitKind = 'dependency';
        }
      }
    }
    if (phase.index !== null && phase.phaseEndMs !== null) {
      prevPhaseWithTime = phase;
    }
  }

  // 汇总全工作流时间边界
  let originMs = Infinity;
  let endMs = -Infinity;
  let anyTimestamp = false;
  for (const phase of rawPhases) {
    for (const a of phase.agents) {
      for (const t of [a.waitStartMs, a.runStartMs]) {
        if (t !== null && Number.isFinite(t)) {
          anyTimestamp = true;
          if (t < originMs) originMs = t;
          if (t > endMs) endMs = t;
        }
      }
      for (const t of [a.waitEndMs, a.runEndMs]) {
        if (t !== null && Number.isFinite(t)) {
          anyTimestamp = true;
          if (t > endMs) endMs = t;
          if (t < originMs) originMs = t;
        }
      }
    }
  }

  const totalMs = anyTimestamp && Number.isFinite(originMs) && Number.isFinite(endMs)
    ? Math.max(0, endMs - originMs)
    : 0;
  const hasTimeline = anyTimestamp && totalMs > 0;
  const totalPhases = Math.max(1, rawPhases.length);

  const phases = rawPhases.map((phase) => {
    const doneCount = phase.agents.filter((a) => a.state === 'done' || a.state === 'cached').length;
    const seqBar = buildSequentialPct(phase.phaseOrder, totalPhases);
    const agents = phase.agents.map((a) => {
      let waitLeftPct = 0;
      let waitWidthPct = 0;
      let runLeftPct = 0;
      let runWidthPct = 0;
      let isSequentialPlaceholder = false;

      if (hasTimeline && a.hasTimeData) {
        if (a.waitStartMs !== null && a.waitEndMs !== null && a.waitMs > 0) {
          const wBar = normalizeBarPct(a.waitStartMs, a.waitEndMs, originMs, totalMs, MIN_WAIT_BAR_PCT);
          waitLeftPct = wBar.leftPct;
          waitWidthPct = wBar.widthPct;
        }
        if (a.runStartMs !== null) {
          const rBar = normalizeBarPct(a.runStartMs, a.runEndMs ?? a.runStartMs, originMs, totalMs, MIN_RUN_BAR_PCT);
          runLeftPct = rBar.leftPct;
          runWidthPct = rBar.widthPct;
        }
      } else {
        runLeftPct = seqBar.leftPct;
        runWidthPct = seqBar.widthPct;
        isSequentialPlaceholder = true;
      }

      const durationLabel = a.durationMs !== null ? formatDurationCompact(a.durationMs) : null;
      const waitLabel = a.waitMs >= 1000
        ? `等待 ${formatDurationCompact(a.waitMs)}`
        : (a.waitMs > 0 ? '等待 <1s' : null);

      return {
        key: a.key,
        entry: a.entry,
        label: a.label,
        state: a.state,
        statusLabel: a.statusLabel,
        durationMs: a.durationMs,
        durationLabel,
        waitMs: a.waitMs,
        waitKind: a.waitKind,
        waitLabel,
        waitLeftPct,
        waitWidthPct,
        runLeftPct,
        runWidthPct,
        isSequentialPlaceholder,
        openable: Boolean(a.entry?.agentId),
      };
    });

    return {
      key: phase.key,
      index: phase.index,
      title: phase.title,
      phaseOrder: phase.phaseOrder,
      prevPhaseKey: phase.prevPhaseKey,
      prevPhaseOrder: phase.prevPhaseOrder,
      prevPhaseIndex: phase.prevPhaseIndex,
      prevPhaseTitle: phase.prevPhaseTitle,
      dependsLabel: phase.dependsLabel,
      doneCount,
      totalCount: agents.length,
      agents,
    };
  });

  return {
    hasTimeline,
    originMs: hasTimeline ? originMs : null,
    endMs: hasTimeline ? endMs : null,
    totalMs: hasTimeline ? totalMs : 0,
    totalLabel: hasTimeline ? (formatDurationCompact(totalMs) || '0s') : null,
    ticks: hasTimeline ? buildTicks(totalMs) : [],
    fallbackNote: hasTimeline ? null : '无时间轴数据 · 按阶段顺序展示',
    phases,
  };
}

function resolveSubagentStatus(row, live) {
  if (row?.running === true) return 'running';
  const liveStatus = live && !live.hydrated ? live.status : null;
  if (liveStatus === 'error' || liveStatus === 'failed') return 'error';
  if (liveStatus === 'stopped' || liveStatus === 'killed') return 'stopped';
  if (liveStatus === 'done') return 'done';
  if (liveStatus === 'working' || liveStatus === 'starting') return 'running';
  if (row?.hasTranscript === true) return 'done';
  return 'unknown';
}

function formatClockOffset(ms, originMs) {
  const diff = Math.max(0, ms - originMs);
  return `+${formatDurationCompact(diff) || '0s'}`;
}

/**
 * 计算监控面板「子代理」区的时间线泳道模型。
 *
 * @param {Array} subRows buildAgentRows() 输出
 * @param {Object} [liveAgents={}] store.activeAgents 映射
 * @param {number} [nowMs=Date.now()] 当前毫秒时间戳（仅运行中条目用于估算结束时刻）
 */
export function buildSubagentTimelineModel(subRows, liveAgents = {}, nowMs = Date.now()) {
  const safeNowMs = parseTimestampMs(nowMs) ?? Date.now();
  const safeRows = Array.isArray(subRows) ? subRows.filter((r) => r && typeof r === 'object') : [];
  const liveMap = liveAgents && typeof liveAgents === 'object' ? liveAgents : {};

  const intermediate = safeRows.map((row, idx) => {
    const ownedLive = row.toolUseId
      ? resolveOwnedAgent(liveMap[row.toolUseId] || null, row.parentSessionId || null)
      : null;
    const live = ownedLive && !ownedLive.hydrated ? ownedLive : null;
    const status = resolveSubagentStatus(row, live);
    const running = status === 'running';
    const statusLabel = status === 'running' ? '运行中'
      : status === 'done' ? '完成'
        : status === 'error' ? '失败'
          : status === 'stopped' ? '已停止'
            : '历史';

    const rawStartedAt = parseTimestampMs(live?.startedAt) ?? parseTimestampMs(row.startedAt);
    const rawFinishedAt = parseTimestampMs(live?.finishedAt) ?? parseTimestampMs(row.finishedAt);
    const rawLastActivity = parseTimestampMs(row.lastActivity) ?? parseTimestampMs(live?.lastActivity);

    let startMs = null;
    let endMs = null;
    let pointMs = null;
    let durationMs = null;
    let isPoint = false;

    if (rawStartedAt !== null && rawFinishedAt !== null && rawFinishedAt >= rawStartedAt) {
      startMs = rawStartedAt;
      endMs = rawFinishedAt;
      durationMs = rawFinishedAt - rawStartedAt;
    } else if (rawStartedAt !== null && running) {
      startMs = rawStartedAt;
      endMs = Math.max(rawStartedAt, safeNowMs);
      durationMs = endMs - startMs;
    } else if (rawStartedAt !== null && rawLastActivity !== null && rawLastActivity >= rawStartedAt) {
      startMs = rawStartedAt;
      endMs = rawLastActivity;
      durationMs = rawLastActivity - rawStartedAt;
    } else if (rawLastActivity !== null) {
      pointMs = rawLastActivity;
      isPoint = true;
    } else if (rawStartedAt !== null) {
      pointMs = rawStartedAt;
      isPoint = true;
    }

    const label = row.agentType ? String(row.agentType) : '子代理';
    const description = row.description || row.prompt || '';

    return {
      key: row.key || row.toolUseId || `sub-${idx}`,
      row,
      label,
      description: String(description),
      toolUseId: row.toolUseId || null,
      running,
      status,
      statusLabel,
      startMs,
      endMs,
      pointMs,
      durationMs,
      isPoint,
      hasTime: startMs !== null || pointMs !== null,
    };
  });

  let originMs = Infinity;
  let endMs = -Infinity;
  let anyTime = false;
  for (const item of intermediate) {
    for (const t of [item.startMs, item.endMs, item.pointMs]) {
      if (t !== null && Number.isFinite(t)) {
        anyTime = true;
        if (t < originMs) originMs = t;
        if (t > endMs) endMs = t;
      }
    }
  }

  const totalMs = anyTime && Number.isFinite(originMs) && Number.isFinite(endMs)
    ? Math.max(0, endMs - originMs)
    : 0;
  const hasTimeline = anyTime && totalMs > 0;
  const count = Math.max(1, intermediate.length);

  const items = intermediate.map((item, idx) => {
    let leftPct = 0;
    let widthPct = 0;
    let isFallback = false;
    let timeLabel = '';
    const durationLabel = item.durationMs !== null ? formatDurationCompact(item.durationMs) : null;

    if (hasTimeline && item.hasTime) {
      if (item.isPoint && item.pointMs !== null) {
        const pBar = normalizeBarPct(item.pointMs, item.pointMs, originMs, totalMs, MIN_POINT_BAR_PCT);
        leftPct = pBar.leftPct;
        widthPct = pBar.widthPct;
        timeLabel = formatClockOffset(item.pointMs, originMs);
      } else if (item.startMs !== null) {
        const rBar = normalizeBarPct(item.startMs, item.endMs ?? item.startMs, originMs, totalMs, MIN_RUN_BAR_PCT);
        leftPct = rBar.leftPct;
        widthPct = rBar.widthPct;
        timeLabel = durationLabel || formatClockOffset(item.startMs, originMs);
      }
    } else {
      isFallback = true;
      const step = 100 / count;
      widthPct = Number(clamp(Math.max(step, MIN_SEQ_BAR_PCT), 0, 100).toFixed(2));
      leftPct = Number(clamp(Math.min(idx * step, 100 - widthPct), 0, 100).toFixed(2));
      timeLabel = durationLabel || `#${idx + 1}`;
    }

    return {
      key: item.key,
      row: item.row,
      label: item.label,
      description: item.description,
      toolUseId: item.toolUseId,
      running: item.running,
      status: item.status,
      statusLabel: item.statusLabel,
      startMs: item.startMs,
      endMs: item.endMs,
      pointMs: item.pointMs,
      durationMs: item.durationMs,
      durationLabel,
      timeLabel,
      leftPct,
      widthPct,
      isPoint: item.isPoint,
      isFallback,
    };
  });

  return {
    hasTimeline,
    originMs: hasTimeline ? originMs : null,
    endMs: hasTimeline ? endMs : null,
    totalMs: hasTimeline ? totalMs : 0,
    totalLabel: hasTimeline ? (formatDurationCompact(totalMs) || '0s') : null,
    ticks: hasTimeline ? buildTicks(totalMs) : [],
    fallbackNote: hasTimeline ? null : '无时间轴数据 · 按列表顺序展示',
    items,
  };
}
