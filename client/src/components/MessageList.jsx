// r244:主会话消息列表(MessageList)与它画的几类专用行从 App.jsx 原样搬出,主会话页面与子代理页面共用同一份。
// 纯搬移:组件体、回调与 memo 一字未改;不传 onRetryTurn / onRollback / onFork 时对应按钮不画(子代理页面就是这么用的)。
import React, { useMemo, useRef, useState } from 'react';
import { Shield, ShieldAlert } from './Icon.jsx';
import { isDontAskDenial, DONT_ASK_DENY_TEXT } from '../../../server/utils/cli-strings.js';
import { isInterruptMarker, INTERRUPT_NOTICE_TEXT } from '../utils/localNotice.js';
import { buildTurnUserAttachmentsMap } from '../utils/chatInlineMedia.js';
import { MessageBubble } from './MessageBubble.jsx';
import { TurnBubble, LiveHostContext } from './TurnBubble.jsx';
import { PeerMessageBubble } from './PeerMessageBubble.jsx';
import { ModelFallbackNotice } from './ModelFallbackNotice.jsx';

// Collapsed marker shown where the CLI compacted the conversation (/compact).
// The full summary lives in the JSONL; we deliberately don't render it.
// 压缩完成提示并入这一行(位于压缩发生处):/compact 的空结果不再作为本地助手消息追加到列表末尾——
// 本地条目没有历史孪生、总排在历史之后,压缩后继续对话会一直挡在最新消息下面。文本拆成两个相邻的行内
// span 只为兼容既有验收:最内层「上下文已压缩」保持原文(按整段文字数分隔线条数),整句为
// 「上下文已压缩，可继续对话。」(r281 移除勾选 emoji;innerText / textContent 在行内元素间不插空白)。
export function CompactDivider() {
  return (
    <div data-cgui="compact-divider" className="max-w-[var(--content-max)] mx-auto px-4 py-3 flex items-center gap-3">
      <div className="flex-1 h-px bg-canvas-deep/60" />
      <span className="text-[0.75rem] text-ink-faint font-body uppercase tracking-wider whitespace-nowrap"><span>上下文已压缩</span><span>，可继续对话。</span></span>
      <div className="flex-1 h-px bg-canvas-deep/60" />
    </div>
  );
}

// r30 起 goal 提示不再进消息流(两处 msg.type === 'goal' 都渲染 null),状态与
// r32 的「未达成 ×N」折叠次数一并由 composer 上方的常驻条 GoalBar 承担。原先的
// GoalNotice 组件已零引用,随本轮删除,免得"改了却看不见"。

// 自动拒绝的判定来源(SDK decision_reason_type)。该字段是【开放集】不是枚举,
// 未列出的取值不显示来源、只显示原因文本(降级而不是显示原始英文标识符)。
// subcommandResults:Bash 命令被拆成子命令逐条比对权限规则后拒绝(真机实测的取值)。
const DENIAL_SOURCE = {
  classifier: '自动档分类器',
  asyncAgent: '后台代理自动判定',
  mode: '当前权限档',
  rule: '权限规则',
  subcommandResults: '权限规则',
  hook: '执行前检查', // r225:原生三档的执行前检查(PreToolUse 进程内回调)拒绝,原因是中文
};

// 被自动拒绝的工具调用(auto 档分类器 / deny 规则 / dontAsk 档 / 后台代理自动判定)不弹
// 授权卡片,此前界面上只留下一条 is_error 的 tool_result,看不到拒绝原因。SDK 的
// system/permission_denied 带人话原因与判定来源,单独渲染成一行系统提示。
// r151a:来源是自动档审核时分两种说法(INTERFACE Y.3.4)—— blocked = 审核判定为拦;unavailable = 审核没给出
// 结论(不可用 / 超时 / 解析不出),明说"不是对安全性的判定"。其它来源(other)文案与改动前相同。
export function DenialNotice({ denial }) {
  const kind = denial.kind === 'blocked' || denial.kind === 'unavailable' ? denial.kind : 'other';
  const tool = denial.toolName || '工具调用';
  if (kind !== 'other') {
    const reason = denial.reason || '';
    return (
      <div data-testid="denial-notice" data-denial-kind={kind} className={kind === 'unavailable'
        // 审核没给结论时整行居中:这类提示是"环境问题"而不是工具调用的正文,居中最易读;
        // blocked(审核判定为拦)仍左对齐,保持与工具结果同列的阅读位置。
        ? 'max-w-[var(--content-max)] mx-auto px-4 py-1.5 flex items-start justify-center gap-2'
        : 'max-w-[var(--content-max)] mx-auto px-4 py-1.5 flex items-start gap-2'}>
        <Shield size={11} className="shrink-0 mt-0.5 text-ink-faint" />
        <div className={kind === 'unavailable' ? 'min-w-0 text-[0.75rem] font-body leading-snug text-center' : 'min-w-0 text-[0.75rem] font-body leading-snug'}>
          {kind === 'blocked'
            ? <><span className="text-ink-muted">已拒绝 {tool}（自动档审核）</span>{reason && <span className="text-ink-faint">：{reason}</span>}</>
            : <span className="text-ink-muted">未执行 {tool}：审核模型没有给出结论（{reason}）。这不是对该操作安全性的判定。</span>}
        </div>
      </div>
    );
  }
  const src = DENIAL_SOURCE[denial.reasonType] || '';
  // r225:原生「不打扰」档的拒绝原文是英文,换成中文原因,原文放悬停提示(模型收到的仍是原文)。
  const dontAsk = isDontAskDenial(denial.reasonType, denial.message);
  const shown = dontAsk ? DONT_ASK_DENY_TEXT : denial.message;
  return (
    <div data-testid="denial-notice" data-denial-kind="other" className="max-w-[var(--content-max)] mx-auto px-4 py-1.5 flex items-start gap-2">
      <Shield size={11} className="shrink-0 mt-0.5 text-ink-faint" />
      <div className="min-w-0 text-[0.75rem] font-body leading-snug">
        <span className="text-ink-muted">已拒绝 {tool}{src ? `（${src}）` : ''}</span>
        {shown && <span className="text-ink-faint" title={dontAsk ? denial.message : undefined}>：{shown}</span>}
      </div>
    </div>
  );
}

// r316: 自动模式续跑防死循环熔断提示条（SSE system/auto_denial_circuit_open）。
export function AutoDenialCircuitOpenNotice({ notice }) {
  const tool = notice?.toolName ? `（${notice.toolName}）` : '';
  return (
    <div
      data-testid="auto-denial-circuit-open"
      data-reason={notice?.reason || ''}
      className="max-w-[var(--content-max)] mx-auto px-4 py-2"
    >
      <div className="rounded-lg border cg-tone-warn px-3 py-2 flex items-start gap-2 text-[0.8125rem] font-body leading-snug">
        <ShieldAlert size={14} className="shrink-0 mt-0.5" />
        <div className="min-w-0">
          <span className="font-medium">自动续跑已暂停{tool}：</span>
          <span>{notice?.message || '自动续跑已触发防死循环熔断保护，请手动发送消息继续。'}</span>
        </div>
      </div>
    </div>
  );
}

// R10:CLI 的后台任务通知(harness 喂给模型的 <task-notification> 信封,task-id/status/
// summary)。它在转写里有两种落盘形态(普通 user 记录 / attachment queued_command),两种都
// **不是用户说的话** —— 旧行为一条被整条吞掉、另一条冒充"你 / 已并入"的气泡。这里统一渲染成
// 一行系统提示、给 data-message-id 便于对账,但不给回滚/分叉入口(它不是对话的一轮)。来源
// 不可确认时(见 session-reader 的 classifyTaskNotification)明确标出来,而不是把用户内容静默丢掉。
// R45:呈现改成与 skill 调用横幅(SkillCard)**同构**的两侧分隔线 + 居中标题,并**默认收起**
// —— 每来一条通知就铺一整块信封原文太占版面。收起态保留两行:标题(身份)+ 状态摘要(死活)。
// 点击展开看信封原文,一个字不删。折叠态用本地 useState,与 SkillCard 行为一致:切走会话再
// 回来是重新挂载 → 回到收起(不做持久化记忆)。
const AGENT_MSG_BOILERPLATE_RE = /^\[Subagent hand-back\](?:\s+The text below is the final report of a subagent this session delegated to\.?)?$/i;
const AGENT_MSG_PREFIX_RE = /^\[Subagent hand-back\]\s*/i;

function extractAgentMessageSummary(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return '';
  let inner = rawText.trim();
  if (inner.startsWith('<agent-message')) {
    const nextCh = inner['<agent-message'.length];
    if (nextCh === '>' || /\s/.test(nextCh || '')) {
      const openEnd = inner.indexOf('>', '<agent-message'.length);
      if (openEnd >= 0) inner = inner.slice(openEnd + 1);
    }
  }
  if (inner.endsWith('</agent-message>')) {
    inner = inner.slice(0, -'</agent-message>'.length);
  }
  const lines = inner.split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t || AGENT_MSG_BOILERPLATE_RE.test(t)) continue;
    const cleaned = t.replace(AGENT_MSG_PREFIX_RE, '').replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned.length > 140 ? `${cleaned.slice(0, 140)}…` : cleaned;
  }
  return '';
}

export function TaskNoticeRow({ notice }) {
  const [expanded, setExpanded] = useState(false);
  const isAgentMsg = notice.noticeKind === 'agent-message';
  const fromAgent = typeof notice.fromAgent === 'string' && notice.fromAgent.trim() ? notice.fromAgent.trim() : '';
  const shortFrom = fromAgent.length > 10 ? fromAgent.slice(0, 8) : fromAgent;
  // 收起态的一行摘要:子代理回报提取正文首个可读摘要句,其余任务通知取信封自报的 <summary>。
  const summary = isAgentMsg
    ? extractAgentMessageSummary(notice.text || '')
    : ((notice.text || '').match(/<summary>\s*([\s\S]*?)\s*<\/summary>/)?.[1].replace(/\s+/g, ' ').trim() || '');
  const statusText = isAgentMsg
    ? (summary || '点击查看回报详情')
    : ([notice.status, summary].filter(Boolean).join(' · ') || '查看详情');
  const titleHint = isAgentMsg
    ? (expanded ? '收起子代理回报详情' : '展开子代理回报详情')
    : (expanded ? '收起后台任务通知详情' : '展开后台任务通知详情');
  return (
    <div data-cgui="task-notice" data-testid="task-notice" data-notice-kind={isAgentMsg ? 'agent-message' : 'task-notification'} data-message-id={notice.uuid || undefined}
      className="max-w-[var(--content-max)] mx-auto px-4 py-1.5">
      {/* 居中横幅:两侧分隔线 + 标题 + 状态小字,与 SkillCard 同款结构。点击切换展开 */}
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded ? 'true' : 'false'}
        className="w-full flex items-center gap-3 py-1.5 text-left cursor-pointer"
        title={titleHint}
      >
        <span className="flex-1 h-px bg-canvas-deep/70" />
        <span className="flex flex-col items-center min-w-0 max-w-[70%] px-1">
          <span className="text-[length:var(--fs-ui)] font-semibold font-body leading-tight truncate max-w-full text-ink-muted flex items-center gap-1.5">
            <Shield size={14} className="shrink-0 text-ink-faint" />
            <span>{isAgentMsg ? '子代理回报' : '后台任务通知'}</span>
            {isAgentMsg && shortFrom && (
              <span className="font-mono font-normal text-[length:var(--fs-meta)] text-ink-faint" title={`from ${fromAgent}`}>
                from {shortFrom}
              </span>
            )}
            {!isAgentMsg && notice.confirmed === false && <span className="text-amber-600">来源未确认</span>}
          </span>
          <span className="text-[length:var(--fs-meta)] text-ink-faint font-body mt-0.5 flex items-center gap-1.5 min-w-0 max-w-full">
            <span className="truncate">{statusText}</span>
          </span>
        </span>
        <span className="flex-1 h-px bg-canvas-deep/70" />
      </button>
      {expanded && (
        <div className="border border-canvas-deep rounded-lg overflow-hidden bg-canvas animate-fade-in">
          <pre className="px-3 py-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[length:var(--fs-meta)] text-ink-muted bg-canvas-warm/40">{notice.text}</pre>
        </div>
      )}
    </div>
  );
}

// r246:命令行的打断标记(见 utils/localNotice.js isInterruptMarker)画成的一行灰色提示。没有按钮:它不是用户提问,
// 不能回退、分叉、复制。
function InterruptNotice() {
  return (
    <div data-cgui="interrupt-notice" className="max-w-[var(--content-max)] mx-auto px-4 py-1">
      <div className="text-[0.8125rem] text-ink-faint font-body">{INTERRUPT_NOTICE_TEXT}</div>
    </div>
  );
}

// AZ11/AZ2 性能根治:历史消息列表抽成 memo 子组件。流式只更新 chatMessages/
// streamingText(不动 messages),memo 命中 → 2万节点的历史列表在每个 token 不再
// 重渲染;点功能按钮使 SessionDetail 重渲时同样跳过(根治"流式时/点按钮全局卡、
// 分屏等 A 回复时 B 卡")。前提:传入回调必须引用稳定(见 stableRetry*/stableRollback)。
// r151w:hiddenSendIds = { [turn uuid]: Set<tool_use_id> } —— 同一个 tool_use_id 只让最早那一轮画发送行
// (历史夹具 + 直播落盘副本可能各带一份)。引用由渲染层 useMemo 稳定,不额外打穿本组件的 memo。
// r186:liveHostUuid / liveHostValue —— 重接时「正在跑的那一轮」的历史回合 uuid 与宿主值(见 utils/reattachLiveHost.js);
// 只给那一个 TurnBubble 包 LiveHostContext,其余回合不订阅、不重渲。平时都是 null。
// r244d:hideCost —— 子代理页面传 true,回合用量行只显示 token 与命中率、不显示金额(金额只在任务卡上);主会话不传,页面不变。
// r307:liveActiveUuid —— 重接时当前正在运行的助手回合 uuid(含聊天模式/末段正文/停止中/压缩中/带尾巴场景),
// 透传给对应 TurnBubble 的 isLiveTurn,用于隐藏未完成回合的中间态用量与重做按钮。
export const MessageList = React.memo(function MessageList({ messages, onRetryTurn, onRetryTool, onRollback, onFork, forkDisabled = false, onOpenSideBranch = null, onQuoteToParent = null, retryActiveUuid, hiddenSendIds = null, liveActiveUuid = null, liveHostUuid = null, liveHostValue = null, hideCost = false, isReadOnly = false }) {
  // r352 M14: 单趟 O(N) 预计算每回合用户附件路径集合（含主提问 + steered 并入），供 Read 内联媒体去重
  const turnUserAttachments = useMemo(() => buildTurnUserAttachmentsMap(messages), [messages]);
  // BK-6:此前每行内联 `(toolCall) => onRetryTool(msg, toolCall)` 每次渲染新建箭头
  // 函数 → TurnBubble(自身 React.memo)的 onRetryTool prop 身份每次变 → memo 失效,
  // retryActiveUuid 一变(进/出"重做"态)就整表 2万节点重渲。改为按 msg.uuid 记忆化:
  // 每个 uuid 复用同一个包装函数(缓存在 ref 的 Map),包装内部走 onRetryToolRef 读
  // 最新父回调 → 身份恒定且 deps 不含 messages(遵循 long-session-memo-stable-callbacks)。
  const onRetryToolRef = useRef(onRetryTool);
  onRetryToolRef.current = onRetryTool;
  const toolCbCacheRef = useRef(new Map());
  const getToolCb = (msg) => {
    const cache = toolCbCacheRef.current;
    let cb = cache.get(msg.uuid);
    if (!cb) {
      cb = (toolCall) => onRetryToolRef.current?.(msg, toolCall);
      cache.set(msg.uuid, cb);
    }
    return cb;
  };
  return messages.map((msg, i) => {
    const isLive = Boolean((liveActiveUuid && msg.uuid === liveActiveUuid) || (liveHostUuid && msg.uuid === liveHostUuid));
    return (
    <div
      key={msg.uuid || i}
      data-turn-uuid={msg.uuid}
      data-turn-role={msg.type}
      data-cgui="turn-item"
      className={!isLive ? 'chat-turn-block' : undefined}
    >
      {msg.type === 'compact'
        ? <CompactDivider />
        : msg.type === 'goal'
        ? null
        : msg.type === 'task-notice'
        ? <TaskNoticeRow notice={msg} />
        // r151b:跨会话消息(历史条目)—— 独立气泡,不是用户提问,没有回滚 / 分叉入口
        : msg.type === 'peer-message'
        ? <PeerMessageBubble message={msg} />
        : msg.type === 'denial'
        ? <DenialNotice denial={msg} />
        : msg.type === 'denial-circuit-open'
        ? <AutoDenialCircuitOpenNotice notice={msg} />
        : msg.type === 'model-fallback'
        ? <ModelFallbackNotice notice={msg} />
        // r246:命令行写进记录的打断标记(`[Request interrupted by user]` 等)不是用户提问,不走下面兜底的用户气泡
        // (那里会挂回退与分叉)。停止后的收尾刷新与读历史都经过这里,主会话与子代理页面共用。
        : isInterruptMarker(msg)
        ? <InterruptNotice />
        : msg.type === 'turn'
        // Provider 恒在(值平时为 null = 与默认值相同):承载开始 / 结束时只是值变,TurnBubble 不重挂。
        // r244d:调用方没传工具级重做回调(子代理页面)就不给回合传 onRetryTool —— 「重做此工具」按钮只看它真不真,
        // 恒传包装函数会让子代理页面多出一个点了没反应的按钮;主会话恒传,行为不变。
        ? (
          <LiveHostContext.Provider value={liveHostUuid && msg.uuid === liveHostUuid ? liveHostValue : null}>
            <TurnBubble turn={msg} onRetry={onRetryTurn} onRetryTool={onRetryTool ? getToolCb(msg) : undefined} onFork={onFork} forkDisabled={forkDisabled}
              onOpenSideBranch={onOpenSideBranch} onQuoteToParent={onQuoteToParent}
              retryActive={retryActiveUuid === msg.uuid}
              hiddenSendNotices={(hiddenSendIds && msg.uuid && hiddenSendIds.get(msg.uuid)) || null}
              isLiveTurn={Boolean(liveActiveUuid && msg.uuid === liveActiveUuid)}
              isLiveOrRecent={false}
              userAttachmentPaths={(msg.uuid && turnUserAttachments.byTurnUuid.get(msg.uuid)) || null}
              isReadOnly={isReadOnly}
              hideCost={hideCost} />
          </LiveHostContext.Provider>
        )
        : <MessageBubble message={{ ...msg, role: msg.type }}
            // R36:并入消息也能回退 —— 折叠形态在磁盘上是一条 attachment{queued_command}
            // 记录,它自带 uuid,trim 按任意记录 uuid 定位(真机核对:preview 报
            // compatible、切点就是这条记录本身),效果与普通人工消息逐字一致。
            // 分叉仍旧不开(它按"真·用户提问"找回合边界,attachment 不是提问)。
            onRollback={msg.type === 'user' ? onRollback : undefined}
            onFork={msg.type === 'user' && !msg.steered ? onFork : undefined}
            forkDisabled={forkDisabled} />}
    </div>
    );
  });
});
