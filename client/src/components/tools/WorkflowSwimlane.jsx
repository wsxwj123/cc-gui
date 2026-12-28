import React, { useMemo, useState } from 'react';
import { ArrowRight, Loader2 } from '../Icon.jsx';
import { buildSubagentTimelineModel, buildWorkflowSwimlaneModel } from '../../utils/workflowSwimlane.js';
import { phaseRowQuota } from '../../utils/workflowView.js';

// 状态到项目既有语义 CSS 变量 / Tailwind 语义类的映射（明暗双主题与皮肤均可读，零未登记 data-cgui）。
const BAR_CLASS_BY_STATE = {
  running: 'bg-accent border border-accent',
  done: 'bg-success border border-success',
  cached: 'bg-ink-faint border border-ink-faint',
  error: 'bg-error border border-error',
  blocked: 'bg-warning border border-warning',
  skipped: 'bg-ink-faint/70 border border-canvas-deep',
  stopped: 'bg-ink-muted border border-ink-muted',
  queued: 'bg-canvas-deep border border-dashed border-ink-faint',
  unknown: 'bg-ink-faint/50 border border-canvas-deep',
};

const TEXT_CLASS_BY_STATE = {
  running: 'text-accent',
  done: 'text-success',
  cached: 'text-ink-muted',
  error: 'text-error',
  blocked: 'text-warning',
  skipped: 'text-ink-muted',
  stopped: 'text-ink-muted',
  queued: 'text-ink-faint',
  unknown: 'text-ink-faint',
};

function clip(v, max = 160) {
  const s = v == null ? '' : String(v);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function TimelineRuler({ hasTimeline, ticks, fallbackNote, compact = false }) {
  if (!hasTimeline) {
    return (
      <div className="flex items-center justify-between gap-2 text-[0.75rem] font-body text-ink-faint px-2 py-1 rounded bg-canvas-warm/70 border border-canvas-deep min-w-0">
        <span className="truncate min-w-0">{fallbackNote}</span>
      </div>
    );
  }
  const [startTick, midTick, endTick] = ticks;
  return (
    <div className={`flex items-center justify-between gap-2 text-[0.6875rem] font-mono tabular-nums text-ink-faint min-w-0 ${compact ? 'px-0.5' : 'px-1'}`}>
      <span className="shrink-0">{startTick?.label ?? '0s'}</span>
      <span className="truncate">{midTick?.label ?? ''}</span>
      <span className="shrink-0">{endTick?.label ?? ''}</span>
    </div>
  );
}

function SwimlaneLegend({ compact = false, variant = 'workflow' }) {
  return (
    <div className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[0.6875rem] font-body text-ink-faint min-w-0 ${compact ? 'px-0.5' : 'px-1'}`}>
      {variant === 'workflow' && (
        <span className="inline-flex items-center gap-1 shrink-0">
          <span className="inline-block w-2.5 h-1.5 rounded-xs border border-dashed border-ink-faint bg-canvas-deep" />
          等待
        </span>
      )}
      <span className="inline-flex items-center gap-1 shrink-0">
        <span className="inline-block w-2.5 h-1.5 rounded-xs bg-accent" />
        {variant === 'workflow' ? '执行' : '运行中'}
      </span>
      <span className="inline-flex items-center gap-1 shrink-0">
        <span className="inline-block w-2.5 h-1.5 rounded-xs bg-success" />
        完成
      </span>
      <span className="inline-flex items-center gap-1 shrink-0">
        <span className="inline-block w-2.5 h-1.5 rounded-xs bg-error" />
        失败
      </span>
      <span className="inline-flex items-center gap-1 shrink-0">
        <span className="inline-block w-2.5 h-1.5 rounded-xs bg-ink-muted" />
        已停止
      </span>
      {variant === 'workflow' && (
        <span className="inline-flex items-center gap-1 shrink-0">
          <span className="inline-block w-2.5 h-1.5 rounded-xs bg-warning" />
          已拦截
        </span>
      )}
    </div>
  );
}

/**
 * 工作流卡片泳道视图：支持 compact（监控面板窄宽）与标准聊天卡片两种模式。
 * 当传入 onOpenAgent 且助手具备 agentId 时，泳道行渲染为真实 <button type="button">。
 */
export function WorkflowSwimlane({ groups, effStatus, compact = false, onOpenAgent = null }) {
  const [showAll, setShowAll] = useState(() => new Set());
  const model = useMemo(
    () => buildWorkflowSwimlaneModel(groups, effStatus),
    [groups, effStatus],
  );
  const quota = phaseRowQuota(model.phases.length);
  const pad = compact ? 'px-2 py-2' : 'px-3 py-2.5';

  if (model.phases.length === 0) {
    return (
      <div className={`${pad} text-[0.75rem] text-ink-faint font-body`}>
        暂无可展示的阶段泳道
      </div>
    );
  }

  return (
    <div className={`${pad} space-y-2 bg-canvas min-w-0 overflow-hidden`}>
      <div className="space-y-1 min-w-0">
        <TimelineRuler
          hasTimeline={model.hasTimeline}
          ticks={model.ticks}
          fallbackNote={model.fallbackNote}
          compact={compact}
        />
        <SwimlaneLegend compact={compact} />
      </div>

      <div className="space-y-2 min-w-0">
        {model.phases.map((phase) => {
          const safePhaseTitle = clip(phase.title, 160);
          const full = showAll.has(phase.key);
          const shownAgents = full ? phase.agents : phase.agents.slice(0, quota);
          return (
            <div key={phase.key} className="min-w-0 space-y-1">
              {phase.dependsLabel && (
                <div className="flex items-center gap-1 text-[0.6875rem] font-body text-ink-faint px-1 min-w-0">
                  <ArrowRight size={9} className="shrink-0 text-ink-faint" />
                  <span className="truncate min-w-0">依赖前置阶段 · {phase.dependsLabel}</span>
                </div>
              )}

              <div className="border border-canvas-deep rounded-md bg-canvas-warm/40 overflow-hidden min-w-0">
                <div className="flex items-center justify-between gap-2 px-2 py-1 border-b border-canvas-deep bg-canvas-warm/80 min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="shrink-0 font-mono text-[0.6875rem] text-ink-faint tabular-nums">
                      {phase.index == null ? '·' : `P${phase.index}`}
                    </span>
                    <span className="text-[0.75rem] font-body text-ink truncate min-w-0" title={safePhaseTitle}>
                      {clip(phase.title, 80)}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-[0.6875rem] text-ink-faint tabular-nums">
                    {phase.doneCount}/{phase.totalCount}
                  </span>
                </div>

                {phase.agents.length === 0 ? (
                  <div className="px-2 py-1.5 text-[0.75rem] text-ink-faint font-body">
                    该阶段尚未派出助手
                  </div>
                ) : (
                  <div className="divide-y divide-canvas-deep/60 min-w-0">
                    {shownAgents.map((item) => {
                      const clickable = item.openable && typeof onOpenAgent === 'function';
                      const barCls = BAR_CLASS_BY_STATE[item.state] || BAR_CLASS_BY_STATE.unknown;
                      const textCls = TEXT_CLASS_BY_STATE[item.state] || TEXT_CLASS_BY_STATE.unknown;
                      const safeLabel = clip(item.label, 160);
                      const summaryParts = [
                        safeLabel,
                        item.statusLabel,
                        item.waitLabel,
                        item.durationLabel,
                      ].filter(Boolean);
                      const metaRight = [
                        item.durationLabel,
                        item.waitLabel,
                      ].filter(Boolean).join(' · ') || item.statusLabel;

                      const track = (
                        <div className="relative h-3.5 w-full rounded bg-canvas border border-canvas-deep/70 overflow-hidden min-w-0">
                          {item.waitWidthPct > 0 && (
                            <span
                              aria-hidden="true"
                              className="absolute top-0.5 bottom-0.5 rounded-xs border border-dashed border-ink-faint/80 bg-canvas-deep/80"
                              style={{ left: `${item.waitLeftPct}%`, width: `${item.waitWidthPct}%` }}
                              title={item.waitLabel || '排队等待'}
                            />
                          )}
                          {item.runWidthPct > 0 && (
                            <span
                              aria-hidden="true"
                              className={`absolute top-0.5 bottom-0.5 rounded-xs ${item.isSequentialPlaceholder ? 'opacity-65' : ''} ${barCls}`}
                              style={{ left: `${item.runLeftPct}%`, width: `${item.runWidthPct}%` }}
                              title={summaryParts.join(' · ')}
                            />
                          )}
                        </div>
                      );

                      const body = compact ? (
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {item.state === 'running' && (
                              <Loader2 size={9} className="shrink-0 text-accent animate-spin" />
                            )}
                            <span className="flex-1 min-w-0 truncate text-[0.75rem] font-body text-ink">
                              {clip(item.label, 80)}
                            </span>
                            <span className={`shrink-0 text-[0.6875rem] font-body ${textCls}`}>
                              {item.statusLabel}
                            </span>
                          </div>
                          {track}
                          <div className="flex items-center justify-between gap-2 text-[0.6875rem] font-mono tabular-nums text-ink-faint min-w-0">
                            <span className="truncate min-w-0">{item.waitLabel || ' '}</span>
                            <span className="shrink-0">{item.durationLabel || '—'}</span>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2 min-w-0">
                          <div className="w-[7.5rem] shrink-0 min-w-0 flex items-center gap-1.5">
                            {item.state === 'running' && (
                              <Loader2 size={9} className="shrink-0 text-accent animate-spin" />
                            )}
                            <span className="truncate text-[0.75rem] font-body text-ink min-w-0" title={safeLabel}>
                              {clip(item.label, 80)}
                            </span>
                          </div>
                          <div className="flex-1 min-w-0">{track}</div>
                          <div className="w-[7.75rem] shrink-0 min-w-0 flex items-center justify-end gap-1.5 text-[0.75rem] font-mono tabular-nums">
                            <span className="truncate text-ink-faint min-w-0" title={metaRight}>
                              {item.durationLabel || ''}
                              {item.durationLabel && item.waitLabel ? ' · ' : ''}
                              {item.waitLabel || ''}
                            </span>
                            <span className={`shrink-0 font-body ${textCls}`}>
                              {item.statusLabel}
                            </span>
                          </div>
                        </div>
                      );

                      const rowClass = `block w-full text-left px-2 py-1.5 min-w-0 overflow-hidden transition-colors ${
                        clickable ? 'cursor-pointer hover:bg-canvas-warm focus:outline-none focus-visible:ring-1 focus-visible:ring-accent' : ''
                      }`;

                      if (clickable) {
                        return (
                          <button
                            key={item.key}
                            type="button"
                            onClick={() => onOpenAgent(item.entry)}
                            title={`${summaryParts.join(' · ')}\n点击查看该助手的完整对话`}
                            aria-label={`查看助手 ${summaryParts.join(' ')}`}
                            className={rowClass}
                          >
                            {body}
                          </button>
                        );
                      }
                      return (
                        <div
                          key={item.key}
                          title={summaryParts.join(' · ')}
                          className={rowClass}
                        >
                          {body}
                        </div>
                      );
                    })}
                    {!full && phase.agents.length > quota && (
                      <button
                        type="button"
                        onClick={() => setShowAll((p) => new Set(p).add(phase.key))}
                        className="w-full px-2 py-1 text-left text-[0.75rem] text-ink-faint hover:text-ink-muted font-body cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                      >
                        显示全部 ({phase.agents.length})
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 监控面板「子代理」区的时间线泳道视图（窄宽 280px 安全，绝不横向溢出）。
 * 每条泳道渲染为真实 <button type="button">，一键点击复用 openAgentRow(row)。
 */
export function SubagentMonitorTimeline({ subRows, liveAgents = {}, openingKey = null, onOpenRow = null }) {
  const model = useMemo(
    () => buildSubagentTimelineModel(subRows, liveAgents),
    [subRows, liveAgents],
  );

  if (model.items.length === 0) {
    return (
      <div className="text-[0.75rem] text-ink-faint font-body py-2 text-center bg-canvas-warm border border-canvas-deep rounded-lg">
        暂无子代理记录
      </div>
    );
  }

  return (
    <div className="space-y-1.5 min-w-0 w-full max-w-full overflow-hidden">
      <div className="space-y-1 min-w-0">
        <TimelineRuler
          hasTimeline={model.hasTimeline}
          ticks={model.ticks}
          fallbackNote={model.fallbackNote}
          compact
        />
        <SwimlaneLegend compact variant="subagent" />
      </div>

      <div className="space-y-1.5 min-w-0 w-full overflow-hidden">
        {model.items.map((item) => {
          const disabled = !onOpenRow || openingKey === item.key;
          const barCls = item.status === 'running'
            ? 'bg-accent border border-accent'
            : item.status === 'error'
              ? 'bg-error border border-error'
              : item.status === 'stopped'
                ? 'bg-ink-muted border border-ink-muted'
                : item.status === 'done'
                  ? 'bg-success border border-success'
                  : 'bg-ink-faint border border-ink-faint';
          const badgeCls = item.status === 'running'
            ? 'text-accent'
            : item.status === 'error'
              ? 'text-error'
              : item.status === 'done'
                ? 'text-success'
                : 'text-ink-muted';
          const dotCls = item.status === 'error'
            ? 'bg-error'
            : item.status === 'done'
              ? 'bg-success'
              : item.status === 'stopped'
                ? 'bg-ink-muted'
                : 'bg-ink-faint';
          const safeLabel = clip(item.label, 160);
          const safeDesc = clip(item.description, 160);
          const desc = clip(item.description, 120);
          const ariaParts = [safeLabel, safeDesc, item.statusLabel, item.timeLabel].filter(Boolean);

          return (
            <button
              key={item.key}
              type="button"
              disabled={disabled}
              onClick={() => onOpenRow?.(item.row)}
              title={`${ariaParts.join(' · ')}\n点击查看子代理详情`}
              aria-label={ariaParts.join(' ')}
              className="block w-full max-w-full min-w-0 overflow-hidden text-left bg-canvas-warm hover:bg-canvas-deep/50 disabled:opacity-60 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-1 focus-visible:ring-accent border border-canvas-deep rounded-lg px-2 py-1.5 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {openingKey === item.key || item.status === 'running' ? (
                  <Loader2 size={9} className="shrink-0 text-accent animate-spin" />
                ) : (
                  <span className={`shrink-0 w-1.5 h-1.5 rounded-full ${dotCls}`} />
                )}
                <span className="flex-1 min-w-0 truncate text-[0.75rem] font-mono text-ink">
                  {clip(item.label, 80)}
                </span>
                <span className={`shrink-0 text-[0.6875rem] font-body ${badgeCls}`}>
                  {item.statusLabel}
                </span>
              </div>

              {desc && (
                <div className="text-[0.75rem] text-ink-muted font-body truncate min-w-0 mt-0.5">
                  {desc}
                </div>
              )}

              <div className="flex items-center gap-1.5 mt-1 min-w-0">
                <div className="relative flex-1 min-w-0 h-2.5 rounded bg-canvas border border-canvas-deep/70 overflow-hidden">
                  <span
                    aria-hidden="true"
                    className={`absolute top-0.5 bottom-0.5 rounded-xs ${item.isFallback ? 'opacity-65' : ''} ${barCls}`}
                    style={{ left: `${item.leftPct}%`, width: `${item.widthPct}%` }}
                  />
                </div>
                <span className="shrink-0 text-[0.6875rem] font-mono tabular-nums text-ink-faint">
                  {item.timeLabel}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
