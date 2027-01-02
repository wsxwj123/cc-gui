import React, { useContext } from 'react';

// r352 M1: 时间线内紧凑无外框单行模式上下文（避免逐一修改 7 张专用工具卡签名）
export const ToolTimelineVariantContext = React.createContext('card');

// r398 M3: 远程历史单工具全文按需展开上下文（主会话传当前 sessionId/projectHash，子代理传真实 agentSessionId/projectHash）
export const ToolPayloadContext = React.createContext({ sessionId: null, projectHash: null });

// r398 M3: 单卡片截断态按需加载/重试旁路上下文（未截断普通卡片恒为 null，零 DOM 变动）
export const ToolPayloadExpandContext = React.createContext(null);

// r158:展开后工具卡的统一骨架(设计稿 v8 ②)。
// 卡头 = [状态图标] [工具名小标签] [标题] [右侧信息];没有展开箭头(2026-11-07 用户要求),
// 整行可点、悬停有底色,开合靠 aria-expanded 表达。正文只在展开时挂载(大输出不常驻 DOM)。
// 受控组件:各卡自己持有 expanded 状态与默认值,这里只负责外形。
// status:run(没有结果)/ ok / err / stopped(被停止的合成结果)。
export function cardStatusOf(result, isError) {
  if (!result) return 'run';
  if (result.interrupted) return 'stopped';
  return (isError ?? result.isError) ? 'err' : 'ok';
}

export function ToolCardShell({
  toolName,
  label,
  status = 'ok',
  Icon,
  title,
  titleMono = false,
  titleHint,
  meta = null,
  expanded,
  onToggle,
  headExtra = null,
  variant = undefined,
  className = '',
  children,
}) {
  const ctxVariant = useContext(ToolTimelineVariantContext);
  const payloadCtx = useContext(ToolPayloadExpandContext);
  const resolvedVariant = variant ?? ctxVariant ?? 'card';
  const isTimeline = resolvedVariant === 'timeline';
  const handleToggle = () => {
    if (!expanded) {
      payloadCtx?.onExpand?.();
    } else {
      payloadCtx?.onCollapse?.();
    }
    onToggle?.();
  };
  return (
    <div
      className={`tc-card ${isTimeline ? 'tc-card-timeline' : 'animate-fade-up'} ${className}`}
      data-tool-card=""
      data-tool-variant={resolvedVariant}
      data-tool-name={toolName || ''}
      data-status={status}
    >
      <button
        type="button"
        className="tc-head"
        data-tool-card-head=""
        aria-expanded={expanded ? 'true' : 'false'}
        onClick={handleToggle}
      >
        <span className="tc-icon" data-tool-card-icon="">
          {status === 'run'
            ? <span className="mini-spin" aria-hidden="true" />
            : (Icon ? <Icon size={isTimeline ? 14 : 14} /> : null)}
        </span>
        <span className="tc-name" data-tool-card-name="">{label ?? toolName}</span>
        <span
          className={`tc-title ${titleMono ? 'tc-mono' : ''}`}
          data-tool-card-title=""
          title={titleHint ?? (typeof title === 'string' ? title : undefined)}
        >
          {title}
        </span>
        {headExtra}
        <span className="tc-meta" data-tool-card-meta="">{meta}</span>
        {/* 出错只靠红边与图标色区分,读屏用户收起态听不出来:补一句视觉隐藏的「出错」。
            不放进带 data-tool-card-* 钩子的元素(它们的文字被别处读取) */}
        {status === 'err' && <span className="sr-only">出错</span>}
      </button>
      {expanded && (
        <div className="tc-body" data-tool-card-body="">
          {payloadCtx?.loading && (
            <div
              data-testid="tool-payload-loading"
              className="mb-2 flex items-center gap-1.5 text-[length:var(--fs-meta)] leading-[1.3] text-ink-muted font-body"
            >
              <span className="mini-spin" aria-hidden="true" />
              <span>正在加载完整内容…</span>
            </div>
          )}
          {!payloadCtx?.loading && payloadCtx?.error && (
            <div
              data-testid="tool-payload-error"
              className="mb-2 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border border-error/30 bg-error-subtle text-[length:var(--fs-meta)] leading-[1.3] text-error font-body"
            >
              <span className="min-w-0 truncate">{payloadCtx.error}</span>
              <button
                type="button"
                data-testid="tool-payload-retry"
                onClick={(e) => {
                  e.stopPropagation();
                  payloadCtx.onRetry?.();
                }}
                className="shrink-0 px-2 py-0.5 rounded border border-error/40 bg-canvas text-error hover:bg-error/10 transition-colors cursor-pointer"
              >
                重试
              </button>
            </div>
          )}
          {!payloadCtx?.loading && !payloadCtx?.error && payloadCtx?.resultTruncated && payloadCtx?.omittedImages > 0 && (
            <div
              data-testid="tool-payload-omitted-images"
              className="mb-2 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border border-canvas-deep bg-canvas-warm/60 text-[length:var(--fs-meta)] leading-[1.3] text-ink-muted font-body"
            >
              <span>含 {payloadCtx.omittedImages} 张图片，点击展开加载完整内容</span>
              <button
                type="button"
                data-testid="tool-payload-load-images"
                onClick={(e) => {
                  e.stopPropagation();
                  payloadCtx.onRetry?.();
                }}
                className="shrink-0 px-2 py-0.5 rounded border border-canvas-deep bg-canvas text-ink hover:bg-canvas-warm transition-colors cursor-pointer"
              >
                加载图片
              </button>
            </div>
          )}
          {children}
        </div>
      )}
    </div>
  );
}
