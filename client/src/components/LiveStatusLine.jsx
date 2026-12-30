import { LoadingMark, ElapsedTime, LIVE_INDICATOR_PX } from './LoadingBits.jsx';
import { useStreamProgressStore } from '../stores/streamProgressStore.js';

// r154:生成中的底部状态行(主会话流式行、连接 / 压缩占位、子代理视图三处共用)。
// 版式固定为 指示器 · 用时 · 分隔点 · 状态词;label = liveStatusLabel 的返回 { phase, verb, object }。
// 颜色全取主题变量;流光只挂在状态词上,且只有生成中这一行挂(回合结束整行卸载)。
export function LiveStatusLine({ label, startedAt, sessionId = null, className = '' }) {
  const phase = label?.phase || 'thinking';
  const verb = label?.verb || '';
  const object = label?.object || '';
  const usageText = phase === 'tool' && typeof label?.usageText === 'string' ? label.usageText : '';
  const thinkingHint = useStreamProgressStore((s) => (sessionId ? (s.thinkingHintBySid[sessionId] || '') : ''));
  // r159:随机加载动画的重抽依据 —— 思考阶段恒为 thinking;工具阶段按工具标题区分每次调用;其它阶段 = phase
  const rollKey = phase === 'thinking' ? 'thinking' : phase === 'tool' ? `tool:${object}` : phase;
  return (
    <div
      data-live-line=""
      data-live-phase={phase}
      {...(phase === 'stopping' ? { role: 'status' } : {})}
      className={`flex items-center gap-2 min-w-0 text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-normal font-body ${className}`}
    >
      <span className="shrink-0 inline-flex items-center text-accent">
        <LoadingMark size={LIVE_INDICATOR_PX} phase={phase} rollKey={rollKey} rollScope={startedAt || null} markProps={{ 'data-live-indicator': '' }} />
      </span>
      <span data-live-elapsed="" className="shrink-0 inline-flex">
        <ElapsedTime startedAt={startedAt} />
      </span>
      <span data-live-sep="" aria-hidden="true" className="shrink-0 text-ink-faint">·</span>
      {/* textContent 必须恰为 verb、object 或 verb + 分隔 + object,不带省略号。
          工具阶段 verb 为空、标题在 object 里 → 不渲染空 verb 节点,文字没有任何前导空格。
          思考阶段是「思考 · 一行预览」,其余 verb + object(回落短语)仍用一个空格。 */}
      <span data-live-text="" className="live-shine min-w-0 truncate text-ink-soft">
        {verb ? <span data-live-verb="">{verb}</span> : null}
        {verb && object ? (phase === 'thinking' ? ' · ' : ' ') : null}
        {object ? <span data-live-object="" className="text-ink">{object}</span> : null}
      </span>
      {phase === 'thinking' && thinkingHint && (
        <span
          data-live-thinking-tokens=""
          title="当前思考块的实时近似估算，非计费精确值"
          className="shrink-0 px-1.5 py-px rounded border border-canvas-deep bg-canvas-warm/70 text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint tabular-nums"
        >
          {thinkingHint}
        </span>
      )}
      {usageText && (
        <span
          data-live-task-usage=""
          className="shrink-0 px-1.5 py-px rounded border border-canvas-deep bg-canvas-warm/70 text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint tabular-nums"
        >
          {usageText}
        </span>
      )}
    </div>
  );
}
