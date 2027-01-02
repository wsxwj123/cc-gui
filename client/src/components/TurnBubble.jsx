import React, { useState, useRef, useEffect, useContext, useMemo, useCallback } from 'react';
import {
  Copy, Check, CornerLeftUp,
  Wrench, BookOpen, Pencil, Terminal, FileText, Search,
  Globe, Edit3, Loader2, RotateCcw, Bot, GitBranch, Split, Send, ShieldAlert
} from './Icon.jsx';
import { XsNoticeRow } from './XsNoticeRow.jsx';
import { useXsStore, xsSendNotices, rememberXsSendReceipts, XS_SEND_BODY_MISSING } from '../utils/xsession.js';
import { ModelBadge, ProviderAvatar, AssistantName } from './ModelBadge.jsx';
import { MarkdownRenderer } from './MarkdownRenderer.jsx';
import { cacheHitPct, formatHitPct } from '../utils/cacheStats.js';
import { formatTokenRate, resolveTurnRateInfo, formatRateTooltip, formatUsageLineRateSuffix } from '../utils/tokenRate.js';
import { formatCompactCount, shortUsageModel } from '../utils/usageFormat.js';
import { GenuiActionProvider } from '../genui/host/action-context.jsx';
import { BashCard, MoveToBgButton } from './tools/BashCard.jsx';
import { foregroundMoveTarget, movedIdsKey } from '../utils/movedToBackground.js';
import { EditDiffCard } from './tools/EditDiffCard.jsx';
import { ReadCard } from './tools/ReadCard.jsx';
import { TaskCard, TaskOwnerContext } from './tools/TaskCard.jsx';
import { SubagentCostContext } from './tools/SubagentCost.jsx';
import { buildSubagentCostIndex } from '../utils/subagentCost.js';
import { WorkflowCard } from './tools/WorkflowCard.jsx';
import { GrepGlobCard } from './tools/GrepGlobCard.jsx';
import { WebCard } from './tools/WebCard.jsx';
import { SkillCard } from './tools/SkillCard.jsx';
import {
  ToolCardShell,
  ToolTimelineVariantContext,
  ToolPayloadContext,
  ToolPayloadExpandContext,
} from './tools/ToolCardShell.jsx';
import {
  toolPayloadStore,
  getToolPayloadScopeEpoch,
  mergeHydratedToolCall,
} from '../utils/toolPayloadStore.js';
import {
  computeCostForMessage, costUnavailableReason, costSourceLabel, costUnknownNote, COST_REASON_TEXT,
  formatCost, displayUsd, isPlanBilling, costTitle,
} from '../utils/pricing.js';
import { copyText } from '../utils/clipboard.js';
import { shouldShowBottomCopy } from '../utils/scroll.js';

// r387: 同一事件回合内（如松手时 cgui:resize-end 逐气泡同步）共享同一次滚动容器高度读取，
// 避免多个气泡各自重复读 scroller.clientHeight 触发同步布局；微任务结束即失效，不缓存跨帧几何。
// r388: 从 ResizeObserver entries 取滚动容器高度（border-box 优先），供底部复制按钮缓存复用。
function bindCopyResizeEnd(ctl, scroller, measure) {
  const onEnd = () => { ctl.vh = readScrollerViewH(scroller); cancelAnimationFrame(ctl.rafId); measure(); };
  addEventListener('cgui:resize-end', onEnd);
  return onEnd;
}
function makeCopyObs(scroller, ctl, measure) {
  return (entries) => {
    if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
    for (const e of entries || []) {
      if (e?.target !== scroller) continue;
      const v = e.borderBoxSize?.[0]?.blockSize ?? e.contentRect?.height;
      if (Number.isFinite(v)) ctl.vh = v;
    }
    if (!ctl.rafId) ctl.rafId = requestAnimationFrame(measure);
  };
}
const COPY_RESIZE_EVENT = 'cgui:resize-end';
const _scrollerViewHCOfTask = new Map();
let _scrollerViewHClearQueued = false;
function readScrollerViewH(scroller) {
  if (_scrollerViewHCOfTask.has(scroller)) return _scrollerViewHCOfTask.get(scroller);
  const h = scroller.clientHeight;
  _scrollerViewHCOfTask.set(scroller, h);
  if (!_scrollerViewHClearQueued) {
    _scrollerViewHClearQueued = true;
    queueMicrotask(() => {
      _scrollerViewHClearQueued = false;
      _scrollerViewHCOfTask.clear();
    });
  }
  return h;
}
import { useStore, roundStripEnd } from '../stores/sessionStore.js';
import { TASK_TOOL_NAMES, rebuildTodosFromTaskCalls } from '../utils/todos.js';
import {
  formatInputPreview, thinkingLabel, groupCoworkBlocks, activeGroupKey,
  stripSummary, getSkillDocReadName, toolTitle, cleanTailText,
  summarizeWorkGroup, estimateThinkingCjkWeightedLen,
  getLiveWorkGroupExpanded, setLiveWorkGroupExpanded,
  getWorkGroupExpanded, setWorkGroupExpanded,
  resolveWorkGroupDefaultOpen,
} from '../utils/streamStatus.js';
import { isLiveLineHostedByGroup, liveLabelFromBlocks } from '../utils/liveStatus.js';
import { LiveStatusLine } from './LiveStatusLine.jsx';
import { useStreamProgressStore, EMPTY_TOOL_SUMMARIES } from '../stores/streamProgressStore.js';
import { resolveWorkGroupSummary, formatTaskProgressUsage, sanitizeProgressText } from '../utils/streamProgress.js';
import { Linkify } from '../utils/linkify.jsx';
import ErrorPlainText from './ErrorPlainText.jsx';
import { errorTextIndexes, markErrorTextBlocks } from '../utils/apiErrorActions.js';
import { ToolResultImages } from './tools/ToolResultImages.jsx';
import {
  MediaSessionIdContext,
  SubagentStreamKeyContext,
  TurnInlineMediaHost,
  WorkGroupMediaStrip,
  pickUuidSessionId,
} from './ChatInlineMedia.jsx';
import { ChatWorkspaceContext, TurnFileRefsContext } from './ChatLinkPopover.jsx';
import { TurnArtifactsBar } from './TurnArtifactsBar.jsx';
import { TurnChangedFilesCard } from './TurnChangedFilesCard.jsx';
import { extractTurnArtifacts, extractTurnChangedFiles, extractTurnTouchedFiles } from '../utils/turnChangedFiles.js';
import { collectMarkdownInlineMediaKeys, extractTurnGalleryItems } from '../utils/chatInlineMedia.js';
import { usePricingVersion } from '../hooks/usePricingVersion.js';
import { XsForwardButton } from './XsForwardDialog.jsx';
import { TurnSubsessionProposals } from './SubsessionProposalCard.jsx';
import { UsageCompactTrigger, useTurnFooterSubpixelGuard } from './UsageCompactTrigger.jsx';

const TURN_ACTION_ICON_BTN_CLS = 'w-[28px] h-[28px] shrink-0 rounded-[7px] border border-[var(--cg-border-subtle)] bg-[var(--cgui-surface-elevated)] text-ink-muted hover:text-ink transition-colors inline-flex items-center justify-center leading-[1.2]';

const EMPTY_TURN_FILES = Object.freeze([]);
const EMPTY_TURN_ARTIFACTS = Object.freeze([]);

// Tools that get their own bespoke inline card (rendered in chronological order
// inside the turn). Anything not in this set falls through to ToolCallsGroup,
// the generic category-grouped collapsible.
const INLINE_TOOL_NAMES = new Set([
  'Bash', 'Edit', 'MultiEdit', 'Write', 'Read',
  // 'Agent' 与 'Task' 都是子代理派发工具(不同 provider/CLI 命名不同),都走 TaskCard。
  'Task', 'Agent', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'Skill',
]);

// 工作流派发工具。独立成卡(阶段 + 助手表),不进 INLINE_TOOL_NAMES 的通用卡片路径,
// 也不随聊天模式的"执行了 N 步操作"折起 —— 它是这条消息的主体,一次能跑几十分钟。
const WORKFLOW_TOOL = 'Workflow';

// skilldoc 识别(读 skills/<name>/SKILL.md 当技能横幅)在 utils/streamStatus.js —
// 下方 skilldoc 渲染分支与摘要(stripSummary)的分组共用那一份唯一实现,
// 不在这里另留一份(两份实现会慢慢跑偏:摘要多算一步、渲染一个段都没有)。

// hoverOnly:时间线工具步骤 / Skill 横幅 / 子代理卡片悬停才浮现「重做此工具」，绝对定位悬浮于右上角零占纵向高度，
// 避免在左 1px 细竖线时间线内撑出空白断层。
function ToolCallWithRetry({ toolCall, onRetryTool, hoverOnly = false, children }) {
  return (
    <div className={hoverOnly ? 'relative group/tcretry' : 'space-y-1'}>
      {/* B4 显式只读退出(PLAN §1.3.2):工具结果卡片是模型输出的**回显**,不是用户的
          操作面。所有 tools/* 富卡片都经这里,一处退出全覆盖;不靠"碰巧拿不到 Provider"
          —— 卡片就在窗格里,Provider 挂窗格根之后它们反而会变成可交互。 */}
      <GenuiActionProvider value={null}>{children}</GenuiActionProvider>
      {onRetryTool && (
        <div
          className={
            hoverOnly
              ? 'absolute right-1 top-1 z-10 opacity-0 pointer-events-none group-hover/tcretry:opacity-100 group-hover/tcretry:pointer-events-auto group-focus-within/tcretry:opacity-100 group-focus-within/tcretry:pointer-events-auto transition-opacity'
              : 'flex justify-end'
          }
        >
          <button
            type="button"
            onClick={() => onRetryTool(toolCall)}
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-accent-muted text-[length:var(--fs-ui)] leading-[1.2] font-medium text-accent hover:bg-accent-subtle hover:border-accent transition-colors font-body ${
              hoverOnly ? 'bg-[var(--cgui-surface-opaque)] shadow-sm' : 'py-1 bg-accent-subtle/40'
            }`}
            title="回退到这个工具调用之前，让 AI 从这一步重新执行"
          >
            <RotateCcw size={14} />
            <span>重做此工具</span>
          </button>
        </div>
      )}
    </div>
  );
}

// r398 M3: 远程历史单工具截断态按需展开与字段级条件保活包装器。
// 对未截断普通工具卡不注入额外 DOM 且 ToolPayloadExpandContext 为 null（零基线差异、零额外订阅）。
export async function executeHydratedPayloadFetch({
  fetchSeqRef,
  mountedRef,
  projectHash,
  sessionId,
  toolUseId,
  needInput = false,
  needResult = false,
  expectedResult = null,
  forceRefresh = false,
  store = toolPayloadStore,
  fetchImpl = undefined,
  onStart = null,
  onSuccess = null,
  onAborted = null,
  onError = null,
}) {
  const seq = fetchSeqRef.current + 1;
  fetchSeqRef.current = seq;
  onStart?.();
  const res = await store.fetch(projectHash, sessionId, toolUseId, {
    needInput,
    needResult,
    expectedResult,
    forceRefresh,
    ...(fetchImpl ? { fetchImpl } : null),
  });
  if (!mountedRef.current || seq !== fetchSeqRef.current) {
    return { ignored: true, seq };
  }
  if (res?.ok && res.entry) {
    onSuccess?.(res);
  } else if (res?.aborted) {
    onAborted?.(res);
  } else {
    onError?.(res?.error || '加载完整内容失败，请重试');
  }
  return { ignored: false, seq, res };
}

export function HydratedToolCall({ toolCall, children }) {
  const payloadLoc = useContext(ToolPayloadContext);
  const [localEntry, setLocalEntry] = useState(null);
  const [fetchState, setFetchState] = useState({ loading: false, error: null });
  const [, setStoreTick] = useState(0);
  const mountedRef = useRef(true);
  const openedRef = useRef(false);
  const fetchSeqRef = useRef(0);
  const latestResultRef = useRef(toolCall?.result || null);
  latestResultRef.current = toolCall?.result || null;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const sessionId = payloadLoc?.sessionId || null;
  const projectHash = payloadLoc?.projectHash || null;
  const toolUseId = toolCall?.id || null;

  // 身份变更时推进请求代际并复位局部加载态与展开标记，避免跨会话/复用组件残留旧错误或旧旁路条目
  useEffect(() => {
    fetchSeqRef.current += 1;
    openedRef.current = false;
    setFetchState({ loading: false, error: null });
    setLocalEntry(null);
  }, [projectHash, sessionId, toolUseId]);

  const rawTruncated = Boolean(
    toolCall?._truncated === true
    || toolCall?._inputTruncated === true
    || toolCall?.result?._truncated === true,
  );

  const currentScopeEpoch = getToolPayloadScopeEpoch();
  // 切域/登出后及时释放本地 >4 MiB 旁路条目大对象引用
  useEffect(() => {
    if (localEntry && localEntry.scopeEpoch !== currentScopeEpoch) {
      setLocalEntry(null);
    }
  }, [localEntry, currentScopeEpoch]);

  const cachedFromLru = (sessionId && projectHash && toolUseId)
    ? toolPayloadStore.peek(projectHash, sessionId, toolUseId)
    : null;
  const matchingLocal = (localEntry
    && localEntry.projectHash === projectHash
    && localEntry.sessionId === sessionId
    && localEntry.toolUseId === toolUseId
    && localEntry.scopeEpoch === currentScopeEpoch)
    ? localEntry
    : null;
  // 防同键旧降级 LRU 条目遮蔽更新的 >4 MiB 旁路条目
  const effectiveCached = (() => {
    if (cachedFromLru && matchingLocal) {
      const lruVer = Number.isFinite(cachedFromLru.keyVersion) ? cachedFromLru.keyVersion : 0;
      const locVer = Number.isFinite(matchingLocal.keyVersion) ? matchingLocal.keyVersion : 0;
      if (locVer >= lruVer) return matchingLocal;
      if (!cachedFromLru.hasResult && matchingLocal.hasResult) return matchingLocal;
      return cachedFromLru;
    }
    return cachedFromLru || matchingLocal;
  })();

  const merged = useMemo(
    () => mergeHydratedToolCall(toolCall, effectiveCached),
    [toolCall, effectiveCached],
  );
  const effToolCall = merged.toolCall;
  const needInput = effToolCall?._inputTruncated === true;
  const needResult = effToolCall?.result?._truncated === true;
  const isStillTruncated = Boolean(
    effToolCall?._truncated === true || needInput || needResult,
  );

  const shouldSubscribe = Boolean(rawTruncated || effectiveCached || localEntry || fetchState.loading || fetchState.error);
  useEffect(() => {
    if (!shouldSubscribe) return undefined;
    return toolPayloadStore.subscribe(() => {
      if (mountedRef.current) setStoreTick((t) => t + 1);
    });
  }, [shouldSubscribe]);

  const triggerFetch = useCallback(async (forceRefresh = false) => {
    if (!sessionId || !projectHash || !toolUseId) return;
    if (!forceRefresh && !isStillTruncated) return;
    await executeHydratedPayloadFetch({
      fetchSeqRef,
      mountedRef,
      projectHash,
      sessionId,
      toolUseId,
      needInput,
      needResult,
      expectedResult: latestResultRef.current,
      forceRefresh,
      onStart: () => setFetchState({ loading: true, error: null }),
      onSuccess: (res) => {
        if (res.bypassedLru) {
          setLocalEntry(res.entry);
        }
        setFetchState({ loading: false, error: null });
        setStoreTick((t) => t + 1);
      },
      onAborted: () => setFetchState({ loading: false, error: null }),
      onError: (errMsg) => setFetchState({ loading: false, error: errMsg }),
    });
  }, [sessionId, projectHash, toolUseId, isStillTruncated, needInput, needResult]);

  // 结果推进检测：当新快照的 result 相对缓存已推进（无->有 或 _fullBytes/_omittedImages/isError 变化），
  // 立即作废缓存中旧 result（展示已使用新快照，绝不覆写）；若卡片正处于展开态且新结果仍截断则穿透重拉最新全文。
  useEffect(() => {
    if (!merged.staleResult || !projectHash || !sessionId || !toolUseId) return;
    toolPayloadStore.invalidateResult(projectHash, sessionId, toolUseId);
    if (matchingLocal) setLocalEntry(null);
    setStoreTick((t) => t + 1);
    if (openedRef.current && needResult) {
      void triggerFetch(true);
    }
  }, [merged.staleResult, projectHash, sessionId, toolUseId, matchingLocal, needResult, triggerFetch]);

  const handleExpand = useCallback(() => {
    openedRef.current = true;
    if (sessionId && projectHash && toolUseId) {
      toolPayloadStore.touch(projectHash, sessionId, toolUseId);
    }
    if (isStillTruncated) {
      void triggerFetch(false);
    }
  }, [sessionId, projectHash, toolUseId, isStillTruncated, triggerFetch]);

  const handleCollapse = useCallback(() => {
    openedRef.current = false;
  }, []);

  const handleRetry = useCallback(() => {
    openedRef.current = true;
    void triggerFetch(true);
  }, [triggerFetch]);

  const omittedImages = Number.isFinite(effToolCall?.result?._omittedImages)
    ? effToolCall.result._omittedImages
    : 0;
  // 全文水合后仍保留 ExpandContext（未截断普通卡恒为 null 零基线差异；已水合卡零额外 DOM，但保活 onCollapse 与二次展开 touch）
  const needsExpandCtx = Boolean(rawTruncated || effectiveCached || isStillTruncated || fetchState.loading || fetchState.error);
  const expandCtxValue = useMemo(
    () => (needsExpandCtx ? {
      truncated: isStillTruncated,
      inputTruncated: needInput,
      resultTruncated: needResult,
      omittedImages,
      loading: fetchState.loading,
      error: fetchState.error,
      onExpand: handleExpand,
      onCollapse: handleCollapse,
      onRetry: handleRetry,
    } : null),
    [needsExpandCtx, isStillTruncated, needInput, needResult, omittedImages, fetchState.loading, fetchState.error, handleExpand, handleCollapse, handleRetry],
  );

  return (
    <ToolPayloadExpandContext.Provider value={expandCtxValue}>
      {children(effToolCall)}
    </ToolPayloadExpandContext.Provider>
  );
}

function InlineToolCard({ toolCall, onRetryTool }) {
  return (
    <HydratedToolCall toolCall={toolCall}>
      {(hydratedTc) => (
        <ToolCallWithRetry toolCall={hydratedTc} onRetryTool={onRetryTool}>
          {renderRichToolCard(hydratedTc)}
        </ToolCallWithRetry>
      )}
    </HydratedToolCall>
  );
}

// 给 SubagentView 复用:子代理工具调用本应与母会话同样式(用户报告)。
// CoworkBlocks:母/子共用的有序 blocks 渲染(§1.5 硬约束,单一渲染路径)。
export { InlineToolCard, renderRichToolCard, ToolCallsGroup, ToolPayloadContext };

// r158:卡头标题的参数预览。认得的字段(命令 / 文件名 / pattern / query)走 formatInputPreview;
// 认不得的工具(NotebookEdit 等)退回紧凑 JSON,卡头不再是一片空白。只截前 200 字,标题本身单行省略。
function cardTitlePreview(input) {
  const known = formatInputPreview(input);
  if (known) return known;
  if (!input || typeof input !== 'object' || Object.keys(input).length === 0) return '';
  try { return JSON.stringify(input).slice(0, 200); } catch { return ''; }
}

// 停止合成终态的统一降级卡(fable 判官严重项):合成 result 是 {isError:false,
// interrupted:true},五张专用卡(Bash/EditDiff/Read/GrepGlob/Web)只有成功/失败两分支,
// 会把"被停止"渲染成绿勾成功——EditDiffCard 最误导(未应用的 Edit 像已写入)。
// 灰色"已停止"行,不绿勾、不显示成功产物;点开可看输入参数(信息不丢)。
function InterruptedToolCard({ toolCall }) {
  const [expanded, setExpanded] = useState(false);
  const Icon = getToolIcon(toolCall.name);
  // 写入类工具的中断态必须明确表达"未应用":改动没有写入文件。
  const isWriteTool = toolCall.name === 'Edit' || toolCall.name === 'MultiEdit' || toolCall.name === 'Write';
  const preview = cardTitlePreview(toolCall.input);
  return (
    <ToolCardShell
      toolName={toolCall.name}
      status="stopped"
      Icon={Icon}
      title={preview}
      titleMono
      meta={<span>{isWriteTool ? '已停止（未应用）' : '已停止'}</span>}
      expanded={expanded}
      onToggle={() => setExpanded(!expanded)}
    >
      <div className="tc-label">
        输入（工具被停止,无返回结果{isWriteTool ? ',改动未写入文件' : ''}）
      </div>
      <pre className="tc-block max-h-48">
        {JSON.stringify(toolCall.input, null, 2)}
      </pre>
    </ToolCardShell>
  );
}


// MCP 工具通用卡:输入参数(折叠) + 文本输出(Linkify,裸 URL 可点) + 图像块 <img>。
// 图像块来源见 utils/toolResult.js 的 extractToolResultImages(computer-use 截图主用例)。
function McpToolCard({ toolCall }) {
  const [expanded, setExpanded] = useState(
    () => !toolCall?._truncated && !toolCall?._inputTruncated && !toolCall?.result?._truncated,
  );
  // 点卡片截图放大 = 共享图片组件里的应用灯箱(与聊天图片同一组件;Esc 相位与"关大图不停回复"
  // 的约定都在那边,见 ToolResultImages / ImageLightbox)。
  const result = toolCall.result;
  const images = Array.isArray(result?.images) ? result.images : [];
  const nameParts = (toolCall.name || '').split('__');
  const shortName = nameParts.pop() || toolCall.name;
  const serverName = nameParts[1] || '';
  const running = !result;
  const inputStr = toolCall.input && Object.keys(toolCall.input).length
    ? JSON.stringify(toolCall.input, null, 2) : '';
  return (
    <ToolCardShell
      toolName={toolCall.name}
      label={serverName || 'mcp'}
      status={running ? 'run' : result?.isError ? 'err' : 'ok'}
      Icon={Wrench}
      title={shortName}
      titleMono
      titleHint={toolCall.name}
      expanded={expanded}
      onToggle={() => setExpanded(!expanded)}
    >
      <div className="space-y-2">
        {inputStr && (
          <pre className="tc-block max-h-32">{inputStr}</pre>
        )}
        {result?.content && (
          <pre className={`tc-block whitespace-pre-wrap break-all max-h-64 ${result.isError ? 'tc-block-err' : ''}`}><Linkify text={result.content} /></pre>
        )}
        <ToolResultImages images={images} name={`${shortName} 结果`} />
      </div>
    </ToolCardShell>
  );
}

// Returns the rich card React element for a tool, or null when no
// specialty renderer exists for that tool name.
function renderRichToolCard(toolCall) {
  // 统一在分发层拦截中断合成终态(逐卡加分支必漏,新增专用卡自动覆盖)。
  // Skill 例外:SkillCard 自带中断态横幅(样式更贴合,保留)。Task/Agent 天然不进
  // (finalizePendingToolCalls 不给它们补 result,状态走 activeAgents/TaskCard)。
  if (toolCall.result?.interrupted && toolCall.name !== 'Skill') {
    return <InterruptedToolCard toolCall={toolCall} />;
  }
  // MCP 工具(mcp__server__tool):此前落 ToolCallsGroup 通用折叠,computer-use 截图
  // 等带图像块的结果在界面上完全不可见(用户反馈"工具调用时并没有显示图片")。
  // 通用卡:文本输出 + 图像块就地渲染。有专用卡的名称仍走下方 switch。
  if (toolCall.name.startsWith('mcp__')) return <McpToolCard toolCall={toolCall} />;
  switch (toolCall.name) {
    case 'Bash': return <BashCard toolCall={toolCall} />;
    case 'Edit':
    case 'MultiEdit':
    case 'Write': return <EditDiffCard toolCall={toolCall} />;
    case 'Read': return <ReadCard toolCall={toolCall} />;
    case 'Task':
    case 'Agent': return <TaskCard toolCall={toolCall} />;
    case 'Grep':
    case 'Glob': return <GrepGlobCard toolCall={toolCall} />;
    case 'WebSearch':
    case 'WebFetch': return <WebCard toolCall={toolCall} />;
    case 'Skill': return <SkillCard toolCall={toolCall} />;
    default: return null;
  }
}

// ─── Tool category config ──────────────────────────────────────
const CATEGORY_CONFIG = {
  // U9a:子代理派发(Task/Agent)是特殊调用,折叠条里单列强调色分组 + 头部徽章,
  // 不再与普通工具混在 "调用" 里无从分辨。r158:色取主题强调色,不用固定紫色。
  agent: {
    label: '子代理',
    icon: Bot,
    color: 'text-accent',
    bg: 'bg-accent-subtle',
    border: 'border-accent-muted',
  },
  skill: {
    label: '读取',
    icon: BookOpen,
    color: 'text-ink-muted',
    bg: 'bg-canvas-warm',
    border: 'border-canvas-deep',
  },
  write: {
    label: '写入',
    icon: Pencil,
    color: 'text-accent',
    bg: 'bg-accent-subtle',
    border: 'border-accent-muted',
  },
  call: {
    label: '调用',
    icon: Wrench,
    color: 'text-ink-soft',
    bg: 'bg-canvas-warm',
    border: 'border-canvas-deep',
  },
};

const TOOL_ICONS = {
  Bash: Terminal,
  Read: FileText,
  Edit: Edit3,
  Write: FileText,
  Grep: Search,
  WebSearch: Globe,
  WebFetch: Globe,
  Agent: Wrench,
};

function getToolIcon(name) {
  return TOOL_ICONS[name] || Wrench;
}

function formatTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

// ─── Copy Button ───────────────────────────────────────────────
// r354 M3: 全宽度统一 28×28px 轻边框纯图标方钮 + 14px 图标，复制切勾选约 1.5s 自动复原，始终拷贝完整原始 Markdown。
function CopyButton({ text }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  const handleCopy = async () => {
    if (await copyText(text)) {
      clearTimeout(timerRef.current); // 连点复制:清旧 timer,保住新状态的完整时长
      setCopied(true);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    }
  };
  return (
    <button
      type="button"
      onClick={handleCopy}
      data-copied={copied ? '1' : undefined}
      className={TURN_ACTION_ICON_BTN_CLS}
      title={copied ? '已复制' : '复制'}
      aria-label="复制"
    >
      {copied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
    </button>
  );
}

// AskUserQuestion 在 -p mode 被 CLI reject(headless 禁用),hook 把用户选项以
// `deny + reason="[用户已通过界面回答]\n..."` 反馈给模型 → CLI 写 jsonl 时
// result.isError=true。Bug #3:气泡显示"1 错误"很误导,实际上用户已经成功答题。
function isAskAnswered(toolCall) {
  if (toolCall?.name !== 'AskUserQuestion') return false;
  const content = toolCall?.result?.content;
  const text = typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content.map((c) => c?.text || '').join('') : '');
  return /^\s*\[用户已通过界面回答\]/.test(text);
}

// O1: ExitPlanMode 在 headless 下被 hook deny 收尾(批准计划的正常机制),
// isError=true 是机制副作用而非失败。识别批准 reason → 渲染"✅ 计划已批准"。
function isPlanApproved(toolCall) {
  if (toolCall?.name !== 'ExitPlanMode') return false;
  const content = toolCall?.result?.content;
  const text = typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content.map((c) => c?.text || '').join('') : '');
  return /用户已批准此计划/.test(text);
}

// O1 孪生:计划审批里「需要修改(追加反馈)」和「取消」都走 deny+feedback → CLI 写 isError=true,
// 但都是正常流程不是失败。后端 deny message 固定含尾串「再次调用 ExitPlanMode 重新提交」(refine
// 指引),取消额外以「用户取消计划」开头。据此把两者从错误态摘除并给友好文案。真正的工具失败文本
// 不含该尾串,仍正确显红。
function planDenyState(toolCall) {
  if (toolCall?.name !== 'ExitPlanMode') return null;
  const content = toolCall?.result?.content;
  const text = typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content.map((c) => c?.text || '').join('') : '');
  if (!toolCall?.result?.isError || !/再次调用 ExitPlanMode 重新提交/.test(text)) return null;
  return /^\s*用户取消计划/.test(text) ? 'cancelled' : 'refining';
}

// r154:展开后工具条目的状态(data-entry-state),与 ToolCallRow 的 hasError 同口径 ——
// 已回答的提问 / 已批准的计划 / 计划被拒(修改或取消)虽然 isError,但属正常流程,不算出错。
function entryStateOf(toolCall) {
  const r = toolCall?.result;
  if (!r) return 'running';
  if (r.interrupted) return 'stopped';
  if (r.isError && !isAskAnswered(toolCall) && !isPlanApproved(toolCall) && !planDenyState(toolCall)) return 'error';
  return 'done';
}

// ─── Single Tool Call Row ──────────────────────────────────────
function ToolCallRow({ toolCall, onRetryTool, hoverOnly = false }) {
  const [expanded, setExpanded] = useState(false);
  const Icon = getToolIcon(toolCall.name);
  const askAnswered = isAskAnswered(toolCall);
  const planApproved = isPlanApproved(toolCall);
  const planDeny = planDenyState(toolCall); // 'refining'(追加修改)| 'cancelled'(取消)| null
  const hasError = toolCall.result?.isError && !askAnswered && !planApproved && !planDeny;
  const preview = cardTitlePreview(toolCall.input);
  const status = !toolCall.result ? 'run'
    : toolCall.result.interrupted ? 'stopped'
      : hasError ? 'err' : 'ok';
  let meta = null;
  if (toolCall.result) {
    if (hasError) meta = <span className="text-error">错误</span>;
    // 停止补的合成终态:未回执工具被掐断,显示"已停止"而非绿勾冒充完成
    else if (toolCall.result.interrupted) meta = <span>已停止</span>;
    else if (planApproved) meta = <span className="text-success inline-flex items-center gap-1"><Check size={14} className="shrink-0" /><span>计划已批准</span></span>;
    else if (planDeny === 'refining') meta = <span className="text-accent">准备修改</span>;
    else if (planDeny === 'cancelled') meta = <span>已取消</span>;
    else if (askAnswered) meta = <span className="text-success">已答</span>;
  }

  return (
    <ToolCallWithRetry toolCall={toolCall} onRetryTool={onRetryTool} hoverOnly={hoverOnly}>
      <ToolCardShell
        toolName={toolCall.name}
        status={status}
        Icon={Icon}
        title={preview}
        titleMono
        meta={meta}
        expanded={expanded}
        onToggle={() => setExpanded(!expanded)}
      >
        <div className="space-y-2 animate-fade-in">
          <div>
            <div className="tc-label">输入</div>
            <pre className="tc-block max-h-32">
              {JSON.stringify(toolCall.input, null, 2)}
            </pre>
          </div>
          {toolCall.result && (
            <div>
              <div className="tc-label">
                结果 {hasError && <span className="text-error">错误</span>}
              </div>
              <pre className={`tc-block max-h-48 ${hasError ? 'tc-block-err' : ''}`}>
                {typeof toolCall.result.content === 'string'
                  ? toolCall.result.content.slice(0, 4000)
                  : JSON.stringify(toolCall.result.content, null, 2)?.slice(0, 4000)}
              </pre>
              {/* r132:通用兜底卡也要出图(以前只有 MCP 卡出图,其它工具读到的图全丢) */}
              <ToolResultImages images={toolCall.result.images} name={toolCall.name || '结果'} className="mt-2" />
            </div>
          )}
        </div>
      </ToolCardShell>
    </ToolCallWithRetry>
  );
}

// TASK_TOOL_NAMES / rebuildTodosFromTaskCalls 已抽到 ../utils/todos.js,
// 与 App.jsx 的 currentTodos 共用同一份重建算法(BK-8a)。

// 任务清单渲染器(TodoListCard)已移除:清单统一只在输入框上方的常驻面板
// (App.jsx currentTodos → TodoPanel)显示,对话流内不再内联,避免一份清单两处重复。

// ─── Tool Calls Group (collapsed by category) ─────────────────
function ToolCallsGroup({ toolCalls, onRetryTool }) {
  const [expanded, setExpanded] = useState(false);
  const turnActive = useContext(TurnActiveContext);
  const prevActiveRef = useRef(turnActive);
  useEffect(() => {
    if (prevActiveRef.current && !turnActive) setExpanded(false);
    prevActiveRef.current = turnActive;
  }, [turnActive]);

  // Group by category. U9a:Task/Agent 按名字强制归入 agent 组(其 category
  // 兜底是 'call',单看 category 分不出子代理)。
  const groups = { agent: [], skill: [], write: [], call: [] };
  for (const tc of toolCalls) {
    const cat = (tc.name === 'Task' || tc.name === 'Agent') ? 'agent' : (tc.category || 'call');
    (groups[cat] || (groups.call)).push(tc);
  }

  const totalCalls = toolCalls.length;
  // 排除已答的 AskUserQuestion:CLI 写 isError=true 是 headless reject 副作用,
  // 用户实际通过 GUI picker 提交了答案,不算错误(Bug #3)。
  const errorCount = toolCalls.filter((tc) => tc.result?.isError && !isAskAnswered(tc) && !isPlanApproved(tc)).length;

  // Build summary line
  const summaryParts = [];
  for (const [cat, items] of Object.entries(groups)) {
    if (items.length > 0) {
      const cfg = CATEGORY_CONFIG[cat];
      summaryParts.push(`${items.length} ${cfg.label}`);
    }
  }

  // 同 TodoListCard:不自带 fade-up,避免固化重挂时重放入场动画导致闪烁。
  // r162:去掉左侧灰条(对齐 Claude 桌面版:折叠行直接贴着正文左缘,层级靠展开内容的缩进表达);
  // 头行用 -ml-1.5 + pl-1.5 把悬停底色向左多伸 6px,图标与正文左缘仍对齐。
  return (
    <div>
      {/* Header — always visible (r349 M6: 纯文字大一档 13px 无前置图标与箭头) */}
      <button
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded ? 'true' : 'false'}
        className="cg-fold w-[calc(100%+0.375rem)] flex items-center gap-2 -ml-1.5 pl-1.5 pr-3 py-1.5 hover:bg-canvas-warm/40 rounded-md transition-colors text-left cursor-pointer text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-normal font-body"
      >
        <span>
          {totalCalls} 次工具调用
        </span>
        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono">
          ({summaryParts.join(', ')})
        </span>
        {groups.agent.length > 0 && (
          <span className="text-[length:var(--fs-meta)] leading-[1.2] text-accent bg-accent-subtle border border-accent-muted rounded px-1.5 py-px font-mono flex items-center gap-1 shrink-0">
            <Bot size={14} /> 含 {groups.agent.length} 个子代理调用
          </span>
        )}
        {errorCount > 0 && (
          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error ml-auto">{errorCount} 错误</span>
        )}
      </button>

      {/* Expanded: show all tool calls grouped by category */}
      {expanded && (
        <div className="pl-3 pr-2 pt-1 pb-2 space-y-3 animate-fade-in">
          {Object.entries(groups).map(([cat, items]) => {
            if (items.length === 0) return null;
            const cfg = CATEGORY_CONFIG[cat];
            const CatIcon = cfg.icon;
            return (
              <div key={cat}>
                <div className="flex items-center gap-1.5 mb-1.5">
                  <CatIcon size={14} className={cfg.color} />
                  <span className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium ${cfg.color}`}>
                    {cfg.label} ({items.length})
                  </span>
                </div>
                <div className="space-y-1">
                  {items.map((tc, i) => (
                    <HydratedToolCall key={tc.id || i} toolCall={tc}>
                      {(hydratedTc) => {
                        // Use the rich specialty card (BashCard/EditDiffCard/...)
                        // when one exists — each is independently collapsible.
                        // Falls back to generic ToolCallRow for unknown tools.
                        const rich = renderRichToolCard(hydratedTc);
                        return rich
                          ? (
                            <ToolCallWithRetry toolCall={hydratedTc} onRetryTool={onRetryTool}>
                              {rich}
                            </ToolCallWithRetry>
                          )
                          : <ToolCallRow toolCall={hydratedTc} onRetryTool={onRetryTool} />;
                      }}
                    </HydratedToolCall>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// r352 M1 / r355: 时间线内无框思考正文块（默认单行折叠，点击思考文本或按钮均可展开/收起，rAF scrollHeight 校准）
function TimelineThinkingBlock({ content, live = false }) {
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  const { weightedLen, lines } = useMemo(() => estimateThinkingCjkWeightedLen(text), [text]);
  const [fullOpen, setFullOpen] = useState(false);
  const [needsExpand, setNeedsExpand] = useState(() => weightedLen > 40 || lines > 1);
  const textRef = useRef(null);
  const turnActive = useContext(TurnActiveContext);
  const prevActiveRef = useRef(turnActive);
  useEffect(() => {
    if (prevActiveRef.current && !turnActive) setFullOpen(false);
    prevActiveRef.current = turnActive;
  }, [turnActive]);

  useEffect(() => {
    const el = textRef.current;
    if (!el || fullOpen) return undefined;
    let rafId = null;
    const measure = () => {
      rafId = null;
      if (!textRef.current) return;
      const overflowing = textRef.current.scrollHeight > textRef.current.clientHeight + 1;
      setNeedsExpand((prev) => (prev === overflowing ? prev : overflowing));
    };
    const schedule = () => {
      if (rafId != null) return;
      rafId = requestAnimationFrame(measure);
    };
    schedule();
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(schedule);
      ro.observe(el);
    }
    return () => {
      if (rafId != null) cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [text, fullOpen]);

  const canToggle = needsExpand || fullOpen;
  const handleClick = () => {
    if (!canToggle) return;
    try {
      const sel = window.getSelection?.();
      const box = textRef.current;
      if (sel && sel.toString().length > 0 && box) {
        const inBox = (sel.anchorNode && box.contains(sel.anchorNode))
          || (sel.focusNode && box.contains(sel.focusNode));
        if (inBox) return;
      }
    } catch {}
    setFullOpen((v) => !v);
  };
  const handleKeyDown = (e) => {
    if (canToggle && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      setFullOpen((v) => !v);
    }
  };

  return (
    <div data-entry-live={live ? 'true' : undefined} className="min-w-0">
      <div
        ref={textRef}
        role={canToggle ? 'button' : undefined}
        tabIndex={canToggle ? 0 : undefined}
        aria-expanded={canToggle ? fullOpen : undefined}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        className={`thinking-block text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-normal text-ink-muted whitespace-pre-wrap break-words font-body ${
          !fullOpen ? 'cgui-thinking-clamp' : ''
        } ${canToggle ? 'cursor-pointer hover:text-ink-soft transition-colors' : ''}`}
      >
        {text}
      </div>
      {canToggle && (
        <button
          type="button"
          onClick={() => setFullOpen((v) => !v)}
          className="mt-1 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint hover:text-ink font-body transition-colors cursor-pointer"
        >
          {fullOpen ? '收起' : '展开全部'}
        </button>
      )}
    </div>
  );
}

// r361a (P0-THINK-01): 抽离 WorkGroup 内部时间线列表供底部 StreamingStatusLine 可展开兜底面板复用，零改变 WorkGroup DOM 结构。
export function WorkTimelineItems({ items, liveBlock = null, onRetryTool = null }) {
  const list = Array.isArray(items) ? items : [];
  return (
    <ToolTimelineVariantContext.Provider value="timeline">
      <div className="cgui-work-timeline space-y-2" data-work-timeline="">
        {list.map((b, i) => {
          if (!b) return null;
          if (b.type === 'thinking') {
            return <TimelineThinkingBlock key={`th-${i}`} content={b.content} live={b === liveBlock} />;
          }
          const tc = b.toolCall;
          if (!tc) return null;
          return (
            <HydratedToolCall key={tc.id || `t-${i}`} toolCall={tc}>
              {(hydratedTc) => {
                const rich = renderRichToolCard(hydratedTc);
                return (
                  <div data-entry-state={entryStateOf(hydratedTc)}>
                    {rich
                      ? <ToolCallWithRetry toolCall={hydratedTc} onRetryTool={onRetryTool} hoverOnly>{rich}</ToolCallWithRetry>
                      : <ToolCallRow toolCall={hydratedTc} onRetryTool={onRetryTool} hoverOnly />}
                  </div>
                );
              }}
            </HydratedToolCall>
          );
        })}
      </div>
    </ToolTimelineVariantContext.Provider>
  );
}

// ─── Cowork WorkGroup (一段正文之前的思考+工具唯一合并折叠组)──────────
// r352 M1 / r361b: 合并折叠 + 动作化聚合摘要 + 正文同字号(14px) + 零图标零箭头 + 展开左 1px 细竖线时间线 + 折叠态行末紧凑缩略条。
function WorkGroup({ groupKey = '', items, expanded, onToggle, onRetryTool, movedIds = null, liveBlock = null, liveLabel = null, liveExtra = null, startedAt = null }) {
  const errorCount = items.reduce((n, b) => (
    n + (b.type === 'tool_use' && b.toolCall && entryStateOf(b.toolCall) === 'error' ? 1 : 0)
  ), 0);
  const groupSummary = useMemo(() => summarizeWorkGroup(items), [items]);
  const hosting = !!liveLabel;
  const ownerSid = useContext(TaskOwnerContext);
  const turnSummaryCtx = useContext(TurnSummaryContext);
  const summarySid = turnSummaryCtx?.sessionId || ownerSid || null;
  const liveToolSummaries = useStreamProgressStore((s) => (summarySid ? (s.toolSummariesBySid[summarySid] || EMPTY_TOOL_SUMMARIES) : EMPTY_TOOL_SUMMARIES));
  const naturalSummary = useMemo(
    () => resolveWorkGroupSummary(items, liveToolSummaries, turnSummaryCtx?.historyToolSummaries || null),
    [items, liveToolSummaries, turnSummaryCtx?.historyToolSummaries],
  );
  const fgTasks = useStore((s) => s.fgTasks);
  const moveTarget = expanded ? null : foregroundMoveTarget(items, fgTasks, ownerSid, movedIds);
  const showDiffStat = !hosting && (groupSummary.additions > 0 || groupSummary.deletions > 0);
  return (
    <div
      data-work-group=""
      data-work-group-state={expanded ? 'open' : 'closed'}
      data-work-group-live={hosting ? 'true' : 'false'}
      className="cgui-wg-head-scope"
    >
      <div className="w-[calc(100%+0.375rem)] min-w-0 flex items-center gap-1.5 -ml-1.5 pr-1">
        <button
          type="button"
          data-work-group-head=""
          aria-expanded={expanded ? 'true' : 'false'}
          onClick={onToggle}
          className="cg-fold flex-1 min-w-0 flex items-center gap-2 pl-1.5 pr-2 py-1 hover:bg-canvas-warm/40 rounded-md transition-colors text-left cursor-pointer text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-normal font-body"
        >
          {hosting
            ? (liveExtra
              ? <><LiveStatusLine label={liveLabel} startedAt={startedAt} sessionId={summarySid} className="min-w-0" />{liveExtra}<span className="flex-1" /></>
              : <LiveStatusLine label={liveLabel} startedAt={startedAt} sessionId={summarySid} className="flex-1" />)
            : (
              <>
                <span className="min-w-0 flex-1 overflow-hidden whitespace-nowrap cgui-fold-summary-fade text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-normal font-body">
                  {naturalSummary || groupSummary.text}
                </span>
                {showDiffStat && (
                  <span data-work-group-diff="" className="shrink-0 inline-flex items-center gap-1.5 font-mono text-[length:var(--fs-meta)] leading-[1.2] tabular-nums">
                    {groupSummary.additions > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{groupSummary.additions}</span>}
                    {groupSummary.deletions > 0 && <span className="text-red-500 dark:text-red-400">-{groupSummary.deletions}</span>}
                  </span>
                )}
              </>
            )}
        </button>
        <WorkGroupMediaStrip groupKey={groupKey} expanded={expanded} />
        {moveTarget && <MoveToBgButton toolCall={moveTarget.toolCall} sessionId={moveTarget.sessionId} />}
        {/* 出错标记:只有红点、不带文字,数目在悬停提示里 */}
        {errorCount > 0 && (
          <span
            data-work-group-error=""
            role="img"
            aria-label={`${errorCount} 个工具调用出错`}
            title={`${errorCount} 个工具调用出错`}
            className="shrink-0 w-1.5 h-1.5 rounded-full bg-error"
          />
        )}
      </div>
      {expanded && (
        <div className="pl-3 pr-2 pt-1 pb-2 animate-fade-in">
          <WorkTimelineItems items={items} liveBlock={liveBlock} onRetryTool={onRetryTool} />
        </div>
      )}
    </div>
  );
}

// 思考链折叠(自管展开态,WKWebView <summary> 坑规避,供遗留无 blocks 路径与外部引用兼容)。
function ThinkingFold({ content, live = false }) {
  const [open, setOpen] = useState(false);
  const turnActive = useContext(TurnActiveContext);
  const prevActiveRef = useRef(turnActive);
  useEffect(() => {
    if (prevActiveRef.current && !turnActive) setOpen(false);
    prevActiveRef.current = turnActive;
  }, [turnActive]);
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  return (
    <div className="mb-1" data-entry-live={live ? 'true' : undefined}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open ? 'true' : 'false'}
        className={`cg-fold flex items-center gap-1.5 text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-normal cursor-pointer font-body w-full text-left py-1 ${live ? 'entry-live' : ''}`}
      >
        <span className="truncate">{thinkingLabel(text)}</span>
      </button>
      {open && (
        <div className="pl-3 pr-2 pt-1 pb-2">
          <div className="cgui-work-timeline">
            <TimelineThinkingBlock content={text} live={live} />
          </div>
        </div>
      )}
    </div>
  );
}

// ─── 条带折叠(2026-09-13;r122 2026-09-21 起自动折叠改为可选、默认关)──────────
// 一轮问答 = 一条条带:可折段(kind==='group')收起时只留一行摘要,正文段与
// task/workflow/skill/skilldoc 段恒显不折(R114:工作流/子代理跑到哪一步必须看得见)。
// r159(2026-11-07)起摘要行与「过程块自动折叠」开关都不再显示,整轮恒展开,只留各工作组自己的头行开合。
// 用 context 而不是新 prop —— 红线 I2「既有导出签名零改动」:CoworkBlocks 的 props 是它
// 对外签名的一部分,加参数即改签名;context 是既有代码里反复使用的旁路(TaskOwnerContext…)。
export const StripRoundContext = React.createContext({ forceOpen: false, headless: false, summary: null });
export const StripAutoContext = React.createContext(false);      // true = 本轮异常收尾/整轮展开
export const StripHeadlessContext = React.createContext(false);  // true = 不渲染摘要行(⚡并入的非首段)
export const StripSummaryContext = React.createContext(null);    // 整轮摘要覆盖(⚡在途,首段用)
export const StripUsageCallsContext = React.createContext(null); // 本轮 usageCalls(直播期恒 null)
// r152a:本回合起流时刻。只有正在生成的回合给值,其余(历史轮、子代理窗口)都是 null。
// r154 起头行静态、不再读它(用时挪到底部状态行);导出与 Provider 保留,签名不变。
export const StripStartedAtContext = React.createContext(null);
// r157:流式气泡的「实时状态行宿主」开关。App 在主会话流式气泡外包 Provider,值 = { stopping, compacting };
// r244 起子代理页面也给它在跑的那一轮包同一种值(另带 startedAt = 子代理起跑时刻),与主会话同一套显示。
// 其它地方(历史轮)拿到默认 null → 行为与改动前完全一样。
// 有值且本轮在生成时:工作组一律默认收起,最后一个组的头行是否承载状态行由 isLiveLineHostedByGroup 定。
// 提问 / 计划 / 权限卡由输入框上方的 PermissionPrompt 画,不在组里,折叠不影响它们。
// r186:重接(历史回合画在跑的那一轮)时,App 只给那一个历史回合包 { reattach: true, stopping, compacting,
// label, startedAt, headExtra };label / startedAt / headExtra 可缺省(缺省 = 按本组 blocks 取词、本回合起点、无附加)。
export const LiveHostContext = React.createContext(null);
// r244:回合读「与回合绑定的全局状态」(异常收尾记录 roundStrip)用的会话标识。默认 null = 用回合自己带的 sessionId
// (主会话页面不变)。子代理页面给子代理自己的标识 —— 子代理转写里每条记录带的是母会话编号,不覆盖就会读到母会话的
// 异常收尾记录。只管这一类状态:卡片归属(TaskOwnerContext)与转发仍用回合自己的 sessionId。
export const TurnStateSessionContext = React.createContext(null);
// r352 M1: 旁路传递当前回合展开态桥接上下文（不改 CoworkBlocks 既有 props 签名）
export const WorkGroupExpandMetaContext = React.createContext({ bucketKey: null, turnUuid: null });
// r363 M1: 旁路传递当前回合会话标识与历史 toolSummaries（保持 CoworkBlocks 既有导出签名零改动）
export const TurnSummaryContext = React.createContext({ sessionId: null, historyToolSummaries: null });
// r396 (BUG-03): 旁路传递当前回合是否处于活跃生成/重接态（不改 CoworkBlocks 既有 props 签名）
export const TurnActiveContext = React.createContext(false);

// ─── CoworkBlocks:母会话 + 子代理共用的有序 blocks 渲染(单一渲染路径)──
// 非聊天模式 → cowork 分组折叠(WorkGroup);聊天模式 → 维持现状(思考小折叠 +
// 工具折成"执行了 N 步操作"一行)。Task/Skill/技能文档独立成段(折叠外醒目渲染)。
// 折叠展开态 = 用户手动覆盖 ?? 是否活跃段(活跃段随流实时展开,正文落地自动收起)。
export function CoworkBlocks({
  blocks, isLive = false, onRetryTool,
  dockKeyPrefix = 'blocks', trailing = null,
  chatMode = false, chatExpanded = false, chatFoldBar = null, chatUnfoldBar = null,
  blockBase = 0,
}) {
  const [override, setOverride] = useState(() => new Map());       // 仅无外部持久桶时兜底的局部展开态
  const [, setRenderTick] = useState(0);
  // r159:总摘要行(扳手 + 最近工具标题)与「过程块自动折叠」开关都去掉了,过程块恒展开。
  // store 的 autoFoldProcess 与 StripAutoContext / StripHeadlessContext 的导出、Provider 都保留(只是这里不再读)。
  // 工作流卡片的归属会话(与 TaskCard 同一把:fork 复制出的卡片共享 tool_use.id)。
  const ownerSid = useContext(TaskOwnerContext);
  // 条带的输入(旁路 context,不改 props):
  const injectedSummary = useContext(StripSummaryContext);
  const usageCalls = useContext(StripUsageCallsContext);
  const liveHost = useContext(LiveHostContext);
  const roundStartedAt = useContext(StripStartedAtContext);
  const expandMeta = useContext(WorkGroupExpandMetaContext);
  // 点开工作流内层助手:卡片只负责水合并回调,落到哪个窗格由这里定(与 TaskCard 的
  // openAgentView 同款,取渲染所在/焦点 pane)——卡片自己读 activeTabIndex 会分屏串扰。
  const openWfAgent = (key) => { const st = useStore.getState(); st.setViewingAgent(st.activeTabIndex, key); };
  // 思考小折叠的展开态归 ThinkingFold 自己管(叶子 state),这里不再持有 —— 展开一块
  // 不必重渲整个 CoworkBlocks 子树。
  const list = Array.isArray(blocks) ? blocks : [];
  // r198:本轮调用里状态库记为"已转到后台"的(两个窗格开同一会话时,没收到工具结果的窗格靠它展开组、收起按钮)。
  // 选择器返回字符串(基本类型):没变化不重渲染(#185 同族)。必须在下面聊天模式的提前返回之前调用。
  const toolIds = list.filter((b) => b && b.type === 'tool_use' && b.toolCall && b.toolCall.id).map((b) => b.toolCall.id);
  const movedKey = useStore((s) => movedIdsKey(s.bgTasks, toolIds, ownerSid));
  const movedIds = useMemo(() => new Set(movedKey ? movedKey.split(',') : []), [movedKey]);
  const reattachHostPre = !!liveHost?.reattach;
  const hostModePre = !!liveHost && (isLive || reattachHostPre);
  let pendingToolId = null;
  if (hostModePre && !chatMode) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const b = list[i];
      if (b?.type === 'tool_use' && b.toolCall && !b.toolCall.result && b.toolCall.id) {
        pendingToolId = b.toolCall.id;
        break;
      }
    }
  }
  const pendingAgentSummary = useStore((s) => (pendingToolId ? (s.activeAgents[pendingToolId]?.progressSummary || '') : ''));
  const pendingAgentUsage = useStore((s) => (pendingToolId ? (s.activeAgents[pendingToolId]?.progressUsage || null) : null));
  // r393:外部持久桶退出活跃态时清掉兜底 override。Hook 必须声明在 chatMode 提前返回之前，
  // 否则 chatMode 切换时 Hook 调用顺序变化会触发 React Rules of Hooks 报错（react-hooks/rules-of-hooks）。
  const turnActive = useContext(TurnActiveContext);
  const hostLive = isLive || !!liveHost || turnActive;
  const prevHostLiveRef = useRef(hostLive);
  useEffect(() => {
    if (prevHostLiveRef.current && !hostLive) {
      setOverride((p) => (p.size > 0 ? new Map() : p));
    }
    prevHostLiveRef.current = hostLive;
  }, [hostLive]);

  // r349 M6: 纯聊天模式彻底精简 —— 仅保留纯净正文（Markdown）与报错原文，
  // 隐藏全部思考折叠、工具调用、子代理、技能、工作流与旧折叠条（必答阻断态由 ChatInput 条件渲染强制放行）。
  if (chatMode) {
    void chatExpanded;
    void chatFoldBar;
    void chatUnfoldBar;
    const out = [];
    const lastIdx = list.length - 1;
    list.forEach((b, i) => {
      if (b.type === 'text' && b.content) {
        out.push(b.errorText
          ? <ErrorPlainText key={`b-${i}`} text={b.content} />
          : <MarkdownRenderer key={`b-${i}`} content={b.content} dockKeyPrefix={`${dockKeyPrefix}:${i}`} isStreaming={isLive && i === lastIdx} />);
      }
    });
    return <div data-strip-root data-strip-state="off" className="space-y-2">{out}{trailing}</div>;
  }

  // 非聊天模式:cowork 分组折叠。每段正文前连续的思考+通用工具打包成一个 WorkGroup。
  const segments = groupCoworkBlocks(list);
  // r186:重新接上一条在跑的回合、内容由历史回合画时,App 只给「正在跑的那一轮」的历史回合包一层
  // reattach:true 的宿主值 —— 它按「正在生成」对待头行承载(isLive 本身不变:正文 / 思考的流式样式不动)。
  const reattachHost = !!liveHost?.reattach;
  // r386:并入切段后流式气泡是多个 TurnBubble(非末段 uuid='streaming-<i>'、isLive=false),
  // 但它们同样挂在 LiveHostContext 下,折叠态应与末段共用同一流式桶(不再去读从未写入的回合表键)。
  const liveTurnHost = isLive || reattachHost;
  const activeKey = activeGroupKey(segments, liveTurnHost);
  // r157:流式气泡(有 LiveHostContext:主会话流式气泡,r244 起也有子代理页面在跑的那一轮)里活跃组默认收起,
  // 头行按唯一判定承载实时状态行;没有该 context 的回合仍是活跃组默认展开。
  const hostMode = !!liveHost && liveTurnHost;
  // 宿主值带 label(r186 重接:词取自重新接上的流,与原来底部那行同源)时用它,否则按本组 blocks 取词。
  const baseHostLabel = hostMode && isLiveLineHostedByGroup({
    blocks: list, stopping: !!liveHost.stopping, compacting: !!liveHost.compacting, chatMode,
  }) ? (liveHost.label || liveLabelFromBlocks({ blocks: list, stopping: !!liveHost.stopping, compacting: !!liveHost.compacting })) : null;
  const hostLabel = (() => {
    if (!baseHostLabel || baseHostLabel.phase !== 'tool') return baseHostLabel;
    const cleanProg = sanitizeProgressText(pendingAgentSummary, 120);
    const usageText = formatTaskProgressUsage(pendingAgentUsage);
    if (!cleanProg && !usageText) return baseHostLabel;
    return {
      ...baseHostLabel,
      ...(cleanProg ? { verb: '', object: cleanProg } : {}),
      ...(usageText ? { usageText } : {}),
    };
  })();
  // 条带(§3.1/D.1):原 div.space-y-2 变成条带根,每个段包一层带 data-strip-item 的 div
  // (便于测试数数目)。r159 起没有摘要行、整轮恒展开;段序 = groupCoworkBlocks 的输出序,一个不重排。
  // 摘要只用来写根上的 data-strip-* 属性;优先用上层注入的**整轮**数值。
  const summary = injectedSummary || stripSummary(list, usageCalls);
  const hasFold = summary.steps > 0;
  const out = segments.map((seg) => {
    const body = (() => {
      switch (seg.kind) {
        case 'text':
          // r183:报错原文块(errorText 标记)原样显示,不交给 Markdown。seg.index 是它在 list 里的下标。
          // r354 M2: 仅当本轮正在流式且该文本块是 list 末块时透传 isStreaming=true，前序已完成文本块立即定稿零防抖。
          if (list[seg.index]?.errorText) return <ErrorPlainText text={seg.content} />;
          return <MarkdownRenderer content={seg.content} dockKeyPrefix={`${dockKeyPrefix}:${seg.index}`} isStreaming={isLive && seg.index === list.length - 1} />;
        case 'task':
          return (
            <ToolCallWithRetry toolCall={seg.toolCall} onRetryTool={onRetryTool} hoverOnly>
              <TaskCard toolCall={seg.toolCall} />
            </ToolCallWithRetry>
          );
        case 'workflow':
          return (
            <WorkflowCard toolUseId={seg.toolCall.id} ownerSessionId={ownerSid}
              toolCall={seg.toolCall} onOpenAgent={openWfAgent} />
          );
        case 'skill': {
          const latest = seg.calls[seg.calls.length - 1];
          return (
            <HydratedToolCall toolCall={latest}>
              {(hydratedTc) => {
                const nextCalls = seg.calls.length > 1
                  ? seg.calls.map((c) => (c === latest || (c?.id && c.id === hydratedTc?.id) ? hydratedTc : c))
                  : [hydratedTc];
                return (
                  <ToolCallWithRetry toolCall={hydratedTc} onRetryTool={onRetryTool} hoverOnly>
                    <SkillCard toolCall={hydratedTc} calls={nextCalls} />
                  </ToolCallWithRetry>
                );
              }}
            </HydratedToolCall>
          );
        }
        case 'skilldoc':
          return (
            <HydratedToolCall toolCall={seg.toolCall}>
              {(hydratedTc) => (
                <ToolCallWithRetry toolCall={hydratedTc} onRetryTool={onRetryTool} hoverOnly>
                  <SkillCard toolCall={hydratedTc} nameOverride={seg.name} subLabel="读取技能文档" />
                </ToolCallWithRetry>
              )}
            </HydratedToolCall>
          );
        case 'group': {
          // r396 (BUG-05): 解耦转后台命令与外层 WorkGroup 自动展开，避免消息排队触发转后台时误弹开折叠条。
          const autoOpen = resolveWorkGroupDefaultOpen({ hostMode, turnActive, segKey: seg.key, activeKey });
          // r386:折叠态按组在整轮 blocks 中的绝对首块下标存(段起点偏移 + 段内下标),
          // 并入切段/锚点冻结让块在两段之间移动时,同一组仍落同一个键;新组不会撞上旧组的键。
          const foldKey = seg.key + (Number.isInteger(blockBase) && blockBase > 0 ? blockBase : 0);
          const hasBackingStore = Boolean((hostLive && expandMeta?.bucketKey) || (!hostLive && expandMeta?.turnUuid));
          const persisted = hostLive
            ? getLiveWorkGroupExpanded(expandMeta?.bucketKey, foldKey)
            : getWorkGroupExpanded(expandMeta?.turnUuid, foldKey);
          const wantOpen = hasBackingStore
            ? (persisted !== undefined ? persisted : autoOpen)
            : (override.has(foldKey) ? override.get(foldKey) : autoOpen);
          const expanded = wantOpen;
          const isHostingThis = Boolean(hostLabel && seg.key === activeKey);
          return (
            <WorkGroup
              groupKey={String(seg.key)}
              items={seg.items}
              expanded={expanded}
              onToggle={() => {
                const nextVal = !expanded;
                if (hasBackingStore) {
                  if (hostLive && expandMeta?.bucketKey) {
                    setLiveWorkGroupExpanded(expandMeta.bucketKey, foldKey, nextVal);
                  } else {
                    setWorkGroupExpanded(expandMeta.turnUuid, foldKey, nextVal);
                  }
                  setRenderTick((t) => t + 1);
                } else {
                  setOverride((p) => { const n = new Map(p); n.set(foldKey, nextVal); return n; });
                }
              }}
              onRetryTool={onRetryTool}
              movedIds={movedIds}
              liveBlock={isLive ? list[list.length - 1] || null : null}
              liveLabel={isHostingThis ? hostLabel : null}
              liveExtra={isHostingThis ? (liveHost.headExtra || null) : null}
              startedAt={liveHost?.startedAt ?? roundStartedAt}
            />
          );
        }
        default:
          return null;
      }
    })();
    return (
      <div key={`seg-${seg.key}`} data-strip-item={seg.kind}>
        {body}
      </div>
    );
  });

  return (
    <div
      data-strip-root
      data-strip-state={hasFold ? 'open' : 'none'}
      // 无 usageCalls 时写空串(而不是不写属性):"有属性但为空"与"没这功能"要能区分。
      data-strip-rounds={summary.rounds == null ? '' : String(summary.rounds)}
      data-strip-steps={String(summary.steps)}
      className="space-y-2"
    >
      {out}{trailing}
    </div>
  );
}

// ─── Usage Display ─────────────────────────────────────────────
// r244d:hideCost(子代理页面经消息列表传入)—— 只显示 token 与命中率;金额与费用说明(「未定价」之类)都不画,金额只在任务卡上。
function UsageDisplay({ message, hideCost = false }) {
  // hook 必须无条件调用:移到 early return 之前(原在 if(!usage)return 之后=条件调用 hook,
  // usage 有无切换时 hooks 数量变→React 崩;ESLint rules-of-hooks 抓出的真隐患)。
  const provider = useStore((s) => s.currentProvider);
  usePricingVersion(); // r148:查价数据(价目 / 用户单价 / 计费方式)晚到时,这条金额自己重算一次
  const usage = message?.usage;
  if (!usage) return null;
  const model = message.model;
  const costUsd = message.costUsd;
  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const rateInfo = resolveTurnRateInfo(message);
  const rateText = formatTokenRate(rateInfo?.tps);
  const rateTooltip = formatRateTooltip(rateInfo);
  const usageRateTitleSuffix = formatUsageLineRateSuffix(rateInfo);
  // 计费唯一入口:带 message 是为了 usageCalls(逐次 API 调用各自的时刻)—— 分时段价的
  // 模型必须按每次调用自己的时间戳判档,汇总后的 usage 拆不回"哪一段在什么时刻"。
  const cost = hideCost ? null : computeCostForMessage(message, provider);
  const unavailable = cost || hideCost ? null : costUnavailableReason(model, usage, provider, { at: message.timestamp });
  // Z1:CLI result 事件的 total_cost_usd 是官方计费口径的权威成本,优先于单价表
  // 估算。第三方 provider 下 CLI 仍按 Claude 价目计算(模型名是伪装的),不可信。
  const official = !provider || (provider.providerHint || 'anthropic') === 'anthropic';
  // 套餐包月(Claude 订阅 / Kimi Code)下,CLI 上报的 total_cost_usd 是"按 API 单价这轮
  // 值多少钱",不是用户的账单 → 不显示(computeCost 已返回 null,这条走的是另一条路)。
  // 判据必须带 model:订阅态下跑按量付费模型的回合是真花钱的,不能一起藏。
  // R3:用户为这个模型填了实付单价 → 他的单价赢过 CLI 的 total_cost_usd。CLI 那个数字
  // 是按 Anthropic 官网价目算的"这轮值多少钱",用户填的才是他实付的。
  const authoritative = !hideCost && official && !isPlanBilling(provider, model)
    && cost?.source !== 'user'
    && typeof costUsd === 'number' && costUsd > 0;
  // R43(用户实报「token 明细过于技术化」):行内只留 输入 / 输出 / 金额,四项明细
  // (缓存命中 / 缓存写入 / 本轮累计读取 / 整轮命中率)收进本行容器的悬停提示。
  // 悬停必须挂在本行容器上(即金额的直接父容器):计价套件按「金额的直接父容器」定位轮末
  // 费用位,多包一层容器、或把 title 挂到更外层,都会让它失准。
  // 「本轮累计读取」(旧名会让人误以为"我的上下文有 6 万 token")= 输入 + 缓存命中 + 缓存写入,
  // 是这一轮所有底层 API 调用提示侧 token 之和 —— 一轮里模型每调一次 API 都要重读整段上下文,
  // 累加自然大于单次窗口。数值口径与旧名时期一字未改,只是不再占据行内版面。
  const showRate = output > 0 || (Number.isFinite(message.durationMs) && message.durationMs > 0);
  const usageCodes = Array.isArray(usage.ccgui_usage?.codes) ? usage.ccgui_usage.codes : [];
  const showCost = Boolean(authoritative || cost);
  const showUnavailable = !showCost && !usageCodes.length && Boolean(unavailable);
  const formattedCostText = showCost ? formatCost(authoritative ? costUsd : displayUsd(cost.totalUsd, cost.currency)) : '';
  const unavailableLabel = showUnavailable ? (COST_REASON_TEXT[unavailable.reason] || COST_REASON_TEXT.NO_PRICE) : '';
  return (
    <>
      <div
        data-cgui="usage-line"
        data-usage-scope="turn"
        title={`缓存命中 ${cacheRead.toLocaleString()} · 缓存写入 ${cacheWrite.toLocaleString()}\n本轮累计读取 ${(input + cacheRead + cacheWrite).toLocaleString()}（= 输入 ${input.toLocaleString()} + 缓存命中 ${cacheRead.toLocaleString()} + 缓存写入 ${cacheWrite.toLocaleString()}；一轮里模型每次调用 API 都要重读整段上下文，累计读取量会大于单次上下文大小）\n整轮命中率 ${cacheRead + cacheWrite + input > 0 ? formatHitPct(cacheHitPct(cacheRead, cacheWrite, input)) : '—'}（= 整轮 cache_read /（普通 input + cache_read + cache_creation），整轮所有 API 调用累计加权；切模型或进程冷启的那一轮偏低属正常。分母 0 显示 —）${usageRateTitleSuffix}`}
        className="cgui-usage-line flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.75rem] text-ink-muted font-body leading-[1.35]"
      >
        <span className="whitespace-nowrap" title={`input_tokens: ${input.toLocaleString()} — 仅指未命中缓存的新 token(Anthropic 计费口径),不是全部输入`}>输入 {formatCompactCount(input)}</span>
        <span className="text-ink-ghost whitespace-nowrap" aria-hidden="true">·</span>
        <span className="whitespace-nowrap" title={`output_tokens: ${output.toLocaleString()}`}>输出 {formatCompactCount(output)}</span>
        {showRate && (
          <>
            <span className="text-ink-ghost whitespace-nowrap" aria-hidden="true">·</span>
            <span
              data-testid="usage-tok-rate"
              className={`font-mono whitespace-nowrap ${rateText ? '' : 'text-ink-muted'}`}
              style={rateText ? { color: 'var(--cgui-rate-ink, var(--color-accent))' } : undefined}
              title={rateTooltip || '本轮未记录生成耗时'}
            >
              {rateText || '-- tok/s'}
            </span>
          </>
        )}
        {usageCodes.length > 0 && (
          <>
            <span className="text-ink-ghost whitespace-nowrap" aria-hidden="true">·</span>
            <span className="text-error whitespace-nowrap" title="上游回报的用量字段无效或自相矛盾，数字原样保留、费用按未知处理">
              {usageCodes.join(' / ')}
            </span>
          </>
        )}
        {showCost && (
          <>
            <span className="text-ink-ghost whitespace-nowrap" aria-hidden="true">·</span>
            <span
              data-cgui="usage-amount"
              className="text-ink-muted font-mono whitespace-nowrap"
              title={
                authoritative
                  ? `官方计费口径\nCLI 上报的本轮实际成本（total_cost_usd，官方计费口径；美元计价模型按 1 USD ≈ 7.2 CNY 换算，人民币计价模型为原生定价）`
                  : `${costSourceLabel(cost)}\n${costTitle(cost)}`
              }
            >
              {formattedCostText}
            </span>
            {cost && costUnknownNote(cost) && (
              <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted whitespace-nowrap" title="上面金额是已知小计，不含被判定为未知的那部分费用">
                {costUnknownNote(cost)}
              </span>
            )}
          </>
        )}
        {showUnavailable && (
          <>
            <span className="text-ink-faint whitespace-nowrap" aria-hidden="true">·</span>
            <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted whitespace-nowrap" title={`${unavailable.detail}（费用未知，不显示 0）`}>
              {COST_REASON_TEXT[unavailable.reason] || COST_REASON_TEXT.NO_PRICE}
            </span>
          </>
        )}
      </div>
      <UsageCompactTrigger
        input={input}
        output={output}
        cacheRead={cacheRead}
        cacheWrite={cacheWrite}
        rateText={rateText}
        showRate={showRate}
        usageRateTitleSuffix={usageRateTitleSuffix}
        costText={formattedCostText}
        costSourceLine={showCost ? (authoritative ? '官方计费口径' : (cost?.tier || '')) : ''}
        costUnknownText={cost ? (costUnknownNote(cost) || '') : ''}
        unavailableText={unavailableLabel}
        usageCodes={usageCodes}
      />
    </>
  );
}

// ─── Turn Bubble ───────────────────────────────────────────────
// Memoized: a long session renders dozens of these (each with markdown + many
// tool-call rows). Without memo, every streaming token / dropdown toggle /
// unrelated state change re-renders ALL of them, saturating the main thread and
// making the whole UI (provider & model menus included) feel laggy. `turn` comes
// from the persisted `messages` array which is referentially stable while a NEW
// turn streams into separate state, so memo lets the old turns skip re-render.
function TurnBubbleInner({ turn, onRetry, onRetryTool, onFork, forkDisabled = false, onOpenSideBranch, onQuoteToParent, retryActive, hiddenSendNotices = null, isLiveTurn = false, isLiveOrRecent = false, userAttachmentPaths = null, isReadOnly = false, hideCost = false }) {
  const [showThinking, setShowThinking] = useState(false);
  const chatMode = useStore((s) => s.chatMode);
  const showChatAvatar = useStore((s) => s.showChatAvatar);
  const [chatExpanded, setChatExpanded] = useState(false);
  // A 项:子代理逐条计价的 provider —— 与 UsageDisplay 取的是同一个 store 字段。
  const provider = useStore((s) => s.currentProvider);
  // 条带:本会话的异常收尾记录(按 sessionId 取,不按 uuid)。选择器返回**记录的引用**,
  // 没写过时引用不变 → 同会话其它轮写入那一次之外不触发本行重渲染。
  // r244:按哪个会话读由 TurnStateSessionContext 定(子代理页面给子代理自己的标识),默认回合自己的 sessionId。
  const stateSessionId = useContext(TurnStateSessionContext) || turn.sessionId;
  const roundStripRec = useStore((s) => (stateSessionId ? s.roundStrip?.[stateSessionId] : null));
  const round = useContext(StripRoundContext);
  const liveHost = useContext(LiveHostContext);
  const wsCtx = useContext(ChatWorkspaceContext);
  const cwd = wsCtx?.workspaceRoot || turn.cwd || '';

  // 长回复(气泡高过所在窗格可视区)在气泡末尾补一个复制按钮 —— 看到末尾时顶部那个
  // 已经滚出视野。判据只比高度不追滚动位置(shouldShowBottomCopy 单测)。
  // 一个 ResizeObserver 同时盯气泡和容器:容器那份把分屏切换/窗口缩放一并覆盖,
  // 不用另挂 window.resize + 防抖。状态是本气泡的叶子 state,不外传、不引发全列表重渲。
  const footerScopeRef = useRef(null);
  useTurnFooterSubpixelGuard(footerScopeRef);
  const [showBottomCopy, setShowBottomCopy] = useState(false);
  const bubbleRef = useRef(null);
  useEffect(() => {
    const el = bubbleRef.current;
    const scroller = el?.closest?.('[data-chat-scroll]');
    if (!el || !scroller || typeof ResizeObserver === 'undefined') return undefined;
    const ctl = { rafId: 0, vh: readScrollerViewH(scroller) };
    const measure = () => {
      ctl.rafId = 0;
      const next = shouldShowBottomCopy({ bubbleH: el.offsetHeight, viewH: ctl.vh });
      setShowBottomCopy((prev) => (prev === next ? prev : next));
    };
    const ro = new ResizeObserver(makeCopyObs(scroller, ctl, measure));
    ro.observe(el); ro.observe(scroller);
    const onEnd = bindCopyResizeEnd(ctl, scroller, measure);
    measure();
    return () => { if (ctl.rafId) cancelAnimationFrame(ctl.rafId); ro.disconnect(); removeEventListener('cgui:resize-end', onEnd); };
  }, []);
  // 聊天模式:未展开时把思考/工具/子代理/skill 折叠成一行"思考并执行了 N 步操作"(r158 起不带箭头,靠淡色区分),
  // 点开还原完整过程;展开后给一行"收起过程"。两条在有序 blocks 与 legacy 路径共用。
  const chatFoldBar = (label) => (
    <button key="chat-fold" type="button" aria-expanded="false" onClick={() => setChatExpanded(true)}
      className="cg-fold flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[1.2] cursor-pointer font-body mt-1">
      <span>{label}</span>
    </button>
  );
  const chatUnfoldBar = (
    <button key="chat-unfold" type="button" aria-expanded="true" onClick={() => setChatExpanded(false)}
      className="cg-fold flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[1.2] cursor-pointer font-body mt-1">
      <span>收起过程</span>
    </button>
  );

  // Historical turns loaded from .jsonl may have these fields absent or as a
  // bare string instead of an array — guard so .join() never throws.
  const fullText = Array.isArray(turn.text) ? turn.text.join('\n') : (turn.text || '');
  const fullThinking = Array.isArray(turn.thinking) ? turn.thinking.join('\n') : (turn.thinking || '');

  // NEW canonical render path: if `turn.blocks` is present, render content
  // strictly in the order Claude emitted it (text → tool → text → tool → write).
  // This is what makes the UI match the CLI: a "thinking" segment, then a Bash
  // call+result, then more reasoning text, then an Edit, then summary text.
  const hasOrderedBlocks = Array.isArray(turn.blocks) && turn.blocks.length > 0;
  // r183:历史回合里命令行的合成报错消息 → 那段文字打上 errorText 标记,原样显示(判据见 apiErrorActions.js)。
  const markedBlocks = useMemo(() => markErrorTextBlocks(turn), [turn]);
  // legacy 路径(无 blocks)同口径:text 数组里哪几段是报错原文。
  const legacyErrIdx = useMemo(
    () => (hasOrderedBlocks || !Array.isArray(turn.text) ? null : errorTextIndexes(turn, turn.text)),
    [turn, hasOrderedBlocks],
  );

  // Legacy bucket path (kept for historical messages loaded from .jsonl which
  // don't have a blocks array — they get the old grouped-by-type layout).
  let toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
  // "重做此工具"乐观截断在无 blocks 的旧 turn 上也要生效:把 toolCalls 裁到被点
  // 工具之前(persisted turn 一般都有 blocks 走上面的路径,这里是兜底)。
  let legacyShowRetrying = false;
  if (turn._retryTrimToolId && !hasOrderedBlocks) {
    const ci = toolCalls.findIndex((tc) => tc.id === turn._retryTrimToolId);
    if (ci >= 0) { toolCalls = toolCalls.slice(0, ci); legacyShowRetrying = true; }
  }
  // 任务清单(TodoWrite 或 TaskCreate/TaskUpdate)聚合成一份,挂在最后一个任务工具上。
  const taskCalls = toolCalls.filter((tc) => TASK_TOOL_NAMES.has(tc.name));
  const rebuiltTodos = rebuildTodosFromTaskCalls(taskCalls);
  // latestTodo 现仅用于 isStreaming 判定(本 turn 是否已有任务清单内容),不再内联渲染。
  const latestTodo = rebuiltTodos && rebuiltTodos.length > 0 ? rebuiltTodos : null;
  const inlineCalls = toolCalls.filter((tc) => INLINE_TOOL_NAMES.has(tc.name));
  const groupedCalls = toolCalls.filter(
    (tc) => !TASK_TOOL_NAMES.has(tc.name) && !INLINE_TOOL_NAMES.has(tc.name)
  );
  const hasInlineCalls = inlineCalls.length > 0;
  const hasGroupedCalls = groupedCalls.length > 0;
  const isStreaming = !fullText && !fullThinking && !latestTodo && !hasInlineCalls && !hasGroupedCalls && !hasOrderedBlocks;

  // turn.uuid === 'streaming' is App.jsx's signal that this turn is still being
  // produced — spin the avatar mark to mirror the CLI's rotating progress glyph.
  const isLiveStream = turn.uuid === 'streaming';
  // r307:reattach 期间由历史回合承载未完成回复时,turn.uuid 是真实 uuid 而非 'streaming',
  // 需综合流式态、App 传入的 isLiveTurn 及 LiveHostContext 统一判定回合是否仍在运行,
  // 避免提前显示中间态用量与重做按钮。
  const isTurnActive = isLiveStream || isLiveTurn || Boolean(liveHost);
  const prevTurnActiveRef = useRef(isTurnActive);
  useEffect(() => {
    if (prevTurnActiveRef.current && !isTurnActive) setShowThinking(false);
    prevTurnActiveRef.current = isTurnActive;
  }, [isTurnActive]);
  // 条带默认态(真值表见 INTERFACE §E):四项输入缺一不可 —— 流式中 / 本地停止副本
  // (`chat-stopped-*` 的 interrupted,哨兵 uuid 不查表,靠数据里现成字段兜)/
  // 本地报错副本的 errorAction / 落盘后的异常窗口记录。**没有**"空闲态"这类触发点:
  // 收起是默认值,不是事件(坑 2)。
  const stripAuto = !!round.forceOpen || isLiveStream || !!turn.interrupted
    || roundStripEnd(roundStripRec, stateSessionId, turn.timestamp) != null
    || !!turn.errorAction;
  // A 项:本回合子代理金额的两个索引(toolUseId / agentId),供卡片各自取自己那份。
  // 数据来源两份,同一形状(都是 subUsage.agents[]):①读 jsonl 历史时服务端挂的;
  // ②本地副本('streaming*' / 'chat-*',App.jsx 拼的)由"子代理完成即推"的条目现拼
  // (liveSubUsage,2026-09-13 补齐)。history=false 只压"未能计价"小标 —— 那个占位
  // 对还在跑的子代理是误导文案;有金额的(priced>0)照样画。
  const subagentCost = useMemo(
    () => buildSubagentCostIndex(turn.subUsage?.agents, provider),
    [turn.subUsage, provider],
  );
  const subagentCostHistory = !/^(streaming|chat-)/.test(turn.uuid || '');
  // r151w 发送提示:从本回合的工具调用派生(GUI / 原生两条通道 + 原生被引导拒绝)。
  // receipts:已经观察到的回执(CLI 记录里没写出 tool_result 时补上,回合从直播副本换成历史副本后不消失)。
  // hiddenSendNotices:更早的一轮画过同一个 tool_use_id → 这一轮不再画(同一条只出现一次)。
  const sendReceipts = useXsStore((s) => s.sendReceipts);
  const sendNotices = useMemo(
    () => xsSendNotices(turn, { receipts: sendReceipts, hidden: hiddenSendNotices }),
    [turn, sendReceipts, hiddenSendNotices],
  );
  // 观察到的回执记进 store(只存成功 / 原生被拒);内容没变时内部不写,不会自激。
  useEffect(() => { rememberXsSendReceipts(sendNotices); }, [sendNotices]);
  // provider 引用变化(切 provider)会重算索引,故把 context 值也钉成稳定身份:
  // 上下文一变,树内所有卡片(含 React.memo 的 WorkflowCard)都会跟着重渲,
  // 流式期间每来一个 token 重渲一遍整批卡片正是历史上卡顿的老路。
  const subagentCostValue = useMemo(
    () => ({ index: subagentCost, history: subagentCostHistory }),
    [subagentCost, subagentCostHistory],
  );

  // r349 M6: 回复末尾双折叠条（Hooks 顺序严格置于所有早返回前，流式期内部首行早退零重算）
  const turnChangedFiles = useMemo(() => {
    if (isTurnActive || chatMode) return EMPTY_TURN_FILES;
    return extractTurnChangedFiles(turn, cwd);
  }, [turn, cwd, isTurnActive, chatMode]);

  const turnArtifacts = useMemo(() => {
    if (isTurnActive || chatMode) return EMPTY_TURN_ARTIFACTS;
    const excluded = [];
    try {
      const mdKeys = collectMarkdownInlineMediaKeys(fullText, { workspaceRoot: cwd });
      if (mdKeys) {
        for (const k of mdKeys) excluded.push(k);
      }
      const galleryItems = extractTurnGalleryItems(turn, {
        workspaceRoot: cwd,
        bodyMediaKeys: mdKeys,
        userAttachmentPaths,
      });
      if (Array.isArray(galleryItems)) {
        for (const it of galleryItems) {
          if (it?.path) excluded.push(it.path);
          if (it?.rawPath) excluded.push(it.rawPath);
        }
      }
    } catch {}
    return extractTurnArtifacts(turn, cwd, excluded);
  }, [turn, fullText, cwd, isTurnActive, chatMode, userAttachmentPaths]);

  const expandMetaValue = useMemo(() => ({
    bucketKey: turn.ownerKey || stateSessionId || null,
    turnUuid: turn.uuid || null,
  }), [turn.ownerKey, stateSessionId, turn.uuid]);

  // r361b: 从 MediaSessionIdContext 提取合法 UUID（绝不读 TurnStateSessionContext 中的 agent:...）
  const ctxMediaSessionId = useContext(MediaSessionIdContext);
  const subagentStreamKey = useContext(SubagentStreamKeyContext);
  const effMediaSessionId = pickUuidSessionId(turn.sessionId, ctxMediaSessionId);
  const lightboxTransferKey = isLiveStream
    ? (turn.ownerKey || effMediaSessionId || turn.uuid)
    : turn.uuid;

  // r352 M11: 本轮工具触达文件集合（写优先于读），供正文反引号短文件名消歧
  const turnTouchedFiles = useMemo(
    () => extractTurnTouchedFiles(turn, cwd),
    [turn, cwd],
  );
  // r363 M1: 旁路传递会话归属与历史 toolSummaries，避免改 CoworkBlocks props 签名
  const turnSummarySid = turn.sessionId || turn.ownerKey || effMediaSessionId || null;
  const turnSummaryValue = useMemo(
    () => ({ sessionId: turnSummarySid, historyToolSummaries: turn?.toolSummaries || null }),
    [turnSummarySid, turn?.toolSummaries],
  );

  return (
    // 本回合的会话归属(session-reader 给每条历史 turn 打的 record.sessionId)供给
    // 树内所有 TaskCard:分支(fork)复制出的卡片与源会话共用 tool_use.id,没有这个值
    // 就会取到源会话正在跑的 agent(显示运行中 + 停错会话)。流式的本地 turn 没有
    // sessionId 字段 → null → 完全走原逻辑。
    <TaskOwnerContext.Provider value={turn.sessionId || null}>
    <TurnActiveContext.Provider value={isTurnActive}>
    <TurnSummaryContext.Provider value={turnSummaryValue}>
    <SubagentCostContext.Provider value={subagentCostValue}>
    <WorkGroupExpandMetaContext.Provider value={expandMetaValue}>
    <TurnFileRefsContext.Provider value={turnTouchedFiles}>
    {/* 入场动画只给"正在流式"的临时 turn 播放。回复完成后这条会从 streaming(key=
        'streaming') 切到 chatMessages(key='chat-assistant-…') 再切到 jsonl(真 uuid),
        三次换 key → React 反复卸载重挂 TurnBubble。若固化后的 turn 仍带 animate-fade-up,
        每次重挂都会重放淡入 → 用户看到"回复完成后闪烁一下再显示"。固化 turn 去掉动画即可。 */}
    <div ref={bubbleRef} className={`group px-6 py-2.5 ${isLiveStream ? 'animate-fade-up' : ''}`} style={isLiveStream ? { animationDuration: '0.25s' } : undefined}>
      <div className="max-w-[var(--content-max)] mx-auto">
      <div data-cgui="message-assistant" className={`flex items-start ${showChatAvatar ? 'gap-4' : ''}`}>
        {showChatAvatar && <ProviderAvatar model={turn.model} size={34} thinking={isLiveStream} />}

        {/* Content */}
        <div className="flex-1 min-w-0">
          {showChatAvatar && (
            <div className="flex items-center gap-2 mb-1.5 min-h-[34px]">
              <AssistantName model={turn.model} />
              <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-mono">{formatTime(turn.timestamp || turn.startedAt)}</span>
            </div>
          )}

          {/* r349 M6 / r352 M14 / r361b: AI 回复彻底无气泡底色外框（纯净文档流）+ 媒体作用域与流/重接态隔离透传 */}
          <TurnInlineMediaHost
            turn={turn}
            fullText={fullText}
            isLive={isLiveStream}
            isLiveTurn={Boolean(isLiveTurn)}
            isLiveOrRecent={Boolean(isLiveOrRecent || isLiveStream)}
            userAttachmentPaths={userAttachmentPaths}
            isReadOnly={Boolean(isReadOnly)}
            sessionId={effMediaSessionId}
            lightboxTransferKey={lightboxTransferKey}
            subagentStreamKey={subagentStreamKey}
          >
          {({ gallery }) => (
          <>
          <div className="contents">
          {/* Primary render path — preserves chronological order.
              We fold every RUN of consecutive tool_use blocks into a single
              ToolCallsGroup so the layout reads as: text → [round 1 tools] →
              text → [round 2 tools] → … instead of one card per tool. The
              user can expand the round bar to see each tool's collapsed card,
              then expand individual cards for details. */}
          {hasOrderedBlocks ? (() => {
            // "重做此工具"乐观回退:截断到被点工具调用之前,该工具及之后不再渲染,
            // 并在原位显示"正在重做此工具…"。服务端 trim+refetch 后此标记消失。
            const trimId = turn._retryTrimToolId;
            let renderBlocks = markedBlocks;
            let showRetrying = false;
            if (trimId) {
              const cut = markedBlocks.findIndex((b) => b.type === 'tool_use' && b.toolCall?.id === trimId);
              if (cut >= 0) { renderBlocks = markedBlocks.slice(0, cut); showRetrying = true; }
            }
            const trailing = (showRetrying && retryActive) ? (
              <div key="retrying" className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent font-body px-1 py-1.5">
                <Loader2 size={14} className="animate-spin" />
                <span>正在重做此工具…</span>
              </div>
            ) : null;
            return (
              <StripAutoContext.Provider value={stripAuto}>
              <StripHeadlessContext.Provider value={!!round.headless}>
              <StripSummaryContext.Provider value={round.summary || null}>
              <StripUsageCallsContext.Provider value={Array.isArray(turn.usageCalls) ? turn.usageCalls : null}>
              <StripStartedAtContext.Provider value={isLiveStream ? (turn.startedAt ?? null) : null}>
              <CoworkBlocks
                blocks={renderBlocks}
                isLive={isLiveStream}
                blockBase={Number.isInteger(turn._streamBlockBase) ? turn._streamBlockBase : 0}
                onRetryTool={onRetryTool}
                dockKeyPrefix={turn.uuid}
                trailing={trailing}
                chatMode={chatMode}
                chatExpanded={chatExpanded}
                chatFoldBar={chatFoldBar}
                chatUnfoldBar={chatUnfoldBar}
              />
              </StripStartedAtContext.Provider>
              </StripUsageCallsContext.Provider>
              </StripSummaryContext.Provider>
              </StripHeadlessContext.Provider>
              </StripAutoContext.Provider>
            );
          })() : (
            <>
              {/* Legacy path for historical messages (no blocks array) */}
              {!chatMode && fullThinking && (
                <div className="mb-3">
                  <button
                    type="button"
                    onClick={() => setShowThinking(!showThinking)}
                    aria-expanded={showThinking ? 'true' : 'false'}
                    className="cg-fold flex items-center gap-1.5 text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-normal cursor-pointer font-body py-1"
                  >
                    <span className="truncate">{thinkingLabel(fullThinking)}</span>
                  </button>
                  {showThinking && (
                    <div className="pl-3 pr-2 pt-1 pb-2">
                      <div className="cgui-work-timeline">
                        <TimelineThinkingBlock content={fullThinking} />
                      </div>
                    </div>
                  )}
                </div>
              )}
              {/* r183:有报错原文段时逐段渲染(报错原文原样显示,其余照旧 Markdown);没有时仍是整段一份。 */}
              {fullText && (legacyErrIdx && legacyErrIdx.size > 0
                ? turn.text.map((t, i) => ({ content: t, err: legacyErrIdx.has(i), key: `lt-${i}`, prefix: `${turn.uuid}:lt${i}` })).filter((p) => p.content)
                : [{ content: fullText, err: false, key: 'lt', prefix: turn.uuid }]
              ).map((p) => (p.err
                ? <ErrorPlainText key={p.key} text={p.content} />
                : <MarkdownRenderer key={p.key} content={p.content} dockKeyPrefix={p.prefix} isStreaming={isLiveStream} />))}
              {/* 任务清单只走输入框上方常驻面板,legacy 路径同样不再内联渲染(见上)。 */}
              {!chatMode && hasInlineCalls && (
                <div className="mt-2 space-y-2">
                  {inlineCalls.map((tc, i) => (
                    <InlineToolCard key={tc.id || `inline-${i}`} toolCall={tc} onRetryTool={onRetryTool} />
                  ))}
                </div>
              )}
              {!chatMode && hasGroupedCalls && (
                <div className="mt-2"><ToolCallsGroup toolCalls={groupedCalls} onRetryTool={onRetryTool} /></div>
              )}
              {legacyShowRetrying && retryActive && (
                <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent font-body px-1 py-1.5">
                  <Loader2 size={14} className="animate-spin" />
                  <span>正在重做此工具…</span>
                </div>
              )}
            </>
          )}
          </div>
          {!isTurnActive && gallery}
          {!isTurnActive && !chatMode && (
            <>
              <TurnArtifactsBar artifacts={turnArtifacts} sessionId={stateSessionId} />
              <TurnChangedFilesCard files={turnChangedFiles} sessionId={stateSessionId} />
            </>
          )}
          </>
          )}
          </TurnInlineMediaHost>

          {/* Streaming indicator */}
          {isStreaming && (
            <div className="flex items-center gap-1.5 pt-1">
              <div className="w-2 h-2 rounded-full bg-accent/40" style={{ animation: 'breathe 1.4s ease-in-out infinite' }} />
              <div className="w-2 h-2 rounded-full bg-accent/40" style={{ animation: 'breathe 1.4s ease-in-out infinite 0.2s' }} />
              <div className="w-2 h-2 rounded-full bg-accent/40" style={{ animation: 'breathe 1.4s ease-in-out infinite 0.4s' }} />
            </div>
          )}

          {/* #2 气泡内中文状态行已移除 — 只保留气泡外橙色工作文本(App.jsx StreamingStatusLine,
              claude-code 原生 tool 名/动词 + 前置 spinner),避免同屏两行语义重复。 */}

          {/* r325/r349/r354 M3: 四段无缝容器查询消息底栏 + 全宽度 28×28 纯图标操作按钮组（纯聊天模式隐藏用量与触发钮） */}
          {!isTurnActive && (
            <div ref={footerScopeRef} className="cgui-turn-footer-scope mt-2.5 pt-1">
              <div className="cgui-turn-footer">
                {!chatMode && (turn.usage || shortUsageModel(turn.model)) && (
                  <div className="cgui-turn-footer-usage">
                    {turn.usage ? (
                      <UsageDisplay message={turn} hideCost={hideCost} />
                    ) : (
                      <span className="cgui-usage-line text-[length:var(--fs-ui)] font-mono text-ink-faint whitespace-nowrap leading-[1.35]">
                        {shortUsageModel(turn.model)}
                      </span>
                    )}
                  </div>
                )}
                <div data-testid="turn-actions" className="cgui-turn-actions">
                  <CopyButton text={fullText} />
                  {onRetry && (
                    <button
                      type="button"
                      onClick={() => onRetry(turn)}
                      className={TURN_ACTION_ICON_BTN_CLS}
                      title="重做：回滚到这条 AI 回复之前，让 AI 重新生成"
                      aria-label="重做"
                    >
                      <RotateCcw size={14} />
                    </button>
                  )}
                  {onFork && (
                    <button
                      type="button"
                      disabled={forkDisabled || undefined}
                      onClick={forkDisabled ? undefined : () => onFork(turn.uuid)}
                      className={forkDisabled ? `${TURN_ACTION_ICON_BTN_CLS} opacity-40 cursor-not-allowed` : TURN_ACTION_ICON_BTN_CLS}
                      title={forkDisabled ? '当前公网受限模式暂不支持分叉会话' : '分叉：从这条回复分叉出一条新线（只保留到此为止的上下文，丢弃其后对话，原会话不动）'}
                      aria-label="分叉"
                    >
                      <GitBranch size={14} />
                    </button>
                  )}
                  {onOpenSideBranch && turn.uuid && (
                    <button
                      type="button"
                      data-testid="turn-open-side-branch"
                      onClick={() => onOpenSideBranch(turn.uuid)}
                      className={`${TURN_ACTION_ICON_BTN_CLS} hover:text-accent`}
                      title="从此开支线：从此回合派生一条独立支线会话并在分屏打开（原会话不受影响）"
                      aria-label="从此开支线"
                    >
                      <Split size={14} />
                    </button>
                  )}
                  {onQuoteToParent && fullText && (
                    <button
                      type="button"
                      data-testid="turn-quote-to-parent"
                      onClick={() => onQuoteToParent(fullText, turn)}
                      className="w-[28px] h-[28px] shrink-0 rounded-[7px] border border-accent/35 bg-accent/10 text-accent hover:bg-accent/15 transition-colors inline-flex items-center justify-center leading-[1.2]"
                      title="引用到主输入框：将本条回复引用到所属主会话输入框（不自动发送）"
                      aria-label="引用到主输入框"
                    >
                      <CornerLeftUp size={14} />
                    </button>
                  )}
                  <XsForwardButton text={fullText} sessionId={turn.sessionId} bubbleRef={bubbleRef} />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
      </div>
      {/* r151w 发送提示:本回合里的跨会话发送(以及原生被引导拒绝)。挂在内容列之后、工具折叠之外 ——
          聊天模式把过程折成「执行了 N 步操作」、条带默认收起,都不能把这条吞掉。同一 tool_use_id 只画一次
          (派生自回合自己的工具调用,直播 / 落盘副本 / 历史三态共用同一个回合对象)。 */}
      {sendNotices.length > 0 && (
        <div className="max-w-[var(--content-max)] mx-auto space-y-1 mt-1">          {sendNotices.map((n) => (
            <XsNoticeRow
              key={n.toolUseId}
              testId="xs-send-notice"
              rootProps={{
                'data-channel': n.channel,
                'data-tool-use-id': n.toolUseId,
                'data-rejected': n.rejected ? '1' : undefined,
                'data-ok-count': String(n.okCount),
                'data-fail-count': String(n.failCount),
                'data-delivery': n.delivery,
              }}
              direction="out"
              idSeed={n.toolUseId}
              toggleTestId="xs-send-toggle"
              bodyTestId="xs-send-body"
              expandTestId="xs-send-expand"
              metaTestId="xs-send-meta"
              titleTestId="xs-send-title"
              statusTestId="xs-send-status"
              icon={n.rejected
                ? <ShieldAlert size={14} className="shrink-0 text-amber-600" />
                : <Send size={14} className="shrink-0 text-accent" />}
              title={n.title}
              status={n.status}
              body={n.bodyMissing ? '' : n.body}
              bodyPlaceholder={n.bodyMissing ? XS_SEND_BODY_MISSING : ''}
              meta={n.metaLines.length ? n.metaLines.map((line, i) => <div key={i}>{line}</div>) : null}
            />
          ))}
        </div>
      )}
      <TurnSubsessionProposals turn={turn} />
    </div>
    </TurnFileRefsContext.Provider>
    </WorkGroupExpandMetaContext.Provider>
    </SubagentCostContext.Provider>
    </TurnSummaryContext.Provider>
    </TurnActiveContext.Provider>
    </TaskOwnerContext.Provider>
  );
}

export const TurnBubble = React.memo(TurnBubbleInner);
