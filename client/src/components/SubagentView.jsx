import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ChevronDown, GitBranch, Loader2, Send, Square, X } from './Icon.jsx';
import { TopbarSessionSlotContext } from '../utils/topbarSlot.js';
import { useStore, resolvePermissionModeFor } from '../stores/sessionStore.js';
import { GenuiActionProvider } from '../genui/host/action-context.jsx';
import { MessageList } from './MessageList.jsx';
import { MediaSessionIdContext, SubagentStreamKeyContext } from './ChatInlineMedia.jsx';
import { TurnStateSessionContext } from './TurnBubble.jsx';
import { ToolPayloadContext } from './tools/ToolCardShell.jsx';
import { TodoPanel } from './TodoPanel.jsx';
import { rebuildTodosFromTaskCalls } from '../utils/todos.js';
import { PermissionPrompt } from './PermissionPrompt.jsx';
import { LiveStatusLine } from './LiveStatusLine.jsx';
import { liveStatusLabel, isLiveLineHostedByGroup } from '../utils/liveStatus.js';
import { tailBlockInfo, latestToolTitles, settleLiveWorkGroupBucket } from '../utils/streamStatus.js';
import { stopNoOwnerNotice } from './tools/TaskCard.jsx';
import { resolveOwnedAgent } from '../utils/agentOwner.js';
import {
  AGENT_TERMINAL_STATUSES, agentTerminalAuthoritative, agentSourceState, taskRunEvidence,
  agentModelLabel, agentDisplayMessages, fetchAgentHistory, endedHistoryReplacesLive,
  sanitizeUserFollowupText, subagentDraftKey, CONTROLLED_PROMPT_MAX_CHARS,
} from '../utils/agentView.js';
import { modelRefusalText } from '../utils/modelFallback.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { advanceScrollTransaction, beginScrollTransaction, keyRequestsReading, shouldPauseAutoScroll } from '../utils/scroll.js';

const EMPTY_BLOCKS = [];

// 上下文占用简写(与主会话徽章同口径:k 计)。
function fmtTok(n) {
  if (!n || n <= 0) return null;
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

// r154 / ui-live-line-v2:子代理底部状态行的状态词。toolCalls 里最后一个没有 result 的 = 正在跑的工具;
// 否则看 blocks 最后一块的类型(text → 正在输出,thinking → 思考 + 预览,tool → 空窗期),
// 与主会话共用同一个 liveStatusLabel / tailBlockInfo,不另写分支。
function subagentLiveLabel(agent, blocks) {
  const toolCalls = Array.isArray(agent?.toolCalls) ? agent.toolCalls : [];
  const pendingTool = [...toolCalls].reverse().find((tc) => tc && !tc.result) || null;
  const { lastType, lastThinkingText } = tailBlockInfo(blocks);
  // 与主会话同一份「入参未到 → 沿用折叠行标题」逻辑。
  const pendingTitle = latestToolTitles(toolCalls).liveTitle;
  return liveStatusLabel({ pendingTool, pendingTitle, lastType, lastThinkingText });
}

// #9/O4 子代理会话窗口:标题处「母会话标题 / 子代理名」层级面包屑,点母会话标题返回。
// r244:消息区与主会话页面是同一个 MessageList(头像、时间、复制、用量行、续派消息、聊天模式折叠都与主会话一致),
// 不传重做 / 回滚 / 分叉回调,对应按钮不画。数据 = 读过的转写消息(historyMessages)+ 流式块现拼的一个回合
// (utils/agentView.js 的 agentDisplayMessages);底部另有它自己的待办条。
export function SubagentView({ agentId, paneId, tabIndex = 0, active = null, parentTitle, parentSessionId = null, useTopbarPortal = false, onAutoContinue = null, onBack }) {
  // r388: 未显式传 active 时自行订阅焦点窗格，宿主 SessionDetail 不再因切换聚焦整棵重渲。
  const focusedByStore = useStore((s) => (active === null ? (s.activeTabIndex || 0) === tabIndex : false));
  const isActive = active === null ? focusedByStore : active;
  const topbarSlotEl = useContext(TopbarSessionSlotContext);
  // 与 TaskCard 同一归属判定:activeAgents 按 tool_use.id 全局唯一,分支(fork)会话
  // 复制出的卡片撞源会话的 id —— 不校验就会在分支窗格里渲染【源会话正在流的实时内容】,
  // 停止键也会停到源会话。归属不符时按"数据不可用"处理(走下面的 !agent 早退)。
  const agent = resolveOwnedAgent(useStore((s) => s.activeAgents[agentId]), parentSessionId);
  const showChatAvatar = useStore((s) => s.showChatAvatar);
  const isDedicatedSplit = useStore((s) => Boolean((s.paneCount || 1) > 1 && paneId && s.subagentSplitPaneIds?.[paneId]));
  // hooks 必须在下面的早退 return 之前(rules-of-hooks)。
  const scrollRef = useRef(null);
  const followBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const scrollTransactionRef = useRef(null);
  const [atBottom, setAtBottom] = useState(true);
  // 兜底:store 拿不到具体名/model 时(provider 不发子代理流),从 server 提取的
  // sessions.subagents 按 toolUseId(= agentId)对回 agentType / model / 上下文占用 / cwd。
  const sessionsList = useStore((s) => s.sessions);
  let metaAgent;
  let metaSess = null;
  for (const sess of (Array.isArray(sessionsList) ? sessionsList : [])) {
    // 工作流内层助手的 store 键是 'agent-<agentId>'(= server 侧那条子代理的 sessionId),
    // 不是 tool_use_id —— 只按 toolUseId 对,内层助手就永远拿不到 agentType/model/占用。
    metaAgent = sess?.subagents?.find?.((a) => a.toolUseId === agentId || a.sessionId === agentId);
    if (metaAgent) { metaSess = sess; break; }
  }

  // 与 TaskCard 同一优先级:命名实例名(teammateName,未被 subagent_type 抢占的那份)
  // 优先于泛化类型名,否则命名队友在这里也显示成 general-purpose。
  const rawName = agent?.teammateName || agent?.name || null;
  const isGeneric = !rawName || rawName === 'Task' || rawName === 'Agent';
  const name = (isGeneric && metaAgent?.agentType) ? metaAgent.agentType : (rawName || '子代理');
  const agentModel = agentModelLabel(agent, metaAgent); // r200:换过模型时「原 → 新」
  const description = agent?.description || '';
  const blocks = agent?.blocks || EMPTY_BLOCKS;
  const status = agent?.status || 'working';
  const nonTerminal = !AGENT_TERMINAL_STATUSES.has(status);
  // R12 来源:实时 = 源还在跑,历史 = 只剩历史。证据说结束 → 历史;条目终态可信 → 立即历史
  // (R183b-5/R244-1);其余按条目自身非终态判定、证据说在跑时保持实时。
  // 刻意不用"有没有历史响应"当判据 —— 迟到的历史响应不得把在跑的源说成已完成。
  const parentMessages = useStore((s) => (
    parentSessionId && s.paneMessagesSid?.[tabIndex] === parentSessionId ? s.paneMessages?.[tabIndex] : null
  ));
  const evidence = useMemo(() => taskRunEvidence(parentMessages, agentId), [parentMessages, agentId]);
  // 判据集中在 utils/agentView.js。停止按钮 = running:
  // 证据说结束(含分支复制品里复制的源代理终态通知)或条目终态可信就摘掉,不拿可能过期的索引去否证。
  // 终态是否可信由 agentView.js 的 agentTerminalAuthoritative 判定(显式 terminalAuthoritative 标记/
  // 乐观停止/gone/taskManaged 非 level);水合 done 与兜底终态不可信,仍由证据纠正。
  const terminalAuthoritative = agentTerminalAuthoritative(agent, nonTerminal);
  // R244-1/R183b-5:水合终态的历史条目一旦被母会话运行证据证实仍在跑(例如刷新后从监控面板打开仍在跑的后台子代理),
  // 记下 hydratedInFlight;之后权威通知/强制停止/单卡停止才允许收尾改写它。历史已完成/失败的条目不标记、不被改写。
  useEffect(() => {
    if (agent && agent.hydrated && !terminalAuthoritative && evidence === 'running' && !agent.hydratedInFlight) {
      useStore.getState().upsertAgent(agentId, { hydratedInFlight: true });
    }
  }, [agent, agentId, terminalAuthoritative, evidence]);
  const { running, label: sourceLabel } = agentSourceState({ evidence, nonTerminal, terminalAuthoritative });
  const canStop = running;
  const working = running;
  // r244:与主会话同形的消息列表;待办条与主会话同一个重建函数,输入只来自这个子代理自己的回合。
  const displayMessages = useMemo(() => agentDisplayMessages(agent, { running: working }), [agent, working]);
  const todos = useMemo(() => {
    const flat = [];
    for (const m of displayMessages) { if (m?.type === 'turn' && Array.isArray(m.toolCalls)) flat.push(...m.toolCalls); }
    return rebuildTodosFromTaskCalls(flat);
  }, [displayMessages]);
  // r244:运行态与主会话同一套(r157 LiveHostContext):在跑的那一轮(uuid 'streaming')活跃工作组默认收起,
  // 「正在… · 已用时长」挂在最后一个工作组的头行上;头行承不承载走主会话同一个判定 isLiveLineHostedByGroup ——
  // 思考 / 工具阶段由头行承载,正文阶段、聊天模式、还没有任何块时回到底部那一行。子代理没有「停止中」「压缩中」两态,
  // 恒 false;用时从子代理起跑算(startedAt,与改动前底部那行同一起点)。
  const chatMode = useStore((s) => s.chatMode);
  const liveTurn = working ? (displayMessages.find((m) => m?.uuid === 'streaming') || null) : null;
  const liveLineHosted = !!liveTurn && isLiveLineHostedByGroup({ blocks: liveTurn.blocks, stopping: false, compacting: false, chatMode });
  const agentStartedAt = agent?.startedAt ?? null;
  const liveHostValue = useMemo(() => ({ stopping: false, compacting: false, startedAt: agentStartedAt }), [agentStartedAt]);
  // r244:子代理自己的会话标识(转写编号;还不知道时用条目自己的键,不会与任何主会话编号相同)。子代理转写里每条记录
  // 带的是母会话编号,页面里的回合读「与回合绑定的全局状态」(异常收尾记录)时按它读,不读母会话的。
  const ownSessionKey = agent?.agentSessionId || metaAgent?.sessionId || `agent:${agentId}`;
  // r396 (BUG-03): 子代理运行结束时清理该子代理流式工作组展开态桶与 streaming 临时键，
  // 防止结束/复开/追问唤醒时仍沿用流式期点开的展开态。
  const prevWorkingRef = useRef(working);
  useEffect(() => {
    if (prevWorkingRef.current && !working) {
      settleLiveWorkGroupBucket(ownSessionKey, ['streaming']);
    }
    prevWorkingRef.current = working;
  }, [working, ownSessionKey]);
  // r244:读子代理自己的转写(与主会话同一个读取端点),页面先画已落盘的历史,再接实时流进来的部分(按消息 uuid
  // 去掉已落盘的重复,见 agentLiveBlocks)。打开页面时读一次 —— 读历史水合的条目刚由卡片 / 监控面板读过,跳过;
  // 在跑的子代理结束时再读一次,结束后以历史为准。读不回来就保持原样(只画流);转写位置还不知道时等它出现再读。
  const historySid = agent?.agentSessionId || metaAgent?.sessionId || null;
  const fallbackProjectHash = useStore((s) => s.paneSessions?.[tabIndex]?.projectHash || s.selectedProject?.hash || null);
  const historyHash = agent?.agentProjectHash || metaAgent?.projectHash || metaSess?.projectHash || fallbackProjectHash || null;
  const subagentPayloadCtx = useMemo(
    () => ({ sessionId: historySid || null, projectHash: historyHash || null }),
    [historySid, historyHash],
  );
  const effParentSid = parentSessionId || agent?.sessionId || metaSess?.sessionId || null;
  const resolvedAgentId = agent?.agentTaskId || agent?.taskId
    || (typeof historySid === 'string' && historySid.startsWith('agent-') ? historySid.slice('agent-'.length) : null);
  const draftKey = subagentDraftKey(effParentSid, resolvedAgentId);
  const followupDraft = useStore((s) => (draftKey ? (s.subagentDrafts?.[draftKey] || '') : ''));
  const parentBusy = useStore((s) => Boolean(effParentSid && s.runningSessionIds?.has(effParentSid)));
  const explicitParentPermMode = useStore((s) => (effParentSid ? s.permissionModeBySession?.[effParentSid] : null) || null);
  const parentPermMode = useStore((s) => (
    effParentSid ? resolvePermissionModeFor(s.permissionModeBySession, s.defaultPermissionMode, effParentSid) : 'default'
  ));
  const stoppingWf = useStore((s) => Boolean(agent?.wfAgentId && s.stoppingWfAgents?.[agent.wfAgentId]));
  const [sendingFollowup, setSendingFollowup] = useState(false);
  const hasAgent = !!agent;
  const hydratedEntry = !!agent?.hydrated;
  const ended = hasAgent && AGENT_TERMINAL_STATUSES.has(status);
  const historyPassRef = useRef({ agentId: null, ended: null });
  useEffect(() => {
    if (!hasAgent || !historySid || !historyHash) return undefined;
    const prev = historyPassRef.current;
    if (prev.agentId === agentId && prev.ended === ended) return undefined;
    // 水合条目打开时不重读;同一条目由结束变回在跑(被唤醒)时不读,等它再结束。
    if ((prev.agentId !== agentId && hydratedEntry) || (prev.agentId === agentId && !ended)) {
      historyPassRef.current = { agentId, ended };
      return undefined;
    }
    let cancelled = false;
    const ac = new AbortController();
    // r244c:结束(完成、停止、出错)后读回的历史含这之前流进来的全部内容 —— 记下发起时的块数,读回后页面只画历史,
    // 这些实时块整段丢弃(historyBlockCount 之前的块不再画);historyFinal 标明这份历史是结束后读的(之后被续派唤醒时,
    // 新一轮不并进历史的最后一个回合,见 agentDisplayMessages)。在跑时读的照旧按编号对账。
    const startBlocks = useStore.getState().activeAgents[agentId]?.blocks;
    const coverCount = ended && Array.isArray(startBlocks) ? startBlocks.length : 0;
    fetchAgentHistory({ agentSessionId: historySid, projectHash: historyHash, signal: ac.signal }).then((res) => {
      if (cancelled || !res?.ok || !Array.isArray(res.messages)) return;
      historyPassRef.current = { agentId, ended };
      const st = useStore.getState();
      const cur = st.activeAgents[agentId];
      // 归属与打开时一致才写(条目没了 / 换成别的母会话的同编号条目 → 丢弃)。
      if (!cur || (parentSessionId && cur.sessionId && cur.sessionId !== parentSessionId)) return;
      // r244d:结束后读回的历史一个回合都没有(转写还没写到)而实时块不为空 —— 不覆盖,保留实时内容(覆盖了页面会变空)。
      if (ended && !endedHistoryReplacesLive(res.messages, cur.blocks)) return;
      const prevCount = Number.isFinite(cur.historyBlockCount) ? cur.historyBlockCount : 0;
      st.upsertAgent(agentId, ended
        ? { historyMessages: res.messages, historyFinal: true, historyBlockCount: Math.max(prevCount, coverCount) }
        : { historyMessages: res.messages, historyFinal: false });
    });
    return () => { cancelled = true; ac.abort(); };
  }, [agentId, hasAgent, hydratedEntry, historySid, historyHash, ended, parentSessionId]);

  const scrollOwnerKey = `${paneId}:${parentSessionId}:${agentId}`;
  useEffect(() => {
    followBottomRef.current = true;
    lastScrollTopRef.current = 0;
    scrollTransactionRef.current = null;
    setAtBottom(true);
  }, [scrollOwnerKey]);

  const writeProgrammaticScroll = useCallback((el, target, kind) => {
    const transaction = beginScrollTransaction(kind, target);
    scrollTransactionRef.current = transaction;
    el.scrollTop = target;
    requestAnimationFrame(() => {
      if (scrollTransactionRef.current === transaction) scrollTransactionRef.current = null;
    });
  }, []);

  useEffect(() => {
    if (!followBottomRef.current) return;
    const id = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) {
        const target = Math.max(0, el.scrollHeight - el.clientHeight);
        writeProgrammaticScroll(el, target, 'follow');
      }
    });
    return () => cancelAnimationFrame(id);
  }, [displayMessages, working, writeProgrammaticScroll]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const previousTop = lastScrollTopRef.current;
    // r169:与 App.jsx 消息列表同一判据 —— 往上挪但挪完仍贴着底(浏览器钳位 / 锚定补偿)不算用户上翻。
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const movedUp = shouldPauseAutoScroll({ previousTop, currentTop: el.scrollTop, distFromBottom: distance });
    const target = scrollTransactionRef.current?.kind === 'follow'
      ? Math.max(0, el.scrollHeight - el.clientHeight)
      : scrollTransactionRef.current?.target;
    const result = advanceScrollTransaction(scrollTransactionRef.current, {
      previousTop,
      currentTop: el.scrollTop,
      target,
      distFromBottom: distance,
    });
    scrollTransactionRef.current = result.transaction;
    lastScrollTopRef.current = el.scrollTop;
    if (result.handled) return;
    if (result.expired) followBottomRef.current = distance <= 40;
    else if (movedUp || result.userMovedAway) followBottomRef.current = false;
    else if (distance < 40) followBottomRef.current = true;
    setAtBottom(distance < 120);
  };
  const markReading = useCallback(() => {
    scrollTransactionRef.current = null;
    followBottomRef.current = false;
    setAtBottom(false);
  }, []);

  useEffect(() => {
    if (!isActive) return undefined;
    const onReadingKey = (event) => {
      const target = event.target;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
      if (keyRequestsReading(event.key)) markReading();
    };
    window.addEventListener('keydown', onReadingKey);
    return () => window.removeEventListener('keydown', onReadingKey);
  }, [isActive, markReading]);

  if (!agent) {
    const fallbackPortalHeader = Boolean(useTopbarPortal && topbarSlotEl);
    const fallbackParentLabel = (parentTitle || '母会话').slice(0, 80);
    return (
      <div
        data-cgui="subagent-view"
        data-parent-session-id={parentSessionId || undefined}
        data-tool-use-id={agentId || undefined}
        className="flex-1 flex flex-col items-center justify-center gap-3 text-ink-faint bg-canvas"
      >
        {fallbackPortalHeader && createPortal(
          <div className="flex items-center justify-between gap-2 min-w-0 flex-1 overflow-hidden">
            <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
              <button
                type="button"
                data-testid="subagent-breadcrumb-parent"
                onClick={onBack}
                className="cgui-breadcrumb-parent text-[0.8125rem] font-medium font-body text-ink-muted hover:text-ink transition-colors truncate max-w-[180px] shrink min-w-0"
                title={`返回主会话：${fallbackParentLabel}`}
              >
                {fallbackParentLabel}
              </button>
              <span className="cgui-breadcrumb-sep text-[0.8125rem] text-ink-ghost select-none shrink-0" aria-hidden="true">/</span>
              <span className="text-[0.8125rem] font-body text-ink-faint truncate min-w-0">子代理数据不可用</span>
            </div>
            <button
              type="button"
              onClick={onBack}
              className="w-7 h-7 rounded-control inline-flex items-center justify-center shrink-0 text-ink-muted hover:text-ink cg-hover transition-colors"
              title="返回母会话"
              aria-label="返回母会话"
            >
              <X size={14} />
            </button>
          </div>,
          topbarSlotEl,
        )}
        <Bot size={28} className="opacity-40" />
        <div className="text-sm font-body">该子代理数据已不可用</div>
        <button type="button" onClick={onBack} className="text-accent text-xs underline">返回母会话</button>
      </div>
    );
  }

  const unknownDone = !running && status === 'done' && !!agent?.settledBy;
  const statusMeta = unknownDone ? { label: '已结束', cls: 'text-ink-muted' } : ({
    starting: { label: '启动中', cls: 'text-blue-600' },
    working:  { label: '工作中', cls: 'text-blue-600' },
    needs_input: { label: '等待输入', cls: 'text-violet-600' },
    done:     { label: '已完成', cls: 'text-green-600' },
    error:    { label: '错误', cls: 'text-red-600' },
    stopped:  { label: '已停止', cls: 'text-ink-muted' },
  }[running ? 'working' : status] || { label: running ? '工作中' : status, cls: 'text-ink-muted' });

  const canStopWfInner = canStop && Boolean(agent?.wfInner && agent?.wfParentToolUseId && agent?.wfAgentId);
  const canShowFollowupInput = !running && !agent?.wfInner && agent?.hasTranscript !== false
    && Boolean(effParentSid && historyHash && resolvedAgentId);
  const followupBlockedReason = parentPermMode === 'plan'
    ? '当前会话处于只读规划模式（plan），请切换权限模式后再追问。'
    : parentBusy
      ? '母会话当前正在回复中，请等待母会话空闲后再追问。'
      : null;

  const handleSendFollowup = async () => {
    if (!canShowFollowupInput || followupBlockedReason || sendingFollowup) return;
    const cleaned = sanitizeUserFollowupText(followupDraft);
    if (!cleaned || cleaned.length > CONTROLLED_PROMPT_MAX_CHARS) return;
    setSendingFollowup(true);
    try {
      await useStore.getState().sendSubagentFollowup({
        parentSessionId: effParentSid,
        projectHash: historyHash,
        toolUseId: agentId,
        agentId: resolvedAgentId,
        text: cleaned,
        cwd: metaSess?.projectPath || undefined,
        ...(explicitParentPermMode ? { permissionMode: explicitParentPermMode } : {}),
      });
    } finally {
      setSendingFollowup(false);
    }
  };

  const portalHeader = Boolean(useTopbarPortal && topbarSlotEl);
  const worktreeBadge = metaAgent?.cwd && /[/\\]\.claude[/\\]worktrees[/\\]|worktree/i.test(metaAgent.cwd);
  const hasSecondaryMeta = Boolean(
    agentModel
    || agent?.modelRefusal
    || worktreeBadge
    || agent?.hasTranscript === false
    || canStopWfInner
    || (canStop && !agent?.wfInner)
    || (description && name && description !== name),
  );

  const primaryBreadcrumbBar = (
    <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
      <button
        type="button"
        data-testid="subagent-breadcrumb-parent"
        onClick={onBack}
        className="text-[0.8125rem] font-medium font-body text-ink-muted hover:text-ink transition-colors truncate max-w-[38%] shrink-0"
        title="点击返回母会话"
      >
        {parentTitle || '母会话'}
      </button>
      <span className="text-[0.8125rem] text-ink-ghost shrink-0 font-normal select-none" aria-hidden="true">/</span>
      <Bot size={14} className="text-violet-600 shrink-0" />
      <span className="text-[0.875rem] font-display font-semibold text-ink truncate min-w-0">{description || name}</span>
      <span className="ml-1 inline-flex items-center gap-1.5 px-2.5 h-6 rounded-full border border-[var(--cg-border-subtle)] bg-canvas-warm/80 text-[0.75rem] font-mono tabular-nums text-ink-soft shrink-0">
        <span className={`${statusMeta.cls} inline-flex items-center gap-1 font-body`}>
          {working && <Loader2 size={10} className="animate-spin" />}
          {statusMeta.label}
        </span>
        {fmtTok(metaAgent?.contextTokens) && (
          <>
            <span className="text-ink-ghost">·</span>
            <span>{fmtTok(metaAgent.contextTokens)} tok</span>
          </>
        )}
      </span>
      <button
        type="button"
        data-testid="subagent-close-btn"
        onClick={onBack}
        title={isDedicatedSplit ? '关闭子代理分屏' : '返回母会话'}
        aria-label={isDedicatedSplit ? '关闭子代理分屏' : '返回母会话'}
        className="ml-auto w-7 h-7 rounded-control inline-flex items-center justify-center shrink-0 text-ink-muted hover:text-ink cg-hover transition-colors"
      >
        <X size={14} />
      </button>
    </div>
  );

  const secondaryMetaRow = (
    <div className="flex items-center gap-2 text-[0.75rem] font-mono text-ink-faint flex-wrap">
      {agentModel && (
        <span className="px-1.5 py-px cg-tone-violet rounded" title="该子代理实际使用的模型">
          {agentModel}
        </span>
      )}
      {agent?.modelRefusal && (
        <span data-cgui="subagent-model-refusal" className="basis-full font-body text-ink-muted">
          {modelRefusalText(agent.modelRefusal)}
        </span>
      )}
      {!portalHeader && fmtTok(metaAgent?.contextTokens) && (
        <span className="px-1.5 py-px bg-canvas-deep text-ink-muted rounded" title="子代理当前上下文占用(最后一次调用口径)">
          {fmtTok(metaAgent.contextTokens)} tokens
        </span>
      )}
      {worktreeBadge && (
        <span className="px-1.5 py-px cg-tone-warn rounded flex items-center gap-1" title={`该子代理工作在独立 worktree:${metaAgent.cwd}${metaAgent.gitBranch ? `(分支 ${metaAgent.gitBranch})` : ''}`}>
          <GitBranch size={9} />{metaAgent.gitBranch || metaAgent.cwd.split(/[/\\]/).pop()}
        </span>
      )}
      <span
        className={`px-1.5 py-px rounded font-body ${running ? 'cg-tone-info' : 'bg-canvas-deep text-ink-muted'}`}
        title={running ? '源子代理仍在运行' : '本次没有运行实例,内容来自已落盘的历史转写'}
      >
        {sourceLabel}
      </span>
      {agent?.hasTranscript === false && (
        <span className="px-1.5 py-px rounded bg-canvas-deep text-ink-muted font-body" title="该母会话是复制出来的,只有复制时的历史,没有自己的子代理转写">
          复制品
        </span>
      )}
      {canStopWfInner && (
        <button
          type="button"
          disabled={stoppingWf}
          onClick={async () => {
            const ok = await confirmDialog(`停止工作流内助手「${name}」？该助手将转为已跳过，其余并行助手与整个工作流继续运行。`, { danger: true });
            if (!ok) return;
            const r = await useStore.getState().stopWorkflowAgent(effParentSid, agent.wfParentToolUseId, agent.wfAgentId);
            if (!r?.ok && !r?.busy && r?.error) confirmDialog(r.error, { confirmText: '知道了' });
          }}
          className="px-1.5 py-px rounded bg-canvas-deep text-ink-muted hover:text-error hover:bg-error/10 disabled:opacity-50 flex items-center gap-1 transition-colors font-body"
          title="停止该工作流内助手"
        >
          {stoppingWf ? <Loader2 size={9} className="animate-spin" /> : <Square size={9} className="fill-current" />}停止
        </button>
      )}
      {canStop && !agent?.wfInner && (
        <button
          type="button"
          onClick={async () => {
            const r = await useStore.getState().stopSingleTask(parentSessionId || agent.sessionId, agentId, {
              targetToolUseId: agent.activeRunToolUseId || null,
              agentId: agent.agentTaskId || agent.taskId || null,
            });
            if (r?.noOwner) confirmDialog(stopNoOwnerNotice(r.procAlive), { confirmText: '知道了' });
            else if (r?.error) confirmDialog(r.error, { confirmText: '知道了' });
          }}
          className="px-1.5 py-px rounded bg-canvas-deep text-ink-muted hover:text-error hover:bg-error/10 flex items-center gap-1 transition-colors font-body"
          title="停止该子代理/teammate"
        >
          <Square size={9} className="fill-current" />停止
        </button>
      )}
      {description && name && description !== name && (
        <span className="truncate font-body">{name}</span>
      )}
    </div>
  );

  // bg-canvas 不透明 — 杜绝下层母会话内容透视(玻璃效果导致"下方显示母会话信息")
  // 身份只发布在这一个容器上:data-parent-session-id + data-tool-use-id(= 身份本身,
  // 不看窗格位置/模型名)。多一层/少一层都会让"这个视图属于谁"变得可争议。
  return (
    <div
      data-cgui="subagent-view"
      data-parent-session-id={parentSessionId || undefined}
      data-tool-use-id={agentId || undefined}
      className="flex-1 flex flex-col min-h-0 bg-canvas"
    >
      {portalHeader && createPortal(primaryBreadcrumbBar, topbarSlotEl)}
      {portalHeader ? (
        hasSecondaryMeta && (
          <div className="shrink-0 py-1 px-6 border-b border-canvas-deep/60 bg-canvas-warm/40">
            <div className="max-w-[var(--content-max)] mx-auto min-w-0">
              {secondaryMetaRow}
            </div>
          </div>
        )
      ) : (
        <div className="glass-bar shrink-0 px-4 py-1.5 border-b border-canvas-deep">
          <div className="max-w-[var(--content-max)] mx-auto min-w-0 space-y-0.5">
            {primaryBreadcrumbBar}
            {secondaryMetaRow}
          </div>
        </div>
      )}

      {/* B4 显式只读退出(PLAN §1.3.2 / INTERFACE §3.4):仅包裹消息流与待办/权限只读面，底部独立追问输入栏位于外部。 */}
      <GenuiActionProvider value={null}>
      {/* 消息流 — 正常会话气泡样式 */}
      <div className="flex-1 min-h-0 relative">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          onWheel={(event) => { if (event.deltaY < 0) markReading(); }}
          onPointerDown={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            if (event.clientX >= rect.right - 16) markReading();
          }}
          data-subagent-scroll
          data-chat-scroll
          className="h-full overflow-y-auto"
        >
          {/* r244 / r361b:与主会话同一个消息列表组件。data-chat-scroll 让长回复底部的复制按钮按本滚动容器判定(与主会话同一判据)；
              MediaSessionIdContext 注入母会话标准 UUID（服务端子代理产出归属母会话 UUID），SubagentStreamKeyContext 注入稳定子代理流键。 */}
          <TurnStateSessionContext.Provider value={ownSessionKey}>
          <ToolPayloadContext.Provider value={subagentPayloadCtx}>
          <MediaSessionIdContext.Provider value={effParentSid || null}>
          <SubagentStreamKeyContext.Provider value={ownSessionKey || ''}>
            <MessageList messages={displayMessages} liveHostUuid={liveTurn ? 'streaming' : null} liveHostValue={liveHostValue}
              liveActiveUuid={liveTurn ? 'streaming' : null}
              // r244d:用量行只显示 token 与命中率、不显示金额(金额只在任务卡上);不传工具级重做回调,「重做此工具」不画。
              hideCost />
          </SubagentStreamKeyContext.Provider>
          </MediaSessionIdContext.Provider>
          </ToolPayloadContext.Provider>
          </TurnStateSessionContext.Provider>
          {/* #2 底部状态行:与主会话同一个 LiveStatusLine(r154),状态词由该子代理自己的流式状态推出 ——
              最后一个未返回的工具 > 最后一块是正文 / 思考 > 默认;排版与主会话底部流式行相同(对齐气泡正文列)。
              r244:与主会话一样,状态行由最后一个工作组的头行承载时底部不再另起一行。 */}
          {working && !liveLineHosted && (
            <div className="px-6 -mt-2 pb-3 animate-fade-in">
              <div className={`max-w-[var(--content-max)] mx-auto flex items-center gap-2 ${showChatAvatar ? 'pl-[50px]' : ''} min-w-0`}>
                <LiveStatusLine label={subagentLiveLabel(agent, blocks)} startedAt={agent.startedAt} className="min-w-0" />
              </div>
            </div>
          )}
        </div>
        {!atBottom && (
          <button
            onClick={() => {
              const el = scrollRef.current;
              if (el) {
                const target = Math.max(0, el.scrollHeight - el.clientHeight);
                writeProgrammaticScroll(el, target, 'return-bottom');
              }
              followBottomRef.current = true;
              setAtBottom(true);
            }}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 bg-canvas border border-canvas-deep hover:bg-canvas-warm rounded-full p-2 shadow-panel transition-colors"
            title="回到底部"
            aria-label="回到底部"
          >
            <ChevronDown size={14} className="text-ink-muted" />
          </button>
        )}
      </div>

      {/* r244:子代理自己的待办清单(TodoWrite / TaskCreate…),与主会话输入框上方的待办条同一个组件、只读。
          折叠状态按子代理分开记(planKey / key),不与主会话的待办条串。 */}
      {Array.isArray(todos) && todos.length > 0 && (
        <div className="shrink-0 px-6 pt-2">
          <div className="max-w-[var(--content-max)] mx-auto">
            <TodoPanel key={`todo-agent-${agentId}`} planKey={`agent:${agentId}`} todos={todos} isStreaming={working} />
          </div>
        </div>
      )}

      {/* 子代理的权限申请也在此显示,使在子代理视图内同样可审批(母会话视图同一张卡;
          二者共享 store,按 id 幂等;hydrate 交给母会话那张避免重复 respond)。 */}
      <div className="shrink-0 px-6">
        <div className="max-w-[var(--content-max)] mx-auto">
          <PermissionPrompt sessionId={parentSessionId} hydrate={false} onAutoContinue={onAutoContinue} />
        </div>
      </div>
      </GenuiActionProvider>

      {/* r317:历史已结束普通子代理复开追问底部栏（严守定案 3：运行中隐藏；工作流内子代理与复制品显示客观原因提示）。 */}
      {agent?.followupError && (
        <div className="shrink-0 px-6 pt-2">
          <div className="max-w-[var(--content-max)] mx-auto flex items-center gap-2 px-3 py-1.5 rounded-lg bg-error-subtle border border-error/30 text-[0.75rem] text-error font-body">
            <span className="flex-1 min-w-0">{agent.followupError}</span>
            <button
              type="button"
              onClick={() => useStore.getState().clearSubagentFollowupError(agentId)}
              className="shrink-0 p-0.5 rounded hover:bg-error/10"
              aria-label="关闭失败提示"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}
      {!running && agent?.wfInner && (
        <div className="shrink-0 px-6 py-2.5 border-t border-canvas-deep bg-canvas-warm/40">
          <div className="max-w-[var(--content-max)] mx-auto text-[0.75rem] text-ink-faint font-body">
            工作流内的子代理不支持复开追问。
          </div>
        </div>
      )}
      {!running && !agent?.wfInner && agent?.hasTranscript === false && (
        <div className="shrink-0 px-6 py-2.5 border-t border-canvas-deep bg-canvas-warm/40">
          <div className="max-w-[var(--content-max)] mx-auto text-[0.75rem] text-ink-faint font-body">
            该子代理属于会话复制品，无独立历史记录，不支持复开追问。
          </div>
        </div>
      )}
      {canShowFollowupInput && (
        <div data-testid="subagent-followup-bar" className="shrink-0 px-6 py-3 border-t border-canvas-deep bg-canvas">
          <div className="max-w-[var(--content-max)] mx-auto space-y-1.5">
            {followupBlockedReason && (
              <div className="text-[0.75rem] text-ink-faint font-body">{followupBlockedReason}</div>
            )}
            <div className="flex items-end gap-2">
              <textarea
                rows={2}
                value={followupDraft}
                disabled={Boolean(followupBlockedReason) || sendingFollowup}
                onChange={(e) => useStore.getState().setSubagentDraft(effParentSid, resolvedAgentId, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !isImeReactKeydown(e)) {
                    e.preventDefault();
                    void handleSendFollowup();
                  }
                }}
                placeholder="向该历史子代理继续追问（保留原对话上下文，Enter 发送 / Shift+Enter 换行）…"
                className="flex-1 min-w-0 resize-none rounded-lg border border-canvas-deep bg-canvas-warm px-3 py-2 text-[1rem] sm:text-[0.8125rem] font-body text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent disabled:opacity-50"
              />
              <button
                type="button"
                disabled={Boolean(followupBlockedReason) || sendingFollowup || !sanitizeUserFollowupText(followupDraft)}
                onClick={() => void handleSendFollowup()}
                className="shrink-0 px-3 py-2 rounded-lg bg-accent text-white text-[0.8125rem] font-body flex items-center gap-1.5 hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
                title="发送追问"
              >
                {sendingFollowup ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                追问
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
