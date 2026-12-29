import React, { startTransition, useContext, useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo, useSyncExternalStore } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { TopbarSessionSlotContext } from './utils/topbarSlot.js';
import { ensureWorkspaceTrusted, resendAfterWorkspaceTrust, cancelWorkspaceTrustPrompt } from './utils/workspaceTrust'; // r249a

// Stable empty array reference for zustand selectors — prevents React error
// #185 (Maximum update depth exceeded) caused by returning fresh `[]` on
// every selector call. Any selector with `|| []` fallback must point here.
const EMPTY_ARRAY = Object.freeze([]);
// r151q 第 9 项:发送被 409 CHAT_SESSION_BUSY 退回队列时的提示与重试间隔(两次尝试至少隔这么久)。
const SESSION_BUSY_QUEUED_NOTICE = '会话正在处理跨会话消息，这条已排队，空闲后自动发送；要立刻发送，先点停止。';
// r152b:发送应答带 configDeferred:true(会话的空闲进程还带着后台任务,偏好类配置改动延后、沿用它不另起进程)时的提示。
// 显示 15 秒;不用 sticky —— 流接上时会清掉所有 sticky 提示。
const CONFIG_DEFERRED_NOTICE = '这个会话还有后台任务在运行，本条消息沿用已有进程：思考强度、配置文件（含供应商）等改动要等后台任务结束后才生效。';
const CONFIG_DEFERRED_NOTICE_MS = 15000;
const BUSY_RETRY_GAP_MS = 2000;
// r199:409 CHAT_SESSION_BUSY 带 reason 'session-turn-running'(会话的命令行进程这一轮还在运行、手上有没跑完的 Bash 命令,
// 服务端不另起第二个进程)时的提示;没有 reason 的(跨会话回合占着等)仍用上面的 SESSION_BUSY_QUEUED_NOTICE。
const SESSION_TURN_RUNNING_QUEUED_NOTICE = '会话这一轮还在运行，这条已排队，这一轮结束后自动发送；要立刻发送，先点停止。';
// 已尝试过自动生成标题的 sessionId(无论成功失败),防止失败时每轮重复 spawn 标题进程。
const titleAttempted = new Set();
// R8-5 / r163:MCP 状态提示的跨进程去重账本。同一个 server 同一种状态这次运行里只提示一次:
// 同一常驻进程的重复 init(setModel 热切补发、reattach 回放 earlyLines)、以及进程重建(回滚 / 空闲回收 / 新会话,
// 新 pid)后 MCP 重连又报同样的问题,都不重弹;状态变了 / 恢复后又坏才再提示(规则见 utils/mcpStatus.js)。
// 此前按 pid 去重,新进程一律重评估,在 CLI 改成异步连 MCP(init 时多数 pending)后变成每个新进程都弹一长串黄字。
// 模块级(非组件 state):分屏多 pane / 重挂载共享;只在内存,重开应用后第一次 init 会再提示一次。
const mcpNoticeLedger = createMcpNoticeLedger();
// Draft 会话唯一标识。draft key(r26-B5 起为 `draft-<projectHash>-<draftId>`,统一走
// steerQueue.queueKeyFor)按项目+draftId 生成,同项目两个 draft 不再共享队列键。
// 旧形态 `draft-<projectHash>` 按项目生成,同项目先后两个 draft
// 完全同构无法区分 → 会话A(draft)流式中 init 在途时用户新建 draft B,init 到达会把 A 的
// session_id 绑到 B 的 pane(getLocalSession() 只判"是 draft"),B 首条消息就 --resume 进
// 会话A(用户实报串扰)。每个 draft 发一个 nonce,init 绑定前比对"发起流的 draft"===当前。
let _draftSeq = 0;
export const newDraftId = () => `d${Date.now()}-${++_draftSeq}`;
// 条带折叠:CLI 会话 id 恒是 uuid —— draft 身份是 `d<ts>-<n>`(App.jsx 的 draftId 生成器)、
// 队列键是 `draft-<hash>-<draftId>`,两者都不是 uuid。异常收尾窗口记录必须挂在真 sessionId 上(渲染侧 turn.sessionId
// 就是它),挂 draft 身份必然对不上:本轮永远收不回来。
const isSessionUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(v);

// 渐进挂载:默认挂最近多少条消息行(向上滚一批批补)。K=30 时长会话常驻 ≈2.9k 节点
// (实测成本 ≈9µs/节点 → 26ms/格,门槛 150ms),留足余量。
const MOUNT_WINDOW_K = 30;
// r151l:已加载 ≤400 条时整段挂载,不做 30 行裁剪 —— 分页首屏的 120 条必须全在 DOM 里。
// 只有用户连续「加载更早」超过 400 条才回到"最近 30 行 + 滚到顶补齐",防 DOM 无限膨胀。
const MOUNT_FULL_MAX = 400;
// CQ-15:被用户停止的 chat 进程 pid,跨所有 SessionDetail 实例(分屏多 pane)共享。
// 原来是每个 pane 私有的 useRef(new Set()),pane A 停的 pid,pane B 的 backgroundPid 轮询
// 感知不到 → 可能把 B 自己仍在跑的进程当成「需要 reattach」,reattach 的 finally 又清空 B
// 的流式状态,外观上像「停一个把两个都停了」。改成模块级共享集合即可让停止全局可见。
const stoppedChatPids = new Set();
// R13 回合身份:每条用户发送一个 clientTurnId(1–64 位 [A-Za-z0-9_-])。响应丢失/超时时
// 沿用同一个 id 重发才能拿回同一个 canonical turn —— 绝不换新 id 再发(INTERFACE
// 「响应丢失不自动生成另一个 clientTurnId 再发」)。自动重试(signature/fresh/oneM/auto)
// 是"上一回合已明确失败后的新尝试",它们各自调用 handleSend 会拿到新 id,这正是要的语义。
let _clientTurnSeq = 0;
const newClientTurnId = () => makeClientTurnId(Date.now(), ++_clientTurnSeq);
// R13:serverEpoch = 本服务实例身份(GET /api/health)。缓存一份,进程重启(WS 必断)或服务端
// 回 TURN_SERVER_CHANGED 时重取。取不到就不带该字段(老路径兼容),绝不拿它阻塞发送。
let serverEpochCache = null;
let serverEpochInFlight = null;
function fetchServerEpoch() {
  if (serverEpochInFlight) return serverEpochInFlight;
  serverEpochInFlight = fetch('/api/health')
    .then((r) => r.json())
    .then((d) => { if (typeof d?.serverEpoch === 'string' && d.serverEpoch) serverEpochCache = d.serverEpoch; })
    .catch(() => {})
    .then(() => { serverEpochInFlight = null; return serverEpochCache; });
  return serverEpochInFlight;
}
// r196:后台排空(utils/backgroundDrain.js)发出时的会话级处理。窗格自己的发送路径里有同样的几步(作废上一轮的直播快照、
// 清输入预测;受理后图没带上的提示),后台发出时会话不在任何窗格里,提示一律留言,切回时显示。「配置改动延后生效」那句
// 只在窗格发送的应答处理里给(有单测守着 App.jsx 里只有那一处读 configDeferred),后台发出的这一轮不给。
function bgTurnStarted(key, { sessionId } = {}) {
  try { dropStreamSnapshot(sessionId || key); } catch { /* 快照本来就没有 */ }
  try { useStore.getState().clearPromptSuggestion(key, sessionId || key); } catch { /* 同上 */ }
}
function bgTurnAccepted(key, resp, notify) {
  // 新回合开始 = 会话复活:清「已停」标记(同窗格发送时那一句)
  try { useStore.getState().clearSessionStopped?.(key); } catch { /* 没有这个动作也不影响发送 */ }
  const texts = [];
  const img = resp?.imageAttach ? imageAttachNoticeText(resp.imageAttach) : '';
  if (img) texts.push(img);
  if (texts.length) notify(texts.join(' '));
}
// r196:排队条目的入队快照 owner —— 后台排空发它时只用这里的工作区路径(与窗格请求体同一个表达式 chatCwdFor)、所属工作区
// (会话文件不在时移进首页要用)与窗格里最后一条真实模型消息(发送时再按当时的 providerEpoch 门控)。
// r196:回退标记的 ref —— 写 .current 时同步一份按会话键的共享令牌(后台排空读,见 backgroundDrain.setRollbackBusy)。
// 回退流程各出口照旧只写 .current;换键(会话被裁空转草稿)时令牌留在原键上,清标记时按原键清;漏清靠令牌 2 分钟过期兜底。
function createRollbackBusyRef() {
  let cur = null;
  let tokenKey = null;
  return {
    get current() { return cur; },
    set current(v) {
      cur = v || null;
      if (tokenKey && (!cur || cur.key !== tokenKey)) { clearRollbackBusy(tokenKey); tokenKey = null; }
      if (cur?.key && !tokenKey) { setRollbackBusy(cur.key); tokenKey = cur.key; }
    },
  };
}
function queueOwnerSnapshot(cwd, projectHash, messages) {
  const m = lastRealModelMsg(messages);
  return { cwd: cwd || null, projectHash: projectHash || null, histMsg: m ? { model: m.model, timestamp: m.timestamp || null } : null };
}
import {
  useStore, THEME_FAMILIES, FONT_OPTIONS, systemPrefersDark, flushAgentDeltas, RUN_ID, PERMISSION_MODES,
  resolvePermissionModeFor,
  hasInflightPermissionModeSwitch, registerSendAlias, resolveSendAlias, clearSendAliasesForOrig,
  markTurnStreamAttached, markTurnStreamDetached, readHiddenProjectsCache,
} from './stores/sessionStore.js';
import { resolveReopenedAgentOrigKey } from './utils/agentView.js';
import { useWebSocket, sendSessionFocus, getSessionPeerCount } from './hooks/useWebSocket.js';
import {
  detectProviderMismatch,
  isExternalSessionWrite,
  readSessionProviderRecord,
  writeSessionProviderRecord,
  readDismissedProviderFp,
  writeDismissedProviderFp,
} from './utils/sessionNotices.js';
import { MessageBubble } from './components/MessageBubble.jsx';
import { MarkdownRenderer } from './components/MarkdownRenderer.jsx';
import { GenuiActionProvider, useGenuiActionCapability } from './genui/host/action-context.jsx';
import { TurnBubble, StripRoundContext, LiveHostContext } from './components/TurnBubble.jsx';
import { SideBranchExpandedChildren, hasActiveOrUnreadChildBranch, SideBranchControlBar, SideBranchNoticeBanner } from './components/SideBranchUi.jsx';

// r345: /side <首句> 创建支线并打开目标窗格后，新窗格挂载时自动发送首句的瞬态映射（sidLower -> prompt）。
const pendingSideBranchInitialPrompt = new Map();
import { MessageList, CompactDivider, DenialNotice, AutoDenialCircuitOpenNotice, TaskNoticeRow } from './components/MessageList.jsx';
import { makeReattachTail, tailMarkBlockDone, tailAssignUuid, tailMarkSnapshot, tailMarkEnded, tailMarkSettled, tailReadBack, visibleTailBlocks, lastPromptTs } from './utils/reattachTail.js';
import { stripSummary, tailBlockInfo, latestToolTitles } from './utils/streamStatus.js';
import { initialSpan, extendUp, needsExtend, sliceRows, resolveAutoFrom } from './utils/mountWindow.js';
import { historyMessageKey, HISTORY_PAGE_SIZE, pagingHasOlder, persistedTurnCount } from './utils/historyPaging.js';
import { HISTORY_COST_ESTIMATE_NOTE, hasFullHistoryStats, historyStatsScopeLabel } from './utils/historyStatsScope.js';
import { ReleaseNotesModal } from './components/ReleaseNotesModal.jsx';
import { shouldShow as shouldShowReleaseNotes, hasReleaseNotes, loadVersionNotes, fetchLastSeen, markSeen } from './utils/releaseNotes.js';
import TurnScrubber from './components/TurnScrubber.jsx';
import { extractTurnReplySummary } from './utils/turnWave.js';
import ChatWidthResizeHandles from './components/ChatWidthResizeHandles.jsx';
import { STORAGE_KEY_CHAT_CONTENT_WIDTH, readChatContentWidth, applyChatContentWidth } from './utils/chatWidth.js';
import { FONT_SCALES, applyFontScaleToDocument } from './utils/fontScale.js';
import { beginResizeSession, clearLiveSlots, hasActiveCustomSkin, RESIZE_SLOTS, setPersistentLiveRule } from './utils/resizeGuard.js';
import { LoadingMark } from './components/LoadingBits.jsx';
import { LiveStatusLine } from './components/LiveStatusLine.jsx';
import { liveStatusLabel, isLiveLineHostedByGroup, formatHookHeartbeatStatus, formatApiRetryStatus } from './utils/liveStatus.js';
import { pickReattachHostTurn, pickReattachActiveTurn, REATTACH_TAIL_ENTRY_TYPE } from './utils/reattachLiveHost.js';
import { DEFAULT_LOADING_STYLE, DEFAULT_LOADING_SPEED } from './utils/loadingPrefs.js';
import { ORBIT_VARIANTS, RANDOM_POOL } from './utils/orbitVariants.js';
import { ErrorBoundary } from './components/ErrorBoundary.jsx';
import { useMultiSelect, SelModeToggle, BatchBar, SelCheckbox } from './components/MultiSelect.jsx';
import { pickDirectory, isTauri } from './utils/pickDirectory.js';
import { loadCuGrantTokenFromTauri } from './utils/cuGrantToken.js';
import { applyProgrammaticText } from './utils/inputUndo.js';
import { repairMojibake, insertTextAtCaret } from './utils/mojibake.js';
import ChatSearch from './components/ChatSearch.jsx';
import { confirmDialog } from './utils/confirmDialog.jsx';
import { isMovedToBackground, parseOutputPath, parseBackgroundDeadline, autoMoveNoticeText } from './utils/movedToBackground.js';
import { HistoryBackupNotice } from './components/HistoryBackupNotice.jsx';
import { runHistoryOp, runHistoryOpSettled, trimFailureReason, rollbackFollowupFailedText, ROLLBACK_REFRESH_HINT, stopTurnAndWait, rollbackBusyFor, ROLLBACK_STOPPING_NOTICE, ROLLBACK_STOPPING_NOTICE_MS, ROLLBACK_BUSY_NOTICE, previewHistoryOp, cancelQueuedFor, previewTargetAbsent, REWIND_CLEARED_NOTICE, CHECKPOINT_BEFORE_COMPACT_CONFIRM, FILE_NOTE_RESTORED, FILE_NOTE_UNTOUCHED, fileRestoredConversationFailedText, fileRewindPreviewFailedText, trimFailureCause, CHECKPOINT_RESTORED_PREFIX, CHECKPOINT_FIRST_RESTORED, FIRST_PROMPT_ROLLBACK_DONE, FIRST_PROMPT_RESEND_DONE, CHECKPOINT_PREVIEW_FAILED, CHECKPOINT_BEFORE_COMPACT_RESTORED, CHECKPOINT_BEFORE_COMPACT_MISSING, FILE_REWIND_EMPTY_RESULT, fileRewindSkippedText } from './utils/historyOps.js';
import { runFileRewindFlow } from './utils/fileRewindFlow.js';
import { ChatInput, EFFORT_LEVELS, markAutoUnavailable, MODE_META, PermissionModeSelector } from './components/ChatInput.jsx';
import { isThirdPartyProvider } from './utils/autoAudit.js';
import { saveOutcome } from './utils/saveOutcome.js';
import { matchesAutoUnavailable, denialKind } from '../../server/utils/cli-strings.js';
import { filterSlashCommands, slashBlocked, fetchSlashCommands, retryIfStale } from './utils/slashCommands.js';
import { SlashCommandMenu } from './components/SlashCommandMenu.jsx';
import { useAtRef } from './hooks/useAtRef.js';
import { AtRefPanel } from './components/AtRefPanel.jsx';
import { ModelBadge, ProviderAvatar, ProviderMark } from './components/ModelBadge.jsx';
import {
  RemoteControlButton, ProviderSwitcher, ModelSelector, ProviderSourceBadge, AnchoredPopover,
  useModelCatalog, fetchProviderModelCandidates, savePickedProviderModels,
} from './components/SessionSelectors.jsx';
import { mergeProviderLists, rowIsCurrent, parseAvatar, searchMarks } from './utils/providerList.js';
import { UsagePanel } from './components/UsagePanel.jsx';
import { HomeUsage } from './components/HomeUsage.jsx';
import { ProcessPanel } from './components/ProcessPanel.jsx';
import { SettingsPanel, ChatBackgroundCard, normalizeSettingsTab } from './components/SettingsPanel.jsx';
import { SettingsModalShell } from './components/SettingsModalShell.jsx';
import { resetAllLayoutDims, getPaneWeightsDim, setPaneWeightsDim, showDragBadge, hideDragBadge, SplitPane } from './hooks/useBoundaryDrag.js';
import { SidebarUpdateControl, MobileUpdateModalHost } from './components/SidebarUpdateControl.jsx';
import { PaneCountPicker } from './components/PaneCountPicker.jsx';
import {
  usePinnedPanels,
  SidebarQuickPanelsExpanded,
  SidebarCollapsedTopbarControls,
  SidebarFooter,
} from './components/SidebarQuickPanels.jsx';
import { useLayoutBudget } from './hooks/useLayoutBudget.js';
import { PanelScopeProvider, RightPanelHeader } from './components/PanelScopeContext.jsx';
import { ChatLinkPopoverHost, ChatWorkspaceContext } from './components/ChatLinkPopover.jsx';
import { isBrowserOpenHandled } from './utils/chatLinks.js';

// r339: 模块顶层加载期预注册唯一 cgui:open-in-browser 代理监听器（恒早于一切 React 组件 useEffect），
// 配合 typeof window 守卫与 Vite HMR dispose 清理，杜绝同批挂载注册序竞态与 HMR 重复挂监听。
let activeAppOpenInBrowserHandler = null;
function proxyAppOpenInBrowserEvent(ev) {
  if (typeof activeAppOpenInBrowserHandler === 'function') {
    activeAppOpenInBrowserHandler(ev);
  }
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('cgui:open-in-browser', proxyAppOpenInBrowserEvent);
  if (import.meta.hot && typeof import.meta.hot.dispose === 'function') {
    import.meta.hot.dispose(() => {
      window.removeEventListener('cgui:open-in-browser', proxyAppOpenInBrowserEvent);
      activeAppOpenInBrowserHandler = null;
    });
  }
}
import { NarrowPaneTabBar } from './components/NarrowPaneTabBar.jsx';
import {
  canExpandPanelToMain,
  equalizeAdjacentPaneWeights,
  normalizePanelId,
  readPaneWeightsForCount,
  writePaneWeightsForCount,
} from './utils/layoutBudget.js';
import { useUpdateStore, checkGuiUpdate, checkCcUpdate, reconcileCcUpdate } from './stores/updateStore.js';
import { useAutomationStore } from './stores/automationStore.js';
import { FileExplorerPanel } from './components/FileExplorerPanel.jsx';
import { SkillsPanel } from './components/SkillsPanel.jsx';
import { MarketPanel } from './components/MarketPanel.jsx';
import { AutomationsPanel } from './components/AutomationsPanel.jsx';
import { relativeOffsetTop } from './utils/markdownToc.js';

// r303: 懒加载会话制品抽屉，保证首屏主 chunk 不引入额外预览/沙箱代码。
const ArtifactsPanel = React.lazy(() =>
  import('./components/ArtifactsPanel.jsx').then((m) => ({ default: m.ArtifactsPanel })),
);
import {
  hasPendingPreviewAnnotations,
  hasActivePreviewSession,
  destroyActivePreviewSession,
} from './utils/webPreviewSessionState.js';
import {
  classifyBrowserUrl,
  isLocalBrowserClient,
  isValidOpenBrowserMode,
} from './utils/browserUrlRouter.js';
import {
  clearPendingBrowserOpenQueue,
  enqueueBrowserOpenRequest,
  hasAnyPendingBrowserAnnotations,
  setManagedCanvasPendingAnnotationsCount,
  setPendingBrowserErrorBanner,
} from './utils/browserOpenQueue.js';
// r338: 懒加载统一右侧「浏览器」面板（融合本地直连预览与受控 Chrome 实时互动画布）。
const WorkBrowserPanel = React.lazy(() =>
  import('./components/WorkBrowserPanel.jsx').then((m) => ({ default: m.WorkBrowserPanel })),
);
import { GuideTour } from './components/GuideTour.jsx';
import { useResizable as useResizableHook, Splitter as SplitterCmp } from './hooks/useResizable.jsx';
import { useAtomicIconGroup, useAtomicTopbarGroups } from './hooks/useAtomicIconGroup.js';
import { MCPPanel } from './components/MCPPanel.jsx';
import { TerminalPanel } from './components/TerminalPanel.jsx';
import { FileReviewPanel } from './components/FileChangesPanel.jsx';
import { MemoryPanel } from './components/MemoryPanel.jsx';
import { AgentsPanel } from './components/AgentsPanel.jsx';
import { AgentMonitorPanel } from './components/AgentMonitorPanel.jsx';
import ImagePanel from './components/ImagePanel.jsx';
import { ModelPickModal, replaceModelLines, stripJunkModels } from './components/ModelPickModal.jsx';
import { fetchProviderList, getCachedProviderList } from './utils/providerListFetch.js';
import ProviderListWarning from './components/ProviderListWarning.jsx';
import { SubagentView } from './components/SubagentView.jsx';
import BtwWindow from './components/BtwWindow.jsx';
import { contextCanonicalKey, isValidContextResponse, pickBreakdownTier, applyExactResult, relativeAgeLabel } from './utils/contextCache.js';
import { readCacheUsage, addCacheUsage, formatHitPct, formatHitPctOrDash, EMPTY_CACHE_USAGE } from './utils/cacheStats.js';
import {
  computeTokenRate, formatTokenRate, rememberTurnRate,
  isContentDeltaEvent, isBufferedTailFlush, rememberTurnMetrics,
} from './utils/tokenRate.js';
import { ensurePricingCatalog, subscribePricingVersion, getPricingVersion } from './utils/pricingCatalog.js';
import { afterBoot, bootSettled } from './utils/bootDefer.js';
import { slimInputHistoryOnce } from './utils/inputHistory.js';
import { queueSaveFailedNotice } from './utils/storageNotice.js';
import EnvCheckPanel from './components/EnvCheckPanel.jsx';
import OnboardingWizard from './components/OnboardingWizard.jsx';
import { useOnboardingStore } from './stores/onboardingStore.js';
import { ArtifactDock } from './components/ArtifactPreview.jsx';
import { FullDiskAccessModal } from './components/FullDiskAccessModal.jsx';
import { SkinSection } from './components/SkinPanel.jsx';
import { ProviderPriceEditor } from './components/ProviderPriceEditor.jsx';
import { ProviderKeyPoolEditor } from './components/ProviderKeyPoolEditor.jsx';
import { BUILTIN_PROVIDERS, findBuiltin, presetSuggestion } from './utils/builtinProviders.js';
import { quotaValueText } from './utils/quotaFormat.js';
import { aggregateHistoryCost, computeCostForMessage, displayUsd, formatCost, setUserPrices, observeOfficialBilling } from './utils/pricing.js';
import { extractToolResultText, toolResultFromBlock, finalizePendingToolCalls, applyFinalizedToBlocks } from './utils/toolResult.js';
import { rebuildTodosFromTaskCalls } from './utils/todos.js';
import { firstSteerableIndex, persistedSteerKeys, queueKeyFor, HOME_DRAFT_KEY, focusedComposerKey, createQueueId, isDelivered, firstDrainableIndex, isDraftQueueKey, isAutoContinueItem } from './utils/steerQueue.js';
import { QUEUE_NOTICE, reviewEvidenceUuids } from './utils/nativeQueue.js';
import { leaveSessionNotice, mergeDraftText, takeSessionNotice, migrateNoticeOwner } from './utils/sessionNotice.js';
import { imageAttachNoticeText } from './utils/imageAttachNotice.js';
import { localEntryVisible, makeClientTurnId, resolveStopOwner } from './utils/sessionFlowIdentity.js';
import { localTurnTakenOver, makeTurnIdentityIndex } from './utils/turnIdentity.js';   // r141 渲染期身份闸门
import { isInitBindingOrigin, isResetBindingOrigin, isCliNoContentPlaceholder, makeProviderModelGuard, paneMessagesOwned, lastRealModelMsg, resolveHistModel, resolveSelectorModel, resolveSendModel } from './utils/routing.js';
import { AUTO_DOWNGRADE_NOTICE, buildChatRequestBody, chatCwdFor, gateThirdPartyAuto } from './utils/chatRequest.js';
import { hasLocalWithdrawal, isLocallyWithdrawn, newMessageUuid, seenUuidsFrom, trackDelivery, trimAnchorForCheckpoint, trimAnchorForMessage, untrackDelivery, waitDeliveryGate, withdrawDelivery, withdrawUuidsFrom } from './utils/messageAnchor.js';
import { promoteDraftArtifacts } from './utils/draftPromotion.js';
import { migrateOptimisticGoalOwner, optimisticGoalForOwner, parseGoalCommand } from './utils/goal.js';
import { approvedPlanItems, migrateSessionVisibilityOwner } from './utils/plan.js';
import { nativeContextWindow, isBareClaudeAlias, pickCliContextWindow, reconcileBadgeWindow, resolveTurnUsage } from './utils/contextWindow.js';
import { createMcpNoticeLedger, formatMcpServerNotice } from './utils/mcpStatus.js';
import { classifyRepairOutcome, classifyCheckOutcome, upsertRepairHint, removeRepairHint, loadRepairHints, persistRepairHints } from './utils/repairFlow.js';
import { autoCompactTransition } from './utils/compactStatus.js';
import { THEME_TABS, readThemeTab, writeThemeTab } from './utils/themeTabs.js';
import { homeView, pickHomeProject, buildHomeDraft, enqueueHomeDraft, enqueueRestoredHomeDraft, homeDraftFromOrphan, homeGreetingParts, readHomeCustom, readHiddenHashes, visibleHomeProjects, paneMountsSessionDetail, shouldSendHomeFirstNow, equalPaneWeights, dragAdjacentPaneWeights, computeOverflowPaneMinWidths, dragOverflowPaneWeights, PANE_MIN_WIDTH_PX } from './utils/home.js';
import { subscribeSkin, getSkinVersion, getSkinState, reconcileSkinOnBoot, watchThemeForSkin } from './utils/skins.js';
import { resolveSessionDot, completionTracker, subscribeDots, getDotsVersion, RUN_MATRIX_CELLS, runCellDelayMs } from './utils/sessionDots.js';
import { seedNewSessionDefaults } from './components/UnifiedSidebar.jsx';
import { PendingAttachmentList } from './components/PendingAttachmentList.jsx';
import { ComposerContextChips } from './components/ComposerContextChips.jsx';
import { EMPTY_CONTEXT_CHIPS, waitForPendingCanvasRecompose } from './stores/sessionStore.js';
import { buildContextAwareMessage, guardPlainTextAgainstEnvelope, unpackMessageForComposerEdit } from './utils/contextChipEnvelope.js';
import { canSendAnnotatedMessage } from './utils/contextChips.js';
import { uploadAnnotatedBlob } from './utils/canvasCompose.js';
import { attachmentBlockReason, attachmentMetaForPersistence, attachmentSidecarNotice, bindDraftAttachmentSidecarsOnInit, buildAttachmentMessage, draftAttachmentRestoreNotice, pendingAttachment, persistAttachmentSidecar, resendPayloadForMessage, retryAttachmentSidecars, uploadAttachmentFile } from './utils/attachments.js';
import {
  FolderOpen, MessageSquare, ChevronLeft, ChevronRight, ChevronDown,
  Search, Hash, Layers, BarChart3, ArrowLeft, Plus,
  RefreshCw, Activity, Settings, Server, GitBranch, GitMerge, FileDiff, Check, Copy, Wrench, X,
  Sun, Moon, Monitor, Bot, History, Loader2, Shield, FolderTree, Terminal,
  ArchiveBoxDown, ArchiveRestore, Trash2, EyeOff, Columns2, Smartphone, Pencil, Type, Palette,
  Menu, SquarePen, Cpu, Circle, CheckCircle2, BookText, Sparkles, HelpCircle, Pin,
  Download, ClipboardCopy, LayoutGrid, MoreHorizontal, MoreVertical, Star, Puzzle, Package, LogOut,
  Image as ImageIcon, Paperclip, Send, CornerLeftUp, Clock, Globe, AlertTriangle, RotateCcw, SlidersHorizontal,
} from './components/Icon.jsx';
import { buildFontEntries, groupFonts, detectFonts, platformCandidates, queryLocalFontFamilies } from './utils/systemFonts.js';
import { copyText } from './utils/clipboard.js';
import { resolveNativeWindowTheme, createNativeThemeSyncer } from './utils/nativeTheme.js';
import { OFFICIAL_LOGIN_HINT, notifyOauthMissing } from './utils/officialAuth.js';
import { lastUserIndex, locateRiskAnchor, RISK_CONTINUE_PROMPT } from './utils/contentRisk.js';
import { effortCapsFor, effortAllowed, effortMemoryKey, effortSourceNote, useEffortFallback, readOwnEffort, sanitizeCustomModels } from './utils/effortCaps.js';
import { stripWorkspaceTrailingSlash, normalizeWorkspacePathForCompare, parentDirectoryOfPath } from './utils/projectPanel.js';
import { ProviderThinkingEditor } from './components/ProviderThinkingEditor.jsx';
import { UnifiedSidebar } from './components/UnifiedSidebar.jsx';
import WorktreeSessionPopover from './components/WorktreeSessionPopover.jsx';
import { WORKTREE_PATH_RE } from './utils/projectPanel.js';
import { escRoute, idleEscAction, escYieldCardId, isEditableTarget } from './utils/escAction.js';
import { isImeKeydown, isImeReactKeydown } from './utils/imeGuard.js';
import { waitingSessionKeys, countAttention, applyAttentionBadge } from './utils/attention.js';
import { startXsession, claimXsForSend, xsHoldClaimForRetry, xsAutoTitlePrompt, xsClaimNotSent, xsAutoRetrySkipped, keepLivePeer, anchorLivePeers, placeAnchoredPeers, mergeLivePeersIntoHistory, peerFromXsEvent, peerFromResultEvent, useXsSessionPending, xsSendToolIds, xsSendNotices, rememberXsSendReceipts } from './utils/xsession.js';
import { PeerMessageBubble } from './components/PeerMessageBubble.jsx';
import { XsInboundSelect, XsInboundNotice, XsPausedBanner } from './components/XsSessionControls.jsx';
import ApiErrorActions from './components/ApiErrorActions.jsx';
import { deriveApiErrorUi, deriveHistoryApiErrorUi, shouldSkipLocalErrorBlock } from './utils/apiErrorActions.js';
import { isLocalOnlyEntry, dropLocalNoticesOf, isInterruptMarker, isLocalNotice, stashLocalNotices, stashedLocalNotices, dropStashedLocalNotices, migrateLocalNoticeStash, restorableLocalNotices } from './utils/localNotice.js';
import { modelFallbackNoticeOf } from './utils/modelFallback.js';
import { ModelFallbackNotice } from './components/ModelFallbackNotice.jsx';
import { isChatStartTimeoutResponse, isChatStartTimeoutEvent, makeChatStartTimeoutNotice, appendChatStartTimeoutNotice } from './utils/chatStartTimeout.js';
import { notifyWaiting } from './utils/desktopNotify.js';
import { BG_BANNER_DELAY_MS, backgroundTurnKey, computeRoundTailCheck, dropStreamSnapshot, extractCutoffSteeredItems, hasOtherActivePaneStream, histSig, isCurrentStreamTurn, isRoundTailLanded, isStoppedSegment, mergeLiveSteerItems, nextAttachTry, nextReattachGuard, putStreamSnapshot, registerActivePaneStream, resolveStreamHistCutoff, shouldRefreshHist, shouldUpgradeReattachOnReplayComplete, shouldYieldOrphanSend, subscribeActivePaneStreams, takeStreamSnapshot } from './utils/reattach.js';
import { dropStashedUserBubble, dropUserStash, migrateUserStash, pickStashableUserBubbles, stashUserBubbles, takePendingUserBubbles } from './utils/localUserStash.js';
import { addRetained, applyRetained, cutTsOf, dropRetained, dropRetainedSince, listRetainedFor, makeRetainedEntry, migrateRetained, removeRetained, retainKindOf, retainedVersion, subscribeRetained } from './utils/retainedCopies.js';
import { dropStaleUserEchoes } from './utils/userEcho.js';
import { dropLiveCompactCoveredByHistory } from './utils/liveCompactDivider.js';
import { pruneByLiveSet } from './utils/levelPrune.js';
import { rebuildWorkflowEntry } from './utils/workflowEntry.js';
import { classifyStopTargets } from './utils/stopTargets.js';
import { SCROLL_SAVED_AT_BOTTOM, advanceScrollTransaction, beginScrollTransaction, clampScrollTop, keyRequestsReading, parseSavedScroll, resizeScrollTop, scrollPersistAllowed, scrollValueToWrite, setIfChanged, shouldPauseAutoScroll, shouldShowReturnToBottom } from './utils/scroll.js';
import { resolveSessionTitle, resolveLatestSessionTitle, resolveSubagentBreadcrumb, findLoadedSession, sessionRowTooltip } from './utils/sessionTitle.js';
import { resolveOwnedAgent } from './utils/agentOwner.js';
import { forkTitleFor, beginFork, endFork } from './utils/forkTitle.js';
import { listboxKeyAction, listboxOpenIndex } from './utils/listboxKeyboard.js';
import { createStreamCommit } from './utils/streamCommit.js';
import { subscribeAgentsActive, fetchAgentsActiveFresh } from './utils/agentsActivePoller.js';
import { startBackgroundDrainer, registerPaneDrain, beginFinalizing, setRollbackBusy, clearRollbackBusy, isRollbackBusy, bgAcceptedPids } from './utils/backgroundDrain.js';
import { createLatestGate } from './utils/latestRequest.js';

// r146b/r146c:没有任何窗格承载、也回不去的内容,按"它转成的 draft 身份"记成孤儿 draft 排队消息
// (首页「未发出的消息」按项目过滤展示)。回退裁空会话、会话失效两处共用这一个键形。
const orphanKeyFor = (projectHash) => queueKeyFor({ projectHash, draftId: newDraftId() });

// Session title with inline rename (click pencil → edit → Enter/blur saves,
// Esc cancels). Empty value reverts to the auto firstPrompt. Drafts (no stable
// sessionId yet) can't be renamed — the pencil is hidden until the first send.
function EditableSessionTitle({ session }) {
  const setCustomTitle = useStore((s) => s.setCustomTitle);
  const sid = session?.sessionId;
  // r194:手里的 session 是打开那一刻存下的对象 —— 从完成浮条 / 后台代理面板打开时只有编号,
  // 从侧栏打开时是当时的列表项快照(之后改名,快照里旧的 customTitle 会压过新名字)。
  // 改成按编号取已加载列表里最新的那一项再解析(与侧栏同口径);选择器返回字符串,列表刷新后跟着变。
  const resolved = useStore((s) => resolveLatestSessionTitle(s, session));
  const display = resolved.slice(0, 80) || '会话详情';
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef(null);
  useEffect(() => { if (editing) inputRef.current?.focus(); }, [editing]);

  const start = () => {
    if (!sid) return;
    setDraft(resolved.slice(0, 200));
    setEditing(true);
  };
  const save = () => { setCustomTitle(sid, draft); setEditing(false); };

  if (editing) {
    return (
      <input
        ref={inputRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isImeReactKeydown(e)) return; // 输入法上屏 / 取消候选那一下不是保存或取消(r147 K2)
          if (e.key === 'Enter') { e.preventDefault(); save(); }
          // 取消重命名的 Esc 已被消费,挡住 window 上的会话级监听(生成中单击即停)。
          else if (e.key === 'Escape') { e.preventDefault(); e.nativeEvent?.stopImmediatePropagation?.(); setEditing(false); }
        }}
        onBlur={save}
        maxLength={200}
        placeholder="自定义标题（留空恢复默认）"
        className="text-[0.875rem] text-ink font-display font-semibold bg-canvas-warm border border-accent/40 rounded px-1.5 py-0.5 w-full focus:outline-none"
      />
    );
  }
  return (
    <div className="group/title flex items-center gap-1.5 min-w-0">
      <span className="text-[0.875rem] text-ink font-display font-semibold truncate min-w-[80px]" title={display}>{display}</span>
      <button
        onClick={start}
        disabled={!sid}
        className="shrink-0 opacity-0 group-hover/title:opacity-100 transition-opacity p-0.5 rounded hover:bg-canvas-deep disabled:hidden"
        title="编辑会话标题"
      >
        <Pencil size={11} className="text-ink-faint" />
      </button>
    </div>
  );
}

// r211:「回到该 checkpoint」由显示该会话的窗格执行(SessionDetail 的 restoreCheckpoint:确认框要不要提示回合在跑、
// 先停回合并等停稳、同一会话的回退互斥,都要用窗格的进程与标记)。桌面入口在 SessionDetail 里,直接传 restoreCheckpoint;
// 手机抽屉菜单 MobileMenu 在 SessionDetail 之外,经这个事件交给窗格(同「会话内检索」的 cgui:open-search)。
// 窗格接住时把执行结果(Promise<boolean>)写回 detail.result;没有窗格接住就不执行,如实告知。
const CHECKPOINT_RESTORE_EVENT = 'cgui:checkpoint-restore';
function requestCheckpointRestoreInPane(req) {
  const detail = { ...req, result: null };
  window.dispatchEvent(new CustomEvent(CHECKPOINT_RESTORE_EVENT, { detail }));
  if (detail.result) return detail.result;
  confirmDialog('这次操作没有执行：当前窗格显示的不是这个会话。');
  return false;
}

// r228(接口 3.1.5):条目来自命令行自己的文件备份 —— GET /api/sessions/:id/file-checkpoints(3.2.2,最新在前、最多 100 条,
// 每条 { messageUuid, ts, label }),每条显示提问前 80 字与时间,不显示快照编号。影子快照停用后「新快照」、每条的删除与
// 「删除本会话的全部回滚点」都已去掉(旧快照的占用与删除只在设置「回滚点占用」里)。列表下方恒有一行说明还原范围。
const CHECKPOINT_TIMELINE_NOTE = '只还原写文件、改文件工具改过的文件；命令行和子代理改的文件不会还原。';
// r246(R245-1):检查点列表的条数上限,与服务端 server/services/file-history-restore.js 的 FILE_CHECKPOINTS_MAX 同值(命令行只
// 保留最近 100 个快照;检查点列表接口 server/routes/file-rewind.js 经 listFileCheckpoints 按它截断,新的在前)。前端不引用
// 服务端模块,这里抄一份同值,两边要一起改。
const FILE_CHECKPOINTS_MAX = 100;
function CheckpointButton({ sessionId, cwd, projectHash, onRestore, openSignal = 0 }) {
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState([]);

  // r146 R8:下拉开着时会话可能被换掉(回滚转 draft、/clear 轮换、会话失效转新会话),旧会话的
  // 慢响应后到会把别的会话的回滚点画上来 —— 只认最新一次请求。
  const latestLoadRef = useRef(null);
  if (!latestLoadRef.current) latestLoadRef.current = createLatestGate();
  const load = async () => {
    const isLatest = latestLoadRef.current.begin();
    if (!sessionId || !projectHash) { setEntries([]); return; }
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/file-checkpoints?projectHash=${encodeURIComponent(projectHash)}`);
      const d = await r.json();
      if (!isLatest()) return;
      // 读取失败(非 200,没有 entries)按空列表显示
      setEntries(Array.isArray(d?.entries) ? d.entries : []);
    } catch {}
  };
  useEffect(() => { if (open) load(); }, [open, sessionId, projectHash]);

  // r211:点快照 → 交给显示本会话的窗格执行(onRestore,见上面 CHECKPOINT_RESTORE_EVENT 的说明);确认框、先停回合、
  // 还原与裁剪、结果弹窗都在那里。已执行(返回 true)才收起下拉;取消、被回退互斥拦下、还原失败时下拉保持打开。
  const restore = async (entry) => {
    // r246(R245-1):目标是时间线里最早的一项(会话第一条提问)时,确认框写明回退后会新建会话。判不准时不加这一行;完成提示
    // 照旧按服务端提交结果 sessionReset 选句,不受这里影响。判不准的情况:
    // ① 时间取不到。
    // ② 条数达到服务端上限 FILE_CHECKPOINTS_MAX(见上):列表只留最新的那些,最早一项可能不是会话第一条提问(提问超过上限
    //    时是倒数第 100 条),所以达到上限就不加。
    // ③ 列表只收有快照行的提问。第一条提问恰好没有快照行(开启原生快照之前的回合等)时,最早一项其实是后面的提问,列表
    //    本身看不出来,这里仍会加这一行;回退落到哪一条、要不要新建会话以服务端为准,完成提示不会说错。
    const tsOf = (e) => (typeof e?.ts === 'number' ? e.ts : Date.parse(e?.ts));
    const t0 = tsOf(entry);
    const firstPrompt = entries.length < FILE_CHECKPOINTS_MAX && Number.isFinite(t0) && entries.every((e) => e === entry || (Number.isFinite(tsOf(e)) && tsOf(e) > t0));
    if (await onRestore?.({ entry, sessionId, cwd, projectHash, firstPrompt })) setOpen(false);
  };

  // Anchor the dropdown to the button but render it in a body portal with fixed
  // positioning, so a narrow split pane's overflow:hidden can't clip it and it
  // never spills past the pane boundary (#10). Position is clamped to viewport.
  const btnRef = useRef(null);
  const popRef = useRef(null);
  const [pos, setPos] = useState(null);
  // 点外部关闭。**原来是一层 `fixed inset-0` 隐形遮罩**:它会把点击吞掉(下面的按钮/会话行
  // 点不到,实测让"切窗格会话"这类操作第一次点击落空),而用户只想关掉这个浮层。
  // 改成 document mousedown(与坞里 PaneCountPicker 同一套)——判断点击落在浮层和触发按钮
  // 之外才关;点在触发按钮上不关(那一击由按钮自己的 onClick 接管 toggle,否则"关→又被
  // toggle 打开"永远关不掉)。
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => {
      if (btnRef.current?.contains(e.target)) return;
      if (popRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  const toggle = () => {
    if (open) { setOpen(false); return; }
    const r = btnRef.current?.getBoundingClientRect();
    if (r) {
      // getBoundingClientRect 返回视觉px(×zoom),而 fixed 的 top/left 按布局px 解释。
      // 原代码把视觉px 的 r.right 和布局px 的 innerWidth 混用 → zoom>1 时钳制按错误尺度算,
      // 浮层横向偏移/溢出(与回滚菜单同根因)。统一除以 z 折算到布局px。
      const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
      const visW = window.innerWidth / z;
      const W = 288; // w-72
      let left = r.right / z - W;
      left = Math.max(8, Math.min(left, visW - 8 - W));
      setPos({ top: r.bottom / z + 8, left });
    }
    setOpen(true);
  };

  // 键盘入口(空手双击 Esc = CLI 的 Rewind):复用上面同一个 toggle,不另造面板。
  // openSignal 是时间戳:本组件挂在会话头 ⋮ 里,⋮ 收起时整个组件卸载 —— 父级会先把 ⋮ 展开,
  // 我们在挂载后的这一帧才拿到 openSignal。用"1.5s 内算新鲜"过滤掉之后用户手动展开 ⋮
  // 导致的重挂载(那时 openSignal 还是旧值,不该再自动弹)。
  const escOpenedRef = useRef(0);
  useEffect(() => {
    if (!openSignal || openSignal === escOpenedRef.current) return;
    escOpenedRef.current = openSignal;
    if (Date.now() - openSignal > 1500) return;
    if (!open) toggle();
  }, [openSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="relative">
      <button ref={btnRef} onClick={toggle}
        className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[0.75rem] font-body transition-colors ${open ? 'bg-accent/15 text-accent' : 'bg-canvas-warm text-ink-faint hover:text-ink-muted'}`}
        title="Checkpoint 时间线">
        <History size={12} />检查点
      </button>
      {open && pos && createPortal(
        <>
          <div ref={popRef} className="glass-popover fixed w-72 max-w-[calc(var(--app-w,100vw)-1rem)] z-[56] py-1 animate-glass-rise"
            style={{ top: pos.top, left: pos.left }}>
            <div className="px-3 py-2 flex items-center justify-between border-b border-white/10">
              <span className="text-[0.75rem] uppercase tracking-wider text-ink-muted font-body">Checkpoints</span>
            </div>
            <div className="max-h-72 overflow-y-auto">
              {entries.length === 0 ? (
                <p className="px-3 py-4 text-[0.75rem] text-ink-faint text-center font-body">还没有 checkpoint</p>
              ) : entries.map((e) => (
                <button key={e.messageUuid} onClick={() => restore(e)}
                  className="w-full text-left px-3 py-2 border-b border-white/5 cg-hover">
                  {/* 提问前 80 字(服务端已压掉连续空白、截好),整段显示,不再单行截断 */}
                  <div className="text-[0.75rem] font-body text-ink-soft break-words">{e.label}</div>
                  {e.ts ? (
                    <div className="text-[0.6875rem] text-ink-faint font-mono mt-0.5">{new Date(e.ts).toLocaleString('zh-CN')}</div>
                  ) : null}
                </button>
              ))}
            </div>
            <p className="px-3 py-2 text-[0.75rem] text-ink-faint font-body leading-relaxed border-t border-white/10">{CHECKPOINT_TIMELINE_NOTE}</p>
          </div>
        </>,
        document.body,
      )}
    </div>
  );
}

// ── Theme popover (tone + font size + color family picker) ────────
// Theme is a (family, tone) pair. tone ∈ {light, dark, auto}; family maps to a
// data-cgui-theme variant. The follow-system option lives in the tone control;
// the font-size slider and family grid moved here from the old Settings 外观 tab.
const TONES = [
  { id: 'light', label: '浅色', Icon: Sun },
  { id: 'dark', label: '深色', Icon: Moon },
  { id: 'auto', label: '跟随系统', Icon: Monitor },
];

// Shared reading-font picker (同源体,桌面弹层 + 手机页共用)。枚举本设备可用字体
// (挂载时白名单 canvas 探测,永远可用;可选点按走 queryLocalFonts 拉全量,仅
// Chromium 桌面支持且需授权),追加在内置预设之后;收藏(per-device)置顶,带搜索、
// 滚动、每项以自身字体渲染预览。跨设备:各端枚举各自的字体(手机看手机的)。
function FontPicker() {
  const readingFont = useStore((s) => s.readingFont);
  const setReadingFont = useStore((s) => s.setReadingFont);
  const favorites = useStore((s) => s.favoriteFonts);
  const toggleFav = useStore((s) => s.toggleFavoriteFont);
  const [systemFamilies, setSystemFamilies] = useState([]);
  const [query, setQuery] = useState('');
  const [enumerating, setEnumerating] = useState(false);
  const [enumerated, setEnumerated] = useState(false);
  const [enumNote, setEnumNote] = useState('');

  // Whitelist probe on mount — cheap, works in every webview incl. WKWebView.
  useEffect(() => {
    try { setSystemFamilies(detectFonts(platformCandidates())); } catch { /* keep builtins only */ }
  }, []);

  // Optional full enumeration (this click is the required user gesture). Graceful:
  // 成功才隐藏按钮;null(不支持,如 WKWebView)/拒绝(WebView2 权限被拒)时保留白名单
  // 探测的列表并显示一行提示(W1:别静默移除按钮让用户以为点了失效)。
  const enumerateAll = async () => {
    setEnumerating(true);
    try {
      const fams = await queryLocalFontFamilies();
      if (fams && fams.length) { setSystemFamilies(fams); setEnumerated(true); setEnumNote(''); }
      else setEnumNote('此设备不支持或未授权全量枚举,已按内置字体库探测系统字体');
    } catch {
      setEnumNote('全量枚举被拒绝,已按内置字体库探测系统字体');
    } finally { setEnumerating(false); }
  };

  const entries = useMemo(() => buildFontEntries(systemFamilies), [systemFamilies]);
  const groups = useMemo(() => groupFonts(entries, favorites, query), [entries, favorites, query]);
  const canEnumerate = typeof window !== 'undefined' && typeof window.queryLocalFonts === 'function';
  const nothing = !groups.favorites.length && !groups.builtins.length && !groups.systems.length;

  const renderRow = (e) => {
    const selected = readingFont === e.key;
    const faved = favorites.includes(e.key);
    return (
      <div key={e.key}
        className={`flex items-center gap-1 rounded-lg px-2 py-1 transition-colors ${selected ? 'bg-accent/12' : 'hover:bg-canvas-warm'}`}>
        <button type="button" onClick={() => setReadingFont(e.key)}
          className="flex-1 min-w-0 flex items-center gap-2 py-0.5 text-left cursor-pointer"
          aria-pressed={selected}
          title={e.name}>
          <span className="flex-1 min-w-0 truncate text-[0.8125rem] text-ink" style={{ fontFamily: e.css }}>{e.name}</span>
          {selected && <Check size={14} className="text-accent shrink-0" />}
        </button>
        <button type="button" onClick={() => toggleFav(e.key)}
          className="shrink-0 p-0.5 text-ink-faint hover:text-amber-500"
          title={faved ? '取消收藏' : '收藏（置顶）'}
          aria-label={faved ? `取消收藏 ${e.name}` : `收藏 ${e.name}`}
          aria-pressed={faved}>
          <Star size={14} className={faved ? 'fill-amber-400 text-amber-400' : ''} />
        </button>
      </div>
    );
  };
  const label = (text) => <div key={`l-${text}`} className="px-2 pt-2 pb-0.5 text-[0.6875rem] uppercase tracking-wider text-ink-faint font-body">{text}</div>;

  return (
    <div className="space-y-1.5">
      <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索字体…"
        className="w-full text-[0.75rem] font-body rounded-lg border border-canvas-deep bg-canvas px-2.5 py-1.5 text-ink placeholder-ink-ghost focus:outline-none focus:border-accent" />
      <div className="max-h-[240px] overflow-y-auto -mx-0.5 px-0.5">
        {groups.favorites.length > 0 && [label('收藏'), ...groups.favorites.map(renderRow)]}
        {groups.builtins.length > 0 && [label('内置字体'), ...groups.builtins.map(renderRow)]}
        {groups.systems.length > 0 && [label('系统字体（本设备）'), ...groups.systems.map(renderRow)]}
        {nothing && <div className="px-2 py-4 text-[0.75rem] text-ink-faint text-center font-body">没有匹配的字体</div>}
      </div>
      {canEnumerate && !enumerated && (
        <button onClick={enumerateAll} disabled={enumerating}
          className="w-full text-[0.75rem] font-body rounded-lg border border-canvas-deep bg-canvas-warm px-2 py-1.5 text-ink-muted hover:text-ink disabled:opacity-50">
          {enumerating ? '正在枚举…' : '枚举本设备全部系统字体'}
        </button>
      )}
      {enumNote && <div className="px-2 pt-0.5 text-[0.75rem] text-ink-faint text-center font-body leading-snug">{enumNote}</div>}
      <div className="text-[0.8125rem] text-ink-muted leading-snug px-0.5 font-reading">
        示例 The quick brown fox · 敏捷的棕色狐狸
      </div>
    </div>
  );
}

// P1.4 / r349 M2 外观控件同源体(双入口):顶栏 ThemeToggle 弹层与 设置→外观 tab 共用这一个组件。
// 状态单一数据源 —— 全部走 sessionStore(setTheme/setUiFontScale/setUiDensity/…/localStorage),
// 两处只是同一 store 的两个 view,不各自为政。
function ThemeAppearanceBody({ inModal = false, isLocal = true, isRestricted = false } = {}) {
  const themeFamily = useStore((s) => s.themeFamily);
  const themeTone = useStore((s) => s.themeTone);
  const setTheme = useStore((s) => s.setTheme);
  const extraThemeFamilies = useStore((s) => s.extraThemeFamilies);
  const uiFontScale = useStore((s) => s.uiFontScale);
  const setUiFontScale = useStore((s) => s.setUiFontScale);
  const effDark = themeTone === 'auto' ? systemPrefersDark() : themeTone === 'dark';
  const toneKey = effDark ? 'dark' : 'light';
  // r13-p2-19:版块改 Windows 属性页式选项卡,默认「字体」;选择记本设备。
  const [tab, setTabState] = useState(() => readThemeTab());
  const setTab = (id) => { setTabState(id); writeThemeTab(id); };
  const allowLocalWrite = isLocal && !isRestricted;
  return (
    <div className={inModal ? 'space-y-4 max-w-[540px]' : 'space-y-3'}>
      {/* ── Tone (light / dark / follow-system):全局开关,常驻页签上方 ───────── */}
          <div className="flex items-center gap-1 p-1 rounded-panel cg-bg-hover">
            {TONES.map(({ id, label, Icon }) => (
              <button key={id} type="button" aria-pressed={themeTone === id} onClick={() => setTheme(themeFamily, id)}
                className={`flex-1 flex items-center justify-center gap-1 py-1.5 rounded-lg text-[0.75rem] font-body transition-colors ${
                  themeTone === id ? 'bg-accent text-on-accent shadow-panel' : 'text-ink-muted hover:text-ink'}`}>
                <Icon size={12} /> {label}
              </button>
            ))}
          </div>

          {/* ── r13-p2-19 选项卡条 ───────────────────────────── */}
          <div role="tablist" aria-label="外观设置分类" className="flex items-center gap-0.5 border-b border-canvas-deep -mx-1 px-1">
            {THEME_TABS.map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={`px-2.5 py-1.5 text-[0.75rem] font-body transition-colors border-b-2 -mb-px ${
                  tab === t.id ? 'border-accent text-ink font-medium' : 'border-transparent text-ink-muted hover:text-ink'}`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* ── Font scale(字体页)────────────────────────────── */}
          {tab === 'font' && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Type size={12} className="text-ink-muted" />
              <span className="text-[0.75rem] text-ink font-body font-medium">界面字体大小</span>
            </div>
            <div className="flex items-center gap-1 rounded-panel bg-canvas-warm p-0.5">
              {FONT_SCALES.map(({ id, label, value }) => {
                const activeScale = Math.abs(uiFontScale - value) < 0.03;
                return (
                <button key={id} type="button" aria-pressed={activeScale} data-testid={`font-scale-${id}`} onClick={() => setUiFontScale(value)}
                  className={`flex-1 py-1.5 rounded-lg text-[0.75rem] font-body transition-colors ${
                    activeScale
                      ? 'bg-accent text-on-accent shadow-panel'
                      : 'text-ink-muted hover:text-ink'}`}>
                  {label}
                </button>
                );
              })}
            </div>
          </div>
          )}

          {/* ── Reading font(字体页)──────────────────────────── */}
          {tab === 'font' && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Type size={12} className="text-ink-muted" />
              <span className="text-[0.75rem] text-ink font-body font-medium">界面与正文字体</span>
            </div>
            <FontPicker />
          </div>
          )}

          {/* ── Color family(配色页)─────────────────────────── */}
          {tab === 'color' && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Palette size={12} className="text-ink-muted" />
              <span className="text-[0.75rem] text-ink font-body font-medium">配色外观</span>
              <span className="ml-auto text-[0.6875rem] text-ink-faint font-body">当前 {toneKey === 'dark' ? '深色' : '浅色'}</span>
            </div>
            <div className={`grid grid-cols-2 gap-1.5 ${inModal ? 'max-h-[380px]' : 'max-h-[300px]'} overflow-y-auto pr-0.5`}>
              {(() => {
                const allFams = [...THEME_FAMILIES, ...extraThemeFamilies];
                const effectiveId = allFams.some((f) => f.id === themeFamily) ? themeFamily : 'default';
                return allFams.map((fam) => {
                  const sw = fam[toneKey];
                  const active = effectiveId === fam.id;
                  return (
                    <button key={fam.id} onClick={() => setTheme(fam.id, themeTone)}
                      style={{
                        backgroundColor: sw.bg, color: sw.fg,
                        borderColor: active ? sw.accent : sw.bg2,
                        borderWidth: active ? 2 : 1,
                        boxShadow: active ? `0 0 0 3px ${sw.accent}22` : 'none',
                      }}
                      className="text-left px-2 py-2 rounded-lg border flex items-center gap-2 transition-all hover:brightness-110">
                      <div className="flex gap-0.5 shrink-0 items-stretch">
                        <div className="w-3 h-6 rounded-sm" style={{ background: sw.accent }} />
                        <div className="w-1.5 h-6 rounded-sm" style={{ background: sw.bg2 }} />
                        <div className="w-1.5 h-6 rounded-sm" style={{ background: sw.fg, opacity: 0.85 }} />
                      </div>
                      <span style={{ color: sw.fg }} className="text-[0.75rem] font-body font-medium leading-tight flex-1 min-w-0 truncate">{fam.name}</span>
                      {active && <Check size={12} style={{ color: sw.accent }} className="shrink-0" />}
                    </button>
                  );
                });
              })()}
            </div>
          </div>
          )}

      {/* 界面页:聊天模式 / 显示对话头像 / 简洁首页 / 首页动效 / 实时天气 / 空间呼吸密度 / 加载动画 / 对话区背景 / 重置列宽 */}
      {tab === 'ui' && <ChatModeToggle />}
      {tab === 'ui' && <ShowChatAvatarToggle />}
      {tab === 'ui' && <HomeMinimalToggle />}
      {tab === 'ui' && <HomeMotionToggle />}
      {tab === 'ui' && <HomeWeatherControl isLocal={allowLocalWrite} />}
      {tab === 'ui' && <DensityPicker />}
      {tab === 'ui' && <LoadingStylePicker />}
      {tab === 'ui' && <ChatBackgroundCard isLocal={allowLocalWrite} />}
      {tab === 'ui' && <ResetLayoutDimsRow />}

      {/* 皮肤页(选择器+导入/生成器入口;对话框独立弹出) */}
      {tab === 'skin' && <SkinSection />}
    </div>
  );
}

function ThemeToggle() {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const themeTone = useStore((s) => s.themeTone);
  const remoteAccessProfile = useStore((s) => s.remoteAccessProfile);
  const isLocal = window.__cguiRemoteAuth?.isLocal !== false;
  const isRestricted = !isLocal && (window.__cguiRemoteAuth?.viaTunnel === true || (remoteAccessProfile && remoteAccessProfile !== 'lan-parity'));
  const ToneIcon = themeTone === 'light' ? Sun : themeTone === 'dark' ? Moon : Monitor;

  return (
    <div ref={wrapRef} className="relative">
      <button type="button" onClick={() => setOpen((v) => !v)}
        data-cgui="theme-btn"
        data-tour="theme-toggle"
        aria-haspopup="dialog"
        aria-expanded={open}
        className="min-w-7 h-7 px-2 rounded-control text-ink-muted hover:text-ink cg-hover transition-colors flex items-center justify-center gap-1 text-[0.75rem] font-body"
        title="外观">
        <ToneIcon size={13} className="shrink-0" />
        <span className="ctrl-label whitespace-nowrap">外观</span>
        <ChevronDown size={10} className="ctrl-caret text-ink-faint shrink-0" />
      </button>
      {/* Layout C:统一走 AnchoredPopover(portal 顶层 + 视口边界钳制),不再受顶栏 overflow-hidden 裁切;
          ignoreOutsideSelector 保住皮肤导入弹窗与确认弹窗(createPortal 到 body)内点击与 Esc 不误关主题弹层。 */}
      <AnchoredPopover
        anchorRef={wrapRef}
        open={open}
        onRequestClose={() => setOpen(false)}
        drop="down"
        align="right"
        ignoreOutsideSelector="[data-cgui-skin-dialog], [data-cgui-confirm]"
        className="w-[300px] max-w-[calc(var(--app-w,100vw)-1.5rem)] rounded-panel border border-canvas-deep shadow-popover p-3 max-h-[calc(var(--app-h,100dvh)-6rem)] overflow-y-auto"
      >
        <ThemeAppearanceBody isLocal={isLocal} isRestricted={isRestricted} />
      </AnchoredPopover>
    </div>
  );
}

function ShowChatAvatarToggle() {
  const showChatAvatar = useStore((s) => s.showChatAvatar);
  const setShowChatAvatar = useStore((s) => s.setShowChatAvatar);
  return (
    <div className="w-full flex items-center gap-2 py-1">
      <div className="flex-1 min-w-0">
        <div className="text-[0.75rem] text-ink font-body font-medium">显示对话头像</div>
        <div className="text-[0.6875rem] text-ink-faint font-body leading-snug">默认无头像极简排版，开启后显示消息头像</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={showChatAvatar}
        data-testid="show-chat-avatar-toggle"
        onClick={() => setShowChatAvatar(!showChatAvatar)}
        className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
          showChatAvatar ? 'bg-accent border-accent' : 'bg-canvas-deep border-canvas-sunken'
        }`}
      >
        <span
          className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
            showChatAvatar ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </button>
    </div>
  );
}

// 聊天模式开关:隐藏思考/工具/子代理/产物审查条与账单，只留纯净对话文本与必答阻断态。
function ChatModeToggle() {
  const chatMode = useStore((s) => s.chatMode);
  const setChatMode = useStore((s) => s.setChatMode);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
  return (
    <button
      type="button"
      role="switch"
      aria-checked={chatMode}
      data-testid="chat-mode-toggle"
      onClick={() => setChatMode(!chatMode)}
      className="w-full flex items-center gap-2 py-1 text-left"
    >
      <MessageSquare size={12} className="text-ink-muted shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[0.75rem] text-ink font-body font-medium">
          <span>纯聊天模式</span>
          <kbd className="px-1 py-0.25 rounded border border-canvas-deep bg-canvas-warm text-[0.625rem] font-mono text-ink-faint">
            {isMac ? '⌘⇧C' : 'Ctrl+Shift+C'}
          </kbd>
        </div>
        <div className="text-[0.6875rem] text-ink-faint font-body leading-tight">隐藏思考、工具、产物条与账单，只留纯净对话正文</div>
      </div>
      <span className={`shrink-0 w-8 h-[18px] rounded-full transition-colors relative ${chatMode ? 'bg-accent' : 'bg-canvas-sunken'}`}>
        <span className={`absolute top-[2px] w-[14px] h-[14px] rounded-full bg-white shadow transition-all ${chatMode ? 'left-[16px]' : 'left-[2px]'}`} />
      </span>
    </button>
  );
}

const UI_DENSITY_OPTIONS = [
  { id: 'compact', label: '紧凑' },
  { id: 'balanced', label: '标准' },
  { id: 'relaxed', label: '疏朗' },
];

function DensityPicker() {
  const uiDensity = useStore((s) => s.uiDensity) || 'balanced';
  const setUiDensity = useStore((s) => s.setUiDensity);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <SlidersHorizontal size={12} className="text-ink-muted shrink-0" />
        <span className="text-[0.75rem] text-ink font-body font-medium">空间呼吸密度</span>
        <span className="ml-auto text-[0.6875rem] text-ink-faint font-body">行高与留白</span>
      </div>
      <div
        aria-label="空间呼吸密度"
        data-testid="appearance-density-group"
        className="flex items-center gap-1 rounded-panel bg-canvas-warm p-0.5"
      >
        {UI_DENSITY_OPTIONS.map((opt) => {
          const active = uiDensity === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={active}
              data-testid={`appearance-density-${opt.id}`}
              onClick={() => setUiDensity(opt.id)}
              className={`flex-1 py-1.5 rounded-lg text-[0.75rem] font-body transition-colors ${
                active ? 'bg-accent text-on-accent shadow-panel' : 'text-ink-muted hover:text-ink'
              }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function HomeMotionToggle() {
  const [motion, setMotion] = useState(() => {
    try {
      const saved = localStorage.getItem('cgui-home-motion');
      return saved === 'reduced' ? 'reduced' : 'normal';
    } catch {
      return 'normal';
    }
  });
  const enabled = motion !== 'reduced';
  const toggle = () => {
    const next = enabled ? 'reduced' : 'normal';
    setMotion(next);
    try { localStorage.setItem('cgui-home-motion', next); } catch {}
    try { document.documentElement.dataset.homeMotion = next; } catch {}
  };
  return (
    <div className="w-full flex items-center gap-2 py-1">
      <Sparkles size={12} className="text-ink-muted shrink-0" />
      <div className="flex-1 min-w-0">
        <div className="text-[0.75rem] text-ink font-body font-medium">首页动效</div>
        <div className="text-[0.6875rem] text-ink-faint font-body leading-snug">关闭后版画定格静帧、古诗词停止自动轮播</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        data-testid="home-motion-toggle"
        onClick={toggle}
        className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
          enabled ? 'bg-accent border-accent' : 'bg-canvas-deep border-canvas-sunken'
        }`}
      >
        <span
          className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
            enabled ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </button>
    </div>
  );
}

function HomeWeatherControl({ isLocal = true }) {
  const [enabled, setEnabled] = useState(false);
  return (
    <div className="w-full flex items-center gap-2 py-1">
      <Sun size={12} className="text-ink-muted shrink-0" />
      <div className="flex-1 min-w-0">
        <div className="text-[0.75rem] text-ink font-body font-medium">同步首页实时天气</div>
        <div className="text-[0.6875rem] text-ink-faint font-body leading-snug">
          {isLocal ? '默认纯离线（零外部请求），开启后按所填城市同步首页气象' : '公网受限模式下禁止修改首页实时天气配置'}
        </div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        disabled={!isLocal}
        data-testid="home-weather-toggle"
        onClick={() => { if (isLocal) setEnabled((v) => !v); }}
        title={isLocal ? '切换首页实时天气同步' : '公网受限模式禁止修改实时天气配置'}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
          enabled ? 'bg-accent border-accent' : 'bg-canvas-deep border-canvas-sunken cursor-pointer'
        }`}
      >
        <span
          className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
            enabled ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </button>
    </div>
  );
}

function ResetLayoutDimsRow() {
  const [done, setDone] = useState(false);
  const timerRef = useRef(0);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  const handleReset = () => {
    resetAllLayoutDims();
    setDone(true);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setDone(false), 1800);
  };
  return (
    <div className="pt-2 border-t border-canvas-deep/60 flex items-center justify-between gap-2">
      <div className="min-w-0">
        <div className="text-[0.75rem] text-ink font-body font-medium">布局与列宽</div>
        <div className="text-[0.6875rem] text-ink-faint font-body leading-tight">恢复侧栏、分屏与设置窗默认尺寸</div>
      </div>
      <button
        type="button"
        data-testid="appearance-reset-dims-btn"
        onClick={handleReset}
        className="shrink-0 h-7 px-2.5 rounded-control border border-canvas-deep bg-canvas-warm hover:bg-canvas-deep/40 text-ink-soft hover:text-ink text-[0.75rem] font-body inline-flex items-center gap-1 transition-colors"
      >
        {done ? <Check size={12} className="text-success" /> : <RotateCcw size={12} />}
        <span>{done ? '已重置' : '重置列宽'}</span>
      </button>
    </div>
  );
}

// 简洁首页开关:隐藏单屏首页热力图与用量概览,仅保留问候语与输入框,避免遮挡皮肤背景形象。
function HomeMinimalToggle() {
  const hideHomeUsage = useStore((s) => s.hideHomeUsage);
  const setHideHomeUsage = useStore((s) => s.setHideHomeUsage);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={hideHomeUsage}
      data-testid="home-minimal-toggle"
      onClick={() => setHideHomeUsage(!hideHomeUsage)}
      className="w-full flex items-center gap-2 py-1 text-left"
    >
      <EyeOff size={12} className="text-ink-muted shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="text-[0.75rem] text-ink font-body font-medium">简洁首页</div>
        <div className="text-[0.6875rem] text-ink-faint font-body leading-tight">隐藏首页热力图与用量概览，只保留问候语与输入框，避免遮挡皮肤背景形象</div>
      </div>
      <span className={`shrink-0 w-8 h-[18px] rounded-full transition-colors relative ${hideHomeUsage ? 'bg-accent' : 'bg-canvas-sunken'}`}>
        <span className={`absolute top-[2px] w-[14px] h-[14px] rounded-full bg-white shadow transition-all ${hideHomeUsage ? 'left-[16px]' : 'left-[2px]'}`} />
      </span>
    </button>
  );
}

// 加载动画选择网格:每格实时跑对应动画,点击即选(存 store.loadingStyle)。
// 独立组件而非内联,避免主题弹窗其它交互(选色)时重渲整片动画网格。
// r154:三体 / 四体旋转的转速,存 store.loadingSpeed(localStorage cgui-loading-speed)
const LOADING_SPEED_OPTIONS = [
  { id: 'slow', label: '慢' }, { id: 'normal', label: '标准' }, { id: 'fast', label: '快' },
];

function LoadingStylePicker() {
  const loadingStyle = useStore((s) => s.loadingStyle) || DEFAULT_LOADING_STYLE;
  const setLoadingStyle = useStore((s) => s.setLoadingStyle);
  const loadingSpeed = useStore((s) => s.loadingSpeed) || DEFAULT_LOADING_SPEED;
  const setLoadingSpeed = useStore((s) => s.setLoadingSpeed);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Loader2 size={12} className="text-ink-muted" />
        <span className="text-[0.75rem] text-ink font-body font-medium">加载动画</span>
        <span className="ml-auto text-[0.6875rem] text-ink-faint font-body">AI 思考时的指示样式</span>
      </div>
      <div role="radiogroup" aria-label="加载动画样式" className="grid grid-cols-4 gap-1.5 max-h-[220px] overflow-y-auto pr-0.5">
        {LOADING_OPTIONS.map((opt) => {
          const active = loadingStyle === opt.id;
          return (
            <button key={opt.id} onClick={() => setLoadingStyle(opt.id)} title={opt.label}
              role="radio" aria-checked={active ? 'true' : 'false'} data-loading-option={opt.id}
              className={`flex flex-col items-center gap-1 px-1 py-2 rounded-lg border transition-all hover:bg-canvas-warm ${active ? 'border-accent ring-1 ring-accent/40 bg-accent/8' : 'border-canvas-deep'}`}>
              <span className="h-6 flex items-center justify-center text-accent"><LoadingMark size={20} variant={opt.id} /></span>
              <span className="text-[0.6875rem] text-ink-faint font-body leading-none truncate max-w-full">{opt.label}</span>
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-2 pt-1">
        <span className="text-[0.75rem] text-ink font-body font-medium">转速</span>
        <span className="ml-auto text-[0.6875rem] text-ink-faint font-body">随机与旋转类动画的速度</span>
      </div>
      <div role="radiogroup" aria-label="加载动画转速" className="grid grid-cols-3 gap-1.5">
        {LOADING_SPEED_OPTIONS.map((opt) => {
          const active = loadingSpeed === opt.id;
          return (
            <button key={opt.id} onClick={() => setLoadingSpeed(opt.id)}
              role="radio" aria-checked={active ? 'true' : 'false'} data-loading-speed={opt.id}
              className={`px-1 py-1.5 rounded-lg border text-[0.75rem] font-body transition-all hover:bg-canvas-warm ${active ? 'border-accent ring-1 ring-accent/40 bg-accent/8 text-ink' : 'border-canvas-deep text-ink-muted'}`}>{opt.label}</button>
          );
        })}
      </div>
    </div>
  );
}

export function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const diff = now - d;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  if (diff < 86400000 * 7) return Math.floor(diff / 86400000) + ' 天前';
  return d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

export function formatRelativeTimeCompact(iso) {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  const diff = Date.now() - ts;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h`;
  const days = Math.floor(diff / 86400000);
  if (days === 1) return '昨天';
  if (days < 7) return `${days}天前`;
  if (days < 30) return `${Math.floor(days / 7)}周前`;
  return `${Math.max(1, Math.floor(days / 30))}月前`;
}

function shortModelLabel(model) {
  if (!model || typeof model !== 'string') return '';
  return model.replace(/\[1m\]/ig, '').trim();
}

export function formatPath(path) {
  if (!path) return '';
  // 家目录缩写为 ~:同时处理 macOS(/Users/x)、Linux(/home/x)、Windows(C:\Users\x)
  return path
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^\/home\/[^/]+/, '~')
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+/i, '~');
}

export function formatPathShort(path) {
  if (!path) return '';
  // 取最后一段文件夹名。必须同时按 / 和 \ 切分——Windows 路径用反斜杠,
  // 只按 / 切会切不开,整条路径被当成"最后一段"返回(Win 上显示全路径的根因)。
  const parts = String(path).split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

// 模型的"原生上下文窗口"——用于顶部 x/窗口 徽章。
// 策略(用户要求):**默认按 1M 估算**,已知小于 1M 的模型显式回落到真实窗口。
// 优先级:① [1m] 后缀 / 名字里的 -Nm 标注 → N×1M;② -Nk 标注(moonshot-v1-128k)→ N×1K;
// ③ 已知更小的具体系列(见下,含 U3 实测:deepseek/mimo/GLM=200K、Kimi=256K)→ 其真实窗口;
// ④ 其余(gemini/gpt-5.x/minimax/grok-4 及未知第三方)→ 默认 1M。默认 1M 只是初始估算,
// /context 实测(优先级更高)或显式 [1m] 会进一步校正,不会因估大而误判(有超窗提示与 sane-ceiling)。
// 后端解析窗口缓存(与压缩联动同源:server /api/model-window → resolveModelWindow,
// 含 [1m]/实抓/模型名规则表/provider 手填)。key=模型名;provider 切换清空(同名模型
// 在不同 provider 窗口可能不同)。值:number=解析到;null=后端明确无解析(官方/未知,
// 前端走 nativeContextWindow 兜底);无 key=未查过。
const resolvedWindowCache = new Map();
// 缓存值仲裁槽(model → 六个**原始输入槽** { linked, linkedSource, linkedOrigin, provider,
// providerOrigin, cli } + 派生的 { window, source, origin, at })。三个写入点各只发自己知道
// 的那一槽,由 reconcileBadgeWindow 合并后**整体重算** ⇒ 顺序任意、重复送达结果一致;
// 不再靠 prevMeta.source 反推(r113:反推口径一漏就是"显式值小于 CLI 自报时方向反了")。
// source:'linked' = 服务端随 init 下发的压缩联动窗口(GUI 真下发给 CLI 的那个值,最权威);
//        'provider' = /api/model-window(手填/实抓/规则表);'cli' = result.modelUsage 自报。
// origin:细分出处('explicit'|'manual'|'fetched'|'rules'|'1m'),只用于徽章弹层文案。
// 【r103 覆盖方向翻转】旧口径是"cli 覆盖 provider"——但 CLI 对它不认识的第三方模型名
// 自报窗口恒 200,000,而同一时刻 GUI 已用 CLAUDE_CODE_MAX_CONTEXT_TOKENS 把 CLI 的真实
// 窗口认知/压缩线抬到手填值,于是分母显示与 CLI 实际压缩行为相反(用户实报:手填 1M,
// 第一轮结束后徽章变回 200k)。现改为 GUI 侧来源优先,CLI 自报只在 GUI 无任何来源时
// (官方模型恒如此)当分母 —— 优先级判定收在纯函数 resolveBadgeWindow。
const resolvedWindowMeta = new Map();
// 分母出处 → 弹层文案。与 resolveBadgeWindow / 服务端 resolveModelWindowInfo 同一套口径。
function winSourceLabel(meta) {
  if (!meta) return '后端解析';
  if (meta.source === 'cli') return 'CLI 自报';
  const byOrigin = {
    explicit: '设置页显式窗口', manual: 'Provider 手填', fetched: '获取模型时实抓',
    rules: '内置模型规则表', '1m': '[1m] 后缀',
  }[meta.origin];
  if (meta.source === 'explicit') return '设置页显式窗口·按 CLI 实际窗口取小';
  if (meta.source === 'linked') return `${byOrigin || '模型窗口'}·压缩联动同源`;
  return byOrigin || '后端解析';
}
if (typeof window !== 'undefined') {
  window.addEventListener('cgui:provider-change', () => { resolvedWindowCache.clear(); resolvedWindowMeta.clear(); });
}
function useResolvedWindow(model) {
  const [win, setWin] = useState(() => (model && resolvedWindowCache.has(model) ? resolvedWindowCache.get(model) : undefined));
  // provider 切换计数:同名模型跨 provider(如两家都叫 gpt-5 且被 pin)时 model 字符串不变、
  // effect 不重跑 → 清缓存也拿不到新值(判官建议2)。epoch 入 deps 强制重取。
  const [pvEpoch, setPvEpoch] = useState(0);
  useEffect(() => {
    const bump = () => setPvEpoch((n) => n + 1);
    window.addEventListener('cgui:provider-change', bump);
    return () => window.removeEventListener('cgui:provider-change', bump);
  }, []);
  // R8-6:CLI 自报窗口(result.modelUsage)落缓存后即时刷新正在显示的分母 —— 缓存命中
  // 路径不再 refetch,没有这个监听的话新值要等 model 变化/重挂载才生效。
  useEffect(() => {
    const onCliWin = (e) => {
      const m = e?.detail?.model;
      if (m && m === model && resolvedWindowCache.has(model)) setWin(resolvedWindowCache.get(model));
    };
    window.addEventListener('cgui:model-window-cli', onCliWin);
    return () => window.removeEventListener('cgui:model-window-cli', onCliWin);
  }, [model]);
  useEffect(() => {
    if (!model) { setWin(undefined); return; }
    if (resolvedWindowCache.has(model)) { setWin(resolvedWindowCache.get(model)); return; }
    let dead = false;
    fetch(`/api/model-window?model=${encodeURIComponent(model)}`)
      .then((r) => r.json())
      .then((d) => {
        // r103:provider 解析值优先于 CLI 自报(CLI 对第三方恒 200K,见 resolvedWindowMeta
        // 上方注释),但【解析为 null 时不清掉已有的 cli/linked 值】—— 官方模型后端恒返 null,
        // 清掉就把准确的 CLI 自报值抹了。已有更高优先级来源(linked)也保持不动。
        // r113:只送自己知道的那两槽,优先级与钳位整体由 reconcileBadgeWindow 重算。
        const prevMeta = resolvedWindowMeta.get(model);
        const picked = reconcileBadgeWindow(prevMeta, {
          provider: Number.isFinite(d?.window) ? d.window : null,
          providerOrigin: d?.source ?? null,
        }, model);
        resolvedWindowCache.set(model, picked.window);
        resolvedWindowMeta.set(model, picked);
        if (!dead) setWin(resolvedWindowCache.get(model));
      })
      .catch(() => { if (!dead) setWin(undefined); });
    return () => { dead = true; };
  }, [model, pvEpoch]);
  return win;
}

// nativeContextWindow 抽到 utils/contextWindow.js(纯函数,tests/unit/check-context-window.mjs 单测)。

// ─── Right Panel (overlay) ────────────────────────────────────
// 子代理终态收口的公共动作:标 done/error/stopped + 合成仍 pending 的子工具(U7:有些
// provider 不发子工具 tool_result,否则监控/展开视图永久转圈)+【级联收尾嵌套子代理】。
// tnStatus 来自 task_notification.status('completed'|'failed'|'stopped')或收口调用方语义。
// 级联(fable 评估):能起 Task 的自定义 agent(orchestrator 等)会再起嵌套子代理 B,B 被建成
// 独立 activeAgents 条目(无 status/无 sessionId),既不在 currentToolCalls 也不发以 B 为
// tool_use_id 的 task_notification → 三条收尾路径都够不着 → 监控永久"工作中"(用户实报)。
// B 一定是 A 的一个 toolCall(appendAgentTool(A,{id:B})),且 activeAgents[B] 存在 → 顺 toolCalls
// 找 activeAgents 里的后代递归收尾即可精确定位、仅限本流后代、天然不跨窗格。visited 防环。
// stopped 语义:tnStatus='stopped' 时,该 agent 若已 resultSeen(成功返回过)标 done,否则 stopped。
// teammate/子代理被 SendMessage 唤醒后,会有新的带 parent_tool_use_id 的 assistant 活动到达,
// 但此时 agent 可能已是终态(done/stopped/error)——append 路径只追加内容、不翻状态,监控就卡在
// 「已完成」不显示重新运行(用户报的 bug)。新活动到达且处于终态时复活为 working(清 finishedAt)。
// 只在 assistant 侧(message_start / 整条 assistant 消息)调用,不在 user/tool_result 侧,否则
// 完成后迟到的 tool_result 对账会误复活。终态判断做门控,避免每 token 抖动。
const AGENT_TERMINAL_STATUS = ['done', 'error', 'stopped'];
function reviveAgentIfTerminal(store, agentId) {
  if (!agentId) return;
  const ag = store.activeAgents?.[agentId];
  if (!ag) return;
  if (AGENT_TERMINAL_STATUS.includes(ag.status)) store.upsertAgent(agentId, { status: 'working', finishedAt: null, terminalAuthoritative: false, optimisticStop: false, settledBy: null });
}

// 按 task_id 反查 agent id(批A A4)。task_updated 的类型里没有 tool_use_id,原来只能查
// taskIdToToolUse —— 那是【每条 SSE 流的局部变量】,跨回合/reattach/刷新后为空。task_started
// 时把 taskId 钉在条目上后,这条线性扫描就是跨回合可用的第二把钥匙(条目数 <100,O(n) 够用)。
function findAgentIdByTaskId(st, taskId) {
  if (!taskId) return null;
  for (const [id, a] of Object.entries(st.activeAgents || {})) {
    if (a?.taskId === taskId || a?.agentTaskId === taskId) return id;
  }
  return null;
}

// 工作流阶段/助手表的写入(r114 §B1-2/3/9/9b)。CLI 每 ~10s 在 task_progress 里推一份
// 全量表,回合内经 SSE 到达、回合外经 WS 兜底(workflow-progress-bg)到达。
//   缺表 ≠ 空表:实证 6 条 task_progress 只有 2 条带表,兜底成 [] 会让阶段视图闪空白;
//   权威终态之后到达的表整条丢弃,防"完成后又转回在跑";
//   乐观 stopped(optimisticStop)例外 —— 它随时可能被权威 completed 推翻,那时若表还
//   停在停止前那份,最后几个助手会永远显示"未知"。
// SSE 那条路按 §E2-3 的源码锁把同一判据写在 task_progress 分支内(锁要求判据可见),
// 本函数是 WS 兜底那条路的写入点,两处判据必须一致(含"缺条目时补建"这一步)。
function applyWorkflowProgress(st, toolUseId, table, { taskId = null, sessionId = null } = {}) {
  if (!Array.isArray(table) || !toolUseId) return;
  let a = st.activeAgents[toolUseId];
  // 刷新/重开页面后条目随内存一起没了(它只由 live 的 task_started 建),这段空窗里的
  // 进度广播原来整批丢掉 → 卡片停在"状态未知"。缺条目时按最小形态补一条(判据见
  // utils/workflowEntry.js)。这里是【全局】广播,所以补建必须带广播自带的会话归属:
  // 拿不到归属就不建,免得别的会话的工作流在本客户端长出一张卡。
  if (!a) {
    const fresh = rebuildWorkflowEntry({ toolUseId, taskId, sessionId });
    if (!fresh) return;
    st.upsertAgent(toolUseId, fresh);
    a = st.activeAgents[toolUseId];
  }
  if (['done', 'error', 'stopped'].includes(a.status) && !a.optimisticStop) return;
  st.upsertAgent(toolUseId, { wfProgress: table, wfProgressAt: Date.now() });
}

function finalizeAgent(st, agentId, tnStatus, visited, authoritative) {
  visited = visited || new Set();
  if (visited.has(agentId)) return;
  visited.add(agentId);
  const ag = st.activeAgents[agentId];
  if (!ag) return;
  // S1:权威终态一到就清 stopSingleTask 的乐观停止标记——即便 status 与乐观 stopped 同值(下面
  // 是 no-op),也必须清,否则 stopSingleTask 的假阳性回滚会把这次真终态误翻回 working。仅
  // authoritative 清:非权威的猜测性收尾不代表"确认",不解除待回滚保护。
  if (authoritative && ag.optimisticStop) st.upsertAgent(agentId, { optimisticStop: false });
  const terminal = ['done', 'error', 'stopped'].includes(ag.status);
  // 停止链路 #1(UI 侧):taskManaged 条目的 'stopped' 只是猜测——interrupt 后前端假定
  // 进程已被杀(killedRef)/流外杀点批量收尾,但 /stop 的 2s 优雅窗可能被 interrupt 秒回的
  // interrupted result 骗过而跳过 abort,后台化子代理实际还在跑。真 task_notification
  // (authoritative=true,仅两条 task_notification 路径与 task_updated 终态传入)才是权威
  // 终态,允许覆盖 stopped 为真实状态。done/error 不覆盖(那是真终态,不回翻)。
  // 乐观 stopped(optimisticStop,stopSingleTask 打在非 taskManaged 前台子代理上的)同样
  // 可覆盖:停的瞬间子代理恰好真完成、权威 completed 到达时,不应永显「已停止」(判官 S3)。
  // settledBy(批A):终态是【我们猜出来的】—— level 存活集剪枝 / 单卡停止落空。A0 实测
  // level 信号恒在权威终态事件之前 <1ms 到达,若不许覆盖,每个任务都会先被猜成"已结束",
  // 紧随其后的真状态(failed/stopped)反而被终态幂等守卫吞掉 = 状态保真度倒退。故凡带
  // settledBy 的终态一律可被权威事件覆盖,覆盖时清掉标记。
  // r244:非权威路径写的终态没有 terminalAuthoritative 标记;水合终态只有 hydratedInFlight(证据证实确在跑)
  // 才允许被收尾改写,历史已完成/失败水合条目不碰。taskManaged 的 stopped / 乐观 stopped / 带 settledBy
  // 的猜测终态同样可覆盖。
  const canOverride = !!authoritative
    && (!!ag.settledBy
      || (ag.status === 'stopped' && (!!ag.taskManaged || !!ag.optimisticStop))
      || (!ag.terminalAuthoritative && (!ag.hydrated || ag.hydratedInFlight === true)));
  if (!terminal) {
    // stopped 语义(fable A 实测修正):用户主动停止时,CLI 给顶层 agent 发的是 is_error 的
    // "interrupted"回执(resultSeen+resultIsError),那不是真失败——只有【确实成功返回过】
    // (resultSeen 且非 error)才标 done,其余一律 stopped(而非把 interrupt 回执误报成红色"错误")。
    const status = tnStatus === 'failed' ? 'error'
      : tnStatus === 'stopped'
        // 停止:仅【确实成功返回过】才 done。但 taskManaged agent 的 resultSeen 是"已派发提前回执"
        // (非真完成,真完成只认 task_notification;能走到这说明 notification 未到=仍在跑)→ stopped。
        ? (ag.resultSeen && !ag.resultIsError && !ag.taskManaged ? 'done' : 'stopped')
      : (ag.resultIsError ? 'error' : 'done');
    const patch = {
      status, finishedAt: Date.now(),
      ...(authoritative ? { terminalAuthoritative: true } : {}),
      pendingFollowup: null,
      activeRunToolUseId: null,
      followupPid: null,
      followupTurnEpoch: null,
      prevStatusBeforeFollowup: null,
      followupPending: false,
      followupStarted: null,
    };
    if (ag.settledBy) patch.settledBy = null;
    if (ag.hydratedInFlight) patch.hydratedInFlight = false;
    if (ag.toolCalls?.some((t) => !t.result)) {
      patch.toolCalls = ag.toolCalls.map((t) => t.result ? t : { ...t, result: { content: '', isError: false, synthetic: true } });
    }
    st.upsertAgent(agentId, patch);
    clearSendAliasesForOrig(agentId);
  } else if (canOverride) {
    // 覆盖路径直接按通知 status 映射,不掺 resultIsError——interrupt 回执会把
    // resultIsError 置真,若沿用上面的 completed→(resultIsError?error:done) 逻辑,
    // 真完成会被误标 error。恒写 terminalAuthoritative:true 并清 settledBy,按需改 status/finishedAt。
    const status = tnStatus === 'failed' ? 'error' : tnStatus === 'completed' ? 'done' : 'stopped';
    // settledBy 必须清 —— 哪怕 status 恰好同值(猜的 done 撞上真 completed),留着标记
    // 卡片就会一直显示中性的"已结束"而不是绿勾"完成"。权威覆盖总是写 terminalAuthoritative 标记。
    const patch = {
      terminalAuthoritative: true,
      pendingFollowup: null,
      activeRunToolUseId: null,
      followupPid: null,
      followupTurnEpoch: null,
      prevStatusBeforeFollowup: null,
      followupPending: false,
      followupStarted: null,
    };
    if (ag.settledBy) patch.settledBy = null;
    if (ag.hydratedInFlight) patch.hydratedInFlight = false;
    if (status !== ag.status) { patch.status = status; patch.finishedAt = Date.now(); }
    st.upsertAgent(agentId, patch);
    clearSendAliasesForOrig(agentId);
  }
  // 级联:本 agent 的 toolCalls 里 id 也是 activeAgents 条目的 = 它起的嵌套子代理,一并收尾。
  // 只收【还没有终态】的后代:2026-07-27 实测(P4 probe)推翻了原来"嵌套子代理永远等不到
  // 自己的 task_notification(v0.2.211)"的前提 —— 嵌套 Agent 在父流发自己的 task_started +
  // task_notification(带自己的 tool_use_id),有独立的权威终态。所以父的终态不该再往下透传
  // 覆盖:父被停而子已完成时会把子从 done/自己的权威 stopped 误翻成父的状态。子条目若是被
  // 猜出来的 stopped,由它自己的 task_notification 经上面的 canOverride 纠正(A4b 让嵌套条目
  // 在 task_started 时就带上 taskManaged,那条路走得通)。
  // 保留的这半:父终态时把【没有自己 task 事件、仍非终态】的后代一并收尾,否则监控永久转圈。
  const ag2 = st.activeAgents[agentId];
  for (const tc of (ag2?.toolCalls || [])) {
    if (tc?.id && st.activeAgents[tc.id] && !visited.has(tc.id)) {
      const child = st.activeAgents[tc.id];
      const childTerminal = ['done', 'error', 'stopped'].includes(child.status);
      // 仅改写证据证实仍在跑的水合子条目,且不碰属于别的母会话的同 id 条目(fork 共享 tool_use_id);
      // 历史已完成/失败水合子条目不动。
      if (!childTerminal || (authoritative && child.hydratedInFlight === true && !child.terminalAuthoritative && (!child.sessionId || child.sessionId === ag.sessionId))) {
        finalizeAgent(st, tc.id, tnStatus, visited, authoritative);
      }
    }
  }
}

// 停止链路 #2:流外杀点(转后台后停止 handleStop backgroundPid 分支 / 监控面板停
// Claude 子进程 / 删会话 stopSessionProcs)杀掉进程后,该会话的 activeAgents 非终态
// 条目不会再收到任何流内信号(本地流 finally / 顶层 result / task_notification 都到
// 不了)→ 按 sessionId 精确扫描级联收尾为 stopped。sessionId 严格相等:分屏下不碰
// 其他会话;sessionId 为空的条目(draft 阶段/旧条目)保守不动。共享 visited:先收的
// 级联已把后代标终态,后续根条目经 visited 去重不会重复处理。
// excludeIds:服务端 /stop 选择性路径回的 keptToolUseIds —— 跨回合后台子代理本次【没被停】,
// 进程还活着,乐观标 stopped 会让监控卡片显示"已停止"、单卡停止按钮消失(终态不显),与
// 「停止后台 N」徽章(读服务端真值)互相矛盾。预置进 visited 即可同时跳过顶层扫描与级联,
// 且不碰它们的 optimisticStop / 停止按钮可用性。宁可漏标(留 working 等权威终态纠正)。
export function finalizeSessionAgents(sessionId, tnStatus = 'stopped', excludeIds) {
  if (!sessionId) return;
  const st = useStore.getState();
  // 三个调用方(前台停止/删会话/杀进程)全是"该会话前台活动被终止"语义 → 记入已停表,
  // 供监控页把 workflow 内层 agent(服务端 mtime 推断、无 stopped 态)覆盖显示为已停止。
  st.markSessionStopped?.(sessionId);
  const visited = new Set(Array.isArray(excludeIds) ? excludeIds : []);
  for (const [id, ag] of Object.entries(st.activeAgents || {})) {
    if (!ag || ag.sessionId !== sessionId) continue;
    // 历史水合终态不翻成 stopped;只有 hydratedInFlight(证据证实仍在跑)且未落空/未乐观停止才收尾。
    if (['done', 'error', 'stopped'].includes(ag.status) && !(ag.hydratedInFlight === true && !ag.terminalAuthoritative && !ag.settledBy && !ag.optimisticStop)) continue;
    finalizeAgent(st, id, tnStatus, visited, true);
  }
}

// 直播补齐(2026-09-13):store 里"子代理完成即推来"的金额条目 → 回合 subUsage 的形状
// (与历史那份逐字段同形,渲染层因此一行不用改)。键是 toolUseId,卡片按自己的 id 取,
// 取不到就没有 —— 所以这里给全量条目是安全的,不必按窗格/会话再切一刀。
// 空表返回 undefined(与历史"没有 subUsage 键"同形,避免多一个恒等 false 的空对象)。
export function liveSubUsageAgents(map) {
  if (!map) return undefined;
  const agents = Object.values(map);
  return agents.length ? { agents } : undefined;
}

// 修正批#7:SettingsPanelHost 已删——ProviderManager 迁出设置(providerSlot 注入不再
// 需要),PANEL_MAP 直用 SettingsPanel。

// Top-right panels — each key auto-wires a header icon (desktop + mobile menu)
// and its RightPanel body. Adding a key here is all the wiring needed.
const PANEL_MAP = {
  files: { label: '文件浏览器', icon: FolderTree, component: FileExplorerPanel },
  // 内置终端(node-pty ↔ xterm.js,见 server/routes/terminal.js);代码块 ▶ 运行也经
  // cgui-run-in-terminal 事件落到这个面板。
  term: { label: '终端', icon: Terminal, component: TerminalPanel },
  changes: { label: '文件审查', icon: FileDiff, component: FileReviewPanel },
  monitor: { label: 'Subagent 监控', icon: Activity, component: AgentMonitorPanel },
  agents: { label: '自定义 Agent（写入 ~/.claude/agents）', icon: Bot, component: AgentsPanel },
  usage: { label: '用量统计', icon: BarChart3, component: UsagePanel },
  processes: { label: '进程管理 / 停止', icon: Activity, component: ProcessPanel },
  mcp: { label: '工具（MCP 服务器 · 插件）', icon: Wrench, component: MCPPanel },
  skills: { label: 'Skill 市场（导入官方技能）', icon: Sparkles, component: SkillsPanel },
  memory: { label: 'CLAUDE.md 指令', icon: BookText, component: MemoryPanel },
  // r16-3 生图:自定义生图 provider(独立配置,不写 ~/.claude/settings.json)
  image: { label: '生图（自定义生图 provider）', icon: ImageIcon, component: ImagePanel },
  // r73 统一扩展市场:三类扩展的发现层(Skill / 插件 / MCP)。既有三个入口全部保留,
  // 这里只并"逛与装"这半边。位置排在 settings 之前:Cmd/Ctrl+1..9 按前 9 项取,
  // 插在此处不改动任何既有快捷键(image 本就在 9 之外,settings 恒为 0)。
  market: { label: '扩展市场（Skill · 插件 · MCP 浏览与安装）', icon: Package, component: MarketPanel },
  // r300 定时自动化与收件箱：排在 market 后、settings 前，保持 Cmd/Ctrl+1..9/0 键序纹丝不动。
  automations: { label: '定时自动化与收件箱', icon: Clock, component: AutomationsPanel },
  // r303 会话产物抽屉：排在 automations 后、settings 前，保持 Cmd/Ctrl+1..9/0 键序纹丝不动。
  artifacts: { label: '会话产物（Artifacts）', icon: Layers, component: ArtifactsPanel },
  // r338 统一右侧「浏览器」面板（合并原 preview + browser）：排在 artifacts 后、settings 前，保持 Cmd/Ctrl+1..9/0 与默认 4 格不变。
  browser: { label: '浏览器', icon: Globe, component: WorkBrowserPanel },
  // 文案改名(用户指定,仅显示名,id/组件/事件不动):坞入口叫「设置」,本面板入口叫「通用」。
  settings: { label: '通用', icon: Settings, component: SettingsPanel },
};

// useResizable + Splitter live in hooks/useResizable.js — kept aliased for
// the in-file callsites below.
const useResizable = useResizableHook;
const Splitter = SplitterCmp;

// Three-column resizable layout. Sidebar | main | optional right panel.
// Widths persist to localStorage. Main has a min-width floor to stop the
// chat from collapsing when both sides are stretched.
//
// Split mode: when splitMode=true, the main column splits into two equal
// SessionDetail panes with a vertical Splitter between them. Pane widths
// are managed by a single useResizable on the left pane (right pane = 1fr).
// Clicking inside a pane focuses it (sets activeTabIndex) which drives
// sidebar clicks and right-panel data sources.
// r275 版式 C：顶栏侧栏开关图标（展开实心、收起空心），位置不随左栏开合跳动。
function SidebarToggleIcon({ open }) {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" strokeWidth="1.35" />
      {open ? (
        <path
          d="M3.5 2.5H6V13.5H3.5C2.39543 13.5 1.5 12.6046 1.5 11.5V4.5C1.5 3.39543 2.39543 2.5 3.5 2.5Z"
          fill="currentColor"
        />
      ) : (
        <line x1="6" y1="2.5" x2="6" y2="13.5" stroke="currentColor" strokeWidth="1.35" />
      )}
    </svg>
  );
}

// Layout C 顶栏工作区/项目下拉选择器：与侧栏共用 hiddenProjects，首帧本地强校验快照防闪现，失败提供清晰重试。
// variant="breadcrumb" 时嵌入单窗格融合顶栏面包屑父级，挂 data-testid="breadcrumb-parent"（绝不与独立 topbar-workspace-trigger 重名）。
function TopbarWorkspacePicker({ variant = 'topbar', overrideLabel = '', overrideTitle = '' } = {}) {
  const projects = useStore((s) => s.projects) || EMPTY_ARRAY;
  const selectedProject = useStore((s) => s.selectedProject);
  const hiddenProjects = useStore((s) => s.hiddenProjects);
  const hiddenProjectsError = useStore((s) => s.hiddenProjectsError);
  const hiddenProjectsLoading = useStore((s) => s.hiddenProjectsLoading);
  const hydrateHiddenProjects = useStore((s) => s.hydrateHiddenProjects);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (open && hiddenProjects === null && !hiddenProjectsLoading && !hiddenProjectsError) {
      void hydrateHiddenProjects();
    }
  }, [open, hiddenProjects, hiddenProjectsLoading, hiddenProjectsError, hydrateHiddenProjects]);

  const cachedHidden = useMemo(
    () => (hiddenProjects === null ? readHiddenProjectsCache() : null),
    [hiddenProjects, open],
  );
  const effectiveHidden = hiddenProjects !== null ? hiddenProjects : cachedHidden;
  const waitingHydration = effectiveHidden === null && !hiddenProjectsError;
  const hardError = effectiveHidden === null && Boolean(hiddenProjectsError);
  const softError = hiddenProjects === null && effectiveHidden !== null && Boolean(hiddenProjectsError);

  const visible = useMemo(() => {
    if (effectiveHidden === null) return EMPTY_ARRAY;
    const hiddenSet = new Set(effectiveHidden);
    const curHash = selectedProject?.hash || null;
    return projects
      .filter((p) => p && (!hiddenSet.has(p.hash) || (curHash && p.hash === curHash)))
      .slice()
      .sort((a, b) => (b.lastActivity ? new Date(b.lastActivity).getTime() : -1) - (a.lastActivity ? new Date(a.lastActivity).getTime() : -1));
  }, [projects, effectiveHidden, selectedProject?.hash]);

  const pickProject = async (proj) => {
    setOpen(false);
    if (!proj) return;
    if (!(await ensureWorkspaceTrusted(proj.path))) return;
    const st = useStore.getState();
    st.setSelectedProject(proj);
    if (proj.hash) {
      st.fetchSessions(proj.hash, { silent: true });
      window.dispatchEvent(new CustomEvent('cgui:reveal-project', { detail: { hash: proj.hash } }));
    }
  };

  const browseProject = async () => {
    setOpen(false);
    if (!useStore.getState().sidebarCollapsed) {
      window.dispatchEvent(new CustomEvent('cgui:add-project'));
      return;
    }
    try {
      const lastStart = (() => { try { return localStorage.getItem('cgui-picker-last-start') || ''; } catch { return ''; } })();
      const data = await pickDirectory({ prompt: '选择工作区目录', startDir: lastStart || undefined });
      const picked = data?.path;
      if (!picked) return;
      // 与 UnifiedSidebar.registerProjectPath 保持一致：先过工作区信任门禁，再探测目录决定是否询问初始化 Git
      if (!(await ensureWorkspaceTrusted(picked))) return;
      let initGit = false;
      try {
        const pr = await fetch(`/api/projects/probe-dir?path=${encodeURIComponent(picked)}`, { cache: 'no-store' });
        const pd = pr.ok ? await pr.json().catch(() => null) : null;
        if (pd?.defaultInitGit === true) {
          initGit = await confirmDialog(
            '检测到所选文件夹为空目录，是否同时初始化 Git 仓库？',
            { confirmText: '同时初始化', cancelText: '仅添加工作区' },
          );
        }
      } catch {
        initGit = false;
      }
      const r = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _addProject: picked, _initGit: initGit }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return;
      const st = useStore.getState();
      await st.fetchProjects();
      const fresh = useStore.getState().projects || [];
      const clean = d.addedPath || stripWorkspaceTrailingSlash(picked);
      const cleanNorm = normalizeWorkspacePathForCompare(clean);
      try {
        localStorage.setItem('cgui-picker-last-start', parentDirectoryOfPath(clean));
      } catch {}
      const proj = (d.addedHash && fresh.find((p) => p.hash === d.addedHash))
        || fresh.find((p) => p?.path && normalizeWorkspacePathForCompare(p.path) === cleanNorm)
        || (d.addedHash ? { path: clean, hash: d.addedHash, sessionCount: 0, lastActivity: null } : null);
      if (proj) {
        st.setSelectedProject(proj);
        st.fetchSessions(proj.hash, { silent: true });
        if (proj.hash) {
          window.dispatchEvent(new CustomEvent('cgui:reveal-project', { detail: { hash: proj.hash } }));
        }
      }
      if (d.gitInitError) {
        useStore.getState().pushCompletionToast({
          sessionId: null,
          projectHash: d.addedHash || null,
          session: null,
          title: '已添加工作区',
          suffix: '提示',
          summary: `初始化 Git 仓库失败（${d.gitInitError}），工作区已正常添加。`,
          ts: Date.now(),
        });
      }
    } catch {}
  };

  const label = overrideLabel || (selectedProject ? formatPathShort(selectedProject.path) : '选择工作区');
  const titleText = overrideTitle
    ? `切换工作区：${overrideTitle}`
    : (selectedProject ? `切换工作区：${formatPath(selectedProject.path)}` : '选择工作区');
  const isBreadcrumb = variant === 'breadcrumb';
  return (
    <div ref={wrapRef} data-tour="workspace-picker" className={isBreadcrumb ? 'relative min-w-0 shrink max-w-[160px]' : 'relative min-w-0'}>
      {isBreadcrumb ? (
        <button
          type="button"
          data-testid="breadcrumb-parent"
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="listbox"
          aria-expanded={open}
          title={titleText}
          className="cgui-breadcrumb-parent text-[0.8125rem] font-medium font-body text-ink-muted hover:text-ink transition-colors truncate max-w-full inline-flex items-center gap-0.5 min-w-0"
        >
          <span className="truncate">{label}</span>
        </button>
      ) : (
        <button
          type="button"
          data-testid="topbar-workspace-trigger"
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="listbox"
          aria-expanded={open}
          title={titleText}
          className="h-7 px-2 rounded-control cg-hover text-[0.8125rem] font-body text-ink flex items-center gap-1.5 min-w-0 transition-colors"
        >
          <FolderOpen size={13} className="text-ink-muted shrink-0" />
          <span className="ctrl-label truncate max-w-[140px]">{label}</span>
          <ChevronDown size={10} className="ctrl-caret text-ink-faint shrink-0" />
        </button>
      )}
      <AnchoredPopover
        anchorRef={wrapRef}
        open={open}
        onRequestClose={() => setOpen(false)}
        drop="down"
        align="left"
        className="w-72 max-w-[calc(var(--app-w,100vw)-1.5rem)] py-1 max-h-[min(60vh,calc(var(--app-h,100dvh)-6rem))] flex flex-col overflow-hidden"
      >
        <div className="px-3 py-1.5 text-[0.75rem] text-ink-faint uppercase tracking-wider font-body border-b border-canvas-deep/60 shrink-0">
          切换工作区 / Worktree
        </div>
        {softError && (
          <div className="px-3 py-1.5 text-[0.75rem] text-warning bg-warning/10 border-b border-canvas-deep/60 flex items-center justify-between gap-2 shrink-0 font-body">
            <span className="truncate">隐藏列表同步失败，已按上次缓存过滤</span>
            <button
              type="button"
              onClick={() => void hydrateHiddenProjects(true)}
              className="shrink-0 text-accent hover:underline font-medium"
            >
              重试
            </button>
          </div>
        )}
        <div role="listbox" aria-label="切换工作区" className="overflow-y-auto flex-1 py-0.5">
          {waitingHydration ? (
            <div data-testid="topbar-workspace-loading" className="px-3 py-2.5 text-[0.75rem] text-ink-faint font-body">
              正在加载工作区…
            </div>
          ) : hardError ? (
            <div data-testid="topbar-workspace-error" className="px-3 py-2.5 space-y-2 text-[0.75rem] font-body">
              <div className="text-error">隐藏列表加载失败，无法确认隐藏目录</div>
              <button
                type="button"
                data-testid="topbar-workspace-retry"
                onClick={() => void hydrateHiddenProjects(true)}
                className="px-2.5 py-1 rounded-control bg-accent text-on-accent text-[0.75rem] font-medium hover:opacity-90 transition-opacity"
              >
                重试
              </button>
            </div>
          ) : visible.length === 0 ? (
            <div className="px-3 py-2 text-[0.75rem] text-ink-faint font-body">
              {projects.length > 0 ? '所有工作区已隐藏，可在侧栏取消隐藏' : '暂无工作区'}
            </div>
          ) : visible.map((p) => {
            const active = selectedProject?.hash === p.hash;
            return (
              <button
                key={p.hash}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => pickProject(p)}
                title={formatPath(p.path)}
                className={`w-full text-left px-3 py-1.5 text-[0.8125rem] font-body flex items-center justify-between gap-2 hover:bg-canvas-warm transition-colors ${active ? 'bg-accent/10 text-accent font-medium' : 'text-ink-soft'}`}
              >
                <span className="min-w-0 flex-1 truncate font-body">{formatPathShort(p.path)}</span>
                {p.isWorktree && <span className="shrink-0 text-[0.6875rem] px-1 py-px rounded bg-canvas-deep/60 text-ink-faint font-mono">WT</span>}
                {active && <Check size={12} className="shrink-0 text-accent" />}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={browseProject}
          className="w-full text-left px-3 py-1.5 text-[0.8125rem] font-body text-accent hover:bg-canvas-warm border-t border-canvas-deep/60 shrink-0"
        >
          + 浏览新文件夹…
        </button>
      </AnchoredPopover>
    </div>
  );
}

// r275 版式 C：全部 12 功能面板入口已迁入左侧栏 SidebarQuickPanels（展开态置顶 4 格 + 更多浮层，收起态 44px 全工具轨），
// 保留 PANEL_SHORT 与 PANEL_MAP 原始键序（Cmd/Ctrl+1..9/0 快捷键与视觉顺序解耦、一字不变）。
const PANEL_SHORT = {
  files: '文件', term: '终端', monitor: '监控', agents: 'Agent', usage: '用量', processes: '进程',
  changes: '审查', mcp: '工具', skills: '技能', memory: '指令', image: '生图', market: '市场', automations: '自动化', artifacts: '产物', browser: '浏览器', settings: '设置',
};

// Tracks whether the viewport is phone-sized (≤767px). Drives the mobile
// layout: sidebar/right-panel become full-height overlays instead of inline
// columns, and split mode collapses to a single pane (no room to tile).
function useIsMobile() {
  const [isMobile, setIsMobile] = useState(
    typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const on = (e) => setIsMobile(e.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return isMobile;
}

function MainLayout({ sidebarCollapsed, selectedProject, rightPanel, setRightPanel, settingsOpen = false, onToggleSettings = null, isMobile, onNewChat = null, updateNotice = null, jumpToUpdate = null, attentionCount = 0, renderDesktopTopbar = null }) {
  const sidebarRef = useRef(null);
  const rightShellRef = useRef(null);
  const isMacPlatform = useMemo(() => (
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
  ), []);
  const [sidebarWidth, onSidebarDrag, resetSidebarWidth] = useResizable({
    initial: 248, min: 190, max: 420, axis: 'x', storageKey: 'cgui-sidebar-width', dimKey: 'leftW', targetRef: sidebarRef, liveSlot: RESIZE_SLOTS.SIDEBAR,
  });
  const { pinned: pinnedPanels, pinPanel, unpinPanel, reorderPinned, resetPinned } = usePinnedPanels();
  const runningCount = useStore((s) => s.runningSessionIds?.size || 0);
  const automationUnread = useAutomationStore((s) => s.summary.unreadCount);
  const automationRunning = useAutomationStore((s) => s.summary.runningCount);
  const paneCount = useStore((s) => s.paneCount);
  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const setActiveTabIndex = useStore((s) => s.setActiveTabIndex);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  // BH-1b: dock 态。桌面端 dock 优先占右栏(rightPanel 让位);移动端不渲 dock(走全屏遮罩)。
  const artifactDock = useStore((s) => s.artifactDock);
  const closeArtifactDock = useStore((s) => s.closeArtifactDock);
  const paneSessions = useStore((s) => s.paneSessions);
  const selectedSession = useStore((s) => s.selectedSession);
  const uiFontScale = useStore((s) => s.uiFontScale); // r144:字号档变了要重算内容区基准

  // r275: 终端/审查扩大到主区状态与最近活跃分屏历史（全部 hooks 严格置于 isMobile 早返回之前）
  const mainStageRef = useRef(null);
  const [panelExpandedToMain, setPanelExpandedToMain] = useState(false);
  const [recentPaneOrder, setRecentPaneOrder] = useState(() => [activeTabIndex]);

  useEffect(() => {
    setRecentPaneOrder((prev) => {
      const filtered = prev.filter((idx) => idx !== activeTabIndex && idx >= 0 && idx < paneCount);
      return [activeTabIndex, ...filtered];
    });
  }, [activeTabIndex, paneCount]);

  // 扩大主区自动退出条件（F1）：切到非 term/changes 面板、关面板、开非共存 dock、切分屏数、新建会话
  useEffect(() => {
    if (!rightPanel || !canExpandPanelToMain(rightPanel)) {
      setPanelExpandedToMain(false);
    }
  }, [rightPanel]);

  useEffect(() => {
    if (artifactDock && !artifactDock.coexist) {
      setPanelExpandedToMain(false);
    }
  }, [artifactDock]);

  const prevPaneCountRef = useRef(paneCount);
  useEffect(() => {
    if (prevPaneCountRef.current !== paneCount) {
      prevPaneCountRef.current = paneCount;
      setPanelExpandedToMain(false);
    }
  }, [paneCount]);

  useEffect(() => {
    const onExitExpand = () => setPanelExpandedToMain(false);
    window.addEventListener('cgui:exit-panel-expand', onExitExpand);
    return () => window.removeEventListener('cgui:exit-panel-expand', onExitExpand);
  }, []);

  const focusedSessionId = (paneSessions?.[activeTabIndex]?.sessionId) || selectedSession?.sessionId || null;
  const prevFocusedSessionIdRef = useRef(focusedSessionId);
  useEffect(() => {
    if (prevFocusedSessionIdRef.current && !focusedSessionId) {
      setPanelExpandedToMain(false);
    }
    prevFocusedSessionIdRef.current = focusedSessionId;
  }, [focusedSessionId]);

  const rightOpenForBudget = !isMobile && Boolean(rightPanel && (!artifactDock || artifactDock.coexist));
  const {
    budget,
    rightWidth: rightPanelWidth,
    onRightPanelDrag: onRightDrag,
    resetRightPanelWidth,
  } = useLayoutBudget({
    stageRef: mainStageRef,
    rightShellRef,
    enabled: !isMobile,
    rightOpen: rightOpenForBudget,
    rightPanelId: rightPanel,
    panelExpandedToMain,
    paneCount,
    activeTabIndex,
    recentPaneOrder,
  });

  const toggleRightPanel = useCallback(
    (id) => setRightPanel((cur) => (cur === id ? null : id)),
    [setRightPanel],
  );
  const panelStatusMap = useMemo(() => {
    const map = {};
    if (attentionCount > 0) {
      map.monitor = {
        kind: 'attention',
        title: `${attentionCount} 项在等你处理（待处理授权 / 卡住的后台代理），见监控面板`,
      };
    }
    if (runningCount > 0) {
      map.processes = {
        kind: 'running',
        title: `${runningCount} 个会话进程运行中`,
      };
    }
    if (automationUnread > 0) {
      map.automations = {
        kind: 'attention',
        badgeCount: automationUnread,
        title: `${automationUnread} 条未读自动化运行结果${automationRunning > 0 ? ` · ${automationRunning} 个运行中` : ''}`,
      };
    } else if (automationRunning > 0) {
      map.automations = {
        kind: 'running',
        title: `${automationRunning} 个自动化任务运行中`,
      };
    }
    return map;
  }, [attentionCount, runningCount, automationUnread, automationRunning]);
  const appVersion = typeof __BUILD_VERSION__ === 'string' ? __BUILD_VERSION__ : '';
  // r144:把「可见内容区」的位置与宽度暴露成 CSS 变量(挂 <html>,portal 出去的浮层也读得到),供更新提示 /
  // 更新说明这类浮层**在内容区里居中**(而不是按整个窗口居中 —— 有会话列表/右侧面板时会看着压一边)。
  useLayoutEffect(() => {
    let ro = null;
    let raf = 0;
    let el = null;
    const measure = () => {
      if (document.documentElement.hasAttribute('data-cgui-resizing')) return;
      const target = el && el.offsetWidth > 0 ? el : mainStageRef.current;
      if (!target) return;
      const appRoot = target.closest('[data-cgui-app-root]') || document.getElementById('root')?.firstElementChild || null;
      let left = 0;
      for (let node = target; node && node !== appRoot; node = node.offsetParent) {
        left += node.offsetLeft || 0;
      }
      const s = document.documentElement.style;
      s.setProperty('--content-left', Math.round(left) + 'px');
      s.setProperty('--content-w', Math.round(target.offsetWidth) + 'px');
    };
    const attach = () => {
      el = document.querySelector('[data-cgui-pane-split]');
      if (!el && !mainStageRef.current) { raf = requestAnimationFrame(attach); return; }
      measure();
      ro = new ResizeObserver(measure);
      if (el) ro.observe(el);
      if (mainStageRef.current && mainStageRef.current !== el) ro.observe(mainStageRef.current);
    };
    attach();
    window.addEventListener('resize', measure);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('cgui:resize-end', measure);
      const s = document.documentElement.style;
      s.removeProperty('--content-left');
      s.removeProperty('--content-w');
    };
  }, [isMobile, sidebarCollapsed, sidebarWidth, rightPanel, rightPanelWidth, budget.rightOverlay, budget.expanded, budget.rightRenderWidth, uiFontScale]);

  // 聚焦窗格的会话 id 变化 → 旧 artifact 不再相关,自动关 dock(首挂载也触发一次,无害)。
  useEffect(() => { closeArtifactDock(); }, [focusedSessionId, closeArtifactDock]);
  // r303: 双保险防双预览并排 —— 处于 artifacts 面板时绝不允许 coexist ArtifactDock 并存。
  useEffect(() => {
    if (rightPanel === 'artifacts' && artifactDock?.coexist) {
      closeArtifactDock();
    }
  }, [rightPanel, artifactDock, closeArtifactDock]);

  const onUpdatePopoverOpen = useCallback(() => {
    window.dispatchEvent(new CustomEvent('cgui:dismiss-update-modal'));
  }, []);

  const renderFooterUpdateSlot = useCallback(
    ({ compact, topbarFallback = false }) => (
      <SidebarUpdateControl
        compact={compact}
        topbarFallback={topbarFallback}
        drop={topbarFallback ? 'down' : 'up'}
        updateNotice={updateNotice}
        jumpToUpdate={jumpToUpdate}
        appVersion={appVersion}
        onPopoverOpen={onUpdatePopoverOpen}
      />
    ),
    [updateNotice, jumpToUpdate, appVersion, onUpdatePopoverOpen],
  );

  // ── Mobile: single column; sidebar + right panel are tap-away overlays ──
  if (isMobile) {
    return (
      <PanelScopeProvider rightPanel={rightPanel}>
        <div className="flex-1 flex min-h-0 overflow-hidden relative">
          <main className="flex-1 flex flex-col relative overflow-hidden min-w-0">
            {/* Split mode has no room on a phone — always show one pane. */}
            <ErrorBoundary label="会话区"><SessionDetail tabIndex={0} mobileChrome /></ErrorBoundary>
          </main>

          {/* Sidebar drawer — Claude-app style multi-level menu */}
          {!sidebarCollapsed && (
            <>
              <div className="fixed inset-0 z-40 bg-black/40 animate-fade-in" onClick={toggleSidebar} />
              <aside className="mobile-drawer z-50 glass-thick flex flex-col overflow-hidden animate-glass-rise">
                <MobileMenu setRightPanel={setRightPanel} onClose={toggleSidebar} updateNotice={updateNotice} />
              </aside>
            </>
          )}

          {rightPanel && (
            <div data-testid="right-panel-shell" data-panel-mode="mobile" className="fixed inset-0 z-50 bg-canvas animate-glass-rise flex">
              <ErrorBoundary key={rightPanel} label="面板"><RightPanel panelId={rightPanel} onClose={() => setRightPanel(null)} width="100%" isMobile /></ErrorBoundary>
            </div>
          )}
        </div>
      </PanelScopeProvider>
    );
  }

  // ── Desktop / tablet: r325b 双纵列通顶骨架（左栏通顶 + 右侧主区通顶含融合顶栏；收起左栏释放 44px 轨全宽） ──
  const rightExpandToggle = canExpandPanelToMain(rightPanel)
    ? () => setPanelExpandedToMain((v) => !v)
    : null;

  const collapsedTopbarControls = sidebarCollapsed ? (
    <SidebarCollapsedTopbarControls
      pinned={pinnedPanels}
      rightPanel={rightPanel}
      settingsOpen={settingsOpen}
      onTogglePanel={toggleRightPanel}
      onToggleSettings={onToggleSettings}
      onNewChat={onNewChat}
      onExpandSidebar={toggleSidebar}
      panelStatusMap={panelStatusMap}
      renderFooterUpdateSlot={renderFooterUpdateSlot}
      sidebarToggleIcon={<SidebarToggleIcon open={false} />}
    />
  ) : null;

  return (
    <PanelScopeProvider rightPanel={rightPanel}>
      <div className="flex-1 flex flex-row min-w-0 min-h-0 gap-0 p-0 overflow-hidden">
        {!sidebarCollapsed && (
          <>
            <aside
              ref={sidebarRef}
              data-cgui="sidebar"
              style={{ width: sidebarWidth }}
              className="sidebar-flank shrink-0 flex flex-col overflow-hidden"
            >
              {/* r325b: 左栏通顶 44px 顶区（与右侧融合顶栏等高零台阶，macOS 非全屏承载 78px 红黄绿灯安全区） */}
              <div
                data-cgui="sidebar-header"
                data-testid="sidebar-header"
                className="h-[var(--cgui-topbar-h)] min-h-[var(--cgui-topbar-h)] px-3 flex items-center justify-between gap-1 shrink-0 select-none"
              >
                <div data-tauri-drag-region="" className="flex-1 min-w-4 self-stretch" />
                <button
                  type="button"
                  data-tour="sidebar-toggle"
                  data-testid="sidebar-toggle"
                  onClick={toggleSidebar}
                  aria-pressed={true}
                  className="w-[28px] h-[28px] rounded-control transition-colors inline-flex items-center justify-center shrink-0 text-ink cg-hover"
                  title="收起左侧栏"
                  aria-label="收起左侧栏"
                >
                  <SidebarToggleIcon open={true} />
                </button>
              </div>
              <div className="shrink-0 px-[10px] pt-1 pb-[6px]">
                <button
                  type="button"
                  data-cgui="sidebar-new-chat"
                  data-testid="sidebar-new-session"
                  data-tour="sidebar-new-session"
                  onClick={() => onNewChat?.()}
                  title={isMacPlatform ? '新建对话 (⌘N)' : '新建对话 (Ctrl+N)'}
                  className="w-full min-h-[36px] px-3 py-2 rounded-control border border-canvas-deep bg-[var(--cgui-surface-elevated)] hover:bg-canvas-warm text-ink text-[0.8125rem] font-medium font-body flex items-center gap-2 text-left transition-colors shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
                >
                  <Plus size={15} className="shrink-0 text-ink-soft" />
                  <span className="truncate">新建对话</span>
                </button>
              </div>
              <SidebarQuickPanelsExpanded
                pinned={pinnedPanels}
                onPin={pinPanel}
                onUnpin={unpinPanel}
                onReorder={reorderPinned}
                onReset={resetPinned}
                rightPanel={rightPanel}
                onTogglePanel={toggleRightPanel}
                panelStatusMap={panelStatusMap}
              />
              <div className="flex-1 min-h-0 overflow-hidden">
                <UnifiedSidebar />
              </div>
              <SidebarFooter
                rightPanel={rightPanel}
                settingsOpen={settingsOpen}
                onToggleSettings={onToggleSettings || (() => toggleRightPanel('settings'))}
                updateNotice={updateNotice}
                appVersion={appVersion}
                renderFooterUpdateSlot={renderFooterUpdateSlot}
              />
            </aside>
            <Splitter
              testId="sidebar-resizer"
              ariaLabel="调节左侧栏宽度"
              onMouseDown={onSidebarDrag}
              onDoubleClick={resetSidebarWidth}
              title="拖动调节左侧栏宽度（双击恢复默认）"
              axis="x"
            />
          </>
        )}

        {/* 右纵列：主区独立通顶（融合顶栏 + 跨会话暂停条 + 主舞台/右面板 + ArtifactDock） */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          {renderDesktopTopbar ? renderDesktopTopbar({ collapsedControls: collapsedTopbarControls }) : null}
          <XsPausedBanner />
          <div className="flex-1 flex min-w-0 min-h-0 overflow-hidden">
            {/* r275: SplitMain 与 RightPanel 的共同父容器 mainStageRef（useLayoutBudget ResizeObserver 唯一宿主） */}
            <div
              ref={mainStageRef}
              data-testid="main-stage"
              className="flex-1 flex min-w-0 min-h-0 relative overflow-hidden"
            >
              {/* 始终保持 SplitMain 挂载（扩大主区时以 display:none 保活会话草稿、流状态与滚动位置） */}
              <main
                className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden"
                style={budget.expanded ? { display: 'none' } : undefined}
              >
                {budget.foldedTabs && !budget.expanded && (
                  <NarrowPaneTabBar
                    paneCount={paneCount}
                    activeTabIndex={activeTabIndex}
                    visiblePaneIndices={budget.visiblePaneIndices}
                    onSelectTab={setActiveTabIndex}
                    sidebarCollapsed={sidebarCollapsed}
                    onCollapseSidebar={toggleSidebar}
                  />
                )}
                <SplitMain
                  activeTabIndex={activeTabIndex}
                  setActiveTabIndex={setActiveTabIndex}
                  visiblePaneIndices={budget.visiblePaneIndices}
                  foldedTabs={budget.foldedTabs}
                  allHidden={budget.expanded}
                />
              </main>

              {/* 右侧面板：停靠 / 窄窗浮动 / 扩大主区三态保持同一 React 树位置与 ErrorBoundary key={rightPanel}，
                  切换形态绝不卸载重建 TerminalPanel（PTY/xterm）或 FileReviewPanel */}
              {rightOpenForBudget && (
                <>
                  {!budget.expanded && !budget.rightOverlay && (
                    <Splitter
                      testId="right-panel-resizer"
                      ariaLabel="调节功能面板宽度"
                      onMouseDown={onRightDrag}
                      onDoubleClick={resetRightPanelWidth}
                      axis="x"
                      title="拖动调节功能面板宽度（双击恢复默认）"
                    />
                  )}
                  <div
                    ref={rightShellRef}
                    data-testid="right-panel-shell"
                    data-panel-mode={budget.expanded ? 'expanded' : budget.rightOverlay ? 'overlay' : 'docked'}
                    style={
                      budget.expanded
                        ? { flex: '1 1 0%', minWidth: 0 }
                        : budget.rightOverlay
                          ? { position: 'absolute', top: 0, right: 0, bottom: 0, width: budget.rightRenderWidth, zIndex: 32 }
                          : { width: budget.rightRenderWidth }
                    }
                    className={
                      budget.expanded
                        ? 'flex min-w-0 min-h-0 overflow-hidden'
                        : budget.rightOverlay
                          ? 'flex min-h-0 shadow-popover bg-canvas'
                          : 'shrink-0 flex min-h-0 overflow-hidden'
                    }
                  >
                    {budget.rightOverlay && !budget.expanded && (
                      <Splitter
                        testId="right-panel-resizer"
                        ariaLabel="调节功能面板宽度"
                        onMouseDown={onRightDrag}
                        onDoubleClick={resetRightPanelWidth}
                        axis="x"
                        className="cgui-resizer-overlay"
                        title="拖动调节功能面板宽度（双击恢复默认）"
                      />
                    )}
                    <ErrorBoundary key={rightPanel} label="面板">
                      <RightPanel
                        panelId={rightPanel}
                        onClose={() => setRightPanel(null)}
                        width="100%"
                        isOverlay={budget.rightOverlay}
                        isExpanded={budget.expanded}
                        onToggleExpand={rightExpandToggle}
                      />
                    </ErrorBoundary>
                  </div>
                </>
              )}
            </div>

            {/* BH-1b / CK-5: ArtifactDock 独立占据最右侧（非 coexist 时 rightOpenForBudget 为 false，自动让位） */}
            {artifactDock && <ArtifactDock />}
          </div>
        </div>
      </div>
    </PanelScopeProvider>
  );
}

// Renders `paneCount` (1..6) SessionDetail panes side-by-side. The active pane
// gets an accent ring so the user knows which one a sidebar click fills. Each
// pane carries a slim chrome bar (pane # + close ✕). Closing only removes the
// pane from view (closePane) — it never kills the CLI process or the session.
//
// r251/r294: panes share the row by proportional weights (flexGrow = weight,
// flexBasis = 0); each pane keeps min-width PANE_MIN_WIDTH_PX (288px) and the row
// scrolls horizontally when the total minimum width exceeds the viewport.
// Dragging a splitter redistributes only its two adjacent panes; double-click
// resets all panes to equal weights.
// 关窗格前的守卫:被关窗格的会话正在运行(runningCwds)或有待处理授权(pendingPermissions)时先确认。
// 授权卡只在该窗格的 SessionDetail 里渲染,关掉窗格 = 卡片随之 unmount,后端进程不被杀、会一直
// 挂着等授权 → 会话卡住(用户实报 Bug4)。这里让用户知情:关闭后可在左侧列表重开该会话继续处理。
// keydown(Delete)与 UI 关闭按钮两处共用,避免逻辑漂移。
async function closePaneGuarded(i) {
  const st = useStore.getState();
  // 单窗格也允许"关闭此窗格" = 把本格清空回到新建会话态(closePane 的单窗格分支),
  // 所以这里不再早退;只是关掉后不会剩下别的窗格而已。
  const solo = (st.paneCount || 1) <= 1;
  const sess = st.paneSessions?.[i];
  const busy = sess && ((sess.projectPath && st.runningCwds?.has(sess.projectPath))
    || st.pendingPermissions.some((p) => p.sessionId === sess.sessionId));
  if (!busy) { st.closePane(i); return; }   // 不忙:同步直接关,无 await 无竞态
  const paneId = st.paneIds?.[i];           // 稳定身份,await 期间 index 可能左移
  if (!(await confirmDialog(
    '该窗格的会话正在运行或等待授权。关闭窗格后，它的授权请求将无处显示、会话可能卡在等待（进程不会被杀）。关闭后可在左侧会话列表重新打开它继续。确定关闭？',
    { danger: true }))) return;
  // 确认期间别处可能关了窗格使 index 左移 → 按稳定 paneId 重新定位再关,避免关错窗格(判官指双击竞态)。
  const st2 = useStore.getState();
  const idx = paneId != null ? (st2.paneIds || []).indexOf(paneId) : i;
  if (idx >= 0 && (solo || (st2.paneCount || 1) > 1)) st2.closePane(idx);
}

function SplitMain({ activeTabIndex, setActiveTabIndex, visiblePaneIndices = null, foldedTabs = false, allHidden = false }) {
  const paneCount = useStore((s) => s.paneCount);
  const paneSessions = useStore((s) => s.paneSessions);
  const paneIds = useStore((s) => s.paneIds);
  const paneGenerations = useStore((s) => s.paneGenerations);
  const artifactDock = useStore((s) => s.artifactDock);
  const rowRef = useRef(null);

  // r275/r276/r349 M5: 统一接入唯一真源 cgui-layout-dims-v1.paneWeights（水填充下限 0.12 且精确总和 === 1），
  // 兼容同步旧键 cgui-pane-weights；Pointer Events + rAF 直写 DOM + portal drag-size-badge。
  const readWeightsFor = useCallback((count) => {
    const n = Math.max(1, Math.min(6, Math.floor(Number(count) || 1)));
    if (n <= 1) return equalPaneWeights(1);
    const v1 = getPaneWeightsDim(n);
    if (Array.isArray(v1) && v1.length === n) return v1.map((w) => w * n);
    return readPaneWeightsForCount(n);
  }, []);
  const saveWeightsFor = useCallback((count, nextArr) => {
    const n = Math.max(1, Math.min(6, Math.floor(Number(count) || 1)));
    if (n <= 1) return equalPaneWeights(1);
    const clampedFractions = setPaneWeightsDim(n, nextArr);
    const scaled = Array.isArray(clampedFractions) && clampedFractions.length === n
      ? clampedFractions.map((w) => w * n)
      : equalPaneWeights(n);
    writePaneWeightsForCount(n, scaled);
    return scaled;
  }, []);
  const [weights, setWeights] = useState(() => readWeightsFor(paneCount));
  const weightsRef = useRef(weights);
  weightsRef.current = weights;
  const activeSplitDragCleanupRef = useRef(null);
  const [rowWidth, setRowWidth] = useState(0);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return undefined;
    let raf = 0;
    const syncRowWidth = () => {
      const w = Math.round(row.clientWidth || 0);
      if (w > 0) setRowWidth((prev) => (prev === w ? prev : w));
    };
    syncRowWidth();
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (document.documentElement.hasAttribute('data-cgui-resizing')) return;
        if (raf) cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (!document.documentElement.hasAttribute('data-cgui-resizing')) syncRowWidth();
        });
      });
      ro.observe(row);
    }
    window.addEventListener('cgui:resize-end', syncRowWidth);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('cgui:resize-end', syncRowWidth);
    };
  }, []);

  useEffect(() => () => {
    activeSplitDragCleanupRef.current?.();
  }, []);

  useEffect(() => {
    activeSplitDragCleanupRef.current?.();
    const next = readWeightsFor(paneCount);
    weightsRef.current = next;
    setWeights(next);
  }, [paneCount, readWeightsFor]);

  useEffect(() => {
    const onResetAll = () => {
      const next = equalPaneWeights(paneCount);
      weightsRef.current = next;
      setWeights(next);
    };
    window.addEventListener('cgui:layout-dims-reset', onResetAll);
    return () => window.removeEventListener('cgui:layout-dims-reset', onResetAll);
  }, [paneCount]);

  // r294: 横向滚动溢出时，切换焦点分屏（Ctrl+Tab、通知跳转、侧栏切换等）自动将该分屏滚入可视区；
  // 仅直接更新 rowRef.current.scrollLeft，避免连带滚动外层容器或顶栏。
  useEffect(() => {
    const row = rowRef.current;
    if (!row || row.scrollWidth <= row.clientWidth + 1) return;
    const pane = Array.from(row.children).find(
      (el) => el.getAttribute('data-testid') === 'pane' && Number(el.getAttribute('data-pane-index')) === activeTabIndex,
    );
    if (!pane) return;
    const rowRect = row.getBoundingClientRect();
    const paneRect = pane.getBoundingClientRect();
    if (rowRect.width <= 0 || paneRect.width <= 0 || row.clientWidth <= 0) return;
    // 用 rowRect.width / row.clientWidth 将视觉 px 折回 scrollLeft 所在的布局 px 空间，兼容 --ui-zoom。
    const scale = rowRect.width / row.clientWidth;
    if (!Number.isFinite(scale) || scale <= 0) return;
    const relLeft = (paneRect.left - rowRect.left) / scale;
    const paneW = paneRect.width / scale;
    const viewLeft = row.scrollLeft;
    const viewRight = viewLeft + row.clientWidth;
    const paneLeft = viewLeft + relLeft;
    const paneRight = paneLeft + paneW;
    let target = null;
    if (paneLeft < viewLeft) {
      target = paneLeft;
    } else if (paneRight > viewRight) {
      target = paneW <= row.clientWidth ? paneRight - row.clientWidth : paneLeft;
    }
    if (target === null) return;
    const clamped = Math.max(0, Math.min(row.scrollWidth - row.clientWidth, Math.round(target)));
    if (clamped !== row.scrollLeft) {
      row.scrollLeft = clamped;
    }
  }, [activeTabIndex, paneCount]);

  // 拖动相邻两可见分屏的分隔线：Pointer Events + setPointerCapture + rAF + drag-size-badge，松手写入 cgui-layout-dims-v1.paneWeights。
  const startResize = (leftIdx, rightIdx) => (e) => {
    if (e.pointerType !== 'touch' && (e.button !== 0 || e.ctrlKey)) return;
    e.preventDefault();
    e.stopPropagation();
    activeSplitDragCleanupRef.current?.();
    const handleEl = e.currentTarget;
    const pointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
    if (pointerId !== null) {
      try { handleEl?.setPointerCapture?.(pointerId); } catch {}
    }
    const paneEls = rowRef.current
      ? Array.from(rowRef.current.children).filter((el) => el.getAttribute('data-testid') === 'pane')
      : [];
    const leftNode = paneEls.find((el) => Number(el.getAttribute('data-pane-index')) === leftIdx);
    const rightNode = paneEls.find((el) => Number(el.getAttribute('data-pane-index')) === rightIdx);
    if (!leftNode || !rightNode) return;
    // clientWidth 在 Chromium 与 macOS WKWebView 下均为布局 px，与 PANE_MIN_WIDTH_PX 及 dx/zoom 同空间。
    const startLeft = leftNode.clientWidth;
    const pairTotal = leftNode.clientWidth + rightNode.clientWidth;
    if (startLeft <= 0 || pairTotal <= 0) return;
    let zoom = 1;
    try {
      const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom'));
      if (Number.isFinite(z) && z > 0.2) zoom = z;
    } catch {}
    const startX = e.clientX;
    let lastClientX = e.clientX;
    let lastClientY = e.clientY;
    const initialWeights = weightsRef.current;
    let latestWeights = initialWeights;
    const rowEl = rowRef.current;
    const visiblePaneEls = paneEls.filter((el) => el.getAttribute('data-pane-hidden') !== '1');
    // r299: 拖拽溢出态判定与渲染态 isOverflowing 100% 同源，禁止因 pairTotal 贴底误写行内 minWidth 造成脏残留。
    const isOverflowDrag = Boolean(
      rowEl && visiblePaneEls.length * PANE_MIN_WIDTH_PX > rowEl.clientWidth + 1,
    );
    const startPaneWidths = Array.from({ length: paneCount }, () => PANE_MIN_WIDTH_PX);
    for (const el of paneEls) {
      const idx = Number(el.getAttribute('data-pane-index'));
      if (Number.isInteger(idx) && idx >= 0 && idx < paneCount && el.clientWidth > 0) {
        startPaneWidths[idx] = Math.max(PANE_MIN_WIDTH_PX, Math.round(el.clientWidth));
      }
    }
    let latestWidths = startPaneWidths;
    const maxOverflowPanePx = Math.max(1200, Math.round(rowEl?.clientWidth || 1200));
    let moved = false;
    let rafId = 0;
    const leftSlot = RESIZE_SLOTS.PANE_BASE + leftIdx;
    const rightSlot = RESIZE_SLOTS.PANE_BASE + rightIdx;
    const useLiveSheet = hasActiveCustomSkin();
    const prevLeftFlex = leftNode.style.getPropertyValue('flex-grow');
    const prevLeftFlexPrio = leftNode.style.getPropertyPriority('flex-grow');
    const prevRightFlex = rightNode.style.getPropertyValue('flex-grow');
    const prevRightFlexPrio = rightNode.style.getPropertyPriority('flex-grow');
    const prevLeftMinW = leftNode.style.getPropertyValue('min-width');
    const prevLeftMinWPrio = leftNode.style.getPropertyPriority('min-width');
    const prevRightMinW = rightNode.style.getPropertyValue('min-width');
    const prevRightMinWPrio = rightNode.style.getPropertyPriority('min-width');
    const restoreProp = (node, prop, val, prio) => {
      if (val) node.style.setProperty(prop, val, prio);
      else node.style.removeProperty(prop);
    };
    const resizeSession = beginResizeSession({ cursor: 'col-resize' });

    const applyLiveFlexGrow = (arr, widthsArr = null) => {
      if (!Array.isArray(arr)) return;
      if (useLiveSheet) {
        if (Number.isFinite(arr[leftIdx])) {
          resizeSession.setLiveRule(leftSlot, 'flex-grow', String(arr[leftIdx]), leftNode);
        }
        if (Number.isFinite(arr[rightIdx])) {
          resizeSession.setLiveRule(rightSlot, 'flex-grow', String(arr[rightIdx]), rightNode);
        }
        if (isOverflowDrag && Array.isArray(widthsArr)) {
          if (Number.isFinite(widthsArr[leftIdx])) {
            resizeSession.setLiveRule(leftSlot, 'min-width', `${widthsArr[leftIdx]}px`, leftNode);
          }
          if (Number.isFinite(widthsArr[rightIdx])) {
            resizeSession.setLiveRule(rightSlot, 'min-width', `${widthsArr[rightIdx]}px`, rightNode);
          }
        }
        return;
      }
      if (Number.isFinite(arr[leftIdx])) {
        leftNode.style.setProperty('flex-grow', String(arr[leftIdx]), 'important');
      }
      if (Number.isFinite(arr[rightIdx])) {
        rightNode.style.setProperty('flex-grow', String(arr[rightIdx]), 'important');
      }
      if (isOverflowDrag && Array.isArray(widthsArr)) {
        if (Number.isFinite(widthsArr[leftIdx])) {
          leftNode.style.setProperty('min-width', `${widthsArr[leftIdx]}px`, 'important');
        }
        if (Number.isFinite(widthsArr[rightIdx])) {
          rightNode.style.setProperty('min-width', `${widthsArr[rightIdx]}px`, 'important');
        }
      }
    };

    const flushFrame = () => {
      rafId = 0;
      applyLiveFlexGrow(latestWeights, latestWidths);
      if (Array.isArray(latestWeights)) {
        const total = latestWeights.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0) || 1;
        const lPct = Math.round(((latestWeights[leftIdx] || 0) / total) * 100);
        const rPct = Math.round(((latestWeights[rightIdx] || 0) / total) * 100);
        showDragBadge(`${lPct}% / ${rPct}%`, lastClientX, lastClientY);
      }
    };

    const onMove = (ev) => {
      if (pointerId !== null && typeof ev.pointerId === 'number' && ev.pointerId !== pointerId) return;
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      const dx = (ev.clientX - startX) / zoom;
      if (Math.abs(dx) < 0.5) return;
      moved = true;
      const prev = weightsRef.current;
      let next;
      if (isOverflowDrag) {
        const res = dragOverflowPaneWeights({
          weights: initialWeights,
          paneWidths: startPaneWidths,
          paneCount,
          leftIdx,
          rightIdx,
          dx,
          minPx: PANE_MIN_WIDTH_PX,
          maxPx: maxOverflowPanePx,
        });
        next = res.weights;
        latestWidths = res.widths;
      } else if (rightIdx === leftIdx + 1) {
        next = dragAdjacentPaneWeights({
          weights: prev, paneCount, index: leftIdx, startLeft, pairTotal, dx, minPx: PANE_MIN_WIDTH_PX,
        });
      } else {
        const base = Array.from({ length: paneCount }, (_, k) => (
          Array.isArray(prev) && Number.isFinite(prev[k]) && prev[k] > 0 ? prev[k] : 1
        ));
        if (pairTotal > PANE_MIN_WIDTH_PX * 2 && startLeft > 0 && leftIdx >= 0 && rightIdx < paneCount) {
          const leftPx = Math.max(PANE_MIN_WIDTH_PX, Math.min(pairTotal - PANE_MIN_WIDTH_PX, startLeft + dx));
          const pairW = base[leftIdx] + base[rightIdx];
          base[leftIdx] = pairW * (leftPx / pairTotal);
          base[rightIdx] = pairW - base[leftIdx];
        }
        next = base;
      }
      latestWeights = next;
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    };

    let finished = false;
    const cleanup = (restoreDom = false) => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', abortCleanup);
      window.removeEventListener('blur', abortCleanup);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('keydown', onKeyDown, true);
      if (pointerId !== null) {
        try { handleEl?.releasePointerCapture?.(pointerId); } catch {}
      }
      if (restoreDom && !useLiveSheet) {
        restoreProp(leftNode, 'flex-grow', prevLeftFlex, prevLeftFlexPrio);
        restoreProp(rightNode, 'flex-grow', prevRightFlex, prevRightFlexPrio);
        if (isOverflowDrag) {
          restoreProp(leftNode, 'min-width', prevLeftMinW, prevLeftMinWPrio);
          restoreProp(rightNode, 'min-width', prevRightMinW, prevRightMinWPrio);
        }
      }
      hideDragBadge();
      resizeSession.release();
      if (activeSplitDragCleanupRef.current === abortCleanup) activeSplitDragCleanupRef.current = null;
      try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
    };

    const abortCleanup = () => {
      if (finished) return;
      finished = true;
      cleanup(true);
    };

    const onVisibilityChange = () => {
      if (document.hidden) abortCleanup();
    };

    const onKeyDown = (ev) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      abortCleanup();
    };

    const onUp = () => {
      if (finished) return;
      finished = true;
      if (!moved) {
        cleanup(false);
        return;
      }
      const saved = saveWeightsFor(paneCount, latestWeights);
      if (!useLiveSheet) {
        if (Number.isFinite(saved[leftIdx])) leftNode.style.setProperty('flex-grow', String(saved[leftIdx]));
        if (Number.isFinite(saved[rightIdx])) rightNode.style.setProperty('flex-grow', String(saved[rightIdx]));
        if (isOverflowDrag) {
          restoreProp(leftNode, 'min-width', prevLeftMinW, prevLeftMinWPrio);
          restoreProp(rightNode, 'min-width', prevRightMinW, prevRightMinWPrio);
        }
      }
      try {
        flushSync(() => {
          weightsRef.current = saved;
          setWeights(saved);
        });
      } catch {
        weightsRef.current = saved;
        setWeights(saved);
      }
      cleanup(false);
    };

    activeSplitDragCleanupRef.current = abortCleanup;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', abortCleanup);
    window.addEventListener('blur', abortCleanup);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('keydown', onKeyDown, true);
  };

  const handleDoubleClickSplitter = (leftIdx, rightIdx) => {
    setWeights((prev) => {
      let next;
      if (rightIdx === leftIdx + 1) {
        next = equalizeAdjacentPaneWeights(prev, leftIdx);
      } else {
        const base = [...prev];
        if (leftIdx >= 0 && rightIdx >= 0 && leftIdx < base.length && rightIdx < base.length) {
          const lv = Number.isFinite(base[leftIdx]) && base[leftIdx] > 0 ? base[leftIdx] : 1;
          const rv = Number.isFinite(base[rightIdx]) && base[rightIdx] > 0 ? base[rightIdx] : 1;
          const half = (lv + rv) / 2;
          base[leftIdx] = half;
          base[rightIdx] = half;
        }
        next = base;
      }
      const saved = saveWeightsFor(paneCount, next);
      weightsRef.current = saved;
      return saved;
    });
  };

  // BH-1b: dock 打开且分屏时,只渲染聚焦窗格(纯渲染层过滤,绝不改 paneCount/paneSessions)。
  const dockPane = (artifactDock && Number.isInteger(artifactDock.tabIndex))
    ? Math.min(paneCount - 1, Math.max(0, artifactDock.tabIndex))
    : activeTabIndex;
  const dockSingleMode = Boolean(artifactDock && !artifactDock.coexist && paneCount > 1);
  const panes = dockSingleMode
    ? [dockPane]
    : Array.from({ length: paneCount }, (_, i) => i);
  const visibleList = (!dockSingleMode && foldedTabs && Array.isArray(visiblePaneIndices) && visiblePaneIndices.length > 0)
    ? visiblePaneIndices.filter((idx) => idx >= 0 && idx < paneCount)
    : panes;
  const visibleSet = new Set(visibleList);
  // 唯一窗格时(单屏 或 dock 单显聚焦窗格)用单屏那套填满样式 + 不渲分屏头/手柄。
  const soloPane = panes.length === 1;
  const isOverflowing = !soloPane && rowWidth > 0 && visibleList.length * PANE_MIN_WIDTH_PX > rowWidth + 1;
  const overflowMinWidths = isOverflowing
    ? computeOverflowPaneMinWidths(weights, visibleList, PANE_MIN_WIDTH_PX)
    : null;

  // r299: 每次渲染态切换（如退出溢出态或拖拽回落同值）同步清理/对齐直接写过的 DOM 行内 minWidth，杜绝脏残留。
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || document.documentElement.hasAttribute('data-cgui-resizing')) return;
    for (const el of Array.from(row.children)) {
      if (el.getAttribute('data-testid') !== 'pane') continue;
      const idx = Number(el.getAttribute('data-pane-index'));
      const targetMinW = (!soloPane && overflowMinWidths && Number.isFinite(overflowMinWidths[idx]))
        ? Math.max(PANE_MIN_WIDTH_PX, overflowMinWidths[idx])
        : PANE_MIN_WIDTH_PX;
      const expected = `${targetMinW}px`;
      if (el.style.minWidth !== expected) el.style.minWidth = expected;
    }
  }, [soloPane, isOverflowing, overflowMinWidths, weights, paneCount]);
  return (
    <div ref={rowRef} data-testid="pane-split" data-cgui-pane-split="" data-pane-count={panes.length} className="flex-1 flex min-w-0 min-h-0 overflow-x-auto">
      {panes.map((i) => {
        const focused = activeTabIndex === i;
        const paneSession = paneSessions && paneSessions[i];
        const hasSession = !!paneSession;
        const isHiddenPane = Boolean(allHidden || !visibleSet.has(i));
        const visPos = visibleList.indexOf(i);
        const nextVisiblePaneIdx = (!isHiddenPane && visPos >= 0 && visPos < visibleList.length - 1)
          ? visibleList[visPos + 1]
          : null;
        const paneKey = (paneIds && paneIds[i]) ?? `pane-${i}`;
        const paneOwnerKey = paneSession ? queueKeyFor(paneSession) : null;
        const paneGeneration = (paneGenerations && paneGenerations[i]) || null;
        const baseStyle = soloPane
          // 唯一窗格:填满,与停靠预算共用最低宽 PANE_MIN_WIDTH_PX (288px)
          ? { flexGrow: 1, flexShrink: 1, minWidth: PANE_MIN_WIDTH_PX }
          // 多窗格:按比例权重伸缩(默认等权),每格最低 PANE_MIN_WIDTH_PX (288px),超出中间容器宽时横向滚动浏览
          : { flexGrow: weights[i] ?? 1, flexShrink: 1, flexBasis: 0, minWidth: PANE_MIN_WIDTH_PX };
        const paneStyle = isHiddenPane ? { ...baseStyle, display: 'none' } : baseStyle;
        const overflowMinW = overflowMinWidths ? overflowMinWidths[i] : null;
        const finalPaneStyle = (!isHiddenPane && overflowMinW != null && overflowMinW > PANE_MIN_WIDTH_PX)
          ? { ...paneStyle, minWidth: overflowMinW }
          : paneStyle;
        return (
          <React.Fragment key={paneKey}>
            <div
              data-testid="pane"
              data-pane-index={i}
              data-pane-id={paneKey}
              data-pane-focused={focused ? '1' : '0'}
              data-pane-hidden={isHiddenPane ? '1' : undefined}
              data-owner-key={paneOwnerKey || undefined}
              data-generation={paneGeneration || undefined}
              onMouseDown={!soloPane ? () => setActiveTabIndex(i) : undefined}
              style={finalPaneStyle}
              className={soloPane
                ? 'flex-1 flex flex-col relative my-0 rounded-none overflow-hidden min-w-0 bg-canvas'
                : `flex flex-col relative my-0 rounded-none overflow-hidden min-w-0 bg-canvas border-t-2 ${
                    focused
                      ? 'border-t-[var(--cgui-brand)]'
                      : 'border-t-transparent'
                  }`}
            >
              {!soloPane && !hasSession && (
                <div data-testid="pane-header" className="h-[35px] min-h-[35px] rounded-none flex items-center justify-between px-2.5 bg-canvas-warm/70 border-b border-canvas-deep shrink-0 z-20">
                  <span className={`text-[0.75rem] font-body ${focused ? 'text-accent font-medium' : 'text-ink-faint'}`}>
                    #{i + 1}{focused ? ' · 当前' : ''}
                  </span>
                  <button
                    type="button"
                    data-testid="pane-close"
                    onClick={(e) => { e.stopPropagation(); closePaneGuarded(i); }}
                    className="w-5 h-5 rounded flex items-center justify-center text-ink-faint hover:text-ink hover:bg-canvas-deep transition-colors"
                    title="关闭此分屏（不结束会话 / 不杀进程）"
                    aria-label="关闭此分屏"
                  >
                    <X size={12} />
                  </button>
                </div>
              )}
              {/* r29:聚焦的空窗格也挂 SessionDetail(走 Home 新建流);未聚焦空窗格保留静态占位。 */}
              {paneMountsSessionDetail({ soloPane, hasSession, focused }) ? (
                <ErrorBoundary label="会话区"><SessionDetail tabIndex={i} isHidden={isHiddenPane} /></ErrorBoundary>
              ) : (
                <div className="flex-1 flex items-center justify-center glass-base">
                  <div className="text-center px-4">
                    <div className="w-12 h-12 rounded-panel glass-thin flex items-center justify-center mx-auto mb-3">
                      <Layers size={20} className="text-accent" />
                    </div>
                    <p className="text-[0.8125rem] text-ink-muted font-body">点左侧任一会话填入本分屏（先点此栏选中）</p>
                  </div>
                </div>
              )}
            </div>
            {/* 手柄只放在相邻可见窗格之间；拖动调整相邻两屏比例，双击仅均分该相邻两屏 */}
            {!soloPane && !isHiddenPane && nextVisiblePaneIdx !== null && (
              <SplitterCmp
                testId="pane-split-resizer"
                ariaLabel="调节相邻分屏比例"
                onMouseDown={startResize(i, nextVisiblePaneIdx)}
                onDoubleClick={() => handleDoubleClickSplitter(i, nextVisiblePaneIdx)}
                axis="x"
                title="拖动调节相邻分屏比例（双击均分两屏）"
              />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

function openAutomationSession(run, { closePanelOnMobile = false, onClose = null } = {}) {
  const sessionId = run?.sessionId;
  if (!sessionId) return;
  const st = useStore.getState();
  const effectivePath = run.worktree?.path || run.effectiveCwd || run.cwd || '';
  let projectHash = run.projectHash || null;
  if (!projectHash && effectivePath) {
    const norm = effectivePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const hitProj = (st.projects || []).find(
      (p) => p?.path && p.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === norm,
    );
    if (hitProj?.hash) projectHash = hitProj.hash;
  }

  // 会话已在某个窗格打开时直接聚焦并静默补拉最新历史
  const openIdx = (st.paneSessions || []).slice(0, st.paneCount || 1).findIndex((p) => p?.sessionId === sessionId);
  if (openIdx >= 0) {
    st.setActiveTabIndex(openIdx);
    const curHash = st.paneSessions[openIdx]?.projectHash || projectHash;
    if (curHash) st.fetchMessages(sessionId, curHash, { tab: openIdx, silent: true });
    if (closePanelOnMobile && typeof onClose === 'function') onClose();
    return;
  }

  // 跨工作区或侧栏关闭 Worktree 显示时的隐藏 Worktree 会话：直达主窗格且不写入 st.projects
  const loaded = findLoadedSession(st, sessionId, projectHash);
  const targetSession = loaded
    ? {
        ...loaded,
        projectHash: loaded.projectHash || projectHash,
        projectPath: loaded.projectPath || effectivePath,
        cwd: loaded.cwd || effectivePath,
      }
    : {
        sessionId,
        projectHash,
        projectPath: effectivePath,
        cwd: effectivePath,
        firstPrompt: run.taskName || '自动化任务',
        draft: false,
      };

  const tab = st.activeTabIndex || 0;
  if (tab === 0) st.setSelectedSession(targetSession);
  else st.setPaneSession(tab, targetSession);
  if (targetSession.sessionId && targetSession.projectHash) {
    st.fetchMessages(targetSession.sessionId, targetSession.projectHash, { tab });
  }
  if (projectHash && !loaded) {
    void st.fetchSessionsForPanel(projectHash);
  }
  if (closePanelOnMobile && typeof onClose === 'function') onClose();
}

function RightPanel({ panelId, onClose, width, isOverlay = false, isExpanded = false, onToggleExpand = null, isMobile = false }) {
  if (!panelId || !Object.hasOwn(PANEL_MAP, panelId)) return null;
  const { component: PanelComponent } = PANEL_MAP[panelId];

  // data-cgui-panel:面板容器标识。App 的 Esc 监听靠它判断「这一击落在面板里」
  // (面板内输入框的 Esc 不得外泄到会话级停止监听)。别删。
  return (
    <div data-cgui-panel style={{ width }} className="panel-flank flex-1 min-w-0 flex flex-col overflow-hidden bg-canvas text-ink">
      <RightPanelHeader
        panelId={panelId}
        onClose={onClose}
        isOverlay={isOverlay}
        isExpanded={isExpanded}
        onToggleExpand={onToggleExpand}
      />
      <div className="cgui-stage-body flex-1 min-h-0 overflow-hidden">
        <React.Suspense
          fallback={(
            <div className="h-full flex items-center justify-center gap-1.5 text-xs text-ink-faint font-body">
              <Loader2 size={14} className="animate-spin" />
              <span>加载面板中…</span>
            </div>
          )}
        >
          {panelId === 'automations' ? (
            <PanelComponent onOpenSession={(run) => openAutomationSession(run, { closePanelOnMobile: isMobile, onClose })} />
          ) : panelId === 'browser' ? (
            <PanelComponent isExpanded={isExpanded} onToggleExpand={onToggleExpand} />
          ) : (
            <PanelComponent />
          )}
        </React.Suspense>
      </div>
    </div>
  );
}

// ─── Global search results (full-text across all session jsonl) ─
export function GlobalSearchResults({ q, onPick }) {
  const [hits, setHits] = useState([]);
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    if (!q || q.length < 2) { setHits([]); return; }
    setLoading(true);
    const ctl = new AbortController();
    // Debounce so we don't spam the disk on every keystroke
    const id = setTimeout(() => {
      fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal: ctl.signal })
        .then((r) => r.json())
        .then((d) => { setHits(d.hits || []); setTruncated(!!d.truncated); })
        .catch(() => {})
        .finally(() => setLoading(false));
    }, 220);
    return () => { clearTimeout(id); ctl.abort(); };
  }, [q]);

  if (q.length < 2) return null;
  return (
    <div className="px-2 stagger">
      <div className="px-2 py-1.5 text-[0.75rem] text-ink-faint uppercase tracking-widest font-body flex items-center justify-between">
        <span>消息匹配</span>
        <span className="text-ink-ghost font-mono">{loading ? '…' : hits.length}{truncated ? '+' : ''}</span>
      </div>
      {hits.map((h, i) => (
        <button key={i} onClick={() => onPick(h)} data-cgui="search-hit"
          className="sidebar-item w-full text-left px-3 py-2 rounded-lg mb-0.5 animate-slide-in">
          <div className="flex items-center gap-2 mb-0.5">
            <span className={`chip ${h.role === 'user' ? 'chip-accent' : ''}`}>{h.role}</span>
            <span className="text-[0.75rem] text-ink-ghost font-mono truncate">{h.sessionId.slice(0, 8)}</span>
          </div>
          <p className="text-[0.8125rem] text-ink-soft font-body leading-snug line-clamp-2">{h.snippet}</p>
        </button>
      ))}
      {!loading && hits.length === 0 && (
        <p className="px-3 py-4 text-[0.8125rem] text-ink-faint text-center font-body">没有匹配</p>
      )}
    </div>
  );
}

// ─── Project List ──────────────────────────────────────────────
// 侧栏运行状态符号:正在回复=旋转环;30min 内刚跑完=圈中对勾;更久的闲置=无符号。
const RUNNING_DONE_WINDOW_MS = 30 * 60 * 1000;
// r11-p2-3b:会话行行首状态点(dsh 逆向定稿)。一行一点,优先级
// 等待用户(琥珀) > 运行中(accent 点阵追逐) > 完成未读(绿,边沿触发) > 空闲(无点);
// 槽恒定宽占位,标题起点全列对齐。状态语义由 sessionDots.js 数据层仲裁;
// aria 用 sr-only 文本补给屏幕阅读器。项目行 StatusDot 本次不动(待统一)。
export function SessionRowStatus({ sessionId, running, isSelected, projectHash }) {
  // 等待用户 = 本会话存在 pendingPermissions 卡(权限/计划审查/AskUserQuestion 同池)
  const waiting = useStore((s) => s.pendingPermissions.some((p) => p.sessionId === sessionId));
  useSyncExternalStore(subscribeDots, getDotsVersion, getDotsVersion);
  useEffect(() => {
    if (!sessionId) return;
    let hash = projectHash;
    if (!hash) {
      const st = useStore.getState();
      hash = st.pinnedSessionMeta?.[sessionId]?.projectHash
        || findLoadedSession(st, sessionId)?.projectHash
        || (st.paneSessions || []).find((p) => p?.sessionId === sessionId)?.projectHash;
    }
    if (hash) completionTracker.rememberProject(sessionId, hash);
    completionTracker.observe(sessionId, !!running, !!isSelected);
  }, [sessionId, running, isSelected, projectHash]);
  const kind = resolveSessionDot({ waiting, running: !!running, completedUnread: !!sessionId && completionTracker.has(sessionId) });
  // r11-p3-2b(dsh 实拍):单一窄固定槽恒渲染(10px + row gap-1.5 = 16px 列),
  // 有无标记全部行标题同一左缘;无标记时槽内为空。
  return (
    <span className="w-[10px] shrink-0 flex items-center justify-center">
      {kind === 'waiting' && <span className="session-dot session-dot-amber" aria-hidden />}
      {kind === 'running' && (
        <svg viewBox="0 0 10 10" width={10} height={10} shapeRendering="crispEdges" className="session-dot-run text-accent shrink-0" aria-hidden>
          {RUN_MATRIX_CELLS.map(([x, y], i) => (
            <rect key={i} x={x} y={y} width="2" height="2" fill="currentColor" style={{ animationDelay: `${runCellDelayMs(i)}ms` }} />
          ))}
        </svg>
      )}
      {kind === 'done' && (
        <span
          className="session-dot session-dot-done rounded-full shrink-0"
          style={{ width: 7, height: 7, background: 'var(--cgui-brand)' }}
          aria-hidden
        />
      )}
      {kind && (
        <span className="sr-only">
          {kind === 'waiting' ? '等待你确认' : kind === 'running' ? '运行中' : '已完成,未查看'}
        </span>
      )}
    </span>
  );
}

export function StatusDot({ running, lastActivity, className = '' }) {
  const t = lastActivity ? new Date(lastActivity).getTime() : NaN;
  // r148 P1:这个勾只显示 RUNNING_DONE_WINDOW_MS(按当前时间算)。原来没有任何东西通知它"到点了" ——
  // 靠根组件每 1.5 秒整体重渲染顺带把过期的勾收掉。那个重渲染去掉后,到点自己刷新一次。
  // (hook 必须在下面的提前 return 之前。)
  const [, bumpExpired] = useState(0);
  useEffect(() => {
    if (running || !Number.isFinite(t)) return undefined;
    const left = t + RUNNING_DONE_WINDOW_MS - Date.now();
    if (left <= 0) return undefined;
    const id = setTimeout(() => bumpExpired((n) => n + 1), left + 50);
    return () => clearTimeout(id);
  }, [running, t]);
  if (running) return <Loader2 size={11} className={`text-accent animate-spin shrink-0 ${className}`} />;
  if (Number.isFinite(t) && Date.now() - t < RUNNING_DONE_WINDOW_MS)
    return <CheckCircle2 size={11} className={`text-success shrink-0 ${className}`} />;
  return null;
}

// r10-11:ProjectList/SessionList 已合并为 UnifiedSidebar(独立文件
// client/src/components/UnifiedSidebar.jsx);本文件保留其共享的模块级部件
// (SessionItem/DeleteButton/StatusDot/adoptFork/GitInitBanner 等,已 export)。

// ─── Session List ──────────────────────────────────────────────
// 二次确认删除按钮(内联,无弹窗):第一次点 🗑 → 原地morph 成红色"确认"按钮,
// 同一位置再点即删,3 秒内不点自动复位。比弹窗省一次"鼠标换位置点确认"。
// armed 时通过 onArmedChange 让父级把整组操作按钮强制保持可见(opacity-100),
// 避免鼠标移出 group-hover 区后"确认"按钮消失点不到(以前 inline 失败的根因)。
export function DeleteButton({ onConfirm, onArmedChange }) {
  const [armed, setArmed] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const disarm = () => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    setArmed(false); onArmedChange?.(false);
  };
  if (armed) {
    return (
      <button
        onClick={(e) => { e.stopPropagation(); disarm(); onConfirm(); }}
        className="px-1.5 py-1 rounded bg-red-600 text-white text-[0.75rem] font-body leading-none hover:bg-red-700"
        title="再次点击确认删除"
      >确认</button>
    );
  }
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        setArmed(true); onArmedChange?.(true);
        timerRef.current = setTimeout(() => { setArmed(false); onArmedChange?.(false); timerRef.current = null; }, 3000);
      }}
      className="p-1 rounded hover:bg-[var(--cg-err-bg)]"
      title="删除本地会话历史（点击后再点确认）"
    >
      <Trash2 size={12} className="text-ink-faint hover:text-[var(--cg-err-ink)]" />
    </button>
  );
}

// r13-p2-1:memo 化 —— 侧栏一次刷新会重渲全部会话行(展开多组时上百个),流式期间
// 持续发生 = 按钮迟滞与点击丢失。props 全是 primitive + 身份稳定的 session/回调
// (回调由 UnifiedSidebar 经 ref 绑定成跨渲染稳定身份,否则 memo 恒失效)。
export const SessionItem = React.memo(function SessionItem({
  session, isSelected, onSelect, onFork, onArchive, onDelete, onToggleUnread, onOpenSplit,
  forking, running, pinned, onTogglePin, selMode = false, checked = false, onToggleSelect = null, projectLabel = '',
  childSideBranches = EMPTY_ARRAY, archivedParentBranch = false, forceExpandSideBranches = false,
  focusSessionId = null, pinnedSessSet = null, creatingBranch = false, onCreateSideBranch = null, onOpenBranchSplit = null, onOpenSubagentSplit = null,
}) {
  const [expanded, setExpanded] = useState(false);
  const customTitle = useStore((s) => s.customTitles[session.sessionId]);
  const autoTitle = useStore((s) => s.autoTitles[session.sessionId]);
  const setCustomTitle = useStore((s) => s.setCustomTitle);
  const runningSessionIds = useStore((s) => s.runningSessionIds);
  // 会话列表 model 徽章:优先当前 pin(用户在该会话切了 model/provider 即时生效),回落 session.model
  // (后端已取 jsonl 最后一条 assistant 的 model 非首条;但「切了还没发新消息」时它仍是旧值)。
  // primitive selector 只订阅本条 pin,不因 setModelFor 换整个 map 引用而触发全列表重渲。
  const pinModel = useStore((s) => s.modelBySession[session.sessionId]);
  // r151b:该会话待处理的跨会话消息条数(只数 pending;总开关关 / 0 条时为 0,不渲染徽标)
  const xsUnread = useXsSessionPending(session.sessionId);
  const isUnread = useSyncExternalStore(
    subscribeDots,
    () => !!session.sessionId && completionTracker.has(session.sessionId),
    () => false,
  );
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState('');
  const [menuOpen, setMenuOpen] = useState(false); // r11-p3-3:⋯ 菜单(开着时操作钮保持可见)
  const menuBtnRef = useRef(null);
  const rowRef = useRef(null); // r13-p2-2:⋯ 菜单顶对齐用(菜单顶缘与本行顶缘齐平)
  // r328d:守卫 Enter 保存 / Escape 取消后卸载前补发的 onBlur，避免 Esc 误保存或 Enter 重复保存
  const renameSettledRef = useRef(false);
  useEffect(() => {
    if (selMode) {
      renameSettledRef.current = true;
      setRenaming(false);
    }
  }, [selMode]);
  useEffect(() => {
    if (forceExpandSideBranches) setExpanded(true);
  }, [forceExpandSideBranches]);
  useEffect(() => {
    if (session.sessionId && session.projectHash) {
      completionTracker.rememberProject?.(session.sessionId, session.projectHash);
    }
  }, [session.sessionId, session.projectHash]);
  const hasSubagents = session.subagents?.length > 0;
  const hasSideBranches = Array.isArray(childSideBranches) && childSideBranches.length > 0;
  const hasNestedChildren = hasSubagents || hasSideBranches;
  const hasCollapsedBranchAlert = !expanded && hasSideBranches && hasActiveOrUnreadChildBranch(childSideBranches, runningSessionIds);
  const isArchived = !!session.archived;
  const isDraft = !!session.draft || !session.sessionId;
  const deleteDetailText = hasSideBranches
    ? `该会话包含 ${childSideBranches.length} 条支线会话；删除仅移除本主会话，不会连带删除支线历史（支线将自动升格为独立顶层会话）。\n该会话的会话记录备份(.histbak 等)也会一并删除,删了找不回。\n子代理的对话记录和另存的工具输出也会一并删除。`
    : '该会话的会话记录备份(.histbak 等)也会一并删除,删了找不回。\n子代理的对话记录和另存的工具输出也会一并删除。';

  const startRename = (e) => {
    e?.stopPropagation();
    if (selMode || isDraft) return;
    renameSettledRef.current = false;
    setMenuOpen(false);
    setDraft(resolveSessionTitle(session, customTitle, autoTitle).slice(0, 200));
    setRenaming(true);
  };
  const saveRename = () => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    setCustomTitle(session.sessionId, draft);
    setRenaming(false);
  };
  const cancelRename = () => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    setRenaming(false);
  };
  const handleRowDoubleClick = (e) => {
    if (selMode || isDraft) return;
    if (e.target?.closest?.('button')) return;
    startRename(e);
  };

  return (
    <div className="relative group">
      {renaming && !selMode ? (
        <div className="px-3 py-3 mb-0.5">
          <input
            autoFocus
            maxLength={200}
            value={draft}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isImeReactKeydown(e)) return; // 输入法上屏 / 取消候选那一下不是保存或取消(r147 K2)
              if (e.key === 'Enter') { e.preventDefault(); saveRename(); }
              // 取消重命名的 Esc 已被消费,挡住 window 上的会话级监听(生成中单击即停)。
              else if (e.key === 'Escape') { e.preventDefault(); e.nativeEvent?.stopImmediatePropagation?.(); cancelRename(); }
            }}
            onBlur={saveRename}
            placeholder="自定义标题（清空恢复默认）"
            className="w-full bg-canvas border border-accent/40 rounded-md px-2 py-1 text-[0.8125rem] text-ink font-body focus:outline-none focus:ring-2 focus:ring-accent/30"
          />
        </div>
      ) : (
        <div
          ref={rowRef}
          role="button"
          tabIndex={0}
          data-cgui="session-row"
          data-active={!selMode && isSelected ? 'true' : undefined}
          aria-pressed={selMode ? checked : undefined}
          aria-checked={selMode ? checked : undefined}
          onClick={() => (selMode ? onToggleSelect?.(session) : onSelect(session))}
          onDoubleClick={handleRowDoubleClick}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (selMode) onToggleSelect?.(session); else onSelect(session); } }}
          title={sessionRowTooltip({
            projectName: projectLabel,
            worktreeBranch: session.worktreeBranch || null,
            model: pinModel || session.model,
            messageCount: session.messageCount,
            subagentCount: session.subagents?.length,
            timeText: formatDate(session.lastActivity),
          })}
          className={`sidebar-item cgui-cds-soft relative w-full text-left pl-3 pr-2.5 py-2 rounded-lg mb-0.5 cursor-pointer flex items-center gap-1.5 min-w-0 ${
            selMode
              ? (checked ? 'bg-accent/10' : '')
              : (isSelected ? 'active text-ink font-medium' : '')
          }`}
        >
          {/* r11-⑪:单行化——模型/消息数/子任务数/完整时间收进原生 title tooltip。
              r11-p3-2b(dsh 实拍对齐):行首=单一窄固定槽(10px 点位 + gap-1.5 = 16px 列),
              有无标记全部标题同一左缘对齐;子代理三角为 absolute 覆盖在槽位上
              (触屏常显/桌面 hover 现身/展开态常显,带底色,运行点被覆盖仅在三角可见时)。 */}
          {!selMode && hasNestedChildren && (
            <button
              aria-expanded={expanded}
              onClick={(e) => { e.stopPropagation(); setExpanded(!expanded); }}
              className={`absolute left-2 top-1/2 -translate-y-1/2 z-10 p-0.5 rounded bg-canvas-warm flex items-center justify-center transition-opacity ${expanded ? '' : 'md:opacity-0 md:group-hover:opacity-100'}`}
              title={expanded ? '收起支线与子任务' : '展开支线与子任务'}
            >
              <ChevronRight size={12} className={`text-ink-faint transition-transform ${expanded ? 'rotate-90' : ''}`} />
            </button>
          )}
          {selMode ? (
            <SelCheckbox checked={checked} size={13} decorative />
          ) : (
            <SessionRowStatus sessionId={session.sessionId} running={running} isSelected={isSelected} />
          )}
          <span className={`text-[0.8125rem] truncate font-body min-w-0 ${isSelected ? 'font-medium text-ink' : 'font-normal text-ink-muted'}`}>
            {resolveSessionTitle(session, customTitle, autoTitle) || '(空会话)'}
          </span>
          {hasSideBranches && (
            <span
              data-testid="session-side-branch-badge"
              title={`包含 ${childSideBranches.length} 条支线会话`}
              className="inline-flex items-center gap-1 px-1.5 py-px rounded-full bg-accent/12 text-accent text-[0.6875rem] font-mono tabular-nums shrink-0"
            >
              {hasCollapsedBranchAlert && <span className="w-1.5 h-1.5 rounded-full bg-accent animate-pulse shrink-0" />}
              <span>{childSideBranches.length}</span>
            </span>
          )}
          {archivedParentBranch && (
            <span
              className="inline-flex items-center px-1.5 py-px rounded bg-amber-500/12 text-amber-700 text-[0.6875rem] font-body shrink-0"
              title="所属主会话已归档，该活跃支线独立显示"
            >
              来自已归档主会话
            </span>
          )}
          {session.worktreeBranch && (
            <span
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-canvas-warm border border-canvas-deep text-[10px] font-mono text-ink-muted max-w-[96px] truncate shrink-0"
              title={`Worktree 分支：${session.worktreeBranch}`}
            >
              <GitBranch size={9} className="text-accent shrink-0" />
              <span className="truncate">{session.worktreeBranch}</span>
            </span>
          )}
          {projectLabel && (
            <span className="text-[0.75rem] text-ink-faint truncate max-w-[38%] shrink-0 font-body" title={projectLabel}>
              {projectLabel}
            </span>
          )}
          {pinned && <Pin size={9} className="text-accent fill-accent shrink-0" />}
          {xsUnread > 0 && (
            <span className="ml-auto shrink-0 flex items-center" title={`${xsUnread} 条跨会话消息待处理`}>
              <span className="inline-flex items-center gap-0.5 px-1 rounded-full bg-accent/12 text-accent text-[0.75rem] leading-4 font-body">
                <CornerLeftUp size={9} className="shrink-0" />
                <span data-testid="xs-unread" className="tabular-nums">{xsUnread}</span>
              </span>
            </span>
          )}
          {!selMode && (() => {
            const relTime = formatRelativeTimeCompact(session.lastActivity);
            if (!relTime) return null;
            return (
              <span
                data-testid="session-row-time"
                className={`text-[0.75rem] text-ink-faint tabular-nums shrink-0 font-body transition-opacity ${
                  xsUnread > 0 ? '' : 'ml-auto'
                } ${
                  menuOpen
                    ? 'opacity-0'
                    : 'opacity-100 md:group-hover:opacity-0 md:group-focus-within:opacity-0'
                }`}
              >
                {relTime}
              </span>
            );
          })()}
          {/* r325b C4: 桌面悬停/键盘聚焦呈现快捷归档 + 快捷删除 + ⋮ 三钮（未悬停透明且不拦截指针）；
              移动端常显 ⋮ 与相对时间并排零重叠；多选模式下隐藏整组防误删。 */}
          {!selMode && (
          <div
            data-cgui="session-actions"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            className={`relative md:absolute md:top-1/2 md:-translate-y-1/2 md:right-1 flex items-center gap-0.5 shrink-0 transition-opacity ${
              menuOpen
                ? 'opacity-100 pointer-events-auto'
                : 'opacity-100 pointer-events-auto md:opacity-0 md:pointer-events-none md:group-hover:opacity-100 md:group-hover:pointer-events-auto md:group-focus-within:opacity-100 md:group-focus-within:pointer-events-auto'
            }`}
          >
            <button
              type="button"
              data-testid="session-quick-archive-btn"
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onArchive(session);
              }}
              aria-label={isArchived ? '取消归档' : '归档对话'}
              title={isArchived ? '取消归档' : '归档对话'}
              className="hidden md:inline-flex items-center justify-center w-6 h-6 rounded-md text-ink-muted hover:text-ink hover:bg-canvas-deep/60 transition-colors shrink-0"
            >
              {isArchived ? <ArchiveRestore size={13} /> : <ArchiveBoxDown size={13} />}
            </button>
            <button
              type="button"
              data-testid="session-quick-delete-btn"
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={async (e) => {
                e.stopPropagation();
                const ok = await confirmDialog('删除该会话的本地历史记录？操作不可恢复。', {
                  danger: true,
                  confirmText: '删除',
                  detail: deleteDetailText,
                });
                if (ok) onDelete(session);
              }}
              aria-label="删除会话"
              title="删除会话"
              className="hidden md:inline-flex items-center justify-center w-6 h-6 rounded-md text-ink-muted hover:text-error hover:bg-error-subtle/60 transition-colors shrink-0"
            >
              <Trash2 size={13} />
            </button>
            <button
              type="button"
              ref={menuBtnRef}
              data-testid="session-actions-btn"
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); setMenuOpen((v) => !v); }}
              aria-label="会话操作"
              aria-expanded={menuOpen}
              className={`inline-flex items-center justify-center w-6 h-6 rounded-md hover:bg-canvas-deep/60 transition-colors shrink-0 ${menuOpen ? 'bg-canvas-deep/60' : ''}`}
              title="更多操作"
            >
              <MoreVertical size={13} className="text-ink-muted" />
            </button>
            <AnchoredPopover anchorRef={menuBtnRef} open={menuOpen} onRequestClose={() => setMenuOpen(false)} drop="down" align="right" gap={4} clampSelector=".sidebar-flank" topAlignRef={rowRef} className="w-44 py-1" data-testid="session-actions-menu">
              {(() => {
                const isMobileMenu = typeof window !== 'undefined' && window.innerWidth < 768;
                const items = [
                  { act: 'pin', icon: <Pin size={12} className={pinned ? 'text-accent fill-accent' : 'text-ink-faint'} />, label: pinned ? '取消置顶' : '置顶到列表最前', disabled: isDraft, run: () => onTogglePin?.(session) },
                  { act: 'rename', icon: <Pencil size={12} className="text-ink-faint" />, label: '重命名', disabled: isDraft, run: () => startRename() },
                  {
                    act: 'unread',
                    icon: isUnread ? <CheckCircle2 size={12} className="text-accent" /> : <Circle size={12} className="text-ink-faint" />,
                    label: isUnread ? '标记为已读' : '标记为未读',
                    disabled: isDraft || (running && !isUnread),
                    run: () => {
                      if (onToggleUnread) {
                        onToggleUnread(session);
                      } else if (isUnread) {
                        completionTracker.markRead(session.sessionId);
                      } else {
                        completionTracker.markManualUnread(session.sessionId, session.projectHash, { isSelected });
                      }
                    },
                  },
                  { act: 'split', icon: <Columns2 size={12} className="text-ink-faint" />, label: '分屏打开', disabled: isDraft, vis: 'hidden md:flex', run: () => onOpenSplit?.(session) },
                  { act: 'side-branch', icon: <GitBranch size={12} className={creatingBranch ? 'text-accent animate-spin' : 'text-accent/80'} />, label: '新建支线会话', disabled: isDraft || creatingBranch, run: () => onCreateSideBranch?.(session) },
                  { act: 'fork', icon: <GitBranch size={12} className={forking ? 'text-accent animate-spin' : 'text-ink-faint'} />, label: '分支会话', disabled: forking, run: () => onFork(session) },
                  ...(isMobileMenu ? [{ act: 'archive', icon: isArchived ? <ArchiveRestore size={12} className="text-accent" /> : <ArchiveBoxDown size={12} className="text-ink-faint" />, label: isArchived ? '取消归档' : '收纳到归档页', vis: 'flex md:hidden', run: () => onArchive(session) }] : []),
                ];
                return (
                  <>
                    {items.map((it) => (
                      <button
                        key={it.act}
                        type="button"
                        role="menuitem"
                        data-testid={`session-actions-${it.act}`}
                        disabled={it.disabled}
                        onClick={(e) => { e.stopPropagation(); setMenuOpen(false); it.run(); }}
                        className={`w-full ${it.vis || 'flex'} items-center gap-2 px-2.5 py-1.5 text-left text-[0.8125rem] text-ink-soft font-body hover:bg-canvas-warm disabled:opacity-40 transition-colors`}
                      >
                        {it.icon}{it.label}
                      </button>
                    ))}
                    {isMobileMenu && (
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="session-actions-delete"
                        onClick={async (e) => {
                          e.stopPropagation();
                          setMenuOpen(false);
                          const ok = await confirmDialog('删除该会话的本地历史记录？操作不可恢复。', { danger: true, confirmText: '删除', detail: deleteDetailText });
                          if (ok) onDelete(session);
                        }}
                        className="w-full flex md:hidden items-center gap-2 px-2.5 py-1.5 text-left text-[0.8125rem] text-error font-body hover:bg-error-subtle/60 border-t border-canvas-deep/40 mt-1 pt-1.5 transition-colors"
                      >
                        <Trash2 size={12} />删除会话
                      </button>
                    )}
                  </>
                );
              })()}
            </AnchoredPopover>
          </div>
          )}
        </div>
      )}
      {!selMode && expanded && hasNestedChildren && (
        <SideBranchExpandedChildren
          parentSession={session}
          parentTitle={resolveSessionTitle(session, customTitle, autoTitle)}
          childSideBranches={childSideBranches}
          subagents={session.subagents || EMPTY_ARRAY}
          focusSessionId={focusSessionId}
          pinnedSessSet={pinnedSessSet}
          onSelectSession={onSelect}
          onOpenBranchSplit={onOpenBranchSplit}
          onOpenSubagentSplit={onOpenSubagentSplit}
          onTogglePin={onTogglePin}
          onArchive={onArchive}
          onDelete={onDelete}
        />
      )}
    </div>
  );
});

// 分支正在运行的会话时的确认文案(侧栏分支按钮与消息级分叉共用)。分支 = 复制 jsonl,
// 只拿得到当前已落盘的内容:进行中的回合还没写完,子代理更不会跟着过去(它们的
// tool_use.id 虽被复制,进程仍归源会话)。分支也不会停掉源会话。
export const FORK_RUNNING_CONFIRM =
  '该会话正在运行。分支只复制当前已落盘的内容,正在进行的回合与子代理不会带入分支,也不会因分支而停止。确定分支?';

// fork 命名+配置继承(侧栏分支按钮与消息级分叉共用)。标题「<源标题>分支N」由调用方在请求前用
// forkTitleFor(utils/forkTitle.js)算好:服务端已让开发包把它写进新会话记录,这里写偏好用同一个值(r222)。
// 配置继承(AZ7):源会话显式 pin > 侧栏元数据 model > 全局兜底;effort/权限模式照搬。
export function adoptFork(st, srcSession, newSessionId, title) {
  const srcId = srcSession.sessionId;
  st.setCustomTitle(newSessionId, title);
  st.setModelFor(newSessionId, st.modelBySession[srcId] || srcSession.model || st.getModelFor(srcId));
  st.setEffortFor(newSessionId, st.getEffortFor(srcId));
  st.setPermissionMode(st.getPermissionModeFor(srcId), newSessionId);
}

// 部件②总闸:停本会话所有后台子代理/teammate(选择性 /stop,hard=false,保留 shell 长任务)。
// 复用 stopSessionProcs 的 pid 解析(按 sessionId 扇出到该会话全部 slot);hard 不传 = 选择性停止,
// 不改 /stop 内部。分屏隔离:严格按 sessionId 过滤,不波及其它窗格。
// A1:allTasks:true —— 主停止键改成只停【本回合】任务后,总闸是唯一"跨回合后台任务也停"的入口
// (这正是它的语义),故显式声明全量范围;不传的调用方(主停止/Esc/⚡引导)自动只停本回合。
// 模块级:SessionDetail 的 ChatInput 用(曾误定义在 SessionList 内,跨组件不可见→白屏)。
async function stopSessionBackground(sessionId) {
  if (!sessionId) return;
  try {
    const d = await fetch('/api/agents/active').then((r) => r.json());
    // 只停 idle 槽位(判官 M2):busy(streaming/starting)槽位说明该会话主回合在跑——
    // 含「子代理刚完、主 agent 续跑、前端尚未 reattach」的秒级窗口,此时选择性 /stop
    // 会把续跑的主回合正文一并 interrupt 掉,与按钮文案「只停后台」不符。跳过即可,
    // reattach 后按钮随 working 态消失,用户要停主回合有专属停止键。
    const { procs, busy } = classifyStopTargets(d.agents, sessionId);
    // 原来这里是静默 return —— 用户点了「停止后台 N」什么都不发生,而按钮上的 N 读的是
    // 前端 store(与服务端真值脱钩),僵尸卡让它显示"停止后台 3"而服务端一个进程都没有。
    // 两种落空分开处理:
    if (!procs.length) {
      if (busy) {
        // 主回合在跑(含"子代理刚完、主 agent 续跑、前端尚未 reattach"的秒级窗口)。
        // 此时选择性 /stop 会把续跑的正文一并 interrupt,与按钮文案不符,故仍不发请求,
        // 但要说清楚为什么没反应。【不清卡片】:进程活着,卡片可能是真的。
        confirmDialog('主回合仍在进行中,后台子代理无法单独停止。请用输入框旁的停止键停止当前回合。', { confirmText: '知道了' });
        return;
      }
      // 服务端已无本会话的任何可停对象 = 这些卡片是残留状态,顺手清掉(它们再也等不到
      // 任何终态事件了)。下一次 task 事件到达会重新建条目,不会把真在跑的任务盖掉。
      finalizeSessionAgents(sessionId);
      confirmDialog('服务端已没有本会话的后台进程,这些卡片是残留状态,已为你清理。', { confirmText: '知道了' });
      return;
    }
    await Promise.allSettled(procs.map((a) => fetch(`/api/chat/${a.pid}/stop`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allTasks: true }),
    })));
  } catch {}
}

// ─── Empty State ───────────────────────────────────────────────
// 按是否已有项目分支:无项目给「添加项目」(否则提示"从左侧开始"而左侧也是空的,
// 新用户没有下一步);有项目未选会话给「新建会话」。tabIndex = 所在窗格,新会话
// 写进该窗格自身(分屏下别的窗格不动)。
function EmptyState({ tabIndex = 0 }) {
  const hasProject = useStore((s) => !!s.selectedProject);
  const addProject = () => {
    // 「添加项目」流程(系统选择器/路径弹窗)在侧栏 ProjectList 内,经事件触达;
    // 侧栏收起时先展开,让 ProjectList 挂载后再派发。
    const st = useStore.getState();
    if (st.sidebarCollapsed) st.toggleSidebar();
    if (st.selectedProject) st.setSelectedProject(null); // 侧栏可能停在会话列表
    setTimeout(() => window.dispatchEvent(new CustomEvent('cgui:add-project')), 60);
  };
  const newSession = () => {
    const st = useStore.getState();
    const proj = st.selectedProject;
    if (!proj) return;
    const draftId = newDraftId();
    seedNewSessionDefaults(proj.hash, draftId);
    st.setPaneSession(tabIndex, { draft: true, draftId, sessionId: null, projectHash: proj.hash, projectPath: proj.path, firstPrompt: '新会话' });
    st.setPaneMessages(tabIndex, []);
  };
  return (
    <div className="mobile-empty-state flex-1 flex items-center justify-center glass-base m-3 rounded-panel relative animate-glass-rise">
      <div className="text-center relative z-10">
        <div className="w-20 h-20 rounded-panel glass-thin flex items-center justify-center mx-auto mb-6">
          <Layers size={32} className="text-accent" />
        </div>
        {hasProject ? (
          <>
            <h3 className="text-[1.375rem] font-display font-semibold text-ink mb-1.5 tracking-tight">选择一个会话</h3>
            <p className="text-[0.8125rem] text-ink-muted font-body">从左侧会话列表选一条历史记录，或直接开始新会话</p>
            <button onClick={newSession}
              className="mt-5 px-4 py-2 rounded-full bg-accent text-on-accent text-[0.8125rem] font-body hover:bg-accent/90 transition-colors">
              新建会话
            </button>
          </>
        ) : (
          <>
            <h3 className="text-[1.375rem] font-display font-semibold text-ink mb-1.5 tracking-tight">添加一个工作区开始</h3>
            <p className="text-[0.8125rem] text-ink-muted font-body">选择一个本地文件夹作为工作区，会话将在其中进行</p>
            <button onClick={addProject}
              className="mt-5 px-4 py-2 rounded-full bg-accent text-on-accent text-[0.8125rem] font-body hover:bg-accent/90 transition-colors">
              添加工作区文件夹
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// ─── r11-② Home:首页新建会话形态 ─────────────────────────────────
// 无选中会话且已有项目时的主区形态:居中 图标+一句称呼+输入框+项目选择按钮
// (最近项目下拉+「浏览新文件夹…」走既有 _addProject 流)。发送 = seedNewSessionDefaults
// (与侧栏创建点同一 seed 链路)→ 消息入 draft 队列 → 挂 draft 到本窗格 —— SessionDetail
// 挂载后的队列排空机制(drainKey 首轮 poll)自动把它经 handleSend 发出,全程走既有
// 发送链路零旁路。扁平规范首建:小圆角/发丝描边/纯色面/无阴影。icon 与称呼读
// readHomeCustom 占位(r11-③ 皮肤接管 home.icon/home.greeting),当前为内置默认。
function HomeState({ tabIndex = 0 }) {
  const projects = useStore((s) => s.projects);
  const selectedProject = useStore((s) => s.selectedProject);
  const displayName = useStore((s) => s.displayName); // r11-⑫ 称呼(多端共享)
  // r130:单屏才显示用量总览(BRIEF 决定 4;分屏首页逐字维持现状)。原始值选择器,引用稳定;store 变更即重渲,
  // 切分屏 ↔ 单屏时 HomeUsage 卸载 / 挂载,不需刷新。dock 单显(panes 1 但 paneCount>1)按 paneCount 算分屏。
  const paneCount = useStore((s) => s.paneCount);
  const hideHomeUsage = useStore((s) => s.hideHomeUsage);
  const showUsage = paneCount === 1 && !hideHomeUsage;
  // r11-③:皮肤切换(home.icon/greeting 接管)时重渲——readHomeCustom 每次渲染重读,
  // 这里只负责触发渲染;无皮肤时 version 恒定零开销。
  useSyncExternalStore(subscribeSkin, getSkinVersion, getSkinVersion);
  const [chosenHash, setChosenHash] = useState(null);
  // r265(R247-2):新会话首页文字草稿持久化到 localStorage,附件复用 sessionStore.draftAttachments[HOME_DRAFT_KEY]。
  const HOME_DRAFT_STORAGE_KEY = `cgui-draft:${HOME_DRAFT_KEY}`;
  const [text, setText] = useState(() => {
    try { return localStorage.getItem(HOME_DRAFT_STORAGE_KEY) || ''; } catch { return ''; }
  });
  const keyedAttachments = useStore((s) => s.draftAttachments?.[HOME_DRAFT_KEY]);
  const attachments = keyedAttachments || EMPTY_ARRAY;
  const keyedHomeChips = useStore((s) => s.draftContextChips?.[HOME_DRAFT_KEY]);
  const homeChips = keyedHomeChips || EMPTY_CONTEXT_CHIPS;
  const [homeSendingCtx, setHomeSendingCtx] = useState(false);
  const homeSendingCtxRef = useRef(false);
  const setAttachments = useCallback((updater) => {
    useStore.getState().setDraftAttachments(HOME_DRAFT_KEY, updater);
  }, []);
  const [attachmentError, setAttachmentError] = useState('');
  const [restoredOrphan, setRestoredOrphan] = useState(null);
  // r333: 新建会话首页一键隔离 Git Worktree 状态（对已是 Worktree 的项目自动禁用防套娃）
  const [isolateWorktree, setIsolateWorktree] = useState(false);
  const [wtCustomName, setWtCustomName] = useState('');
  const [wtCreating, setWtCreating] = useState(false);
  const [wtError, setWtError] = useState('');
  const [wtNotice, setWtNotice] = useState('');
  const homeFileInputRef = useRef(null);
  const homeInputRef = useRef(null);
  useEffect(() => {
    try {
      if (text) localStorage.setItem(HOME_DRAFT_STORAGE_KEY, text);
      else localStorage.removeItem(HOME_DRAFT_STORAGE_KEY);
    } catch {}
  }, [HOME_DRAFT_STORAGE_KEY, text]);
  useEffect(() => {
    let active = true;
    useStore.getState().restoreDraftAttachments(HOME_DRAFT_KEY).then(() => {
      if (!active) return;
      const lost = useStore.getState().takeDraftAttachmentRestoreNotice(HOME_DRAFT_KEY);
      if (lost > 0) setAttachmentError(draftAttachmentRestoreNotice(lost));
    });
    useStore.getState().restoreDraftContextChips(HOME_DRAFT_KEY);
    return () => { active = false; };
  }, []);
  // r203:截图快捷键、文件浏览器「添加到上下文」、预览报错「发给 AI」在聚焦窗格是首页时发 HOME_DRAFT_KEY
  // (steerQueue.focusedComposerKey)。原来只有会话输入框(ChatInput)接 composer-fill,首页没人接,内容丢失。
  // 文字、附件的合并口径与 ChatInput 的 onFill 一致;首页附件按 id 作键、按 id 重试,没有 id 的补一个。
  useEffect(() => {
    const onFill = (e) => {
      const detail = e?.detail || {};
      if (detail.targetKey !== HOME_DRAFT_KEY) return;
      const fillText = detail.text || '';
      const fillAttach = Array.isArray(detail.attachments) ? detail.attachments : null;
      const fillChips = Array.isArray(detail.chips) ? detail.chips : null;
      if (!fillText && !fillAttach && !fillChips) return;
      const hasExpectedSession = Object.hasOwn(detail, 'expectedSessionId') && detail.expectedSessionId !== undefined;
      if (hasExpectedSession && detail.expectedSessionId !== null) {
        detail.onHandled?.({ ok: false, reason: 'session-mismatch' });
        return;
      }
      if (detail.append) setText((prev) => (prev && !/\s$/.test(prev) ? prev + ' ' : prev) + fillText);
      else if (fillText) setText(fillText);
      if (fillAttach) {
        const withIds = fillAttach.map((a) => (a?.id ? a : { ...a, id: createQueueId('attachment') }));
        if (detail.appendAttachments) {
          setAttachments((prev) => {
            const seen = new Set(prev.map((a) => a.path));
            return [...prev, ...withIds.filter((a) => !seen.has(a.path))];
          });
        } else {
          setAttachments(withIds);
        }
      }
      if (fillChips) {
        if (detail.appendChips) {
          for (const ch of fillChips) useStore.getState().addDraftContextChip(HOME_DRAFT_KEY, ch);
        } else {
          useStore.getState().setDraftContextChips(HOME_DRAFT_KEY, fillChips);
        }
      }
      requestAnimationFrame(() => homeInputRef.current?.focus());
      detail.onHandled?.({ ok: true, targetKey: HOME_DRAFT_KEY, sessionId: null });
    };
    window.addEventListener('cgui:composer-fill', onFill);
    return () => window.removeEventListener('cgui:composer-fill', onFill);
  }, []);
  // 斜杠命令(与会话内同一套:utils/slashCommands.js + SlashCommandMenu.jsx)
  const [slash, setSlash] = useState({ commands: [], provider: 'Anthropic', isAnthropic: true });
  const [showCmds, setShowCmds] = useState(false);
  const [cmdIndex, setCmdIndex] = useState(0);
  // r26-D13:问候时段词随时间刷新 —— Home 挂着过夜,原来只在渲染时取小时,
  // 早上还显示「晚上好」。低频定时器(每分钟 tick,跨时段才引起文案变化)。
  const [hour, setHour] = useState(() => new Date().getHours());
  useEffect(() => {
    const id = setInterval(() => setHour(new Date().getHours()), 60000);
    return () => clearInterval(id);
  }, []);
  const [projOpen, setProjOpen] = useState(false);
  const projBtnRef = useRef(null);
  const projTriggerRef = useRef(null);
  const projectOptionRefs = useRef([]);
  const [activeProjectIndex, setActiveProjectIndex] = useState(0);
  const custom = readHomeCustom();
  // r21:减去 hiddenProjects。Home 的默认项目**会写进新会话的 cwd**,取全量会让
  // 用户在侧栏隐藏掉的目录(家目录、临时目录)当上默认工作目录,最近下拉里也会冒出来。
  // r26-I2:hiddenProjects 入 store(WS 'hidden-projects' 广播收敛,他端改了本端
  // 即时跟随);挂载时仍拉一次 GET 水合 store(读失败回落「不过滤」,不是「全过滤」)。
  const hiddenProjectsList = useStore((s) => s.hiddenProjects);
  useEffect(() => {
    fetch('/api/prefs/hidden-projects')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => useStore.getState().applyHiddenProjects([...readHiddenHashes(d)])) // 解析仍走共用纯函数
      .catch((err) => {
        const st = useStore.getState();
        if (st.hiddenProjects === null) {
          useStore.setState({
            hiddenProjectsLoading: false,
            hiddenProjectsError: err?.message ? `隐藏列表加载失败（${err.message}）` : '隐藏列表加载失败',
          });
        }
      });
  }, []);
  const hiddenHashes = useMemo(() => new Set(hiddenProjectsList), [hiddenProjectsList]);
  // r24:聚焦窗格(activeTabIndex)当前会话所属的项目 —— 新建会话的默认 cwd 跟着你**正在看**
  // 的那个会话走,而不是侧栏的选中项(分屏时两者经常不是一个)。选出的是字符串/undefined,
  // 不会给 Zustand 造新引用。单屏也成立:paneSessions[0] 恒镜像 selectedSession。
  // (声明必须在下面的 useMemo 之前:过滤要用它,写在后面就是 TDZ。)
  const focusedProjectHash = useStore((s) => s.paneSessions?.[s.activeTabIndex]?.projectHash) || null;
  // r23:解析与过滤都在 utils/home.js(纯函数,行为单测直接调),这里只做接线。
  // r25:聚焦项目豁免 hidden(同侧栏窗格豁免)—— 否则「隐藏了正在看的项目」会让它先被
  // 滤掉,上面那条聚焦优先级形同虚设。
  const visibleProjects = useMemo(
    () => visibleHomeProjects(projects, hiddenHashes, focusedProjectHash),
    [projects, hiddenHashes, focusedProjectHash]);
  // selectedProject 仍按原样传:用户显式打开的隐藏项目(侧栏窗格豁免同理)不该被踢掉。
  const project = pickHomeProject({ chosenHash, focusedProjectHash, projects: visibleProjects, selectedProject });
  const isCurrentWorktree = Boolean(project?.isWorktree || WORKTREE_PATH_RE.test(project?.path || ''));
  useEffect(() => {
    if (isCurrentWorktree && isolateWorktree) setIsolateWorktree(false);
    setWtError('');
    setWtNotice('');
  }, [isCurrentWorktree, project?.hash]);
  // ── 斜杠命令(与会话内同一套) ──────────────────────────────
  // cwd = 所选项目路径(它就是新会话的 cwd),项目级命令随项目切换重取;
  // focus 重取:切走再切回 / 终端 cc switch 换了 provider 后,列表与置灰状态跟着变。
  useEffect(() => {
    let cancelled = false;
    let retryTimer = null;
    // 首页没有会话,不带会话编号;后端返回旧值(native.stale)时 3 秒后再取一次,重取的那次不再接着重取
    const load = (allowRetry = true, { refresh = false } = {}) => {
      fetchSlashCommands(project?.path || '', refresh ? { refresh: true } : undefined)
        .then((d) => {
          if (cancelled) return;
          setSlash(d);
          if (allowRetry) { clearTimeout(retryTimer); retryTimer = retryIfStale(d, () => load(false)); }
        })
        .catch(() => {});
    };
    load();
    const onFocus = () => load();
    const onPluginsChanged = () => load(true, { refresh: true });
    window.addEventListener('focus', onFocus);
    window.addEventListener('cgui:plugins-changed', onPluginsChanged);
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('cgui:plugins-changed', onPluginsChanged);
    };
  }, [project?.path]);
  const filteredCmds = filterSlashCommands(slash.commands, text, slash.isAnthropic);
  useEffect(() => {
    setShowCmds(filteredCmds.length > 0 && text.startsWith('/'));
    setCmdIndex(0);
    // 含 length:命令异步到达时 text 没变,只靠 [text] 会让"先打了 / 再拿到列表"永远不弹。
  }, [text, filteredCmds.length]);

  // ── @ 引用(状态机在 hooks/useAtRef.js,与会话内同一份) ─────
  // 会话候选必须按【首页选中的项目】取:首页项目选择器只改 chosenHash,不会动 store.sessions
  // (那是侧栏选中项目的列表)→ 用旧槽会把 A 项目的会话引用进 B 项目的新会话。
  const homeSessions = useStore((s) => (project?.hash ? s.sessionsByProject[project.hash] : null)) || EMPTY_ARRAY;
  const at = useAtRef({
    cwd: project?.path || '',
    projectHash: project?.hash || '',
    sessions: homeSessions,
    excludeSessionId: null,
    text,
    setText,
    inputRef: homeInputRef,
  });
  useEffect(() => {
    if (at.open && at.tab === 'sessions' && project?.hash) useStore.getState().fetchSessionsForPanel(project.hash);
  }, [at.open, at.tab, project?.hash]);
  // r26-B1:孤儿 draft 排队消息回收横幅。只展示【当前选中项目】的孤儿(按条目
  // projectHash 过滤 —— 别的项目的孤儿不渲染也不可操作,防把 A 项目的排队消息
  // 填进 B 项目会话)。切换项目时过滤条件变,横幅内容自动跟随。
  const orphanDraftQueues = useStore((s) => s.orphanDraftQueues);
  const orphanEntries = useMemo(() => {
    if (!project?.hash) return [];
    return Object.entries(orphanDraftQueues || {})
      .filter(([, v]) => v?.projectHash === project.hash)
      .flatMap(([queueKey, v]) => (Array.isArray(v?.items) ? v.items : [])
        .map((item, i) => ({ queueKey, item, rowKey: item?.queueId || `${queueKey}#${i}` })));
  }, [orphanDraftQueues, project?.hash]);
  const fillOrphan = (queueKey, item) => {
    // 复制到 Home 编辑态但保留持久孤儿；新队列成功落盘后才删旧副本。
    const restored = homeDraftFromOrphan(item);
    const unpacked = unpackMessageForComposerEdit({ text: restored.text, attachments: restored.attachments, role: 'user' });
    setText(unpacked.cleanText);
    setAttachments(unpacked.normalAttachments);
    useStore.getState().setDraftContextChips(HOME_DRAFT_KEY, unpacked.chips);
    setAttachmentError('');
    setRestoredOrphan({ queueKey, queueId: item?.queueId });
  };
  const recent = useMemo(() => [...visibleProjects]
    .sort((a, b) => (b.lastActivity ? new Date(b.lastActivity).getTime() : -1)
      - (a.lastActivity ? new Date(a.lastActivity).getTime() : -1))
    .slice(0, 12), [visibleProjects]);
  const focusProjectOption = (index) => {
    if (index < 0) return;
    setActiveProjectIndex(index);
    requestAnimationFrame(() => projectOptionRefs.current[index]?.focus());
  };
  const openProjectListbox = (key = '') => {
    const index = listboxOpenIndex(recent.findIndex((p) => p.hash === project?.hash), recent.length, key);
    setProjOpen(true);
    focusProjectOption(index);
  };
  const closeProjectListbox = (restoreFocus = false) => {
    setProjOpen(false);
    if (restoreFocus) requestAnimationFrame(() => projTriggerRef.current?.focus());
  };
  const selectProjectIndex = async (index) => {
    const selected = recent[index];
    if (!selected) return;
    closeProjectListbox(true);
    // r249a:未信任的工作区先确认;取消则选择不变
    if (!(await ensureWorkspaceTrusted(selected.path))) return;
    setChosenHash(selected.hash);
  };
  const onProjectListboxKeyDown = (event) => {
    const action = listboxKeyAction(event.key, activeProjectIndex, recent.length);
    if (!action.handled) return;
    event.preventDefault();
    event.stopPropagation();
    if (action.close) closeProjectListbox(true);
    else if (action.select) selectProjectIndex(action.nextIndex);
    else focusProjectOption(action.nextIndex);
  };
  const uploadHomeAttachment = async (file, existingId = null) => {
    const pending = existingId
      ? { id: existingId, file, name: file?.name || 'file', bytes: file?.size || 0, status: 'uploading' }
      : pendingAttachment(file);
    setAttachmentError('');
    setAttachments((prev) => existingId
      ? prev.map((item) => (item.id === existingId ? pending : item))
      : [...prev, pending]);
    try {
      const uploaded = await uploadAttachmentFile(file);
      setAttachments((prev) => prev.map((item) => (
        item.id === pending.id ? { ...uploaded, id: pending.id, file } : item
      )));
    } catch (error) {
      const message = `上传失败：${error.message || '未知错误'}`;
      setAttachmentError(message);
      setAttachments((prev) => prev.map((item) => (
        item.id === pending.id ? { ...pending, status: 'failed', error: message } : item
      )));
    }
  };
  const removeHomeAttachment = (attachment) => {
    setAttachments((prev) => prev.filter((item) => item !== attachment));
    setAttachmentError('');
  };
  const pickCommand = (cmd) => {
    if (!cmd || slashBlocked(cmd, slash.isAnthropic)) return;
    setText(cmd.name + ' ');
    setShowCmds(false);
    homeInputRef.current?.focus();
  };
  const onHomeTextChange = (e) => {
    setText(e.target.value);
    at.onTextChange(e.target.value, e.target.selectionStart);
  };
  // 键盘优先级与会话内逐字同序:IME → 斜杠菜单 → @ 面板 → 发送。
  // IME 合成期整体让给输入法(中文候选回车不发送、方向键归候选列表),必须是首行早退:
  // 只写在 Enter 分支里挡不住方向键被菜单抢走。
  const onHomeKeyDown = (e) => {
    if (e.nativeEvent?.isComposing || e.key === 'Process' || e.keyCode === 229) return;
    if (showCmds) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setCmdIndex((i) => Math.min(i + 1, filteredCmds.length - 1)); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setCmdIndex((i) => Math.max(i - 1, 0)); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && filteredCmds.length > 0)) {
        e.preventDefault();
        pickCommand(filteredCmds[cmdIndex]);
        return;
      }
      // 关菜单的 Esc 不得穿透到 window 上的全局监听(与会话内同一手法)。
      if (e.key === 'Escape') { e.preventDefault(); e.nativeEvent?.stopImmediatePropagation?.(); setShowCmds(false); return; }
    }
    if (at.keyDown(e)) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
  };
  const homeCanSendNow = Boolean(
    text.trim()
    || attachments.length > 0
    || (homeChips.length > 0 && canSendAnnotatedMessage({ text, chips: homeChips })),
  );
  const submit = async () => {
    if (wtCreating || homeSendingCtxRef.current) return;
    if (!project || attachmentBlockReason(attachments)) return;
    const currentHomeChips = useStore.getState().draftContextChips?.[HOME_DRAFT_KEY] || EMPTY_CONTEXT_CHIPS;
    if (currentHomeChips.length > 0 && useStore.getState().remoteAccessProfile === 'readonly-approve') {
      const msg = '当前为公网只读模式（readonly-approve），禁止标注上传与发送';
      setAttachmentError(msg);
      useStore.getState().setContextChipNotice({ level: 'warning', text: msg });
      return;
    }
    if (currentHomeChips.length > 0 && !text.trim() && attachments.length === 0 && !canSendAnnotatedMessage({ text, chips: currentHomeChips })) {
      useStore.getState().setContextChipNotice({
        level: 'info',
        text: '请先补充批注、画布文字或左侧修改指令后再发送',
      });
      homeInputRef.current?.focus();
      return;
    }

    let built = null;
    if (currentHomeChips.length > 0) {
      homeSendingCtxRef.current = true;
      setHomeSendingCtx(true);
      try {
        await waitForPendingCanvasRecompose(HOME_DRAFT_KEY);
        const stNow = useStore.getState();
        const latestChips = stNow.draftContextChips?.[HOME_DRAFT_KEY] || EMPTY_CONTEXT_CHIPS;
        const canvasSnapshots = stNow.draftCanvasSnapshots?.[HOME_DRAFT_KEY] || {};
        const packed = await buildContextAwareMessage({
          text,
          chips: latestChips,
          normalAttachments: attachments,
          canvasSnapshots,
          uploadBlobFn: uploadAnnotatedBlob,
        });
        built = buildAttachmentMessage(packed.text, packed.attachments);
      } catch (err) {
        setAttachmentError(`上下文打包失败：${err?.message || '未知错误'}`);
        return;
      } finally {
        homeSendingCtxRef.current = false;
        setHomeSendingCtx(false);
      }
    } else {
      built = buildAttachmentMessage(guardPlainTextAgainstEnvelope(text), attachments);
    }
    if (!built) return;
    setWtError('');
    setWtNotice('');

    let targetProject = project;
    let createdWorktreeMeta = null;
    if (isolateWorktree && !isCurrentWorktree) {
      if (!(await ensureWorkspaceTrusted(project.path))) return;
      setWtCreating(true);
      try {
        const payload = { cwd: project.path };
        if (wtCustomName !== '') payload.name = wtCustomName;
        const r = await fetch('/api/worktree', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          setWtError(d.error || `创建隔离 Worktree 失败 (HTTP ${r.status})`);
          return;
        }
        if (d.reusedBranch) {
          const msg = `已复用已有本地分支 ${d.branch}（保留其既有提交历史）。`;
          setWtNotice(msg);
          useStore.getState().showWorktreeNotice(msg);
        }
        targetProject = {
          hash: d.projectHash,
          path: d.path,
          isWorktree: true,
          sessionCount: 0,
          lastActivity: new Date().toISOString(),
        };
        createdWorktreeMeta = { isWorktree: true, worktreeBranch: d.branch || null };
      } catch (err) {
        setWtError(`创建隔离 Worktree 失败：${err?.message || '网络异常'}`);
        return;
      } finally {
        setWtCreating(false);
      }
    }

    const st = useStore.getState();
    if (createdWorktreeMeta) {
      st.setSelectedProject(targetProject);
      st.ensureProjectExpanded(targetProject.hash);
      st.fetchProjects();
    }
    // r31:先领 draftId 再 seed —— seed 要写到 `draft-<hash>-<draftId>`(窗格 permKey)才被
    // 读到,否则落到旧形态 `draft-<hash>` 孤儿键,新建会话不继承思考强度。
    const _did = newDraftId();
    seedNewSessionDefaults(targetProject.hash, _did); // 与侧栏新建同一 seed(力度继承/权限 default)
    // r26-B5:先造 draft 再入队 —— 队列键带 draftId,与同项目其他 draft 窗格隔离。
    const _rawDraft = buildHomeDraft(targetProject, _did);
    if (!_rawDraft) return; // 项目缺 path 造不出 draft(旧代码会入队后清空窗格,键还匹配不上)
    const _homeDraft = createdWorktreeMeta ? { ..._rawDraft, ...createdWorktreeMeta } : _rawDraft;
    // r80(A1) / r346:把首页在 HOME_DRAFT_KEY 选的模型与单次权限覆写交接到这条真 draft 键上,
    // 后续由既有 init 迁移落到真 sessionId。migrateSessionKey 搬完即删源键,下一次回到 Home
    // 是干净的新建默认;若首页未单次切过权限,则保留 seedNewSessionDefaults 写入的 defaultPermissionMode。
    st.migrateSessionKey(HOME_DRAFT_KEY, queueKeyFor(_homeDraft), true);
    // 队列信封是首页与正常输入框共用的公开形态；先持久化成功，才能切换 pane。
    const homeDraftArgs = {
      store: st,
      sessionKey: queueKeyFor(_homeDraft),
      envelope: {
        text: built.prompt,
        queuedAt: Date.now(),
        opts: { meta: attachmentMetaForPersistence(built.meta) },
      },
      tabIndex,
      draft: _homeDraft,
    };
    const queued = restoredOrphan
      ? enqueueRestoredHomeDraft({
        ...homeDraftArgs,
        orphanQueueKey: restoredOrphan.queueKey,
        orphanQueueId: restoredOrphan.queueId,
      })
      : enqueueHomeDraft(homeDraftArgs);
    if (!queued) {
      // r149 S6:走到这里 = 落盘失败且自动腾空间重试后仍失败(见 persistQueueSnapshot)。没带附件时不提附件。
      setAttachmentError(queueSaveFailedNotice({ hasAttachments: attachments.length > 0, fromComposer: true }));
      return;
    }
    // r265(R247-2):提交成功后同步清空首页文字草稿与持久化附件(窗格随即切至新草稿卸载 HomeState),防止下次回到首页残留已发内容。
    try { localStorage.removeItem(HOME_DRAFT_STORAGE_KEY); } catch {}
    setText(() => '');
    useStore.getState().setDraftAttachments(HOME_DRAFT_KEY, []);
    useStore.getState().clearDraftContextChips(HOME_DRAFT_KEY);
    setRestoredOrphan(null);
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    const onFocusComposer = (e) => {
      const targetKey = e?.detail?.key || e?.detail?.targetKey;
      if (targetKey && targetKey !== HOME_DRAFT_KEY) return;
      homeInputRef.current?.focus();
    };
    const onSendComposer = (e) => {
      const targetKey = e?.detail?.key || e?.detail?.targetKey;
      if (targetKey && targetKey !== HOME_DRAFT_KEY) return;
      void submitRef.current?.();
    };
    window.addEventListener('cgui:focus-composer', onFocusComposer);
    window.addEventListener('cgui:send-composer', onSendComposer);
    return () => {
      window.removeEventListener('cgui:focus-composer', onFocusComposer);
      window.removeEventListener('cgui:send-composer', onSendComposer);
    };
  }, []);
  const browse = () => {
    setProjOpen(false);
    setChosenHash(null); // 新加的项目会成为 selectedProject,选择器自动跟随它
    const st = useStore.getState();
    if (st.sidebarCollapsed) st.toggleSidebar();
    setTimeout(() => window.dispatchEvent(new CustomEvent('cgui:add-project')), 60);
  };
  // r130 单屏:三段式(招呼 → 用量图区 flex-1 内部滚 → composer 被推到底部),父链每级都是 flex 列/行 +
  // overflow-hidden 给了确定高度(见 T5 commit);分屏两层 className 逐字维持旧样(验收 C2b 锁定字面量)。
  // r131:招呼的分段渲染(称呼段走 accent 渐变)抽成节点变量 —— 单屏分支把它放进图区的居中内层,
  // 分屏分支照旧放在外层;两处内容必须逐字一致,所以只有一份定义。
  const greetingNode = homeGreetingParts(hour, custom?.greeting, displayName).map((p, i) => p.name ? (
    <span
      key={i}
      className="bg-gradient-to-r from-accent to-accent-hover bg-clip-text text-transparent font-semibold"
    >{p.text}</span>
  ) : (
    <span key={i}>{p.text}</span>
  ));
  return (
    <div data-cgui="home" data-testid="home-focus-shell" className={showUsage ? 'flex-1 flex flex-col min-h-0 px-6' : 'flex-1 flex items-center justify-center px-6'}>
      <div className={showUsage ? 'w-full max-w-[600px] mx-auto flex-1 min-h-0 flex flex-col items-center pt-6 pb-4' : 'w-full max-w-[560px] flex flex-col items-center'}>
        {/* r131:单屏(showUsage)时**图标 + 招呼 + 用量块是一个整体**,一起在 home-usage-slot 里垂直居中
            (r130 把用量块单独居中,招呼留在外层顶部 → 招呼顶在页面上沿、中间一大片空白)。
            DOM 顺序仍是 招呼 → home-usage → home-input(验收 C1a/C1b 钉着),孤儿提示块仍在输入框上方;
            分屏分支一个字不动。 */}
        {!showUsage && (
          <>
            {custom?.icon ? (
              <img src={custom.icon} alt="" className="w-12 h-12 rounded-lg object-cover mb-4" />
            ) : (
              <div className="w-12 h-12 rounded-lg border border-canvas-deep/70 flex items-center justify-center mb-4">
                <Sparkles size={22} className="text-accent" />
              </div>
            )}
            <h2 data-cgui="home-greeting" className="text-[1.375rem] font-display font-medium text-ink mb-5 tracking-tight">{greetingNode}</h2>
          </>
        )}
        {/* r130:用量总览 + 热力图(组件与算法在 components/HomeUsage.jsx / utils/homeUsage.js,不进本文件:
            四个单测按 HomeState 切片计数)。图区 flex-1 + min-h-0 + overflow-y-auto:溢出时在图区内部滚,
            composer 始终在视口内;min-h-full 让内容撑满可滚高度、组的居中交给子元素的 my-auto。
            **为什么是 my-auto 而不是父级 justify-center**:内容比图区高时(title + 图表 + 图例在 375px
            / 上百根柱子的场景下会超)父级 justify-center 会把溢出的部分顶到滚动区**上方**、滚不回去,
            顶部招呼就会被裁掉半个字。margin:auto 的居中在空间不够时自动退化成 0,内容从头铺到尾。 */}
        {showUsage && (
          <div data-testid="home-usage-slot" className="w-full flex-1 min-h-0 overflow-y-auto py-4">
            <div className="min-h-full flex flex-col">
              <div className="my-auto w-full">
                {/* r134:图标与招呼语**水平居中**(用户实报"招呼文本仍然在左侧" —— 块本身是居中的,
                    但块里的文字/图标贴着左缘)。分屏分支一个字不动。 */}
                {custom?.icon ? (
                  <img src={custom.icon} alt="" className="w-12 h-12 rounded-lg object-cover mb-4 mx-auto" />
                ) : (
                  <div className="w-12 h-12 rounded-lg border border-canvas-deep/70 flex items-center justify-center mb-4 mx-auto">
                    <Sparkles size={22} className="text-accent" />
                  </div>
                )}
                {/* r11-⑫:问候分段渲染——称呼段用主题 accent 细渐变(token,不硬编码色值),
                    皮肤模板 {name} 占位符同路径;无称呼时占位符整段降级(homeGreetingParts)。 */}
                <h2 data-cgui="home-greeting" className="text-[1.375rem] font-display font-medium text-ink mb-3 tracking-tight text-center">{greetingNode}</h2>
                <ErrorBoundary label="用量总览"><HomeUsage /></ErrorBoundary>
              </div>
            </div>
          </div>
        )}
        {/* r26-B1:上次没发出去的排队消息(孤儿 draft 队列)。填入=进当前 Home
            输入框(本地 setText,不回流 messageQueue);丢弃=从孤儿表摘除。 */}
        {orphanEntries.length > 0 && (
          <div className="w-full mb-3 rounded-lg border cg-tone-warn px-3 py-2 text-[0.8125rem] font-body">
            <div className="flex items-center gap-2 mb-1">
              <span className="flex-1 min-w-0">上次有 {orphanEntries.length} 条未发出的排队消息</span>
              <button
                onClick={() => useStore.getState().discardOrphanDraftQueuesFor(project?.hash)}
                className="px-2 py-0.5 rounded hover:bg-[var(--cg-hover)] text-[0.75rem] shrink-0"
              >全部丢弃</button>
            </div>
            {orphanEntries.map(({ queueKey, item, rowKey }) => {
              const label = item?.text || item?.opts?.displayText || '（空消息）';
              return (
              <div key={rowKey} className="flex items-center gap-2 py-0.5 border-t border-[var(--cg-warn-border)] first:border-t-0">
                <span className="flex-1 min-w-0 truncate" title={item?.text || item?.opts?.displayText || ''}>{label}</span>
                <button
                  onClick={() => fillOrphan(queueKey, item)}
                  className="px-2 py-0.5 rounded bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] hover:bg-[var(--cg-hover)] text-[0.75rem] font-medium shrink-0"
                >填入输入框</button>
                <button
                  onClick={() => useStore.getState().takeOrphanDraftMessage(queueKey, item?.queueId)}
                  className="px-2 py-0.5 rounded hover:bg-[var(--cg-hover)] text-[0.75rem] shrink-0"
                >丢弃</button>
              </div>
              );
            })}
          </div>
        )}
        {/* r275: 首页 textarea 保持 focus:outline-none 零黑框，外框提供克制柔和的 focus-within 边框提亮。 */}
        <PendingAttachmentList
          attachments={attachments}
          onRemove={removeHomeAttachment}
          onRetry={(attachment) => uploadHomeAttachment(attachment.file, attachment.id)}
        />
        {attachmentError && (
          <div data-testid="attachment-error" role="alert" className="w-full mb-2 px-2 text-[0.75rem] text-error font-body leading-snug">
            {attachmentError}
          </div>
        )}
        {wtError && (
          <div role="alert" aria-live="polite" className="w-full mb-2 rounded-md border cg-tone-err px-2.5 py-1.5 text-[11.5px] font-body leading-snug flex items-start justify-between gap-2">
            <span className="break-words">{wtError}</span>
            <button type="button" onClick={() => setWtError('')} aria-label="关闭错误提示" className="shrink-0 opacity-70 hover:opacity-100">
              <X size={12} />
            </button>
          </div>
        )}
        {wtNotice && (
          <div aria-live="polite" className="w-full mb-2 rounded-md border cg-tone-warn px-2.5 py-1.5 text-[11.5px] font-body leading-snug">
            {wtNotice}
          </div>
        )}
        <div className="cgui-home-composer w-full relative border border-canvas-deep/70 bg-canvas-warm/60 transition-colors focus-within:border-accent/45">
          <div className="px-3 pt-2">
            <ComposerContextChips permKey={HOME_DRAFT_KEY} />
          </div>
          <input
            ref={homeFileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              for (const file of Array.from(event.target.files || [])) uploadHomeAttachment(file);
              event.target.value = '';
            }}
          />
          <textarea
            ref={homeInputRef}
            data-cgui="home-input"
            data-testid="home-input"
            value={text}
            onChange={onHomeTextChange}
            onKeyDown={onHomeKeyDown}
            // 与聊天输入框逻辑一致(ChatInput handlePaste 同款):粘贴/拖放文件直接成附件,
            // 不再退化成路径文本;普通文本粘贴不受影响。
            onPaste={(e) => {
              const items = e.clipboardData?.items;
              if (!items) return;
              let handledFile = false;
              for (const item of items) {
                if (item.kind === 'file') {
                  const f = item.getAsFile();
                  if (f) { uploadHomeAttachment(f); handledFile = true; }
                }
              }
              if (handledFile) { e.preventDefault(); return; }
              // 终端/日志里复制来的 UTF-8 乱码在粘贴时还原(同会话输入框)。
              const raw = e.clipboardData.getData('text/plain');
              const fixed = repairMojibake(raw);
              if (fixed !== raw) {
                e.preventDefault();
                insertTextAtCaret(e.currentTarget, fixed);
              }
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              for (const f of Array.from(e.dataTransfer?.files || [])) uploadHomeAttachment(f);
            }}
            rows={3}
            autoFocus
            placeholder={project ? '输入消息，开始一个新会话…' : '先选择一个工作区'}
            // 可访问名显式写全:Home 的输入框和会话内输入框是同一套能力(斜杠命令、
            // @文件、附件、Enter 发送),只说 "/ 打开命令" 这句提示——读屏/自动化按名字
            // 定位输入框时(与会话内同款名字)才找得到它。可见 placeholder 不动。
            aria-label={project ? '输入消息，开始一个新会话… (/ 打开命令)' : '先选择一个工作区'}
            className="w-full bg-transparent px-3.5 pt-3 pb-1 text-[0.875rem] text-ink font-body resize-none focus:outline-none placeholder-ink-ghost"
          />
          <div className="cgui-composer-tools flex items-center gap-1.5 px-2 pb-2">
            <ModelSelector compact permKey={HOME_DRAFT_KEY} effortPermKey={null} drop="up" variant="composer" />
            <PermissionModeSelector permKey={HOME_DRAFT_KEY} />
            <button
              type="button"
              data-testid="home-attachment-add"
              onClick={() => homeFileInputRef.current?.click()}
              className="shrink-0 h-7 w-7 rounded-md cg-hover text-ink-muted hover:text-accent flex items-center justify-center transition-colors"
              title="添加附件（可多选）"
              aria-label="添加附件"
            >
              <Paperclip size={13} className="shrink-0" />
            </button>
            <div ref={projBtnRef} className="relative min-w-0">
              <button
                ref={projTriggerRef}
                data-testid="project-selector"
                aria-haspopup="listbox"
                aria-expanded={projOpen}
                onClick={() => (projOpen ? closeProjectListbox() : openProjectListbox())}
                onKeyDown={(event) => {
                  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                    event.preventDefault();
                    openProjectListbox(event.key);
                  }
                }}
                className="flex w-full items-center gap-1.5 px-2 py-1 rounded-md border border-canvas-deep/70 hover:bg-canvas-warm text-[0.8125rem] text-ink-soft font-body min-w-0 max-w-full overflow-hidden transition-colors"
                title={project ? formatPath(project.path) : '选择工作区'}
              >
                <FolderOpen size={12} className="text-ink-faint shrink-0" />
                {/* r115:项目名是这一行里唯一该让步的元素(其余都是定宽控件)。原来只有一个
                    max-w-[220px] 上限,手机上 220px 仍然超过剩余空间 → 名字整条画出去、
                    盖住发送键。min-w-0 让它在 flex 里真的能被压缩,truncate 才会生效。 */}
                <span className="truncate min-w-0 max-w-[220px]">{project ? formatPathShort(project.path) : '选择工作区'}</span>
                <ChevronDown size={11} className="ctrl-caret text-ink-faint shrink-0" />
              </button>
              <AnchoredPopover anchorRef={projBtnRef} open={projOpen}
                onRequestClose={(reason) => closeProjectListbox(reason === 'escape')}
                drop="up" align="left"
                className="w-72 max-w-[calc(var(--app-w,100vw)-1.5rem)] py-1 max-h-64 overflow-y-auto">
                <div role="listbox" aria-label="选择工作区" onKeyDown={onProjectListboxKeyDown}>
                  {recent.map((p, index) => (
                    <button
                      key={p.hash}
                      ref={(node) => { projectOptionRefs.current[index] = node; }}
                      role="option"
                      aria-selected={project?.hash === p.hash}
                      tabIndex={activeProjectIndex === index ? 0 : -1}
                      onFocus={() => setActiveProjectIndex(index)}
                      onClick={() => selectProjectIndex(index)}
                      className={`w-full text-left px-2.5 py-1.5 text-[0.8125rem] font-body truncate hover:bg-canvas-warm ${project?.hash === p.hash ? 'text-accent' : 'text-ink-soft'}`}
                      title={formatPath(p.path)}
                    >
                      {formatPathShort(p.path)}
                    </button>
                  ))}
                </div>
                <button onClick={browse} className="w-full text-left px-2.5 py-1.5 text-[0.8125rem] font-body text-accent hover:bg-canvas-warm border-t border-canvas-deep/40 mt-1 pt-1.5">
                  浏览新文件夹…
                </button>
              </AnchoredPopover>
            </div>
            <button
              type="button"
              data-testid="home-worktree-toggle"
              aria-pressed={isolateWorktree && !isCurrentWorktree}
              disabled={isCurrentWorktree || !project || wtCreating}
              onClick={() => {
                setWtError('');
                setIsolateWorktree((v) => !v);
              }}
              title={isCurrentWorktree ? '当前工作区已是独立 Worktree，无需重复隔离' : '发送首条消息时在独立 Git Worktree 中隔离启动会话'}
              className={`shrink-0 h-7 px-2 rounded-md border text-[11.5px] font-body inline-flex items-center gap-1 transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                isolateWorktree && !isCurrentWorktree
                  ? 'border-accent bg-accent/12 text-accent font-medium'
                  : 'border-canvas-deep/70 text-ink-muted hover:text-ink hover:bg-canvas-warm'
              }`}
            >
              <GitBranch size={12} className="shrink-0" />
              <span className="whitespace-nowrap">隔离 Worktree</span>
            </button>
            {/* r115:与会话内发送键同款圆形图标键(ChatInput 的 send-btn)。
                原来是「发送」二字的文字按钮且没有 shrink-0 —— 手机上这一行放不下时它被压成
                约 24px 宽,两个字竖排还盖在项目名上(用户实测截图)。图标按钮宽高固定,
                字体调大也只是图标跟着大,永远不会挤出文字换行。 */}
            <button
              type="button"
              data-testid="home-send"
              onClick={submit}
              disabled={wtCreating || homeSendingCtx || !!attachmentBlockReason(attachments) || !homeCanSendNow || !project}
              className="ml-auto btn-accent shrink-0 h-8 px-3.5 max-md:w-8 max-md:px-0 rounded-control text-[0.8125rem] font-medium whitespace-nowrap inline-flex items-center justify-center gap-1.5 max-md:gap-0"
              title="发送"
              aria-label="发送"
            >
              <span className="cgui-action-label max-md:hidden whitespace-nowrap">{wtCreating ? '创建中' : (homeSendingCtx ? '发送中' : '发送')}</span>
              <Send size={13} className="shrink-0" />
            </button>
          </div>
          {isolateWorktree && !isCurrentWorktree && (
            <div className="px-2.5 pb-2 flex items-center gap-2 min-w-0">
              <input
                type="text"
                data-testid="home-worktree-name-input"
                value={wtCustomName}
                onChange={(e) => { setWtCustomName(e.target.value); if (wtError) setWtError(''); }}
                onKeyDown={(e) => {
                  if (isImeReactKeydown(e)) return;
                  if (e.key === 'Enter') { e.preventDefault(); submit(); }
                }}
                placeholder="可选 Worktree 名称（留空自动命名）"
                aria-label="可选 Worktree 名称"
                className="flex-1 min-w-0 rounded-md border border-canvas-deep/80 bg-canvas px-2.5 py-1 text-[12px] font-mono text-ink placeholder-ink-ghost focus:outline-none focus:border-accent"
              />
              <span className="text-[10.5px] text-ink-faint font-body shrink-0 max-sm:hidden">将在独立分支中隔离运行</span>
            </div>
          )}
          {/* r97:与会话内同一套斜杠命令 / @ 引用。位置固定在工具行之后:插到 textarea 之前会顶掉
              附件粘贴/拖放的既有保护窗口。
              r130 弹出方向按布局分:分屏首页 composer 仍垂直居中(上方紧贴顶栏、下方有空),保留 r97 的
              向下弹字面量;单屏首页 composer 已贴底,向下弹会被窗格 overflow-hidden 裁掉(实测 1440×900
              「/」菜单超出 338 px),所以不传 className、走组件默认(与会话内 ChatInput 一致,向上弹,上方
              是整块用量图区,放得下)。锁:tests/unit/check-r97-dev-pure.mjs t10;验收 r130 C13。 */}
          {showCmds && (
            <SlashCommandMenu
              commands={filteredCmds}
              selectedIndex={cmdIndex}
              provider={slash.provider}
              isAnthropic={slash.isAnthropic}
              native={slash.native}
              onPick={pickCommand}
              className={showUsage ? undefined : "glass-popover absolute top-full left-0 right-0 mt-2 max-h-80 overflow-y-auto z-30 animate-glass-rise"}
            />
          )}
          <AtRefPanel
            {...at.panelProps}
            className={showUsage ? undefined : "glass-popover absolute top-full left-0 right-0 mt-2 max-h-80 overflow-y-auto z-30 animate-glass-rise"}
          />
        </div>
        <div className="mt-3 text-[0.75rem] text-ink-faint font-body">发送后在所选工作区里创建新会话；历史会话在左侧列表。</div>
      </div>
    </div>
  );
}

// ─── CLI-style spinner ─────────────────────────────────────────
// Mimics claude-code terminal: a 6-point asterisk that cycles through Unicode
// frames every ~100ms, paired with a verb that changes every ~3s.

// Loading 动画样式库(选项 id 对应 index.css 的 .loading-<id>,移植自 clawd-station)。
// r159:'random' = 每次进入思考 / 新工具调用时从 16 种旋转动画里换一个(没选过的人默认它);
// 接着是 16 种旋转动画(JS 驱动,见 utils/orbitVariants.js / orbitTicker.js),orbit3 / orbit4 在前,
// 其余 14 种按 RANDOM_POOL 的顺序,标签取自 ORBIT_VARIANTS;'cli' = 原 ASCII spinner。
// 主题弹窗里选,存 store.loadingStyle。
export const LOADING_OPTIONS = [
  { id: 'random', label: '随机' },
  { id: 'orbit3', label: ORBIT_VARIANTS.orbit3.label }, { id: 'orbit4', label: ORBIT_VARIANTS.orbit4.label },
  ...RANDOM_POOL.filter((id) => id !== 'orbit3' && id !== 'orbit4').map((id) => ({ id, label: ORBIT_VARIANTS[id].label })),
  { id: 'cli', label: 'CLI ✻' },
  { id: 'ring', label: 'Ring' }, { id: 'ring-dual', label: 'Dual Ring' },
  { id: 'ring-dash', label: 'Dash Ring' }, { id: 'ring-thin', label: 'Thin Ring' },
  { id: 'ring-bold', label: 'Bold Ring' }, { id: 'ring-reverse', label: 'Reverse' },
  { id: 'orbit', label: 'Orbit' }, { id: 'orbit-double', label: 'Double Orbit' },
  { id: 'orbit-slow', label: 'Slow Orbit' }, { id: 'orbit-fast', label: 'Fast Orbit' },
  { id: 'pulse', label: 'Pulse' }, { id: 'pulse-soft', label: 'Soft Pulse' },
  { id: 'pulse-ring', label: 'Pulse Ring' }, { id: 'dots', label: 'Dots' },
  { id: 'dots-wave', label: 'Dot Wave' }, { id: 'dots-chase', label: 'Dot Chase' },
  { id: 'bars', label: 'Bars' }, { id: 'bars-wave', label: 'Bar Wave' },
  { id: 'bars-rise', label: 'Bar Rise' }, { id: 'square', label: 'Square' },
  { id: 'square-flip', label: 'Flip' }, { id: 'diamond', label: 'Diamond' },
  { id: 'typing', label: 'Typing' }, { id: 'scan', label: 'Scan' },
  { id: 'radar', label: 'Radar' }, { id: 'breath', label: 'Breath' },
  { id: 'spark', label: 'Spark' }, { id: 'flower', label: 'Flower' },
  { id: 'clock', label: 'Clock' }, { id: 'pinwheel', label: 'Pinwheel' },
];

// 统一加载指示:按用户选的样式渲染;variant 传入时强制该样式(预览网格用)。
// ③ 全局自定义背景层(设置→外观→界面背景)。绝对定位铺满 app 根节点,-z-10 垫在
// 所有面板之下(根节点 relative isolate 建立独立层叠上下文,把 -z-10 限定在 app 内、
// 不掉到 body 之后)。各面板(侧栏/顶栏/会话区/输入框)用半透明玻璃透出此层;弹层
// (.glass-popover)恒不透底。遮罩 = 主题底色(--color-canvas)按 maskOpacity 盖在背景上,
// 深浅主题都保证文字可读。未设置背景时返回 null,与改动前外观完全一致(此时透出的是
// body 的主题底色/晴空天空渐变,无需内置任何图片)。数据沿用 chatBackground 字段,老用户
// 已设的背景无缝升级为全局,无迁移。
// ─── r11-③ 皮肤背景层(app 级,单实例,最底) ─────────────────────
// PLAN-skin §3:皮肤背景垫在一切之下;既有 GlobalBackgroundLayer/pane 背景在其上,
// 两功能共存不合并。img 层按 manifest fit/position/blur,overlay 层 = 当前主题
// --color-canvas × overlayOpacity(明暗切换遮罩自动换色,保证可读)。
// 订阅走 skins.js 的 useSyncExternalStore(引擎态 module 级,零 store 耦合)。
function SkinBackgroundLayer() {
  useSyncExternalStore(subscribeSkin, getSkinVersion, getSkinVersion);
  const bg = getSkinState().background;
  if (!bg?.url) return null;
  const fitStyle = bg.fit === 'tile'
    ? { backgroundSize: 'auto', backgroundRepeat: 'repeat' }
    : { backgroundSize: bg.fit || 'cover', backgroundRepeat: 'no-repeat' };
  return (
    <div className="absolute inset-0 -z-20 pointer-events-none overflow-hidden" aria-hidden="true" data-cgui-skin-bg>
      <div
        className="absolute inset-0"
        style={{
          backgroundImage: `url("${bg.url}")`,
          backgroundPosition: bg.position || 'center',
          ...fitStyle,
          filter: bg.blur ? `blur(${bg.blur}px)` : undefined,
        }}
      />
      <div className="absolute inset-0" style={{ background: `color-mix(in srgb, var(--color-canvas) ${Math.round((bg.overlayOpacity ?? 0.45) * 100)}%, transparent)` }} />
    </div>
  );
}

function GlobalBackgroundLayer() {
  const bg = useStore((s) => s.chatBackground);
  if (!bg || !bg.kind) return null;
  const mask = Math.min(100, Math.max(0, Number(bg.maskOpacity ?? 40)));
  const veil = `color-mix(in srgb, var(--color-canvas) ${mask}%, transparent)`;
  const src = bg.file ? `/api/backgrounds/${encodeURIComponent(bg.file)}` : '';
  return (
    <div className="absolute inset-0 -z-10 pointer-events-none overflow-hidden" aria-hidden="true">
      {bg.kind === 'color' && (
        <div className="absolute inset-0" style={{ backgroundColor: bg.color || 'transparent' }} />
      )}
      {bg.kind === 'image' && src && (
        <div className="absolute inset-0 bg-cover bg-center" style={{ backgroundImage: `url("${src}")` }} />
      )}
      {bg.kind === 'video' && src && (
        <video className="absolute inset-0 w-full h-full object-cover" src={src} autoPlay loop muted playsInline />
      )}
      <div className="absolute inset-0" style={{ background: veil }} />
    </div>
  );
}


// ─── 压缩进度条 ────────────────────────────────────────────────
// SDK 不流式发压缩百分比(只在完成后给 compact_boundary 的 pre/post_tokens),终端里
// 那个 % 是 CLI 自画的估算动画。GUI 拿不到真实进度 → 做不确定态动画条(视觉对齐终端),
// 诚实表达"进行中"而不假装精确百分比。
function CompactProgressBar() {
  return (
    <div className="mt-2 w-full max-w-[280px]">
      <div className="h-1.5 rounded-full bg-canvas-deep/50 overflow-hidden relative">
        <div className="cgui-compact-sweep absolute inset-y-0 w-1/3 rounded-full" style={{ background: '#D97757' }} />
      </div>
    </div>
  );
}

// ─── Streaming status line ─────────────────────────────────────
// 生成中的底部状态行(r154):指示器 · 用时 · 状态词,永远是本回合最后一行。
// 状态词由 liveStatusLabel 从流式状态推出(客观中文动词),版式见 components/LiveStatusLine.jsx。

// reattach 状态行专用:「上次更新 N 秒前」。reattach 期间界面只有一行循环动词在动,
// 用户分不出「在跑但 jsonl 还没写」和「已经卡死」—— 实测相邻 jsonl 记录间隔 p75=7.6s、
// p90=17.4s、max=445s,长单块回合几十秒不落盘是常态,光看动词永远像卡住了。
// getAt 读 ref(历史真的带回新内容时才推进,见 utils/reattach.js histSig),自己每秒 tick,
// 只重渲这一行;interval 随本组件挂载/卸载,状态行不可见时不跑。
function LastUpdateAgo({ getAt }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  const at = getAt?.();
  if (!at) return null;
  const s = Math.max(0, Math.floor((Date.now() - at) / 1000));
  const txt = s < 60 ? `${s} 秒前` : `${Math.floor(s / 60)} 分 ${s % 60} 秒前`;
  return <span className="text-[0.8125rem] text-ink-faint shrink-0 tabular-nums">· 上次更新 {txt}</span>;
}

// r186:状态词的取法单独成函数 —— 底部状态行与「重接时由历史回合头行承载」共用这一份(同源同词)。
function streamingLineLabel({ blocks = [], thinking, text, toolCalls = [], sawModelOutput = true, stopping = false, compacting = false }) {
  // 最后一个还没结果的工具调用(并行时取最后一个)
  const pendingTool = [...toolCalls].reverse().find((tc) => !tc.result) || null;
  // ui-live-line-v2:阶段只看整轮 blocks 的最后一块 —— 前面出现过正文不代表现在还在输出
  // (多轮回合里思考 / 调工具曾被整轮累计的 text 压成「正在输出」)。
  const { lastType, lastThinkingText } = tailBlockInfo(blocks);
  // 入参还没到时,底部行沿用折叠行同一个「最新工具标题」(不再是「运行 / 写入 / 委派子代理」)。
  const pendingTitle = latestToolTitles(toolCalls).liveTitle;
  // r119:stopping 优先 —— 用户已请求停止、本轮还没结束时如实显示「停止中」。
  // r154:自动压缩进行中(liveStatus.compacting,来自 SDK 的 status:compacting 事件)次之,显示「正在压缩上下文」;
  // 下面的「等待状态行(G)」仍说明原因并带进度条,两行并存。
  // r65:sawModelOutput 为 false(reattach 接管一个还没吐任何产出的回合)时显示「连接中」;
  // 首发路径默认 true,空窗期(工具结果全回、下一条整消息未到)显示「思考」,不隐藏整行。
  return liveStatusLabel({ stopping, compacting, pendingTool, pendingTitle, lastType, lastThinkingText, text: !!text, thinking: !!thinking, sawModelOutput });
}

function StreamingStatusLine({ blocks = [], thinking, text, toolCalls, streamStart, lastUpdateAt = null, sawModelOutput = true, stopping = false, compacting = false, tokenRate = null }) {
  const showChatAvatar = useStore((s) => s.showChatAvatar);
  const label = streamingLineLabel({ blocks, thinking, text, toolCalls, sawModelOutput, stopping, compacting });
  const rateText = formatTokenRate(tokenRate);
  // 有头像态缩进 50px(34px 头像 + 16px gap)对齐正文列；无头像态左缘 0px 对齐。
  return (
    <div className="px-6 -mt-2 pb-3 animate-fade-in">
      <div className={`max-w-[var(--content-max)] mx-auto flex items-center gap-2 ${showChatAvatar ? 'pl-[50px]' : ''} min-w-0`}>
        <LiveStatusLine label={label} startedAt={streamStart} className="min-w-0" />
        {rateText && (
          <span
            data-testid="live-tok-rate"
            className="shrink-0 px-1.5 py-px rounded border border-canvas-deep bg-canvas-warm/70 text-[0.75rem] font-mono text-ink-soft"
            title="当前流式输出速率"
          >
            {rateText}
          </span>
        )}
        {/* 只有 reattach 分支传 lastUpdateAt(它那边没有流式气泡,唯一的活体指示就是这行) */}
        {lastUpdateAt && <LastUpdateAgo getAt={lastUpdateAt} />}
      </div>
    </div>
  );
}

// ─── Git Init Banner ───────────────────────────────────────────
// Non-blocking replacement for the native confirm() git preflight (which got
// silently suppressed by browsers / hidden behind modals, leaving sends stuck).
// Shows an orange bar above the chat when cwd isn't a git repo. User can
// either click "立即初始化" or dismiss ("本会话忽略" → sessionStorage).
// Permission-mode hint — sits below the session title when in `default`
// mode. Originally warned the CLI couldn't prompt for permissions in -p
// mode; that's no longer true after the PreToolUse bridge ships the popup.
// The banner now just nudges users who'd prefer a faster mode, with quick
// switches + a one-click "永久忽略" stored in localStorage.
function PermissionModeHintBanner({ permKey }) {
  // banner 只在 plan 模式显示:解释模式特性 + 给快捷切走。默认已是 default
  // (见 store.permissionMode),所以这条只在用户主动切到 plan 时才出现,不再误导。
  const permissionMode = useStore((s) => resolvePermissionModeFor(s.permissionModeBySession, s.defaultPermissionMode, permKey));
  const setPermissionMode = useStore((s) => s.setPermissionMode);
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem('cgui-perm-hint-dismissed') === '1'; }
    catch { return false; }
  });
  if (permissionMode !== 'plan' || dismissed) return null;
  const dismiss = () => {
    try { localStorage.setItem('cgui-perm-hint-dismissed', '1'); } catch {}
    setDismissed(true);
  };
  return (
    <div className="shrink-0 mx-6 mt-2 px-3 py-2 rounded-md cg-tone-warn border flex items-center gap-2 gap-y-1.5 flex-wrap text-[0.75rem] font-body animate-fade-up">
      <Shield size={13} className="shrink-0" />
      <span className="flex-1 min-w-[12rem]">
        当前是<b>规划模式</b>:AI 会先生成执行计划,你审批后再动手。
        纯问答(不调工具)不会弹窗;想直接干活可切"逐步确认"或"接受编辑"。
      </span>
      <button
        onClick={() => setPermissionMode('default', permKey)}
        className="px-2 py-0.5 rounded bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] hover:bg-[var(--cg-hover)] text-[0.75rem] font-medium shrink-0"
        title="每次工具调用都弹窗征求你同意"
      >切逐步确认</button>
      <button
        onClick={() => setPermissionMode('acceptEdits', permKey)}
        className="px-2 py-0.5 rounded bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] hover:bg-[var(--cg-hover)] text-[0.75rem] font-medium shrink-0"
        title="只读类自动允许,写入类弹窗"
      >接受编辑</button>
      <button
        onClick={dismiss}
        className="px-2 py-0.5 rounded hover:bg-[var(--cg-hover)] text-[0.75rem] shrink-0"
        title="永久隐藏此提示(仍可通过权限模式选择器手动切换)"
      >忽略</button>
    </div>
  );
}

// 导入时服务端报告的 git 态(path → 'repoNoCommit'),给 GitInitBanner 用。
// /api/git/status 只答"是不是仓库",分不出"在仓库里但零提交",而那正是 Bug7 的缝:
// 横幅因 isRepo:true 整条隐藏 → 用户只看到一条 10s 就消失、又没有按钮的提示。
// 模块级(ProjectList 写、SessionList 里的横幅读,跨组件);基线提交成功后即删。
export const importGitState = new Map();

export function GitInitBanner({ cwd }) {
  // 'unknown' | 'repo' | 'norepo' | 'nocommit' | 'dismissed' | 'busy' | 'done' | 'partial'
  const [status, setStatus] = useState(null);
  const [warning, setWarning] = useState(null);
  // Recheck git status whenever `cwd` changes OR a kick counter ticks (so we
  // can re-run the check after a successful init without remounting).
  const [kick, setKick] = useState(0);
  const [repoRoot, setRepoRoot] = useState(null);
  // r20:被系统拒绝访问时的处理指引与「能否一键打开设置」由**服务端**给 —— 只有它知道
  // process.platform。此前这段文案在前端硬编码 macOS 的「完全磁盘访问」路径,Windows
  // 用户看到的是一个根本不存在的面板。
  const [access, setAccess] = useState(null); // { hint, canOpenSettings }
  // r26-E1:git 探测的非拒访失败(dubious ownership / .git 损坏 / 磁盘满等)——
  // 服务端回 { isRepo:null, gitError:true, error, detail }。既不是仓库态也不是
  // 权限态:显示「探测失败 + 重新检测」,绝不挂初始化引导(误诊会把用户指去开
  // 完全磁盘访问,或对着真仓库反复点初始化)。
  const [gitErr, setGitErr] = useState(null); // { error, detail }
  // r65:macOS 命令行开发者工具未装(/usr/bin/git 是 CLT shim)。服务端回
  // { isRepo:null, gitNoDevtools:true, fixCommand } —— 横幅显示人话与可复制的修复
  // 命令,不贴原始 stderr(那句 xcode-select 系统输出用户读不懂)。
  const [devtoolsCmd, setDevtoolsCmd] = useState('');
  // 探测 effect 里要读当前 status 又不能把它放进 deps(那会自触发),用 ref 取。
  const statusRef = useRef(null);
  const statusCwdRef = useRef(null);
  statusRef.current = status;
  useEffect(() => {
    if (!cwd) return;
    // 用户操作的结果态不被重探测冲掉:init 成功后 setStatus('done'/'partial'),
    // 而本 effect 会立刻把它改回 'unknown'→'repo' → 绿条闪一下就没,用户只看到
    // 按钮回弹、以为没生效(实测反馈)。busy 期间同理不能被覆盖。
    // 只在**同一个 cwd** 上守;换项目必须重新探测(否则会挂着上一个项目的结果)。
    if (statusCwdRef.current === cwd && ['busy', 'done', 'partial'].includes(statusRef.current)) return;
    statusCwdRef.current = cwd;
    const skipKey = `cgui-git-skip-${cwd}`;
    if (sessionStorage.getItem(skipKey)) { setStatus('dismissed'); return; }
    setStatus('unknown');
    fetch(`/api/git/status?cwd=${encodeURIComponent(cwd)}`)
      // 非 2xx(隧道/代理拦截、后端 400)不当探测结果用:下面的映射只接受真答案。
      // r26-E4 例外:403 是「cwd 存在但系统拒访」(stat 撞 EACCES/EPERM),body 带
      // { code:'no-disk-access', hint, canOpenSettings } —— 单独放行读 body,
      // 映射成 permissionDenied 走 tcc 横幅;其他非 2xx 照旧 reject(不显示横幅)。
      .then(async (r) => {
        if (r.ok) return r.json();
        if (r.status === 403) {
          const d = await r.json().catch(() => ({}));
          if (d?.code === 'no-disk-access') {
            return { permissionDenied: true, hint: d.hint || '', canOpenSettings: !!d.canOpenSettings };
          }
        }
        return Promise.reject(new Error('HTTP ' + r.status));
      })
      // T3: permissionDenied = macOS 没给本 app 磁盘权限(git 在 Desktop 等目录
      // 被 TCC 拒)。此时既不是 repo 也不该引导 init —— 显示权限引导横幅。
      // isRepo:true 但零提交 → 'nocommit'(给「创建基线提交」按钮)。以服务端 hasCommit
      // 为准(存量项目一选中就能判,且刷新不丢);importGitState 只作兜底:新前端配旧
      // 服务端时没有 hasCommit 字段,回落到本次导入探测的结果。
      .then((s) => {
        setRepoRoot(typeof s?.root === 'string' ? s.root : null);
        setAccess(s?.permissionDenied ? { hint: s.hint || '', canOpenSettings: !!s.canOpenSettings } : null);
        setGitErr(s?.gitError ? { error: s.error || '', detail: s.detail || '' } : null);
        setDevtoolsCmd(s?.gitNoDevtools ? (s.fixCommand || 'xcode-select --install') : '');
        setStatus(s?.gitNoDevtools ? 'nodevtools' : s?.gitMissing ? 'nogit' : (s?.gitError ? 'giterror' : (s?.permissionDenied ? 'tcc' : (s?.isRepo === false ? 'norepo'
          : ((s?.hasCommit === false || importGitState.get(cwd) === 'repoNoCommit') ? 'nocommit' : 'repo')))));
      })
      // fail-safe:探测失败(断网 / 手机隧道被拦 / 非 2xx)一律**不显示任何 git 横幅**。
      // 绝不冒称"不是 git 仓库"—— 那会让用户对着一个其实是仓库的目录反复点初始化。
      .catch(() => { setRepoRoot(null); setStatus('repo'); });
  }, [cwd, kick]);

  if (status === 'tcc') {
    return (
      <div className="cg-tone-warn border-b px-4 py-2 text-[0.8125rem] font-body flex items-center gap-2 flex-wrap">
        <Shield size={13} className="shrink-0" />
        <span className="flex-1 min-w-[12rem]">
          系统拒绝了对该文件夹的访问。{access?.hint}
        </span>
        {/* 「打开系统设置」只在真有面板可跳时出现(目前只有 macOS 的完全磁盘访问);
            在 Windows / Linux 上按了也没地方去,不如不显示。 */}
        {access?.canOpenSettings && (
          <button
            onClick={() => { fetch('/api/system/open-fda-settings', { method: 'POST' }).catch(() => {}); }}
            className="px-2 py-0.5 rounded bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] hover:bg-[var(--cg-hover)] text-[0.75rem] font-medium shrink-0"
          >打开系统设置</button>
        )}
        <button
          onClick={() => setKick((k) => k + 1)}
          className="px-2 py-0.5 rounded hover:bg-[var(--cg-hover)] text-[0.75rem] shrink-0"
        >重新检测</button>
      </div>
    );
  }

  if (status === 'nodevtools') {
    // r65:人话 + 可复制的修复命令,不含原始 stderr。此态下所有依赖 git 的功能
    // (worktree / 回滚 / diff)都不可用,装完 CLT 点「重新检测」即恢复。
    return (
      <div className="cg-tone-warn border-b px-4 py-2 text-[0.8125rem] font-body flex items-center gap-2 flex-wrap">
        <GitBranch size={13} className="shrink-0" />
        <span className="flex-1 min-w-[12rem]">
          macOS 的 git 由命令行开发者工具提供，本机尚未安装。在终端执行 <code className="font-mono select-all">{devtoolsCmd}</code>，按提示完成安装后点「重新检测」。
        </span>
        <button
          onClick={() => { copyText(devtoolsCmd); }}
          className="px-2 py-0.5 rounded bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] hover:bg-[var(--cg-hover)] text-[0.75rem] font-medium shrink-0"
        >复制命令</button>
        <button
          onClick={() => setKick((k) => k + 1)}
          className="px-2 py-0.5 rounded hover:bg-[var(--cg-hover)] text-[0.75rem] shrink-0"
        >重新检测</button>
      </div>
    );
  }

  if (status === 'giterror') {
    // r26-E1:探测失败横幅 —— 只给「重新检测」,不挂初始化引导、不指去开权限。
    return (
      <div className="cg-tone-warn border-b px-4 py-2 text-[0.8125rem] font-body flex items-center gap-2 flex-wrap">
        <GitBranch size={13} className="shrink-0" />
        <span className="flex-1 min-w-[12rem] break-words">
          git 状态探测失败{gitErr?.detail ? `：${gitErr.detail}` : (gitErr?.error ? `：${gitErr.error}` : '')}
        </span>
        <button
          onClick={() => setKick((k) => k + 1)}
          className="px-2 py-0.5 rounded hover:bg-[var(--cg-hover)] text-[0.75rem] shrink-0"
        >重新检测</button>
      </div>
    );
  }

  if (status === 'nogit') {
    return (
      <div className="cg-tone-warn border-b px-4 py-2 text-[0.8125rem] font-body flex items-center gap-2 flex-wrap">
        <GitBranch size={13} className="shrink-0" />
        <span className="flex-1 min-w-[12rem]">
          未检测到 <b>git</b>。装上 git 才能初始化仓库 / 回滚 AI 的修改。可在 通用 → 环境 里安装，或到 <b>git-scm.com</b> 下载。
        </span>
        <button
          onClick={() => setKick((k) => k + 1)}
          className="px-2 py-0.5 rounded hover:bg-[var(--cg-hover)] text-[0.75rem] shrink-0"
        >重新检测</button>
      </div>
    );
  }

  if (status !== 'norepo' && status !== 'nocommit' && status !== 'busy' && status !== 'done' && status !== 'partial') return null;

  const init = async () => {
    const from = status;  // 失败时回到发起态('norepo' / 'nocommit' / 'partial'),别把零提交仓库说成非仓库
    // 归属:大目录的 add 要跑几十秒,这期间用户完全可能切到别的项目。结果只许写回
    // 发起时的那个 cwd —— 否则 A 的结果落到 B 上:成功 → B 挂上被钉态守卫锁住、
    // 永不自愈的假"已创建基线提交";partial → B 显示"未完成 + 重试",点下去会对 B
    // (可能是干净仓库)执行计划外的 add + commit。归属取发起时闭包,写前比当前 ref。
    const initCwd = cwd;
    const mine = () => statusCwdRef.current === initCwd;
    setStatus('busy');
    setWarning(null);
    try {
      const r = await fetch('/api/git/init', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: initCwd }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        // 已是仓库时 /api/git/init 只做 add + commit(already:true),正是零提交仓库
        // 需要的基线提交;补上后清掉导入态,免得下次挂载又回到 'nocommit'。
        importGitState.delete(initCwd);
        // 这里不再 setKick 重探测:'done'/'partial' 是操作结果的终态,重探测只会把它
        // 冲掉(见探测 effect 的守卫)。切换项目时 cwd 变,自然会重新探测。
        if (!mine()) return;
        if (data.baselineWarning) {
          setWarning(data.baselineWarning);
          setStatus('partial');
        } else {
          setStatus('done');
        }
      } else if (data.canOpenSettings) {
        // r26-E5:init 因系统拒访失败时,服务端已回 canOpenSettings —— 纯文本弹窗没有
        // 「打开系统设置」按钮,用户看完只能手动翻系统设置。改置 tcc 横幅态,复用既有
        // 横幅渲染与按钮(与 :2145 的口径一致:有面板可跳才给按钮)。
        if (!mine()) return;
        setAccess({ hint: data.hint || '', canOpenSettings: true });
        setStatus('tcc');
      } else {
        // r17-8:服务端现在把「超时 / git 没装 / 系统拒绝访问」分开报,并带一条能照着做的
        // hint。data.error 本身已是完整句子,别再套一层"git init 失败："前缀。
        confirmDialog(data.error
          ? data.error + (data.hint ? '\n\n' + data.hint : '')
          : 'git init 失败：HTTP ' + r.status);
        if (!mine()) return;
        setStatus(from);
      }
    } catch (err) {
      confirmDialog('git init 失败：' + err.message);
      if (!mine()) return;
      setStatus(from);
    }
  };

  const dismiss = () => {
    try { sessionStorage.setItem(`cgui-git-skip-${cwd}`, '1'); } catch {}
    setStatus('dismissed');
  };

  // busy 一条共用:三条来路(非仓库 init / 零提交补基线 / partial 重试)文案都一样,
  // 且大目录的 add 可能跑几十秒 —— 说清楚在等什么,别让用户以为按钮没反应。
  if (status === 'busy') {
    return (
      <div className="min-w-0 overflow-hidden cg-tone-warn border-b px-4 py-2 text-[0.8125rem] font-body flex items-center gap-2">
        <GitBranch size={13} className="shrink-0" />
        <span className="flex-1 min-w-0 break-words">正在创建基线提交…目录较大时这一步（<code className="font-mono">git add</code>）可能需要几十秒。</span>
      </div>
    );
  }

  if (status === 'done') {
    return (
      <div className="min-w-0 overflow-hidden cg-tone-ok border-b px-4 py-2 text-[0.8125rem] font-body flex items-center gap-2">
        <GitBranch size={13} className="shrink-0" />
        {/* 两条来路共用:非仓库(init + 基线提交)与零提交仓库(只补基线提交)。 */}
        <span className="flex-1 min-w-0 break-words">已创建基线提交，AI 的修改可随时回滚。</span>
      </div>
    );
  }

  // 在仓库里但一个提交都没有(git init 过、从没 commit)。判据是 /api/git/status 的
  // hasCommit(存量项目也算得出),importGitState 只兜底旧服务端。按钮走同一个
  // /api/git/init:already:true 时它只做 add + commit,正好是这里需要的基线提交。
  // r17-3:原先是横向 flex + 两个 shrink-0 的按钮,在【侧栏】这种窄容器里会把文字区挤到
  // 一个字宽,整段竖排成一列(用户实测截图)。改成纵向:文字独占一行,按钮另起一行右对齐。
  // 同时把解释性长句收进 title —— 侧栏里要的是"要不要点",不是长篇理由。
  if (status === 'nocommit') {
    return (
      <div className="min-w-0 overflow-hidden cg-tone-warn border-b px-4 py-2 text-[0.8125rem] font-body flex flex-col gap-1.5">
        <div className="flex items-start gap-2 min-w-0">
        <GitBranch size={13} className="shrink-0 mt-0.5" />
        <span className="flex-1 min-w-0 break-words"
          title={repoRoot && repoRoot !== cwd
            ? '本文件夹属于上层 git 仓库，该仓库还没有任何提交。worktree 与基于 git 的回滚需要至少一个提交。'
            : '这个 git 仓库还没有任何提交。worktree 与基于 git 的回滚需要至少一个提交。'}>
          {/* ⑦子文件夹场景(仓库根在上层)明说归属:不是"本文件夹未初始化",而是它属于
              上层仓库、只差基线提交。init 走既有 already:true 路径,只补提交不重复 git init。 */}
          {repoRoot && repoRoot !== cwd
            ? <><b>属于上层 git 仓库</b>，尚无提交</>
            : <><b>此仓库尚无提交</b></>}
          {/* 仓库根常常在项目目录的上层(用户实景:项目是空文件夹,仓库根是它的父目录),
              不说清楚的话用户不知道自己在给哪个仓库补提交。 */}
          {repoRoot && repoRoot !== cwd && (
            <span className="block text-[0.75rem] mt-0.5 font-mono truncate" title={repoRoot}>上层仓库根：{repoRoot}</span>
          )}
        </span>
        </div>
        <div className="flex items-center justify-end gap-1.5 flex-wrap">
          <button
            onClick={dismiss}
            className="px-2 py-1 rounded text-[0.75rem] hover:bg-[var(--cg-hover)] shrink-0"
          >
            本会话忽略
          </button>
          <button
            onClick={init}
            className="px-2.5 py-1 rounded bg-amber-700 text-white text-[0.75rem] font-medium hover:bg-amber-800 shrink-0"
          >
            创建基线提交
          </button>
        </div>
      </div>
    );
  }

  if (status === 'partial') {
    return (
      <div className="min-w-0 overflow-hidden cg-tone-warn border-b px-4 py-2 text-[0.8125rem] font-body flex items-start gap-2">
        <GitBranch size={13} className="shrink-0 mt-0.5" />
        {/* 原文案写死"已 git init、目录含嵌入式仓库",但目录已是仓库时根本没 init 过,
            失败原因也可能是目录过大导致 add 超时(用户实测)。改为如实转述服务端原因。 */}
        <span className="flex-1 min-w-0 break-words">
          <b>基线提交未完成</b>
          ：暂存或提交这一步失败（目录过大、含嵌入式 git 仓库等）。回滚仍可用（基于发送前的 checkpoint），但全量基线提交没有记录。
          {warning && <span className="block text-[0.75rem] mt-1 font-mono truncate" title={warning}>{warning.slice(0, 200)}</span>}
        </span>
        <button onClick={init} className="px-2 py-1 rounded bg-amber-700 text-white text-[0.75rem] font-medium hover:bg-amber-800 shrink-0">重试</button>
        <button onClick={dismiss} className="underline text-[0.75rem] shrink-0">本会话忽略</button>
      </div>
    );
  }

  return (
    <div className="min-w-0 cg-tone-warn border-b px-4 py-2 text-[0.8125rem] font-body flex flex-col gap-2">
      <div className="min-w-0 flex items-start gap-2">
        <GitBranch size={13} className="shrink-0 mt-0.5" />
        <span className="min-w-0 whitespace-normal">本文件夹未git初始化</span>
      </div>
      <div className="min-w-0 flex flex-wrap gap-1.5">
        <button
          onClick={init}
          className="min-w-0 max-w-full flex-[1_1_7rem] px-2.5 py-1 rounded bg-amber-700 text-white text-[0.75rem] font-medium hover:bg-amber-800 whitespace-nowrap"
        >
          立即初始化
        </button>
        <button
          onClick={dismiss}
          className="min-w-0 max-w-full flex-[1_1_7rem] px-2 py-1 rounded text-[0.75rem] hover:bg-[var(--cg-hover)] whitespace-nowrap"
        >
          本会话忽略
        </button>
      </div>
    </div>
  );
}

// r49b②:CLI init 自报的生效档位与本会话请求档不一致时的提示行(服务端对账后经
// { type:'system', subtype:'mode_mismatch' } 送来)。客观陈述两侧档位,并给一键改用——
// 不猜"哪些模型支持自动档"(名单会变),CLI 回报什么就说什么。
function ModeMismatchNotice({ notice, permKey }) {
  const setPermissionMode = useStore((s) => s.setPermissionMode);
  const label = (m) => MODE_META[m]?.label || m;
  return (
    <div className="max-w-[var(--content-max)] mx-auto px-4 py-1.5 flex items-start gap-2">
      <Shield size={11} className="shrink-0 mt-0.5 text-amber-600" />
      <div className="min-w-0 text-[0.75rem] font-body leading-snug text-ink-muted">
        {notice.reason === 'third-party-auto-disabled'
          ? '第三方 provider 的「自动」档未开启，本回合按「逐步确认」执行。可在 设置 → 权限 中开启。'
          : <>权限档位未生效:请求 {label(notice.requested)},实际 {label(notice.effective)}
            {notice.requested === 'auto' && <span className="text-ink-faint">;当前模型可能不支持自动档</span>}</>}
      </div>
      {MODE_META[notice.effective] && (
        <button
          onClick={() => setPermissionMode(notice.effective, permKey)}
          className="shrink-0 px-2 py-0.5 rounded border border-canvas-deep text-[0.75rem] text-accent font-body hover:border-accent/40 transition-colors"
          title="把界面档位改成 CLI 实际生效的那一档">
          改用 {label(notice.effective)}
        </button>
      )}
    </div>
  );
}

// 上下文达到此占比(%)时，GUI 侧弹出压缩建议横幅。
// 第一方(anthropic)由 CLI 原生 auto-compact 负责(约 92%)；第三方 provider 不支持
// count_tokens、上下文窗口被 CLI 当兜底源 → 原生 auto-compact 不可靠/不触发，由本横幅提示。
const AUTO_COMPACT_THRESHOLD = 80;

// GUI 侧压缩建议横幅(仅第三方 provider 启用)。idle 且占比越过阈值时弹出，由用户点击
// 「立即压缩」才发 /compact —— GUI 绝不自动触发压缩(原 10s 倒计时自动 /compact 会在
// 用户没看着时静默改写历史，且"曾用 1M 模型切回 200k"这类分母变化会让占比瞬间爆表、
// 直接误压，已改为显式确认)；"取消"则本"轮次"内不再提示(占比降回阈值下才重新武装)。
// 作为 SessionDetail 的子组件接收 contextPct —— 占比在父组件渲染末尾才算出、其后已无
// hook 位，放子组件可避免 hook 顺序问题。按 sessionId key，切会话自动重置内部状态。
function AutoCompactBanner({ contextPct, idle, enabled, onCompact }) {
  const [armed, setArmed] = useState(false);
  const dismissedRef = useRef(false);

  useEffect(() => {
    if (!enabled || contextPct < AUTO_COMPACT_THRESHOLD) {
      dismissedRef.current = false;        // 降回阈值下 → 重新武装下次
      if (armed) setArmed(false);
      return;
    }
    if (!idle || dismissedRef.current || armed) return;
    setArmed(true);
  }, [enabled, contextPct, idle, armed]);

  if (!armed) return null;
  return (
    <div className="shrink-0 mx-6 mt-2 px-3 py-2.5 rounded-md cg-tone-warn border animate-fade-up">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[0.8125rem] font-body leading-snug">
          上下文已达 <b>{contextPct}%</b>，当前 provider 不会自动压缩 —— 建议手动压缩(/compact)后再继续。
        </span>
        <button
          onClick={() => { setArmed(false); dismissedRef.current = true; onCompact(); }}
          className="px-2.5 py-1 rounded text-[0.8125rem] font-medium text-white bg-amber-600 hover:bg-amber-700"
        >立即压缩</button>
        <button
          onClick={() => { setArmed(false); dismissedRef.current = true; }}
          className="px-2.5 py-1 rounded text-[0.8125rem] font-medium border border-[var(--cg-warn-border)] hover:bg-[var(--cg-hover)]"
          title="本轮不再提示，上下文占比降回阈值下后才会重新提醒"
        >取消</button>
      </div>
    </div>
  );
}

// ─── 会话导出 Markdown ──────────────────────────────────────────
// 纯前端:把已加载的消息(persisted messages + 本轮 chatMessages)转成 Markdown。
// 用户/助手正文原样;工具调用压成一行 `> 工具:名称(参数摘要)`;compact 分隔等噪音跳过。
function toolArgSummary(input) {
  if (!input || typeof input !== 'object') return '';
  const v = input.command || input.file_path || input.path || input.pattern
    || input.query || input.url || input.prompt || input.description || '';
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s.length > 80 ? s.slice(0, 80) + '…' : s;
}

function buildSessionMarkdown(msgs, title) {
  const lines = [`# ${title || '会话'}`, ''];
  for (const m of msgs) {
    if (!m || m.type === 'compact') continue;
    if (m.type === 'user') {
      const text = String(m.text || '').trim();
      if (!text) continue;
      lines.push('## 你', '', text, '');
    } else if (m.type === 'turn') {
      const text = (Array.isArray(m.text) ? m.text.join('\n') : (m.text || '')).trim();
      const tools = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      if (!text && tools.length === 0) continue;
      lines.push('## Claude', '');
      if (text) lines.push(text, '');
      for (const tc of tools) {
        const arg = toolArgSummary(tc.input);
        lines.push(`> 工具:${tc.name || '未知'}${arg ? `(${arg})` : ''}`);
      }
      if (tools.length) lines.push('');
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// 导出入口:一个按钮展开两个动作(下载 .md / 复制剪贴板)。照现有 header 按钮样式。
function ExportSessionButton({ messages, title }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const disabled = !messages || messages.length === 0;
  const safeTitle = (title || '会话').replace(/[\\/:*?"<>|\n]+/g, ' ').trim().slice(0, 40) || '会话';
  const fileName = `${safeTitle}-${new Date().toISOString().slice(0, 10)}.md`;

  const download = async () => {
    const md = buildSessionMarkdown(messages, title);
    // Tauri WKWebView 拦 blob 下载(点了没反应)→ 系统"保存"对话框选路径(用户要求),
    // 后端写到所选位置;对话框异常时回落旧行为(写 ~/Downloads)。浏览器用 blob。
    if (isTauri()) {
      try {
        let targetPath = null;
        try {
          const { save } = await import('@tauri-apps/plugin-dialog');
          targetPath = await save({
            title: '导出会话 Markdown',
            defaultPath: fileName,
            filters: [{ name: 'Markdown', extensions: ['md'] }],
          });
          if (targetPath === null) { setOpen(false); return; } // 用户取消,不导出
        } catch { /* 对话框不可用(capability 漂移)→ targetPath 留 null 回落 Downloads */ }
        const r = await fetch('/api/export-session', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ md, fileName, ...(targetPath ? { targetPath } : {}) }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || r.status);
        await confirmDialog('已导出到:\n' + d.path, { danger: false });
      } catch (e) {
        await confirmDialog('导出失败:' + String(e.message || e));
      }
    } else {
      const blob = new Blob([md], { type: 'text/markdown' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = fileName; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
    setOpen(false);
  };
  const copy = async () => {
    const md = buildSessionMarkdown(messages, title);
    const ok = await copyText(md);
    if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1500); }
    else { await confirmDialog('复制失败:浏览器拒绝了剪贴板访问，请改用"下载 Markdown"。', { danger: false }); }
    setOpen(false);
  };

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => !disabled && setOpen((v) => !v)}
        disabled={disabled}
        title="导出当前会话为 Markdown"
        className="flex items-center gap-1 px-2 py-1 rounded-lg text-[0.75rem] text-ink-muted hover:text-ink hover:bg-canvas-warm font-body transition-colors disabled:opacity-40"
      >
        {copied ? <Check size={12} className="text-success" /> : <Download size={12} />}
        导出
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 z-50 w-40 rounded-lg bg-canvas border border-canvas-deep shadow-popover overflow-hidden">
          <button onClick={download}
            className="w-full flex items-center gap-2 px-3 py-2 text-[0.8125rem] text-ink-soft hover:bg-canvas-warm font-body text-left">
            <Download size={12} />下载 Markdown
          </button>
          <button onClick={copy}
            className="w-full flex items-center gap-2 px-3 py-2 text-[0.8125rem] text-ink-soft hover:bg-canvas-warm font-body text-left">
            <ClipboardCopy size={12} />复制到剪贴板
          </button>
        </div>
      )}
    </div>
  );
}

// P1.2 会话头 ⋮:导出 / Checkpoint 收纳于此(点击原位展开原按钮组,再点外部/Esc 收起,
// 与面板坞同一交互)。按钮组件原样复用(各自的下拉/portal 弹层逻辑不动),零功能删除。
function SessionHeaderMore({ children, forceOpenSignal = 0 }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  // 空手双击 Esc 要弹 Checkpoint 时间线,而它就在本组下 —— 收起时组件根本没挂载。
  // 先把这一组展开,让 CheckpointButton 挂上去自己弹(见其 openSignal)。
  useEffect(() => { if (forceOpenSignal) setOpen(true); }, [forceOpenSignal]);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => {
      if (wrapRef.current?.contains(e.target)) return;
      // Checkpoint 的弹层是 body portal(不在 wrap 内):点它不能收起本组,否则按钮先卸载、
      // 弹层随之消失,mousedown→click 之间条目点击直接失效。
      if (e.target?.closest?.('.glass-popover')) return;
      // r151c:接收设置弹出的确认框(body 上单独挂的根)同理:点它不收起本组,确认后菜单里直接看到新值
      if (e.target?.closest?.('[data-cgui-confirm]')) return;
      setOpen(false);
    };
    // R1:window 捕获(同 ThemeToggle,详见那里注释);stopPropagation 仍挡住会话级停止监听。
    // r151c:组内的接收设置会弹确认框(document 冒泡阶段听 Esc)—— 确认框开着时这次 Esc 归它,本组不抢。
    const onEsc = (e) => { if (e.key === 'Escape' && !document.querySelector('[data-cgui-confirm]')) { e.stopPropagation(); setOpen(false); } };
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('keydown', onEsc, true);
    return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onEsc, true); };
  }, [open]);
  return (
    <span ref={wrapRef} data-cgui="session-menu" data-tour="session-menu" className="inline-flex items-center gap-1">
      {open && <span className="cgui-dock-rail inline-flex items-center gap-1 rounded-panel cg-bg-hover px-1 py-0.5">{children}</span>}
      <button
        onClick={() => setOpen((v) => !v)}
        title="更多会话操作（导出 Markdown / Checkpoint 时间线）"
        className={`w-7 h-7 rounded-control inline-flex items-center justify-center shrink-0 transition-colors ${open ? 'bg-accent-subtle text-accent' : 'text-ink-muted hover:text-ink cg-hover'}`}
      >
        <MoreHorizontal size={14} />
      </button>
    </span>
  );
}

// ─── r303 / r306 会话头「制品」入口按钮与制品数角标 ───────────────────────
// 独立组件隔离角标刷新重渲染，避免牵动 SessionDetail；仅按会话切换及完成事件
// 轻量拉取会话制品总数，零高频轮询。
const SessionArtifactsButton = React.memo(function SessionArtifactsButton({
  sessionId,
  projectHash,
  tabIndex = 0,
  isStreaming = false,
  compact = false,
}) {
  const [coreCount, setCoreCount] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const prevStreamingRef = useRef(isStreaming);

  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming && sessionId && projectHash) {
      setRefreshTick((n) => n + 1);
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming, sessionId, projectHash]);

  useEffect(() => {
    if (!sessionId || !projectHash || !isSessionUuid(sessionId)) return undefined;
    let timer = null;
    const schedule = (delay = 400) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setRefreshTick((n) => n + 1), delay);
    };
    const onSessionsChanged = (e) => {
      const p = e?.detail?.path;
      const ph = e?.detail?.projectHash;
      if (typeof p === 'string' && p && !p.includes(sessionId)) return;
      if (ph && ph !== projectHash) return;
      schedule(350);
    };
    const onChatDone = () => schedule(300);
    const onWsReconnected = () => schedule(200);
    window.addEventListener('cgui:sessions-changed', onSessionsChanged);
    window.addEventListener('cgui:chat-done', onChatDone);
    window.addEventListener('cgui:ws-reconnected', onWsReconnected);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('cgui:sessions-changed', onSessionsChanged);
      window.removeEventListener('cgui:chat-done', onChatDone);
      window.removeEventListener('cgui:ws-reconnected', onWsReconnected);
    };
  }, [sessionId, projectHash]);

  useEffect(() => {
    if (!sessionId || !projectHash || !isSessionUuid(sessionId)) {
      setCoreCount(0);
      return undefined;
    }
    const ctrl = new AbortController();
    fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/artifacts?projectHash=${encodeURIComponent(projectHash)}`,
      { signal: ctrl.signal },
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (ctrl.signal.aborted) return;
        const n = typeof data?.totalCount === 'number'
          ? data.totalCount
          : (Array.isArray(data?.artifacts) ? data.artifacts.length : 0);
        setCoreCount(Math.max(0, n));
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [sessionId, projectHash, refreshTick]);

  const handleClick = useCallback(() => {
    const st = useStore.getState();
    const wasFocused = (st.activeTabIndex || 0) === tabIndex;
    if (!wasFocused) {
      st.setActiveTabIndex(tabIndex);
    }
    window.dispatchEvent(new CustomEvent('cgui:open-panel', {
      detail: wasFocused
        ? { id: 'artifacts', panel: 'artifacts', toggle: true }
        : { id: 'artifacts', panel: 'artifacts', forceOpen: true },
    }));
  }, [tabIndex]);

  const badgeText = coreCount > 99 ? '99+' : (coreCount > 0 ? String(coreCount) : '');

  return (
    <button
      type="button"
      data-testid="session-artifacts-btn"
      data-artifact-count={String(coreCount)}
      onClick={handleClick}
      title={coreCount > 0 ? `会话产物（${coreCount} 项核心产物）` : '打开会话产物抽屉（Artifacts）'}
      aria-label={coreCount > 0 ? `会话产物，共 ${coreCount} 项核心产物` : '会话产物'}
      className={compact
        ? 'ml-auto inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[0.75rem] font-body text-ink-muted hover:text-ink cg-hover transition-colors shrink-0'
        : 'inline-flex items-center gap-1 h-7 px-2 rounded-control text-[0.75rem] font-body text-ink-muted hover:text-ink cg-hover transition-colors shrink-0'}
    >
      <Layers size={compact ? 11 : 13} className="shrink-0" />
      <span>产物</span>
      {badgeText && (
        <span className="min-w-[16px] h-[15px] px-1 rounded-full bg-accent-subtle text-accent text-[0.6875rem] font-mono font-medium leading-none inline-flex items-center justify-center tabular-nums">
          {badgeText}
        </span>
      )}
    </button>
  );
});

// ─── r11-⑤ 官方兼容体检与清理(居中模态卡)─────────────────────────
// 三态反馈全显式(⑤主诉根治,不再静默):
//   · 会话运行中(POST 409)→ 明确提示「先停止再清理」;
//   · 已清理(200 changed)→ 报告数字 + 提示重发,并发 toast;
//   · 历史已干净(dry-run 零命中 / 200 !changed)→ 明说「历史已干净」。
// 打开即跑只读体检(GET dry-run,不写盘,运行中也可查),数字写回 repairHints(localStorage
// LRU 持久)。布局红线:.glass-popover + flex 列三段(头/正文滚动/底部操作 shrink-0),
// 不用 sticky footer(带 transform 的模态里 sticky 会哑 —— memory 红线);不用 window.confirm
// (Tauri 禁用;本卡无需确认,清理端点自动备份可回退)。
function RepairCompatModal({ sessionId, projectHash, onClose, onHint, onCleaned, onNotice }) {
  const [check, setCheck] = useState({ phase: 'checking' });
  const [repair, setRepair] = useState(null); // null | {phase:'running'} | classifyRepairOutcome 输出
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const r = await fetch(`/api/sessions/${sessionId}/repair-official-compat${projectHash ? `?projectHash=${encodeURIComponent(projectHash)}` : ''}`);
        const d = await r.json().catch(() => ({}));
        if (dead) return;
        const out = classifyCheckOutcome(r.status, d);
        setCheck({ phase: 'done', ...out });
        if (out.kind === 'found') onHint?.(sessionId, out.report);
      } catch (e) {
        if (!dead) setCheck({ phase: 'done', kind: 'error', text: `体检失败：${e.message}` });
      }
    })();
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);
  const runRepair = async () => {
    setRepair({ phase: 'running' });
    let out;
    try {
      // R25:清理同样走两步流(预览算具体兼容变换,提交才落盘)。
      markSessionSelfWrite(sessionId);
      const res = await runHistoryOp(sessionId, 'repair-official-compat', { projectHash: projectHash || '' });
      markSessionSelfWrite(sessionId);
      out = res.ok
        ? classifyRepairOutcome(200, res.data)
        : classifyRepairOutcome(res.status, { error: res.error, code: res.code });
    } catch (e) {
      out = { kind: 'error', text: `清理失败：${e.message}` };
    }
    setRepair(out);
    if (out.kind === 'cleaned') {
      onCleaned?.(sessionId, projectHash);
      onNotice?.({ text: out.text });
    } else if (out.kind === 'clean') {
      onCleaned?.(sessionId, projectHash);
    }
  };
  const rep = check.report;
  const body = check.phase === 'checking' ? (
    <div className="flex items-center gap-2 text-ink-muted"><Loader2 size={13} className="animate-spin shrink-0" />正在体检会话历史…</div>
  ) : repair?.phase === 'running' ? (
    <div className="flex items-center gap-2 text-ink-muted"><Loader2 size={13} className="animate-spin shrink-0" />清理中…（已自动备份原文件）</div>
  ) : repair ? (
    repair.kind === 'cleaned' ? (
      <div className="flex items-start gap-2 text-emerald-600"><CheckCircle2 size={14} className="shrink-0 mt-0.5" /><span>{repair.text}</span></div>
    ) : repair.kind === 'running' ? (
      <div className="text-amber-600">{repair.text}</div>
    ) : repair.kind === 'clean' ? (
      <div className="flex items-start gap-2 text-emerald-600"><CheckCircle2 size={14} className="shrink-0 mt-0.5" /><span>{repair.text}</span></div>
    ) : (
      <div className="text-error">{repair.text}</div>
    )
  ) : check.kind === 'error' ? (
    <div className="text-error">{check.text}</div>
  ) : check.kind === 'clean' ? (
    <div className="flex items-start gap-2 text-emerald-600"><CheckCircle2 size={14} className="shrink-0 mt-0.5" /><span>历史已干净，没有官方 API 不接受的空内容块。</span></div>
  ) : (
    <div>
      <div className="mb-1.5">检测到历史含官方 API 不接受的空内容块：</div>
      <ul className="text-[0.8125rem] text-ink-muted font-mono space-y-0.5 list-disc pl-4">
        <li>空 text 块 {rep?.emptyText || 0} 处</li>
        <li>空 thinking 块 {rep?.emptyThinking || 0} 处</li>
        <li>需删除整行 {rep?.droppedLines || 0} 行（引用自动接骨）</li>
      </ul>
      <div className="mt-2 text-[0.75rem] text-ink-faint">清理只删空块 / 空行，不改写任何正文；执行前自动备份原文件（.bak）。会话正在运行时须先停止。</div>
    </div>
  );
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 backdrop-blur-soft animate-fade-in" onClick={onClose}>
      <div
        className="glass-popover w-[440px] max-w-[calc(var(--app-w,100vw)-1.5rem)] max-h-[min(70vh,calc(var(--app-h,100dvh)-2rem))] flex flex-col py-1 animate-glass-rise"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-2.5 text-[0.75rem] text-ink-faint uppercase tracking-wider font-body flex items-center justify-between border-b border-canvas-deep shrink-0">
          <span className="flex items-center gap-1.5"><Activity size={12} />官方兼容体检与清理</span>
          <button onClick={onClose} className="p-1 hover:bg-canvas-warm rounded"><X size={12} /></button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 text-[0.8125rem] text-ink-soft font-body leading-relaxed">
          {body}
        </div>
        <div className="border-t border-canvas-deep px-4 py-2.5 shrink-0 flex items-center justify-end gap-2">
          <button onClick={onClose} className="px-3 py-1.5 rounded-lg text-[0.8125rem] text-ink-muted hover:bg-canvas-warm font-body transition-colors">关闭</button>
          {check.phase === 'done' && check.kind === 'found' && repair?.kind !== 'cleaned' && repair?.kind !== 'clean' && (
            <button
              disabled={repair?.phase === 'running'}
              onClick={runRepair}
              className="btn-accent px-3 py-1.5 text-[0.8125rem] font-body disabled:opacity-50"
            >
              {repair?.phase === 'running' ? '清理中…' : '清理（自动备份原文件）'}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ─── Session Detail ────────────────────────────────────────────
// React.memo:props 只有 tabIndex/mobileChrome(基元,稳定)。App 级状态变化(开面板、
// 分屏数变化等)导致父组件重渲染时,同 props 直接跳过,不再 reconcile 这棵巨大的消息树
// (重会话可达 2 万+ DOM 节点)——这是"点功能按钮卡、分屏更卡"的根因。组件内部 useStore
// 订阅的数据变化仍会正常重渲染,不影响功能。

// ── 本地副本「已被落盘接管」判据 ──────────────────────────────────────────
// 对账(把已在 jsonl 里的条目对应的本地副本清掉,防同一回合画两遍)原来用
// 【类型 + 前 80 字符】当身份。同一段前缀的旧消息会把刚发出的用户气泡误判成"已落盘"
// 整条清掉,而历史那份此刻还被流式截断挡着 —— 卡片凭空消失。真机实测(0.2.378,隔离
// 实例,本地 TCP 代理真断流):同一模板提示词连发两轮,断线恢复后气泡缺席 17.6s,直到
// 回合结束才以真实 uuid 回来;把标记挪到提示词开头(前 80 字符全局唯一)则全程可见。
// 用户消息因此改用强口径:类型 +【全文】+【落盘时间不早于本地发送时刻】。
//   · 全文:本地气泡的 text 就是发出去的 prompt,落盘记录逐字相同;
//   · 时间:同机时钟,CLI 在 POST 之后才写盘,本回合那条的 timestamp 必然 ≥ 本地发送时刻;
//          再发一条一模一样的短消息(连发两条"继续")时,旧副本的时间早于新气泡 → 不误判。
// 其余类型沿用弱口径(回合再叠一层 r141 的身份判据,见下)。
// r141:回合(turn)的弱口径 `类型|前 80 字` 对不上"本地副本"——本地块间用 `\n` 拼、历史逐条
// push 后 `''` join,一回合只要有 ≥2 段文本,前 80 字必然差在拼接处。所以 turn 分支再加一层
// 三层身份(uuid 精确对账 / 正文指纹 / 时间窗内的覆盖下限,全部集中在 utils/turnIdentity.js),
// 弱口径保留作兜底;user 分支一字不动(R37 的强口径:全文 + 落盘时间,开快路径会让用户气泡凭空消失)。
const msgTextOf = (m) => (Array.isArray(m?.text) ? m.text.join('') : (m?.text || ''));
function makePersistedIndex(persisted) {
  const weak = new Set();
  const userLatest = new Map();
  const turnIdentity = makeTurnIdentityIndex(persisted);
  for (const m of persisted || []) {
    const text = msgTextOf(m);
    weak.add(`${m?.type}|${text.slice(0, 80)}`);
    if (m?.type === 'user') {
      const ts = Date.parse(m?.timestamp);
      if (Number.isFinite(ts) && !(userLatest.get(text) >= ts)) userLatest.set(text, ts);
    }
  }
  return {
    has(m) {
      const text = msgTextOf(m);
      if (m?.type !== 'user') {
        return weak.has(`${m?.type}|${text.slice(0, 80)}`) || localTurnTakenOver(m, turnIdentity);
      }
      const latest = userLatest.get(text);
      const ts = Date.parse(m?.timestamp);
      return latest !== undefined && Number.isFinite(ts) && latest >= ts;
    },
  };
}

// 逐条消息计价求和,与回复气泡同一算法:computeCostForMessage 带 usageCalls → 长上下文分档、
// 分时段模型都按每次调用自己的提示量和时刻判。金额先归一到展示口径再相加 —— 官方 CNY 报价是
// 原币种数字,不同币种的数字不能直接相加。没有价目的模型跳过。
function sumMessagesCostUsd(list, provider) {
  let total = 0;
  for (const m of list) {
    if (m.usage && (m.model || provider?.model)) {
      const c = computeCostForMessage(m, provider);
      if (c) total += displayUsd(c.totalUsd, c.currency);
    }
  }
  return total;
}

// r223(接口 3.9.7):正在核对待核对排队条目的会话(全应用一份:分屏两格显示同一会话时只有一格发核对请求,另一格隔这么久再看)。
const reconcileLoops = new Set();
const RECONCILE_LOOP_GAP_MS = 5000;

const SessionDetail = React.memo(function SessionDetail({ tabIndex = 0, mobileChrome = false, isHidden = false }) {
  const topbarSlotEl = useContext(TopbarSessionSlotContext);
  const showChatAvatar = useStore((s) => s.showChatAvatar);
  // Split-mode tab routing: when tabIndex===1 we render the SECOND pane and
  // read from secondary{Session,Messages} + write back via setSecondarySession
  // / setSecondaryMessages. tabIndex===0 keeps the legacy globals untouched
  // so single-pane behavior is identical. EVERY downstream selectedSession
  // reference reads the local alias below, so the rest of this 700-line
  // component is unchanged.
  // r148 P1:只订阅用到的两个字段。原来这里不带选择器(= 订阅整个 state),store 里任何一次写入
  // (包括每 1.5 秒一次的运行状态轮询)都会让这个五千多行的组件连同输入框整体重跑一遍。
  const selectedProject = useStore((s) => s.selectedProject);
  const loading = useStore((s) => s.loading);
  // Pane routing generalized to N panes (0..5). Each SessionDetail reads/writes
  // its own slot in paneSessions/paneMessages. setPaneSession/setPaneMessages
  // keep the legacy selectedSession/messages (pane 0) + secondary* (pane 1)
  // mirrors in sync, so the rest of this component is unchanged.
  const paneSessions = useStore((s) => s.paneSessions);
  const paneMessages = useStore((s) => s.paneMessages);
  const paneMessagesSid = useStore((s) => s.paneMessagesSid);
  const selectedSession = (paneSessions && paneSessions[tabIndex]) || null;
  const sessionWorkspaceRoot = useStore((s) => {
    const sess = (s.paneSessions && s.paneSessions[tabIndex]) || null;
    if (!sess) {
      return s.selectedProject && s.selectedProject.exists !== false ? (s.selectedProject.path || '') : '';
    }
    const proj = (s.projects || []).find((p) => p.hash === sess.projectHash);
    if (proj && (!proj.path || proj.exists === false)) return '';
    return sess.projectPath || proj?.path || '';
  });
  const paneChatWorkspaceValue = useMemo(
    () => ({ workspaceRoot: sessionWorkspaceRoot, baseDir: '' }),
    [sessionWorkspaceRoot],
  );
  const paneId = useStore((s) => s.paneIds?.[tabIndex] || `pane-${tabIndex}`);
  // R13:本窗格当前 owner 绑定代际 —— 与窗格根上的 data-generation 同源,发布在流动内容
  // 容器上(合同:窗格给 pane-id/owner-key,流动内容容器给 generation/run-id)。
  const paneGeneration = useStore((s) => s.paneGenerations?.[tabIndex] || null);
  // 空窗格时 paneMessages[tabIndex] 为 undefined,`|| []` 每次渲染造新数组 → 进下方多个
  // useMemo/useEffect deps 致每帧重跑。复用模块级冻结空数组保持引用稳定。
  // 串扰窗口1守卫(主诉根因):切会话只换 paneSessions,paneMessages 要等 fetch 异步
  // 回来才被覆盖 —— 这几十~几百 ms 里旧会话的历史会以新会话名义渲染(代办/计划/费用/
  // 模型徽章全部派生自 messages,一处守卫全治)。渲染期同步判归属,不属于当前会话就当
  // 空数组(模块级 EMPTY_ARRAY,引用稳定,防 zustand 新引用白屏 #185)。
  const messagesOwned = paneMessagesOwned(paneMessagesSid && paneMessagesSid[tabIndex], selectedSession?.sessionId);
  const messages = messagesOwned ? ((paneMessages && paneMessages[tabIndex]) || EMPTY_ARRAY) : EMPTY_ARRAY;
  // 本会话的队列/pin/owner key(草稿用 draft-<hash>-<draftId>,r26-B5)。必须在所有引用它的 effect 之前声明,
  // 否则 effect 依赖数组在渲染期先求值会命中 TDZ(Cannot access before initialization)。
  const sessionQueueKey = queueKeyFor(selectedSession);
  // r148 P1:本会话的标题改成订阅。原来在渲染时直接读 store(下面子代理视图的「母会话」标题、导出按钮的文件名),
  // 标题变了它自己不会重渲染,全靠上面那个整库订阅顺带刷新;整库订阅去掉后必须自己订。
  // 选择器返回字符串(基元),值没变不触发重渲染。
  // r194:按编号取已加载列表里最新的那一项解析(selectedSession 可能只有编号或是旧快照),列表刷新后跟着变。
  const sessionTitle = useStore((s) => resolveLatestSessionTitle(s, selectedSession));
  // /goal 当前是否还挂着:取历史里【最后一条】goal 记录。达成与手动清除都写 met:true
  // (CLI 的写入函数只有这一种表达)。用户需求:目标条要像计划卡一样常驻输入框上方,
  // 不能只在消息流里出现、一滚动就消失。因此这里取最后一条 goal 作为常驻条数据,
  // 即使 met:true(达成/清除)也保留最近状态,由 GoalBar 组件按 met/sentinel 显示
  // “目标进行中 / 目标已达成 / 目标已清除”。
  // 清除规则 = 纯派生,没有任何需要手动置空的时机:
  //   · 切会话 / 切窗格 → messages 是 per-pane 的另一份 → 天然按 sid 隔离;
  //   · 回合结束刷新历史 → 新记录追加在末尾,状态跟着最后一条走。
  // 唯一数据源是历史(messages),不掺流式的 chatMessages:两个来源就有"谁更晚"的判定,
  // 那才是残留徽章的由来。代价是"设目标的那一回合内"徽章还没亮 —— 该回合的续跑证据
  // 由消息流里的 Stop hook feedback 提示行承担,下一回合起徽章接手。
  const activeGoal = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.type === 'goal') return messages[i];
    }
    return null;
  }, [messages]);
  // r31-goal-optimistic:发送侧乐观显示 —— 堵住「设 /goal 那一回合内常驻条不亮」的时序洞。
  // 数据源仍以历史(上方 activeGoal)为准,但 /goal 真正发出后先用乐观态立即亮条,等历史里的
  // goal 记录(同 condition,met:false)到达再切回历史驱动并清乐观态。per-pane:本组件实例天然
  // 分屏隔离(key=permKey 挂 GoalBar);切会话即清乐观态,不跨会话泄漏。达成/判定的 reason
  // 更新一律走历史,乐观态里不造(只带 condition)。
  const [optimisticGoalState, setOptimisticGoalState] = useState(null);
  const optimisticGoal = optimisticGoalForOwner(optimisticGoalState, sessionQueueKey);
  // 历史里是否已出现本目标的生效记录(同 condition 且 met:false)。一旦到达,历史即权威。
  const optimisticLanded = useMemo(() => (
    !!optimisticGoal
    && messages.some((m) => m?.type === 'goal' && m.condition === optimisticGoal.condition && !m.met)
  ), [messages, optimisticGoal]);
  // 显示值:乐观态未落榜时用乐观(补上"设目标回合"的空窗);历史已到达但 activeGoal
  // 仍为空(流式期间历史尚未被本窗格持有/刷新)时也继续用乐观,避免目标条中途消失。
  const effectiveGoal = (optimisticGoal && (!optimisticLanded || !activeGoal)) ? optimisticGoal : activeGoal;
  // 历史到达 → 切回历史驱动,乐观态作废(纯清理,显示值上面已按 optimisticLanded 切换)。
  useEffect(() => {
    if (optimisticGoal
      && messages.some((m) => m?.type === 'goal' && m.condition === optimisticGoal.condition && !m.met)) {
      setOptimisticGoalState(null);
    }
  }, [messages, optimisticGoal]);
  // 切会话时渲染期 owner 门已同步挡住旧目标；effect 只回收确属旧 owner 的状态。
  // draft→real 的 init 会在 pane 换绑同一批更新里先迁 owner，不能被这里误清而闪失。
  useEffect(() => {
    setOptimisticGoalState((prev) => (
      prev && prev.ownerKey !== sessionQueueKey ? null : prev
    ));
  }, [sessionQueueKey]);
  // C2:用于把 AutoCompactBanner 限定在「当前聚焦的 pane」——分屏下非聚焦 pane 不应
  // 在你没看着时静默 /compact 改写历史。单窗格时 activeTabIndex 恒为 0 = 本 pane。
  const paneIsActive = useStore((s) => s.activeTabIndex) === tabIndex;
  // r11-②:Home 显隐判定用(primitive selector,引用稳定)。
  const projectCount = useStore((s) => (s.projects || EMPTY_ARRAY).length);
  const paneCount = useStore((s) => s.paneCount);
  // 交互工具(AskUserQuestion/授权/计划审查)挂起时,徽章旁给"等待你回应"提示。
  // 实测(opus 调研):挂起前该次调用的 usage 已全部送达、徽章数据没漏;静止是因为
  // 你的答案要到模型下一次 API 调用的 message_start 才计入 —— 提示替代静止的误解。
  // 严格按本 pane 会话 id 门控(per-pane 纪律),布尔原始值选择器引用稳定。
  const _pendingSid = (paneSessions && paneSessions[tabIndex])?.sessionId || null;
  // 归属口径对齐 PermissionPrompt(:640-668):卡片显示了 btw 就必须让路,否则展开态 z-46
  // 盖住居中授权/计划卡右对齐的提交按钮、吃掉点击(#3 回归根因)。故认领两类请求:
  //  ① p.sessionId 命中本窗格会话;② 无 sessionId 的孤儿请求(draft 首个工具调用 / plan
  // 回合 CLI 尚未回 id)——孤儿只算在活动窗格,免得 A 窗格的挂起把 B 的浮窗一并收起。
  const hasPendingInteraction = useStore((s) =>
    s.pendingPermissions.some((p) =>
      (p.sessionId && p.sessionId === _pendingSid) || (!p.sessionId && paneIsActive)));
  // r313:弹出权限确认卡时自动清除长 Hook 心跳提示(用户此刻在等确认,不再显示钩子执行中)。
  useEffect(() => {
    if (hasPendingInteraction) {
      setLiveStatus((prev) => (prev?.kind === 'hook_heartbeat' ? null : prev));
    }
  }, [hasPendingInteraction]);
  // 窗内检索(Cmd/Ctrl+F)开关 —— 仅当前聚焦 pane 响应。
  const [searchOpen, setSearchOpen] = useState(false);
  useEffect(() => {
    if (!paneIsActive) return;
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        // 搜索期暂停挂载裁剪 = 全量挂载(视口上方会补回一大批行)→ 先记下变化前的高度。
        captureMountBeforeRef.current?.();
        setSearchOpen(true);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // 分屏下选中窗格按 Delete/Backspace = 从分屏移除该窗格(closePane 只隐藏窗格,绝不删会话/
        // 不杀进程;真删会话仍须去左侧列表手点)。守卫:①输入框/可编辑元素聚焦时放行(那是删字符)
        // ②分屏数>1 才有意义(单屏不关)。
        // Mac 笔记本的「delete」键就是 Backspace(无独立 Forward Delete),故两键都收;为防误触,
        // 排除【所有可交互/可编辑控件】聚焦态(输入框/按钮/下拉/链接/富文本)——只有真正点了窗格
        // 空白(body/div 聚焦)才关窗格,避免"点过按钮后焦点在按钮/body 时误按 Backspace 静默关窗"。
        const t = e.target;
        if (t && (/^(INPUT|TEXTAREA|BUTTON|SELECT|A)$/.test(t.tagName) || t.isContentEditable)) return;
        const st = useStore.getState();
        if ((st.paneCount || 1) <= 1) return;
        e.preventDefault();
        closePaneGuarded(tabIndex); // 正在运行/等授权时先确认(见 closePaneGuarded)
      }
    };
    // 审计批C1:手机无 Cmd+F,MobileMenu「会话内检索」行派发此事件;仅活动窗格响应
    // (与 Cmd+F 同门控),桌面不受影响。
    const onOpenSearch = () => { captureMountBeforeRef.current?.(); setSearchOpen(true); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('cgui:open-search', onOpenSearch);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('cgui:open-search', onOpenSearch);
    };
  }, [paneIsActive, tabIndex]);
  // r146 R5:"本窗格此刻在第几格"一律按稳定窗格 id 现查,不吃闭包里的位置号。关掉左边窗格时
  // 右边窗格的组件实例保留(key = paneId)、位置号减 1(closePane 的 splice),而进行中的发送、
  // 只按会话 id 重建的常驻 effect 握的是旧闭包 —— 位置号从闭包取,就会读写到别的格(排队不发、
  // 转后台回复不上屏、重连不补拉、新会话首条 init 认不出发起窗格)。下面五个函数是本窗格读写
  // store 的唯一入口,全部改走 paneIndexNow(),依赖随之稳定;窗格已不在(被关 / 单格换新 id)
  // 时返回 -1:读到 null、写入一律不做。
  const paneIdRef = useRef(paneId);
  paneIdRef.current = paneId;
  const paneIndexNow = useCallback(() => (useStore.getState().paneIds || []).indexOf(paneIdRef.current), []);
  const setSelectedSession = useCallback((s) => {
    const i = paneIndexNow();
    if (i >= 0) useStore.getState().setPaneSession(i, s);
  }, [paneIndexNow]);
  const setLocalMessages = useCallback((msgs) => {
    const st = useStore.getState();
    const i = paneIndexNow();
    if (i < 0) return;
    // 归属 = 写入时刻本 pane 的会话(回滚裁剪/工具重做等都是对当前显示内容的改写)。
    st.setPaneMessages(i, Array.isArray(msgs) ? msgs : [], st.paneSessions[i]?.sessionId || null);
  }, [paneIndexNow]);
  const getLocalMessages = useCallback(() => {
    const i = paneIndexNow();
    return (i >= 0 && useStore.getState().paneMessages[i]) || [];
  }, [paneIndexNow]);
  // Latest session for the local tab — used inside async callbacks where
  // closure'd `selectedSession` would be stale.
  const getLocalSession = useCallback(() => {
    const i = paneIndexNow();
    return (i >= 0 && useStore.getState().paneSessions[i]) || null;
  }, [paneIndexNow]);
  // Tab-aware fetchMessages wrapper: forwards the pane's CURRENT index so the
  // store writes into the correct messages slot.
  const fetchMessagesForTab = useCallback((sid, ph, opts = {}) => {
    const i = paneIndexNow();
    if (i < 0) return Promise.resolve();
    return useStore.getState().fetchMessages(sid, ph, { ...opts, tab: i });
  }, [paneIndexNow]);
  // r146:异步落地前的统一复查 —— 本窗格此刻显示的会话是不是 ownerKey(发起时的会话键)。
  // 也接受 altKey(draft 发起、init 升级出的真 sid:升级后窗格键已是真 sid)。
  const paneStillOn = useCallback((ownerKey, altKey = null) => {
    const s = getLocalSession();
    if (!s || !ownerKey) return false;   // 窗格已空 / 已不在:一律当"已换走"
    const k = queueKeyFor(s);
    return k === ownerKey || (!!altKey && k === altKey);
  }, [getLocalSession]);
  // r223:窗格排空(流收尾、共用轮询、交付器回 no-active-turn 后的立即检查)弹队首之前的两道检查(已交付条目归命令行,
  // shiftMessage 经 firstDrainableIndex 本就不发):①这个会话「排队回合在跑」(命令行自己开始的那一轮还没结束)→ 不发,等轮询看到
  // 进程空闲时清掉标记再排空;②队首是核对后放回的本地待发条目(带 fromReconcile)→ 先按接口 3.9.7 再核一次,核出可发才弹出。
  // stillOk 在等待之后复查发起时的条件。返回弹出的条目,没有可发的返回 null。
  const shiftForDrain = useCallback(async (drainKey, stillOk = () => true) => {
    const st = useStore.getState();
    if (st.queuedTurnRunning[drainKey]) return null;
    const list = st.messageQueue[drainKey] || [];
    const head = list[firstDrainableIndex(list)];
    if (head?.fromReconcile) {
      const verdict = await st.recheckFromReconcile(drainKey, head.queueId, { cwd: chatCwdFor(getLocalSession(), useStore.getState().selectedProject) });
      if (verdict !== 'go' || !stillOk()) return null;
      const again = useStore.getState().messageQueue[drainKey] || [];
      if (again[firstDrainableIndex(again)]?.queueId !== head.queueId) return null;
    }
    return useStore.getState().shiftMessage(drainKey);
  }, [getLocalSession]);
  // Subscribe to these EARLY (before any conditional return) so React's hook
  // order stays stable. After a session-load transition we'd otherwise add a
  // hook below the early return → React #310 → blank page.
  const currentProvider = useStore((s) => s.currentProvider);
  const currentProviderName = useStore((s) => s.providerName);
  // r319: 多宿主聚焦冲突计数、外部并发写入检测与跨 Provider/账号续接提醒态
  const [sessionPeerCount, setSessionPeerCount] = useState(1);
  const [peerConflictDismissed, setPeerConflictDismissed] = useState(false);
  const [externalWriteDetected, setExternalWriteDetected] = useState(false);
  const [providerNoticeTick, setProviderNoticeTick] = useState(0);
  const markSelfWrite = useCallback((explicitSid = null) => {
    const sid = (typeof explicitSid === 'string' && explicitSid) || getLocalSession()?.sessionId || null;
    if (sid) markSessionSelfWrite(sid);
  }, [getLocalSession]);
  const recordSessionProviderNow = useCallback((targetSid) => {
    if (typeof targetSid !== 'string' || !targetSid) return;
    const st = useStore.getState();
    const fp = st.currentProvider?.providerFp;
    if (!fp) return;
    const label = resolveProviderNoticeLabel(st.currentProvider, st.providerName);
    writeSessionProviderRecord(targetSid, { fp, label });
    setProviderNoticeTick((n) => n + 1);
  }, []);
  const currentProviderInfo = useMemo(() => {
    if (!currentProvider || !currentProvider.providerFp) return null;
    return {
      providerFp: currentProvider.providerFp,
      providerHint: currentProvider.providerHint || 'anthropic',
      baseUrl: currentProvider.baseUrl || '',
      protocol: currentProvider.protocol || 'anthropic',
      label: resolveProviderNoticeLabel(currentProvider, currentProviderName),
    };
  }, [currentProvider, currentProviderName]);
  useEffect(() => {
    if (!currentProvider?.providerFp) {
      void useStore.getState().fetchProvider();
    }
  }, [currentProvider?.providerFp]);
  const rawSessionModel = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]?.model;
      if (typeof m === 'string' && m && !m.startsWith('<')) return m;
    }
    const fallback = selectedSession?.model;
    return (typeof fallback === 'string' && fallback && !fallback.startsWith('<')) ? fallback : null;
  }, [messages, selectedSession?.model]);
  const providerMismatch = useMemo(() => {
    const sid = selectedSession?.sessionId;
    if (!sid || selectedSession?.draft || !messagesOwned) return { mismatch: false };
    const recorded = readSessionProviderRecord(sid);
    const dismissedFp = readDismissedProviderFp(sid);
    return detectProviderMismatch({
      hasHistory: messages.length > 0,
      currentProvider: currentProviderInfo,
      recordedSessionProvider: recorded,
      sessionModel: rawSessionModel,
      dismissedFp,
    });
  }, [selectedSession?.sessionId, selectedSession?.draft, messagesOwned, messages.length, currentProviderInfo, rawSessionModel, providerNoticeTick]);
  // r319: 切换会话时重置冲突态并订阅服务端推送的 session-peers 计数
  useEffect(() => {
    const sid = selectedSession?.sessionId;
    setSessionPeerCount(sid && !selectedSession?.draft ? getSessionPeerCount(sid) : 1);
    setPeerConflictDismissed(false);
    setExternalWriteDetected(false);
    if (!sid || selectedSession?.draft) return undefined;
    const onPeers = (e) => {
      const detail = e?.detail;
      if (!detail || detail.sessionId !== sid) return;
      const nextPeers = Number(detail.peers) || 1;
      setSessionPeerCount(nextPeers);
      if (nextPeers <= 1) setPeerConflictDismissed(false);
    };
    window.addEventListener('cgui:session-peers', onPeers);
    return () => window.removeEventListener('cgui:session-peers', onPeers);
  }, [selectedSession?.sessionId, selectedSession?.draft]);
  // r319: 打开与当前 Provider 一致的已有会话时，若本地尚无记录则自动建档当前指纹。
  // 必须在不传 dismissedFp 的前提下复核无原始不匹配，且当前指纹未被主动忽略，
  // 防止未建档旧会话点「忽略」后被错误覆盖写成本端不匹配指纹。
  useEffect(() => {
    const sid = selectedSession?.sessionId;
    if (!sid || selectedSession?.draft || !messagesOwned || messages.length === 0 || !currentProviderInfo?.providerFp) return;
    if (readSessionProviderRecord(sid)) return;
    if (readDismissedProviderFp(sid) === currentProviderInfo.providerFp) return;
    const rawMismatch = detectProviderMismatch({
      hasHistory: true,
      currentProvider: currentProviderInfo,
      recordedSessionProvider: null,
      sessionModel: rawSessionModel,
    });
    if (rawMismatch.mismatch) return;
    writeSessionProviderRecord(sid, { fp: currentProviderInfo.providerFp, label: currentProviderInfo.label });
    setProviderNoticeTick((n) => n + 1);
  }, [selectedSession?.sessionId, selectedSession?.draft, messagesOwned, messages.length, currentProviderInfo, rawSessionModel]);
  // 整会话用量聚合(服务端随 /messages 端点算好,keyed by sessionId)。取到则顶部
  // 用量条不再对全量历史消息逐帧 reduce。map 里的对象引用稳定,null 兜底不造新引用。
  const serverUsageTotals = useStore((s) => (selectedSession?.sessionId && s.usageTotalsBySession[selectedSession.sessionId]) || null);
  // r151l 判官修正:整会话**全量**统计(工具调用数/曾用模型/按模型用量),同一响应到达。
  // 会话徽章、弹层、手机条必须用它,不能对已加载的 120 条窗口另算一份。
  const serverHistoryStats = useStore((s) => (selectedSession?.sessionId && s.historyStatsBySession?.[selectedSession.sessionId]) || null);
  // r151l:本窗格的历史分页账。账必须属于当前会话才可信(setPaneSession 换会话会清空)。
  const tabHistoryPaging = useStore((s) => s.historyPagingByTab?.[tabIndex] || null);
  // r207:本窗格第一次加载历史的结果。失败(且窗格里还没有这个会话的消息)时,空列表那一处显示原因与「重试」。
  const historyLoad = useStore((s) => s.historyLoadByTab?.[tabIndex] || null);
  const pagingForHere = tabHistoryPaging && tabHistoryPaging.sessionId === selectedSession?.sessionId
    ? tabHistoryPaging : null;
  const canLoadOlder = !!pagingForHere?.hasMore && !pagingForHere?.capped;
  const loadingOlder = !!pagingForHere?.loading;
  const historyCapped = !!pagingForHere?.capped;
  // #9/AZ6 子代理会话窗口:每个 pane 读自己 tab 的 viewing id(原 viewingAgentId 是
  // 全局单值 → 分屏下 A 的子代理会同时显示在 B 窗格)。per-tab 天然隔离,不再按
  // sessionId 匹配。点 A 的子代理只替换 A 窗格,点 A 母会话标题(返回)恢复 A 会话。
  const viewingAgentId = useStore((s) => s.viewingAgentByTab[tabIndex] || null);
  const viewingAgent = useStore((s) => {
    const id = s.viewingAgentByTab[tabIndex];
    return id ? resolveOwnedAgent(s.activeAgents[id], selectedSession?.sessionId || null) : null;
  });
  const showAgentView = !!viewingAgentId && !!viewingAgent;
  // r325b C5: 独立打开的子代理会话面包屑（全部使用基元 selector 避免 React #185，实时追踪母会话重命名）
  const isSubagentSession = useStore((s) => Boolean(resolveSubagentBreadcrumb(s, selectedSession)));
  const subagentParentTitle = useStore((s) => resolveSubagentBreadcrumb(s, selectedSession)?.parentTitle || '');
  const returnToParentSession = useCallback(() => {
    const st = useStore.getState();
    const crumb = resolveSubagentBreadcrumb(st, selectedSession);
    if (!crumb) return;
    const target = crumb.parentSession || (crumb.parentSessionId ? {
      sessionId: crumb.parentSessionId,
      projectHash: selectedSession?.projectHash || st.selectedProject?.hash || '',
      projectPath: selectedSession?.projectPath || st.selectedProject?.path || '',
    } : null);
    if (!target || !target.sessionId) return;
    st.setPaneSession(tabIndex, target);
    if (target.projectHash) st.fetchMessages(target.sessionId, target.projectHash, { tab: tabIndex });
  }, [selectedSession, tabIndex]);

  // r325b C7: 单窗格容器宽度单一 CSSOM 通道（回调 ref 避免 loading 早退导致 ResizeObserver 漏绑，全程 0 DOM 变异）
  const [singleChatEl, setSingleChatEl] = useState(null);
  const isSingleChatPane = paneCount === 1 && !mobileChrome && !showAgentView && Boolean(selectedSession);
  useLayoutEffect(() => {
    if (!isSingleChatPane || !singleChatEl) {
      clearLiveSlots([RESIZE_SLOTS.SINGLE_CHAT_PANE_W]);
      return undefined;
    }
    const el = singleChatEl;
    let lastW = 0;
    const syncPaneW = () => {
      // r340: 拖拽期间跳过 --cgui-pane-w 写入，避免拖 1px 引发长会话二次全树重排；松手由 cgui:resize-end 一次性同步。
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const w = Math.round(el.clientWidth || 0);
      if (w > 0 && w !== lastW) {
        lastW = w;
        setPersistentLiveRule(RESIZE_SLOTS.SINGLE_CHAT_PANE_W, '--cgui-pane-w', `${w}px`);
      }
    };
    syncPaneW();
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncPaneW);
      ro.observe(el);
    }
    window.addEventListener('resize', syncPaneW);
    window.addEventListener('cgui:resize-end', syncPaneW);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncPaneW);
      window.removeEventListener('cgui:resize-end', syncPaneW);
      clearLiveSlots([RESIZE_SLOTS.SINGLE_CHAT_PANE_W]);
    };
  }, [isSingleChatPane, singleChatEl]);
  // 模型解析优先级(#8 修复模型总回退到默认):
  //   1. 本会话显式 pin(modelBySession[key]) —— 用户主动切的,最权威
  //   2. 本会话历史里最近一条带 model 的消息 —— 让会话"记住"自己用过的模型,
  //      避免全局 currentModel 被 WS 'model' 事件重置成 settings.json 默认(haiku)后,
  //      没 pin 的会话(含回滚后新建的)统统掉回默认
  //   3. 全局 currentModel —— 最后兜底(草稿、全新会话)
  const pinnedModel = useStore((s) => {
    const k = queueKeyFor(selectedSession);
    return s.modelBySession[k] || null;
  });
  const globalModel = useStore((s) => s.currentModel);
  // 历史模型:优先用侧栏会话元数据里的 model(切入会话时立即可用、稳定),只有它缺失
  // 时才扫 messages。否则 messages 异步加载前为空 → 先显示全局默认、加载后跳到历史模型,
  // 造成"切走切回模型闪变"(用户报告 #3)。selectedSession.model 在选中瞬间就有值。
  // U1/U4:provider 切换(providerEpoch)之前的历史模型不再信任 —— 否则切走 provider
  // 后,老会话徽章/发送都沿用旧 provider 的模型 id,上游报"无可用渠道/para error"。
  // 显示与发送解析保持一致(同样的 epoch 门控)。
  const providerEpoch = useStore((s) => s.providerEpoch);
  // r80(B1):官方 Anthropic 下取消 epoch 门控 —— epoch 写进 localStorage 后永不清零,
  // 切过一次 provider 就把官方下完全合法的 claude 模型也永久判死(档 H:sonnet→fable)。
  // 判定口径与 makeProviderModelGuard 的 officialAnthropic 同一来源(下面 modelGuard 复用
  // 同一个常量);声明必须在这条 useMemo 之前,写在后面就是 TDZ(渲染期即崩)。
  const guardOfficial = useStore((s) => (s.currentProvider?.providerHint || 'anthropic') === 'anthropic');
  const measuredCtx = useStore((s) => (selectedSession?.sessionId && s.ctxMeasuredBySession[selectedSession.sessionId]) || null);
  const historyModel = useMemo(() => {
    const fresh = (m) => !providerEpoch || guardOfficial || (m?.timestamp && Date.parse(m.timestamp) > providerEpoch);
    for (let i = messages.length - 1; i >= 0; i--) {
      if (!messages[i]?.model) continue;
      if (/^</.test(messages[i].model)) continue; // 跳过 <synthetic> 等伪模型 id
      return fresh(messages[i]) ? messages[i].model : null;
    }
    // 会话元数据 model 无时间戳:非官方 provider 下仅在从未切换过 provider 时可信。
    if (selectedSession?.model && (!providerEpoch || guardOfficial)) return selectedSession.model;
    return null;
  }, [selectedSession?.model, messages, providerEpoch, guardOfficial]);
  // 服务端持久化的 1M 标记兜底:重装丢 localStorage 后 pin 没了,historyModel 恢复的是
  // 不带 [1m] 的 API 模型 id → 若该会话标记过 1M 且解析结果没带后缀,补回。pin 存在且
  // 不带 [1m](用户显式关掉)时 setModelFor 的 syncContext1m 已把标记清掉,不会误补。
  const context1mFlag = useStore((s) => !!(selectedSession?.sessionId && s.context1mBySession[selectedSession.sessionId]));
  // r16-1:本组件这份解析链(pin→历史→全局)是 resolveSelectorModel 的手写强化版
  // (历史那环会扫 messages),之前完全没有"属于当前 provider"的校验 —— 于是同一个残留
  // 的旧 provider 模型,顶栏 chip 修好了、手机顶部条与上下文明细弹层仍会显示它。
  // 这里只补校验、不改解析链结构(换成 routing.js 那份会削弱历史解析)。
  // 三个 selector 取基元/数组引用,guard 用 useMemo 构造 —— 直接在 selector 里 new
  // 函数会每次返回新引用,触发 Zustand 无限重渲(项目踩过:选择器新引用→React #185)。
  const guardAvailable = useStore((s) => s.availableModels);
  const guardCustom = useStore((s) => s.customModels);
  // guardOfficial 在上面(historyModel 的 epoch 豁免要用)已声明,此处直接复用。
  const modelGuard = useMemo(
    () => ((Array.isArray(guardAvailable) && guardAvailable.length)
      ? makeProviderModelGuard({ availableModels: guardAvailable, customModels: guardCustom, officialAnthropic: guardOfficial })
      : () => true), // available 未加载(开机窗口)一律放行,避免徽章闪一下全局默认
    [guardAvailable, guardCustom, guardOfficial],
  );
  // r26-F1:兜底链每一环都过同一 modelGuard —— globalModel 原来是裸兜底,guard 拒了
  // 也照显示(当前 provider 不支持的残留模型)。guard 拒 → null,显示层落固定文案。
  const resolvedModelBase = (modelGuard(pinnedModel) ? pinnedModel : null)
    || (modelGuard(historyModel) ? historyModel : null)
    || (modelGuard(globalModel) ? globalModel : null);
  const currentModel = (context1mFlag && resolvedModelBase && !/\[1m\]/i.test(resolvedModelBase))
    ? resolvedModelBase + '[1m]' : resolvedModelBase;
  // 徽章分母:后端解析的真实窗口(与压缩联动同源;官方/无解析=null 走本地兜底表)。
  const resolvedWindow = useResolvedWindow(currentModel);
  // Desktop/CLI 1M 会话首开继承:jsonl 的 model 永远是裸 id(API 回包不带 [1m],1M 只是
  // 请求侧 beta 后缀),历史解析恢复不出 1M → 徽章分母/下一条发送都按 200K 走,爆红
  // 389k/200k(194%) 且发送真会超窗(用户实报:Desktop 用 opus 1M 跑的会话在 GUI 打开即爆红)。
  // 唯一可靠证据:单次 API 调用的 ctxUsage(input+cache_read+cache_creation)物理上不可能
  // 超过窗口,若超过名义窗口则该会话必然运行在 1M 上。仅官方 anthropic + claude 系裸模型 +
  // 无用户显式 pin(pin 裸模型 = 显式关 1m,尊重不复活)时推断;命中即走 syncContext1m
  // 落到与手动开关同一持久层(localStorage 镜像 + 服务端 prefs + WS 广播),徽章分母与
  // 发送([1m] 兜底补回,4422)自动一致。第三方([1m] 对自定义模型名无效 #68522)不推断,
  // 真超窗时徽章照实爆红(诚实警告,BG2)。上限 1_050_000 挡整轮累加的爆表脏值。
  useEffect(() => {
    const sid = selectedSession?.sessionId;
    if (!sid || pinnedModel || context1mFlag || !messages.length) return;
    const hint = currentProvider?.providerHint;
    if (hint && hint !== 'anthropic') return;
    const base = resolvedModelBase || '';
    if (/\[1m\]/i.test(base) || !/claude|opus|sonnet|haiku/i.test(base)) return;
    const nominal = nativeContextWindow(base);
    if (nominal >= 1_000_000) return;
    const over = messages.some((m) => {
      const u = m.ctxUsage; // 只认单次调用口径;m.usage 是整轮累加,200K 窗口也能合法超 200K
      const s = u ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) : 0;
      return s > nominal * 1.05 && s <= 1_050_000;
    });
    if (over) useStore.getState().syncContext1m(sid, base + '[1m]');
  }, [selectedSession?.sessionId, messages, pinnedModel, context1mFlag, resolvedModelBase, currentProvider]);
  const modelBySession = useStore((s) => s.modelBySession);
  const containerRef = useRef(null);
  // r349 M3: 仅观测无动态 padding 的外层滚区稳定包装壳 scrollShellEl，将 clientHeight 写入窗格根壳
  // --cgui-scroll-area-h 驱动向上抽屉栈硬天花板（零重渲染、物理切断 RO 震荡死循环）；
  // 使用回调 ref state 确保从 HomeView/加载态切入会话后立即完成 ResizeObserver 绑定。
  const [paneShellEl, setPaneShellEl] = useState(null);
  const [scrollShellEl, setScrollShellEl] = useState(null);
  const setMergedPaneShellRef = useCallback((el) => {
    setPaneShellEl(el);
    setSingleChatEl(el);
  }, []);
  useEffect(() => {
    if (!scrollShellEl || !paneShellEl) return undefined;
    const sync = () => {
      const h = Math.round(scrollShellEl.clientHeight || 0);
      if (h > 0) paneShellEl.style.setProperty('--cgui-scroll-area-h', `${h}px`);
    };
    sync();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', sync);
      return () => window.removeEventListener('resize', sync);
    }
    const ro = new ResizeObserver(sync);
    ro.observe(scrollShellEl);
    return () => ro.disconnect();
  }, [scrollShellEl, paneShellEl]);
  // 渐进挂载:挂载集合变化(向上补齐 / 搜索期开关 / 跳转)**之前**读一次 scrollHeight。
  // ref 化是为了让更早注册的 effect(会话内检索的 Cmd+F / cgui:open-search 监听)也能调用它。
  const mountCompRef = useRef(null);
  const captureMountBeforeRef = useRef(() => {});
  // r151l:「加载更早」前插会整批加在视口上方 —— 点之前记几何,新列表提交后按差值搬回。
  const prependCompRef = useRef(null);
  const [autoScroll, setAutoScrollState] = useState(true);
  // r169:「回到底部」显隐只在值变了才交给 React。内容 / 容器高度观察器的回调在流式输出期间几乎每帧都来,
  // 这时组件常有待处理更新,同值设置也可能让这个几千行的组件多渲染一遍。ref 记"最后一次设的值"(不是最后
  // 一次渲染的值),所以所有设置都走这一个入口 —— handleScroll、观察器、点按钮、恢复位置、发送都一样。
  const autoScrollSetRef = useRef(true);
  const setAutoScroll = useCallback((next) => { setIfChanged(autoScrollSetRef, setAutoScrollState, next); }, []);
  // AZ3:用户是否主动滚离底部(自动吸底的权威闸门)。原本吸底只看几何阈值 → 流式
  // 内容增长 + setAutoScroll 异步,导致"刚上滚就被弹回 + 边界抖动闪烁"。改用 ref
  // 意图锁(不触发渲染),带迟滞;autoScroll state 仅留给「回到底部」按钮显隐。
  const userScrolledAwayRef = useRef(false);
  // 区分"程序触发的吸底写入"与"用户手势":吸底自己写 scrollTop 会触发 scroll 事件,
  // 不打这个标记就会被 handleScroll 误判成用户滚动。
  const scrollTransactionRef = useRef(null);
  const lastScrollTopRef = useRef(0);
  // 变化【前】的可滚动上限(scrollHeight - clientHeight)。容器宽度变化后消息重排、总高
  // 改变,靠它按比例把位置搬回去(见下方 setContainerRef 里的 ResizeObserver)。
  // 在 handleScroll 里顺手刷新,零额外开销。
  const scrollMaxRef = useRef(0);
  const scrollOwnerKey = selectedSession?.sessionId ? `${paneId}:${selectedSession.sessionId}` : null;
  useLayoutEffect(() => {
    scrollTransactionRef.current = null;
    lastScrollTopRef.current = 0;
    scrollMaxRef.current = 0;
    userScrolledAwayRef.current = false;
    setAutoScroll(true);
  }, [scrollOwnerKey]);
  const [chatMessages, setChatMessages] = useState([]);
  // Mirror of chatMessages. handleSend is a useCallback whose deps don't include
  // chatMessages, so its closure lags — a /btw answer arriving via async
  // setChatMessages doesn't recreate the callback, and the next /btw would read
  // stale history (continuous-btw thread would break). Read the ref for the
  // freshest btw transcript. Updated every render below.
  const chatMessagesRef = useRef(chatMessages);
  chatMessagesRef.current = chatMessages;
  const [isStreaming, setIsStreaming] = useState(false);
  // Mirror of isStreaming in a ref. Used by handleSend's gate instead of the
  // closure'd state — closures lag one render behind, so a rapid rollback →
  // updateStreaming(false) → setTimeout(handleSend, 50) chain would see stale
  // `true` and enqueue the message instead of sending it. The ref is updated
  // synchronously alongside every setIsStreaming call.
  const streamingRef = useRef(false);
  const updateStreaming = (v) => { streamingRef.current = v; setIsStreaming(v); };
  // r270(R198-2PANE): 同页窗格活跃流令牌与注销句柄（切会话/卸载/转后台/流收尾均幂等注销）
  const paneStreamTokenRef = useRef(null);
  if (!paneStreamTokenRef.current) paneStreamTokenRef.current = Symbol('pane-stream');
  const unregPaneStreamRef = useRef(null);
  const releasePaneStreamReg = useCallback(() => {
    const fn = unregPaneStreamRef.current;
    unregPaneStreamRef.current = null;
    if (fn) fn();
  }, []);
  const [streamingText, setStreamingText] = useState('');
  const [streamingThinking, setStreamingThinking] = useState('');
  const [streamingModel, setStreamingModel] = useState(null);
  // R13:本窗格正在消费的服务端运行身份(每帧都带 runId;SSE id 行是 `runId:seq`)。
  // 发布在流动内容容器的 data-run-id 上,切走/收尾即清 —— 只描述"这一格现在看的是哪次运行"。
  const [streamRunId, setStreamRunId] = useState(null);
  // R13 连接状态提示(只描述本窗格这条流的链路,不是错误):
  //   'interrupted' 传输掉线(无 detached 通知的掐断)→「连接中断，正在恢复」
  //   'gap'         服务端明确回 stream_gap(超出保留窗)→「实时记录已截断，正在恢复历史」
  //   'takeover'    服务端回 detached(同一运行已在别处被接管)→「此运行已在另一处查看」
  // 该提示只陈述事实,不做任何自动夺回/自动重发。
  const [streamConnNotice, setStreamConnNotice] = useState(null);
  // r119:「已请求停止、本轮尚未结束」。**只描述用户的请求与本端回合是否还在**,不描述服务端
  // 收尾(那是既有 finalize 的事,口径不变)。点「停止」/按 Esc 的当场就置 true —— 不再等
  // POST /stop 回话(重负载下那个响应实测要 7.4 秒才回,界面那 7 秒里一直显示"运行中",就是
  // 用户说的"点了没反应/已经停了还显示运行中")。清掉它只有两处:本轮收尾 finally(前台流),
  // 或后台进程那条分支的停止请求回话(无本地流可等)。
  const [stopping, setStopping] = useState(false);
  const [streamingToolCalls, setStreamingToolCalls] = useState([]);
  // r307:本流期间见过的 tool_result 的 tool_use_id 列表(仅在新增未见过的 id 时更新)。
  // 刚重连时若某个工具恰好返回 tool_result、模型进入思考空窗,streamingToolCalls 尚未包含该工具 id,
  // 靠此列表维持归属核对不丢失,避免未完成回合闪现中间态用量与重做按钮。
  const [streamToolResultIds, setStreamToolResultIds] = useState(EMPTY_ARRAY);
  // 直播补齐(2026-09-13):子代理完成时服务端随事件推来的金额条目(SSE 的 subagent_usage
  // 分支与 WS 兜底各自 push 进 store)。拼成本回合的 subUsage 形状喂给直播回合字面量 —— 直播
  // 回合是本地副本,'uuid' 以 streaming/chat- 开头,历史上永远拿不到 subUsage,于是卡片
  // 上一个元素都不画,要等回合结束的历史刷新才有金额(用户实报)。渲染层一个字不用改。
  // 必须 memo:每次渲染新对象会打穿 TurnBubble 的 useMemo(流式期间每个 token 重算一遍
  // 子代理计价索引 = 历史上卡顿的老路)。store 引用只在"有子代理完成"时变。
  const liveSubUsageMap = useStore((s) => s.liveSubUsage);
  const liveSubUsageTurn = useMemo(() => liveSubUsageAgents(liveSubUsageMap), [liveSubUsageMap]);
  // Ordered blocks for in-order rendering (text → tool → text → tool → write).
  const [streamingBlocks, setStreamingBlocks] = useState([]);
  // CJ-4:本回合发起时间戳,驱动流式/connecting 的实时耗时计数(ElapsedTime)。
  const streamStartRef = useRef(null);
  // r141:本流收到过的 assistant 事件 uuid —— 判据①(uuid 精确对账)的输入,见
  // utils/turnIdentity.js。生命周期 = 一条流(或一条可继承的会话链,复位见 handleSend);
  // 跨会话残留无害:uuid 全局唯一,判据只与【本会话已渲染的 turn】比对。存数组进 state 前
  // 必须拷贝(`[...roundUuidsRef.current]`),绝不把活的 Set 塞进 chatMessages。
  const roundUuidsRef = useRef(new Set());
  // "重做此工具"进行中的 turn uuid——只控制转圈指示器的显示。截断由 turn 上的
  // _retryTrimToolId 标记负责(回退状态需一直保持),指示器在重跑流式内容出现后清掉,
  // 否则会一直转(用户报告:AI 回复完成后仍显示"正在重做")。
  const [retryActiveUuid, setRetryActiveUuid] = useState(null);
  const [compacting, setCompacting] = useState(false); // /compact 进行中 → 显示压缩动画
  // 输入预测(A):回合末 SDK 的 prompt_suggestion,按产生它的会话 key 存在 store
  // (draft 期是 draft-key,拿到真 sid 后写的是真 sid,故两个 key 都取一次)。
  // 原来存在本组件 useState:切走窗格/关分屏就随卸载丢失,回来永远看不到那条建议。
  // 选择器只返回字符串(基元),不会因新引用触发 React #185。
  const promptSuggestion = useStore((s) =>
    s.promptSuggestionBySid[selectedSession?.sessionId] || s.promptSuggestionBySid[sessionQueueKey] || '');
  // 等待状态行(G):SDK system status(auto-compact 压缩中)/api_retry(限流、5xx 自动
  // 重试)/rate_limit_event 的即时文案。{ text } —— message_start(新内容开始流)与回合
  // 收尾时清空。与 StreamingStatusLine 并存:那个描述"正在产出什么",这个描述"为什么在等"。
  const [liveStatus, setLiveStatus] = useState(null);
  // r151a:自动档审核进行中(CLI 的 system/permission_check_status)。[{ id: tool_use_id, toolName }],
  // checking 进、done / 该工具出结果 / 回合收尾 出;显示最后一条(INTERFACE Y.3.4)。
  const [auditChecking, setAuditChecking] = useState([]);
  // 流式 result 事件携带本轮真实 usage(input+cache)。直接据此即时更新上下文徽章,
  // 不必等 jsonl refetch——修复"压缩后/每轮要等几轮才更新"的延迟(#5)。切换会话时清空。
  const [liveContextUsage, setLiveContextUsage] = useState(null);
  // I4 会话隔离:流式缓冲(chatMessages/streaming*)属于"发起这次流的会话",不属于窗格。
  // 记录归属会话 key;切到别的会话时这些缓冲在渲染层隐藏(流继续在服务端跑,回来 reattach),
  // 不再串到当前查看的会话。streamOwnerKeyRef 供异步闭包读最新值。
  const [streamOwnerKey, setStreamOwnerKey] = useState(null);
  const streamOwnerKeyRef = useRef(null);
  const setStreamOwner = useCallback((k) => { streamOwnerKeyRef.current = k; setStreamOwnerKey(k); }, []);
  // BF-1:流式期间的历史截断点。CLI 边流边写 jsonl,流式中途任何历史重拉(侧栏 handleSelect
  // 切走切回 / 刷新后 rehydrate+reattach / 搜索跳转)都会把本回合的【半成品】拉进 messages,
  // 与流式气泡同屏 → 同一回合渲染两遍(用户截图:上块 jsonl 半成品带 usage,下块 Writing… 流式)。
  // 既有的本地副本去重只清 chatMessages,管不到 messages 侧。据此在渲染层把历史截断到本回合起点之前:
  //   { sinceTs }        正常发送:丢弃 timestamp ≥ 流起点的历史条目(本地已有用户气泡副本;
  //                      用户消息那一类按 makePersistedIndex 的孪生判据单独放行,见 visibleMessages)
  //   { afterLastUser }  仅剩历史分支保留(reattach 已改为 null,见 resolveStreamHistCutoff)。
  // finalize 提交整轮落盘 + 清空本地副本时同步清空,历史交还 jsonl。
  const [streamHistCutoff, setStreamHistCutoff] = useState(null);
  // reattach 双气泡根治:本次流是否 reattach(接管已在跑的进程)。为 true 时本窗格不画
  // 自己的流式气泡/Connecting 占位 —— 内容由历史卡(jsonl)单一来源负责,重放事件只当
  // 刷新触发器。口径与理由见 utils/reattach.js。
  const [reattachStream, setReattachStream] = useState(false);
  // r191:无快照重接的「尾巴」(本流完整收到、历史里还没有的正文 / 思考块),见 utils/reattachTail.js。
  // 按本窗格存;owner = 发起这条流时的会话键,渲染只在 owner 等于本窗格当前会话时画。
  const [reattachTail, setReattachTail] = useState(null);
  // r65:本流(本回合)是否观察到过任何模型产出(content_block_start / 任意
  // content_block_delta 含孤儿 / assistant 快照)。仅供 reattach 状态行区分"接管旧进程但
  // 确实还一无所有"(连接窗 → Connecting)与"内容正在流"(→ 循环动词/正文)。message_start
  // 不置位(不代表可见产出,CLI 终端此态也仍显示等待)。每次发送起点重置为 false。
  const [sawModelOutput, setSawModelOutput] = useState(false);
  const [liveTokenRate, setLiveTokenRate] = useState(null);
  const loadedSidRef = useRef(null); // I4:本窗格已加载历史的 sessionId,切会话时据此强制重载
  // 编辑重发待回滚(#4):点击「重新编辑并发送」时只回填输入框、记录目标消息,不做
  // 任何破坏性操作;真正发送时才回退,ESC 取消则原样保留。ref 供 handleSend 读取
  // (handleSend 定义早于 handleRollback,且需避免闭包读到旧值)。
  const [pendingEditRollback, setPendingEditRollbackState] = useState(null);
  const pendingEditRef = useRef(null);
  const setPendingEditRollback = useCallback((v) => { pendingEditRef.current = v; setPendingEditRollbackState(v); }, []);
  const handleRollbackRef = useRef(null);
  const activeProcRef = useRef(null);
  // R13:本 pane 最近一次认领的 pid 及其期望 owner(sid,或 draft 期的原始 draftId ——
  // 服务端 slot.draftId 就是它,不是 draft-<hash>-<id> 那种客户端队列键)。停止时只在
  // pid 仍对得上时把它当身份发给 /stop,见 handleStop。
  const activeProcOwnerRef = useRef(null);
  // 每次真正进入发送/reattach 起流前同步递增。旧 finally 的异步轮询只认自己的 token，
  // 不再等 /api/chat 返回 pid 才判断新回合是否已经开始。
  const streamTurnTokenRef = useRef(0);
  // r177:本窗格切会话的次数(切会话清理处递增,草稿升级成真会话不算)。发送开始时记下,
  // POST 返回后对比 —— 变过就说明发起之后离开过这个会话,最初那次发送让位(见 shouldYieldOrphanSend)。
  const paneSwitchCountRef = useRef(0);
  // r213:本窗格「已发出、还没拿到进程号」的那次发送的停止记号(命令行初始化期间服务端还没回应,没有进程号可停)。
  // handleSend 每次起流时换成本次的(重接流直接有进程号,置空);handleStop 没有进程号可停时把它标成「已被要求停止」,
  // 发送流程拿到进程号后据此停下这一轮。记号带发起时的流代数与切会话计数,和窗格现状对不上就不认。
  const preStartStopRef = useRef(null);
  // attach 失败计数,{ pid, count }。**必须按 pid 记**:pid 变了就是另一个进程,旧账不算。
  // 也不能靠 backgroundPid 轮询来重试 —— 它每轮 setBackgroundPid(同一个 pid 字符串)被
  // Object.is 短路,auto-reattach 的 effect 根本不会重跑,计数永远到不了 3。重试由失败
  // 分支自己排 setTimeout 驱动。声明放这里(而非 reattachedPidRef 旁)只为作用域顺序好读。
  const attachFailRef = useRef(null);
  const ATTACH_MAX_TRIES = 3;
  // 三振重试排的 setTimeout id。不清掉的话:窗格已卸载/已切走,1.5s 后定时器照样触发
  // handleSendRef → 起一条没人要的僵尸 attach。detachStream(卸载 + 切会话共用)统一清。
  const attachRetryTimerRef = useRef(null);
  // reattach 状态行的「上次更新 N 秒前」。at=历史最近一次【真的带回新内容】的时刻,
  // sig=当时最后一条消息的签名(见 utils/reattach.js histSig)。放 ref 不放 state:
  // 它每 1.5s 可能变一次,进 state 会把整个 SessionDetail(含长历史列表)拖去重渲。
  // 读取由状态行里的 LastUpdateAgo 自己每秒 tick,只重渲那一行。
  const histFreshRef = useRef({ at: 0, sig: null });
  // 稳定身份的读取器:传给状态行当 prop,不会因为 ref 内容变化触发重渲。
  const getHistFreshAt = useCallback(() => histFreshRef.current.at, []);
  // 三振横幅「重试」按钮的重连触发器。auto-reattach effect 只依赖 backgroundPid,
  // 而重试时 pid 没变 → Object.is 短路,effect 永不重跑(已知坑)。故 bump 这个 nonce
  // 并把它加进该 effect 的 deps。
  const [attachRetryNonce, setAttachRetryNonce] = useState(0);
  const abortRef = useRef(null);
  // r119 流式提交合并器的两个句柄(由 handleSend 的流闭包填,见 utils/streamCommit.js):
  //   flush  —— 点「停止」那一刻立刻把累积正文提交一次(否则"停止中"要和一帧渲染抢时序)
  //   cancel —— 卸载/切会话时丢掉挂起的那一帧,避免对已卸载组件 setState,也避免陈旧提交
  //             把收尾时刚清空的流式内容又写回界面。
  const streamCommitFlushRef = useRef(null);
  const streamCommitCancelRef = useRef(null);
  // 只做「断开本端 SSE」这一件事:abort 客户端 fetch → 服务端 req.on('close') → slot.attached=false,
  // 后续行落 earlyLines 等重连回放(detach-don't-abort,进程不死、jsonl 继续落盘)。
  // 切会话与关窗格共用,避免两条路径漂移 —— 关窗格漏 abort 正是「关掉分屏再打开该会话,
  // 历史全空、只剩后台横幅」的根因(僵尸 SSE 让服务端 slot.attached 恒 true,新窗格 attach 吃 409)。
  // 不做任何 setState:卸载路径会调它,组件此时正在拆除。
  const detachStream = useCallback(() => {
    releasePaneStreamReg();
    if (abortRef.current) { try { abortRef.current.abort(); } catch {} abortRef.current = null; }
    if (attachRetryTimerRef.current) { clearTimeout(attachRetryTimerRef.current); attachRetryTimerRef.current = null; }
    activeProcRef.current = null;
    // r119:丢掉挂起的流式提交(卸载/切会话)。收尾路径(broken 流的 finally)也会再 cancel
    // 一次,幂等;此处保证"组件已经拆了"这一刻不再有任何排队中的帧回调。
    streamCommitCancelRef.current?.();
    // r148 P4:子代理的流式增量也是合并提交的(store 里的队列)。切会话 / 卸载这一刻把它落下去 ——
    // 主回合那份是窗格级的显示缓冲所以丢弃,子代理的文字属于记录本身,不能丢。
    flushAgentDeltas();
  }, []);
  // 卸载即 detach。关窗格(closePane splice paneIds)只让本 pane 的 SessionDetail 卸载,
  // 兄弟窗格 key 稳定不受影响;abortRef 为 null 时是纯 no-op,故 StrictMode 的
  // mount→cleanup→mount 双跑无害。
  useEffect(() => detachStream, [detachStream]);
  // killedRef:本回合的 abort 是否【真杀了服务端进程】(POST /chat/:pid/stop)。用户主动停止/加速/
  // 编辑重发才置 true;后台化(backgroundify)与切会话(detach)只 abort 客户端流、进程继续跑,保持
  // false。供 finally 区分:真杀进程才把后台化子代理(taskManaged)收 stopped,否则留 working 等
  // 它自己的 task_notification(fable 复审 P1:turnAborted 不能只看 AbortError,detach 会误收)。
  const killedRef = useRef(false);
  // 最近一次【选择性】POST /stop 的响应 promise(hard 路径不设:hard 全停,没有保留项)。
  // 服务端选择性停止会保留跨回合后台子代理(keptToolUseIds),finally 的穷举收尾必须跳过它们,
  // 否则进程活着却显示"已停止"。abort() 只是排队 reject,handleStop / ⚡引导 整段同步跑完才
  // 轮到 finally,所以 finally 读得到这个 ref;读完即清,避免跨回合复用陈旧结果。
  // 响应本身是异步的(finally 早于它到达)→ 收尾挂在 promise 上,晚几毫秒,失败回落全量收尾。
  const stopKeptRef = useRef(null);
  // pid 集合:被用户主动「停止」过的 chat 进程。停止后进程要等 close 才设 exitCode
  // (SIGTERM→SIGKILL 最多 5s),这期间 /agents/active 仍报 stoppable=true → backgroundPid
  // poll 会把它误判成「后台运行中」并闪黄条,甚至触发 auto-reattach 重连。记下已停的
  // pid,poll 与 reattach 都跳过它。CQ-15:指向模块级共享集合,使分屏各 pane 互相感知停止。
  const stoppedPidsRef = useRef(stoppedChatPids);
  // r188:「回退进行中」标记(回滚 / 重做此工具从停回合到重发真正发出或放弃的这段时间,值是发起方的
  // 令牌对象 { key:发起回退的会话键 },空 = 没有)。ref 挂在窗格上,但只对键相同的会话生效(rollbackBusyFor):
  // 等待期间窗格切到别的会话时,那个会话的发送与排空不受影响。期间流收尾与后台轮询的排空不弹不发,普通发送进排队 —— 否则等停止、等裁剪的
  // 几秒里,被中止那条流的收尾会把排队消息发出去,或用户新发的一条直接起一轮,抢在裁剪与重发之前。
  // 清它的地方:resendReplacing 真正发出或放弃时;发起方没交给 resendReplacing 的所有出口(finally)。
  const [rollbackBusyRef] = useState(createRollbackBusyRef); // r196:写 .current 时同步后台排空读的回退令牌
  // 引导消息的流式切口必须在所有发送入口之前声明：队列按钮与 Cmd/Ctrl+Enter 共用。
  const steerAnchorRef = useRef({});
  // r308:本回合已被命令行在工具边界吸收(queue-lifecycle started/absorbed)出队、
  // 但回合仍在直播中的并入消息;快照与监听归 handleSend 流闭包独占,此 state 仅负责当前窗格渲染。
  // steerItemCacheRef 按小写 steerId 缓存已交付条目原文与附件(LRU 上限 64),供 WS 先于 HTTP 到达时即时命中。
  const [absorbedSteers, setAbsorbedSteers] = useState(EMPTY_ARRAY);
  const steerItemCacheRef = useRef(new Map());
  const rememberSteerCache = useCallback((uuid, entry) => {
    if (typeof uuid !== 'string' || !uuid || !entry) return;
    const key = uuid.toLowerCase();
    const map = steerItemCacheRef.current;
    map.delete(key);
    map.set(key, entry);
    while (map.size > 64) map.delete(map.keys().next().value);
  }, []);
  const streamingBlocksRef = useRef(EMPTY_ARRAY);
  useEffect(() => { streamingBlocksRef.current = streamingBlocks; }, [streamingBlocks]);
  // H 转后台:用户主动把前台回合转后台(只断本端 SSE,进程照跑)。被 abort 的
  // handleSend finally 读它跳过排队消息外发——回合还在服务端跑,此刻外发会对同一
  // jsonl 双写。finally 末尾复位。
  const backgroundedRef = useRef(false);
  // C1:本 pane 有一条流正在走 handleSend 的 finally 收尾(内含 fetch + 最多 11×200ms 的
  // 落盘等待,真实 await 窗口 ~2.4s)。窗口内 streamingRef 已是 false、服务端进程也没了,
  // poll 的排队排空分支(:4112)条件全满足会抢跑 shift 队首,finally 走到末尾又 shift 一条,
  // 后者撞 :4377 的门被重新入队到队尾 → 排队消息乱序发出。收尾期间压住 poll 排空,
  // 队列一律由 finally 逐条弹。目标场景(切走再回来)本地没有 finally 在途,不受影响。
  // 用计数而非布尔:被 abort 的流 A 的 finally 会与新起的流 B 重叠(⚡引导/reattach 场景),
  // 布尔会被 A 的收尾提前清成 false,B 自己的收尾窗口又敞开了。
  const finalizeInFlightRef = useRef(0);

  // C1/CQ-5:流式缓冲的归属门控(与消息渲染/统计同源)。原定义在早返回之后,上移到
  // currentTodos/currentPlan 之前,让代办/计划重建共用同一门控(串扰窗口2:A 正在流式
  // 建代办时切到 B,detach effect 清空前的首帧,A 的 TaskCreate 会闪进 B 的清单)。
  // CQ-5:不加 `streamOwnerKey == null ||` 子句 —— owner=null 时恒 true 会把上个会话
  // 残留的 chatMessages 显示到当前会话(串内容根因),handleSend 写用户气泡前已
  // setStreamOwner,该显示的本地缓冲 owner 必等于 sessionQueueKey。
  const liveVisible = streamOwnerKey === sessionQueueKey;
  // v0.2.192 泛化:凡带 ownerKey 的本地条目(btw 旁问、AbortError 半截回复、error turn)
  // 一律按归属门控——属于当前会话就显示、不属于就藏,与 liveVisible(流归属)解耦。
  // 无 ownerKey 的条目(流式 turn/user 回显/compact)维持 liveVisible 门控。
  // 判定在 utils/sessionFlowIdentity.js(纯函数,单测锁"迟到事件不得命中别的会话")。
  const visibleChat = useMemo(() => chatMessages.filter(
    (m) => localEntryVisible({ ownerKey: m.ownerKey, streamOwnerKey, sessionQueueKey })
  ), [chatMessages, sessionQueueKey, streamOwnerKey]);

  // Latest TodoWrite snapshot for the composer's checklist panel. TodoWrite
  // calls REPLACE the full list each time, so the newest call wins. Search
  // freshest-first: streaming blocks → chatMessages → persisted messages.
  // DECLARED HERE (above any conditional early return) so hook order stays
  // stable when selectedSession flips from null → set → null (React #310).
  const currentTodos = useMemo(() => {
    // BK-8a:输入框上方清单与气泡内清单(TurnBubble)共用同一份重建算法
    // (../utils/todos.js),消除两处口径差异。这里负责把全局所有 turn 的 toolCalls
    // 按"老→新"摊平成单数组(messages → visibleChat → streamingBlocks),交给共享
    // 函数;TurnBubble 传单 turn 的 toolCalls。算法内部:最新 TodoWrite 快照优先
    // (摊平末尾的 streaming 最新),否则回放 TaskCreate/TaskUpdate 序列。
    // 串扰窗口2:流式缓冲只在归属当前会话时计入(visibleChat/liveVisible 门控),
    // 与消息渲染同一体系 —— 否则切会话首帧 A 的 TaskCreate 闪进 B 的清单。
    const flat = [];
    for (const m of messages) { if (m?.type === 'turn' && Array.isArray(m.toolCalls)) flat.push(...m.toolCalls); }
    for (const m of visibleChat) { if (m?.type === 'turn' && Array.isArray(m.toolCalls)) flat.push(...m.toolCalls); }
    for (const b of (liveVisible ? streamingBlocks : EMPTY_ARRAY)) {
      if (b?.type === 'tool_use' && b.toolCall) flat.push(b.toolCall);
    }
    return rebuildTodosFromTaskCalls(flat);
  }, [streamingBlocks, visibleChat, messages, liveVisible]);

  // 已批准的 ExitPlanMode 计划常驻在任务清单条顶部(默认折叠一行)。persisted /
  // local-finished / streaming 三类来源统一进纯规则：同签名保留首卡，后续只补批准结果；
  // 不同计划各自保留。未决/被驳回的计划不出常驻卡(见 approvedPlanItems 注释)。
  const currentPlans = useMemo(() => {
    const toolCalls = [];
    // 来源顺序就是“首卡”顺序：历史 → 本地已完成 → 当前流。后续等价来源只补批准结果。
    for (const message of messages) {
      if (Array.isArray(message?.toolCalls)) toolCalls.push(...message.toolCalls);
    }
    for (const message of visibleChat) {
      if (Array.isArray(message?.toolCalls)) toolCalls.push(...message.toolCalls);
    }
    if (liveVisible) {
      toolCalls.push(...streamingToolCalls);
      for (const block of streamingBlocks) {
        if (block?.type === 'tool_use' && block.toolCall) toolCalls.push(block.toolCall);
      }
    }
    return approvedPlanItems(toolCalls);
  }, [streamingBlocks, streamingToolCalls, visibleChat, messages, liveVisible]);

  // When the file watcher reports a write to THIS session's jsonl (e.g. a
  // detached background stream from another tab/session is still writing),
  // silently re-pull messages so the UI catches up.
  //
  // ALSO clear local chatMessages once the jsonl-derived messages have the
  // user prompt that's currently sitting in chatMessages. Otherwise the same
  // turn would render twice — once from `messages` (persisted, from jsonl)
  // and once from `chatMessages` (the in-memory copy from the just-finished
  // local stream).
  // Load THIS pane's messages on mount / session change when we don't have them
  // yet. paneMessages is in-memory only, so after a page refresh every pane's
  // session is restored from localStorage but its message list is empty — without
  // this, non-active split panes showed "该会话没有可显示的消息" until clicked.
  // Guard on empty + not-streaming so we never clobber a live turn or refetch.
  useEffect(() => {
    const sid = selectedSession?.sessionId;
    const ph = selectedSession?.projectHash;
    if (!sid || !ph) return;
    // 流正在跑且就是当前会话 → 本地流是真相源,别用磁盘 clobber。
    if (streamingRef.current && streamOwnerKeyRef.current === sessionQueueKey) return;
    // I4:切到了和上次加载不同的会话(可能是从一个正在流式的会话切走)→ 强制重载该会话历史,
    // 否则 paneMessages 仍是上个会话的、加上被隐藏的流式缓冲 → 新会话空白或串旧内容。
    if (loadedSidRef.current === sid) {
      const have = useStore.getState().paneMessages[tabIndex];
      if (Array.isArray(have) && have.length > 0) return;
    }
    loadedSidRef.current = sid;
    // r168:侧栏等入口"先选中再拉历史"时这次刷新已在路上,再拉一次只会把它作废、后端白做一遍;
    // skipIfInFlight 让本窗格本会话已有有效刷新在路上时不重复发起(其余情况照常拉)。
    fetchMessagesForTab(sid, ph, { silent: true, skipIfInFlight: true });
  }, [selectedSession?.sessionId, selectedSession?.projectHash, tabIndex, sessionQueueKey]);

  // I4/#6:切到【非当前流】的会话时,清掉上个会话遗留的即时上下文 usage,让上下文徽章
  // 立刻反映本会话(由本会话 jsonl 的 lastUsage 计算),不再闪烁/显示上个会话的数字。
  useEffect(() => {
    if (streamOwnerKeyRef.current !== sessionQueueKey) setLiveContextUsage(null);
  }, [sessionQueueKey]);

  useEffect(() => {
    if (!selectedSession?.sessionId || !selectedSession?.projectHash) return;
    // r217:本窗格对这个会话的回退正在进行(「回退进行中」标记,从预览起到重发发出或放弃)时,会话文件变动引起的刷新
    // 先不做,标记清掉后再补这一次。回退在磁盘侧做完后自己拉一次历史(handleRollback 第 5 步),中途插进来的刷新与它
    // 走同一条请求线,后发的作废先发的:回退那次被作废 → 回退在历史拉回来之前就往下走(按模式重发、「切走了就不重发、
    // 内容留给本会话」的复查都提前做了);回退那次作废了插进来的那次 → 慢的是被作废的那条,回退照常重发。
    // 提交前后各有一次本会话文件的变动通知(实测),每次回退都会撞上。
    let deferTimer = null;
    const onChange = async (e) => {
      const p = e?.detail?.path || '';
      if (!p.endsWith(`/${selectedSession.sessionId}.jsonl`)) return;
      if (rollbackBusyFor(rollbackBusyRef.current, selectedSession.sessionId)) {
        // 每 250ms 复查一次标记;期间再来的通知并进这一次。切会话 / 卸载时由下面的清理撤掉。
        if (!deferTimer) deferTimer = setTimeout(() => { deferTimer = null; onChange(e); }, 250);
        return;
      }
      // If a stream is running RIGHT NOW for this session, skip the disk
      // refresh — local streamingBlocks is the source of truth during the
      // turn. Otherwise the partial jsonl renders alongside the live
      // streaming bubble and the user sees the reply twice.
      if (streamingRef.current) return;
      const isInternalChange = e?.detail?.internal === true;
      const iBefore = paneIndexNow();
      const stBefore = useStore.getState();
      const hadOwnedBaseline = iBefore >= 0 && stBefore.paneMessagesSid?.[iBefore] === selectedSession.sessionId;
      const prevList = hadOwnedBaseline ? (stBefore.paneMessages?.[iBefore] || []) : [];
      const prevCount = prevList.length;
      const prevLast = prevCount > 0 ? prevList[prevCount - 1] : null;
      const prevLastId = prevLast ? (prevLast.uuid || prevLast.id || prevLast.timestamp || null) : null;
      const fetchedOk = await fetchMessagesForTab(
        selectedSession.sessionId,
        selectedSession.projectHash,
        { silent: true },
      );
      if (!isInternalChange && hadOwnedBaseline && fetchedOk === true) {
        const iAfter = paneIndexNow();
        const stAfter = useStore.getState();
        if (
          iAfter >= 0
          && stAfter.paneSessions?.[iAfter]?.sessionId === selectedSession.sessionId
          && stAfter.paneMessagesSid?.[iAfter] === selectedSession.sessionId
        ) {
          const nextList = stAfter.paneMessages?.[iAfter] || [];
          const nextCount = nextList.length;
          const nextLast = nextCount > 0 ? nextList[nextCount - 1] : null;
          const nextLastId = nextLast ? (nextLast.uuid || nextLast.id || nextLast.timestamp || null) : null;
          if (isExternalSessionWrite({
            isStreaming: streamingRef.current,
            lastSelfWriteAt: getSessionSelfWriteAt(selectedSession.sessionId),
            now: Date.now(),
            prevCount,
            nextCount,
            prevLastId,
            nextLastId,
          })) {
            setExternalWriteDetected(true);
          }
        }
      }
      // After re-fetch, if any chatMessages entry shares timestamp+text with
      // a freshly-pulled message, the persisted copy now owns it — drop the
      // local one to avoid double rendering.
      setChatMessages((prev) => {
        if (!prev.length) return prev;
        const persisted = getLocalMessages();
        // 身份判据见模块级 makePersistedIndex(用户消息走全文+落盘时间强口径)。
        const known = makePersistedIndex(persisted);
        // If this round's user prompt is already persisted, the whole round
        // landed in jsonl — drop ALL local copies even when the assistant text
        // didn't byte-match (streaming-accumulated vs final jsonl can differ).
        // Fixes the "reply rendered twice" race (jsonl turn + local turn both show).
        const lastUser = [...prev].reverse().find((m) => m.type === 'user');
        // 保留旁问气泡(btw 无 jsonl 孪生)、自动拒绝提示(denial 同样只活在本地,见
        // 下方 localOnly)与未落盘的停止半截回复(interrupted:停止场景
        // "末条用户消息已落盘"≠"整轮落盘",半截 assistant 可能没写进 jsonl,整清=丢内容;
        // 已落盘的(命中)照清防双渲染)。审计#7。
        // r151b:直播来源气泡同样只活在本地,历史里有了同一条才交给历史(keepLivePeer)。
        // r178:本地提示(报错块 / 空回复提示 / 花费上限)同样没有历史孪生,一并保留(isLocalOnlyEntry)。
        if (lastUser && known.has(lastUser)) return prev.filter((m) => isLocalOnlyEntry(m) || keepLivePeer(m, persisted) || (m.interrupted && !known.has(m)));
        return prev.filter((m) => !known.has(m) || keepLivePeer(m, persisted));
      });
    };
    // WS 重连成功 → 断线期间本会话的 file-change 可能已丢,合成一个命中自己 sid 的
    // 事件走同一条 refetch+去重链(streamingRef 守卫原样生效,不打断流式)。per-pane
    // 多实例:每个 SessionDetail 只对账自己的 selectedSession,互不越界。
    const onReconnect = () => onChange({ detail: { path: `/${selectedSession.sessionId}.jsonl` } });
    window.addEventListener('cgui:sessions-changed', onChange);
    window.addEventListener('cgui:ws-reconnected', onReconnect);
    return () => {
      clearTimeout(deferTimer);
      window.removeEventListener('cgui:sessions-changed', onChange);
      window.removeEventListener('cgui:ws-reconnected', onReconnect);
    };
  }, [selectedSession?.sessionId, selectedSession?.projectHash]);

  // 兜底去重(图1「频繁切换会话时同一条回复渲染两次」根治):每当本会话持久化 messages 变化
  // (挂载加载 / 列表刷新 / 文件监听 / finally 提交),只要当前没有正在跑的本会话流,就把已落盘
  // 的回合从 chatMessages 里清掉。根因:快速切走切回时,handleSend 的 finally 因 nav-away 提前
  // break(getLocalSession 不再等于 finalizeSid),setChatMessages([]) 被跳过 → messages 与
  // chatMessages 同时含该回合 → 渲染两遍。上面那条 reconcile 只在"文件事件命中当前会话"时触发,
  // 切走切回会漏;这条以 messages 为依赖,覆盖所有提交路径。流式中(本会话)跳过——此时流式
  // 缓冲才是真相源。判定复用同一套身份口径(makePersistedIndex):整轮(末条用户消息)已落盘 → 清空全部本地副本。
  useEffect(() => {
    if (streamingRef.current && streamOwnerKeyRef.current === sessionQueueKey) return;
    setChatMessages((prev) => {
      if (!prev.length) return prev;
      // 身份判据见模块级 makePersistedIndex(用户消息走全文+落盘时间强口径)。
      const known = makePersistedIndex(messages);
      const lastUser = [...prev].reverse().find((m) => m.type === 'user');
      // 保留 btw / denial 与未落盘的停止半截回复(同上面 reconcile,审计#7)。
      // r178:本地提示一并保留(isLocalOnlyEntry)。
      if (lastUser && known.has(lastUser)) return prev.filter((m) => isLocalOnlyEntry(m) || keepLivePeer(m, messages) || (m.interrupted && !known.has(m)));
      const next = prev.filter((m) => !known.has(m) || keepLivePeer(m, messages));
      return next.length === prev.length ? prev : next;
    });
  }, [messages, sessionQueueKey]);

  // r118:切回本会话后,把切走时暂存的用户气泡补回来;历史里已经有的,撤掉本地副本(不画两遍)。
  // 依赖 messages ⇒ 三条"历史变了"的路径都覆盖:切回重新拉历史、reattach 期间的历史刷新、回合结束刷新。
  // 与上面那条 reconcile 的区别:那条在"本会话正在流式"时整体跳过(怕清掉在途内容),而这里补/撤的
  // 只是【用户自己那条消息】—— 它有两个可渲染来源(本地气泡 / 历史回显),必须有且只有一个在画。
  // 撤除是安全的:本地气泡一走,visibleMessages 的既有判据(本地已无同文本气泡 → 历史必须接棒)
  // 就把历史那条放出来了,不会两个来源同时缺席(R68/R37 同一条口径)。
  // r189:messages 只是最后一页,另把它和「左边还有没有更早的页」一并交给暂存判结清(判据见
  // localUserStash.js 的 settledByWindow);否则孪生在窗口外的旧消息会被当成没存盘、补回到末尾。
  // 分页账不属于本会话时 pagingForHere 为空,按没有更早的页算。
  const stashWindowHasMore = !!pagingForHere?.hasMore;
  // r246(R245-1):回退判「目标是不是会话第一条提问」要知道左边还有没有更早的页;handleRollback 的依赖里没有它,读这个镜像。
  const historyHasMoreRef = useRef(false);
  historyHasMoreRef.current = stashWindowHasMore;
  useEffect(() => {
    if (!sessionQueueKey) return;
    const { pending, persisted } = takePendingUserBubbles(sessionQueueKey, makePersistedIndex(messages),
      { messages, hasMore: stashWindowHasMore });
    if (!pending.length && !persisted.length) return;
    setChatMessages((prev) => {
      let next = prev;
      if (persisted.length) {
        const gone = new Set(persisted.map((m) => m.uuid));
        const kept = prev.filter((m) => !gone.has(m.uuid));
        if (kept.length !== prev.length) next = kept;
      }
      const have = new Set(next.map((m) => m.uuid));
      // ownerKey 钉成本会话键:渲染层既有门控(localEntryVisible)保证它永不出现在别的会话,
      // 且不依赖 streamOwnerKey(补回那一刻可能还没 reattach,不钉就白补)。
      const add = pending.filter((m) => !have.has(m.uuid)).map((m) => ({ ...m, ownerKey: sessionQueueKey }));
      if (!add.length) return next;
      return [...next, ...add];
    });
  }, [messages, sessionQueueKey, stashWindowHasMore]);

  // BF-1:渲染用的历史列表。活跃流归属本会话且截断点存在时,过滤掉本回合的半成品条目;
  // 其余情况原样返回 messages(同一引用,不打穿 MessageList 的 memo)。useMemo 依赖里
  // 没有每 token 变化的值,流式期间只有 messages 真被重拉时才重算。
  const visibleMessages = useMemo(() => {
    const cut = streamHistCutoff;
    if (!cut || streamOwnerKey !== sessionQueueKey) return messages;
    if (cut.afterLastUser) {
      let lastUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.type === 'user' && !messages[i]?.steered) { lastUserIdx = i; break; }
      }
      // 没有用户消息 / 用户消息就是末条(回合内容还没落盘)→ 无需截断。
      if (lastUserIdx === -1 || lastUserIdx === messages.length - 1) return messages;
      return messages.slice(0, lastUserIdx + 1);
    }
    // 正常发送:jsonl 里本回合所有条目(含用户消息回显)时间戳都晚于客户端发送时刻
    // (同机时钟,CLI 在 POST 之后才写盘)。无时间戳的条目一律保留,绝不误杀。
    // 用户消息例外(合二为一的判据):它有两个可渲染来源 —— 本地乐观气泡与历史回显,
    // 截断的用意只是"本地那份已经在画了,历史别再画一遍"。所以【本地已无同文本气泡】时
    // 历史必须接棒,否则两个来源同时缺席,卡片就凭空消失。两条路径共用这一条:
    //   · r68 种回(切走再切回):本地的用户气泡早被切会话 effect 清了 —— 历史是唯一来源,
    //     截掉就等于"我发的那句话不见了"(原 keepUser 的来由);
    //   · R37 真断线:对账把本地气泡清掉(它已被历史接管),此后历史必须顶上 —— 原来的
    //     无条件截断让它跟着一起消失(实测缺席 17.6s,直到回合结束才以真实 uuid 回来)。
    // 有本地孪生就维持隐藏,不双显(否则种回时本地气泡+历史回显画成两条)。
    // 只对非并入的主提问(type==='user' && !m.steered)开:
    //   · turn 的流式正文根本不是本地气泡画的(streamingBlocks 独立渲染),放开会把 jsonl 里的
    //     半成品 turn 放出来和流式气泡双画(BF-1 修的正是这个);
    //   · r308:回合中途并入消息(m.steered)存在 messageQueue 而非 visibleChat,localUserTexts
    //     查不到它;若放行穿透进上方历史,persistedSteerIds 会立刻命中它并把它从下方
    //     liveSteerSegments 切流里移除,导致已并入气泡倒挂堆在正在直播的回复上方。排除
    //     !m.steered 后,本回合并入消息直播期间由下方 liveSteerSegments 按切口渲染,回合结束
    //     streamHistCutoff 清空后再由 session-reader 落盘切段历史统一接管;历史旧轮次
    //     (timestamp < cut.sinceTs)的并入消息走前一条保留,不受影响。
    const localUserTexts = new Set(visibleChat.filter((m) => m?.type === 'user').map(msgTextOf));
    const next = messages.filter((m) => {
      const ts = m?.timestamp ? Date.parse(m.timestamp) : NaN;
      return !Number.isFinite(ts) || ts < cut.sinceTs
        || (!m.steered && m.type === 'user' && !localUserTexts.has(msgTextOf(m)));
    });
    return next.length === messages.length ? messages : next;
  }, [messages, streamHistCutoff, streamOwnerKey, sessionQueueKey, visibleChat]);

  // Detect "this session has a background CLI proc still running" — happens
  // when the user navigated away while it was streaming. We poll the active-
  // agents endpoint and look for a chat-process with our sessionId. If found,
  // expose `backgroundPid` so the composer can render the stop button + a
  // "正在继续工作…" indicator, matching how multi-terminal CLI sessions feel.
  const [backgroundPid, setBackgroundPid] = useState(null);
  const backgroundPidRef = useRef(null);
  backgroundPidRef.current = backgroundPid;
  // r151c:后台运行的回合身份(pid#turnEpoch,见 utils/reattach.js backgroundTurnKey)。只给 auto-reattach
  // 用:常驻进程上紧跟着开始的新回合 pid 不变,backgroundPid 的值不变 effect 就不重跑,靠它的变化重新接流。
  const [backgroundTurn, setBackgroundTurn] = useState(null);
  // 引导注入的可用性(⚡ 置灰判据):activeProcRef 的 state 影子 —— POST /api/chat 返回 pid
  // 之后才有值,即"服务端确实有这个会话的活 slot"。connecting 窗口(POST 还没回,最坏 5s)
  // 恒为 null,此时注入必然 409,所以 ⚡ 置灰 + 直发回落入队。ref 不是响应式的,渲染要 state。
  const [liveChatPid, setLiveChatPid] = useState(null);
  // H:上一轮 poll 看到的后台 pid。pid 从有到无=后台回合刚跑完,据此补一次历史拉取。
  const lastSeenPidRef = useRef(null);
  // 判官建议7(实测代码确认会回归):jsonl 解析层(session-reader getSessionMessages)
  // 对未回执 tool_use 给 result:null 且无中断标记 → 停止(abort 兜底杀进程时 CLI 没机会
  // 写 tool_result)后 refetch 用持久化 turn 替换本地气泡,专用卡又拿 result:null 永久
  // 转圈。server 由另一路在改,修在渲染前的数据层(仅本 pane,不影响 SubagentView):
  //   · 非末条消息的 turn:对话已推进,回合必已结束 → 未回执工具补中断态;
  //   · 末条 turn:仅当本会话既无活跃流也无后台进程时才补 —— 有进程在跑说明工具可能
  //     真在执行,保留转圈(结果落盘后 refetch 自然补上;reattach 起流后 isStreaming
  //     翻 true 也会让这里重算收手)。
  // finalize 复用 finalizePendingToolCalls(Task/Agent 不碰)并回写 blocks(主渲染路径)。
  // 无需修补时返回原引用,不打穿 MessageList 的 memo。
  const finalizedMessages = useMemo(() => {
    const lastIdx = visibleMessages.length - 1;
    const sessionBusy = !!backgroundPid || (isStreaming && streamOwnerKey === sessionQueueKey);
    const needsFix = (m, i) => m?.type === 'turn'
      && (i < lastIdx || !sessionBusy)
      && Array.isArray(m.toolCalls)
      && m.toolCalls.some((tc) => tc && !tc.result && tc.name !== 'Task' && tc.name !== 'Agent');
    if (!visibleMessages.some(needsFix)) return visibleMessages;
    return visibleMessages.map((m, i) => {
      if (!needsFix(m, i)) return m;
      const fin = finalizePendingToolCalls(m.toolCalls, true);
      return { ...m, toolCalls: fin, blocks: applyFinalizedToBlocks(m.blocks, fin) };
    });
  }, [visibleMessages, backgroundPid, isStreaming, streamOwnerKey, sessionQueueKey]);
  // r141:渲染期身份闸门 —— 本地派生的条目(定稿副本 chat-assistant-*)只要【已渲染的历史】里
  // 已有同身份的回合,就不画。三条判据(uuid 精确对账 / 正文指纹 / 时间窗内的覆盖下限)全部
  // 集中在 utils/turnIdentity.js;只作用于 type==='turn',不碰 user(R37 强口径)与 btw/compact。
  // ⚠️ 比较对象必须是 finalizedMessages:它已过 streamHistCutoff 截断与半成品收口。**不得**
  // 把这个 memo 上提到 finalizedMessages 之前 —— 那里只有 messages(未收口的半成品 turn 会被
  // 当成孪生,把唯一可见的副本藏掉 = BF-1/R37 同类空窗)。
  const renderedTurnIdentity = useMemo(
    () => makeTurnIdentityIndex(finalizedMessages),
    [finalizedMessages],
  );
  // 上屏/统计统一认这一份(renderChat = 已过 ownerKey 门控的 visibleChat 再做身份减法)。
  // 渲染层兜底(用户实报:自己发的消息反复出现在最新位置,切会话恢复):流式状态卡住时
  // 对账 effect 会跳过,本地乐观气泡留在末尾;这里在历史已推进(同文本之后已有内容)时隐藏
  // 本地副本,历史那份仍在,不会少画。纯函数单测 check-user-echo-dedupe。
  // r182:这是叠加留存副本之前的本地段;叠加后的 renderChat 定义在 mountedMessages 旁边。
  const renderChatBase = useMemo(() => {
    const kept = visibleChat.filter((m) => !localTurnTakenOver(m, renderedTurnIdentity));
    // r208:已显示的历史里已有本轮那次压缩的分隔线(没有快照的重接 / 截断作废时历史是展示来源,重读会带进来),
    // 本地直播那条不再画;历史还没有时照画。判据见 utils/liveCompactDivider.js。
    return dropStaleUserEchoes(dropLiveCompactCoveredByHistory(kept, finalizedMessages), finalizedMessages, msgTextOf);
  }, [visibleChat, renderedTurnIdentity, finalizedMessages]);
  // Transient toast for "auto-stripped thinking blocks after provider switch".
  // { text, expires } — set by handleSend's pre-flight check, auto-cleared.
  const [providerSwitchNotice, setProviderSwitchNotice] = useState(null);
  // r10-12→r11-⑤:官方 400 空内容块的体检结果(sessionId → {report, at}),localStorage
  // LRU(20 条)持久化 —— 刷新后错误行动卡仍能显示统计、常驻入口随时可唤出(⑤主诉
  // "提示不落盘刷新即丢"根治)。keyed by sessionId,多 pane 实例各自监听同一 WS 事件
  // 也不串扰(纯数据无归属歧义)。
  const [repairHints, setRepairHints] = useState(() => loadRepairHints());
  const applyRepairHint = useCallback((sessionId, report) => {
    setRepairHints((prev) => {
      const next = upsertRepairHint(prev, sessionId, report);
      persistRepairHints(next);
      return next;
    });
  }, []);
  const dropRepairHint = useCallback((sessionId) => {
    setRepairHints((prev) => {
      const next = removeRepairHint(prev, sessionId);
      persistRepairHints(next);
      return next;
    });
  }, []);
  // r11-⑤:居中体检/清理模态(null | {sessionId, projectHash})。错误行动卡与
  // 会话 ⋮ 常驻入口「官方兼容体检与清理」共用同一模态。
  const [repairModal, setRepairModal] = useState(null);
  useEffect(() => {
    const onHint = (e) => {
      const { sessionId, report } = e.detail || {};
      if (sessionId && report) applyRepairHint(sessionId, report);
    };
    window.addEventListener('cgui:repair-hint', onHint);
    return () => window.removeEventListener('cgui:repair-hint', onHint);
  }, [applyRepairHint]);
  useEffect(() => {
    // sticky:需要用户看到并动手处理的提示(如"连不上会话流,切走再切回")不自动消失,
    // 只能手动关。其余是自消的瞬时通知:默认 5s;带 ttlMs(有限正数)的按它(如 r152b 的 CONFIG_DEFERRED_NOTICE_MS)。
    if (!providerSwitchNotice || providerSwitchNotice.sticky) return;
    const ttlMs = providerSwitchNotice.ttlMs;
    const id = setTimeout(() => setProviderSwitchNotice(null), Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 5000);
    return () => clearTimeout(id);
  }, [providerSwitchNotice]);
  // r146b:别处给本会话留的一次性提示(回退中途切走、原定的重发没有发出等,见 utils/sessionNotice.js):
  // 本会话显示在本窗格时取出,常驻到手动关。留言那一刻本会话若正显示着,经 cgui:session-notice 立刻取。
  const noticeKeyRef = useRef(sessionQueueKey);
  noticeKeyRef.current = sessionQueueKey;
  // r146c:给用户此刻所在窗格的提示(内容说的是别的会话的事),带此刻窗格的会话键 —— 换会话即隐藏。
  const showNoticeHere = useCallback((text) => {
    if (text) setProviderSwitchNotice({ text, sticky: true, ownerKey: queueKeyFor(getLocalSession()) });
  }, [getLocalSession]);
  useEffect(() => {
    const show = () => {
      const text = takeSessionNotice(noticeKeyRef.current);
      if (text) setProviderSwitchNotice({ text, sticky: true, ownerKey: noticeKeyRef.current });
    };
    show();
    const onNotice = (e) => { if (e?.detail?.key && e.detail.key === noticeKeyRef.current) show(); };
    window.addEventListener('cgui:session-notice', onNotice);
    return () => window.removeEventListener('cgui:session-notice', onNotice);
  }, [sessionQueueKey]);
  // r193:发送 / 并入的应答带 imageAttach 时,按 utils/imageAttachNotice.js 得出提示句,只给 ownerKey 那个会话:
  // 窗格还在它上面就显示(与已有的同会话提示接在一起,不顶掉),已切走就留言、切回时显示。
  const showImageAttachNotice = useCallback((ownerKey, imageAttach) => {
    const text = imageAttachNoticeText(imageAttach);
    if (!text || !ownerKey) return;
    if (paneStillOn(ownerKey)) {
      setProviderSwitchNotice((cur) => (cur && cur.ownerKey === ownerKey && cur.text && !cur.text.includes(text)
        ? { ...cur, text: `${cur.text} ${text}`, ...(cur.sticky ? {} : { ttlMs: CONFIG_DEFERRED_NOTICE_MS }) }
        : { text, ownerKey, ttlMs: CONFIG_DEFERRED_NOTICE_MS }));
    } else {
      const prev = takeSessionNotice(ownerKey);
      leaveSessionNotice(ownerKey, prev ? `${prev} ${text}` : text);
    }
  }, [paneStillOn]);
  const reportAttachmentSidecarResult = useCallback((result) => {
    const text = attachmentSidecarNotice(result);
    if (text) setProviderSwitchNotice({ text });
  }, []);
  // 窗格卸载/应用重启后，重新进入真实会话即重放该 session 的持久 sidecar。
  useEffect(() => {
    const sid = selectedSession?.sessionId;
    if (!sid) return;
    void retryAttachmentSidecars(sid).then(reportAttachmentSidecarResult);
  }, [selectedSession?.sessionId, reportAttachmentSidecarResult]);
  // G4:上下文超模型窗口时 /compact 失败(整段发上去做摘要→请求体也超限→413)。
  // 这种错不能自动重试,弹一个带操作按钮的横幅引导用户:切 1M / 新建 / 回滚裁剪。
  const [ctxOverflow, setCtxOverflow] = useState(null);
  useEffect(() => {
    const pollSid = selectedSession?.sessionId;
    // 僵尸 draft 修复(fable 审计第5项):draft 发出后 init 前切走再切回,原来这里因无
    // sid 直接 return → 永不 reattach,pane 卡成僵尸。现在 draft 按 draftId 匹配后台
    // 进程(POST /chat 已把它存进 slot),reattach 回放 earlyLines 里的 init 完成绑定。
    const pollDraftId = !pollSid ? selectedSession?.draftId : null;
    if (!pollSid && !pollDraftId) { setBackgroundPid(null); return; }
    // 切会话瞬间先清上个会话残留的 pid(首轮 poll 返回前最长 ~1.5s):否则 B 里短暂显示
    // A 的"后台工作中",此刻点停止会 POST /chat/<A-pid>/stop 杀错 A 的后台回合(审计#5,
    // 停止不可逆)。lastSeenPidRef 一并清,防 B 首轮 poll 误触"pid 有→无"的排空分支。
    setBackgroundPid(null);
    setBackgroundTurn(null);
    backgroundPidRef.current = null;
    lastSeenPidRef.current = null;
    let cancelled = false;
    let drainScheduled = false; // 排队消息排空的在途标记(见下方 drain 分支)
    // r196:本窗格的排空者登记这个会话(后台排空不碰有窗格在排空的会话);副作用清理时注销。
    const unregPaneDrain = registerPaneDrain(queueKeyFor(selectedSession));
    // r148 P2:数据来源换成全应用共用的那一份轮询(utils/agentsActivePoller.js)—— 原来是本窗格自己
    // 每 1.5 秒 fetch 一次,6 个分屏就是 6 份一样的请求。**下面的判定体一字未动、先后顺序不变**,
    // 只是 d 由「自己取」变成「共用轮询交过来」。订阅当下会立刻取一份新的(等价于原来的首轮 poll()),
    // 且只收到订阅之后才发出的请求的结果(不会拿切会话之前发出的旧结果来判本会话)。
    const poll = (d) => {
      try {
        if (cancelled) return;
        // Use `stoppable` (= server's !finished), NOT `exitCode`: the
        // /agents/active payload has no exitCode field, so `a.exitCode == null`
        // was always true and kept finished procs (lingering in the 60s grace
        // window) flagged as "still working" → the stop→banner→stop infinite loop.
        const hit = (d.agents || []).find(
          (a) => a.kind === 'chat-process'
            && (pollSid ? a.sessionId === pollSid : (a.draftId && a.draftId === pollDraftId))
            && a.stoppable === true
            && a.status !== 'idle' // #26:常驻进程回合间保活 ≠ 后台在跑,不出横幅
            // r198:只跳过"被停的那一段";命令行之后自己续跑的一段(通知回合)照常当作后台在跑
            && !isStoppedSegment(a, stoppedPidsRef.current)
        );
        // Only show "background working" if we're NOT actively streaming
        // locally — otherwise the local stream UI is already showing it.
        const next = hit && !streamingRef.current ? String(hit.pid) : null;
        // r223(接口 3.9.5、3.9.7、3.9.9):这个会话已没有在跑的进程、本窗格也没在流、没在收尾 → 这一轮已结束:清「排队回合在跑」
        // 「回合中切过设置」;队列里还有 queued / steering 条目(推送可能丢了)→ 改为待核对,由核对接手。
        if (pollSid && !hit && !streamingRef.current && finalizeInFlightRef.current === 0) {
          const _qst = useStore.getState();
          _qst.clearTurnFlags(pollSid);
          _qst.markQueuedForReconcile(pollSid);
        }
        // H 转后台:后台回合跑完(pid 消失)且本 pane 没在流(auto-reattach 被主动转后台
        // 抑制,没有 reattach 流的 finally 替我们收尾)→ 静默拉一次历史,最终回复即刻上屏。
        // 打包版没有文件 watcher,缺这步要等用户切走切回才看得到结果。
        if (!next && lastSeenPidRef.current && !streamingRef.current && pollSid && selectedSession?.projectHash) {
          fetchMessagesForTab(pollSid, selectedSession.projectHash, { silent: true });
        }
        // r196:后台排空替这个会话发出的那一轮已不在跑(切回那一刻恰好结束、打包版没有文件监视)→ 静默拉一次历史,拉过即删。
        const _bgPids = pollSid ? bgAcceptedPids.get(pollSid) : null;
        if (_bgPids?.size && !streamingRef.current && selectedSession?.projectHash) {
          const _running = new Set((d.agents || []).filter((a) => a.kind === 'chat-process' && a.stoppable && a.status !== 'idle').map((a) => String(a.pid)));
          const _settled = [..._bgPids].filter((p) => !_running.has(p));
          if (_settled.length) {
            for (const p of _settled) _bgPids.delete(p);
            if (!_bgPids.size) bgAcceptedPids.delete(pollSid);
            fetchMessagesForTab(pollSid, selectedSession.projectHash, { silent: true });
          }
        }
        // 排队消息自动排空(原「pid 有→无」分支的推广)。原分支要求本 pane 亲眼看到 pid
        // 从有变无,于是用户实报的场景漏网:A 生成中排队 → 切到 B → A 在后台跑完 → 回到 A
        // 时既没有本地流、也没有进程可见,pid 的那次「有→无」发生在 B 里,A 的队列就永远挂着,
        // 横幅却写着「当前回复完成后自动发出」。判据改为状态式:本 pane 当前会话【无在跑进程
        // + 无本地流 + 队列非空】即排空队首,进入会话后的首轮 poll 自然覆盖「切走期间跑完」。
        // 归属守卫(不复活 F1 跨会话串扰):只弹本 pane 当前会话的队,消费端 handleSendRef
        // 也恒发进本 pane 当前会话,key 构造与入队侧 sessionQueueKey 逐字同口径;并要求它
        // 等于本 effect 轮询的那个会话,防 effect 清理与切会话之间的竞态错弹别人的队。
        // 隐藏项(计划续跑等)只在【本 pane 亲眼看到 pid 有→无】时才发 —— 那是原分支就有的
        // 行为,一字不改;新推广出来的「回来才发现已跑完」场景保守跳过隐藏项:它们不是用户
        // 可见的排队消息,没有「回复完成后自动发出」这条 UI 承诺,留给 finally / ⚡ 路径。
        // 必须同步清 backgroundPidRef(它靠 effect 异步更新,出队消息的 handleSend 撞到旧 pid
        // 会把消息塞回空队列→死锁);pid 已消失,清了语义也对。
        // C1:本地流的 finally 正在收尾(streamingRef 已 false 但它自己马上要排空队列)→
        // 这里绝不能抢跑,否则两边各弹一条 = 乱序(详见 finalizeInFlightRef 定义处)。
        if (!next && !streamingRef.current && finalizeInFlightRef.current === 0) {
          const _sel = getLocalSession();
          const drainKey = queueKeyFor(_sel);
          const sameSession = pollSid ? drainKey === pollSid : _sel?.draftId === pollDraftId;
          // r223 质量审查第 5 条:队首按 firstDrainableIndex 取(跳过保留条目;已交付、在途、稍后重试的队首不算可排空),队首是已交付
          // 条目时不再每 1.5 秒空起一次排空。
          const drainList = useStore.getState().messageQueue[drainKey] || [];
          const head = drainList[firstDrainableIndex(drainList)];
          const sawPidFinish = !!lastSeenPidRef.current; // 本 pane 看着这个回合跑完的
          if (sameSession && head && (!head.hidden || sawPidFinish) && !drainScheduled) {
            backgroundPidRef.current = null;
            drainScheduled = true; // 1.5s 的下一轮 poll 不许在这 50ms 里重复弹队(会打乱顺序)
            setTimeout(() => {
              drainScheduled = false;
              // 落地前复查:这 50ms 里可能切了会话 / 新流起来了 —— 那就把消息留在队列里,
              // 交给该会话下一次进入或流收尾的排空,绝不错发进别的会话。
              if (cancelled || streamingRef.current || backgroundPidRef.current) return;
              if (finalizeInFlightRef.current > 0) return; // C1:这 50ms 里有流开始收尾 → 让它自己排空
              const s2 = getLocalSession();
              if (queueKeyFor(s2) !== drainKey) return;
              // r188:回退进行中(被停下的进程已从列表消失,但裁剪与重发还没完成)→ 不弹不发;
              // 标记清掉后的下一轮轮询(或重发那一轮的收尾)再排空。
              if (rollbackBusyFor(rollbackBusyRef.current, drainKey)) return;
              // r223:弹队首改经 shiftForDrain —— 排队回合在跑时不发;带 fromReconcile 的队首先再核
              void shiftForDrain(drainKey, () => !cancelled && !streamingRef.current && !backgroundPidRef.current && queueKeyFor(getLocalSession()) === drainKey).then((q) => {
                if (q?.text || isAutoContinueItem(q)) handleSendRef.current?.(q.text ?? '', q.opts || (q.hidden ? { hiddenUserMessage: true } : {}));
              });
            }, 50);
          }
        }
        lastSeenPidRef.current = next;
        setBackgroundPid(next);
        setBackgroundTurn(next ? backgroundTurnKey(hit) : null);
      } catch {}
    };
    const unsubscribe = subscribeAgentsActive(poll);
    return () => { cancelled = true; unsubscribe(); unregPaneDrain(); };
  }, [selectedSession?.sessionId, selectedSession?.draftId]);

  // B「后台工作中」横幅的存在门槛(理由见 utils/reattach.js BG_BANNER_DELAY_MS):
  // 只有「无本地流 + 有后台进程」持续超过 BG_BANNER_DELAY_MS 才出横幅。auto-reattach
  // 一般在一个轮询周期(1.5s)内就把流接回来,门槛内的抖动因此不再闪横幅;真切走再回来
  // 的场景本来就挂很久,不受影响。只门控横幅,composer 的 isStreaming 口径一字不动。
  const backgroundOnly = !isStreaming && !!backgroundPid;
  const [bgBannerDue, setBgBannerDue] = useState(false);
  useEffect(() => {
    if (!backgroundOnly) { setBgBannerDue(false); return; }
    const t = setTimeout(() => setBgBannerDue(true), BG_BANNER_DELAY_MS);
    return () => clearTimeout(t);
  }, [backgroundOnly]);

  const markScrollReading = useCallback(() => {
    scrollTransactionRef.current = null;
    userScrolledAwayRef.current = true;
    setAutoScroll(false);
  }, []);
  const writeProgrammaticScroll = useCallback((el, target, kind = 'follow') => {
    const transaction = beginScrollTransaction(kind, target);
    scrollTransactionRef.current = transaction;
    el.scrollTop = target;
    lastScrollTopRef.current = target;
    requestAnimationFrame(() => {
      if (scrollTransactionRef.current === transaction) {
        scrollTransactionRef.current = null;
      }
    });
  }, []);

  // r151l:顶部「加载更早的消息」。前插会把整批行加在视口上方;先记 scrollHeight,等新列表
  // 提交后由下面的 useLayoutEffect 按差值把 scrollTop 搬回(只接管"全部挂载"的情形;
  // >400 条的渐进挂载有自己的一套锚定)。
  const handleLoadOlder = useCallback(async () => {
    const sel = getLocalSession();
    const tabNow = paneIndexNow();
    if (!sel?.sessionId || !sel?.projectHash || tabNow < 0) return false;
    const el = containerRef.current;
    const beforeMsgs = getLocalMessages();
    const beforeLen = beforeMsgs.length;
    if (el) {
      prependCompRef.current = {
        h: el.scrollHeight,
        top: el.scrollTop,
        len: beforeLen,
        firstKey: beforeLen ? historyMessageKey(beforeMsgs[0]) : null,
      };
    }
    const ok = await useStore.getState().loadOlderMessages(sel.sessionId, sel.projectHash, { tab: tabNow });
    // 没有新增(失败/全部重复/已到上限)→ 丢掉快照,免得下一次正常增长误触发补偿。
    if (!ok || getLocalMessages().length <= beforeLen) prependCompRef.current = null;
    return ok;
  }, [getLocalMessages, getLocalSession, paneIndexNow]);

  useEffect(() => {
    if (!paneIsActive || showAgentView) return undefined;
    const onReadingKey = (event) => {
      const target = event.target;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
      if (keyRequestsReading(event.key)) markScrollReading();
    };
    window.addEventListener('keydown', onReadingKey);
    return () => window.removeEventListener('keydown', onReadingKey);
  }, [markScrollReading, paneIsActive, showAgentView]);

  // Auto-scroll: coalesce frequent stream deltas into a single rAF tick so the
  // page doesn't visibly "flicker" with smooth-scroll animations on every
  // token. Use direct scrollTop write (cheaper than scrollIntoView + smooth,
  // which forces synchronous layout and animation engine each call).
  useEffect(() => {
    if (userScrolledAwayRef.current) return;  // AZ3:用户在看历史时不抢滚
    const id = requestAnimationFrame(() => {
      const el = containerRef.current;
      if (el) {
        const target = Math.max(0, el.scrollHeight - el.clientHeight);
        writeProgrammaticScroll(el, target, 'follow');
      }
    });
    return () => cancelAnimationFrame(id);
  }, [messages, chatMessages, streamingText, streamingThinking, streamingToolCalls, writeProgrammaticScroll]);

  // 重做工具的转圈指示器:一旦重跑的流式内容(文本/思考/工具)出现,就关掉指示器
  // ——此时重跑已就地以流式气泡呈现,指示器再转就是多余且会"完成后仍在转"。
  useEffect(() => {
    if (!retryActiveUuid) return;
    const hasContent = !!(streamingText || streamingThinking || streamingToolCalls.length > 0
      || streamingBlocks.some((b) => (b?.content?.length > 0) || b?.toolCall));
    if (hasContent) setRetryActiveUuid(null);
  }, [retryActiveUuid, streamingText, streamingThinking, streamingToolCalls, streamingBlocks]);

  // ── 渐进挂载(W-C):默认只挂最近 K 行,向上滚到顶再补一批 ──────────────────────
  // 未挂载的行**不进 DOM、也不进几何**(没有占位高度、没有估算)—— 已挂部分 100% 真实,
  // 所以吸底/回到底部/away 判据/宽度比例搬迁/进度条刻度那几处读 scrollHeight/offsetTop 的
  // 机制语义不变(见 utils/mountWindow.js 抬头与 INTERFACE §H.5)。
  const [mountFrom, setMountFrom] = useState(null);   // null = 跟随默认窗(最近 K 行)
  // 搜索打开时暂停裁剪(用户已拍板):全历史可搜,语义与今天一致;关闭即恢复。
  const mountWindowEnabled = !searchOpen;
  // r151l:≤400 条(分页首屏 + 前几页)全部挂载;>400 才启用既有的渐进挂载。
  const mountBaseFrom = useMemo(
    () => (finalizedMessages.length <= MOUNT_FULL_MAX
      ? 0
      : initialSpan(finalizedMessages.length, MOUNT_WINDOW_K).from),
    [finalizedMessages.length],
  );
  // 上一次提交时的 (会话, 上沿);由下方"每次提交后记下"那个 layout effect 写入。
  const mountFromRef = useRef(mountWindowEnabled ? mountBaseFrom : 0);
  const mountOwnerRef = useRef(scrollOwnerKey);
  // r170:用户在看历史(没在底部跟随)期间,自动上沿不前移 —— 取「按条数算的值」与「同一会话
  // 上一次提交的上沿」中较小的。否则条数一过 400(连点「加载更早」/ 看历史时来新消息),上沿从 0
  // 直接跳到「条数 − 30」,卸掉的正是眼前的内容。回到底部跟随后恢复按条数算(卸掉的行在视口上方很远处)。
  // 切会话那一帧不拿上个会话的上沿。
  const mountAutoFrom = resolveAutoFrom({
    baseFrom: mountBaseFrom,
    prevFrom: mountOwnerRef.current === scrollOwnerKey ? mountFromRef.current : null,
    reading: userScrolledAwayRef.current,
  });
  const mountFromResolved = mountWindowEnabled
    ? (mountFrom == null ? mountAutoFrom : Math.max(0, Math.min(mountFrom, mountBaseFrom)))
    : 0;
  // 会话切换/换绑定 → 回到默认窗(与"恢复滚动位置"同一个 key:都是 per 会话的状态)。
  useEffect(() => { setMountFrom(null); }, [scrollOwnerKey]);
  // 被裁的是**定稿消息**这一块(①);visibleChat 的本地条目与流式气泡永不裁 ——
  // 它们个数很少且是"当前正在发生的事"(INTERFACE §H.3)。
  const mountedBase = useMemo(() => {
    if (mountFromResolved <= 0) return finalizedMessages;   // 不裁时返回原引用(不打穿 MessageList 的 memo)
    return sliceRows(finalizedMessages, { from: mountFromResolved, to: finalizedMessages.length });
  }, [finalizedMessages, mountFromResolved]);
  // r182:留存副本(没见到命令行结束信号就结束的回合,见 utils/retainedCopies.js)叠加到历史段与本地段上。
  // 表是模块级的:切会话不清、分屏两格都读得到。表的变化经订阅进 startTransition —— 写表那一刻(停止 /
  // 流收尾)与 finally 里「撤掉直播气泡 / 清流式缓冲」那组低优先级更新落在同一批,不会一帧两份或一帧空白,
  // 挂载定稿 markdown 也不挡「停止中」的反馈。读表对同一组键同一个版本返回同一个引用,叠加没有改动时
  // 返回原引用,不打穿 MessageList 的记忆化。r141 的身份闸门(renderedTurnIdentity)仍只看 finalizedMessages。
  const [retainedTick, setRetainedTick] = useState(() => retainedVersion());
  useEffect(() => {
    const off = subscribeRetained(() => { startTransition(() => setRetainedTick(retainedVersion())); });
    // 挂载到订阅之间若写过表,订阅收不到那次通知;订阅之后立刻补读一次版本号。
    setRetainedTick(retainedVersion());
    return off;
  }, []);
  const retainedSid = selectedSession?.sessionId || null;
  const retainedEntries = useMemo(
    () => listRetainedFor([sessionQueueKey, retainedSid]),
    [retainedTick, sessionQueueKey, retainedSid], // retainedTick = 表的版本号,变了才重读

  );
  const retainedView = useMemo(
    () => applyRetained(mountedBase, retainedEntries, renderChatBase),
    [mountedBase, retainedEntries, renderChatBase],
  );
  const mountedMessages = retainedView.list;
  const renderChat = retainedView.local;
  // 本轮历史已把副本每一块都包含了 → 从表里删(在 effect 里删,不在渲染期改表)。
  useEffect(() => {
    if (!retainedView.coveredIds.length) return;
    for (const k of new Set([sessionQueueKey, retainedSid].filter(Boolean))) removeRetained(k, retainedView.coveredIds);
  }, [retainedView.coveredIds, sessionQueueKey, retainedSid]);
  // 右侧回合进度条数据：上移至早返回前的 Hook 区用 useMemo 缓存，仅在 finalizedMessages / renderChat
  // 变更时重算，避免流式打字期每帧重复扫描大长会话；数据源与下方 allMessages 保持严格一致。
  const userTurns = useMemo(() => {
    const merged = [...finalizedMessages, ...renderChat];
    const turns = [];
    for (let i = 0; i < merged.length; i += 1) {
      const m = merged[i];
      if (!m || m.type !== 'user' || !m.uuid) continue;
      let reply = '';
      for (let j = i + 1; j < merged.length; j += 1) {
        const next = merged[j];
        if (!next) continue;
        if (next.type === 'user' && next.uuid) break;
        if (next.type === 'turn' || next.type === 'assistant') {
          const summary = extractTurnReplySummary(next, 180);
          if (summary) {
            reply = summary;
            break;
          }
        }
      }
      turns.push({
        uuid: m.uuid,
        text: m.displayText || m.text || '',
        ts: m.timestamp,
        reply,
      });
    }
    return turns;
  }, [finalizedMessages, renderChat]);
  // r151c 实点:回合进行中历史里已有与直播来源气泡是同一条的条目时只画一个 —— 历史那条留在原位、带直播的 via
  // (见 utils/xsession.js mergeLivePeersIntoHistory)。只在渲染层合并,不动 chatMessages(流式缓冲仍是真相源)。
  // 本回合的历史被截断时(正常发送 / 种回,同 visibleMessages 的条件)历史里不可能有本回合那条,不认领。
  const peerMerge = useMemo(
    () => (streamHistCutoff && streamOwnerKey === sessionQueueKey
      ? { list: mountedMessages, taken: null }
      : mergeLivePeersIntoHistory(mountedMessages, visibleChat)),
    [mountedMessages, visibleChat, streamHistCutoff, streamOwnerKey, sessionQueueKey],
  );
  // r151b:回合落盘后历史里没有对应条目的直播来源气泡,按锚点插回它触发的那个回复之前;没有时原引用。
  const peerPlacement = useMemo(() => placeAnchoredPeers(peerMerge.list, visibleChat), [peerMerge, visibleChat]);
  // r151w 发送行去重:同一个 tool_use_id 可能同时出现在两条回合里(历史夹具 + 直播落盘副本 / 同一条记录被
  // 重放),按消息顺序只让**最早**那一轮画。perTurn 给历史列表用(uuid → 该轮要跳过的 id),seen 累积到
  // 直播/本地副本那一侧(它们排在历史之后)。纯读,不写状态。
  const sendNoticeSeen = useMemo(() => {
    const perTurn = new Map();
    const seen = new Set();
    for (const m of peerPlacement.list) {
      if (!m || m.type !== 'turn') continue;
      const ids = xsSendToolIds(m);
      if (!ids.length) continue;
      const dup = ids.filter((id) => seen.has(id));
      for (const id of ids) seen.add(id);
      if (dup.length && m.uuid) perTurn.set(m.uuid, new Set(dup));
    }
    return { perTurn, seen };
  }, [peerPlacement.list]);
  // r151w:直播 / 本地副本按同一条规则去重 —— 历史里已经画过的 tool_use_id 在本地副本里不再画;
  // 本地副本之间同样只让最早那一轮画。
  const liveSendHidden = useMemo(() => {
    const seen = new Set(sendNoticeSeen.seen);
    const map = new Map();
    for (const m of renderChat) {
      if (!m || m.type !== 'turn') continue;
      const ids = xsSendToolIds(m);
      if (!ids.length) continue;
      const dup = ids.filter((id) => seen.has(id));
      for (const id of ids) seen.add(id);
      if (dup.length && m.uuid) map.set(m.uuid, new Set(dup));
    }
    return map;
  }, [renderChat, sendNoticeSeen]);
  // 挂载集合变化(补齐 / 搜索开关 / 跳转)会整批挂上或卸掉视口**上方**的行 —— 文档总高变了
  // 而 scrollTop 不变,视野就被顶走。变化前记下"视口最上方那一行 + 行内偏移",变化后在同一
  // 次 layout 提交里搬回原位:比按比例准,且不用任何高度估算。
  const captureMountBefore = useCallback(() => {
    const el = containerRef.current;
    if (el) mountCompRef.current = { h: el.scrollHeight, top: el.scrollTop };
  }, []);
  captureMountBeforeRef.current = captureMountBefore;
  // 窗口上沿因**消息增长**而右移时,被卸掉的那几行同样落在视口**上方** —— 与"补齐 / 搜索开关 /
  // 跳远"是同一类几何变化,必须走同一套"变化前记几何、同一个 layout 提交里把位置搬回去"的补偿。
  // 这条路径此前没有任何调用点:用户在读历史(userScrolledAwayRef)期间回合收官触发历史刷新、
  // 新行落地 → `from`(= 总数 − K)跟着往前挪、顶上几行被静默卸载,而 scrollTop 既不钳也不补偿
  // → 眼前那段内容整体跳上来(2026-09-13 修)。
  // 判据写死两条:总行数长了 **且** 上沿往前挪了。`mountFrom === null` 时上沿就是 总数 − K,
  // 每长一行就挪一行 —— 正是这条路径;补齐/跳远把 mountFrom 钉住时不适用(它们本来就有自己的
  // capture)。读取放在 render:此刻 DOM 还没提交,读到的正是"变化前"几何。
  // 补偿量**不能**沿用下面的 scrollHeight 差值:同一提交里下沿还会落地新行,那些行在视口
  // **下方**、不影响眼前位置,差值口径会把它们一起算进去(实测:卸掉 4 行 ≈600px、同时底部
  // 新增 ≈566px,差值只剩 −34px)。也**不预测**被卸掉那几行的总高 —— 实测那样仍有几十 px
  // 残差(行距/占位/重叠都进了假设)。改成**锚定**:挑一行"变化后新首行"(第 k 行,一定还在
  // DOM 里),记下它此刻的位置;提交后量它的实际位移,把视口搬回同样多。这是浏览器
  // overflow-anchor 的做法,不依赖任何高度假设。原生锚定是**随引擎版本变化**的能力(2026-09-13
  // 实测:Safari 26 代 WebKit 的 `CSS.supports('overflow-anchor','auto')` 已为 true,且卸载视口上方
  // 内容时它自己会改 scrollTop;较老的 WKWebView 为 false),所以这条**不依赖任何"引擎认不认
  // overflow-anchor"的前提** —— 它算的是绝对目标值,引擎已补好时目标就等于当前位置(下面的 <1px
  // 早退直接返回),没补时才由我们写回。
  // mountFromRef / mountOwnerRef 声明在上方 mountFromResolved 之前(r170 自动上沿要读它们)。
  // r170 起看历史期间自动上沿不前移,这条路径只剩"上沿被手动钉住后仍可能前移"的少见情形,保留兜底。
  const mountLenRef = useRef(finalizedMessages.length);
  if (mountOwnerRef.current === scrollOwnerKey      // 切会话那一帧不许把上个会话的几何套过来
    && userScrolledAwayRef.current
    && finalizedMessages.length > mountLenRef.current
    && mountFromResolved > mountFromRef.current
    && !mountCompRef.current) {
    const el = containerRef.current;
    const k = mountFromResolved - mountFromRef.current;   // 顶上要被卸掉的行数
    const anchor = el ? el.querySelectorAll('[data-turn-uuid]')[k] : null;
    if (el && anchor) {
      // 位置一律取**布局单位**(offsetTop):窗格可能带缩放(rect 是缩放后的视觉值),
      // 而 scrollTop/scrollHeight 是布局单位 —— 混用会按缩放比把补偿写歪。
      mountCompRef.current = { h: el.scrollHeight, top: el.scrollTop, node: anchor, nodeTop: anchor.offsetTop };
    } else {
      captureMountBefore();   // 拿不到锚(整窗被换掉等)→ 回落既有差值口径
    }
  }
  useLayoutEffect(() => {
    const el = containerRef.current;
    const prev = mountCompRef.current;
    mountCompRef.current = null;
    if (!el || !prev) return;
    // 挂载集合变化把内容整批加/销在视口**上方** → 同一个 layout 提交里把 scrollTop 推回同样的
    // 差值,否则用户眼睛盯着的那一段被顶走(§H.5 / J13)。
    // ⚠️ 目标必须用**变化前**的 scrollTop 算:DOM 一提交,浏览器就把它钳到新的 max 上了
    // (整块卸载时那个值等于新底部),拿钳过的值再加负差值会算出 0 —— 整段跳到顶。
    // 锚点分支(消息增长路径,见上方判据):锚行被内容位移带走多少,就按同量把 scrollTop 搬回来。
    // 基准取**变化前**快照(prev.top,与下面那条差值口径同一个约定),**不取**提交后的 el.scrollTop:
    // Chromium/WebView2 默认开着原生 scroll anchoring,它已在这次布局里按被卸高度把 scrollTop 改好,
    // 再拿那个值当基准加一遍位移量 = 叠加,朝反方向多滚一整个被卸行高(Playwright 双引擎实测 300px)。
    // 绝对口径的好处是**自我收敛**:原生锚定已补好时算出的目标正好等于当前位置 → 下面的 <1px 早退
    // 直接返回(不写);WKWebView 没有原生锚定、scrollTop 原地不动时,算出的就是要写回去的位置。
    // 同一个目标值两种引擎各自落到正确结果,所以这里不需要任何"引擎认不认 overflow-anchor"的能力
    // 探测 —— 能力探测只说明引擎认识这个属性,不说明这个容器此刻锚定生效(同文件宽度补偿那条就是
    // 靠探测的,别把两种判据混在一起)。
    if (prev.node) {
      if (!prev.node.isConnected) return;
      const shift = prev.node.offsetTop - prev.nodeTop;      // 布局单位,与 scrollTop 同口径
      if (Math.abs(shift) < 1) return;
      const target = clampScrollTop({
        scrollTop: prev.top + shift, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      });
      if (Math.abs(target - el.scrollTop) >= 1) writeProgrammaticScroll(el, target, 'restore');
      return;
    }
    const delta = el.scrollHeight - prev.h;
    if (Math.abs(delta) < 1) return;
    const target = clampScrollTop({
      scrollTop: prev.top + delta, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
    });
    if (Math.abs(target - el.scrollTop) >= 1) writeProgrammaticScroll(el, target, 'restore');
  }, [mountFromResolved, writeProgrammaticScroll]);
  // r151l:点过「加载更早」后,列表长度真正增长的那次提交里把视口搬回原位。
  // >400 条的渐进挂载由上面那套锚定接管(这里直接丢弃快照,避免双重补偿)。
  useLayoutEffect(() => {
    const el = containerRef.current;
    const prev = prependCompRef.current;
    if (!prev) return;
    if (finalizedMessages.length <= prev.len) { prependCompRef.current = null; return; }
    const firstKeyNow = finalizedMessages.length ? historyMessageKey(finalizedMessages[0]) : null;
    // 只是尾部追加(首条没变)不是前插,别把视口往下搬。
    if (firstKeyNow === prev.firstKey) { prependCompRef.current = null; return; }
    prependCompRef.current = null;
    if (!el || mountFromResolved > 0) return;
    const delta = el.scrollHeight - prev.h;
    if (Math.abs(delta) < 1) return;
    const target = clampScrollTop({
      scrollTop: prev.top + delta, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
    });
    if (Math.abs(target - el.scrollTop) >= 1) writeProgrammaticScroll(el, target, 'restore');
  }, [finalizedMessages.length, mountFromResolved, writeProgrammaticScroll]);
  // 每次提交后记下 (会话, 总行数, 上沿),供下一次 render 判断"这次上沿为什么挪了"(见上方判据)。
  // 无依赖数组 = 每次提交都跑,只写三个 ref,不读 DOM。
  useLayoutEffect(() => {
    mountOwnerRef.current = scrollOwnerKey;
    mountLenRef.current = finalizedMessages.length;
    mountFromRef.current = mountFromResolved;
  });

  // Persist scroll position per session so refresh keeps the user where they
  // were (not at top, not at bottom — wherever they were reading).
  const scrollPersistKey = scrollOwnerKey ? `cgui-scroll-${scrollOwnerKey}` : null;
  // 本窗格这个会话的恢复已读取过(值 = scrollOwnerKey)。见下方恢复 effect。
  const scrollRestoredRef = useRef(null);
  // r169 修法 3:保存"跟随中"这个状态,而不是绝对位置 —— 跟随中存「在底部」,在看历史时存位置。
  // 程序滚动(吸底、前插补偿、挂载锚定)造成的位置变化同样记下(原来只在用户手动滚动时记,跟随时
  // 程序写的位置从不保存,切回来恢复的是过期位置)。本窗格切到这个会话后、恢复读取之前一律不写 ——
  // 否则切换途中的钳位 / 吸底事件会盖掉这个会话存着的位置。与存储里现有的值相同就不写;存储里还没有这个
  // 会话的键(本窗格的、旧格式只按会话存的都没有)按「在底部」算 —— 只在底部跟随过的会话不留键(发版前补丁 2)。
  // persistedScrollRef = 存储里这个键现在的值(恢复 effect 读取时播种,之后每次写入同步更新)。
  const persistedScrollRef = useRef(null);
  // 恢复待决:已读取存档、要恢复的位置还没写回(等下一帧)期间 = 那个 scrollOwnerKey;写回后清空(发版前补丁 3)。
  const scrollRestorePendingRef = useRef(null);
  const persistScrollState = (el) => {
    if (!el || !scrollPersistKey || !scrollPersistAllowed({
      ownerKey: scrollOwnerKey,
      restoredOwner: scrollRestoredRef.current,
      restorePendingOwner: scrollRestorePendingRef.current,
    })) return;
    const last = persistedScrollRef.current;
    const value = scrollValueToWrite({
      lastSaved: last?.key === scrollPersistKey ? last.value : undefined,
      reading: userScrolledAwayRef.current,
      scrollTop: el.scrollTop,
    });
    if (value === null) return;
    persistedScrollRef.current = { key: scrollPersistKey, value };
    try { localStorage.setItem(scrollPersistKey, value); } catch {}
  };

  // r275: 跨引擎（WKWebView + Chromium）图片加载滚动锚点保护，不依赖 overflow-anchor。
  // 记录用户在非贴底回看旧消息时的视口锚点元素与相对视口顶缘的布局偏移；
  // 视口上方图片异步 load 完成导致排版增高时，经 writeProgrammaticScroll 按绝对目标自我收敛回补，
  // 原生锚定已推进时 |target - scrollTop| < 1 自动早退，确保阅读位置偏移 <= 4px。
  const readingAnchorRef = useRef(null);
  const relativeOffsetTop = useCallback((el, ancestor) => {
    if (!el || !ancestor) return 0;
    let top = 0;
    let cur = el;
    let steps = 0;
    while (cur && cur !== ancestor && steps < 64) {
      top += cur.offsetTop || 0;
      cur = cur.offsetParent;
      steps += 1;
    }
    if (cur === ancestor) return top;
    // 回退分支：纯布局像素（沿 offsetParent 累加至文档根求差），避免 WKWebView/Chromium zoom 下的 getBoundingClientRect 口径偏差。
    const offsetTopFromDoc = (node) => {
      let acc = 0;
      let p = node;
      let guard = 0;
      while (p && guard < 64) {
        acc += p.offsetTop || 0;
        p = p.offsetParent;
        guard += 1;
      }
      return acc;
    };
    return offsetTopFromDoc(el) - offsetTopFromDoc(ancestor);
  }, []);
  const captureReadingAnchor = useCallback((node) => {
    if (!node || !node.isConnected || node.clientHeight <= 0 || !userScrolledAwayRef.current) {
      readingAnchorRef.current = null;
      return;
    }
    const scrollTop = node.scrollTop;
    const candidates = node.querySelectorAll('[data-message-id], [data-turn-uuid]');
    const list = candidates.length > 0 ? candidates : node.children;
    for (const el of list) {
      if (!el || el.nodeType !== 1 || el.offsetHeight <= 0) continue;
      const top = relativeOffsetTop(el, node);
      if (top + el.offsetHeight > scrollTop + 2) {
        readingAnchorRef.current = { el, viewOffset: top - scrollTop };
        return;
      }
    }
    readingAnchorRef.current = null;
  }, [relativeOffsetTop]);

  useEffect(() => {
    readingAnchorRef.current = null;
  }, [scrollOwnerKey]);

  // r275: 分屏折叠或终端/审查扩大主区导致容器 display:none 时，记录隐藏前滚动位置；
  // 恢复可见后在 rAF 经 writeProgrammaticScroll 还原，防止 WKWebView 将 scrollTop 归零。
  // r303: 若正在执行 cgui:jump-to-turn（退出扩大态跳回合），跳过旧位置还原，防止把刚滚到的目标回合拉回底部。
  const hiddenScrollSnapshotRef = useRef(null);
  const suppressHiddenRestoreRef = useRef(false);
  const pendingJumpExecutorRef = useRef(null);
  const prevHiddenRef = useRef(isHidden);
  useLayoutEffect(() => {
    const wasHidden = prevHiddenRef.current;
    prevHiddenRef.current = isHidden;
    const el = containerRef.current;
    if (!wasHidden && isHidden) {
      const top = el && el.clientHeight > 0 ? el.scrollTop : lastScrollTopRef.current;
      hiddenScrollSnapshotRef.current = {
        scrollTop: Number.isFinite(top) ? Math.max(0, top) : 0,
        atBottom: !userScrolledAwayRef.current,
      };
      return undefined;
    }
    if (wasHidden && !isHidden) {
      if (suppressHiddenRestoreRef.current) {
        suppressHiddenRestoreRef.current = false;
        hiddenScrollSnapshotRef.current = null;
        if (typeof pendingJumpExecutorRef.current === 'function' && el && el.offsetParent !== null) {
          const runNow = pendingJumpExecutorRef.current;
          pendingJumpExecutorRef.current = null;
          runNow();
        }
        return undefined;
      }
      const snap = hiddenScrollSnapshotRef.current;
      hiddenScrollSnapshotRef.current = null;
      if (!snap) return undefined;
      let raf1 = 0;
      let raf2 = 0;
      const restore = (allowRetry) => {
        const node = containerRef.current;
        if (!node || !node.isConnected) return;
        if (node.clientHeight <= 0) {
          if (allowRetry) raf2 = requestAnimationFrame(() => restore(false));
          return;
        }
        const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
        if (snap.atBottom) {
          writeProgrammaticScroll(node, maxTop, 'restore');
          userScrolledAwayRef.current = false;
          setAutoScroll(true);
          readingAnchorRef.current = null;
        } else {
          const target = Math.min(Math.max(0, snap.scrollTop), maxTop);
          writeProgrammaticScroll(node, target, 'restore');
          const away = node.scrollHeight - target - node.clientHeight >= 120;
          userScrolledAwayRef.current = true;
          setAutoScroll(!away);
          captureReadingAnchor(node);
        }
        scrollMaxRef.current = maxTop;
      };
      raf1 = requestAnimationFrame(() => restore(true));
      return () => {
        if (raf1) cancelAnimationFrame(raf1);
        if (raf2) cancelAnimationFrame(raf2);
      };
    }
    return undefined;
  }, [isHidden, writeProgrammaticScroll, captureReadingAnchor]);

  const handleScroll = () => {
    if (!containerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = containerRef.current;
    // 容器隐藏（display:none 致 clientHeight === 0）触发的归零滚动事件一律忽略，保护记忆位置。
    if (clientHeight <= 0) return;
    // 渐进挂载:滚到顶(留一屏余量)就补齐一批更早的行。判据不依赖滚动事件去抖 ——
    // 补齐是幂等的,重复触发只会把批次合并。放在最前面:后面的程序滚动早退分支会吞掉事件。
    if (mountWindowEnabled && mountFromResolved > 0
      && needsExtend({ scrollTop, padPx: clientHeight })) {
      captureMountBefore();
      setMountFrom(extendUp(mountFromResolved, MOUNT_WINDOW_K, finalizedMessages.length));
    }
    // r169:往上挪但挪完仍贴着底(≤2px)是浏览器钳位 / 锚定补偿,不是用户上翻 —— 离底距离一并交给判据。
    const distFromBottom = scrollHeight - scrollTop - clientHeight;
    const movedUp = shouldPauseAutoScroll({ previousTop: lastScrollTopRef.current, currentTop: scrollTop, distFromBottom });
    const previousTop = lastScrollTopRef.current;
    const dynamicTarget = scrollTransactionRef.current?.kind === 'follow'
      ? Math.max(0, scrollHeight - clientHeight)
      : scrollTransactionRef.current?.target;
    const transactionResult = advanceScrollTransaction(scrollTransactionRef.current, {
      previousTop,
      currentTop: scrollTop,
      target: dynamicTarget,
      distFromBottom,
    });
    scrollTransactionRef.current = transactionResult.transaction;
    lastScrollTopRef.current = scrollTop;
    // 上限快照先于程序滚动的早退更新:宽度变化时要拿"变化前"的可滚动上限做等比还原,
    // 而程序吸底同样会改变它,漏记就会用过期基准算出错误位置。
    scrollMaxRef.current = Math.max(0, scrollHeight - clientHeight);
    // 用户向上滚的实际位移优先于尚未回弹的程序滚动标记。旧逻辑先吞掉程序事件，
    // 触控板恰好在这个窗口起手时，第一段上滚也被吞掉，下一 token 又把视口拉回底部。
    if (transactionResult.handled) { persistScrollState(containerRef.current); return; }
    const movedIntoReading = movedUp || transactionResult.userMovedAway;
    if (transactionResult.expired) userScrolledAwayRef.current = distFromBottom > 40;
    else if (movedIntoReading) userScrolledAwayRef.current = true;
    // 向上位移立即上锁；贴底 <40 才解锁。保留迟滞只用于解锁，消除边界抖动。
    if (!transactionResult.expired && !movedIntoReading && distFromBottom < 40) userScrolledAwayRef.current = false;
    // 仅驱动「回到底部」按钮显隐:在看历史且离底 ≥ 120 才显示(r169,与下方内容 / 容器高度观察同一规则)
    setAutoScroll(!shouldShowReturnToBottom({ reading: userScrolledAwayRef.current, distFromBottom }));
    if (userScrolledAwayRef.current) captureReadingAnchor(containerRef.current);
    else readingAnchorRef.current = null;
    persistScrollState(containerRef.current);
  };
  const handleScrollWheel = (event) => { if (event.deltaY < 0) markScrollReading(); };
  const handleScrollPointer = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX >= rect.right - 16) markScrollReading();
  };

  // Restore the saved scroll position when messages first load (or session changes).
  // Only runs once per "session messages loaded" — autoScroll/streaming effect
  // handles live updates without overwriting the restored position.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !scrollPersistKey) return;
    // Only attempt restore once per session's messages-loaded state.
    if (scrollRestoredRef.current === scrollOwnerKey) return;
    if (messages.length === 0 && chatMessages.length === 0) return;
    const legacyKey = selectedSession?.sessionId ? `cgui-scroll-${selectedSession.sessionId}` : null;
    const ownSaved = localStorage.getItem(scrollPersistKey);
    const saved = ownSaved ?? (legacyKey ? localStorage.getItem(legacyKey) : null);
    // r169:「在底部」→ 吸底并继续跟随;纯数字(含旧格式)→ 照旧恢复位置;认不出的值不恢复、不清空。
    const restore = parseSavedScroll(saved);
    // 写入比较的基准 = 存储里这个会话现在的值;两个键都没有按「在底部」算(没有键 = 跟随在底部,见 persistScrollState)。
    persistedScrollRef.current = { key: scrollPersistKey, value: saved ?? SCROLL_SAVED_AT_BOTTOM };
    if (restore) {
      if (ownSaved === null) {
        try { localStorage.setItem(scrollPersistKey, saved); } catch {}
      }
      // 恢复待决:从这里到下一帧写回位置之前不写存档 —— 中间的滚动事件(如容器观察吸底)会用"没在看历史"
      // 把存着的数字位置先盖成「在底部」。scrollRestoredRef 仍在下面同步置位,防止这一帧里重复读取。
      const pendingOwner = scrollOwnerKey;
      scrollRestorePendingRef.current = pendingOwner;
      // Defer to next frame so DOM is laid out
      requestAnimationFrame(() => {
        try {
          if (el && restore.atBottom) {
            // 离开时停在底部跟随 → 回来吸底并继续跟随(离开期间内容变长了,不能按旧的绝对位置放)
            writeProgrammaticScroll(el, Math.max(0, el.scrollHeight - el.clientHeight), 'follow');
            userScrolledAwayRef.current = false;
            setAutoScroll(true);
          } else if (el) {
            const target = Math.min(Math.max(0, restore.top), Math.max(0, el.scrollHeight - el.clientHeight));
            writeProgrammaticScroll(el, target, 'restore');
            const away = el.scrollHeight - el.scrollTop - el.clientHeight >= 120;
            userScrolledAwayRef.current = away;  // AZ3:恢复的位置若不在底部则保持暂停吸底
            setAutoScroll(!away);
            if (away) captureReadingAnchor(el);
            else readingAnchorRef.current = null;
          }
        } finally {
          // 位置与跟随状态都已写回 → 解除待决。只解自己这一次的:期间换了会话、那个会话又进入待决的不动。
          // 放在 finally(r173):上面万一抛错也要解除,否则这个会话的滚动位置在切走之前都不会再保存。
          if (scrollRestorePendingRef.current === pendingOwner) scrollRestorePendingRef.current = null;
        }
      });
    }
    scrollRestoredRef.current = scrollOwnerKey;
  }, [messages.length, chatMessages.length, selectedSession?.sessionId, scrollOwnerKey, scrollPersistKey, writeProgrammaticScroll, captureReadingAnchor]);

  // r169 修法 2:消息列表内容盒或容器的高度一变,按真实几何重算 —— 不在看历史就吸底;「回到底部」
  // 按钮按真实离底距离显隐。按消息状态触发的吸底 effect 看不到不伴随状态变化的增长(回合结束后才
  // 补出的复制按钮、用量行、图片解码、代码高亮),内容在视口下方变长也不产生滚动事件,两处都靠这里补上。
  // 与吸底 effect 同一目标(底部),不会互相拉扯;在看历史时一律不写 scrollTop —— 「加载更早」前插
  // 补偿、渐进挂载锚定、宽度等比搬迁、会话内检索跳转要么发生在"在看历史"期间,要么自己就是带目标的
  // 程序滚动,都不受影响。隐藏窗格(高度 0)量不到几何,跳过。
  const followLayoutChange = useCallback((node) => {
    if (!node?.isConnected || !(node.clientHeight > 0)) return;
    if (!userScrolledAwayRef.current) {
      const target = Math.max(0, node.scrollHeight - node.clientHeight);
      if (Math.abs(target - node.scrollTop) >= 1) writeProgrammaticScroll(node, target, 'follow');
    }
    setAutoScroll(!shouldShowReturnToBottom({
      reading: userScrolledAwayRef.current,
      distFromBottom: node.scrollHeight - node.scrollTop - node.clientHeight,
    }));
  }, [writeProgrammaticScroll]);

  // #4 关右侧面板(监控/文件/…)后会话区空白、往上滑才找得回内容。
  // 关面板 = 本容器变宽 → 每条消息重新折行变矮 → 全文总高缩短。Blink/Gecko 有 scroll
  // anchoring 会自动补偿 scrollTop(实测 Chrome 开面板 3248→3549、关回来 3549→3248),
  // 但这条路**不能按引擎名写死**:overflow-anchor 是随引擎版本变化的能力 —— 较老的
  // WKWebView(Tauri 的 webview)不实现它,scrollTop 原地不动、内容整体位移几百像素,视口就
  // 可能正好停在两条消息之间的空白段,于是"看起来一片空白,上滑就恢复";而 2026-09-13 实测
  // Safari 26 代 WebKit 已经实现(探测为 true,且卸载视口上方内容时它自己会改 scrollTop)。
  // 所以这条按**探测结果**走(见下方 nativeAnchor),不按"哪个引擎"猜。
  // 这里自己补一次锚定:只在【宽度】变化时按比例把位置搬过去。
  // 高度变化(输入框长高/任务清单展开)不做等比搬迁:跟随中由 followLayoutChange 吸底(与吸底 effect
  // 同一目标),在看历史时位置不动、只重算「回到底部」按钮(r169)。
  //
  // 必须走 callback ref 而不是 useEffect([]):SessionDetail 有 EmptyState / loading 两条
  // 早退分支,滚动容器会被销毁重建,一次性捕获的 useEffect 会把 ResizeObserver 留在已经
  // 脱离文档的旧节点上,从第一次切会话起整个修复失效。callback ref 每次挂载都重新接。
  const scrollRoRef = useRef(null);
  const scrollContentObsRef = useRef(null);   // r169:内容盒观察的拆除函数(随容器重挂载重接)
  const setContainerRef = useCallback((node) => {
    containerRef.current = node;
    if (scrollRoRef.current) { scrollRoRef.current.disconnect(); scrollRoRef.current = null; }
    if (scrollContentObsRef.current) { scrollContentObsRef.current(); scrollContentObsRef.current = null; }
    if (!node || typeof ResizeObserver === 'undefined') return;
    // 探测为真的引擎(Blink / WebView2,以及 2026-09-13 实测的 Safari 26 代 WebKit)已经把
    // scrollTop 精确补偿好了,用我们的等比近似值去覆写只会更差;探测为假(返回 false/undefined
    // 的老 WebKit)才由我们自己出手 —— 这能力随版本变,**别把"哪个引擎"写死成前提**。
    // 另外:探测只说明引擎认识这个属性,不保证这个容器此刻锚定一定生效(上面挂载锚点补偿那条
    // 正是为此不依赖探测,改走绝对基准 + 自我收敛);两种判据别混在一起。
    const nativeAnchor = typeof CSS !== 'undefined' && !!CSS.supports?.('overflow-anchor', 'auto');
    let lastWidth = node.clientWidth;
    const ro = new ResizeObserver(() => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const width = node.clientWidth;
      if (width !== lastWidth) {
        lastWidth = width;
        if (!nativeAnchor) {
          const next = resizeScrollTop({
            // 宽度变化不会改 scrollTop,所以实时值就是"变化前"的值,而且永远不陈旧;
            // 只有 prevMax 拿不到实时的,才用快照(其陈旧由 resizeScrollTop 自检)。
            prevTop: node.scrollTop,
            prevMax: scrollMaxRef.current,
            scrollHeight: node.scrollHeight,
            clientHeight: node.clientHeight,
            // 用户没在看历史 → 直接吸底,与吸底 effect 同一目标,不会互相拉扯。
            stickToBottom: !userScrolledAwayRef.current,
          });
          // 差值不足 1px 就不写:避免无谓的 scroll 事件和 transaction 生命周期。
          if (Math.abs(next - node.scrollTop) >= 1) {
            writeProgrammaticScroll(node, next, 'resize');
          }
        }
      }
      scrollMaxRef.current = Math.max(0, node.scrollHeight - node.clientHeight);
      followLayoutChange(node);   // r169:容器高度变化(视口拉高、输入框伸缩、切窗格)同样按真实几何重算
    });
    ro.observe(node);
    scrollRoRef.current = ro;
    // r169 修法 2:内容盒高度观察。容器自己的 RO 只报容器盒子,看不到 scrollHeight 的变化;消息列表的
    // 内容是容器的若干直接子元素(没有单一内容盒),所以逐个观察直接子元素,子元素的增删由
    // MutationObserver 跟上 —— 不改 DOM 结构(选择器、offsetTop 口径、sticky 都不受影响)。
    // 子元素被移除(如回合结束时流式气泡换成历史)不会有 RO 回调,由 MutationObserver 回调补一次重算。
    const contentRo = new ResizeObserver(() => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      followLayoutChange(node);
    });
    for (const child of node.children) contentRo.observe(child);
    const childMo = typeof MutationObserver === 'undefined' ? null : new MutationObserver((records) => {
      for (const record of records) {
        for (const added of record.addedNodes) if (added.nodeType === 1) contentRo.observe(added);
        for (const removed of record.removedNodes) if (removed.nodeType === 1) contentRo.unobserve(removed);
      }
      followLayoutChange(node);
    });
    childMo?.observe(node, { childList: true });
    // r275: 捕获阶段监听消息容器内图片异步 load 完成，仅当用户非贴底回看旧消息且图片位于视口上方时，
    // 按锚点绝对位置自我收敛回补未自动推进的高度增量（跨 WKWebView/Chromium，不依赖 overflow-anchor）。
    let imgAnchorRaf = 0;
    const compensateForAnchor = () => {
      if (!node.isConnected || node.clientHeight <= 0 || !userScrolledAwayRef.current) return;
      const anchor = readingAnchorRef.current;
      if (!anchor || !anchor.el?.isConnected) return;
      const anchorTop = relativeOffsetTop(anchor.el, node);
      const target = clampScrollTop({
        scrollTop: anchorTop - anchor.viewOffset,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
      });
      if (Math.abs(target - node.scrollTop) >= 1) {
        writeProgrammaticScroll(node, target, 'restore');
      }
      scrollMaxRef.current = Math.max(0, node.scrollHeight - node.clientHeight);
    };
    const onMediaLoad = (event) => {
      const target = event?.target;
      if (!target || target.tagName !== 'IMG') return;
      if (!node.isConnected || node.clientHeight <= 0 || !userScrolledAwayRef.current) return;
      const anchor = readingAnchorRef.current;
      if (!anchor || !anchor.el?.isConnected) return;
      const imgTop = relativeOffsetTop(target, node);
      const anchorTop = relativeOffsetTop(anchor.el, node);
      // 仅补偿位于视口上方（或当前阅读锚点之前）的图片高度增量
      if (imgTop >= node.scrollTop + 4 && imgTop >= anchorTop) return;
      compensateForAnchor();
      if (imgAnchorRaf) cancelAnimationFrame(imgAnchorRaf);
      imgAnchorRaf = requestAnimationFrame(() => {
        imgAnchorRaf = 0;
        compensateForAnchor();
      });
    };
    node.addEventListener('load', onMediaLoad, true);
    scrollContentObsRef.current = () => {
      contentRo.disconnect();
      childMo?.disconnect();
      node.removeEventListener('load', onMediaLoad, true);
      if (imgAnchorRaf) { cancelAnimationFrame(imgAnchorRaf); imgAnchorRaf = 0; }
    };
  }, [writeProgrammaticScroll, followLayoutChange, relativeOffsetTop]);

  // Message queue plumbing (#3) — when user types during streaming, the message
  // is queued and dispatched after the current chat finishes. “⚡ 并入”只请求 priority-now，
  // 不打断当前回合；队首持久 barrier 负责与排空互斥。
  // CRITICAL: never use `|| []` inside a zustand selector — that returns a
  // fresh array reference on every render and triggers React error #185
  // "Maximum update depth exceeded" (which blanks the whole page).
  // (sessionQueueKey 已上移到组件顶部声明,避免 effect 依赖数组 TDZ)
  // Model shown in THIS pane's header — the session's own pick, else default.
  // r16-1:本窗格 pin 同样要过白名单(它驱动手机顶部条与上下文明细弹层两个可见位置)。
  const headerPinRaw = modelBySession[sessionQueueKey];
  // r26-F1:全链被 guard 拒(曾有值但都不属于当前 provider)→ 显示固定文案「默认模型」,
  // 绝不显示残留旧模型 id;开机窗口(任何值都没加载过)仍按原样隐藏徽章,不多一条闪显。
  const headerModel = (modelGuard(headerPinRaw) ? headerPinRaw : null) || currentModel
    || ((pinnedModel || historyModel || globalModel) ? '默认模型' : null);
  const messageQueueRaw = useStore((s) => s.messageQueue[sessionQueueKey]);
  const messageQueue = messageQueueRaw || EMPTY_ARRAY;
  const claimDraft = messageQueue.find((item) => item?.claimDraft?.targetPaneId === paneId
    && item.claimDraft.sendable)?.claimDraft || null;

  // 旁问浮窗展开信号:每次发起旁问 +1,BtwWindow 监听后展开(主输入框 /btw 次入口也走它)。
  const [btwOpenSignal, setBtwOpenSignal] = useState(0);
  // 旁问未读数:BtwWindow(收起态无 UI)上报,显示在输入框工具行「旁问」按钮的角标上(方案A)。
  const [btwUnread, setBtwUnread] = useState(0);
  // 旁问 toggle:输入框「旁问」按钮 +1,BtwWindow 内部函数式切换 collapsed(无 open/close 时序 race)。
  const [btwToggleSignal, setBtwToggleSignal] = useState(0);
  // 旁问共享发送:窗口内输入框(主入口,免 /btw 前缀)与主输入框 /btw(次入口)共用。
  // 从原 handleSend 的 /btw 分支整段抽出,逻辑零变化。三条回归守卫逐字保留:
  // ①流式中不改 owner(!streamingRef.current 才 setStreamOwner);
  // ②history 读 chatMessagesRef.current(不读闭包 chatMessages,连续旁问才不读旧值);
  // ③ownerKey/btwSid 发起时闭包捕获(sessionQueueKey/btwSid),不在 fetch 回调里现取。
  const sendBtw = useCallback((rawQ) => {
    const q = String(rawQ || '').trim().replace(/^\/btw\s*/i, '');
    if (!q) return;
    setBtwOpenSignal((n) => n + 1);
    const sel = getLocalSession();
    const btwSid = sel?.sessionId || null;
    const btwCwd = sel?.projectPath || selectedProject?.path;
    const st = useStore.getState();
    const btwModel = String((btwSid && st.modelBySession[btwSid]) || st.currentModel || '').replace(/\[1m\]/i, '');
    const btwUuid = 'btw-' + Date.now();
    // 守卫①:liveVisible 门控——空闲态 owner 为 null 会藏掉气泡,需认领;流式中不动 owner。
    if (!streamingRef.current) setStreamOwner(sessionQueueKey);
    // 守卫②③:读 ref 拿最新 transcript,发起时闭包捕获 sessionQueueKey 做 ownerKey 过滤。
    const btwHistory = chatMessagesRef.current
      .filter((m) => m.type === 'btw' && m.ownerKey === sessionQueueKey && !m.pending && !m.error)
      .map((m) => ({ q: m.question, a: m.text }));
    setChatMessages((prev) => [...prev, {
      uuid: btwUuid, type: 'btw', question: q, text: '', pending: true,
      ownerKey: sessionQueueKey,
      timestamp: new Date().toISOString(),
    }]);
    fetch('/api/chat/btw', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: q, sessionId: btwSid || undefined, cwd: btwCwd, model: btwModel || undefined, history: btwHistory }),
    }).then(async (r) => {
      // 服务端已改 NDJSON 流式({delta}/{done}/{error} 行):逐 delta 追加渲染,对齐主会话
      // 逐块出字;spawn 前失败仍是 500 JSON,统一走 !r.ok 分支。
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || `HTTP ${r.status}`);
      }
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let got = false;
      const handleLine = (line) => {
        if (!line.trim()) return;
        let ev; try { ev = JSON.parse(line); } catch { return; }
        if (ev.delta) {
          got = true;
          setChatMessages((prev) => prev.map((m) => m.uuid === btwUuid
            ? { ...m, text: m.text + ev.delta, pending: false } : m));
        } else if (ev.error) throw new Error(ev.error);
      };
      for (;;) {
        const { value, done: eof } = await reader.read();
        if (value) {
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) { handleLine(buf.slice(0, idx)); buf = buf.slice(idx + 1); }
        }
        if (eof) break;
      }
      handleLine(buf);
      if (!got) throw new Error('模型无回答');
    }).catch((e) => {
      // 已有部分输出时保留半截回答,错误缀在其后(超时/断流不清空已渲染内容)。
      setChatMessages((prev) => prev.map((m) => m.uuid === btwUuid
        ? { ...m, text: (m.text ? m.text + '\n\n' : '') + '旁问失败：' + e.message, pending: false, error: true } : m));
    });
  }, [getLocalSession, selectedProject, sessionQueueKey, setChatMessages, setStreamOwner]);

  // ── 引导注入(设计乙):把一条【已在队列里】的消息推进正在跑的回合,不打断 ────────
  // CLI 原生语义(实测):回合进行中推第二条 user 消息不中断,CLI 在下一个工具结果边界
  // 把它折叠进同一回合。服务端 POST /api/chat/steer 对忙 slot 做 input.push;没有活回合
  // (connecting 窗口 / slot 已转 idle / 队列已关)返回 409。
  // 【设计乙的关键改动】注入成功后**不画本地气泡** —— 用户实测:回合结束后从 jsonl 重排,
  // 引导消息自动落在真实的并入位置、AI 回应成独立新块,终态本来就是对的;而流式期间提前
  // 画的那个气泡贴在上一条用户消息之后、悬在流式块上方 = 错序。所以对话流里它只在回合
  // 结束 reconcile 时从 jsonl 出现;在此之前,它留在队列区换个状态显示。
  // r198:回车 / 并入那一路(自动)请求把这个会话里正在前台跑的任务「全部」转到后台。结果按归一表决定要不要在窗格里
  // 提示一行:await 之后核对本窗格还显示着发送时那个会话才提示(不读全局"当前选中");每次发送最多提示一次。
  const autoMoveToBackground = useCallback(async (sid) => {
    if (!sid) return;
    const result = await useStore.getState().moveToBackground(sid);
    const text = autoMoveNoticeText(result);
    if (text && getLocalSession()?.sessionId === sid) setProviderSwitchNotice({ text, ownerKey: sid, plain: true, ttlMs: 8000 });
  }, [getLocalSession]);
  // r198 回车(用户选定的方案甲):handleSend 忙碌分支把消息照旧放进排队栏(能改能撤,条数 / 顺序 / 状态都不因此改变)
  // 之后调这里,同时请求把这个会话里正在前台跑的任务「全部」转到后台 —— 转走后这一轮不再被命令挡住,结束后排队消息
  // 照现有规则发出。只在会话真在跑(本地流或后台进程)时请求:只是回退进行中、隐藏消息、还没有会话编号的草稿都不请求。
  // Cmd/Ctrl+Enter 由并入被接受后的 steerQueueItem 请求(r223),这里不重复发。单独成函数:忙碌分支的长度被
  // tests/unit/check-scroll-clamp.mjs 的顺序守卫按字数卡着。streamingRef / backgroundPidRef 在调用时才读。
  const autoMoveOnBusyEnter = useCallback((sendOpts, hidden) => {
    if (sendOpts?.steer || hidden || !(streamingRef.current || backgroundPidRef.current)) return;
    void autoMoveToBackground(getLocalSession()?.sessionId);
  }, [autoMoveToBackground, getLocalSession]);
  // r223(接口 3.9.1 / 3.9.4 / 3.9.10):把排队栏的一条消息并入当前回合(Cmd/Ctrl+Enter、⚡)。条目是本地待发 → 状态库 steerNowQueued
  // (写 mode:'now'、新编号,调 /api/chat/steer);是已交给命令行的 queued 队首 → promoteDelivered(接口 3.3,撤回旧编号后以新编号
  // 不带优先级推入)。被命令行收下(steering)后:按交付编号写附件旁存、图片提示、记并入气泡在流里的切口、请求把前台任务转到后台
  // (r198);其余结局按 3.9.10 给提示。全程只用传入的会话键,不读当前选中会话。
  const showQueueNotice = useCallback((ownerKey, text) => {
    if (!text || !ownerKey) return;
    if (paneStillOn(ownerKey)) setProviderSwitchNotice({ text, ownerKey });
    else leaveSessionNotice(ownerKey, text);
  }, [paneStillOn]);
  const onQueueDelivered = useCallback((sessionId, item, { uuid, body } = {}) => {
    const response = body || {};
    const meta = item?.opts?.meta;
    if (uuid && meta?.attachments?.length > 0) {
      // R07:旁存按消息编号索引 —— 交付编号就是命令行写进记录的编号(合批行的 mergedSendUuids / 并入附件的 source_uuid)。
      void persistAttachmentSidecar({
        sessionId,
        payload: { messageId: uuid, text: item.text, attachments: meta.attachments, displayText: meta.displayText || '' },
      }).then(reportAttachmentSidecarResult);
    }
    showImageAttachNotice(sessionId, response.imageAttach); // r193
  }, [reportAttachmentSidecarResult, showImageAttachNotice]);
  const steerQueueItem = useCallback(async (queueKey, queueId) => {
    const st = useStore.getState();
    const item = (st.messageQueue[queueKey] || []).find((q) => q?.queueId === queueId);
    if (!item) return;
    const promote = isDelivered(item);
    // 第二批第 25 条:带 fromReconcile 的本地待发条目并入前要再核,核对接口要会话的工作区路径(窗格还在这个会话上时才取得到)。
    const cwd = paneStillOn(queueKey) ? chatCwdFor(getLocalSession(), st.selectedProject) : null;
    const r = promote ? await st.promoteDelivered(queueKey, queueId) : await st.steerNowQueued(queueKey, queueId, { cwd });
    if (r.outcome === 'steering') {
      const uuid = promote ? r.body?.uuid : r.item?.delivery?.uuid;
      onQueueDelivered(queueKey, item, { uuid, body: r.body });
      if (uuid && paneStillOn(queueKey)) {
        steerAnchorRef.current[uuid.toLowerCase()] = streamingBlocksRef.current.length;
        rememberSteerCache(uuid, {
          steerId: uuid,
          text: item.text,
          steeredAt: Date.now(),
          ...(item.opts ? { opts: item.opts } : {}),
        });
      }
      void autoMoveToBackground(queueKey);
      return;
    }
    if (r.outcome === 'recheck-wait') showQueueNotice(queueKey, QUEUE_NOTICE.reconcilePending);
    else if (r.outcome === 'local' && !promote) showQueueNotice(queueKey, QUEUE_NOTICE.steerNoTurn);
    else if (r.outcome === 'started') showQueueNotice(queueKey, QUEUE_NOTICE.started);
    else if (r.outcome === 'restore') showQueueNotice(queueKey, QUEUE_NOTICE.promoteRejected);
  }, [paneStillOn, getLocalSession, onQueueDelivered, rememberSteerCache, showQueueNotice, autoMoveToBackground]);
  // r223(接口 3.9.2):交付器的窗格侧上下文。页面认为有在跑的回合 = 本窗格还在这个会话上,且流已拿到进程号(连接中的窗口服务端
  // 还没有在跑的回合)或后台进程在跑;状态库另认「排队回合在跑」。交付被回 no-active-turn / internal-turn → 条目已转回本地待发,
  // 这一轮(同一条流、同一个后台进程)里不再交付,免得反复请求;no-active-turn 另清掉回合标记并立即按现有排空检查一次。
  const deliverPauseRef = useRef('');
  const runDeliverer = useCallback(async (sid) => {
    if (!sid || isDraftQueueKey(sid)) return;
    const turnId = () => `${sid}|${streamTurnTokenRef.current}|${activeProcRef.current || ''}|${backgroundPidRef.current || ''}`;
    const r = await useStore.getState().deliverQueued(sid, {
      turnActive: () => getLocalSession()?.sessionId === sid && deliverPauseRef.current !== turnId()
        && ((streamingRef.current && !!activeProcRef.current) || !!backgroundPidRef.current),
      rollbackBusy: () => rollbackBusyFor(rollbackBusyRef.current, sid),
      // 第二批第 24 条:交付器按进程记「旧版命令行不交付」,进程号与上面判在跑回合的同源。
      pid: () => (streamingRef.current && activeProcRef.current) || backgroundPidRef.current || null,
      onDelivered: (item, info) => onQueueDelivered(sid, item, info),
    });
    if (r?.stop !== 'local') return;
    deliverPauseRef.current = turnId();
    if (r.code !== 'no-active-turn') return;
    useStore.getState().clearTurnFlags(sid);
    setTimeout(() => {
      if (getLocalSession()?.sessionId !== sid || streamingRef.current || backgroundPidRef.current || finalizeInFlightRef.current > 0) return;
      if (rollbackBusyFor(rollbackBusyRef.current, sid)) return;
      void shiftForDrain(sid, () => getLocalSession()?.sessionId === sid && !streamingRef.current && !backgroundPidRef.current).then((q) => {
        if (q?.text || isAutoContinueItem(q)) handleSendRef.current?.(q.text ?? '', q.opts || (q.hidden ? { hiddenUserMessage: true } : {}));
      });
    }, 50);
  }, [getLocalSession, onQueueDelivered, shiftForDrain]);

  const handleSend = useCallback(async (prompt, opts = {}) => {
    // onQueued 是 onEnqueueFailure 的对称件(PLAN §1.2.4):发送方回报三态,调用方不用
    // 靠 isStreaming 猜忙不忙 —— isStreaming 说的是"本条 turn 还在产出",而入队判据是
    // "会话忙不忙"(下面那道门读 streamingRef/backgroundPidRef),两者并不等价。
    const { reattachPid, expectedTurnEpoch = null, appendSystemPrompt, hiddenUserMessage = false, meta, onEnqueueFailure, onQueued, autoContinueDenialId = null, displayText: optDisplayText = null, noAttachments = false } = opts;
    const isAutoContinue = typeof autoContinueDenialId === 'string' && autoContinueDenialId.trim().length > 0;
    // r208:发起这条消息的会话此刻显示的消息(数组引用),函数一进来、任何等待之前同步取。下面「这一轮开始前已有几轮回复」
    // (turnsBefore)、历史模型(_hist)、入队快照(_queueOwner)都从它取:它们在剥思考块 / 拍文件快照的等待之后,那时用户可能
    // 已把窗格切到别的会话,现读窗格会拿到那个会话的消息。剥思考块只去掉思考内容、不改轮数与模型,用等待前的这份结果相同。
    const originMessagesAtStart = getLocalMessages();
    // r207:发送开头那份消息左边还有没有更早的页(回合结束 peek 只取最后一页,据此把页里的回合数换回整份的口径)。
    const originHasOlderAtStart = pagingHasOlder(useStore.getState().historyPagingByTab?.[paneIndexNow()], getLocalSession()?.sessionId);
    // 自动标题的素材(下面每一处 POST /api/chat/title 的触发条件与 firstUser 都用它,不直接用 prompt):
    // 隐藏发送(点卡片处理跨会话消息、工具重做、队列隐藏条目及它们的自动重发)与自动续跑不是用户写的话,不拿去起标题;用户手打的它就是 prompt。
    const autoTitlePrompt = isAutoContinue ? '' : xsAutoTitlePrompt(prompt, opts);
    // Intercept the /remote-control (alias /rc) command. It CANNOT be sent
    // through `claude -p` — slash commands are interactive-only and the CLI
    // rejects them ("isn't available in this environment"). Instead we launch
    // `claude --remote-control --resume <id>` in a real terminal (TTY required)
    // so the Claude mobile app can take over; the GUI keeps syncing via jsonl.
    // 提升到 handleSend 顶层:流式循环内(本 if 块外)的留存副本、撤掉本地气泡等处要引用它们,
    // 声明在块内会 ReferenceError 炸掉整轮流式(v0.2.175 回归)。
    let userMsgUuid = null;
    let userMsgTimestamp = null;
    // r216:本条消息的编号(交给命令行写成提问行的 uuid)。
    // 同上提升到顶层:交付门与收尾注销交付(finally)都要用。只有带气泡的发送才有,隐藏发送与重接为 null。
    let userMessageUuid = null;
    // r223(接口 3.9.1):这次发送被服务端回 409 queued-turn-running 退回队列(命令行正在处理排队的消息)—— 收尾时不算这一轮结束。
    let queuedTurnBounced = false;
    if (!reattachPid && !hiddenUserMessage) {
      const cmd = (prompt || '').trim().toLowerCase();
      if (cmd === '/remote-control' || cmd === '/rc' || cmd === 'remote-control') {
        const sel = getLocalSession();
        const rcCwd = sel?.projectPath || selectedProject?.path;
        if (!sel?.sessionId) {
          confirmDialog('请先发送至少一条消息以创建会话，然后再输入 /remote-control 开启手机远程控制。');
          return;
        }
        try {
          const r = await fetch('/api/remote-control', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: sel.sessionId, cwd: rcCwd }),
          });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error || r.status);
          useStore.getState().setRemoteControl(sel.sessionId, true);
          confirmDialog('远程控制已激活（后台运行，无终端窗口）。\n手机用 Claude App 接管此会话；电脑端 GUI 会自动同步消息。\n输入框已锁定，避免双写——点输入框上方的「收回控制」按钮（或顶栏的「已激活」按钮）可收回。\n（需官方 Anthropic 端点 + claude.ai 订阅登录）');
        } catch (e) {
          confirmDialog('开启远程控制失败：' + e.message);
        }
        return;
      }
      // /btw 旁问:CLI 的 /btw 是交互式专属(stream-json 通道实测被回 "isn't
      // available in this environment")。GUI 拦截后走 /api/chat/btw(headless
      // fork:--resume+--fork-session+--no-session-persistence),回答带会话上下文
      // 但零污染主会话。答案以"旁问"气泡插入本地视图,不进历史;不占用主流式通道,
      // 主回合进行中也可旁问(这正是 /btw 的用途)。
      if (cmd === '/btw' || cmd.startsWith('/btw ')) {
        const q = String(prompt || '').trim().replace(/^\/btw\s*/i, '');
        if (!q) {
          confirmDialog('用法：/btw <问题>\n旁问一个问题——不打断当前工作、不写入会话历史。');
          return;
        }
        // 次入口:走共享 sendBtw(展开浮窗 + 发起旁问);逻辑与窗口内输入框一致。
        sendBtw(q);
        return;
      }
      // r345: /side 最前端拦截（早于 streamingRef/backgroundPidRef 排队检查），不进当前主会话排队队列。
      if (cmd === '/side' || cmd.startsWith('/side ')) {
        const sel = getLocalSession();
        if (!sel?.sessionId || sel?.draft) {
          useStore.getState().showSideBranchNotice({ tone: 'warn', text: '请先在当前会话发送至少一条消息，再使用 /side 开启支线会话。' });
          return;
        }
        const q = String(prompt || '').trim().replace(/^\/side\s*/i, '').trim();
        const st = useStore.getState();
        const projectHash = sel.projectHash || selectedProject?.hash || '';
        const res = await st.createSideBranch({ parentSessionId: sel.sessionId, projectHash });
        if (!res?.ok) {
          if (!res?.busy) st.showSideBranchNotice({ tone: 'error', text: res?.error || '创建支线会话失败' });
          return;
        }
        if (q) pendingSideBranchInitialPrompt.set(res.sessionId.toLowerCase(), q);
        const branchObj = {
          sessionId: res.sessionId,
          projectHash,
          projectPath: sel.projectPath || selectedProject?.path || '',
          firstPrompt: res.title || q || '',
        };
        const opened = st.openSessionInSplit(branchObj, { sourcePaneIndex: paneIndexNow(), projectHash });
        if (!opened?.ok && q) pendingSideBranchInitialPrompt.delete(res.sessionId.toLowerCase());
        return;
      }
      // Defense-in-depth: ChatInput already locks the composer when the session
      // is under remote control, but handleSend can be reached by other paths.
      // A new `-p` turn here would double-write the RC pty's session jsonl.
      const lockedSid = getLocalSession()?.sessionId;
      if (lockedSid && useStore.getState().remoteControlled[lockedSid]) {
        confirmDialog('此会话已交给手机远程控制，输入框已锁定。点输入框上方的「收回控制」按钮收回后再发送。');
        return;
      }
    }
    // 编辑重发(#4):若存在待回滚目标,此刻才执行破坏性回退——还原文件 + 裁剪历史,
    // 然后把(可能已编辑过的)文本作为新一轮发出。复用 handleRollback('both') 的成熟
    // 路径(trim/文件还原/重发),避免重复逻辑。必须先清待回滚再调用,防止重发递归。
    if (!reattachPid && !hiddenUserMessage && !isAutoContinue && pendingEditRef.current && handleRollbackRef.current) {
      const pending = pendingEditRef.current;
      setPendingEditRollback(null);
      handleRollbackRef.current(pending.msg, { mode: 'both', resendText: { prompt, options: opts } });
      return;
    }
    // handleRollbackRef 尚未就绪(极短的首渲窗口):清掉待回滚,继续走正常发送兜底,
    // 避免静默吞掉这次发送。自动续跑不触发也不清空待编辑回滚状态。
    if (!isAutoContinue && pendingEditRef.current && !handleRollbackRef.current) setPendingEditRollback(null);
    // On a normal send, gate against duplicate streams and enqueue overflow.
    // On reattach, the caller is the backgroundPid effect — we WANT it to take
    // over the stream, so skip the gate and the prep work (no user bubble,
    // no checkpoint, no provider-mismatch strip, no POST /api/chat).
    // H 转后台:backgroundPid 有值=本会话回合仍在服务端跑(streamingRef 已被 detach 置 false)。
    // 也要入队——否则直发会 --resume 同一 jsonl 与后台回合双写(server 只复用 idle slot,
    // busy slot 会另起进程)。队列在后台回合完成时由 backgroundPid 轮询分支排空(见 poll)。
    // 设计乙(用户实测后定稿):回合进行中裸 Enter 直发【一律入队】,与 0.2.283 行为一致。
    // 0.2.284 曾让手打消息默认走无打断注入(steer),用户实测打回:注入本身没问题(回合
    // 结束后从 jsonl 重排,位置与独立回应块都正确),但流式期间提前画的本地气泡会贴在上
    // 一条用户消息之后、悬在流式块上方 = 错序。故默认退回排队,注入改为【显式动作】——
    // 队列条目上的「⚡ 并入」按钮(handleAccelerate)。
    // forceSend(回滚/重做的重发 = 有意打断替换)照旧连这道门都不进。
    // r188:回退进行中(停回合、等裁剪的那几秒)普通发送同样进排队,由重发那一轮的收尾排空。
    // r196:这个会话的队首正在自动发出(后台排空)→ 手打的也进排队、排在它后面,不直接发。入队后补写入队快照 owner(入队那句的
    // 写法有源码守卫锁着,另写一次;同一个同步段里,后台排空插不进来;写不进就没有快照,后台不发它,等用户回来由窗格发)。
    const bgSendAhead = (useStore.getState().messageQueue[sessionQueueKey] || []).some((q) => q?.steerState === 'bg-sending');
    const stampQueueOwner = (q) => useStore.getState().setQueueItemOwner(sessionQueueKey, q.queueId, queueOwnerSnapshot(chatCwdFor(selectedSession, selectedProject), selectedSession?.projectHash, getLocalMessages()));
    // r223(接口 3.9.1):会话有「排队回合在跑」标记(命令行自己开始了排队那一轮)同样进排队。
    // 进队列的那份 opts:浅拷贝,去掉只属于这一次调用的回调;只剥进队列这份克隆的整图预览(内存预览不动),否则超 localStorage
    // 配额被硬拒。忙碌入队与 r223 的 409「排队回合在跑」放回队列两处共用。
    const persistableQueueOpts = () => {
      const queueOpts = { ...opts };
      delete queueOpts.onEnqueueFailure; delete queueOpts.onQueued; delete queueOpts.fromComposer;
      if (queueOpts.meta) queueOpts.meta = attachmentMetaForPersistence(queueOpts.meta);
      return queueOpts;
    };
    const queuedTurnAhead = !!(selectedSession?.sessionId && useStore.getState().queuedTurnRunning[selectedSession.sessionId]);
    if (!reattachPid && !opts.forceSend && (streamingRef.current || backgroundPidRef.current || rollbackBusyFor(rollbackBusyRef.current, sessionQueueKey) || bgSendAhead || queuedTurnAhead)) {
      const queuedAt = Date.now();
      const queueOpts = persistableQueueOpts();
      const queued = useStore.getState().enqueueMessage(sessionQueueKey, { text: prompt, queuedAt, hidden: !!hiddenUserMessage, opts: queueOpts });
      if (!queued) {
        // r149 S6:同首页那处 —— 自动腾空间重试后仍失败才会到这里;没带附件时不提附件。
        const message = queueSaveFailedNotice({ hasAttachments: (queueOpts.meta?.attachments?.length || 0) > 0, inSession: true, fromComposer: !!opts.fromComposer });
        onEnqueueFailure?.(message);
        setProviderSwitchNotice({ text: message });
        return;
      }
      stampQueueOwner(queued); // r196
      onQueued?.(queued);
      autoMoveOnBusyEnter(opts, hiddenUserMessage); // r198
      // r223:先入队保底(上面),再交给命令行。Cmd/Ctrl+Enter → 并入当前轮(mode:'now',写在已有 now 条目之后,调 /api/chat/steer);
      // Enter → 交付器按条件与先进先出以 later 交给命令行(接口 3.1),不满足条件的留本地待发,行为与改动前相同。
      if (opts.steer && !hiddenUserMessage && !rollbackBusyFor(rollbackBusyRef.current, sessionQueueKey)) void steerQueueItem(sessionQueueKey, queued.queueId);
      else void runDeliverer(sessionQueueKey);
      return;
    }

    // r31-goal-optimistic:/goal 真正发出(已过排队门,且非 reattach/隐藏回显)才亮乐观常驻条。
    // 排队中返回不走此段 ⇒ 排队不亮;历史记录到达后切回历史驱动并清乐观态(见上方 effect)。
    if (!reattachPid && !hiddenUserMessage) {
      const _gc = parseGoalCommand(prompt);
      if (_gc) setOptimisticGoalState(
        _gc.type === 'clear'
          ? null
          : { ownerKey: sessionQueueKey, goal: { met: false, sentinel: true, condition: _gc.condition } },
      );
    }

    // 只有真正开始新的空闲回合才恢复 following；忙碌 Enter 排队/并入不清阅读意图。
    if (!reattachPid) {
      userScrolledAwayRef.current = false;
      scrollTransactionRef.current = null;
      setAutoScroll(true);
    }

    // r178:本会话的键(队列键 + 真实 sessionId),撤上一轮本地提示时按它认归属。
    const noticeOwnerKeys = [sessionQueueKey, selectedSession?.sessionId];
    // r178:不画用户气泡的新回合(隐藏续跑消息:工具局部重做、计划执行等)同样撤掉上一轮的本地提示;
    // 画气泡的发送在 pushBubble 里与气泡同一次更新撤。reattach 是接着同一回合,不撤。
    // r246:切走时暂存的上一轮提示一并撤掉,切回时不再补回。
    if (!reattachPid && hiddenUserMessage) dropStashedLocalNotices(noticeOwnerKeys);
    if (!reattachPid && hiddenUserMessage) setChatMessages((prev) => dropLocalNoticesOf(prev, noticeOwnerKeys));

    // 本次真正起流的 generation。必须在任何 await、updateStreaming(true) 和用户消息写入前
    // 同步抢占；否则旧回合 finally 的落盘轮询会在本回合尚未拿到 pid 时误判为“没有新回合”。
    const streamTurnToken = ++streamTurnTokenRef.current;
    const isCurrentTurn = () => isCurrentStreamTurn(streamTurnTokenRef.current, streamTurnToken);
    const paneSwitchCountAtSend = paneSwitchCountRef.current; // r177:POST 返回后的让位判据用
    // r213:本次发送的停止记号,只属于这一次发送(重接流为 null)。每次起流时换掉上一次的;拿到进程号时
    // (认领或让位)消费并清掉,发送失败 / 没起进程的在收尾里清掉。started = 拿到的进程号与本流身份。
    const preStartStop = reattachPid ? null : { token: streamTurnToken, switchCount: paneSwitchCountAtSend, requested: false, started: null };
    preStartStopRef.current = preStartStop;

    const cwd = selectedSession?.projectPath || selectedProject?.path;
    // Note: previously this function had a blocking `confirm()` for git preflight.
    // That dialog could appear behind other modals or get auto-suppressed by
    // browsers, leaving sends silently stuck. Git preflight is now opportunistic
    // and non-blocking — kicked off in the background, never gates the send.
    // (User can still run git init manually anytime.)

    const isCompact = /^\/compact\b/.test(String(prompt || '').trim());
    const isClear = /^\/clear\b/.test(String(prompt || '').trim());
    // r68 种回:取出切走时存的直播快照(取出即删,见 utils/reattach.js takeStreamSnapshot)。
    // 无条件取、只在 reattach 时用 —— 普通发送 = 用户开了新回合,上一回合遗留的快照一律
    // 作废(#26 会话常驻让整个会话共用一个 pid,pid 认不出跨回合的陈旧快照)。
    const _snap = takeStreamSnapshot(selectedSession?.sessionId);
    const seed = reattachPid ? _snap : null;
    // 本回合是否"已种回"。let 而非 const:服务端报 earlyLines 溢出时要就地作废(见流内
    // early_overflow 分支)。它是本修唯一的语义开关 —— reattachStream 从"是不是 reattach"
    // 变成"是不是【无快照的】reattach",一处赋值同时翻开三个既有渲染门。
    let seeded = !!seed;
    // CJ-4:本回合计时起点。r65:reattach 接管的是一个【早已在跑】的回合,无条件重置为
    // now 会让耗时从 0 重新计(用户明明已等了几秒)。改取该会话的 detach 时刻(切走/转后台/
    // 上一段流收尾时记的,恒 ≤ now),使耗时接续、不跳回 0;无记录才回落 now。首发仍取 now。
    // r68:有快照时用快照里的原始起流时刻,耗时严格接续(比 detach 时刻更准)。
    // r141:uuid 集合按【一条流】一个生命周期。普通发送(新回合)无条件复位;seeded reattach 是
    // 同一回合的续挂 —— 复位会把原流已收到的 uuid 丢掉,那个回合的判据① 静默失效、退化到 ②③。
    if (!reattachPid) roundUuidsRef.current = new Set();
    // r251:速率缓存只记本流新收到的 uuid(重接不清 roundUuidsRef,不能拿它整批写缓存,否则历史回合被覆写成同一速率)
    const streamOwnUuids = new Set();
    streamStartRef.current = seed?.streamStart
      || (reattachPid && detachTsBySidRef.current[selectedSession?.sessionId]) || Date.now();
    // r146 R2:本流自己的起流时刻(闭包常量)。streamStartRef 是【窗格级】的:切到别的会话后,
    // 那边的 reattach 会把它改写成别的会话的起点。本流迟到的 finally 若再读它去写直播快照,
    // 别的会话的起点就成了本会话的历史截断口径(切回时已落盘的回复被整段藏掉、计时从别人的
    // 起点算 = 用户实报的「Connecting… 14m33s」)。快照一律用这个值。
    // r177:let —— 没有快照的重接收到 replay_complete 升级成种回档时,改成服务端给的回合开始时刻。
    let turnStreamStart = streamStartRef.current;
    // r182:写留存表(utils/retainedCopies.js)。会话键、起流时刻、提示词一律取本流闭包里的值,
    // 不读「当前选中的会话」(写表时用户可能已切到别的会话)。提示词只在本流由页面发起时有。
    const retainedPromptOfStream = () => (!reattachPid && userMsgUuid && typeof prompt === 'string'
      ? { text: prompt, sentTs: Date.parse(userMsgTimestamp) || turnStreamStart, localUuid: userMsgUuid }
      : null);
    // r191:可选的 over 只覆盖 srcUuids / roundStartTs(重接的流按本轮提示词时间定位);不传时逐字照旧。
    const retainStreamCopy = (kind, turnCopy, over = null) => addRetained(streamSid || sessionQueueKey, makeRetainedEntry({
      kind, ownerKey: streamSid || sessionQueueKey, turn: turnCopy,
      srcUuids: [...roundUuidsRef.current], roundStartTs: turnStreamStart, stopTs: Date.now(),
      prompt: retainedPromptOfStream(),
      ...(over && Array.isArray(over.srcUuids) ? { srcUuids: over.srcUuids } : {}),
      ...(over && Number.isFinite(over.roundStartTs) ? { roundStartTs: over.roundStartTs } : {}),
    }));
    updateStreaming(true);
    // r270(R198-2PANE): 登记本窗格正在消费该会话的流,防止同页另一窗格 auto-reattach 互踢
    let myPaneStreamUnreg = null;
    let myPaneStreamKey = null;
    const unbindMyPaneStream = () => {
      const fn = myPaneStreamUnreg;
      myPaneStreamUnreg = null;
      myPaneStreamKey = null;
      if (fn) {
        if (unregPaneStreamRef.current === fn) unregPaneStreamRef.current = null;
        fn();
      }
    };
    const bindPaneStream = (key) => {
      unbindMyPaneStream();
      releasePaneStreamReg();
      if (!key) return;
      const fn = registerActivePaneStream(key, paneStreamTokenRef.current);
      myPaneStreamUnreg = fn;
      myPaneStreamKey = key;
      unregPaneStreamRef.current = fn;
    };
    bindPaneStream(sessionQueueKey);
    // I4:本次流的归属会话(draft 时是 draft-key,init 收到真 id 后会在下面升级)。
    setStreamOwner(sessionQueueKey);
    // 新回合开始必清上一次 /stop 的响应 ref:上轮 finally 若因异常没读到就清,陈旧 promise
    // 会被本回合 finally 当成"本次停止的保留项",按上一轮的 keptToolUseIds 排除收尾。
    stopKeptRef.current = null;
    setStopping(false); // r119:新回合开始,上一轮的「停止中」作废(连点停止后马上再发也不残留)
    // BF-1:记录历史截断点 —— 流式期间任何历史重拉都会拉到本回合半成品,渲染层据此丢弃。
    // reattach 改为不截断(resolveStreamHistCutoff):{ sinceTs: detachTs } 是按 turn 粒度过滤的,
    // 而一条 turn 的时间戳取本回合【第一条】assistant 记录的时间(必早于 detach)⇒ 在跑的整个
    // turn 从来没被截掉,再叠加 earlyLines 重放出的流式气泡 = 同一段内容画成两个气泡。改为
    // 「历史(jsonl)单一来源画、reattach 不画自己的气泡」(下面 setReattachStream + 渲染门)。
    // r68:命中快照 ⇒ 本流按【普通发送】渲染(自己画气泡 + 按 sinceTs 截断历史),
    // reattachStream 只留给"无快照的 reattach"那条退化路径。
    setReattachStream(!!reattachPid && !seeded);
    // r191:尾巴的状态按「本流闭包 + 窗格」存:令牌认本流,异步回调里不读当前选中的会话。
    const tailToken = {};
    let tailLive = !!reattachPid && !seeded;
    setReattachTail(tailLive ? { ...makeReattachTail(sessionQueueKey), tok: tailToken } : null);
    const tailUpd = (fn) => { if (tailLive) setReattachTail((t) => (t && t.tok === tailToken ? fn(t) : t)); };
    // r191:此刻是不是没有快照的重接(seeded 会被 replay_complete 升级 / early_overflow 降级改写)。停止时
    // 「不推本地副本」与收尾的「保证读回」共用这一个判据 —— 跟着流的形态走,不跟着画不画尾巴走。
    const unseededReattach = () => !!reattachPid && !seeded;
    setStreamHistCutoff(resolveStreamHistCutoff(!!reattachPid, Date.now(), seed?.cutoff));
    setCompacting(isCompact);
    // 种回:首帧就带上切走前已流出的全部内容,不闪空(缓冲闭包侧的同款恢复见下方 try 内)。
    setStreamingText(seed?.text || '');
    setStreamingThinking(seed?.thinking || '');
    setStreamingToolCalls(seed?.toolCalls || []);
    setStreamToolResultIds(EMPTY_ARRAY);
    setStreamingBlocks(seed?.orderedBlocks || []);
    // r65:本流产出信号复位(reattach 与首发都从"尚未见产出"起算)。
    // r68:有快照 = 已有产出,直接置位(防"种回后又被接管/三振退回无快照 reattach"时状态位不一致)。
    setSawModelOutput(!!seed);
    setLiveTokenRate(null);
    // ⚡引导的流式切口(锚点表)也随快照回来:关窗格会卸载组件、锚点丢,不带就只能回落
    // "切在末尾",引导气泡位置偏(内容不丢)。合并而不是覆盖:别动本会话其他回合的锚点。
    if (seed?.steerAnchors) steerAnchorRef.current = { ...steerAnchorRef.current, ...seed.steerAnchors };
    // r308:本流专属已吸收并入列表(与 orderedBlocks 同级存在流闭包里,绝不从窗格级 ref 回读,防切走丢失与跨会话串扰)。
    const streamAbsorbedSteers = Array.isArray(seed?.absorbedSteers) ? [...seed.absorbedSteers] : [];
    setAbsorbedSteers(streamAbsorbedSteers.length ? [...streamAbsorbedSteers] : EMPTY_ARRAY);
    setLiveStatus(null);
    setAuditChecking([]); // r151a:新回合开始,上一回合残留的「正在审核」作废
    // 输入预测(A):新回合开始,上一回合的建议作废(reattach 是同一回合的续播,不清)。
    // 只清本会话的两个 key,别的会话的建议不受影响(store 是全局 map)。
    if (!reattachPid) useStore.getState().clearPromptSuggestion(sessionQueueKey, selectedSession?.sessionId);
    // 本回合是否开启输入预测(A):三态。原值上送,'auto' 由 server 按 settings.json 的
    // ANTHROPIC_BASE_URL 定(第三方关、官方开)—— 那份判据客户端够不着。server 在 result
    // 后留 4s 等待窗收建议,窗外才到的走 WS 兜底(prompt-suggestion-bg)入位。
    // 本地这份 suggestOnClient 只用来决定要不要显示"正在预测下一步输入…"这行状态,
    // 用 providerHint 近似同一判据;万一与服务端结论不一致,后果仅是这行文案多显/少显。
    const _suggestPref = useStore.getState().promptSuggestions;
    const suggestOnClient = _suggestPref === 'auto'
      ? (useStore.getState().currentProvider?.providerHint || 'anthropic') === 'anthropic'
      : _suggestPref === true;

    if (!reattachPid && !hiddenUserMessage) {
    // Push the user bubble IMMEDIATELY so multi-turn sends don't appear to
    // "swallow" the user's message. r228:发送前不再拍文件快照(文件还原改用命令行自己的备份),
    // 气泡也不再为拍快照或大目录询问推迟。
    userMsgUuid = 'chat-user-' + Date.now();
    userMsgTimestamp = new Date().toISOString();
    // r216:每次调用新生成一个编号(自动重试、忙碌退回重排后再发都是新的调用 = 新编号;不从排队条目或 opts 继承:
    // 命令行对出现过的编号整条忽略)。气泡与请求体都用这一个。登记交付:POST 之前过交付门,
    // 回退能拦下还没发出的这次。r217:不再取前一条的编号(prevPromptUuid;「本来就不在」改由服务端的交付账本判定)。
    userMessageUuid = newMessageUuid();
    trackDelivery(userMessageUuid);
    // r146 R1:用户气泡一律带 ownerKey(发起时的会话键)。原来不带,可见性就退化成"本窗格当前
    // 消费的流是谁"(localEntryVisible 无 ownerKey 分支)—— 当时气泡多半要等发送前拍快照那一次往返才画,
    // 这段时间里切到一个有回合在跑的会话,推迟的气泡就落进了那个会话的窗格(用户实报:别的会话的消息出现在当前会话底部)。
    // 落地前仍复查一次:窗格已经不是发起会话 → 不写进窗格,改存进 r118 的按会话暂存,切回原会话时
    // 由既有对账补回 / 撤除(与切走时暂存在途气泡同一条路)。
    const bubbleOwnerKey = sessionQueueKey;
    const pushBubble = () => {
      const bubble = {
        uuid: userMsgUuid, type: 'user', ownerKey: bubbleOwnerKey,
        timestamp: userMsgTimestamp,
        text: isAutoContinue ? (optDisplayText || '已放行并继续执行') : prompt,
        // r216:回滚按它定位(uuid 仍是 chat-user-…:多处代码靠这个前缀判断「还没写进记录」)
        messageUuid: userMessageUuid,
        // L3: 附件卡片渲染数据。displayText 是去附件标签后的纯文本(气泡显示用),
        // attachments 用于渲染缩略图/文件名卡片。prompt(text)仍是给 CLI 的完整 outbound。
        attachments: (noAttachments || isAutoContinue) ? undefined : meta?.attachments,
        displayText: isAutoContinue ? (optDisplayText || '已放行并继续执行') : (optDisplayText || meta?.displayText),
      };
      dropStashedLocalNotices(noticeOwnerKeys); // r246:新一轮开始,切走时暂存的上一轮提示不再补回(窗格已切走也要撤)
      if (!paneStillOn(bubbleOwnerKey)) { stashUserBubbles(bubbleOwnerKey, [bubble]); return; }
      // r178:新一轮开始 → 撤掉本会话上一轮留下的本地提示(报错块 / 空回复提示 / 花费上限),
      // 否则新回合存盘后旧提示排到新回合后面,连续报错时两块叠在一起。
      setChatMessages((prev) => [...dropLocalNoticesOf(prev, noticeOwnerKeys), bubble]);
    };
    pushBubble();
    // L4:所有附件 sidecar 先进入持久 outbox，再尝试 POST。draft 先以会话 ownerKey
    // 记账，init 拿到真实 sid 后统一绑定；真实 session 发送也走同一条可靠链。
    if (!noAttachments && !isAutoContinue && meta?.attachments?.length > 0) {
      // R07:messageId 用本条人工消息的身份(此时是本地 uuid;CLI 落盘的 uuid 不同,
      // 读回由旧 textHash 条目兜底)。并入路径的 uuid 与落盘一致,走身份索引。
      const payload = { messageId: userMsgUuid, text: prompt, attachments: meta.attachments, displayText: meta.displayText || '' };
      const sid = selectedSession?.sessionId;
      void persistAttachmentSidecar({
        ownerKey: sid ? null : sessionQueueKey,
        sessionId: sid || null,
        payload,
      }).then(reportAttachmentSidecarResult);
    }

    // Provider-switch guard: when cc switch routes the backend to a different
    // provider than what generated the last assistant turn's thinking block,
    // the new backend rejects the resumed history with `400 Invalid signature
    // in thinking block`. Strip thinking blocks from the on-disk jsonl before
    // the CLI calls --resume so the conversation continues seamlessly.
    try {
      const sid0 = selectedSession?.sessionId;
      if (sid0 && selectedSession?.projectHash) {
        // Does the on-disk history actually carry thinking blocks worth stripping?
        const persisted = getLocalMessages();
        const hasAnyThinking = persisted.some((m) => m.type === 'turn' && (
          (Array.isArray(m.thinking) && m.thinking.length > 0)
          || (Array.isArray(m.blocks) && m.blocks.some((b) => b?.type === 'thinking'))
        ));
        // histProv = the provider those turns were RECORDED under (NOT inferred
        // from the model name — mimo relays claude-* names and would be misread as
        // 'anthropic', so a mimo→official switch silently skipped the strip and the
        // CLI hit "400 Invalid signature in thinking block" on --resume).
        const histProv = useStore.getState().lastProviderBySession?.[sid0] || null;
        const currProv = useStore.getState().currentProvider?.providerHint || 'anthropic';
        if (hasAnyThinking && histProv && histProv !== currProv) {
          try {
            markSelfWrite(sid0);
            const res = await runHistoryOp(sid0, 'strip-thinking', { projectHash: selectedSession.projectHash });
            markSelfWrite(sid0);
            if (res.ok) {
              await fetchMessagesForTab(
                sid0, selectedSession.projectHash, { silent: true },
              );
              // Only surface the banner when we actually stripped something —
              // otherwise the user sees "已剥离 0 条" which is misleading
              // (the call was an idempotent no-op against an already-clean file).
              const stripped = res.data?.report?.strippedBlocks || 0;
              if (stripped > 0) {
                setProviderSwitchNotice({
                  text: `切换到 ${currProv}：已剥离 ${stripped} 条历史思考块（${histProv} 签名，新后端不认）。备份入口见右下角提示（在文件管理器中显示）`,
                });
              }
            }
          } catch {}
        }
      }
    } catch {}
    } // end if (!reattachPid && !hiddenUserMessage)

    // Did this turn actually emit assistant content? Declared out here (not in
    // the try) so the finally can read it: gates the post-stream poll so an
    // empty/errored turn — which never gets a jsonl twin — neither waits on one
    // nor has its local ⚠️/❌ notice cleared.
    let producedReply = false;
    // r119:历史(jsonl)接管、本地副本已被清掉。收尾那条"推一条本地副本"的气泡进了
    // transition(低优先级):万一落盘轮询(await 之后)先把本地副本清了,延迟提交的那次
    // 追加会被 React 重放到清空之后 → 同一条回复画两遍(本地副本 + jsonl 孪生)。据此加闩:
    // 清过之后不再补。清之前提交的照旧由那次清理掉,行为不变。
    let localCopiesCleared = false;
    let awaitingDeliveryGate = false;
    // Count of assistant turns already in the persisted jsonl BEFORE this round.
    // The finally uses this (not a text match on the prompt) to detect when THIS
    // round's reply has landed: a repeated prompt (e.g. "继续") would make a
    // text-based check match a PRIOR round's turn and clear the new reply early.
    // r208:按发送开头那份快照数(originMessagesAtStart,见 handleSend 开头),不在上面剥思考块的等待之后现读窗格。
    let turnsBefore = 0;
    try { turnsBefore = (originMessagesAtStart || []).filter((m) => m.type === 'turn').length; } catch {}
    // 提升到 try 外:用户中途按停止(AbortError)时,catch 需要读到已流式累积的内容
    // 才能把它保留成气泡,而不是连同用户消息一起丢弃(#6)。
    let accumulatedText = '';
    let accumulatedThinking = '';
    let currentToolCalls = [];
    let orderedBlocks = [];  // [{ type, blockIndex, content?, toolCall? }, ...]
    // r176:本回合命令行发过「接口报错」合成消息(is_api_error_message)。报错分支据此不再
    // 另加一块重复的本地 ❌ 块,动作与提示改标在循环后 push 的本回合副本上。
    let sawApiErrorMessage = false;
    let apiErrorUi = null;   // deriveApiErrorUi 的结果,只在 sawApiErrorMessage 时有值
    // 本回合是否已由 stream_event partial 路径填过 orderedBlocks。整条消息型 provider
    // (不发 partial)要靠 assistant 快照按顺序补进 orderedBlocks —— 否则流式气泡只能走
    // legacy 三件套(块序丢失),条带会在收官那一刻凭空出现并整块重排(口径 3 落空)。
    // partial 模式下恒为真 ⇒ 快照一个块都不补,与改动前逐字一致。
    let partialBlocksSeen = false;
    // r68:快照写在 finally(唯一收口,覆盖切会话/关窗格/WebView 掐断/转后台四种终止),
    // 而块索引表与收尾三态都声明在 try 内 —— 各镜像一个引用出来供 finally 读,原声明不动。
    let blocksMirror = null;          // = 下面 try 里的 blocks(SDK content block index → 本地块)
    let streamEndMirror = null;       // = 'done' | 'takeover' | 'dropped';null = 本端 abort(切走/停止)
    // r182:留存判据的输入(见 utils/retainedCopies.js retainKindOf)。顶层结束事件 = result,成功或报错
    // 都算,子代理的不算。sawTopResult = 这条流里见过顶层结束事件(只置真不复位;见过之后后端的 done 不算
    // 进程退出)。endedClean = 最后一条顶层结束事件之后没有新的顶层内容 —— 结束事件之后同一条流里又续跑出
    // 新内容时复位(那一段仍可能没写盘)。声明在 try 之外,catch 里的停止路径也要读。
    let sawTopResult = false;
    let endedClean = false;
    // r65:本流是否见过任何模型产出。本地闩住只翻一次 state,免每片 delta 重复 setState。
    let sawOutput = false;
    let firstOutputAt = 0;
    let liveOutputTokens = 0;
    let resultDurationMs = null;
    // r253: 流式状态行分离已完成步与当前步，剥离每步 TTFT 与工具耗时
    let settledDecodeMs = 0;
    let settledDecodeOutTok = 0;
    let stepStartedAt = 0;
    let stepFirstDeltaAt = 0;
    let stepLastDeltaAt = 0;
    let stepOutTok = 0;
    let stepDeltaChars = 0;
    let lastLiveRateAt = 0;
    let resultTurnMetrics = null;
    let resultAssistantUuids = [];
    const markSawOutput = () => {
      if (!sawOutput) {
        sawOutput = true;
        firstOutputAt = Date.now();
        setSawModelOutput(true);
      }
    };
    // ── 流式提交合并(r119)────────────────────────────────────────────────────
    // 原来每个 delta/快照消息都直接 setStreamingText/setStreamingBlocks(= 每来一块就一次
    // 整份累积正文的重渲染 + markdown 重解析,O(n²)),主线程被长任务占满 → 点「停止」/按 Esc
    // 的输入事件只能排队(实测量到 6~11 秒)。现在事件只改上面这些闭包累积值,提交交给合并器:
    // 每个动画帧最多一次,提交读的仍是累积值 ⇒ 中间态不画,内容一个字不丢。
    // 终止路径必须 flush(见 handleStop/循环里的 result·done/收尾 catch);收尾清空流式
    // state 前必须 reset,否则挂起的那一帧会把刚清空的内容又写回界面(残影气泡)。
    const SC_TEXT = 1; const SC_THINKING = 2; const SC_TOOLS = 4; const SC_BLOCKS = 8;
    let scDirty = 0;
    const commitStream = createStreamCommit(() => {
      // r140(C1)归属闸:本 pane 已经开了新回合(切走后在别的会话发了消息 ⇒
      // streamTurnTokenRef 已推进)⇒ 这条流不再是"本窗格当前消费的流",这一帧丢弃。
      // 不加这道的后果:切走时旧流尚未 attach(abortRef 还是 null,断不掉),它出生后
      // 仍会把正文写进窗格级的流式缓冲,被 B 的 setStreamOwner 一开闸就画在 B 上。
      if (!isCurrentTurn()) return;
      const d = scDirty; scDirty = 0;
      if (d & SC_TEXT) setStreamingText(accumulatedText);
      if (d & SC_THINKING) setStreamingThinking(accumulatedThinking);
      if (d & SC_TOOLS) setStreamingToolCalls([...currentToolCalls]);
      if (d & SC_BLOCKS) setStreamingBlocks([...orderedBlocks]);
    });
    const scheduleStreamCommit = (flags) => {
      if (!isCurrentTurn()) return; // r140:同上 —— 别人的回合不必再排一帧空转的 rAF
      scDirty |= flags; commitStream.schedule();
    };
    const resetStreamCommit = () => { scDirty = 0; commitStream.cancel(); };
    // r307:追踪本流期间见过的 tool_result 的 tool_use_id,仅新增时低频同步到 state。
    const seenToolResultIds = new Set();
    const recordToolResultId = (id) => {
      if (!id || seenToolResultIds.has(id) || !isCurrentTurn()) return;
      seenToolResultIds.add(id);
      setStreamToolResultIds(Array.from(seenToolResultIds));
    };
    const clearSeenToolResultIds = () => {
      if (seenToolResultIds.size > 0) seenToolResultIds.clear();
      if (isCurrentTurn()) setStreamToolResultIds(EMPTY_ARRAY);
    };
    // 供 handleStop(点击即时反馈)与 detachStream(卸载/切会话)按 ref 调用(不进闭包依赖)。
    streamCommitFlushRef.current = () => commitStream.flush();
    streamCommitCancelRef.current = resetStreamCommit;
    let streamClosedNoticed = false; // CG-2:子代理打穿 canUseTool 通道的兜底提示,每轮只提示一次
    const taskIdToToolUse = {};  // task_started 建立 task_id→tool_use_id 映射,供只带 task_id 的 task_updated 用
    let turnAborted = false;     // 用户主动停止(catch 到 AbortError)才 true;供 finally 区分"正常完成"(不收后台化子代理)与"停止"(收 stopped)
    let resultUsage = null;      // result 事件解析出的本轮 usage(R33:整轮累计口径,modelUsage 优先)
    let resultCostUsd = null;    // result 事件携带的 total_cost_usd(CLI 权威成本)
    // R8-6:本回合 message_start 携带的实际模型 id(API 回包口径,与 modelUsage 的 key
    // 同源)。streamingModel 是 React state,本闭包里读到的是发起时的陈旧值,不能用。
    let turnModel = null;
    // 本次流真正归属的 sessionId:发起于真会话=闭包 sid;发起于 draft=init 事件里的新 sid。
    // result 后的标题兜底等"归属敏感"逻辑一律用它,绝不摸 getLocalSession()(用户可能已切走)。
    let streamSid = selectedSession?.sessionId || null;
    // r146 R2:本流是否真的接上过服务端的流(attach 2xx)。POST 窗口里就切走的流(下面
    // 「孤儿流复判」直接 return)一个字都没收过,不代表任何直播内容 —— 它不能写直播快照。
    let streamAttached = false;
    // r217(接口 3.2、3.3):带回退点冷启动的命令行没有按回退点续接,服务端已删掉回退点 —— 这条消息没有发出。两条来路共用这一份:
    // 发送流里的 cgui_rewind_cleared(system/init 之前出错),以及 POST /api/chat 直接回 500 CHAT_START_FAILED 且带 rewindCleared
    // (进程在吐出任何事件之前就退出,页面接不上发送流)。撤掉乐观气泡,文字放回发送时那个会话的输入框(合进已有草稿),黄字说明,
    // 重拉这个会话的历史(界面回到回退前的内容);不画启动失败的 ❌、不走自动纠错重发(文字已在输入框里,由用户决定发不发)。
    const applyRewindCleared = async (clearedSessionId) => {
      if (userMsgUuid) {
        setChatMessages((prev) => prev.filter((m) => m.uuid !== userMsgUuid));
        dropStashedUserBubble(sessionQueueKey, userMsgUuid);
      }
      const backText = (meta?.attachments?.length && meta?.displayText !== undefined) ? meta.displayText : prompt;
      if (backText) {
        try {
          const dk = `cgui-draft:${sessionQueueKey}`;
          const merged = mergeDraftText(localStorage.getItem(dk) || '', backText);
          localStorage.setItem(dk, merged.next);
          window.dispatchEvent(new CustomEvent('cgui:composer-fill', { detail: { text: merged.next, targetKey: sessionQueueKey } }));
        } catch { /* 本地存储写不进:黄字照常给出 */ }
      }
      if (paneStillOn(sessionQueueKey)) {
        setProviderSwitchNotice({ text: REWIND_CLEARED_NOTICE, ownerKey: sessionQueueKey });
        const _rcSid = isSessionUuid(clearedSessionId) ? clearedSessionId : (streamSid || selectedSession?.sessionId);
        const _rcPh = selectedSession?.projectHash;
        if (_rcSid && _rcPh) { try { await fetchMessagesForTab(_rcSid, _rcPh, { silent: true }); } catch {} }
      } else leaveSessionNotice(sessionQueueKey, REWIND_CLEARED_NOTICE);
    };
    // r177:本次(最初那次)发送在 POST 返回后让位给重接(见 shouldYieldOrphanSend),并且让位时
    // 窗格已回到发起会话 —— 只有这种让位才置真。收尾据它跳过队列排空与几处不带回合守卫的窗格级
    // 写入:「切回后、轮询还没重接」时本流仍是当前这一代,isCurrentTurn() 挡不住,只能靠这个标记。
    // 窗格切走未回的让位(r140 老路径)不置:老路径的收尾清的是本次发送自己设的状态(例如本次设上的
    // 「压缩中」),那时窗格上也没有重接的流在用它们,照老样子收尾才不会让这些状态一直挂着。
    let yieldedToReattach = false;
    // r146 R6:本次发送【实际用的】模型(下面发送块里从 store 现解析)。外层同名 currentModel 是
    // 渲染期快照,换模型只改 modelBySession、不会让 handleSend 重建 —— 1M 被拒的自动恢复与超窗
    // 横幅读它就会拿到换模型之前的旧值(恢复成旧模型、1M 判断错)。reattach 不走发送块,为 null 时回落。
    let sentModel = null;
    // r146 R4:错误后的自动重发(1M 被拒 / 签名自愈 / 会话失效转 draft / auto 档回退)统一走这里。
    // handleSendRef 恒发进【本窗格当前会话】;原来 80ms 定时器落地前不复查,这段时间(签名自愈还要
    // 先等剥离与拉历史)切走,原文就被发进了新会话。落地前确认本窗格仍是发起会话(或 init 升级出的
    // 真 sid);expectKey 给"本支自己把窗格换成了新 draft"的会话失效那一支用。
    // r151b 复审建议 1:点卡片【处理】发出的回合(带 xsProcess)在这里拦下 —— 不重发、不重新认领(认领只在发送块里、
    // 只有重发才会再走到);该回合由服务端按出错结算(pending / turn-error),这里按最新状态刷新卡片,并把调用点刚弹的
    // "…并重发本条"改写成"未自动重发"。调用点在重发前做的会话级修正(剥 [1m]、剥签名、切回逐步确认等)照做。
    // r151c 先修 2:shownNotice = 调用点刚弹的那句提示(会话级修正的说明),改写时保留它,只把"并重发本条"换成"未自动重发",
    // 不再整条覆盖成通用文案;没有时用通用文案。普通发送不读它。
    // 普通发送走下面的定时器,与改动前相同。
    const retryLater = (nextOpts, expectKey = null, shownNotice = null) => {
      if (nextOpts && nextOpts.xsProcess) {
        const xsText = xsAutoRetrySkipped(nextOpts.xsProcess, shownNotice);
        if (expectKey ? paneStillOn(expectKey) : paneStillOn(sessionQueueKey, streamSid)) setProviderSwitchNotice({ text: xsText });
        return undefined;
      }
      return setTimeout(() => {
        if (expectKey ? !paneStillOn(expectKey) : !paneStillOn(sessionQueueKey, streamSid)) return;
        handleSendRef.current?.(prompt, nextOpts);
      }, 80);
    };
    // 发起时的 projectHash 闭包(判官盲审重要1):finally 拉历史必须用它,不能现取
    // getLocalSession()?.projectHash —— 流式期间用户切到另一个项目的会话时两者对不上,
    // 会拉错项目历史/404。draft 会话也带 projectHash,全程有效。
    const streamOwnerPh = selectedSession?.projectHash || null;
    // 归属解析(子代理/后台任务/workflow 条目的 sessionId):本流归属优先 ——
    // streamSid(init 后必有)> ownerKey。读 getLocalSession() 会在用户切会话后把条目
    // 挂到别人头上(判官盲审#4)。draft 阶段(ownerKey 还是 draft-<hash>)也返回该 draft
    // 键而非 null(判官盲审重要2):null 条目在 init 后 migrateSessionKey 无法迁移 →
    // finalizeSessionAgents 按真 sid 扫不到 → 残留 + 监控幽灵;draft 键则可随迁移转正。
    const streamOwnerSid = () => streamSid || streamOwnerKeyRef.current || null;
    // C1:置在 try 的第一行(不是更早的 updateStreaming(true) 处),这样 +1 与下面 finally
    // 的 -1 严格配对 —— try 之前抛错就根本没加过,不会把 poll 排空永久压死。
    // 正常/reattach 两条起流路径共用这同一个 try/finally,一处覆盖两条。
    finalizeInFlightRef.current += 1;
    // r196:按会话键的共享收尾登记(后台排空遇到收尾中的会话不发);注销在同一个 finally 里,抛错也注销。
    const endFinalizing = beginFinalizing([sessionQueueKey]);
    // r308:本流活跃期间监听当前流归属会话的 queue-lifecycle(started+absorbed),推入本流专属
    // streamAbsorbedSteers,并在仍是当前代且窗格仍在当前会话时同步渲染态;finally 第一行卸载。
    const onStreamSteerAbsorbed = (e) => {
      const ev = e?.detail || {};
      const evSid = typeof ev.sessionId === 'string' ? ev.sessionId : '';
      if (!evSid || ev.state !== 'started' || ev.kind !== 'absorbed' || typeof ev.uuid !== 'string' || !ev.uuid) return;
      const mySid = streamSid || sessionQueueKey;
      if (!mySid || evSid !== mySid) return;
      const key = ev.uuid.toLowerCase();
      if (streamAbsorbedSteers.some((it) => String(it?.steerId || '').toLowerCase() === key)) return;
      const cached = steerItemCacheRef.current.get(key)
        || liveSteerItemsRef.current.find((it) => String(it?.steerId || '').toLowerCase() === key);
      if (!cached) return;
      streamAbsorbedSteers.push(cached);
      if (isCurrentTurn() && paneStillOn(sessionQueueKey, streamSid)) {
        setAbsorbedSteers([...streamAbsorbedSteers]);
      }
    };
    window.addEventListener('cgui:queue-lifecycle', onStreamSteerAbsorbed);
    let streamActivePid = null;
    let streamAttachToken = null;
    let streamSawDone = false;
    let streamProcExited = false;
    let streamLastTurnEpoch = Number.isFinite(expectedTurnEpoch) && expectedTurnEpoch > 0 ? expectedTurnEpoch : null;
    let streamSawFatalErr = false;
    try {
      let pid;
      if (reattachPid) {
        // Re-attach path: the CLI process is already running in the background
        // (user navigated away mid-stream, then came back). Skip POST /api/chat
        // and connect straight to the existing stream so the user sees the
        // live tokens flow as if they never left.
        pid = reattachPid;
        streamActivePid = String(pid);
        streamAttachToken = markTurnStreamAttached(pid);
        activeProcRef.current = pid;
        // R13:reattach 的 owner = 本 pane 当前会话(sid 优先;draft 期给原始 draftId)。
        activeProcOwnerRef.current = { pid: String(pid), owner: selectedSession?.sessionId || selectedSession?.draftId || null };
        setLiveChatPid(String(pid)); // ⚡ 可用性:reattach 上的是既有活进程,可注入

      } else {
      const { addDirs, globalRead } = useStore.getState();
      // Permission mode / model / effort are all per-session: read THIS
      // session's stored value (keyed by sessionQueueKey) so each pane/session
      // sends with its own settings, not whatever was last globally selected.
      let permissionMode = useStore.getState().getPermissionModeFor(sessionQueueKey);
      // 修正批#5/判官①:切到第三方后静态过滤只是藏选项、不清已 pin 的 auto → 会原样发出。
      // 发送前就地降为 default 并回写 pin 闭环,附切换通知横幅。
      // r151a:第三方判据读审核状态的 official(与服务端同判据);第三方 auto 总开关开着就原样发 auto。
      // r196:判据抽到 chatRequest.gateThirdPartyAuto(后台排空经 buildChatRequestBody 用同一判据)。写回档位与提示仍在这里
      // (下面的等待之前,时序不变);组请求体时传进去的已是门控后的档位,那里同一组输入再判一次是空操作。
      const _stAuto = useStore.getState();
      if (gateThirdPartyAuto(permissionMode, _stAuto.autoAuditStatus, _stAuto.currentProvider?.providerHint).downgraded) {
        permissionMode = 'default';
        _stAuto.setPermissionMode('default', sessionQueueKey);
        setProviderSwitchNotice({ text: AUTO_DOWNGRADE_NOTICE });
      }
      // 模型解析与徽章一致(#8):pin → 历史模型 → 全局默认。否则发送时只读 pin||全局,
      // 全局被 WS 重置成默认后,没 pin 的会话(尤其回滚后)会用默认模型发出,与徽章不符。
      // 模型解析(#8/U1/U4/BK-0 四轮 bug 聚集地)→ 纯逻辑抽到 utils/routing.js,
      // 语义不变,详细注释与测试见那里(npm run test:routing)。
      const _stM = useStore.getState();
      // r80(B1):官方标志同时喂给历史解析与发送校验 —— 只给后者会让显示放行、发送
      // 仍被 epoch 判死(徽章显示 sonnet 实际发全局默认)。
      const _officialM = (_stM.currentProvider?.providerHint || 'anthropic') === 'anthropic';
      const _pin = _stM.modelBySession[sessionQueueKey];
      // r208:按发送开头那份消息快照算(originMessagesAtStart,见 handleSend 开头)——上面拍文件快照的等待(含大目录询问)期间
      // 用户可能已把窗格切到别的会话,现读窗格会按那个会话的历史模型发出。下面的 _queueOwner 同理。
      const _hist = resolveHistModel(originMessagesAtStart, _stM.providerEpoch || 0, _officialM);
      // r196 F1:入队快照在这里就取好(与 _hist 同一时刻、下面几段等待之前);409 退回排队时用它。等待期间用户可能已切到
      // 别的会话,那时窗格显示的消息不属于发起的会话,不能拿来当它的快照(后台发出会用错模型)。
      const _queueOwner = queueOwnerSnapshot(chatCwdFor(selectedSession, selectedProject), selectedSession?.projectHash, originMessagesAtStart);
      // r196:pin → 历史模型 → 全局默认的解析(resolveSendModel)、1M 补位、思考强度的能力门控都在 buildChatRequestBody 里做
      // (后台排空共用);这里只按改前的时刻取输入。
      // 1M 标记兜底(与徽章显示解析同一规则):重装丢 pin 后,发送也要带回 [1m],
      // 否则显示 1M 而实际按 200K 发。用 selectedSession?.sessionId(勿用下方 const sid,
      // TDZ)。pin 显式关 1m 时 syncContext1m 已清标记,不会误补。
      const _c1m = selectedSession?.sessionId && _stM.context1mBySession?.[selectedSession.sessionId];
      // r10-9:模型能力门控——模型声明不支持思考或该档不支持时不传 effort(不写 env,
      // CLI 端零痕迹)。UI 已回落兜底,这里是发送侧防御(pin 残留/竞态)。
      const _effortRaw = useStore.getState().getEffortFor(sessionQueueKey);
      const _effortMeta = useStore.getState().modelEffortMeta;
      // When resuming an existing session, cwd MUST be the EXACT string the
      // CLI was launched with — including Unicode chars (e.g. `/foo/肠骨轴`).
      // Reconstructing from the hash dir name is lossy: CLI maps every non-
      // ASCII char to `-`, so `肠骨轴` → `----` is one-way. The server now
      // reads the real cwd out of the jsonl's first system record and ships
      // it as `projectPath` on the session object — always trust that first.
      const sid = selectedSession?.sessionId;
      // BG5:活跃 Agent / 模式 —— 仅新会话(无 sid)注入 --agent(server 也只在无 sessionId 时传)。
      // 必须放在 `sid` 声明之后:之前放在前面引用了 TDZ 中的 const sid → WebKit 报
      // "Cannot access uninitialized variable.",每次发送都炸(普通/agent 模式皆然)。
      const activeAgent = !sid ? useStore.getState().getActiveAgentFor(sessionQueueKey) : '';
      const chatCwd = chatCwdFor(selectedSession, selectedProject);
      // R13 回合身份:clientTurnId 在本次发送内恒定(不重试不换 id);serverEpoch 取缓存,
      // 缓存空(首次发送 / 刚被判 TURN_SERVER_CHANGED)才现取一次。
      const clientTurnId = opts.clientTurnId || newClientTurnId();
      const turnEpoch = serverEpochCache || await fetchServerEpoch();
      // r151b 审计 F1:点卡片【处理】的这条(opts.xsProcess 只带消息 id;会话正忙时排进队列的也只有 id)到这里、
      // 真正发出前才认领拿一次性凭据。凭据只在 xsFields 这个局部变量里、只进本次请求体,不进 opts / 排队 /
      // 任何持久存储。认领不成(已被忽略、已不在、目标不是本会话)→ 不发送,卡片已按最新状态刷新,走既有 finally 收尾。
      let xsFields = null;
      if (opts.xsProcess) {
        const xsClaimed = await claimXsForSend(opts.xsProcess, sid);
        if (!xsClaimed.ok || !xsClaimed.fields) { // 凭据字段不全也不发(审计 S4)
          if (xsClaimed.notice) setProviderSwitchNotice({ text: xsClaimed.notice });
          return;
        }
        xsFields = xsClaimed.fields;
      }
      // r216:交付门 —— 上面全部等待(发送前快照、取服务实例标识、凭据认领)之后、发出 POST 之前。用户在等待期间回退了这条
      // 在途消息时,门等到裁剪结果:裁剪成功(含「本来就不在」)→ 不发,按「没有发出」静默收尾(界面已由回退处理,
      // 不画报错、不重试、不入队);裁剪失败 → 照常发出。放行后到下面 fetch 之间没有等待(同一段同步代码)。
      awaitingDeliveryGate = true;
      if (userMessageUuid && !(await waitDeliveryGate(userMessageUuid))) return;
      awaitingDeliveryGate = false;
      // r196:请求体由 chatRequest.buildChatRequestBody 组(后台排空共用同一函数,单测锁定同一组输入两边逐字相同;字段含义、
      // 取舍的注释在那里)。各输入取值的时刻与改前相同:档位、模型、思考强度在上面的等待之前取好;常驻、花费上限、genui
      // 开关在这里现读(改前就在请求体字面量里现读)。
      const _chatReq = buildChatRequestBody({
        prompt: isAutoContinue ? '' : prompt,
        autoContinueDenialId: isAutoContinue ? autoContinueDenialId.trim() : undefined,
        clientTurnId,
        serverEpoch: turnEpoch,
        sessionId: sid,
        draftId: selectedSession?.draftId,
        cwd: chatCwd,
        isCompact,
        appendSystemPrompt,
        agent: activeAgent,
        permissionMode,
        autoAuditStatus: _stAuto.autoAuditStatus,
        providerHint: _stAuto.currentProvider?.providerHint,
        modelPin: _pin,
        histModel: _hist,
        globalModel: _stM.currentModel,
        availableModels: _stM.availableModels,
        customModels: _stM.customModels,
        officialAnthropic: _officialM,
        context1m: _c1m,
        effort: _effortRaw,
        modelEffortMeta: _effortMeta,
        addDirs,
        globalRead,
        // #26 会话常驻:false 时 server 回合结束即关进程(逐回合冷启,旧行为)
        keepAlive: useStore.getState().persistentChat !== false,
        // 花费上限(美元):>0 时透传 SDK maxBudgetUsd,进程累计花费达到上限即停。
        maxBudgetUsd: useStore.getState().maxBudgetUsd || undefined,
        // 输入预测(A):server 据此启用 SDK promptSuggestions 并在 result 后留等待窗。
        promptSuggestions: _suggestPref,
        // r66:genui 渲染开关同时门控"教不教模型这套围栏语法"。关掉时 server 不把
        // 教学段注入系统提示(开关也计入常驻进程复用键,翻完开关不会复用旧系统提示)。
        genui: useStore.getState().genuiRender !== false,
        // r216:与气泡、发送前快照同一个编号(隐藏发送为 null,请求体与改动前相同)
        messageUuid: userMessageUuid,
      });
      sentModel = _chatReq.model; // r146 R6:见声明处
      markSelfWrite(sid || selectedSession?.sessionId);
      const activeSidLow = (sid || selectedSession?.sessionId || '').toLowerCase();
      const activeBranchMeta = activeSidLow ? useStore.getState().sideBranchesById?.[activeSidLow] : null;
      const chatPostBody = {
        ..._chatReq.body,
        ...(activeBranchMeta?.noTools === true ? { noTools: true } : {}),
        // r151b:点卡片【处理】发出的这条带跨会话消息 id 与一次性凭据(服务端兑换后把 prompt 换成信封);
        // 其它发送 xsFields 为 null,请求体与改动前逐字相同。
        ...(xsFields || {}),
      };
      const chatRetryBody = {
        ..._chatReq.body,
        ...(activeBranchMeta?.noTools === true ? { noTools: true } : {}),
      };
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(chatPostBody),
        // r249a:工作区未信任(403)→ 弹框;点「信任」后用同一请求体(同一 clientTurnId)重发,下面读的是重发的应答。普通发送不带
        // 跨会话凭据,重发的请求体 JSON.stringify(_chatReq.body) 与上面逐字相同;点卡片发出的那条带一次性凭据,不重发,按下面
        // 「点卡片的被拒」既有处理收尾。
      }).then((first) => resendAfterWorkspaceTrust(first, _chatReq.body?.cwd, opts.xsProcess ? null : () => fetch('/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chatRetryBody),
      })));
      const respJson = await res.json();
      if (res.status === 403 && respJson?.code === 'SIDE_BRANCH_PERMISSION_EXCEEDED') {
        if (userMsgUuid) {
          setChatMessages((prev) => prev.filter((m) => m.uuid !== userMsgUuid));
          dropStashedUserBubble(sessionQueueKey, userMsgUuid);
        }
        useStore.getState().showSideBranchNotice({
          tone: 'warn',
          text: respJson.error || '支线会话的权限档位不能超越所属主会话的权限类别',
        });
        window.dispatchEvent(new CustomEvent('cgui:restore-input', { detail: { text: prompt, sessionId: sid || null } }));
        return;
      }
      // r216 / r265(R216-4):这条消息已被一次回退判定为「本来就不在会话记录里」并登记撤回,服务端没交给命令行 ——
      // 清理本页乐观气泡与暂存气泡;若非本页主动撤回(另一设备或另一页面回退所致)给出轻提示。
      if (res.status === 409 && respJson.code === 'CHAT_MESSAGE_WITHDRAWN') {
        if (userMsgUuid) {
          setChatMessages((prev) => prev.filter((m) => m.uuid !== userMsgUuid));
          dropStashedUserBubble(sessionQueueKey, userMsgUuid);
        }
        if (!hasLocalWithdrawal(userMessageUuid) && paneStillOn(sessionQueueKey)) {
          setProviderSwitchNotice({ text: '这条消息已在别处回退，没有发出。', ownerKey: sessionQueueKey });
        }
        return;
      }
      // r249a:仍是未信任(用户在弹框里取消)→ 没发出:撤掉气泡、原文放回输入框,走既有 finally 收尾。点卡片那条走下面的既有处理。
      if (res.status === 403 && respJson?.code === 'WORKSPACE_NOT_TRUSTED' && !opts.xsProcess) {
        if (userMsgUuid) {
          setChatMessages((prev) => prev.filter((m) => m.uuid !== userMsgUuid));
          dropStashedUserBubble(sessionQueueKey, userMsgUuid);
        }
        window.dispatchEvent(new CustomEvent('cgui:restore-input', { detail: { text: prompt, sessionId: sid || null } }));
        return;
      }
      // r217(接口 3.2、3.3):带回退点启动的进程在吐出任何事件之前就退出 → 500 CHAT_START_FAILED 带 rewindCleared(发送流接不上,
      // 流里那一行到不了)。与流里收到 cgui_rewind_cleared 同一份处理,不另画启动失败提示;走既有 finally 收尾。
      if (res.status === 500 && respJson.code === 'CHAT_START_FAILED' && respJson.rewindCleared) { await applyRewindCleared(respJson.rewindCleared.sessionId); return; }
      // r197:初始化超时(504 CHAT_START_TIMEOUT 且带 pid,见 utils/chatStartTimeout.js)= 命令行进程没被结束,这一轮可能还在跑。
      // 不当发送失败(点卡片那条与普通发送一样):不抛错、不画 ❌ 回合,往下照常认领 pid、接这一轮的流,提示在认领处画;
      // 排队的消息由这条流收尾时的既有排空发出(这一轮真正结束:结果到达 / 进程退出 / 静默超时被结束 / 用户点停止)。
      const startTimedOut = isChatStartTimeoutResponse(res.status, respJson);
      // r223(接口 3.7、3.9.1):命令行正在处理排队的消息(那一轮由它自己开始,服务端不等待、不中止)= 这条没发出去。按回合进行中的
      // 规则排进队列(写本地副本,放回【发送时那个会话】队列里本地待发的最前面:排空弹出的队首回到原位),同一次给会话记「排队回合
      // 在跑」;交付器随后把可交付的交给命令行,其余等这一轮结束后由排空发出。撤掉乐观气泡;存不进队列时明说没发出。
      // 点卡片【处理】的这条(opts.xsProcess)也走这里,放在下面「点卡片的被拒」之前:它不是被拒,照样放回队列(隐藏、带 xsProcess,
      // 仍是本地待发、不交给命令行),不弹提示;服务端在入口钩子之前回这个 409,凭据没兑换,放回内存给这一轮结束后的那次发送用。
      if (res.status === 409 && respJson.code === 'queued-turn-running') {
        queuedTurnBounced = true;
        const requeued = useStore.getState().requeueMessageFront(sessionQueueKey, {
          text: prompt, queuedAt: Date.now(), hidden: !!hiddenUserMessage, opts: persistableQueueOpts(), owner: _queueOwner,
        }, { afterBusy: true });
        if (!requeued) throw new Error('命令行正在处理排队的消息，这条消息没能放回待发队列（本地存储已满），没有发出；请稍后手动重发。');
        if (opts.xsProcess && xsFields) xsHoldClaimForRetry(opts.xsProcess, xsFields);
        if (userMsgUuid) {
          setChatMessages((prev) => prev.filter((m) => m.uuid !== userMsgUuid));
          dropStashedUserBubble(sessionQueueKey, userMsgUuid);
        }
        if (sid) {
          useStore.getState().markQueuedTurnRunning(sid);
          void runDeliverer(sid);
        }
        return;
      }
      // r151b:点卡片发出的这条被拒(400 / 409 凭据无效、409 开关已关、500 入口出错、回合身份冲突)= 没发出:
      // 按最新状态刷新卡片(可撤回或已退回),给一行提示,不画错误回合;走既有 finally 收尾。
      if (opts.xsProcess && !startTimedOut && (!res.ok || !respJson.pid)) {
        setProviderSwitchNotice({ text: xsClaimNotSent(opts.xsProcess, respJson) });
        return;
      }
      // r151q 第 9 项:会话正被跨会话回合占着(服务端立即回 409 CHAT_SESSION_BUSY,不中止那个回合)= 这条没发出去。
      // 不画错误气泡、撤掉乐观气泡;原文、附件、选项放回【发送时那个会话】(闭包里的 sessionQueueKey,不是此刻选中的会话)
      // 队列的最前面,与其它排队消息一样落盘;BUSY_RETRY_GAP_MS 之内不再试(firstDrainableIndex 把关)。之后由既有排空再发:
      // 服务端报该会话没有在跑的回合时轮询排空,或本窗格接回的那条流收尾时排空;再 409 就照此继续排队。点卡片发出的那条上面已返回。
      if (res.status === 409 && respJson.code === 'CHAT_SESSION_BUSY') {
        const retryOpts = { ...opts, busyRequeued: true }; // 标记:这条已被 409 退回过(之后出队重试再被退回,回到最前)
        delete retryOpts.onEnqueueFailure; delete retryOpts.onQueued; delete retryOpts.fromComposer;
        if (retryOpts.meta) retryOpts.meta = attachmentMetaForPersistence(retryOpts.meta);
        // 出队重试的那条回到最前;新发的这条若队首已有被退回、等着重发的消息,排在它们后面(不越过先被退回的)。
        const requeued = useStore.getState().requeueMessageFront(sessionQueueKey, {
          text: prompt, queuedAt: Date.now(), hidden: !!hiddenUserMessage, opts: retryOpts, busyRetryAt: Date.now() + BUSY_RETRY_GAP_MS,
          owner: _queueOwner, // r196:入队快照(在等待之前取好,见 _queueOwner)
        }, { afterBusy: !opts.busyRequeued });
        if (!requeued) {
          // 存不进队列(本地存储满):乐观气泡留着(原文还在屏上),明说没发出、要手动重发 —— 不静默丢。
          throw new Error('会话正忙，这条消息没能放回待发队列（本地存储已满），没有发出；请稍后手动重发。');
        }
        if (userMsgUuid) {
          setChatMessages((prev) => prev.filter((m) => m.uuid !== userMsgUuid));
          dropStashedUserBubble(sessionQueueKey, userMsgUuid); // 切走时被暂存的那份也撤掉,切回时不补回
        }
        // r199:提示按 reason 选 —— 'session-turn-running' = 这个会话的进程这一轮还在运行(服务端等过约 4 秒、不另起进程),
        // 这一轮结束后自动发;没有 reason = 跨会话回合占着等原有情形,文案不变。
        const busyNotice = respJson.reason === 'session-turn-running' ? SESSION_TURN_RUNNING_QUEUED_NOTICE : SESSION_BUSY_QUEUED_NOTICE;
        if (paneStillOn(sessionQueueKey)) setProviderSwitchNotice({ text: busyNotice, ownerKey: sessionQueueKey });
        else leaveSessionNotice(sessionQueueKey, busyNotice);
        return;
      }
      // R13 身份冲突(409):本条请求不属于当前服务实例/与既有回合参数不符/已过期 ——
      // 一律【不自动重发】。先恢复该会话历史让用户看到真实状态,再让用户自己决定重发。
      if (res.status === 409 && (respJson.code === 'TURN_CONFLICT' || respJson.code === 'TURN_SERVER_CHANGED' || respJson.code === 'TURN_EXPIRED')) {
        if (respJson.code === 'TURN_SERVER_CHANGED') serverEpochCache = null; // 下次发送重取新实例身份
        if (sid && selectedSession?.projectHash) {
          try { await fetchMessagesForTab(sid, selectedSession.projectHash, { silent: true }); } catch {}
        }
        const hint = respJson.code === 'TURN_CONFLICT'
          ? '这条发送与同一回合的既有请求不一致，未重发。'
          : respJson.code === 'TURN_SERVER_CHANGED'
            ? '服务已重启，这条发送属于上一个服务实例，未自动重发。'
            : '这条发送已超过有效期，未当作新回合发送。';
        throw new Error(`${hint}已恢复该会话历史，请确认后重新发送。`);
      }
      // Surface server rejections (e.g. invalid project dir → 400) instead of
      // streaming a non-existent pid — that would hang forever as a stuck
      // "connecting" with no reply (the catch below renders the message).
      if (startTimedOut) {
        // r197:初始化超时不抛错(见上面 startTimedOut 处):往下照常认领 pid、接流。
      } else if (!res.ok || !respJson.pid) throw new Error(respJson.error || `发送失败 (${res.status})`);
      // r313:复用常驻空闲进程热切时 CLI 调整了生效权限模式 → 在无更新在途切档时静默校正选择器(不发二次 POST)。
      if (
        typeof respJson.effectivePermissionMode === 'string'
        && PERMISSION_MODES.includes(respJson.effectivePermissionMode)
        && respJson.effectivePermissionMode !== permissionMode
        && !hasInflightPermissionModeSwitch(sessionQueueKey)
      ) {
        useStore.getState().syncEffectivePermissionMode(
          sessionQueueKey,
          respJson.effectivePermissionMode,
          `权限档位已调整为 ${respJson.effectivePermissionMode}（原请求 ${permissionMode}）`,
        );
      }
      // r152b:服务端沿用了带着后台任务的旧进程、配置改动延后生效 → 给发送时那个会话一行提示
      // (窗格还在它上面就直接显示,已切走就留言,切回时显示;写法同 SESSION_BUSY_QUEUED_NOTICE)。没有该字段不提示。
      if (respJson.configDeferred === true) {
        if (paneStillOn(sessionQueueKey)) setProviderSwitchNotice({ text: CONFIG_DEFERRED_NOTICE, ownerKey: sessionQueueKey, ttlMs: CONFIG_DEFERRED_NOTICE_MS });
        else leaveSessionNotice(sessionQueueKey, CONFIG_DEFERRED_NOTICE);
      }
      // r193:应答里的 imageAttach 有没能带上的图 → 给发送时那个会话一句提示(不进会话记录)。
      // 与上面那句同一次出现时接在它后面,不顶掉它。
      showImageAttachNotice(sessionQueueKey, respJson.imageAttach);
      // r140(C1 步骤③)孤儿流复判:本 pane 在 POST 窗口里已经切走 ⇒ 这条流不属于本窗格了。
      // 从这里直接 return,一并跳过下面五处认领:pid / activeProcRef(否则在 B 按停止会停到 A)、
      // activeProcOwnerRef、liveChatPid(否则 B 的 ⚡ 误报可点)、streamingModel(否则 B 的流式气泡
      // 与 Connecting 头像会画上 A 的模型),也不 attach —— 本端不再消费它。
      // 进程照跑 = detach-don't-abort(用户已拍板 (a));pid 由既有 poll 按 sessionId/draftId
      // 自行发现,切回时经 auto-reattach 续播。不写 backgroundPidRef:那会与 poll 的写点打架
      // (它每 1.5s 自己会发现),且该 ref 声明在 handleSend 之后(TDZ)。
      // 走既有 finally:它已由 isCurrentTurn() 守好,不会污染新回合。
      // r177:再加两条同路退出 —— 发起之后窗格离开过这个会话(哪怕已切回),或自己已不是本窗格
      // 当前这一代流。此时页面已经/即将由轮询另接一条,这里再接就是两条连接互相顶替、状态归属错乱。
      // 窗格此刻是否在发起会话上:既是判据之一,也决定让位时要不要置让位标记(见其声明处)。
      // r213:进程号到手,先记下它与本流身份(owner 同下面认领处)。让位(不认领)的,收尾据此补发停止请求;
      // 照常认领的,在 killedRef 重置之后交给 stopCurrentTurn(不中止本端流),届时清掉。
      if (preStartStop) preStartStop.started = { pid: respJson.pid, owner: sid || selectedSession?.draftId || null };
      const paneOnOwnerAtYield = queueKeyFor(getLocalSession()) === sessionQueueKey;
      if (shouldYieldOrphanSend({
        paneOnOwner: paneOnOwnerAtYield,
        switchCountAtSend: paneSwitchCountAtSend,
        switchCountNow: paneSwitchCountRef.current,
        isCurrentTurn: isCurrentTurn(),
      })) { yieldedToReattach = paneOnOwnerAtYield; return; }
      pid = respJson.pid;
      activeProcRef.current = pid;
      // R13:本 pid 的期望身份 = 发起这条流的会话(sid 优先;draft 期是原始 draftId,
      // 与服务端 slot.draftId 同口径)。停止时用它核对归属。
      activeProcOwnerRef.current = { pid: String(pid), owner: sid || selectedSession?.draftId || null };
      setLiveChatPid(String(pid)); // ⚡ 可用性:slot 已建立,connecting 窗口到此结束
      setStreamingModel(respJson.model);
      // r197:初始化超时的提示画在认领之后 —— 只在本窗格接这条流时画;让位的那条(上面 return 了)由重新接上的流
      // 回放到同一判决时画。按 pid 去重:接流后流里回放 / 再报的同一判决不画第二条。
      if (startTimedOut) {
        setChatMessages((prev) => appendChatStartTimeoutNotice(prev, makeChatStartTimeoutNotice({
          pid, text: respJson.error, ownerKey: streamSid || sessionQueueKey, model: respJson.model,
        })));
      }
      }

      const controller = new AbortController();
      abortRef.current = controller;
      killedRef.current = false; // 本回合起始重置:除非随后真 POST /stop,否则 abort 不算杀进程
      // 新回合开始 = 会话复活:清除"已停"标记(监控页 wf 内层 agent 的 stopped 覆盖失效,
      // 新 workflow 可正常显示 running)。draft 首发 sid 在 init 事件才确定,那里再清一次。
      if (streamSid) useStore.getState().clearSessionStopped?.(streamSid);
      // r213:拿到进程号之前(命令行初始化、服务端还没回应)用户点过停止 —— 认领之后立即按现有停止的做法停下这一轮,
      // 但不中止本端流(stopCurrentTurn(false):记下已停进程号、置 killedRef、进「停止中」、带本流身份发
      // POST /api/chat/<进程号>/stop、记这一轮异常结束)。随后照常接流:页面收得到这一轮的初始化事件(拿到会话编号、
      // 新会话的草稿转成真会话)与被停止的结果,「停止中」由本轮收尾清掉。必须在上面「本回合起始重置」之后:先停后
      // 重置会把 killedRef 抹回假。记号随即清掉,不带到下一轮。
      if (preStartStop) {
        const stopRequestedBeforePid = preStartStop.requested;
        preStartStop.requested = false;
        preStartStop.started = null;
        if (preStartStopRef.current === preStartStop) preStartStopRef.current = null;
        if (stopRequestedBeforePid) stopCurrentTurnRef.current?.(false);
      }
      // attach 通道断了的统一恢复。两个调用点:①attach 非 2xx(下面);②已连上的流被静默
      // 掐断(收到 done 之前 reader 就结束,见循环之后)。两者都是【传输掉线】—— 真正的
      // "被接管"由服务端发 detached 事件明说,走它自己的分支,不到这里。
      // r140(C2-a):重连前的"本 pane 是否已切走"判据原来是 `streamSid && getLocalSession()?.sessionId
      // !== streamSid` —— streamSid 为 null(draft 发起、init 之前的 attach 失败)时整条短路 ⇒
      // 1.5s 后无条件重连,把 A 的流接进当时屏幕上的任何会话。改成与步骤③ 同源的判等:owner 是
      // 本闭包捕获的 sessionQueueKey(发起时那一刻的窗格键);后一个子句专治"draft→真 sid 升级后
      // 本 pane 仍是自己"的误伤(升级后 queueKeyFor 已是真 sid,而闭包 owner 还是 draft 键 ⇒
      // 纯判等会拒绝自己)。
      const recoverAttach = () => {
        setLiveStatus((prev) => (prev?.kind === 'hook_heartbeat' ? null : prev));
        reattachedPidRef.current = null;   // 清 reattach 守卫,允许重连
        const tries = nextAttachTry(attachFailRef.current, String(pid), ATTACH_MAX_TRIES);
        attachFailRef.current = tries;
        if (tries.exhausted) {
          // 三振出局必须【重新上闩】,否则三振形同虚设:本函数开头刚把闩锁清空,而流式期间
          // poll 恒写 backgroundPid=null(见它的 !streamingRef 判据),流一关 poll 就把 pid
          // 翻回来 → auto-reattach effect 两条早退都不命中 → ≤1.5s 后照样自动重连,attach
          // 2xx 还会把这条 sticky 横幅顺手清掉,用户只看见它闪一下。
          // 上闩后唯一的复位入口是横幅上的「重试」按钮(对称清闩锁 + 计数 + bump nonce)。
          reattachedPidRef.current = String(pid);
          // sticky 不自动过期;retryPid 让横幅上的「重试」按钮知道该清谁的计数。
          setProviderSwitchNotice({ text: '会话流连接失败。', sticky: true, retryPid: String(pid) });
          return;
        }
        // 显式排一次重连:poll 每轮写同一个 pid 会被 Object.is 短路,指望它重试等于不重试。
        // id 挂 ref:卸载/切会话时 detachStream 清掉,不留 1.5s 的僵尸 attach 缝隙。
        // 排新的先清旧的:ref 只存一个 id,手动重发叠加上一次失败会把旧 id 冲掉 →
        // 那个孤儿定时器再没人能 clear,detachStream 也清不到,1.5s 后照样起僵尸 attach。
        clearTimeout(attachRetryTimerRef.current);
        attachRetryTimerRef.current = setTimeout(() => {
          attachRetryTimerRef.current = null;
          if (streamingRef.current || reattachedPidRef.current) return;   // 已有流 / 已被别处接管
          const k = queueKeyFor(getLocalSession());   // r140(C2-a):见 recoverAttach 上方注释
          if (k !== sessionQueueKey && !(streamSid && k === streamSid)) return; // 本 pane 已切走
          handleSendRef.current?.(null, { reattachPid: pid });
        }, 1500);
      };
      // r191:没有快照的重接带 openBlock=1 —— 服务端从正在写的那一段的开头起回放(有快照的重接已种回前半截,不带)。
      if (pid) { streamActivePid = String(pid); streamAttachToken = markTurnStreamAttached(pid); }
      const streamRes = await fetch(`/api/chat/${pid}/stream${reattachPid && !seeded ? '?openBlock=1' : ''}`, { signal: controller.signal });
      if (!streamRes.ok) {
        // 非 2xx(409「已被占用」已由服务端改成新连接接管,这里是防御):响应体是 JSON 不是
        // SSE,下面的逐行解析一条 `data: ` 都匹配不到 → 循环空转一圈即结束、不抛错 → 本窗格
        // 从此没有任何追加通道,只剩一条承诺"自动追加"的后台横幅(用户实报"重开会话历史空")。
        // 追加通道断了,至少把已落盘的历史补回来,别让窗格空着(本分支从没起过流,没有别处补)。
        if (streamSid && streamOwnerPh) { try { await fetchMessagesForTab(streamSid, streamOwnerPh, { silent: true }); } catch {} }
        if (streamRes.status === 404) {
          streamProcExited = true;
          return;
        }
        recoverAttach();
        return; // 本 return 照样走 finally,finalizeInFlightRef 的 ±1 配对不破
      }
      streamAttached = true; // r146 R2:见声明处
      // attach 成功 = 三振那条 sticky 失败横幅已经过时,清掉。sticky 不自动过期,不清就
      // 一直挂着,恢复之后还在报错。函数式更新避开闭包陈旧值。
      // 注意这里【不】清失败计数:计数在收到 done(本流真的跑完)时才清,见循环之后。
      setProviderSwitchNotice((n) => (n?.sticky ? null : n));
      // R13:链路已接上,「连接中断/正在恢复」过时;takeover 是被明说的状态,不在这里清
      // (它由下一次发送或切走复位)。
      setStreamConnNotice((n) => (n === 'takeover' ? n : null));
      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      // Aggregated per-message turn state (matches what gets pushed to chatMessages on done).
      // 声明已提升到 try 外(见上),这里仅复位。**ORDERED** orderedBlocks 保留 text/
      // thinking/tool_use 内容块的时间顺序,让 UI 按模型输出的真实顺序渲染。
      // r68 种回:有快照就从快照恢复(数组浅拷贝,别把快照里的引用当本流的可变缓冲)。
      accumulatedText = seed?.text || '';
      accumulatedThinking = seed?.thinking || '';
      currentToolCalls = seed?.toolCalls ? [...seed.toolCalls] : [];
      orderedBlocks = seed?.orderedBlocks ? [...seed.orderedBlocks] : [];
      // Did we already render a visible error turn? Guards the empty-output
      // fallback below so we don't double-report.
      let sawError = false;
      // Per-content-block scratch indexed by Anthropic SDK's block `index` field.
      // Each entry: { type: 'text'|'thinking'|'tool_use', toolId?, name?, jsonBuf?, orderIdx? }
      // r68:块索引表【必须】随快照一起种回 —— 重放的首批 content_block_delta 属于 detach
      // 那一刻正在写的块,它的 content_block_start 早被消费、不在 earlyLines 里。不种回,
      // 下面 :block 查表落空 → 照旧 `if (!block) continue` 当孤儿丢弃 → 气泡冻在快照那一刻
      // 不再增长(看起来像修好了,其实是半修)。orderIdx 指向 orderedBlocks,二者同批恢复。
      const blocks = { ...(seed?.blockIndexMap || {}) };
      blocksMirror = blocks;
      // Bug #5:CLI 在多 message 场景(调工具→AI 继续生成)下偶尔重复发同一个
      // stream_event(原因未明,可能 CLI 内部 backpressure 或 retry),前端无保护
      // 累加两次导致"先先更新更新"字符级双写。
      // 用 ring buffer 缓存最近 N 个 SSE 行的内容,完全相同跳过(每条 SSE 行的
      // JSON 至少含 ev.uuid / index / delta.text 之一,合法重复的概率为 0)。
      const recentLines = [];
      const RECENT_MAX = 16;
      // reattach 期间的历史刷新器:本流不画气泡,内容全靠历史卡,所以要让历史卡随 jsonl
      // 增长。用收到的 SSE 事件当心跳做节流(1.5s),**不能**依赖 file watcher —— 打包版
      // 的 jsonl watcher 是关的(server/index.js "file-watcher disabled for packaged
      // Tauri backend"),否则整个 reattach 期间历史卡纹丝不动。
      // 归属敏感:只刷本流归属的 sid+ph(streamSid/streamOwnerPh 闭包),绝不读
      // getLocalSession() —— 流式期间用户可能已切到别的会话/项目(store 的 fetchMessages
      // 还有一层 paneSessions[tab] 乱序守卫,响应落地时切走了会整条丢弃)。
      let lastHistRefreshAt = Date.now();
      let histRefreshInFlight = false; // 上一次还没落地就不再发:慢盘/大会话时避免请求叠罗汉
      // reattach 起流即把「上次更新」的基准设成此刻(状态行从 0 秒开始数)。
      // r68:种回后走的是普通发送那条路(自己画气泡、不刷历史、状态行也不渲染),不必设。
      if (reattachPid && !seeded) histFreshRef.current = { at: Date.now(), sig: null };
      // 刷新落地后记一笔:只有本 pane 的最后一条消息签名【变了】才算"更新"。
      // fetchMessages 内部有乱序守卫(响应落地时 pane 已切走则整条丢弃),数据没被应用时
      // 签名自然不变,所以这里不需要再判一次归属。
      const noteHistApplied = () => {
        const arr = getLocalMessages(); // r146 R5:按窗格当前位置读(关左窗格后位置号会变)
        const sig = histSig(arr[arr.length - 1]);
        const prev = histFreshRef.current;
        if (prev.sig === null) { histFreshRef.current = { at: prev.at, sig }; return; } // 首次只记基线
        if (sig !== prev.sig) histFreshRef.current = { at: Date.now(), sig };
      };
      const refreshHistIfDue = (force) => {
        if (histRefreshInFlight) return;
        // r68:种回的流由直播气泡实时画,历史被 sinceTs 整段截掉 —— 刷了也不显示,纯白发请求。
        if (!shouldRefreshHist({ isReattach: !!reattachPid && !seeded, now: Date.now(), lastAt: lastHistRefreshAt, force })) return;
        const _sid = streamSid, _ph = streamOwnerPh;
        if (!_sid || !_ph) return;
        lastHistRefreshAt = Date.now();
        histRefreshInFlight = true;
        // fire-and-forget:刷新失败不影响流本身。force 撞上在途请求时被跳过也无妨 ——
        // finally 的落盘轮询本来就会再拉一次收尾。
        try {
          Promise.resolve(fetchMessagesForTab(_sid, _ph, { silent: true }))
            .catch(() => {})
            .finally(() => { histRefreshInFlight = false; noteHistApplied(); });
        } catch { histRefreshInFlight = false; }
      };
      // r191:没有快照的重接起流即重读一次历史 —— 后台续跑那条路页面手里的历史是旧的(欠账 R186-3)。
      if (reattachPid && !seeded) refreshHistIfDue(true);
      const isDuplicate = (line) => {
        if (recentLines.includes(line)) return true;
        recentLines.push(line);
        if (recentLines.length > RECENT_MAX) recentLines.shift();
        return false;
      };
      // 本流是否收到过 done 事件(正常收尾)。
      let sawDoneEvent = false;
      // r29:CLI 2.1.x 的 /clear 已是「轮换新会话」语义 —— 流里先发
      // conversation_reset(session_id=旧,new_conversation_id=新)再发 init(新 sid)。
      // 记下旧 sid,init 到达时允许窗格换绑(见 isResetBindingOrigin)。
      // 老 CLI 无此事件,本变量恒 null,行为零变化(兼容口径)。
      let conversationResetFrom = null;
      // r217:这条流收到过 cgui_rewind_cleared(见流式循环里的处理)。
      let rewindCleared = false;
      // 本流是否被服务端明确告知「已被新连接接管」(detached 事件)。以前靠"无 done 却
      // 正常结束"猜,而掐断 SSE 是同一形态 —— 猜错就把 reattach 闩死。现在只认服务端明说。
      let sawTakeover = false;
      // R13:服务端明确回过 stream_gap(游标超出保留窗)= 实时记录已截断,不走普通
      // 「空产出/掉线重连」判定,内容转历史恢复。
      let sawGap = false;
      // r182:留存判据的另两个输入(sawTopResult 声明在 try 之外,见上)。stallEnded = 后端因静默超时结束了
      // 这一轮;sawServerErrorEvent = 后端发过错误事件(进程非零退出等,不含 bad-line 噪声)。
      let stallEnded = false;
      let sawServerErrorEvent = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          // 跳过 message_start / message_stop / done / heartbeat 类不带数据的事件,
          // 这些可能因 CLI 心跳合法重复;只 dedup 含 delta 内容的 stream_event。
          if (line.includes('"content_block_delta"') || line.includes('"text_delta"') || line.includes('"input_json_delta"') || line.includes('"thinking_delta"')) {
            if (isDuplicate(line)) {
              if (typeof window !== 'undefined' && window.__cguiDebug) console.log('[cgui-dedup] skip dup', line.slice(0, 120));
              continue;
            }
          }
          let event;
          try { event = JSON.parse(line.slice(6)); } catch { continue; }
          // r182:放在所有分支之前记,后面任何 continue / break 都不会漏掉。顶层新内容(整条消息或内容块
          // 开始 / 增量)先复位 endedClean,再看是不是顶层结束事件(置 sawTopResult 与 endedClean)。
          // 上面的去重与解析失败的 continue 排在这两行之前:被跳过的重复行早先已经走过这里,不影响结果。
          if (!event.parent_tool_use_id && (event.type === 'assistant'
            || (event.type === 'stream_event' && (event.event?.type === 'content_block_start' || event.event?.type === 'content_block_delta')))) endedClean = false;
          if (event.type === 'result' && !event.parent_tool_use_id) { sawTopResult = true; endedClean = true; }
          // r197:初始化超时那条不算(进程没被结束、这一轮还在跑,见下面错误分支里的处理)。
          if (event.type === 'error' && event.error !== 'bad-line' && !isChatStartTimeoutEvent(event)) sawServerErrorEvent = true;
          if (event.type === 'stall_notice' && event.ended === true) stallEnded = true;

          // R13:每帧都带本运行的 runId(SSE id 行是 `runId:seq`)。记下来发布到流动内容
          // 容器的 data-run-id —— "这一格现在看的是哪次运行"。同值 setState 会被 React
          // 短路,不产生每帧重渲。
          if (typeof event.runId === 'string' && event.runId) setStreamRunId(event.runId);

          // r68:服务端明说 earlyLines 缓冲溢出丢过尾部(MAX_EARLY_LINES,离开极久时)⇒
          // 这次重放不完整。种回的正文会中段缺一块而客户端毫不知情 —— "悄悄丢字"比"空窗"
          // 更坏,所以整份快照就地作废,退回今天的「历史单一来源」行为。服务端把这行放在
          // 回放的最前面,所以此刻续挂的内容还没开始累加,清空即回到无快照 reattach 的起点。
          if (event.type === 'early_overflow') {
            if (seeded) {
              seeded = false;
              accumulatedText = ''; accumulatedThinking = ''; currentToolCalls = []; orderedBlocks = [];
              for (const k of Object.keys(blocks)) delete blocks[k];
              setStreamingText(''); setStreamingThinking(''); setStreamingToolCalls([]); setStreamingBlocks([]);
              resetStreamCommit(); // 挂起的那一帧作废:别把刚清掉的内容又提交回去
              setReattachStream(true);
              setStreamHistCutoff(null);
              histFreshRef.current = { at: Date.now(), sig: null }; // 状态行的"上次更新"基准
            }
            clearSeenToolResultIds();
            // r191:回放不完整 —— 累积到的正文可能中段少字、甚至把后一段的增量接到前一段上,不画尾巴(有没有快照都关)
            tailLive = false;
            setReattachTail((t) => (t && t.tok === tailToken ? null : t));
            continue;
          }

          // r177:服务端明说「本次重放从回合起点起完整」(本回合此前没有连接读过、缓冲没溢出过),
          // 放在回放最前面。没有快照的重接据此升级成种回档(与上面 early_overflow 方向相反):本流
          // 自己画直播气泡、历史按回合开始时刻截断(与正常发送同一口径)、计时起点改成回合开始时刻、
          // 「已种回」置真(收尾时据它写直播快照)。正常发送的首次连接、有快照的重接一律忽略。
          if (event.type === 'replay_complete') {
            if (isCurrentTurn() && shouldUpgradeReattachOnReplayComplete({ isReattach: !!reattachPid, seeded, turnStartedAt: event.turnStartedAt })) {
              seeded = true;
              // r191:升级后本流自己画直播气泡,不再画尾巴
              tailLive = false;
              setReattachTail((t) => (t && t.tok === tailToken ? null : t));
              turnStreamStart = event.turnStartedAt;
              streamStartRef.current = event.turnStartedAt;
              setReattachStream(false);
              setStreamHistCutoff({ sinceTs: event.turnStartedAt, keepUser: true });
            }
            continue;
          }

          // r29:/clear 轮换(CLI 2.1.x):旧会话归档、本流后续 init 属于新会话。
          // 立即清本 pane 的流式本地消息(旧会话残影不属于新会话);窗格换绑在
          // init 到达时做 —— 新 sid 以 init 的 session_id 为准(既有绑定路径的权威
          // 口径;事件缺 session_id 时用本流归属 streamSid 兜底)。老 CLI 无此事件。
          if (event.type === 'conversation_reset') {
            conversationResetFrom = event.session_id || streamSid || null;
            streamAbsorbedSteers.length = 0;
            setAbsorbedSteers(EMPTY_ARRAY);
            setChatMessages([]);
            roundUuidsRef.current = new Set();   // r141:旧会话归档,它的 uuid 不得留到新会话
            streamOwnUuids.clear();
            settledDecodeMs = 0; settledDecodeOutTok = 0;
            stepStartedAt = 0; stepFirstDeltaAt = 0; stepLastDeltaAt = 0; stepOutTok = 0; stepDeltaChars = 0; lastLiveRateAt = 0;
            resultTurnMetrics = null; resultAssistantUuids = [];
            dropUserStash(conversationResetFrom); // r118:旧会话归档,它的暂存气泡别在切回时被补回来
            dropRetained(conversationResetFrom); // r182:旧会话归档,它的留存副本一并删
            dropStashedLocalNotices(conversationResetFrom); // r246:旧会话的暂存提示同样作废
            continue;
          }

          // r217(接口 3.2、3.3):带回退点冷启动的命令行在 system/init 之前出错,服务端已删掉回退点 —— 这条消息没有发出,
          // 处理见 applyRewindCleared(与 POST 直接回 500 带 rewindCleared 共用)。之后这条流的错误结果不再处理:不画 ❌、
          // 不走自动纠错重发;结束事件照常认。
          if (event.type === 'cgui_rewind_cleared') {
            rewindCleared = true;
            sawError = true;
            await applyRewindCleared(event.sessionId);
            continue;
          }
          if (rewindCleared && event.type !== 'done') continue;

          // Capture the new session id when starting from a draft.
          // IMPORTANT: go through `setSelectedSession` setter so the new id is
          // persisted to localStorage. Bypassing it (raw `useStore.setState`)
          // leaves localStorage with the old draft (sessionId=null), so a
          // page refresh forgets the session even though it exists on disk.
          if (event.type === 'system' && event.subtype === 'init' && event.session_id) {
            streamSid = event.session_id; // 本次流归属的真 sid(draft 发起时在此确定)
            if (isCurrentTurn() && streamingRef.current && myPaneStreamKey !== event.session_id) {
              bindPaneStream(event.session_id);
            }
            useStore.getState().clearSessionStopped?.(event.session_id); // draft 首发:真 sid 此刻才知道
            // R8-5:MCP server 有问题(needs-auth/failed 等此前静默不可用,用户只看到工具调不动)时提示。
            // 多个合并成一条;字段缺失/空数组纯函数内静默。r163:pending(正在连接)不算问题;
            // 同一 server 同一状态按「账本」跨进程只提示一次(见 mcpNoticeLedger 注释),
            // setModel 补发的 init、reattach 回放的 init、新进程的 init 报同样的问题都不重弹。
            // 窗口在后台(document.hidden)时这条提示没人看到:照常弹,但不记账,下一次 init 再给出来。
            const mcpNotice = formatMcpServerNotice(mcpNoticeLedger.take(event.mcp_servers, { record: !document.hidden }));
            if (mcpNotice) setProviderSwitchNotice({ text: mcpNotice });
            // Record the provider this turn ran under so a later switch can strip
            // now-invalid thinking-block signatures. Model name can't tell a mimo
            // relay (claude-* names) from official, so we key off the live hint.
            useStore.getState().setLastProvider(
              event.session_id,
              useStore.getState().currentProvider?.providerHint || 'anthropic',
            );
            const sel = getLocalSession();
            // 归属校验(用户实报串扰:会话A运行时新建会话B,B 首条消息 --resume 进了A):
            // init 到达时当前选中可能已不是发起这次流的会话——只判"sel 是 draft"会把 A 的
            // session_id 抢绑到无辜的新 draft B 上,B 的下一条消息就串进 A。两个泄漏路径都堵:
            // 判定逻辑在 utils/routing.js(纯函数,test:routing 覆盖串扰家族全部场景)。
            const startedAsDraft = !selectedSession?.sessionId;
            // sidecar 归属发起这条流的 draft，不归属 init 到达时屏幕上正显示的 pane。
            // 因而绑定必须独立于 selIsOrigin：切 pane/关原 pane 后仍按闭包中的 draft owner
            // 升级；UI 会话对象是否换绑继续由下面的严格 origin 守卫决定，二者不混用。
            if (startedAsDraft) {
              void bindDraftAttachmentSidecarsOnInit(selectedSession, event.session_id)
                .then(reportAttachmentSidecarResult);
            }
            const selIsOrigin = isInitBindingOrigin(startedAsDraft, selectedSession?.draftId, sel);
            // r29:/clear 轮换换绑(独立于 draft-origin 块,不迁输入历史/草稿 —— 那些
            // 属于旧会话)。队列/流归属随窗格走:这个窗格的会话现在是新会话。
            const resetIsOrigin = !selIsOrigin && isResetBindingOrigin(conversationResetFrom, sel);
            if (resetIsOrigin) {
              conversationResetFrom = null; // 一次性消费:换绑后本流后续 init 不再触发
              useStore.getState().migrateSessionKey(queueKeyFor(sel), event.session_id);
              if (streamOwnerKeyRef.current === queueKeyFor(sel)) {
                setStreamOwner(event.session_id);
              }
              // 清历史 + 归属守卫直接认领新 sid(旧会话历史不属于新会话;
              // setPaneMessages 同写 arr+sid+pane0 镜像,无需再 claimPaneMessages)。
              { const _pi = paneIndexNow(); if (_pi >= 0) useStore.getState().setPaneMessages(_pi, [], event.session_id); } // r146 R5
              // r246 新1:这次换绑是同一条流换编号,不是切会话 —— 登记一次性标记,切会话 effect 认它(不断开本流、
              // 不清本地条目;否则流被中止,「✅ 会话已清空」完成提示执行不到,或刚加上就被同一个 effect 清掉)。
              clearRebindRef.current = { from: sel?.sessionId || null, to: event.session_id, projectHash: sel?.projectHash || null };
              // 新会话对象:身份/路径/模型继承,标题类字段清零(旧会话的标题不属于它,
              // 侧栏刷新后由 jsonl 重新解析)。
              setSelectedSession({
                ...sel,
                draft: false,
                sessionId: event.session_id,
                firstPrompt: '',
                customTitle: '',
                aiTitle: '',
                messageCount: 0,
                archived: false,
              });
              // 侧栏列表刷新:旧会话保留(已归档语义)、新会话出现。打包版无 watcher,
              // 靠这一脚;面板槽与旧槽同刷(同 r29-newsession 口径)。
              const _rh = sel?.projectHash;
              if (_rh) {
                useStore.getState().fetchSessionsForPanel(_rh);
                useStore.getState().fetchSessions(_rh, { silent: true });
              }
            }
            if (selIsOrigin) {
              markSelfWrite(event.session_id);
              if (!reattachPid) {
                recordSessionProviderNow(event.session_id);
              }
              const _draftOwnerKey = queueKeyFor(sel);
              // 乐观目标与 pane 的 draft→real 换绑同批迁移。若状态不属于该 draft，
              // 纯函数保持原引用，异步 init 不会把别的会话目标抢到本 session。
              setOptimisticGoalState((prev) => migrateOptimisticGoalOwner(
                prev, _draftOwnerKey, event.session_id,
              ));
              try { migrateSessionVisibilityOwner(localStorage, _draftOwnerKey, event.session_id); } catch {}
              // Carry the draft's per-session model/permission pins to the real
              // session id so a model picked for a brand-new chat doesn't revert.
              useStore.getState().migrateSessionKey(_draftOwnerKey, event.session_id);
              // I4:草稿流拿到真 sessionId,把流归属 key 一并升级,否则 setSelectedSession
              // 把当前会话 key 变成真 id 后,渲染层会判定"流不属于当前会话"而误隐藏本条流。
              if (streamOwnerKeyRef.current === _draftOwnerKey) {
                setStreamOwner(event.session_id);
              }
              // opus/sonnet 双审计:draft-key 升级成真 sid 后,两处本地态还挂着旧键,必须一并迁:
              // ①chatMessages 里 ownerKey=draft-key 的本地注记(draft 里发的 /btw 气泡等)——
              // visibleChat 按 ownerKey===sessionQueueKey 门控,不迁则键永不匹配、气泡凭空消失
              // (btw 无 jsonl 孪生=内容丢失);②ChatInput 的 localStorage 草稿(cgui-draft:<key>)——
              // draftKey 变更 effect 会读新键(必空)把正在打的下一条消息清掉,先把旧值复制过去。
              {
                const _dk0 = _draftOwnerKey;
                migrateUserStash(_dk0, event.session_id); // r118:draft 键下的用户气泡暂存随同改键
                migrateRetained(_dk0, event.session_id); // r182:draft 键下的留存副本随同改键
                migrateLocalNoticeStash(_dk0, event.session_id); // r246:draft 键下的本地提示暂存随同改键
                setChatMessages((prev) => (prev.some((m) => m.ownerKey === _dk0)
                  ? prev.map((m) => (m.ownerKey === _dk0 ? { ...m, ownerKey: event.session_id } : m))
                  : prev));
                // r193 F1:提示条按所属会话同批改挂(如首条消息「有 N 张图没能带上」),否则会话键换成真 sid
                // 后渲染层按 ownerKey 对不上把它藏掉。只看 ownerKey;无所属 / 属于别的会话的原样不动。
                setProviderSwitchNotice((prev) => migrateNoticeOwner(prev, _dk0, event.session_id));
                try {
                  const _dv = localStorage.getItem(`cgui-draft:${_dk0}`);
                  if (_dv) { localStorage.setItem(`cgui-draft:${event.session_id}`, _dv); localStorage.removeItem(`cgui-draft:${_dk0}`); }
                } catch {}
                // r247:输入框里还没发出的附件随文字草稿一起迁到正式编号下(状态库内存那份与本地存储镜像);
                // 迁移时还在上传的,上传完成时按附件编号找到迁移后的那一份写回。
                useStore.getState().migrateDraftAttachments(_dk0, event.session_id);
                useStore.getState().migrateDraftContextChips(_dk0, event.session_id);
                // 输入历史同迁:draft 期 saveHistoryEntry 写的是 cgui-input-history:draft-<hash> 旧键,
                // 不迁则首条历史滞留旧键、且会污染该项目下一个 draft 的历史列表。幂等(旧键空则不动)。
                try {
                  const _hv = localStorage.getItem(`cgui-input-history:${_dk0}`);
                  if (_hv && _hv !== '[]') { localStorage.setItem(`cgui-input-history:${event.session_id}`, _hv); localStorage.removeItem(`cgui-input-history:${_dk0}`); }
                } catch {}
              }
              // 串扰窗口1守卫的 draft→真 sid 升级:pane 历史(draft 期为空)的归属标记
              // 同步升级成真 sid,否则绑定后、首次 fetch 回来前守卫会误藏活会话。
              { const _pi = paneIndexNow(); if (_pi >= 0) useStore.getState().claimPaneMessages(_pi, event.session_id); } // r146 R5
              setSelectedSession({
                ...sel,
                draft: false,
                sessionId: event.session_id,
              });
            }
            // 以下两件事是"会话 A 已真实诞生"的事实处理,与"当前选中是谁"无关——用户已切走
            // (selIsOrigin=false)时也照做:标题该生成、列表该出现 A。数据全取发起时闭包
            // (prompt/cwd/selectedSession),不碰 getLocalSession()。
            if (startedAsDraft) {
              // 草稿键下属于这个会话的排队、留言、输入历史转到正式编号(r196:抽成 utils/draftPromotion.promoteDraftArtifacts,
              // 后台排空在没有窗格负责这个草稿时调同一个函数)。用发起时闭包里的草稿键(selectedSession;sel 是当前选中,
              // 用户已切走时会错迁别的会话)。selIsOrigin=false(已切走)时上面的 origin 块不执行,这里兜底;
              // selIsOrigin=true 时上面已迁空,这里幂等 no-op。
              const _dk = queueKeyFor(selectedSession);
              promoteDraftArtifacts(_dk, event.session_id);
              // r193 F1:切走前挂在本窗格、所属草稿键的提示条同样改挂(selIsOrigin=true 时上面已改挂,这里 no-op)。窗格级状态,留在窗格。
              if (!selIsOrigin) setProviderSwitchNotice((prev) => migrateNoticeOwner(prev, _dk, event.session_id));
              endFinalizing.add(event.session_id); // r196:收尾登记追加正式编号
              // Q3 标题提速:新会话拿到真 sid 就立刻并行生成标题(只用首条用户消息,
              // 不等回复完成)。失败时 result 后的兜底逻辑(带 firstAssistant)会重试。
              try {
                const _sid = event.session_id;
                const _st = useStore.getState();
                if (!titleAttempted.has(_sid) && !_st.customTitles[_sid] && !_st.autoTitles[_sid] && autoTitlePrompt && !hiddenUserMessage) {
                  titleAttempted.add(_sid);
                  const _m = String(_st.modelBySession[_sid] || _st.currentModel || '').replace(/\[1m\]/i, '');
                  fetch('/api/chat/title', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ firstUser: autoTitlePrompt, firstAssistant: '', cwd, model: _m, sessionId: _sid }),
                  }).then((r) => r.json()).then((d) => {
                    if (d?.title) useStore.getState().setAutoTitle(_sid, d.title);
                    else titleAttempted.delete(_sid);
                  }).catch(() => { titleAttempted.delete(_sid); });
                }
              } catch {}
              const hash = selectedSession?.projectHash;
              // Retry triple — jsonl write timing varies. First attempt may
              // hit the brief window before the CLI flushes; later ones catch
              // up. silent so loading flag doesn't flicker.
              // r29:侧栏渲染源是 sessionsByProject(fetchSessionsForPanel),只刷旧单值槽
              // sessions 的话打包版(无文件 watcher)新会话永远不进项目会话列表;旧槽
              // 仍被权限卡门禁/@面板/监控反查消费,两处都刷。
              if (hash) {
                [400, 1200, 3000].forEach((ms) =>
                  setTimeout(() => {
                    useStore.getState().fetchSessionsForPanel(hash);
                    useStore.getState().fetchSessions(hash, { silent: true });
                  }, ms)
                );
              }
            }
          }

          // 压缩边界(原生 auto-compact 或手动 /compact 都会发):立即插一条压缩分隔,
          // 用户当场看到上下文被压缩,不必等回合结束 refetch。回合结束 chatMessages 被清空,
          // 换成 jsonl 里的 isCompactSummary divider(同一条),不会重复。(#5)
          if (event.type === 'system' && event.subtype === 'compact_boundary') {
            // r208:记下这一轮的起点(roundStartTs)。渲染时已显示的历史里有不早于它的压缩分隔线(同一次压缩被重读进来)就不画这条
            // (renderChatBase / utils/liveCompactDivider.js)。正常发送 / 带快照的重接:起流时刻。没有快照的重接以历史为展示来源,
            // 起点取历史里这一轮提示词的时间 —— 重放可能把重接之前那次压缩再送一遍,重接那一刻晚于它;取不到再用起流时刻。
            const liveCompactPromptTs = unseededReattach() && paneStillOn(sessionQueueKey, streamSid) ? lastPromptTs(getLocalMessages()) : 0;
            const liveCompactRoundStartTs = liveCompactPromptTs || turnStreamStart;
            setChatMessages((prev) => {
              if (prev.some((m) => m.type === 'compact' && m._live)) return prev;
              return [...prev, { type: 'compact', uuid: 'live-compact', _live: true, ownerKey: streamSid || sessionQueueKey, roundStartTs: liveCompactRoundStartTs }];
            });
            // U8:压缩边界后,压缩前写入的即时 usage 已是旧值,清掉 —— 否则它优先级
            // 高于 jsonl 的 lastUsage,徽章在压缩后纹丝不动(用户报告)。
            setLiveContextUsage(null);
            // r11-⑥:对齐 CLI 自身渲染器 —— boundary 即压缩结束,收掉自动压缩动画行
            // (只清压缩态,别的等待行如 api_retry 不受 boundary 影响)。
            if (autoCompactTransition(event) === false) {
              setLiveStatus((prev) => (prev?.compacting ? null : prev));
            }
          }

          // 等待状态(G):SDK system status —— sdk.d.ts 实测结构
          // { type:'system', subtype:'status', status:'compacting'|'requesting'|null,
          //   compact_result?, compact_error? }。compacting 覆盖 auto-compact(非用户
          // /compact 触发,原来只有 compact_boundary 一条分隔、压缩过程零反馈)。
          // requesting 每次 API 调用都发,太噪,不渲染;status:null=阶段结束,清行。
          if (event.type === 'system' && event.subtype === 'status') {
            // r11-⑥:自动压缩复用手动压缩的同一动画组件(CompactProgressBar,渲染见
            // liveStatus 行),文案标注「自动压缩」。起止全以真实事件为准(检测分支
            // autoCompactTransition,取证见 utils/compactStatus.js),不做定时假动画。
            // 手动 /compact(isCompact)不带 compacting 标记 —— 它的动画在 Connecting
            // 占位块里(Compacting + 进度条),保持原行为不双份。
            const _ac = autoCompactTransition(event);
            if (_ac) setLiveStatus(isCompact ? { text: '正在压缩上下文…' } : { text: '正在自动压缩上下文…', compacting: true });
            else setLiveStatus(null);
            if (event.compact_result === 'failed' && event.compact_error) {
              setProviderSwitchNotice({ text: `上下文压缩失败:${String(event.compact_error).slice(0, 120)}` });
            }
          }
          // 自动拒绝(M2):canUseTool 走 deny 短路时不弹卡片,SDK 另发一条
          // { type:'system', subtype:'permission_denied', tool_name, tool_use_id, message,
          //   decision_reason_type?, decision_reason?, agent_id? }。覆盖 auto 档分类器拒 /
          //   deny 规则 / dontAsk 档拒 / 后台代理自动判定四条路径——它们此前在界面上只留下
          //   一条 is_error 的 tool_result,拒绝原因完全不可见。按 tool_use_id 去重(同一次
          //   调用只发一条),ownerKey 走流归属,和 goal 提示同一套门控。
          // r151b:跨会话消息的来源气泡(直播)。xs_message = GUI 投递的那条(点卡片兑换后服务端在本回合
          // 模型输出之前补发);顶层 result 带 origin.kind:"peer"、不是子代理回传、不是 GUI 自己投递的
          // (senderTaskId / hostInjected)= 经 CLI 原生通道从别的会话来的。本回合的回复在流结束时才进
          // chatMessages,所以追加在末尾就是"该回合之前";按 uuid 去重(重放 / reattach 不画两遍)。
          if (event.type === 'xs_message' || event.type === 'result') {
            // r151c 先修 4:原生气泡带上本回合的起流时刻(按来源名对账时历史条目不得早于它,见 utils/xsession.js peerLanded)
            const peer = event.type === 'xs_message' ? peerFromXsEvent(event) : peerFromResultEvent(event, turnStreamStart);
            if (peer) setChatMessages((prev) => (prev.some((m) => m.uuid === peer.uuid) ? prev : [...prev, { ...peer, ownerKey: streamOwnerSid() }]));
          }
          if (event.type === 'system' && event.subtype === 'permission_denied') {
            const dUuid = 'denied-' + (event.tool_use_id || event.uuid || Date.now());
            setChatMessages((prev) => (prev.some((m) => m.uuid === dUuid) ? prev : [...prev, {
              uuid: dUuid,
              type: 'denial',
              ownerKey: streamOwnerSid(),
              timestamp: new Date().toISOString(),
              toolName: event.tool_name || '',
              reasonType: event.decision_reason_type || '',
              // 截断:拒绝语里内嵌被拒命令的完整文本(heredoc 长命令会整段上屏),
              // 同本文件 compact_error 的处理口径。
              message: String(event.message || event.decision_reason || '').slice(0, 300),
              // r151a:自动档审核的两种说法用 decision_reason(审核给的原因),同样截 300 字。
              kind: denialKind(event.decision_reason_type, event.decision_reason, event.message),
              reason: String(event.decision_reason || event.message || '').slice(0, 300),
            }]));
          }
          // r316: 自动模式续跑防死循环熔断事件，保留在本地提示列表防止回合落盘时被整清。
          if (event.type === 'system' && event.subtype === 'auto_denial_circuit_open') {
            const cUuid = 'denial-circuit-' + (event.uuid || event.tool_use_id || Date.now());
            setChatMessages((prev) => (prev.some((m) => m.uuid === cUuid) ? prev : [...prev, {
              uuid: cUuid,
              type: 'denial-circuit-open',
              ownerKey: streamOwnerSid(),
              timestamp: new Date().toISOString(),
              toolName: event.tool_name || '',
              toolUseId: event.tool_use_id || '',
              reason: event.reason || '',
              message: String(event.message || '自动续跑已触发防死循环熔断保护，请手动发送消息继续。').slice(0, 300),
            }]));
          }
          // r49b②:CLI init 回报的生效档位与请求档不一致(guard 拒了 auto/plan)——
          // 服务端对账后发这条系统行。按「请求档+实际档」去重(同一组合只留一行),
          // ownerKey 走流归属,和自动拒绝提示同一套门控。
          // r103:服务端随 init 下发的【GUI 侧认定窗口】(压缩联动值,或用户显式设置值)。
          // CLI 对它不认识的第三方模型自报窗口恒 200K,但 GUI 已把 CLI 的真实窗口/压缩线
          // 抬到这个值 —— 徽章分母必须跟它走,否则显示与实际压缩行为相反。写进与
          // /api/model-window 同一个缓存(source:'linked' 压过 provider/cli),并广播刷新
          // 正在显示的分母(与 R8-6 同一事件,缓存命中路径不会 refetch)。
          if (event.type === 'system' && event.subtype === 'context_window'
              && Number.isFinite(event.linkedContextWindow) && event.linkedContextWindow > 0) {
            for (const wk of new Set([event.model, turnModel].filter(Boolean))) {
              // r113:显式设置的窗口必须经仲裁钳位(官方 200K 模型选 1M 时,直写会让整回合
              // 显示 xx/1M,压缩横幅与 ≥80% 红线一并被压住)。只送 linked 三槽,重算交给纯函数。
              const picked = reconcileBadgeWindow(resolvedWindowMeta.get(wk), {
                linked: event.linkedContextWindow,
                linkedSource: event.linkedContextWindowSource ?? null,
                linkedOrigin: event.linkedContextWindowOrigin ?? null,
              }, wk);
              resolvedWindowCache.set(wk, picked.window);
              resolvedWindowMeta.set(wk, picked);
              try { window.dispatchEvent(new CustomEvent('cgui:model-window-cli', { detail: { model: wk } })); } catch {}
            }
          }
          if (event.type === 'system' && event.subtype === 'mode_mismatch') {
            const ownerSid = streamOwnerSid();
            const mUuid = `mode-mismatch-${event.requested}-${event.effective}${event.reason ? `-${event.reason}` : ''}`;
            setChatMessages((prev) => (prev.some((m) => m.uuid === mUuid) ? prev : [...prev, {
              uuid: mUuid,
              type: 'mode-mismatch',
              ownerKey: ownerSid,
              timestamp: new Date().toISOString(),
              requested: event.requested,
              effective: event.effective,
              // r151a:服务端门控降级(第三方 auto 未开启)时带 reason,提示行换说法。
              ...(typeof event.reason === 'string' ? { reason: event.reason } : {}),
            }]));
            // r313:在无更新在途切档时静默校正选择器状态,绝不触发二次 POST。
            if (
              ownerSid
              && typeof event.effective === 'string'
              && PERMISSION_MODES.includes(event.effective)
              && !hasInflightPermissionModeSwitch(ownerSid)
            ) {
              useStore.getState().syncEffectivePermissionMode(ownerSid, event.effective, null);
            }
          }
          // r200:命令行中途换了模型(原模型的回复被安全检查拦下,设置里允许不问直接换)。在这一轮里加一行说明;
          // 命令行也把这条写进会话记录 —— 它不是本地提示,回合落盘后随本地副本清掉,由读历史那份接手(同一 uuid),
          // 所以同一条只画一次。不弹框、不打断这一轮,也不动模型菜单的选择(下一轮照样先按用户选的模型发)。
          // r206:scope 为 'local' 的是子代理 / 旁问 / 后台分支那一次回复换了模型,会话的模型没变,不画进主对话;
          // 'session' 或没有 scope(老版本命令行)的照旧画。读历史那边(session-reader.js)同样按 scope 过滤。
          if (event.type === 'system' && event.subtype === 'model_refusal_fallback' && event.scope !== 'local') {
            const fbNotice = modelFallbackNoticeOf(event);
            setChatMessages((prev) => (prev.some((m) => m.uuid === fbNotice.uuid) ? prev : [...prev, { ...fbNotice, ownerKey: streamOwnerSid() }]));
          }
          // 等待状态(G):API 可重试错误(限流/5xx/超时),SDK 自动退避重试 ——
          // { type:'system', subtype:'api_retry', attempt, max_retries, retry_delay_ms,
          //   error_status: number|null }(null=无 HTTP 响应的连接错误)。
          // 子代理"勾号过早"根治(v0.2.210,实测+opencode 调研定案):CLI/SDK 为每个 Task 子代理
          // 发【权威终态事件】——{type:'system', subtype:'task_notification', tool_use_id, status:
          // completed|failed|stopped}(实测恒在子代理真正结束那刻、带我们的卡片键 tool_use_id)。
          // 据此精确标 done,不再靠 tool_result(124ms 提前回执,竞态)也不靠 5s 猜时长。
          // task_started 建立 task_id↔tool_use_id 映射,供只带 task_id 的 task_updated 兜底。
          if (event.type === 'system' && event.subtype === 'task_started' && event.task_id && event.tool_use_id) {
            const _s0 = useStore.getState();
            const _ownerSid = streamOwnerSid();
            // r317:历史普通子代理经 SendMessage 复开时，event.task_id 为原 agentId、event.tool_use_id 为新 SendMessage id；
            // 先按 (sessionId, task_id) 归位回原条目 origKey 并记录别名，绝不新建无名假卡片。
            const _reopenedOrig = event.task_type === 'local_agent'
              ? resolveReopenedAgentOrigKey({
                activeAgents: _s0.activeAgents,
                sessions: _s0.sessions,
                sessionId: _ownerSid,
                taskId: event.task_id,
              })
              : null;
            if (_reopenedOrig && _reopenedOrig !== event.tool_use_id) {
              registerSendAlias(event.tool_use_id, _reopenedOrig);
              taskIdToToolUse[event.task_id] = _reopenedOrig;
              const _prevOrig = _s0.activeAgents[_reopenedOrig];
              _s0.upsertAgent(_reopenedOrig, {
                status: 'working',
                taskManaged: true,
                taskId: event.task_id,
                agentTaskId: event.task_id,
                activeRunToolUseId: event.tool_use_id,
                followupStarted: true,
                followupError: null,
                optimisticStop: false,
                terminalAuthoritative: false,
                historyFinal: true,
                sessionId: _prevOrig?.sessionId || _ownerSid,
              });
            } else {
              taskIdToToolUse[event.task_id] = event.tool_use_id;
              // r198:主线程里登记为前台的任务(命令开始约 3 秒后命令行才登记)→ 卡片出现「移到后台」按钮。
              if (event.is_backgrounded === false && !event.parent_task_id) {
                _s0.markFgTask(event.tool_use_id, { sessionId: _ownerSid, taskId: event.task_id });
              }
              if (_s0.activeAgents[event.tool_use_id]) {
                _s0.upsertAgent(event.tool_use_id, {
                  taskManaged: true,
                  taskId: event.task_id,
                  ...(event.task_type === 'local_agent' ? { agentTaskId: event.task_id } : {}),
                  sessionId: _s0.activeAgents[event.tool_use_id].sessionId || _ownerSid,
                });
              } else if (event.task_type === 'local_agent') {
                _s0.upsertAgent(event.tool_use_id, {
                  name: event.subagent_type || 'Agent',
                  description: event.description || '',
                  status: 'working',
                  startedAt: Date.now(),
                  taskManaged: true,
                  taskId: event.task_id,
                  agentTaskId: event.task_id,
                  sessionId: _ownerSid,
                });
              } else if (event.task_type === 'local_bash') {
                const _prevBg = _s0.bgTasks?.[event.tool_use_id];
                _s0.upsertBgTask(event.tool_use_id, {
                  command: _prevBg?.command || '',
                  description: event.description || _prevBg?.description || '',
                  status: 'running',
                  startedAt: _prevBg?.startedAt || Date.now(),
                  shellId: event.task_id || _prevBg?.shellId,
                  ...(event.output_file ? { outputPath: event.output_file } : {}),
                  sessionId: _prevBg?.sessionId || _ownerSid,
                });
              }
            }
            // workflow 实时可见性(v0.2.212,实测定档):Workflow 工具起的独立 runtime agent 不发
            // 带 parent_tool_use_id 的 stream 增量,所以现有 activeAgents 对它建 0 条目、监控看不见;
            // 但父流【实时发】task_started(task_type:'local_workflow', workflow_name, tool_use_id)
            // + task_progress + 权威 task_notification(全带同一 tool_use_id)。这里为 workflow 单元
            // 建一个 activeAgents 条目(tool_use_id 为键),后续 task_progress 滚动描述、task_notification
            // 走现有 finalizeAgent 自动收尾——纯客户端小改,复用已建的 task_notification 架构。
            if (event.task_type === 'local_workflow') {
              const _st = useStore.getState();
              if (!_st.activeAgents[event.tool_use_id]) {
                _st.upsertAgent(event.tool_use_id, {
                  workflow: true,
                  taskManaged: true,
                  name: event.workflow_name || 'workflow',
                  description: event.description || '',
                  status: 'working',
                  startedAt: Date.now(),
                  taskId: event.task_id,
                  sessionId: streamOwnerSid(),
                });
              }
            }
          }
          // 进度:滚动更新描述(同 tool_use_id),不改状态。两个来源——
          //   workflow 单元:description 随步骤变化;
          //   普通子代理:开了 agentProgressSummaries 后每 ~30s 一条 summary(现在时的
          //     "正在做什么"),优先于静态的派发 description。
          // 原来这里带 `?.workflow` 守卫,子代理的 summary 全被丢掉,故放宽到任意已建条目
          // (条目不存在时不建,避免凭空冒出卡片)。
          if (event.type === 'system' && event.subtype === 'task_progress' && event.tool_use_id) {
            const _st = useStore.getState();
            const _tpId = resolveSendAlias(event.tool_use_id) || event.tool_use_id;
            const desc = event.summary || event.description;
            if (desc && _st.activeAgents[_tpId]) {
              _st.upsertAgent(_tpId, { description: desc });
            }
            // 工作流阶段/助手表:有表才整表替换(缺表保留上一份),权威终态之后到达的
            // 整条丢弃,乐观 stopped 只冻 status 不冻表。判据与 applyWorkflowProgress
            // (WS 兜底那条路)逐字一致,改一处必须改两处。
            const _wfa = _st.activeAgents[_tpId];
            if (Array.isArray(event.workflow_progress) && _wfa
                && (!['done', 'error', 'stopped'].includes(_wfa.status) || _wfa.optimisticStop)) {
              _st.upsertAgent(_tpId, { wfProgress: event.workflow_progress, wfProgressAt: Date.now() });
            } else if (Array.isArray(event.workflow_progress) && !_wfa) {
              // 刷新/重开后正在跑的工作流:条目随内存没了(它只由 live 的 task_started 建),
              // 这段空窗里的进度事件原来整批丢掉 → 卡片停在"状态未知"。带表的事件就是
              // "工作流在跑"的证据(缺表的心跳分不清工作流/普通子代理,一律不建),
              // 缺条目时补一条最小的(判据与 WS 那条路共用 utils/workflowEntry.js)。
              const _fresh = rebuildWorkflowEntry({ toolUseId: _tpId, taskId: event.task_id || null, sessionId: streamOwnerSid() });
              if (_fresh) _st.upsertAgent(_tpId, { ..._fresh, wfProgress: event.workflow_progress, wfProgressAt: Date.now() });
            }
          }
          // r198:任务被转到后台(task_updated 的 is_backgrounded)或结束了 → 不再是前台任务,按钮收起。task_updated 不带
          // tool_use_id:先查本流的映射,跨回合 / 重新接上后映射为空时按任务编号查前台任务表。
          if (event.type === 'system' && event.task_id && (event.subtype === 'task_notification'
              || (event.subtype === 'task_updated' && (event.patch?.is_backgrounded === true || ['completed', 'failed', 'killed'].includes(event.patch?.status))))) {
            const _fg = useStore.getState().fgTasks;
            const _fgId = event.tool_use_id || taskIdToToolUse[event.task_id]
              || Object.keys(_fg).find((k) => _fg[k] && _fg[k].taskId === event.task_id);
            if (_fgId) useStore.getState().clearFgTask(_fgId);
          }
          if (event.type === 'system' && event.subtype === 'task_notification') {
            const _st = useStore.getState();
            const rawTuid = event.tool_use_id || (event.task_id ? taskIdToToolUse[event.task_id] : null);
            const tuid = resolveSendAlias(rawTuid) || (rawTuid && _st.activeAgents[rawTuid] ? rawTuid : findAgentIdByTaskId(_st, event.task_id)) || rawTuid;
            // authoritative=true:权威终态,允许覆盖 taskManaged 的猜测性 stopped(停止链路 #1 UI 侧)。
            if (tuid && _st.activeAgents[tuid]) finalizeAgent(_st, tuid, event.status, undefined, true);
          }
          // 直播补齐(2026-09-13):子代理完成通知之后紧跟的一条伴随事件(见 chat.js 的
          // queueLiveSubagentUsage)—— 服务端在完成那一刻定向读了它那一条转写,把金额
          // 条目带过来。存进 store 后,还在进行中的直播回合的卡片立刻有金额,不必等回合
          // 结束的历史刷新(用户需求原话:子代理的花费在其完成后自动显示)。
          if (event.type === 'subagent_usage' && event.subagentUsage) {
            const rawUsageTu = event.subagentUsage.toolUseId || event.tool_use_id || null;
            useStore.getState().pushLiveSubUsage({
              ...event.subagentUsage,
              toolUseId: resolveSendAlias(rawUsageTu) || rawUsageTu,
            });
          }
          // r253: 服务端伴随事件 turn_metrics —— 主回合权威纯解码测速结果
          if (event.type === 'turn_metrics' && event.turnMetrics && typeof event.turnMetrics === 'object' && !Array.isArray(event.turnMetrics)) {
            resultTurnMetrics = event.turnMetrics;
            resultAssistantUuids = Array.isArray(event.assistantUuids)
              ? event.assistantUuids.filter((u) => typeof u === 'string' && u)
              : [];
            if (resultAssistantUuids.length > 0) {
              rememberTurnMetrics([...streamOwnUuids, ...resultAssistantUuids], resultTurnMetrics);
            }
            const tpsVal = typeof event.turnMetrics.tps === 'number' ? event.turnMetrics.tps : NaN;
            if (Number.isFinite(tpsVal) && tpsVal > 0 && isCurrentTurn()) {
              setLiveTokenRate(tpsVal);
            }
            continue;
          }
          if (event.type === 'system' && event.subtype === 'task_updated'
              && ['completed', 'failed', 'killed'].includes(event.patch?.status)) {
            const _st = useStore.getState();
            // 第三条路(批A A4):taskIdToToolUse 是本流的局部 map,跨回合/reattach/刷新后为空。
            // task_started 已把 taskId 钉在条目上,扫 activeAgents 反查即可。
            const rawUpdTu = event.tool_use_id || (event.task_id ? taskIdToToolUse[event.task_id] : null);
            const tuid = resolveSendAlias(rawUpdTu) || (rawUpdTu && _st.activeAgents[rawUpdTu] ? rawUpdTu : null)
              || findAgentIdByTaskId(_st, event.task_id);
            if (tuid && _st.activeAgents[tuid]) finalizeAgent(_st, tuid, event.patch.status === 'killed' ? 'stopped' : event.patch.status, undefined, true);
          }
          // r151a:审核进行中。缺 tool_use_id 或 status 不是 checking / done 的一律忽略。
          if (event.type === 'system' && event.subtype === 'permission_check_status') {
            const cid = typeof event.tool_use_id === 'string' && event.tool_use_id ? event.tool_use_id : null;
            if (cid && event.status === 'checking') {
              const cname = currentToolCalls.find((t) => t.id === cid)?.name || '';
              setAuditChecking((prev) => [...prev.filter((x) => x.id !== cid), { id: cid, toolName: cname }]);
            } else if (cid && event.status === 'done') {
              setAuditChecking((prev) => (prev.some((x) => x.id === cid) ? prev.filter((x) => x.id !== cid) : prev));
            }
          }
          // r313:长 Hook 30s 心跳 —— 仅当前查看的活跃会话响应,绝不覆盖有效 api_retry / rate_limit 提示;
          // 非心跳 tool_progress 到达时清掉旧心跳提示。
          if (event.type === 'tool_progress') {
            if (event.heartbeat === true) {
              if (isCurrentTurn() && paneStillOn(sessionQueueKey)) {
                setLiveStatus((prev) => (
                  prev?.kind === 'api_retry' || prev?.kind === 'rate_limit'
                    ? prev
                    : formatHookHeartbeatStatus(event)
                ));
              }
              continue;
            }
            setLiveStatus((prev) => (prev?.kind === 'hook_heartbeat' ? null : prev));
          }
          if (event.type === 'system' && event.subtype === 'api_retry') {
            stepStartedAt = 0;
            stepFirstDeltaAt = 0;
            stepLastDeltaAt = 0;
            stepOutTok = 0;
            stepDeltaChars = 0;
            setLiveStatus(formatApiRetryStatus(event));
          }
          // 等待状态(G):限流信息(顶层事件,非 system subtype —— sdk.d.ts 实测)。
          // { type:'rate_limit_event', rate_limit_info:{ status, resetsAt?, utilization? } }
          // 仅 rejected/allowed_warning 值得打扰;allowed 恢复时清行。
          if (event.type === 'rate_limit_event' && event.rate_limit_info) {
            const ri = event.rate_limit_info;
            if (ri.status === 'rejected' || ri.status === 'allowed_warning') {
              const reset = ri.resetsAt ? new Date(ri.resetsAt * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
              setLiveStatus({
                kind: 'rate_limit',
                text: ri.status === 'rejected'
                  ? `已达用量限额${reset ? `,${reset} 重置` : ''},等待中…`
                  : `用量接近限额${typeof ri.utilization === 'number' ? `(${Math.round(ri.utilization)}%)` : ''}${reset ? `,${reset} 重置` : ''}`,
              });
            } else if (ri.status === 'allowed') {
              setLiveStatus((prev) => (prev ? null : prev));
            }
          }

          // 输入预测(A):回合末建议(在 result 之后到达,server 留了等待窗)。
          // { type:'prompt_suggestion', suggestion, session_id } —— 归属取本次流的
          // streamSid(发起时闭包/init 确定),渲染时与当前查看会话比对,不串窗。
          if (event.type === 'prompt_suggestion') {
            const sTxt = typeof event.suggestion === 'string' ? event.suggestion.trim() : '';
            if (sTxt) useStore.getState().setPromptSuggestionFor(streamSid || sessionQueueKey, sTxt);
            setLiveStatus(null);
          }

          // Token-level deltas (--include-partial-messages). This is the path that
          // makes the GUI feel like the CLI terminal: text appears as it's generated.
          if (event.type === 'stream_event' && event.event) {
            const ev = event.event;
            // When parent_tool_use_id is set, this delta belongs to a subagent
            // spawned via the Task tool — not the main turn. Route it to the
            // store's activeAgents map instead of the main streaming buffers,
            // and TaskCard / AgentMonitorPanel will render it.
            const rawParentToolUseId = event.parent_tool_use_id || null;
            const parentToolUseId = rawParentToolUseId ? (resolveSendAlias(rawParentToolUseId) || rawParentToolUseId) : null;
            const store = useStore.getState();
            if (parentToolUseId) {
              // 子代理被 SendMessage 唤醒后新流式活动到达,若已是终态则复活为 working(监控重显运行中)。
              if (ev.type === 'message_start') reviveAgentIfTerminal(store, parentToolUseId);
              // M2(Q6): 子代理回合的 message_start 携带其实际模型 id,记到卡片上显示。
              // r200:按先后记(命令行中途换模型时显示「原 → 新」),不再让后到的覆盖先到的。
              if (ev.type === 'message_start' && ev.message?.model) store.noteAgentModel(parentToolUseId, ev.message.model);
              if (ev.type === 'content_block_start') {
                const cb = ev.content_block || {};
                if (cb.type === 'tool_use') {
                  store.appendAgentTool(parentToolUseId, { id: cb.id, name: cb.name, input: {}, result: null });
                }
                blocks[`a:${parentToolUseId}:${ev.index}`] = { type: cb.type, toolId: cb.id, name: cb.name, jsonBuf: '' };
              } else if (ev.type === 'content_block_delta') {
                const blkKey = `a:${parentToolUseId}:${ev.index}`;
                const block = blocks[blkKey];
                const delta = ev.delta || {};
                if (!block) {
                  // 孤儿 delta:reattach 重放的首批 delta 属于 detach 那一刻正在写的块,它的
                  // content_block_start 早被消费、不在 earlyLines 里 ⇒ 这里查不到 block。
                  // 原来整段静默丢弃 → 子代理卡片里这段输出永远看不到。按 delta 类型直接
                  // 追加到子代理缓冲(tool_use 的 input_json 无 toolId,仍只能丢)。
                  if (delta.type === 'text_delta') store.appendAgentText(parentToolUseId, delta.text || '');
                  else if (delta.type === 'thinking_delta') store.appendAgentThinking(parentToolUseId, delta.thinking || '');
                  continue;
                }
                if (delta.type === 'text_delta' && block.type === 'text') {
                  store.appendAgentText(parentToolUseId, delta.text || '');
                } else if (delta.type === 'thinking_delta' && block.type === 'thinking') {
                  store.appendAgentThinking(parentToolUseId, delta.thinking || '');
                } else if (delta.type === 'input_json_delta' && block.type === 'tool_use') {
                  block.jsonBuf += delta.partial_json || '';
                  try {
                    const parsed = JSON.parse(block.jsonBuf);
                    store.updateAgentTool(parentToolUseId, block.toolId, { input: parsed });
                  } catch {}
                }
              }
              continue;
            }

            // r141:partial 路径的 uuid 收集。真 CLI 实测:stream_event 包装层每条事件的 uuid
            // 互不相同,只有 message_start 那条是消息级 —— 逐 delta 收会把 5 个非消息级 uuid
            // 也塞进集合(永远对不上历史,只会污染判据)。
            if (ev.type === 'message_start' && event.uuid) { const _u = String(event.uuid); roundUuidsRef.current.add(_u); streamOwnUuids.add(_u); }

            // Main turn — top-level model output
            // 等待状态(G):新一次 API 调用的内容开始到达 → 之前的重试/限流等待已结束,清行。
            if (ev.type === 'message_start') {
              setLiveStatus(null);
              stepStartedAt = Date.now();
              stepFirstDeltaAt = 0;
              stepLastDeltaAt = 0;
              stepOutTok = 0;
              stepDeltaChars = 0;
            }
            if (ev.type === 'message_start' && ev.message?.model) {
              setStreamingModel(ev.message.model);
              turnModel = ev.message.model; // R8-6:result.modelUsage exact 匹配用(闭包内新鲜值)
              // #3:message_start 已携带输入侧 usage(input + cache_read/creation = 当前上下文占用),
              // 立刻据此更新上下文徽章 —— 不必等回合结束的 result 事件,显示/更新都更快。
              const u = ev.message.usage;
              if (u && ((u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)) > 0) {
                // V1:带时间戳,供徽章与 /context 实测结果比新鲜度。
                setLiveContextUsage({ ...u, _ts: Date.now() });
              }
            } else if (ev.type === 'message_delta' && ev.usage) {
              if (((ev.usage.input_tokens || 0) + (ev.usage.cache_read_input_tokens || 0) + (ev.usage.cache_creation_input_tokens || 0)) > 0) {
                // W6:message_delta 携带该次 API 调用的最终 usage(官方 statusline 同款
                // 时机)。工具循环的每次调用结束即刷新徽章,不必等整轮 result。
                setLiveContextUsage({ ...ev.usage, _ts: Date.now() });
              }
              const deltaOut = Number(ev.usage.output_tokens);
              if (Number.isFinite(deltaOut) && deltaOut > 0) {
                if (deltaOut > stepOutTok) {
                  liveOutputTokens += (deltaOut - stepOutTok);
                  stepOutTok = deltaOut;
                }
                const now = Date.now();
                const curDecodeMs = stepFirstDeltaAt ? Math.max(0, now - stepFirstDeltaAt) : 0;
                const totalOut = settledDecodeOutTok + stepOutTok;
                const totalMs = settledDecodeMs + curDecodeMs;
                if (totalOut >= 20 && totalMs >= 500) {
                  const r = computeTokenRate(totalOut, totalMs);
                  if (r && isCurrentTurn()) {
                    setLiveTokenRate(r);
                    lastLiveRateAt = now;
                  }
                }
              }
            } else if (ev.type === 'content_block_start') {
              setLiveStatus((prev) => (prev?.kind === 'hook_heartbeat' ? null : prev));
              markSawOutput(); // r65:主回合有块开始(text/thinking/tool_use)= 已有产出,离开 Connecting
              partialBlocksSeen = true; // 主回合的块已由 partial 路径接管(见 partialBlocksSeen 声明处)
              const cb = ev.content_block || {};
              if (cb.type === 'text') {
                const orderIdx = orderedBlocks.length;
                orderedBlocks.push({ type: 'text', content: '' });
                blocks[ev.index] = { type: 'text', orderIdx };
                scheduleStreamCommit(SC_BLOCKS);
              } else if (cb.type === 'thinking') {
                const orderIdx = orderedBlocks.length;
                orderedBlocks.push({ type: 'thinking', content: '' });
                blocks[ev.index] = { type: 'thinking', orderIdx };
                scheduleStreamCommit(SC_BLOCKS);
              } else if (cb.type === 'tool_use') {
                const orderIdx = orderedBlocks.length;
                const newTc = { id: cb.id, name: cb.name, input: {}, result: null };
                orderedBlocks.push({ type: 'tool_use', toolCall: newTc });
                blocks[ev.index] = { type: 'tool_use', toolId: cb.id, name: cb.name, jsonBuf: '', orderIdx };
                currentToolCalls.push(newTc);
                scheduleStreamCommit(SC_TOOLS);
                scheduleStreamCommit(SC_BLOCKS);
                if (cb.name === 'Task' || cb.name === 'Agent') {
                  store.upsertAgent(cb.id, {
                    name: cb.name,
                    description: '',
                    status: 'starting',
                    startedAt: Date.now(),
                    sessionId: streamOwnerSid(),  // #9 归属会话(本流归属,不读当前 pane)
                  });
                }
              }
            } else if (ev.type === 'content_block_delta') {
              const block = blocks[ev.index];
              const delta = ev.delta || {};
              // r65:任何 delta(text/thinking/input_json)都是产出信号 —— 必须在丢弃孤儿
              // delta 之前置位。mid-content reattach 的首片 delta 正是孤儿(其 block_start 在
              // detach 前已被消费、不在 earlyLines),它毫秒级到达,据此立刻离开 Connecting。
              markSawOutput();
              if (isContentDeltaEvent(ev)) {
                const now = Date.now();
                if (!stepFirstDeltaAt) {
                  stepFirstDeltaAt = now;
                  if (!stepStartedAt) stepStartedAt = now;
                }
                stepLastDeltaAt = now;
                const deltaText = delta.type === 'text_delta'
                  ? delta.text
                  : (delta.type === 'thinking_delta' ? delta.thinking : (delta.type === 'input_json_delta' ? delta.partial_json : ''));
                stepDeltaChars += deltaText.length;
                if (stepOutTok === 0 && (now - lastLiveRateAt) >= 500) {
                  const curDecodeMs = now - stepFirstDeltaAt;
                  if (curDecodeMs >= 500) {
                    const estTok = Math.round(stepDeltaChars / 3.5);
                    const totalOut = settledDecodeOutTok + estTok;
                    const totalMs = settledDecodeMs + curDecodeMs;
                    if (totalOut >= 20 && totalMs >= 500) {
                      const r = computeTokenRate(totalOut, totalMs);
                      if (r && isCurrentTurn()) {
                        setLiveTokenRate(r);
                        lastLiveRateAt = now;
                      }
                    }
                  }
                }
              }
              if (!block) continue;
              if (delta.type === 'text_delta' && block.type === 'text') {
                accumulatedText += delta.text || '';
                if (block.orderIdx != null && orderedBlocks[block.orderIdx]) {
                  orderedBlocks[block.orderIdx] = {
                    ...orderedBlocks[block.orderIdx],
                    content: orderedBlocks[block.orderIdx].content + (delta.text || ''),
                  };
                  scheduleStreamCommit(SC_BLOCKS);
                }
                scheduleStreamCommit(SC_TEXT);
              } else if (delta.type === 'thinking_delta' && block.type === 'thinking') {
                accumulatedThinking += delta.thinking || '';
                if (block.orderIdx != null && orderedBlocks[block.orderIdx]) {
                  orderedBlocks[block.orderIdx] = {
                    ...orderedBlocks[block.orderIdx],
                    content: orderedBlocks[block.orderIdx].content + (delta.thinking || ''),
                  };
                  scheduleStreamCommit(SC_BLOCKS);
                }
                scheduleStreamCommit(SC_THINKING);
              } else if (delta.type === 'input_json_delta' && block.type === 'tool_use') {
                block.jsonBuf += delta.partial_json || '';
                try {
                  const parsed = JSON.parse(block.jsonBuf);
                  const idx = currentToolCalls.findIndex((tc) => tc.id === block.toolId);
                  if (idx !== -1) {
                    currentToolCalls[idx] = { ...currentToolCalls[idx], input: parsed };
                    scheduleStreamCommit(SC_TOOLS);
                  }
                  if (block.orderIdx != null && orderedBlocks[block.orderIdx]) {
                    orderedBlocks[block.orderIdx] = {
                      ...orderedBlocks[block.orderIdx],
                      toolCall: { ...orderedBlocks[block.orderIdx].toolCall, input: parsed },
                    };
                    scheduleStreamCommit(SC_BLOCKS);
                  }
                  if ((block.name === 'Task' || block.name === 'Agent') && parsed) {
                    store.upsertAgent(block.toolId, {
                      name: parsed.subagent_type || parsed.agent || parsed.name || block.name,
                      // 可寻址实例名(SendMessage({to}) 用的那个)单独存一份:上面的 .name 会被
                      // subagent_type 抢占,显示真名必须用这份未被抢占的。
                      teammateName: parsed.name || null,
                      description: parsed.description || parsed.prompt?.slice(0, 80) || '',
                      status: 'working',
                      prompt: parsed.prompt || '',  // #9 子代理派发 prompt
                      sessionId: streamOwnerSid(),
                    });
                  }
                } catch {}
              }
            } else if (ev.type === 'content_block_stop') {
              // r191:主回合的块写完了。无快照重接里给尾巴记上「这一块写完了」,正文 / 思考块写完时强制刷新一次历史。
              const block = blocks[ev.index];
              if (block && block.orderIdx != null && (block.type === 'text' || block.type === 'thinking')) {
                if (tailLive) { const _h = getLocalMessages(); const _oi = block.orderIdx; tailUpd((t) => tailMarkBlockDone(t, _oi, _h)); }
                refreshHistIfDue(true);
              }
            } else if (ev.type === 'message_stop') {
              const now = Date.now();
              const stepEndAt = (stepLastDeltaAt > stepFirstDeltaAt) ? stepLastDeltaAt : now;
              const stepDecodeMs = stepFirstDeltaAt ? Math.max(0, stepEndAt - stepFirstDeltaAt) : 0;
              const stepDurationMs = stepStartedAt ? Math.max(0, now - stepStartedAt) : stepDecodeMs;
              const bufferedTail = isBufferedTailFlush(stepOutTok, stepDecodeMs, stepDurationMs);
              if (stepOutTok >= 20 && stepDecodeMs >= 500 && !bufferedTail) {
                settledDecodeOutTok += stepOutTok;
                settledDecodeMs += stepDecodeMs;
                const r = computeTokenRate(settledDecodeOutTok, settledDecodeMs);
                if (r && isCurrentTurn()) {
                  setLiveTokenRate(r);
                  lastLiveRateAt = now;
                }
              }
              stepStartedAt = 0;
              stepFirstDeltaAt = 0;
              stepLastDeltaAt = 0;
              stepOutTok = 0;
              stepDeltaChars = 0;
            }
            continue;
          }

          // Snapshot events (non-partial mode, or final reconciliation):
          // when --include-partial-messages is on, the CLI still emits a final
          // `assistant` message after the deltas. Use it to backfill anything
          // we might have missed (e.g. tool_use input that didn't stream cleanly).
          if (event.type === 'assistant' && event.message?.content) {
            // P2: 子代理的整条 assistant 消息(parent_tool_use_id 标记)分流到 activeAgents,
            // 不进主回合气泡。顺带记录该子代理实际使用的模型(message.model)——之前这条
            // 路径完全没分流,model 徽章在"整条消息到达"的 provider 下永远不显示。
            if (event.parent_tool_use_id) {
              const aStore = useStore.getState();
              const aid = resolveSendAlias(event.parent_tool_use_id) || event.parent_tool_use_id;
              reviveAgentIfTerminal(aStore, aid); // 唤醒后整条 assistant 消息到达,终态则复活为运行中
              // r183b:合成报错消息的 `<synthetic>` 等伪模型名不记成子代理的模型;它的文字是上游报错原文,单独成块打标。
              const isAgentApiError = event.is_api_error_message === true;
              aStore.noteAgentModel(aid, event.message.model); // r200:按先后记用过的模型;伪模型名在里面滤掉
              // r244:记下这条消息的记录编号、API 消息编号与各内容块落进第几块(重新打开在跑的子代理页面时,按它们与读回的历史对账去重)。
              aStore.noteAgentStreamUuid(aid, event.uuid ? String(event.uuid) : null, Array.isArray(event.message.content) ? event.message.content : [], { messageId: event.message.id || null, errorText: isAgentApiError });
              for (const block of (Array.isArray(event.message.content) ? event.message.content : [])) {
                if (block.type === 'text' && block.text) (isAgentApiError ? aStore.appendAgentErrorText : aStore.appendAgentText)(aid, block.text);
                else if (block.type === 'thinking' && block.thinking) aStore.appendAgentThinking(aid, block.thinking);
                else if (block.type === 'tool_use') {
                  aStore.appendAgentTool(aid, { id: block.id, name: block.name, input: block.input || {}, result: null });
                  // D7:子代理内部起的 Bash run_in_background 此前只在顶层分支登记 → 进程管理区
                  // 看不见、不能 tail、不能停(服务端却把它记为 shell 刻意保留 = 看不见也停不掉的
                  // 常驻进程)。同款登记,附 agentId 标注归属。
                  if (block.name === 'Bash' && block.input?.run_in_background === true) {
                    aStore.upsertBgTask(block.id, {
                      command: block.input.command || '',
                      description: block.input.description || '',
                      status: 'running',
                      startedAt: Date.now(),
                      sessionId: streamOwnerSid(),
                      agentId: aid,
                    });
                  }
                }
              }
              continue;
            }
            // r141:判据① 的 uuid 来源 —— 整条快照型 assistant 事件(真 CLI 实测:这条事件的
            // `uuid` 与写进 jsonl 的同一条记录逐字相同)。子代理的已在上面 `continue` 分流掉。
            if (event.uuid) { const _u = String(event.uuid); roundUuidsRef.current.add(_u); streamOwnUuids.add(_u); }
            if (event.is_api_error_message === true) sawApiErrorMessage = true;
            // r65:非 partial 的第三方(mimo 等)不发 delta,整条 assistant 快照即其全部产出;据此置位。
            markSawOutput();
            // 整条消息型 provider:把这一条快照**按到达顺序**也写进 orderedBlocks,让流式气泡
            // 与收官后那条持久化轮结构一致(条带一开始就在、段序/工具卡不搬家 —— 口径 3 的
            // "不重排")。partial 模式下 partialBlocksSeen 为真 ⇒ 一个块都不补(快照退化为
            // 原来的 backfill 角色,行为与改动前一致)。
            const snapshotBuildsBlocks = !partialBlocksSeen;
            const snapshotBlocks = [];
            const tailSnapFrom = orderedBlocks.length; // r191:整条快照型事件补进来的块从这里起
            for (const block of (Array.isArray(event.message.content) ? event.message.content : [])) {
              if (block.type === 'text') {
                // Only replace if we haven't been streaming this block already.
                if (!accumulatedText || snapshotBuildsBlocks) {
                  accumulatedText = accumulatedText ? `${accumulatedText}\n${block.text}` : block.text;
                  scheduleStreamCommit(SC_TEXT);
                }
                // r183:命令行的合成报错消息(is_api_error_message)的文字是上游报错原文 → 打标原样显示。
                if (snapshotBuildsBlocks && block.text) {
                  snapshotBlocks.push(event.is_api_error_message === true
                    ? { type: 'text', content: block.text, errorText: true }
                    : { type: 'text', content: block.text });
                }
              }
              if (block.type === 'thinking') {
                if (!accumulatedThinking || snapshotBuildsBlocks) {
                  accumulatedThinking = accumulatedThinking ? `${accumulatedThinking}\n${block.thinking || ''}` : (block.thinking || '');
                  scheduleStreamCommit(SC_THINKING);
                }
                if (snapshotBuildsBlocks && block.thinking) snapshotBlocks.push({ type: 'thinking', content: block.thinking });
              }
              if (block.type === 'tool_use') {
                const idx = currentToolCalls.findIndex((tc) => tc.id === block.id);
                if (idx === -1) {
                  const newTc = { id: block.id, name: block.name, input: block.input, result: null };
                  currentToolCalls.push(newTc);
                  if (snapshotBuildsBlocks) snapshotBlocks.push({ type: 'tool_use', toolCall: newTc });
                } else {
                  // Reconcile final tool input from the snapshot.
                  currentToolCalls[idx] = { ...currentToolCalls[idx], input: block.input };
                  // 同一 id 的快照重发只回填入参(与 partial 路径同款),不再往 orderedBlocks 里追加一份。
                  if (snapshotBuildsBlocks) {
                    const oi = orderedBlocks.findIndex((b) => b.type === 'tool_use' && b.toolCall?.id === block.id);
                    if (oi !== -1) orderedBlocks[oi] = { ...orderedBlocks[oi], toolCall: { ...orderedBlocks[oi].toolCall, input: block.input } };
                  }
                }
                scheduleStreamCommit(SC_TOOLS);
                // 子代理捕获(关键修复):有些 provider(mimo 等)不发 partial stream_event,
                // Task 工具只以整条 assistant 消息到达,于是 stream_event 路径里的 upsertAgent
                // 永不触发 → activeAgents 为空 → 监控里"看不见子代理活动"。这里在整条消息
                // 路径也为 Task 注册子代理,subagent 的最终输出由后面的 tool_result 补上。
                if (block.name === 'Task' || block.name === 'Agent') {
                  const inp = block.input || {};
                  useStore.getState().upsertAgent(block.id, {
                    name: inp.subagent_type || inp.agent || inp.name || block.name,
                    // 同上,可寻址实例名(SendMessage 寻址用)单独存,不被 subagent_type 抢占。
                    teammateName: inp.name || null,
                    description: inp.description || (inp.prompt ? String(inp.prompt).slice(0, 80) : ''),
                    prompt: inp.prompt || '',
                    status: 'working',
                    startedAt: Date.now(),
                    sessionId: streamOwnerSid(),
                  });
                }
                // 后台任务:Bash run_in_background:true(python 等长进程也归此类)。实时输出
                // 不进 stream,落盘到 outputPath(由后续 tool_result 文本给出 shellId+路径)。
                if (block.name === 'Bash' && block.input?.run_in_background === true) {
                  useStore.getState().upsertBgTask(block.id, {
                    command: block.input.command || '',
                    description: block.input.description || '',
                    status: 'running',
                    startedAt: Date.now(),
                    sessionId: streamOwnerSid(),
                  });
                }
              }
            }
            if (snapshotBlocks.length) {
              orderedBlocks = orderedBlocks.concat(snapshotBlocks);
              scheduleStreamCommit(SC_BLOCKS);
            }
            // r191:这条事件的 uuid = 会话文件里那条记录的编号。增量模式记到最早一个已写完、还没编号的块;
            // 快照模式补进来的块一到就算写完,编号就是它。
            if (tailLive) {
              const _u = event.uuid ? String(event.uuid) : null;
              const _h = getLocalMessages();
              const _to = orderedBlocks.length;
              tailUpd((t) => (snapshotBuildsBlocks ? tailMarkSnapshot(t, tailSnapFrom, _to, _u, _h) : tailAssignUuid(t, _u)));
            }
            if (event.message.model) setStreamingModel(event.message.model);
          }
          if (event.type === 'user' && event.message?.content) {
            // U7:带 parent_tool_use_id 的 user 事件是【子代理内部工具】的 tool_result。
            // 之前这条分支不存在 → 子工具的 result 永远是 null → TaskCard/SubagentView
            // 里的子工具永远转圈(即使监控显示子代理已完成)。路由到 agent store 配对。
            if (event.parent_tool_use_id) {
              const aStore = useStore.getState();
              const targetAgentId = resolveSendAlias(event.parent_tool_use_id) || event.parent_tool_use_id;
              // r244:被转到后台的命令与主对话同一认法(tool_use_result 是整条消息的,只有一个工具结果时才读),
              // 子代理页面的命令卡同样显示「已移到后台」(读历史时服务端已带这两个字段,实时与历史一致)。
              const _aContent = Array.isArray(event.message.content) ? event.message.content : [];
              const _aTur = _aContent.filter((b) => b && b.type === 'tool_result').length === 1 ? event.tool_use_result : null;
              const _aMoved = isMovedToBackground(_aTur)
                ? { movedToBackground: true, bgTaskId: typeof _aTur.backgroundTaskId === 'string' ? _aTur.backgroundTaskId : null }
                : {};
              for (const block of _aContent) {
                if (block.type === 'tool_result') {
                  // r226:与主对话同一个出口(带 images),子代理视图里的工具卡才能出图;以前这里只取了文字。
                  aStore.updateAgentTool(targetAgentId, block.tool_use_id, {
                    result: { ...toolResultFromBlock(block), ..._aMoved },
                  });
                  // D7:子代理内部后台任务的 shellId / .output 路径也在这条回执里(与顶层同格式)。
                  // 不取就没有 outputPath → 监控区的 bgList 过滤掉它 → 依旧看不见也停不掉。
                  if (aStore.bgTasks[block.tool_use_id]) {
                    const txt = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
                    const idm = txt.match(/ID:\s*([A-Za-z0-9_-]+)/);
                    const pm = txt.match(/written to:\s*(.+?\.output)/);
                    aStore.upsertBgTask(block.tool_use_id, {
                      ...(idm ? { shellId: idm[1] } : {}),
                      ...(pm ? { outputPath: pm[1] } : {}),
                    });
                  }
                }
              }
              continue;
            }
            for (const block of (Array.isArray(event.message.content) ? event.message.content : [])) {
              // /goal 未达成:CLI 把判定理由作为一条 user 事件喂回模型并强制续跑。
              // 这是"自动续跑"在流式里【唯一】可见的证据 —— goal_status 只写 transcript,
              // 实测 stream-json 一条都不发(见 session-reader 的 goal 分支)。形态固定为
              // `Stop hook feedback:\n[<condition>]: <reason>`。只认这个前缀,不放行任意
              // 纯文本 user 事件(那会把各种内部回喂消息都变成噪音);用户自配的 Stop 钩子
              // 也是这个形态,一并显示是通用行为。
              // ⚠ 流与转写的 content 形态【不同】(2.1.220 真机探针实测):流里是
              // `content:[{type:'text',text:…}]` 数组,转写里同一条是纯字符串且 isMeta。
              // 所以本分支按 block 遍历成立,历史侧则由 goal_status 的 met:false 记录
              // 承担同一信息 —— 别照搬其中一边的形态去改另一边。
              if (block.type === 'text' && /^Stop hook feedback:/.test(block.text || '')) {
                const raw = String(block.text).replace(/^Stop hook feedback:\s*/, '');
                const parsed = raw.match(/^\[([\s\S]*?)\]:\s*([\s\S]*)$/);
                setChatMessages((prev) => [...prev, {
                  uuid: 'goal-fb-' + Date.now(),
                  type: 'goal',
                  ownerKey: streamSid || sessionQueueKey,
                  timestamp: new Date().toISOString(),
                  met: false,
                  sentinel: false,
                  condition: parsed ? parsed[1] : '',
                  reason: parsed ? parsed[2] : raw,
                }]);
              }
              if (block.type === 'tool_result') {
                setLiveStatus((prev) => (prev?.kind === 'hook_heartbeat' ? null : prev));
                if (block.tool_use_id) recordToolResultId(block.tool_use_id);
                // r151a:该工具的结果到了,「正在审核」随之收起(没等到 done 的情形)。
                if (block.tool_use_id) setAuditChecking((prev) => (prev.some((x) => x.id === block.tool_use_id) ? prev.filter((x) => x.id !== block.tool_use_id) : prev));
                // CG-2 兜底:本回合先委派了子代理 → SDK 的 canUseTool 通道被打穿 → 之后的
                // ExitPlanMode/AskUserQuestion/授权请求会报 "Tool permission request failed:
                // Stream closed"(卡片弹不出)。给一条清晰温和提示,免得用户对着正文里
                // 一串报错发懵。每轮只提示一次。
                if (block.is_error && !streamClosedNoticed) {
                  const _et = typeof block.content === 'string' ? block.content : JSON.stringify(block.content || '');
                  if (/permission request failed[\s\S]*stream closed/i.test(_et)) {
                    streamClosedNoticed = true;
                    setProviderSwitchNotice({ text: '本回合先委派了子代理,SDK 的授权弹窗通道被打断(已知限制),计划/提问卡片这次弹不出。新开一条消息重做该操作即可正常。' });
                  }
                }
                // 子代理"勾号过早"根治(v0.2.210 重构为 task_notification 权威信号):这条 tool_result
                // 是"已派发"提前回执(实测开工 124ms 就返回,与子代理内容 flush 竞态)——【不标 done】,
                // 只记结果文本 + resultSeen(供展示与错误路径判定),状态保持 working。真正标 done 由
                // task_notification(带 tool_use_id、恒在子代理真正结束那刻,见 system 事件段)精确触发;
                // 顶层 result 作粗粒度兜底(covers 不发 task_notification 的第三方 provider)。绝不回翻。
                const store = useStore.getState();
                if (store.activeAgents[block.tool_use_id]) {
                  store.upsertAgent(block.tool_use_id, {
                    result: extractToolResultText(block.content),
                    resultSeen: true,
                    resultIsError: !!block.is_error,
                  });
                }
                // 后台任务:result 文本含 "ID: <shellId>" 和 "written to: <path>.output"。
                // 提取后供 AgentMonitorPanel 直接 tail 那个文件(优先用返回的绝对路径原文)。
                {
                  const txt = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
                  const idm = txt.match(/ID:\s*([A-Za-z0-9_-]+)/);
                  const pm = txt.match(/written to:\s*(.+?\.output)/);
                  if (store.bgTasks[block.tool_use_id] || (/Command running in background/i.test(txt) && (idm || pm))) {
                    const prevBg = store.bgTasks[block.tool_use_id];
                    store.upsertBgTask(block.tool_use_id, {
                      ...(prevBg ? {} : { status: 'running', startedAt: Date.now(), sessionId: streamOwnerSid() }),
                      ...(idm ? { shellId: idm[1] } : {}),
                      ...(pm ? { outputPath: pm[1] } : {}),
                    });
                  }
                }
                // r198:出了结果 = 不再挡在前台。被转到后台的前台命令按结构化字段认(tool_use_result 是整条消息的,只有一个
                // 工具结果时才读):结果里带 movedToBackground / bgTaskId(卡片显示「已移到后台」),并按后台命令登记进程面板。
                store.clearFgTask(block.tool_use_id);
                const _turSingle = (Array.isArray(event.message.content) ? event.message.content : []).filter((b) => b && b.type === 'tool_result').length === 1;
                const _tur = _turSingle ? event.tool_use_result : null;
                const movedBg = isMovedToBackground(_tur);
                const movedFields = movedBg
                  ? { movedToBackground: true, bgTaskId: typeof _tur.backgroundTaskId === 'string' ? _tur.backgroundTaskId : null }
                  : {};
                if (movedBg) {
                  const _tc = currentToolCalls.find((tc) => tc.id === block.tool_use_id);
                  const _cur = store.bgTasks[block.tool_use_id];
                  const _txt = extractToolResultText(block.content);
                  const _path = parseOutputPath(_txt);
                  const _deadline = parseBackgroundDeadline(_txt);
                  // 这条记录按 tool_use_id 存在共享状态库里:没收到这条流的其他窗格据它显示同样的「已移到后台」(BashCard)
                  store.upsertBgTask(block.tool_use_id, {
                    ...(_deadline ? { deadline: _deadline } : {}),
                    command: _cur?.command || _tc?.input?.command || '',
                    description: _cur?.description || _tc?.input?.description || '',
                    status: 'running',
                    startedAt: _cur?.startedAt || Date.now(),
                    sessionId: _cur?.sessionId || streamOwnerSid(),
                    shellId: movedFields.bgTaskId || _cur?.shellId || null,
                    ...(_path ? { outputPath: _path } : {}),
                    moved: true,
                  });
                }
                // Also patch the ordered blocks list so the in-place card shows result.
                // r226:结果对象与子代理分支同一个出口;同一个块只算一次,下面 blocks 与 toolCalls 两处各展开成独立对象。
                const blockResult = toolResultFromBlock(block);
                const resultPayload = { ...blockResult, ...movedFields };
                orderedBlocks = orderedBlocks.map((b) =>
                  b.type === 'tool_use' && b.toolCall?.id === block.tool_use_id
                    ? { ...b, toolCall: { ...b.toolCall, result: resultPayload } }
                    : b
                );
                scheduleStreamCommit(SC_BLOCKS);
                const idx = currentToolCalls.findIndex((tc) => tc.id === block.tool_use_id);
                if (idx !== -1) {
                  currentToolCalls[idx] = { ...currentToolCalls[idx], result: { ...blockResult, ...movedFields } };
                  scheduleStreamCommit(SC_TOOLS);
                  // r151w:发送类工具的回执在结果到达的这一刻就记下。CLI 的会话记录里不一定写 tool_result
                  // (被中断,或 provider/垫片只发流事件),回合从直播副本换成历史副本后,那条「已发送」
                  // 折叠行不能凭空消失 —— 回执属于"已经发生的事",按 tool_use_id 记住最稳。
                  try { rememberXsSendReceipts(xsSendNotices({ toolCalls: [currentToolCalls[idx]] })); } catch { /* 推导失败不影响回合 */ }
                }
              }
            }
          }
          // #13 看门狗提示:服务端 stall-watchdog 到点时发的中性系统提示(上游长时间无输出)。
          // 渲染成普通提示 turn(⏸ 前缀),不走红色错误分支不吓人。分两种(r151s,设置「静默超时」):
          // 结束版 —— 服务端已结束本回合,随后的 done 事件正常收尾本轮;
          // 只提示版(选「只提示，不结束」)—— 之后没有 done,回合继续,停止按钮照旧可用。
          if (event.type === 'stall_notice') {
            setChatMessages((prev) => [...prev, {
              uuid: 'stall-' + Date.now(),
              type: 'turn',
              // r178c:结束版(服务端带 ended:true)是「这一轮为什么停了」的唯一说明,打标留住;
              // 只提示版不打标,回合结束即过期,照旧被清(见 utils/localNotice.js)
              ...(event.ended === true ? { localNotice: 'stall' } : {}),
              ownerKey: streamSid || sessionQueueKey,
              timestamp: new Date().toISOString(),
              model: streamingModel,
              text: [`⏸ ${event.text || '上游长时间无输出,本回合已自动收尾。'}`],
              thinking: [], toolCalls: [],
              blocks: [{ type: 'text', content: `⏸ ${event.text || '上游长时间无输出,本回合已自动收尾。'}` }],
              usage: null,
            }]);
            continue;
          }
          // r10-12:服务端旁路体检结果(官方 400 空内容块)。keyed by sessionId 存,
          // 供错误行动卡显示统计;WS 兜底路径经 cgui:repair-hint 事件落同一 map。
          if (event.type === 'repair-hint') {
            if (event.sessionId && event.report) applyRepairHint(event.sessionId, event.report);
            continue;
          }
          // Surface CLI-side errors that previously got silently dropped:
          //   - type:"error"  (our server's stderr/spawn fail wrapper)
          //   - type:"result" with is_error:true (CLI's own error envelope,
          //     e.g. "No conversation found with session ID: ...")
          if (event.type === 'error' || (event.type === 'result' && (event.is_error || /^error_/.test(event.subtype || '')))) {
            // P1-1:服务端把 CLI stdout 里任意非 JSON 行(banner/调试/ANSI 噪声)包成
            // {type:'error',error:'bad-line'}。这类是良性噪声,绝不能当致命错误弹❌+break
            // 中止整轮(否则后续有效事件含 result 全丢,进程其实还在跑)。直接跳过。
            if (event.error === 'bad-line') continue;
            // r197:初始化超时(后端到点经流再报的同一判决;进缓冲,第一次接流时回放)不是这一轮的终点 —— 进程没被结束,
            // 内容可能稍后到达。不当致命错误(不画 ❌、不 break,流照常读到这一轮真正结束,排队消息由收尾的排空发出);
            // 提示同一轮只画一次:按 pid 去重(发送应答那处可能已画;重新接上的流回放到它时同样不再画)。
            if (isChatStartTimeoutEvent(event)) {
              setChatMessages((prev) => appendChatStartTimeoutNotice(prev, makeChatStartTimeoutNotice({
                pid, text: event.error, ownerKey: streamSid || sessionQueueKey, model: streamingModel,
              })));
              continue;
            }
            // 花费上限(设置→对话花费上限):进程累计花费达到 maxBudgetUsd 时 CLI 返回
            // error_max_budget_usd。给出明确提示而非通用报错;不自动重试(重试会立即再超)。
            if (event.subtype === 'error_max_budget_usd') {
              const _cap = useStore.getState().maxBudgetUsd;
              setChatMessages((prev) => [...prev, {
                uuid: 'chat-budget-' + Date.now(),
                type: 'turn',
                localNotice: 'budget', // r178:本地提示,无历史孪生(见 utils/localNotice.js)
                ownerKey: streamSid || sessionQueueKey,
                timestamp: new Date().toISOString(),
                model: streamingModel,
                text: [`已达到设置的对话花费上限${_cap ? `($${_cap})` : ''},本轮已停止。若需继续,请在 通用 → 会话 里调高或清除「对话花费上限」后重发。`],
                thinking: [], toolCalls: [],
                blocks: [{ type: 'text', content: `已达到设置的对话花费上限${_cap ? `($${_cap})` : ''},本轮已停止。` }],
                usage: null,
              }]);
              sawError = true;
              break;
            }
            const msg = (event.errors && event.errors.join('; '))
              || event.error
              // API 错误(如签名失效)经 result 事件返回:subtype 是误导性的 "success",
              // 真正的报错文案在 event.result(伴随 is_error:true / api_error_status:400)。
              // 必须纳入提取,否则下面的签名/会话自愈永远匹配不到(只会拿到 "success")。
              || (typeof event.result === 'string' ? event.result : '')
              || event.subtype
              || 'CLI 报错（无消息体）';
            // Reactive provider-switch recovery: a resumed session whose history
            // carries thinking blocks signed by a DIFFERENT backend (e.g. an old
            // mimo session reopened under official, with no recorded provider for
            // the predictive strip) returns "400 Invalid signature in thinking
            // block" here. Strip the thinking blocks and resend ONCE — the
            // signatureRetry flag guards against an infinite loop if it persists.
            // 订阅未开 1M 按量额度:官方订阅带 [1m] 后缀的请求被 API 拒
            // ("Usage credits required for 1M context",1M 是按量计费 beta 不含在订阅内)。
            // [1m] 钉在会话 pin 里持久生效,不剥则之后每条消息都失败 → 剥掉 pin/全局的
            // [1m] 切回标准上下文并自动重发一次(oneMRetry 防循环),同 /compact 3606 与
            // 签名自愈同款套路。要用 1M 的用户按提示开 usage credits 后再开 1M 开关即可。
            // 两种文案同一处置(2026-07 实测官方订阅):sonnet[1m]→"Usage credits required
            // for 1M context"(1M 按量计费);haiku[1m]→"The long context beta is not yet
            // available for this subscription"(不支持 1M)。opus-4.8/fable-5 的 [1m] 订阅
            // 内可用(/context 实测真 1M 窗口),不会走到这。
            if (/usage credits required for 1m context|long context beta is not (yet )?available/i.test(msg) && !opts.oneMRetry && prompt) {
              const _st = useStore.getState();
              const _base = String(sentModel || currentModel || '').replace(/\[1m\]/i, ''); // r146 R6
              if (_base) _st.setModelFor(sessionQueueKey, _base);
              if (/\[1m\]/i.test(_st.currentModel || '')) _st.setModel(String(_st.currentModel).replace(/\[1m\]/i, ''));
              // r146b:提示条是窗格级的 —— 窗格已不是本会话就不弹(模型 pin 按会话键改,与窗格无关,照改)。
              const _notice1m = '订阅未开通 1M 上下文按量额度（usage credits），已自动切回标准上下文并重发本条。如需 1M：先到 claude.ai/settings/usage 开启 usage credits，再打开模型菜单的 1M 开关。';
              if (paneStillOn(sessionQueueKey, streamSid)) setProviderSwitchNotice({ text: _notice1m });
              retryLater({ ...opts, oneMRetry: true }, null, _notice1m);
              accumulatedText = ''; accumulatedThinking = ''; currentToolCalls = [];
              sawError = true;
              break;
            }
            if (/invalid signature in thinking/i.test(msg) && !opts.signatureRetry && prompt) {
              // r146 R4:自愈的对象是【本流的会话】(窗格已不是它就不碰窗格当前那条)。
              const _s = paneStillOn(sessionQueueKey, streamSid) ? getLocalSession() : null;
              if (_s?.sessionId && _s?.projectHash) {
                try {
                  markSelfWrite(_s.sessionId);
                  await runHistoryOp(_s.sessionId, 'strip-thinking', { projectHash: _s.projectHash });
                  markSelfWrite(_s.sessionId);
                  await fetchMessagesForTab(_s.sessionId, _s.projectHash, { silent: true });
                } catch {}
                // 透传原 opts(工具重做带的 appendSystemPrompt/hiddenUserMessage 必须保留),
                // 只追加守卫位防无限重试。剥离期间切走 → 提示与重发都放弃(提示会落在别的会话上)。
                if (paneStillOn(sessionQueueKey, streamSid)) {
                  const _noticeSig = '历史思考块签名不被当前 provider 接受，已自动剥离并重发本条。';
                  setProviderSwitchNotice({ text: _noticeSig });
                  retryLater({ ...opts, signatureRetry: true }, null, _noticeSig);
                }
                // 本次失败的产物正是 "API Error: ...Invalid signature..." 文案,它也作为
                // assistant text 落进了 accumulatedText。清空,否则循环结束后会被当成正常
                // 回复气泡再插一条,用户就会看到那条报错(即用户报告的现象)。
                accumulatedText = ''; accumulatedThinking = ''; currentToolCalls = [];
                sawError = true;
                break;
              }
            }
            // 会话 jsonl 已失效/被删(回退清空、外部删除等)→ CLI 报 "No conversation
            // found"。自动转 draft + 重发本条:下次不带 --resume = 在同项目新建会话,
            // 用户不必手动处理僵尸会话。freshRetry 守卫防无限循环。
            if (/No conversation found/i.test(msg) && !opts.freshRetry && prompt) {
              // r146b:换成新 draft、弹提示、重发都是窗格动作 —— 只在窗格仍是本会话时做(否则会把别的
              // 会话换成 draft、提示挂到别的会话上)。
              // r151c 先修 1:点卡片【处理】发出的回合(带 xsProcess)不转新草稿、不重发 —— 窗格留在原会话,经 retryLater
              // 的拦截刷新卡片(服务端已按出错结算),卡片可【忽略】,待处理计数随 xs:message 收敛。转新草稿会让这张卡片
              // 看不到(卡片按会话挂)、Dock 计数卡住;窗格已换走时也不能把占位 prompt 记成「未发出的消息」。
              if (opts.xsProcess) {
                retryLater({ ...opts, freshRetry: true });
              } else if (paneStillOn(sessionQueueKey, streamSid)) {
                const _s = getLocalSession();
                let _freshKey = null; // r146 R4:本支自己把窗格换成的新 draft 键
                if (_s?.sessionId) {
                  const _nd = newDraftId(); // r26-B5:draft 键带 draftId,迁移目标与将创建的 draft 同键
                  _freshKey = queueKeyFor({ projectHash: _s.projectHash, draftId: _nd });
                  useStore.getState().migrateSessionKey?.(_s.sessionId, _freshKey);
                  setSelectedSession({ ..._s, sessionId: null, draft: true, draftId: _nd });
                }
                setProviderSwitchNotice({ text: '原会话历史已失效，已自动新建会话并重发本条。' });
                retryLater({ ...opts, freshRetry: true }, _freshKey);
              } else if (prompt && !hiddenUserMessage && streamOwnerPh) {
                // r146c:窗格已换走 —— 这条提问没发出去,不能静默丢。原会话的会话文件已失效、侧栏不再列出它,
                // 留给它等于找不回(与回退裁空同理),记成首页「未发出的消息」,并在此刻窗格上说明去向。
                const _saved = useStore.getState().addOrphanDraftMessage(
                  orphanKeyFor(streamOwnerPh), streamOwnerPh,
                  { queueId: createQueueId('noconv'), text: prompt, queuedAt: Date.now(), opts: meta ? { meta: attachmentMetaForPersistence(meta) } : {} },
                );
                showNoticeHere(_saved
                  ? '另一个会话的历史已失效，那条消息没有发出，已放到首页「未发出的消息」里。'
                  : `另一个会话的历史已失效，那条消息没有发出，也没能保存（本地存储写入失败），原文：${String(prompt).slice(0, 200)}`);
              }
              accumulatedText = ''; accumulatedThinking = ''; currentToolCalls = [];
              sawError = true;
              break;
            }
            // P2.2 auto 档运行时回退(T3 第二层门控):静态过滤放过但账户/模型/CLI 实际
            // 不支持 auto → 报错。记 auto-unavailable(provider+model 键,本地存储,换
            // provider/模型自动重试)→ 该组合下「自动」项隐藏;本会话切回逐步确认并
            // 自动重发本条(autoRetry 防循环)。
            // r151a:官方判据逐字不变;第三方只认 CLI 的四句原文(宽正则会被上游普通报错误伤)。
            // 四句原文都含 auto,所以前置的 /auto/ 对第三方分支不改变结果。
            const _tpFallback = isThirdPartyProvider(useStore.getState().autoAuditStatus, useStore.getState().currentProvider?.providerHint);
            if (useStore.getState().getPermissionModeFor(sessionQueueKey) === 'auto' && !opts.autoRetry && prompt
              && /auto/i.test(msg) && (_tpFallback ? matchesAutoUnavailable(msg) : /support|avail|invalid|eligib|permission|denied|mode/i.test(msg))) {
              const _st = useStore.getState();
              markAutoUnavailable(_st, _st.modelBySession[sessionQueueKey] || _st.currentModel || '');
              _st.setPermissionMode('default', sessionQueueKey);
              // r146b:权限档按会话键改(与窗格无关);提示条只在窗格仍是本会话时弹。
              const _noticeAuto = '当前模型 / 账户不支持「自动」权限档，已回退「逐步确认」并重发本条。';
              if (paneStillOn(sessionQueueKey, streamSid)) setProviderSwitchNotice({ text: _noticeAuto });
              retryLater({ ...opts, autoRetry: true }, null, _noticeAuto);
              accumulatedText = ''; accumulatedThinking = ''; currentToolCalls = [];
              sawError = true;
              break;
            }
            // G4:上下文超窗 → 413 / prompt too long。/compact 也会因此失败(摘要请求本身超限)。
            // 不自动重试,弹引导横幅让用户选恢复方式。
            if (/\b413\b|payload too large|prompt is too long|too many tokens|input (?:is )?too long|exceed[a-z ]*context|context[a-z ]*exceed|maximum context/i.test(msg)) {
              // 串扰#8:横幅打归属 key(流的 owner,draft→init 后已升级为真 sid),渲染
              // 按 ownerKey===sessionQueueKey 门控 —— 否则 set 后只有手点才清,A 的超窗
              // 横幅持久挂在 B 下,内嵌按钮还作用于 B(语义错位)。
              // 从报错抽真实窗口(如 kimi "prompt is too long: 131072 tokens > 65536 maximum"):
              // 小窗第三方(64k 等)下 CLI 仍按自认 200k 估算,自动压缩永不提前触发 → 回合中途
              // 超限;横幅要把真实窗口亮给用户并给对建议(压缩摘要请求自身也会超小窗,难自救)。
              const _lim = /(\d[\d,]*)\s*tokens?\s*>\s*(\d[\d,]*)\s*maximum/i.exec(msg);
              setCtxOverflow({
                has1m: /\[1m\]/i.test(sentModel || currentModel || ''), wasCompact: isCompact, ownerKey: streamSid || sessionQueueKey, // r146 R6
                used: _lim ? Number(_lim[1].replace(/,/g, '')) : null,
                limit: _lim ? Number(_lim[2].replace(/,/g, '')) : null,
              });
              accumulatedText = ''; accumulatedThinking = ''; currentToolCalls = [];
              sawError = true;
              break;
            }
            // 该挂哪种动作、补哪几条提示:判据见 utils/apiErrorActions.js(原样搬自这里,不放宽)。
            //   - 内容审核(r99,DeepSeek「400 Content Exists Risk」)> 鉴权(401 / api key 无效,
            //     挂「检查 Provider 设置」)> 官方拒收历史空内容块(r10-12 / r151r,挂体检清理);
            //   - 补充提示:1M 推断被拒(低危#4)、官方订阅未登录(r10-10)、签名不通过(r151r)。
            // 只喂已提取的错误文案 msg,不喂用户消息/模型正文。
            // 本地 ❌ 块那条路只看文字(与改动前一致);合成报错那条路另带结束事件的状态码(与历史回合同口径)。
            const errUi = deriveApiErrorUi(msg);
            // r176:命令行已把这条报错作为合成助手消息发过来(会落盘、循环后会 push 成本回合副本)
            // → 不再另加一块内容重复的 ❌ 块(报错原文出现两份,且收尾时它会被清掉,动作跟着消失)。
            // 动作与提示标在本回合副本上;副本被历史认领后,历史回合凭落盘的报错标记接着显示。
            // 判据见 shouldSkipLocalErrorBlock:只有这次的报错原文已在本回合正文里才省;
            // 本回合副本要有正文才会 push(见循环后那段),没收到正文的照旧走本地 ❌ 块。
            if (shouldSkipLocalErrorBlock(accumulatedText, msg, sawApiErrorMessage)) {
              sawApiErrorMessage = true;
              apiErrorUi = Number.isFinite(event.api_error_status)
                ? deriveApiErrorUi(msg, { status: event.api_error_status })
                : errUi;
            } else {
              // r183:报错原文与提示分开存 —— 原文进 errorText 块原样显示(不再嵌进 Markdown 加粗),
              // 提示走 errorHints 结构化渲染(不再用引用语法拼在正文后);text 与 blocks 同一份。
              // 判据没有给出提示时不带 errorHints 字段(渲染处按有无该字段决定画不画提示区)。
              setChatMessages((prev) => [...prev, {
                uuid: 'chat-error-' + Date.now(),
                type: 'turn',
                localNotice: 'error', // r178:本地提示,无历史孪生(见 utils/localNotice.js)
                ownerKey: streamSid || sessionQueueKey,
                timestamp: new Date().toISOString(),
                model: streamingModel,
                text: [`❌ ${msg}`],
                thinking: [],
                toolCalls: [],
                blocks: [{ type: 'text', content: `❌ ${msg}`, errorText: true }],
                usage: null,
                ...(errUi.action ? { errorAction: errUi.action } : {}),
                ...(errUi.hints.length ? { errorHints: errUi.hints } : {}),
              }]);
            }
            // 条带折叠:报错的轮也要落一条窗口记录(与中断那条同款)。**不加"本轮没在跑就丢弃"
            // 的守卫** —— 7 个错误分支都是 `sawError = true; break`,循环退出后进不来,守卫是
            // 死代码;写坏一处还会吃掉 reattach 第二次 attach 的合法报错。这里只写不改别的。
            {
              const _errSid = [streamSid, selectedSession?.sessionId].find(isSessionUuid) || null;
              if (_errSid) {
                useStore.getState().markRoundAbnormal(_errSid, {
                  end: 'error', since: streamStartRef.current || Date.now(), until: Date.now(),
                });
              }
            }
            sawError = true;
            break;
          }
          // R33:回合口径(气泡的输入/输出/缓存/成本与「整轮命中率」)=【整轮累计】。
          // 用户实测:一轮 2 次底层 API 调用时 result.usage 只有【最后一次调用】的数,
          // result.modelUsage[模型] 才是整轮累计 → 优先取后者,挑不中/缺失时回落
          // result.usage(旧行为)。挑选策略与徽章分母同源(见 contextWindow.js)。
          // ⚠️ 此值仍**不写徽章 live usage**:整轮累计(cache_read 被加 N 遍)写进徽章会让
          // 占用瞬间虚高爆表(实测第三方可冲到 500k/200k)→ 误触发 auto-compact。徽章的
          // 「当前上下文占用」只取单次调用口径,已由 message_start/message_delta
          // 实时提供(末次调用 = 当前真实上下文)。compact 回合的 usage 也是旧大上下文,同样不取。
          if (event.type === 'result' && !isCompact && (event.usage || event.modelUsage)) {
            resultUsage = resolveTurnUsage(event.usage, event.modelUsage, turnModel);
            // R251-2: 无 turn_metrics 时的回落耗时统一优先 duration_ms（与磁盘 system/turn_duration 同源）
            if (typeof event.duration_ms === 'number' && event.duration_ms > 0) {
              resultDurationMs = event.duration_ms;
            } else if (typeof event.duration_api_ms === 'number' && event.duration_api_ms > 0) {
              resultDurationMs = event.duration_api_ms;
            }
          }
          // R8-6:CLI 自报窗口(result.modelUsage[*].contextWindow,静态字段)→ 徽章分母。
          // matchedModel 与 turnModel 两个 key 都写(第三方中转两者可能有别名差,徽章按
          // GUI 侧模型名查缓存)。
          // 【r103】不再无条件覆盖:CLI 对它不认识的第三方模型名自报恒 200,000,而 GUI 已用
          // CLAUDE_CODE_MAX_CONTEXT_TOKENS 把它的真实窗口/压缩线抬到手填/联动值 —— 覆盖掉
          // 就等于显示一个与 CLI 实际压缩行为相反的分母(用户实报:手填 1M,一轮后变 200k)。
          // 仅当 GUI 侧无任何窗口来源时(官方模型恒如此,行为与改前一致)才采 CLI 自报。
          // ⚠️ 红线:只读 contextWindow;modelUsage 里的聚合用量(整轮累计口径)与
          // result.usage 都不准当"当前占用",绝不写入徽章分子(分子仍只来自
          // message_start/message_delta)。
          if (event.type === 'result' && event.modelUsage) {
            const cliWin = pickCliContextWindow(event.modelUsage, turnModel);
            if (cliWin) {
              for (const wk of new Set([cliWin.matchedModel, turnModel].filter(Boolean))) {
                // r113:只送 cli 一槽,其余槽从 prevMeta 继承后整体重算 —— 顺序任意、重复
                // 送达结果一致。linkedSource==='explicit' 时纯函数按 min(显式值, CLI 自报)
                // 钳位:该场景下联动整个让位,CLI 仍按自己认的窗口算,显式值大于它是无效的。
                const picked = reconcileBadgeWindow(resolvedWindowMeta.get(wk), { cli: cliWin.window }, wk);
                // 写入仲裁结果(不是 cliWin.window):GUI 侧来源胜出时它就是原值,写回等价于
                // 不动;explicit 钳位时新值必须真正落缓存,否则徽章还显示未钳的显式值。
                resolvedWindowCache.set(wk, picked.window);
                resolvedWindowMeta.set(wk, picked);
                try { window.dispatchEvent(new CustomEvent('cgui:model-window-cli', { detail: { model: wk } })); } catch {}
              }
            }
          }
          // 输入预测(A):result 之后 server 留 4s 等待窗收 prompt_suggestion,期间流
          // 还没结束。如实标注在等什么(建议到达/超时收尾/中间 result 后新内容都会清)。
          if (event.type === 'result' && !event.is_error && suggestOnClient && !isCompact && !isClear) {
            setLiveStatus({ text: '正在预测下一步输入…' });
          }
          // Z1:CLI 在 result 事件上报本轮实际成本 total_cost_usd,比单价表估算
          // 权威。compact 回合除外(其成本属压缩开销,且 usage 是压缩前旧上下文)。
          if (event.type === 'result' && !isCompact && typeof event.total_cost_usd === 'number' && event.total_cost_usd > 0) {
            resultCostUsd = event.total_cost_usd;
          }
          // 粗粒度兜底收口:主收口是 task_notification(精确、按 tool_use_id)。但不发 task_notification
          // 的第三方 provider 靠这里——顶层成功 result 把本回合还在跑的 Task/Agent 一次性标 done。
          // ⚠️【taskManaged 的 agent(收到过 task_started)绝不在此收尾】(v0.2.214 根治用户实报"子代理
          // 还在跑却显示已完成"):后台化子代理(run_in_background,如深度调研)派发后顶层 result 先返回、
          // 子代理仍在后台跑,它真正的 task_notification 要几分钟后(甚至跨回合)才到——若在这里被顶层
          // result 兜底标 done 就是【正在工作却显示已完成】。凡 taskManaged 交给 task_notification 权威
          // 收尾(哪怕迟来),兜底只兜"根本不发 task 事件的第三方 provider"(其 agent 无 taskManaged)。
          // r317:顶层主回合 result 到达时按精确 turnEpoch 结算，若该回合未触发子代理唤醒则自动回滚防死锁。
          if (event.type === 'result' && !event.parent_tool_use_id && pid) {
            const _stRes = useStore.getState();
            const _ep = (Number.isFinite(event.turnEpoch) && event.turnEpoch > 0)
              ? event.turnEpoch
              : (streamLastTurnEpoch ?? _stRes.getPendingTurnEpochForPid(pid));
            if (Number.isFinite(_ep) && _ep > 0) streamLastTurnEpoch = _ep;
            _stRes.settleTurnEpoch(pid, _ep, { streamClosed: false, procExited: false });
          }
          if (event.type === 'result' && !event.is_error && !isCompact && !event.parent_tool_use_id) {
            const _st = useStore.getState();
            for (const tc of currentToolCalls) {
              if (!tc || (tc.name !== 'Task' && tc.name !== 'Agent')) continue;
              const _ag = _st.activeAgents[tc.id];
              if (!_ag) continue;
              if (_ag.taskManaged) continue; // 有 task_notification 收尾 → 等它自己(后台化子代理迟来),别兜底误标
              if (['working', 'streaming', 'running', 'starting'].includes(_ag.status)) finalizeAgent(_st, tc.id, 'completed');
            }
          }
          // 服务端明说本连接被新 attach 接管(chat.js claimAttach 在 end 之前发)。
          // 同一会话被第二个视图打开(分屏同会话 / 桌面+手机双端),后 attach 者获胜。
          // 此时【绝不能】自动回连:一回连就把对方踢掉,对方同样"被接管"再回连踢回来,
          // 两边每 1.5~3s 互踢一轮不停。记下本 pid 抑制自动重连(与"转后台"同一手法),
          // 败者切走再切回会清掉守卫,届时照常续播。
          if (event.type === 'detached') {
            sawTakeover = true;
            reattachedPidRef.current = String(pid);
            // R13:明确告知用户"这一格不再持有该运行",且本端不反复夺回(guard 已上闩)。
            setStreamConnNotice('takeover');
            break;
          }
          // R13:游标过旧 —— 服务端明说本次实时记录已截断(不再回放缺失事件),随后关流。
          // 处置:丢掉未核对的临时文本(绝不拼接猜缺失的 delta),转历史恢复并标记。
          if (event.type === 'stream_gap') {
            sawGap = true;
            setStreamConnNotice('gap');
            accumulatedText = ''; accumulatedThinking = ''; currentToolCalls = []; orderedBlocks = [];
            for (const k of Object.keys(blocks)) delete blocks[k];
            setStreamingText(''); setStreamingThinking(''); setStreamingToolCalls([]); setStreamingBlocks([]);
            clearSeenToolResultIds();
            resetStreamCommit();       // 同上:截断后不允许挂起帧把旧内容提交回来
            setReattachStream(true);   // 直播气泡退役:内容一律由历史(唯一来源)画
            setStreamHistCutoff(null); // 截断口径作废:历史是唯一展示来源
            histFreshRef.current = { at: Date.now(), sig: null };
            refreshHistIfDue(true);    // 立刻按完整历史恢复
            // r191:实时记录已截断,不画尾巴
            tailLive = false;
            setReattachTail((t) => (t && t.tok === tailToken ? null : t));
            continue;
          }
          if (event.type === 'done') {
            sawDoneEvent = true;
            streamSawDone = true;
            if (Number.isFinite(event.turnEpoch) && event.turnEpoch > 0) streamLastTurnEpoch = event.turnEpoch;
            if (event.procExited === true) streamProcExited = true;
            setStreamConnNotice(null);
            break;
          }
        }
        // reattach:每读到一批 SSE 行就考虑刷一次历史(内部节流,非 reattach 直接返回)。
        refreshHistIfDue(false);
      }
      // r68:收尾三态镜像到 try 外供 finally 的快照写入判定(口径与下方 nextReattachGuard
      // 逐字相同)。循环因异常退出(本端 abort=切走/停止)时它保持 null,正是"该存快照"那档。
      streamEndMirror = sawDoneEvent ? 'done' : (sawTakeover ? 'takeover' : 'dropped');
      // 【传输掉线】判定:reader 正常结束、却从未收到 done,也没收到服务端的 detached
      // 告知 —— 那就不是被接管,是这条 SSE 被掐了(WebView 空闲回收 / 网络抖动 / 中间层
      // 超时)。原来这里把这一形态一律当"被接管"猜,猜错一次就把 reattach 闩锁焊死:本
      // 回合内永不重连(auto-reattach effect 只在 !backgroundPid 时清闩),横幅一直挂着、
      // 内容只能等回合结束一次性塞入。改成走已有的 per-pid 三振重试路径。
      // 排除项:①sawError —— 7 个错误分支都是 `sawError = true; break`,是本流自己报错
      // 退出,重连没有意义;②本端主动断开(停止/加速/转后台/切会话走 abort → catch,
      // 本来就到不了这里,留作显式守卫)。
      // gap 时也不重连:实时记录已被服务端判定截断,内容改由历史(唯一来源)恢复,重连
      // 只会把两段拼在一起再显示一遍。
      if (!sawDoneEvent && !sawTakeover && !sawError && !sawGap
        && !controller.signal.aborted && !killedRef.current && !backgroundedRef.current) {
        setStreamConnNotice('interrupted'); // 无通知的传输掉线:先让用户看见"在恢复"
        recoverAttach();
      }
      // reattach 流的闩锁复位:以 done 正常收尾 = 这一次复活接完了,清闩让【下一次】复活
      // 还能再接一次。不清的话,#26 会话常驻下整个会话共用一个 pid,「一个 pid 只 reattach
      // 一次」= 一个会话只 reattach 一次,第二次复活起横幅挂着、无流、无历史刷新(用户报的
      // "子代理都完成了 AI 还卡在那儿")。takeover/传输掉线两支【不清】,见纯函数注释。
      if (reattachPid) {
        reattachedPidRef.current = nextReattachGuard({
          guard: reattachedPidRef.current,
          streamEnd: sawDoneEvent ? 'done' : (sawTakeover ? 'takeover' : 'dropped'),
        }).guard;
      }
      // 本流正常收尾 = 这条 attach 通道确实好使,之前那几次失败不算数。
      // 判据不能用"attach 拿到 2xx":被中途掐断的流每次都能 attach 成功 → 计数每轮归零 →
      // 三振保护成死代码,坏传输会每 1.5s 无限重连下去。
      if (sawDoneEvent) attachFailRef.current = null;
      // 回合结束(流关闭/done):立刻收尾刷一次,不等下一个节流窗,也不等 finally 的落盘轮询。
      refreshHistIfDue(true);

      // r29:CLI 2.1.x 的 /clear 不再回空流 —— 二进制内置占位串 "(no content)" 会
      // 作为 assistant 文本增量吐进来(累积在 accumulatedText)。isClear 下视同空串,
      // 否则上面"有内容"分支会把占位串画成气泡,永远走不到 ✅「会话已清空」。
      // 只清文本:thinking/toolCalls 本就该为空,不动以免误伤。
      if (isClear && isCliNoContentPlaceholder(accumulatedText)) {
        accumulatedText = '';
      }
      if (accumulatedText || accumulatedThinking || currentToolCalls.length > 0) {
        producedReply = true;
        // reattach 不 push 本地副本:accumulatedText 只是 detach 之后被重放的那半截,
        // 与历史卡里的完整回合重叠 —— push 了会在 finalize 清本地副本前闪一帧双气泡。
        // producedReply 仍置 true,finalize 的落盘轮询/清理语义原样不变。
        // r68:种回的流不属于此列 —— 它的 accumulatedText 是【整回合】,与普通发送等价,
        // 该 push;不 push 会在 finalize 轮询落盘前闪一段空。收尾走的就是普通回合那条
        // finalize(roundLanded → 清本地 → 同帧清 cutoff),没有任何 seeded 专属分支。
        // r182:没见到命令行的结束事件就结束了(静默超时被结束 / 进程退出)→ 命令行可能没把这一轮写盘,
        // 内容写进留存表(不进 chatMessages,收尾轮询的整清碰不到它)。判据只此一处(retainKindOf)。
        // 表的通知在订阅方那里走 startTransition,与 finally 里撤掉直播气泡的那组低优先级更新同批提交。
        const retainKind = retainKindOf({
          sawTopResult, endedClean, stallEnded, sawDone: sawDoneEvent, sawServerError: sawServerErrorEvent,
          reattach: !!reattachPid, sawTakeover, sawGap,
        });
        // r176:本回合是命令行的合成报错 → 动作与补充提示标在这条副本上(不再另加 ❌ 块)。留存 / 推送两个分支共用。
        const errorMarks = {
          ...(sawApiErrorMessage && apiErrorUi?.action ? { errorAction: apiErrorUi.action } : {}),
          ...(sawApiErrorMessage && apiErrorUi?.hints?.length ? { errorHints: apiErrorUi.hints } : {}),
        };
        const finalTurnUuid = 'chat-assistant-' + Date.now();
        const finalDurationMs = resultDurationMs || (firstOutputAt ? (Date.now() - firstOutputAt) : (turnStreamStart ? (Date.now() - turnStreamStart) : 0));
        const finalOutputTok = resultUsage?.output_tokens || liveOutputTokens || 0;
        const finalTokensPerSec = computeTokenRate(finalOutputTok, finalDurationMs);
        // r251:速率缓存只写本流新收到的 uuid(重接不清 roundUuidsRef,整批写入会把历史回合覆写成同一速率);
        // 重接却没拿到真实 resultDurationMs 时不拿残缺计时写缓存。
        if (finalTokensPerSec && (!reattachPid || resultDurationMs)) {
          rememberTurnRate([finalTurnUuid, ...streamOwnUuids], finalTokensPerSec);
        }
        if (resultTurnMetrics) {
          rememberTurnMetrics([finalTurnUuid, ...streamOwnUuids, ...resultAssistantUuids], resultTurnMetrics);
        }
        if (retainKind && (!reattachPid || seeded)) {
          // 静默超时 / 进程退出时常带着没回执的工具调用:像停止那条路径一样补终态,工具卡不再一直转圈。
          const retainedCalls = finalizePendingToolCalls(currentToolCalls, true);
          retainStreamCopy(retainKind, {
            uuid: finalTurnUuid, type: 'turn',
            ownerKey: streamSid || sessionQueueKey,
            timestamp: new Date().toISOString(), model: streamingModel,
            text: accumulatedText ? [accumulatedText] : [],
            thinking: accumulatedThinking ? [accumulatedThinking] : [],
            toolCalls: retainedCalls.map((tc) => ({ ...tc, category: tc.category || 'call' })),
            blocks: applyFinalizedToBlocks(orderedBlocks, retainedCalls),
            usage: resultUsage,
            costUsd: resultCostUsd,
            ...(resultDurationMs ? { durationMs: resultDurationMs } : {}),
            ...(resultTurnMetrics ? { turnMetrics: resultTurnMetrics } : {}),
            tokensPerSec: finalTokensPerSec,
            subUsage: liveSubUsageAgents(useStore.getState().liveSubUsage),
            ...errorMarks,
          });
        } else if (!reattachPid || seeded) startTransition(() => setChatMessages((prev) => (localCopiesCleared ? prev : [...prev, {
          uuid: finalTurnUuid, type: 'turn',
          ownerKey: streamSid || sessionQueueKey,
          timestamp: new Date().toISOString(), model: streamingModel,
          text: accumulatedText ? [accumulatedText] : [],
          thinking: accumulatedThinking ? [accumulatedThinking] : [],
          toolCalls: currentToolCalls.map((tc) => ({ ...tc, category: tc.category || 'call' })),
          // The canonical ordered view used by TurnBubble for in-order rendering.
          blocks: orderedBlocks,
          usage: resultUsage,
          costUsd: resultCostUsd,
          ...(resultDurationMs ? { durationMs: resultDurationMs } : {}),
          ...(resultTurnMetrics ? { turnMetrics: resultTurnMetrics } : {}),
          tokensPerSec: finalTokensPerSec,
          // 直播补齐:冻结副本到历史接管之间这段窗口也要看得见子代理金额,否则回合结束
          // 那一刻金额会先消失、等历史刷新回来才重现。取当时的快照(不是渲染时那份 memo)。
          subUsage: liveSubUsageAgents(useStore.getState().liveSubUsage),
          // r141:副本身份(判据①②③,见 utils/turnIdentity.js;纯追加,不动 r140 的 ownerKey 行)
          srcUuids: [...roundUuidsRef.current], roundStartTs: streamStartRef.current,
          // r176:本回合是命令行的合成报错 → 动作与补充提示标在这条副本上(errorMarks,见上)。
          ...errorMarks,
        }])));
        // M3(Q9)→T2 重构:完成悬浮提醒改由服务端 WS 'turn-complete' 广播驱动
        // (见 useWebSocket)。这里的流闭包在用户切走会话时会被切会话 effect
        // abort,完成代码根本执行不到 —— 挂在这里的 toast 从未生效过。
      } else if ((isClear || isCompact) && !sawError && !reattachPid) {
        // /clear 与 /compact 在 headless 下都返回空 result(无 assistant 文本),不是
        // 错误:/clear 清空会话、/compact 只发 compact_boundary。不误报
        // "provider 没有返回任何内容"(#4 / U8)。
        // /clear 追加一条本地完成提示;/compact 的完成提示并入压缩分隔线(CompactDivider 显示
        // “上下文已压缩，可继续对话。”,就在压缩发生的那一行),不再作为助手消息追加到列表末尾——
        // 本地条目没有历史孪生、永远排在历史之后,压缩后继续对话会一直挡在最新消息下面。
        producedReply = true;
        setLiveContextUsage(null);
        const okText = isClear ? '✅ 会话已清空，请发送新的消息。' : '';
        if (okText) {
          setChatMessages((prev) => [...prev, {
            uuid: 'chat-cleared-' + Date.now(),
            type: 'turn',
            localNotice: 'done', // r178c:本地提示,无历史孪生(见 utils/localNotice.js)
            ownerKey: streamSid || sessionQueueKey,
            timestamp: new Date().toISOString(),
            model: streamingModel,
            text: [okText],
            thinking: [],
            toolCalls: [],
            blocks: [{ type: 'text', content: okText }],
            usage: null,
          }]);
        }
      } else if (!sawError && !sawGap && !reattachPid) {
        // Stream ended with NOTHING — no text, no tools, no error envelope.
        // Long first-token latency on big sessions is handled by the server's SSE
        // heartbeat (keeps the connection alive), so reaching here means the turn
        // genuinely produced nothing — context full / auth / bad model.
        //
        // EXCLUDE reattaches (`reattachPid`): the background-pid poll keeps a
        // just-finished proc flagged "stoppable" through its 60s grace window,
        // so after a normal reply the auto-reattach can re-open that finished
        // stream, get nothing left to replay, and land here. An empty REATTACH
        // is "nothing left to stream" (the reply is already in jsonl), NOT
        // "provider returned nothing" — warning there is a false positive (the
        // ⚠️ that intermittently appeared at the end of a good reply).
        const msg = 'provider 没有返回任何内容。常见原因：① 会话上下文已满（看顶部 token 占比，接近/超过上限时上游会拒绝整个请求 → 用 /compact 压缩或新建会话）；② 认证失败 401 或模型不存在（检查 key 与模型，或切换其它 provider）。';
        setChatMessages((prev) => [...prev, {
          uuid: 'chat-empty-' + Date.now(),
          type: 'turn',
          localNotice: 'empty', // r178:本地提示,无历史孪生(见 utils/localNotice.js)
          ownerKey: streamSid || sessionQueueKey,
          timestamp: new Date().toISOString(),
          model: streamingModel,
          text: [`⚠️ ${msg}`],
          thinking: [],
          toolCalls: [],
          blocks: [{ type: 'text', content: `⚠️ ${msg}` }],
          usage: null,
        }]);
      }
    } catch (err) {
      // r151b:点卡片发出的这条中途出错(断网 / 非 JSON 应答):消息状态以服务端为准,刷新卡片。
      if (opts.xsProcess) xsClaimNotSent(opts.xsProcess, null);
      // A dropped SSE connection (network blip, phone sleep/lock, wifi↔cellular
      // handoff) surfaces as a TypeError — Safari: "Load failed", Chrome: "Failed
      // to fetch". The CLI keeps running and writing its jsonl in the background,
      // and backgroundPid auto-reattach resumes the live stream — so the red ❌
      // "load failed" that only cleared on refresh was misleading noise. Stay
      // silent for network drops (the finally pulls the persisted jsonl and
      // reattach takes over); only render a hard error for genuine failures.
      const isNetworkDrop = err instanceof TypeError
        && /load failed|failed to fetch|network|connection/i.test(err.message || '');
      if (err?.name !== 'AbortError' && !isNetworkDrop) streamSawFatalErr = true;
      // 迟到的 catch 照常保留半截回复/错误气泡,但打 ownerKey(归属发起时的会话),渲染层
      // visibleChat 按 ownerKey 门控——孤儿只在它归属的会话显示。此前 v0.2.190 用 stillHere
      // 抑制 push 修 fable ② 是方向错了:切走场景不 push=半截回复(思考/工具调用,未落盘)
      // 永久丢失,切回 A 只剩 connecting 等新 delta(用户实报);且草稿豁免仍让 A 的孤儿在
      // 新建草稿 C 里串显。归属标记既保数据又断串扰,与 btw 的 ownerKey 同一机制。
      // R13:无通知的网络断开(传输掉线)至少要让用户看见"在恢复",而不是静默无声。
      // 真错误(sawError 分支之外的非网络错)另有错误 turn,不在这里重复提示。
      if (isNetworkDrop) setStreamConnNotice('interrupted');
      if (err.name === 'AbortError') {
        // 仅【真杀进程】(POST /stop:停止/加速/编辑重发)才让 finally 收后台化子代理为 stopped;
        // 后台化(backgroundify)与切会话(detach)只 abort 客户端流、进程继续跑 → killedRef=false →
        // taskManaged 子代理留 working 等它自己的 task_notification(fable 复审 P1 根治)。
        if (killedRef.current) turnAborted = true;
        // 用户主动「停止」:把已经流式显示的文本/思考/工具调用保留成一条气泡(标记
        // 已停止),而不是连同用户消息一起丢弃——以前这里静默清空,用户辛苦看到的半截
        // 回复+工具调用全没了,只剩刚发的消息(#6)。producedReply=true 让 finally 的
        // 落盘轮询把它当正常产出处理(jsonl 若已写入半截会 refetch 覆盖,否则保留本地副本)。
        // r191:无快照的重接不推 / 不留存本地副本(与正常收尾那条一致):它累积到的只是重放起点之后的内容,
        // 由尾巴显示,收尾的重读把命令行写盘的那份读回来;推了就是同一段画两遍。
        if ((accumulatedText || accumulatedThinking || currentToolCalls.length > 0) && !unseededReattach()) {
          producedReply = true;
          // 停止时给未回执的普通工具补合成终态,Skill/Bash/Read 等卡片不再永久转圈
          // (Task/Agent 状态由 activeAgents 驱动,合成 result 对其无害)。gate=turnAborted。
          // ⚠️ 必须同步回写 blocks(fable 判官阻断项):官方 provider 恒发 partial →
          // tool_use 进 orderedBlocks → TurnBubble 有 blocks 时只渲染 blocks,只 finalize
          // toolCalls 的话主路径卡片仍拿 result:null 永久转圈。
          const finalizedCalls = finalizePendingToolCalls(currentToolCalls, turnAborted);
          const stoppedCopy = {
            uuid: 'chat-stopped-' + Date.now(), type: 'turn',
            ownerKey: streamSid || sessionQueueKey,
            timestamp: new Date().toISOString(), model: streamingModel,
            text: accumulatedText ? [accumulatedText] : [],
            thinking: accumulatedThinking ? [accumulatedThinking] : [],
            toolCalls: finalizedCalls,
            blocks: applyFinalizedToBlocks(orderedBlocks, finalizedCalls),
            usage: null,
            interrupted: true,
          };
          // r182:用户停止(含编辑重发 / 加速)= 命令行可能被强行结束、一条都没写盘 → 写留存表,不进
          // chatMessages。表的通知在订阅方那里走 startTransition(挂载定稿 markdown 不挡「停止中」的
          // 反馈),与 finally 里撤掉直播气泡的那组低优先级更新同批提交 —— 不会一帧两份、也不会一帧空白。
          // 切走 / 转后台(killedRef 为假)回合还在跑,照旧推本地副本(不补编号)。
          if (retainKindOf({ aborted: true, killed: killedRef.current, endedClean })) {
            retainStreamCopy('stop', stoppedCopy);
          } else {
            // r119:这条推送会挂载一整套定稿 markdown(实测 1.5MB 正文 ≈ 1.3 秒),进 transition
            // 让"停止中"的反馈先画出来(见 finally 里的长注释)。闩:历史已接管过本地副本就不再补。
            startTransition(() => setChatMessages((prev) => (localCopiesCleared ? prev : [...prev, stoppedCopy])));
          }
        }
      } else if (!isNetworkDrop) {
        // P2.2 auto 档 spawn 失败回退:旧 SDK/CLI 不接受 permissionMode:'auto' 时
        // POST /chat 直接 500(query() failed)落到这里 —— 同 result 错误路径处置。
        // r151a:同上,第三方只认四句原文;官方判据逐字不变。
        const _tpSpawnFallback = isThirdPartyProvider(useStore.getState().autoAuditStatus, useStore.getState().currentProvider?.providerHint);
        if (useStore.getState().getPermissionModeFor(sessionQueueKey) === 'auto' && !opts.autoRetry && prompt
          && (_tpSpawnFallback ? matchesAutoUnavailable(String(err.message || ''))
            : /auto|permission/i.test(String(err.message || '')))) {
          const _st = useStore.getState();
          markAutoUnavailable(_st, _st.modelBySession[sessionQueueKey] || _st.currentModel || '');
          _st.setPermissionMode('default', sessionQueueKey);
          // r146 R4:POST 返回 500 时窗格可能已切走 —— 提示与重发都只在仍是本会话时做。
          if (paneStillOn(sessionQueueKey, streamSid)) {
            const _noticeAutoSpawn = '当前 CLI / 账户不支持「自动」权限档，已回退「逐步确认」并重发本条。';
            setProviderSwitchNotice({ text: _noticeAutoSpawn });
            retryLater({ ...opts, autoRetry: true }, null, _noticeAutoSpawn);
          }
        } else {
        console.error('Chat error:', err);
        // Render the failure as a visible turn so the user isn't left staring at
        // a frozen "connecting" with no explanation (e.g. invalid project dir).
        setChatMessages((prev) => [...prev, {
          uuid: 'chat-error-' + Date.now(),
          type: 'turn',
          localNotice: 'error', // r178:本地提示,无历史孪生(见 utils/localNotice.js)
          ownerKey: streamSid || sessionQueueKey,
          timestamp: new Date().toISOString(),
          model: null,
          text: [`❌ ${err.message || '发送失败'}`],
          thinking: [],
          toolCalls: [],
          // r183:发送失败的说明来自后端响应体,原样显示(errorText 块),不交给 Markdown。
          blocks: [{ type: 'text', content: `❌ ${err.message || '发送失败'}`, errorText: true }],
          usage: null,
        }]);
        }
      }
    } finally {
      // C1:整个收尾体裹一层 try/finally,末尾无条件把 finalizeInFlightRef 减回去 —— 收尾
      // 中途抛错(setState/shiftMessage 等未被局部 catch 的调用)时计数若不减,poll 的排队
      // 排空就永久哑掉。下面的收尾体【沿用原缩进不动】:重排 280 行只为对齐空白,既会淹没
      // 审查视线,也会碰到明令不许动的 F1 drain 本体(:5946-5956)。
      try {
      if (streamActivePid) {
        const procExited = streamProcExited === true;
        const _stFin = useStore.getState();
        const _ep = streamLastTurnEpoch ?? _stFin.getPendingTurnEpochForPid(streamActivePid);
        markTurnStreamDetached(streamActivePid, { procExited, settledTurnEpoch: _ep, token: streamAttachToken });
        if (streamSawDone || procExited || turnAborted || streamSawFatalErr) {
          _stFin.settleTurnEpoch(streamActivePid, _ep, { streamClosed: true, procExited });
        }
      }
      window.removeEventListener('cgui:queue-lifecycle', onStreamSteerAbsorbed);
      // r213:这次发送的停止记号到此作废 —— 认领进程号时已消费的,这里是空操作;发送失败 / 没起进程的(没有可停的东西)在这里清掉。
      // 让位给重接的那次(上面 shouldYieldOrphanSend 提前返回,本窗格没认领进程号、不走 stopCurrentTurn)若已被要求停止,
      // 给它的进程号补发停止请求(请求格式与身份同 stopCurrentTurn 的 stopInit),并记进已停进程号,轮询不再把它当后台在跑。
      if (preStartStop) {
        const yieldedStart = preStartStop.requested ? preStartStop.started : null;
        preStartStop.requested = false;
        preStartStop.started = null;
        if (preStartStopRef.current === preStartStop) preStartStopRef.current = null;
        if (yieldedStart?.pid) {
          stoppedPidsRef.current.add(String(yieldedStart.pid));
          fetch(`/api/chat/${yieldedStart.pid}/stop`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(yieldedStart.owner ? { owner: yieldedStart.owner } : {}),
            signal: AbortSignal.timeout(8000),
          }).catch(() => {});
        }
      }
      // r191:本流收尾 —— 尾巴定格内容(下面会清直播缓冲),记下此刻的历史;退场在渲染期判断。
      // tailEnd 同时是收尾重读轮询的判据输入(tailReadBack),与渲染期退场用同一份收尾记录。
      // 尾巴已关掉的流照样生成(读回判据要用收尾时的历史签名、打断提示条数、是不是用户停止),只是不定格内容。
      const tailEnd = unseededReattach() ? tailMarkEnded(makeReattachTail(null), tailLive ? orderedBlocks : [], getLocalMessages(), endedClean, turnAborted) : null;
      if (tailEnd && tailLive) tailUpd((t) => tailMarkEnded(t, tailEnd.blocks, tailEnd.endMsgs, tailEnd.endClean, tailEnd.aborted));
      // 停止/断流兜底:本回合派出的子代理若仍在运行态(中断后 tool_result 永不到达,
      // 状态没人更新),统一标 stopped —— 否则卡片/监控永远转圈"运行中"(用户实报
      // "停止后子代理还在跑"的 UI 侧成因;进程侧由 stop 端点的 abort 兜底真杀)。
      // 扫 currentToolCalls 而非 orderedBlocks(fable 审计):不发 partial stream_event
      // 的 provider(mimo 等)Task 只走整条 assistant 消息路径、reattach 后 orderedBlocks
      // 也拿不到断连前的 Task —— currentToolCalls 是两路径的并集。只动本流出现过的
      // Task/Agent id,不误伤其他 pane;已被 task_notification/顶层 result 标终态的此处 no-op。
      try {
        const _st = useStore.getState();
        const _visited = new Set();
        for (const tc of currentToolCalls) {
          if (tc && (tc.name === 'Task' || tc.name === 'Agent') && _st.activeAgents[tc.id]) {
            // 【正常完成(非用户停止)时,taskManaged 的 agent 一律不在此收尾】(fable 审计 P0 根治):
            // finally 每回合结束都跑(done-break 也走这里,非仅停止)——后台化子代理派发后本回合正常
            // 结束,它还在后台跑、task_notification 几分钟后才到,若这里收尾就是"工作中却显示已完成"。
            // 有 task_notification 收尾的(taskManaged)交给它自己;仅【用户主动停止 turnAborted】时进程被
            // 杀,才把后台 agent 也收 stopped。不发 task 事件的第三方(无 taskManaged)照常兜底收尾。
            if (!turnAborted && _st.activeAgents[tc.id].taskManaged) continue;
            // finalizeAgent('stopped')级联:顶层 agent 若 resultSeen 标 done 否则 stopped,
            // 并顺 toolCalls 递归收尾嵌套子代理(未 resultSeen→stopped)——修"嵌套子代理停止后
            // 监控永久工作中"(fable 评估:嵌套 B 是独立 activeAgents 条目,不在 currentToolCalls)。
            // 仅用户主动停止 turnAborted 且条目尚未终态时为权威;正常回合结束的兜底仍不可信,taskManaged 照旧跳过。
            // 已终态条目在此保持旧 no-op(不被本回合停止翻成 stopped);turnAborted 时仍在跑的水合条目由下面 finalizeSessionAgents 收尾。
            const _terminal = AGENT_TERMINAL_STATUS.includes(_st.activeAgents[tc.id].status);
            finalizeAgent(_st, tc.id, 'stopped', _visited, turnAborted && !_terminal);
          }
        }
        // 前台停止的穷举兜底(调研钉死的唯一漏网入口):上面只遍历本回合 currentToolCalls
        // 树,不在树里的 activeAgents 条目(上一回合派的/reattach 后树重建丢失的)收不到
        // stopped → 监控页永久"工作中"。删会话/转后台/杀进程三个兄弟入口早已接
        // finalizeSessionAgents 穷举,唯独这里没接。turnAborted 仅真 POST /stop 时为 true
        // (killedRef),后台化/切会话不误伤;函数幂等且只碰 activeAgents,不动 bgTasks。
        // draft 阶段(未拿到真 sid)回落 ownerKey 的 draft-<hash> 键 —— 判官重要2 后 draft
        // 期派出的子代理条目 sessionId 即该键,只传真 sid 会扫不到。
        // 排除服务端本次保留的跨回合后台子代理(keptToolUseIds):它们没被 stopTask、进程还活着。
        const _fsid = streamSid || streamOwnerKeyRef.current;
        if (turnAborted && _fsid) {
          const _keptP = stopKeptRef.current;
          stopKeptRef.current = null;
          if (_keptP) _keptP.then((d) => finalizeSessionAgents(_fsid, 'stopped', d?.keptToolUseIds));
          else finalizeSessionAgents(_fsid); // hard 停止 / 无 /stop 响应可用 → 全量收尾(原行为)
        }
      } catch {}
      // 归属守卫(附带发现2,与紧邻的 :6472/:6592 同款):这三行只归【当前 generation】所有。
      // connecting 窗口下被打断的旧流,其 finally 会晚于新回合落地 —— 无守卫地清 activeProcRef/
      // abortRef 就等于把【新回合】的停止句柄抹成 null,新回合从此停不掉(停止键/Esc 全哑);
      // updateStreaming(false) 同理会让 UI 谎称空闲而进程还在跑。
      // r119:原注释末句「流式缓冲(下面四个 set)保持无条件清」已随本轮改动失效 —— 它们现在
      // 也带 teardownMine() 守卫(理由见下),起流时重置的语义不变。
      // r119【为什么整组进 transition】:这组更新会把界面从"直播气泡"切到"定稿气泡" ——
      // React 要卸载整棵流式 markdown 树、再挂载一条内容相同的定稿树(实测 1.5MB 正文:
      // 解析几百块 + 建几万个节点 ≈ 1.3 秒)。若按默认优先级渲染,这条长任务会贴在本回合终止
      // 的同一批里一起提交,用户点「停止」后那段"停止中"要在它跑完之后才画得出来(实测反馈
      // 延迟 1.3~9 秒,INTERFACE B1 的 1 秒线就是这么破的)。放进 transition(低优先级、可中断)
      // 后:紧急更新(按钮/状态行"停止中")先提交并绘制,这条长任务随后在后台跑完 ——
      // 渲染结果一字不差,只是晚一帧左右。三处更新(隐藏直播气泡 / 清流式缓冲 / 挂载定稿气泡)
      // 必须同批,否则中间会出现"内容整段消失"的一帧。
      // ⚠ 延迟提交意味着"落盘轮询(await 期间开了新回合)"可能先发生 → 用 teardownMine()
      // 把每一次写入都做成"还属于本回合本流才动"的守卫更新(与既有的 isCurrentTurn 同口径)。
      const teardownMine = () => isCurrentTurn() && !streamingRef.current;
      // r148 P4:回合收尾 —— 子代理的增量缓冲无条件落下去(它属于子代理记录本身,与"本窗格是否还在
      // 看这条流"无关,所以不放在下面的 isCurrentTurn 守卫里)。
      flushAgentDeltas();
      if (isCurrentTurn()) {
        // r119 回合终止的强制 flush:合并器可能还挂着一帧(最后一批累积正文没进 state)。
        // 这里【同步、高优先级】提交 —— 此刻内容仍归本回合(下面的守卫更新才是可推迟的那组)。
        commitStream.flush();
        activeProcRef.current = null;
        abortRef.current = null;
        setLiveChatPid(null);
        // 状态推迟,但 ref 必须【同步】翻:队列排空、后续判据读的都是 ref。
        streamingRef.current = false;
        unbindMyPaneStream();
      }
      // 每个更新都写成"还属于本回合本流才动"的守卫形式(updater 形式才在重放/重算时再判一次):
      // 低优先级提交可能被"落盘轮询期间开了新回合"越过,直接写死值会把新回合的直播状态抹掉。
      startTransition(() => {
        setIsStreaming((prev) => (teardownMine() ? false : prev));
        setStopping((prev) => (teardownMine() ? false : prev)); // 本轮真的结束了 → 退出「停止中」
        setStreamingText((prev) => (teardownMine() ? '' : prev));
        setStreamingThinking((prev) => (teardownMine() ? '' : prev));
        setStreamingToolCalls((prev) => (teardownMine() ? [] : prev));
        setStreamToolResultIds((prev) => (teardownMine() ? EMPTY_ARRAY : prev));
        setStreamingBlocks((prev) => (teardownMine() ? [] : prev));
        setAbsorbedSteers((prev) => (teardownMine() ? EMPTY_ARRAY : prev));
      });
      // r119:流式状态已清空 → 丢掉挂起的那一帧,否则它会把刚清掉的内容(或旧回合的残影)
      // 再写回界面,留下一个"停了还在"的流式气泡。用闭包自己的句柄,不动 ref(那是给新回合的)。
      resetStreamCommit();
      // 重做工具的转圈指示器兜底:重跑流结束(成功/报错/零内容)一律关掉,
      // 避免重跑没产出内容时 effect 不触发 → 指示器一直转。
      // r177:让位的发送不清 —— 重接的那条流正在用这几个窗格级状态,清掉会让等待状态行闪一下。
      if (!yieldedToReattach) {
        setRetryActiveUuid(null);
        setCompacting(false);
        setLiveStatus(null); // 等待状态(G):回合收尾一律清,不留残行
        setAuditChecking([]); // r151a:审核进行中同样随回合收尾清掉
      }
      // After the stream ends locally, hand the displayed history back to the
      // persisted jsonl. The catch: jsonl flushes the user prompt BEFORE the
      // assistant reply, and that flush races the stream's `result`. A single
      // fetch can catch jsonl mid-round (user written, assistant not) — and
      // because the render is a naive [...persisted, ...chatMessages] concat
      // with no dedup, clearing the local copies then leaves a gap where the
      // reply VANISHES until the next fetch, then REAPPEARS ("output disappears
      // then comes back like a refresh", worse on slow disks). So when we
      // actually produced a reply, poll briefly until the assistant turn has
      // landed in jsonl; only THEN clear local. Empty/errored turns (no jsonl
      // twin) skip the wait and keep their local ⚠️/❌ notice.
      // 归属敏感(判官盲审#1):finalize 必须收尾【发起这次流的会话】,不能读
      // getLocalSession() —— 流式期间用户已切到别的会话时,会把新会话当本流归属,
      // fetch/清空错会话的本地消息。streamSid > ownerKey(非 draft)> 当前 pane 兜底。
      // sid 与 projectHash 必须同源(判官重要#4):回落到当前会话的 sid 却仍用 owner 的
      // projectHash,会拿"当前 sid + 别的项目 ph"去轮询/拉历史 → 404 空转 12 次(~2.4s)。
      // 且旧代码有 `_sel?.sessionId && _sel?.projectHash` 双守卫,ph 为空整段跳过(空 ph
      // 打到服务端同样是空转),这里恢复。
      const _ok1 = streamOwnerKeyRef.current;
      const ownerSid = streamSid || ((_ok1 && !String(_ok1).startsWith('draft-')) ? _ok1 : null);
      const _fallbackSel = ownerSid ? null : getLocalSession();
      const finalizeSid = ownerSid || _fallbackSel?.sessionId || null;
      const finalizePh = (ownerSid ? streamOwnerPh : _fallbackSel?.projectHash) || '';
      // r177:让位的发送没读过这条流、回合也没结束 —— 不等落盘、不清本地条目、不对账并入队列(归重接的流收尾)。
      if (!yieldedToReattach && finalizeSid && finalizePh) {
        if (!queuedTurnBounced) {
          markSelfWrite(finalizeSid);
          if (!reattachPid && producedReply) recordSessionProviderNow(finalizeSid);
        }
        // 同会话 stop→resend 守卫:本 finally 属于 turn-1,轮询期间(~2.4s)用户可能已对
        // 同一会话发出 turn-2。只认 handleSend 入口同步抢占的 generation；不能再看 pid，
        // 因为 turn-2 会先起流、写用户消息，再等 checkpoint/provider 和 /api/chat 返回 pid。
        // 一轮回复可能跨多条 assistant 消息(text → 工具 → text):jsonl 先写
        // assistant[text+tool],turn COUNT 此刻就 +1,但工具之后的尾部文本是更晚的
        // 另一条 assistant 消息。只按 count 判定会在尾部文本落盘前就判"已落盘"→ 清掉
        // 本地完整副本(含尾部文本)→ 持久化版此刻只有 text+tool → 末条消息永久丢失。
        // 所以除了 count,还要求持久化末轮文本包含我们流式输出的结尾(tail),确认整轮
        // (含尾部)落盘后再清。等待足够久后(尾部可能因 provider 文本规整化对不上)回退
        // 到纯 count 判定,避免极端情况下本地副本永不清除导致重复渲染。
        // 重复 prompt 仍安全:count 必须先增长,tail 仅看最后一个合法并入切口之后的末段正文块
        // (详见 utils/reattach.js computeRoundTailCheck / isRoundTailLanded):
        //   · 避免跨块无空格拼接与 lastTurn.text.join(' ') 冲突导致 1.8s 假阴性空等;
        //   · 阻止段 2 尚未落盘时 lastTurn 越过 steered 误命中段 1,也避免段 2 纯工具假阴性。
        const { tail, tailBlocksCount } = computeRoundTailCheck({
          orderedBlocks,
          accumulatedText,
          steerIds: [
            ...streamAbsorbedSteers.map((it) => it?.steerId),
            ...liveSteerItemsRef.current.map((it) => it?.steerId),
            ...(paneStillOn(sessionQueueKey, streamSid) ? renderLiveSteerItemsRef.current.map((it) => it?.steerId) : []),
          ],
          steerAnchors: steerAnchorRef.current,
        });
        const roundLanded = (persisted, attempt) => {
          // reattach 豁免计数检查(调研根因①):reattach 的 turnsBefore 基准会被污染——
          // 切回时历史重拉已把在途回合计入(或残留上一会话的列表),持久化计数永远
          // ≤ 基准 → 本地副本永不清 → 持久化版+本地版双渲染。回放内容来自同一进程,
          // done 到达即意味着该回合 jsonl 已写;保留 tail 匹配确认整轮(含尾部)落盘。
          // r207:peek 只取最后一页,回合数按 persistedTurnCount 换回整份的口径再比(判据与原来拉整份时相同)。
          if (!reattachPid && persistedTurnCount({
            page: persisted, pageHasMore: peekedHasMore, origin: originMessagesAtStart, originHasOlder: originHasOlderAtStart,
          }) <= turnsBefore) return false;
          return isRoundTailLanded({ persisted, tail, tailBlocksCount, attempt });
        };
        let peekedHasMore = false;     // r207:这一次 peek 的页左边还有没有更早的(roundLanded 换算回合数用)
        for (let i = 0; i < 12; i++) {
          // Bail if the user navigated THIS pane to another session mid-finalize:
          // otherwise we'd fetch the old session into the now-current tab and clear
          // the wrong session's local messages.
          if (getLocalSession()?.sessionId !== finalizeSid) break;
          if (!isCurrentTurn()) break; // 同会话已开新回合:保护 turn-2 在途本地消息
          // PEEK persisted WITHOUT committing to the store. A mid-round jsonl
          // (text+tool written, trailing text C not yet) must NEVER render — if we
          // committed it, the naive [...persisted, ...local] concat + coarse tkey
          // dedup would show the partial turn and drop the complete local copy →
          // the trailing message C vanishes. So we only commit once the FULL round
          // (incl trailing text) has landed.
          let peeked = [];
          peekedHasMore = false;
          try {
            // r207:带 limit 只取最后一页 —— 核对只看最后一个回合与本回合的并入条目;超大会话每轮结束不再整份拉回。
            const r = await fetch(`/api/sessions/${finalizeSid}/messages?projectHash=${encodeURIComponent(finalizePh)}&limit=${HISTORY_PAGE_SIZE}`);
            // 该端点直接返回数组(res.json(messages)),不是 {messages:[]}。原来取 .messages
            // 永远是 undefined→peeked 恒为 []→roundLanded 恒 false→每轮空跑满 12 次(~2.4s)
            // 才回退,尾部落盘检测形同虚设。兼容两种形态。
            if (r.ok) {
              const d = await r.json();
              peeked = Array.isArray(d) ? d : (d?.messages || []);
              peekedHasMore = !Array.isArray(d) && d?.hasMore === true;
            }
          } catch {}
          if (getLocalSession()?.sessionId !== finalizeSid || !isCurrentTurn()) break;
          if (!producedReply) {
            // Empty/errored turn — no jsonl twin to wait for. Commit persisted and
            // drop matched NON-turn locals (the user prompt); keep the local ⚠️/❌
            // turn visible.
            // 身份判据见模块级 makePersistedIndex(用户消息走全文+落盘时间强口径):
            // 弱口径会把同前缀的旧消息当成"这条已落盘",把刚发出的气泡整条清掉,而历史
            // 那份可能还没进本地 store 或正被截断挡着 → 卡片凭空消失(R37)。
            try { await fetchMessagesForTab(finalizeSid, finalizePh, { silent: true }); } catch {}
            // r191:无快照重接被用户停止(命令行会把半截与打断提示写盘):读到命令行最终写盘的内容为止
            // (tailReadBack,与渲染期尾巴退场同一判据),到轮询次数上限还没读回就按现状结束。
            // 被结束 / 出错 / 切走 / 转后台 / 掉线,以及正常发送的空回合 / 出错回合(tailEnd 为空):只读一次,行为不变。
            if (tailEnd && tailEnd.aborted && !endedClean && i < 11 && !tailReadBack(tailEnd, getLocalMessages())) {
              await new Promise((r) => setTimeout(r, 200));
              continue;
            }
            const known = makePersistedIndex(getLocalMessages());
            localCopiesCleared = true; // r119:见声明处 —— 之后不许再补本地副本
            setChatMessages((prev) => {
              if (!isCurrentTurn()) return prev; // await 期间开了新回合 → 不清在途消息
              const hist = getLocalMessages(); // r151b:直播来源气泡按历史是否已有同一条决定去留
              return prev.length ? prev.filter((m) => m.type === 'turn' || !known.has(m) || keepLivePeer(m, hist)) : prev;
            });
            break;
          }
          if (roundLanded(peeked, i)) {
            // Full round (incl trailing text) persisted → commit it to the store,
            // then drop ALL local copies (streamed text rarely byte-matches final
            // jsonl, so clearing avoids a doubled turn).
            // 例外:'btw' 旁问气泡与 'denial' 自动拒绝提示只活在本地(永远没有 jsonl
            // 孪生 —— CLI 不把 permission_denied 写进转写),整清会让它们在回合结束时
            // 凭空消失(拒绝原因只闪现几秒);保留,切会话/刷新时自然清掉。
            try { await fetchMessagesForTab(finalizeSid, finalizePh, { silent: true }); } catch {}
            localCopiesCleared = true; // r119:见声明处 —— 之后不许再补本地副本
            setChatMessages((prev) => {
              if (!isCurrentTurn()) return prev; // await 期间开了新回合 → 不清在途消息
              const localOnly = (m) => isLocalOnlyEntry(m) || keepLivePeer(m, getLocalMessages()); // r151b:直播来源气泡在历史有同一条之前保留;r178:本地提示同样保留
              return prev.some(localOnly) ? prev.filter(localOnly) : [];
            });
            // r151b:留下来的本回合来源气泡记下锚点(历史里本回合第一条回复),渲染时插回它之前
            setChatMessages((prev) => (isCurrentTurn() ? anchorLivePeers(prev, getLocalMessages(), turnStreamStart) : prev));
            break;
          }
          if (i < 11) await new Promise((r) => setTimeout(r, 200));
        }
        if (!queuedTurnBounced) markSelfWrite(finalizeSid);
      }
      // r191:用户停止、读满了也没读回打断提示(命令行没把半截写盘,多半被强行结束):尾巴此刻还该显示的块
      // 写进 r182 留存表(只含正文 / 思考块,ownerKey 用本流自己的)。留存表的通知在订阅方走 startTransition,
      // 这次的 settled 也放进 transition,两者同批提交:不先空白一帧,也不一帧两份。
      let tailRetained = false;
      if (tailLive && tailEnd?.aborted && getLocalSession()?.sessionId === finalizeSid && isCurrentTurn()
        && !tailReadBack(tailEnd, getLocalMessages()) && retainKindOf({ aborted: true, killed: turnAborted, endedClean })) {
        const keepBlocks = visibleTailBlocks(tailEnd, null, getLocalMessages()).map((b) => ({ type: b.type, content: b.content }));
        if (keepBlocks.length) {
          const keepText = keepBlocks.filter((b) => b.type === 'text').map((b) => b.content).join('');
          const keepThinking = keepBlocks.filter((b) => b.type === 'thinking').map((b) => b.content).join('');
          retainStreamCopy('stop', {
            uuid: 'chat-stopped-' + Date.now(), type: 'turn',
            ownerKey: streamSid || sessionQueueKey,
            timestamp: new Date().toISOString(), model: streamingModel,
            text: keepText ? [keepText] : [],
            thinking: keepThinking ? [keepThinking] : [],
            toolCalls: [],
            blocks: keepBlocks,
            usage: null,
            interrupted: true,
          }, {
            // 重接不复位 roundUuidsRef(可能是更早回合的编号);起流时刻是重接那一刻,晚于本轮回合条目 ——
            // 改按本轮提示词时间定位(此处已判过仍是本会话、本回合,读到的是本会话的历史)。
            srcUuids: [],
            roundStartTs: lastPromptTs(getLocalMessages()) || turnStreamStart,
          });
          tailRetained = true;
        }
      }
      // r191:收尾的重读结束(读到变化 / 到了次数上限 / 切走),尾巴按现状退场。
      if (tailLive) {
        if (tailRetained) startTransition(() => tailUpd(tailMarkSettled));
        else tailUpd(tailMarkSettled);
      }
      // BF-1:回合收尾清历史截断,历史渲染交还 jsonl。放在 finalize 循环之后:break 与
      // 此处同一同步续体,React 合批 —— 与循环内 setChatMessages([]) 同帧提交,不会闪现
      // "本地已清、截断还在 → 该回合一帧不可见"。nav-away 提前 break / 无 sid 路径也覆盖。
      // 流正常结束也记时刻(调研根因②):复活守卫(d3d747a)让 reattach 首次可在无 detach
      // 时发生(子代理完→4s去抖发done→主agent续跑→轮询再reattach),无时刻就回落
      // afterLastUser,把刚提交的上一轮正文切掉只剩 Connecting,重放又补不回来(实时流
      // 走的从未进 earlyLines)。记结束时刻后 reattach 走 sinceTs 只藏会被重放的段落。
      // 取 max 防与 detach 写入互相回拨;detach 的 AbortError 也走本 finally,值仅晚毫秒级。
      if (streamSid) {
        const prevTs = detachTsBySidRef.current[streamSid] || 0;
        detachTsBySidRef.current[streamSid] = Math.max(prevTs, Date.now());
      }
      // r68 直播快照写入(唯一写点):本流在这里终止,把已流出的正文原样留给下一次
      // reattach 种回。四种终止形态都经过这个 finally(切会话/关窗格 → AbortError、
      // WebView 掐断 → dropped、转后台 → AbortError),接缝一致,不必分别处理。
      // 三条不写的判据:
      //   ① 本流没在画直播气泡(无快照的 reattach):它的缓冲只是重放的那半截、cutoff 是
      //      null,存下来下次种回会与历史双画;
      //   ② 回合真结束(done)或用户真停止(killedRef):历史即将/已经是全量,再种就是双份;
      //   ③ 被别的窗格接管(takeover):此后的行归对方消费,我们手里的尾巴已经落后 ——
      //      连旧快照一并清掉,让下一次 attach 老老实实退回今天的行为(宁空窗不丢字)。
      // r146 R2:④ 本流根本没接上过(POST 窗口里切走)→ 不写。快照的起点 / 截断口径用本流自己的
      //   turnStreamStart,不读窗格级 streamStartRef(此刻可能已是别的会话的流)。
      if (streamSid && streamEndMirror !== 'done' && !killedRef.current) {
        if (streamEndMirror === 'takeover') dropStreamSnapshot(streamSid);
        else if (streamAttached && (!reattachPid || seeded)) putStreamSnapshot(streamSid, {
          text: accumulatedText,
          thinking: accumulatedThinking,
          toolCalls: currentToolCalls,
          orderedBlocks,
          blockIndexMap: blocksMirror ? { ...blocksMirror } : null,
          steerAnchors: { ...steerAnchorRef.current },
          absorbedSteers: streamAbsorbedSteers.length ? [...streamAbsorbedSteers] : [],
          // 本流用的历史截断口径(普通发送=本次起流时刻;种回=一路继承的原始起流时刻)。
          // 它必须跟着快照走:种回时用 afterLastUser 之类的替代口径会切错位置(⚡引导折叠)。
          cutoff: seed?.cutoff || { sinceTs: turnStreamStart, keepUser: true },
          streamStart: turnStreamStart,
        });
      }
      // 复位只归当前 generation 所有:上面的 finalize 轮询含 await(最长 ~2.4s),这期间
      // 新回合会在任何异步准备前同步抢占 token。旧 finally 即使看到新回合尚未拿到 pid，
      // 也不能再清它的截断/reattach 标记。
      if (isCurrentTurn()) {
        setStreamHistCutoff(null);
        setReattachStream(false);
      }
      // Background refresh of sidebar session list. `silent:true` means the
      // global loading flag is NOT toggled, so SessionDetail doesn't swap to
      // a loading screen and wipe out the user's scroll position.
      const sel = getLocalSession();
      const hash = sel?.projectHash;
      // r29:同 draft 转正处 —— 面板渲染源 sessionsByProject 与旧单值槽 sessions 都要刷,
      // 否则打包版(无 watcher)回合结束后侧栏列表长期不更新。
      if (hash) {
        [500, 1500, 3500].forEach((ms) =>
          setTimeout(() => {
            useStore.getState().fetchSessionsForPanel(hash);
            useStore.getState().fetchSessions(hash, { silent: true });
          }, ms)
        );
      }
      // Notify panels (UsagePanel) to refresh their stats.
      window.dispatchEvent(new CustomEvent('cgui:chat-done'));

      // 首轮后自动生成会话标题(B):一次性隔离 claude 调用,best-effort、不阻塞。
      // 仅当会话已有真实 sessionId、且既无自定义标题也无已生成的自动标题时触发,
      // 所以每个会话最多生成一次。失败/空标题静默回退到第一条消息。
      try {
        // I4 标题串扰修复:标题必须归属【发起这次流的会话】,而不是当前查看的会话。
        // 用户在 AI 回复时切到别的会话,getLocalSession() 会返回新会话 → 旧对话的内容
        // 被用来给新会话生成标题(用户报告:其他会话标题被改)。首选本次流的 streamSid
        // (发起时闭包 sid 或 init 记下的新 sid);owner key 兜底;绝不回落 getLocalSession()
        // ——用户已切到会话 C 时那会拿 A 的内容给 C 起标题(串扰第二现场)。
        const _ownerKey = streamOwnerKeyRef.current;
        const titleSid = streamSid || ((_ownerKey && !_ownerKey.startsWith('draft-')) ? _ownerKey : null);
        const st = useStore.getState();
        // r177:让位的发送没有回复内容可用,这次不起标题;这个会话下一次正常发完一轮时会补
        // (重接的那次没有用户原文,不会起标题)。
        if (!yieldedToReattach && titleSid && !titleAttempted.has(titleSid) && !st.customTitles[titleSid] && !st.autoTitles[titleSid] && autoTitlePrompt) {
          // 标记"已尝试",同一会话不重复请求;空标题时下面删掉标记、下一轮再请求。服务端对失败过的会话有冷却,
          // 失败过的会话进程上也不再起标题,所以再请求只是看一眼会话记录,不会每轮向上游发请求。
          titleAttempted.add(titleSid);
          // model 字段留作兼容:r234 起服务端改在会话进程上调命令行原生的起标题,模型由命令行按小快档自选,
          // 不再使用这个字段。
          const titleModel = String(st.modelBySession[titleSid] || st.currentModel || '').replace(/\[1m\]/i, '');
          fetch('/api/chat/title', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // 带 sessionId:服务端先看该会话 jsonl 里 CLI 写好的 ai-title,没有才在该会话进程上调原生起标题
            // (写进会话记录,不起子进程);素材由服务端取首条真实消息。
            body: JSON.stringify({ firstUser: autoTitlePrompt, firstAssistant: accumulatedText || '', cwd, model: titleModel, sessionId: titleSid }),
          })
            .then((r) => r.json())
            .then((d) => {
              if (d?.title) useStore.getState().setAutoTitle(titleSid, d.title);
              else titleAttempted.delete(titleSid); // 空标题(失败)→ 允许下一轮重试,不要永久放弃
            })
            .catch(() => { titleAttempted.delete(titleSid); });
        }
      } catch {}

      // After the chat fully finishes, drain the queue: pop the head and send
      // it. This runs once per chat — if more were queued, the next send's
      // finally block will pop again. setTimeout 0 gets us out of this finally
      // first so React commits isStreaming=false before the next send starts.
      // AZ10:reattach 流结束也要排空。原本 skip-on-reattach 导致:分屏非焦点 pane 的
      // 本地流被 detach 后由 backgroundPid 轮询接管成 reattach 流,结束时跳过排空 →
      // 排队消息永不自动发出(分屏几乎必现)。排空用本流归属会话 key(streamSid/ownerKey),
      // reattach 回来时正是该会话;shiftMessage 原子 pop + reattach 串行(reattachedPidRef
      // 守卫)→ 不会与原 finally 双发。steer 在 HTTP 前已持久化为队首 barrier。
      // H 转后台:回合还在服务端跑,此刻外发排队消息会对同一会话双写(server 只复用
      // idle slot,busy slot 会另起进程 --resume 同一 jsonl)。跳过;回来 reattach 的
      // 流收尾时照常排空。
      // queueKey 归属(判官盲审#1):排【发起这次流的会话】的队,不读本 pane 当前会话 ——
      // 流式期间切会话时会把 A 的排队消息从 B 的队列里 pop(或漏 pop A 的)。
      // 消费端归属校验(判官致命#1):drain 弹的是 owner 队列,但 handleSendRef 永远发进
      // 【本窗格当前会话】—— 流式中切走会话时弹 A 的队 + 发进 B = 跨会话消息泄漏(A 的
      // 排队消息进了 B,A 的队还少了一条)。owner ≠ 当前会话时整段跳过,留给该会话
      // reattach 流的收尾排空(AZ10 原设计)。
      // r177:让位的发送整段不排空(不弹队首、不调发送、不改队列):回合还在服务端跑、由重接的流
      // 消费,它的收尾才是本回合真正的收尾,排空归它。这里弹出来再发,要么被重新入队排到队尾
      // (顺序变),要么在轮询还没发现进程时被当成新回合发给还在忙的会话。
      // r223(接口 3.9.5、3.9.9):这一轮的流结束 → 清这个会话的「排队回合在跑」「回合中切过设置」(被 409 queued-turn-running
      // 退回的发送、转后台、让位的不算这一轮结束)。
      if (streamSid && !backgroundedRef.current && !yieldedToReattach && !queuedTurnBounced) useStore.getState().clearTurnFlags(streamSid);
      if (!backgroundedRef.current && !yieldedToReattach) {
        const _ls = getLocalSession();
        const curKey = queueKeyFor(_ls);
        const queueKey = streamSid || streamOwnerKeyRef.current || curKey;
        if (queueKey === curKey) {
          const drainKey = queueKey;
          // r140(C5):弹队与派发之间隔了 50ms,而这 50ms 里用户可能已经切走 —— 而 handleSendRef
          // 永远发进【本窗格当前会话】,先弹后发就会把 A 的排队消息投给 B 并写进 B 的会话文件
          // (不可撤销的数据污染;next.opts 还可能带 hiddenUserMessage 悄悄投错)。故把 shiftMessage
          // 一并挪进定时器,并在落地前复查 pane key(与本文件 1.5s poll 排空同款范式):换了队列
          // 就【不弹不发】,消息留在原队列里,交给该会话下一次进入或流收尾的排空。
          setTimeout(() => {
            if (queueKeyFor(getLocalSession()) !== drainKey) return;
            // r188:回退进行中(这条流正是被回退中止的那条)→ 不弹不发,留给重发那一轮的收尾排空。
            if (rollbackBusyFor(rollbackBusyRef.current, drainKey)) return;
            // r223:弹队首改经 shiftForDrain —— 排队回合在跑时不发;带 fromReconcile 的队首先再核。
            void shiftForDrain(drainKey, () => queueKeyFor(getLocalSession()) === drainKey && !streamingRef.current).then((next) => {
              // 透传入队时的 opts(尤其 hiddenUserMessage / autoContinueDenialId)——否则计划执行或自动续跑消息
              // 出队重发时会丢掉标记(#5 / r316)。
              if (next?.text || isAutoContinueItem(next)) handleSendRef.current?.(next.text ?? '', next.opts || (next.hidden ? { hiddenUserMessage: true } : {}));
            });
          }, 50);
        }
      }
      // r177:让位时不复位 —— 这个标记此刻可能属于重接的那条流(用户把它转了后台)。
      if (!yieldedToReattach) backgroundedRef.current = false;
      // 流归属 ref 生命周期收口:本流已结束,ref 不再代表任何在跑的流。不清会让非流式
      // 期间的读点(⚡/异步回调)拿到上一个流的会话 = 串扰。只清 ref 不动 streamOwnerKey
      // state —— state 驱动 liveVisible(CQ-5),此刻本地缓冲还没交还 jsonl,清了会让刚
      // 产出的回复先隐藏再从历史冒出来(闪一下)。下一次发送/reattach 在 4333 重新认领。
      // 只在 ref 仍是【本流认领的那个 key】时清:本 finally 可能迟到(被 abort 的流收尾时
      // 新流已经起来并认领了 ref),无脑清会把新流的归属抹掉 = 新流的异步回调读不到归属会话。
      // 本流认领过的 key 有两个形态:发起时的 sessionQueueKey、init 拿到真 id 后升级的 streamSid。
      if (isCurrentTurn() && (streamOwnerKeyRef.current === sessionQueueKey
          || (streamSid && streamOwnerKeyRef.current === streamSid))) {
        streamOwnerKeyRef.current = null;
      }
      } finally {
        // r265(R216-3):若交付门返回 false 且非本页回退主动撤回(例如兜底超时),清理乐观气泡与暂存气泡。
        if (awaitingDeliveryGate && userMsgUuid && !isLocallyWithdrawn(userMessageUuid)) {
          setChatMessages((prev) => prev.filter((m) => m.uuid !== userMsgUuid));
          dropStashedUserBubble(sessionQueueKey, userMsgUuid);
        }
        // C1:收尾结束(含中途抛错)一律解锁;归零后 poll 的排队排空恢复接管。
        finalizeInFlightRef.current = Math.max(0, finalizeInFlightRef.current - 1);
        unbindMyPaneStream(); // r270:兜底释放本流活跃登记(幂等)
        endFinalizing(); // r196
        untrackDelivery(userMessageUuid); // r216:这次发送到此结束(含任何出口),注销交付登记
        // R13:本端已不再消费任何运行 —— data-run-id 收回(迟到的本流事件不会再写它:
        // 循环已退出)。
        if (isCurrentTurn()) setStreamRunId(null);
      }
    }
  }, [selectedSession, selectedProject, streamingModel, isStreaming, sessionQueueKey, sendBtw, reportAttachmentSidecarResult, showImageAttachNotice, steerQueueItem, runDeliverer, shiftForDrain]);

  // Ref to handleSend so the finally-block drain doesn't form a circular closure dep.
  const handleSendRef = useRef(null);
  useEffect(() => { handleSendRef.current = handleSend; }, [handleSend]);

  // r316: 自动模式事后拦截操作卡放行后的自动续跑回调（严格要求归属本窗格当前会话，绕过空文本校验且不夹带任何附件）。
  const handleAutoContinue = useCallback((continuation) => {
    if (!continuation?.denialId || !continuation?.sessionId) return;
    const curSid = getLocalSession()?.sessionId || null;
    if (!curSid || String(continuation.sessionId).toLowerCase() !== String(curSid).toLowerCase()) return;
    handleSendRef.current?.('', {
      autoContinueDenialId: continuation.denialId,
      displayText: '已放行并继续执行',
      noAttachments: true,
    });
  }, [getLocalSession]);

  // r223(接口 3.9.2 触发):本会话队列变化(含推送改写)、回合开始(流拿到进程号或后台进程出现)、「排队回合在跑」变化、草稿迁移到
  // 真会话编号后 → 交付器看一次(交付器在状态库只有一份,先把条目写成 sending 的一方才发请求,多个窗格同时调也不会重复交付)。
  const queuedTurnFlag = useStore((s) => !!(selectedSession?.sessionId && s.queuedTurnRunning[selectedSession.sessionId]));
  useEffect(() => {
    if (selectedSession?.sessionId) void runDeliverer(selectedSession.sessionId);
  }, [selectedSession?.sessionId, messageQueue, liveChatPid, backgroundPid, isStreaming, queuedTurnFlag, runDeliverer]);

  // r223(接口 3.9.7):窗格显示的会话队列里有待核对条目(重开应用、推送通道重连、轮询发现已空闲)→ 核对(接口 3.4),还有保持的按
  // 应答给的间隔再查;切走会话即停。同一会话同时只跑一份(分屏两格显示同一会话时不重复请求、不重复计次数)。
  const hasReconcileItems = useStore((s) => !!(selectedSession?.sessionId
    && (s.messageQueue[selectedSession.sessionId] || []).some((q) => isDelivered(q) && q.delivery.state === 'reconcile')));
  useEffect(() => {
    const sid = selectedSession?.sessionId;
    if (!sid || !hasReconcileItems) return undefined;
    let stopped = false;
    let timer = null;
    const run = async () => {
      if (stopped) return;
      const sel = getLocalSession();
      if (sel?.sessionId !== sid) return;
      let retryInMs = RECONCILE_LOOP_GAP_MS;
      if (!reconcileLoops.has(sid)) {
        reconcileLoops.add(sid);
        try {
          retryInMs = (await useStore.getState().reconcileQueue(sid, { cwd: chatCwdFor(sel, useStore.getState().selectedProject) }))?.retryInMs ?? null;
        } catch { retryInMs = RECONCILE_LOOP_GAP_MS; } finally { reconcileLoops.delete(sid); }
      }
      if (!stopped && retryInMs) timer = setTimeout(run, retryInMs);
    };
    void run();
    return () => { stopped = true; clearTimeout(timer); };
  }, [selectedSession?.sessionId, hasReconcileItems, getLocalSession]);

  // r223(接口 3.9.9):页面认为会话有在跑的回合时在顶栏切模型或思考强度 → 记「回合中切过设置」,撤回这个会话排着的 later 消息转回
  // 本地待发(steering 属于当前这一轮,不动)。只认同一会话键上的值变化(切会话、草稿迁移不算)。
  const settingsModelPin = useStore((s) => (sessionQueueKey ? s.modelBySession[sessionQueueKey] : undefined));
  const settingsEffortPin = useStore((s) => (sessionQueueKey ? readOwnEffort(s.effortBySession, sessionQueueKey, s.effort) : ''));
  const settingsSeenRef = useRef(null);
  useEffect(() => {
    const seen = settingsSeenRef.current;
    settingsSeenRef.current = { key: sessionQueueKey, model: settingsModelPin, effort: settingsEffortPin };
    const sid = selectedSession?.sessionId;
    if (!sid || !seen || seen.key !== sessionQueueKey) return;
    if (seen.model === settingsModelPin && seen.effort === settingsEffortPin) return;
    const st = useStore.getState();
    if (!(streamingRef.current || backgroundPidRef.current || st.queuedTurnRunning[sid])) return;
    void st.markSettingsChangedMidTurn(sid);
  }, [sessionQueueKey, settingsModelPin, settingsEffortPin, selectedSession?.sessionId]);

  // genui action 回路(PLAN §1.3.2):本窗格的发送能力,挂在下面的窗格根上。
  // 必须声明在 handleSendRef **之后** —— 它是 const,提前引用就是 TDZ 白屏
  // (LEARNINGS「跨组件引用未声明 const → 生产白屏」)。
  // 归属不符时直接进**捕获到的那个键**自己的队列(INTERFACE §3.4),不经 handleSend 的
  // 窗格闭包 —— 那次入队落在 host/action-context.jsx 的编排入口里(照 enqueueHomeDraft
  // 的先例:App.jsx 内的直接入队点保持唯一,新通道走各自的编排层)。
  const genuiAction = useGenuiActionCapability({
    queueKey: sessionQueueKey, handleSendRef, messageQueue,
  });

  // Bug8:回滚 / 重做 / 编辑重发的重发通道。这三条是【有意打断替换】,与用户手打的新消息
  // 语义相反,必须绕过发送门(forceSend)——否则重发撞上"回合进行中"就被当成排队消息,
  // 界面上就是"AI 被断掉 + 队列里多一条一模一样的"(旧行为),或者(设计甲后)被注入进
  // 那个本该被替换掉的旧回合。绕过之后由 POST /chat 自己的忙 slot 等待+强杀完成替换语义
  // (chat.js:1161-1193,不动它)。
  // 发之前先【轮询本地两个 ref】等停止落地,上限 4s 到点也发:绝不裸 await 任何控制类调用
  // (LEARNINGS「控制类调用必须 fire-and-forget + 超时兜底」——await interrupt 挡住兜底
  // 就是当年"停止失效"的成因)。
  // r146 R3:最长 4s 的等待期间用户可能切走,而 handleSendRef 永远发进【本窗格当前会话】——
  // 调用这一刻本窗格的会话就是发起重发的会话(调用方都已在各自的等待点之后复查过窗格),锁住它,
  // 每一跳落地前复查,换了会话就不发(绝不把 A 的原文发进 B)。
  // r146c:调用方登记的"放弃重发时的善后"(回退把本来要重发的内容留回原会话)。resendReplacing 一被调用
  // 就取走并清空,一次一对,不跨调用残留;工具重做不登记(它的续跑是隐藏消息,没有可留回的文字)。
  const resendAbandonRef = useRef(null);
  // r228:调用方登记的"重发真正发出那一刻要做的事"(回退把文件这一步的结果句放到这一刻显示,与重发的气泡同时出现)。
  // 与 resendAbandonRef 同样一被调用就取走并清空。
  const resendSentRef = useRef(null);
  const resendReplacing = useCallback((text, opts = {}, busy = null) => {
    const ownerKey = queueKeyFor(getLocalSession());
    const onAbandon = resendAbandonRef.current;
    resendAbandonRef.current = null;
    const onSent = resendSentRef.current;
    resendSentRef.current = null;
    // r188:调用方交过来的「回退进行中」标记 —— 重发真正发出或放弃时清掉(只清自己接手的那一个)。
    // r188b:标记由调用方作为第三个参数传入(不再在被调用时读窗格上的槽:槽可能已被同会话的另一次回退覆盖)。
    const releaseBusy = () => { if (busy && rollbackBusyRef.current === busy) rollbackBusyRef.current = null; };
    const deadline = Date.now() + 4000;
    const tick = () => {
      if (!paneStillOn(ownerKey)) { releaseBusy(); onAbandon?.(); return; }
      if (Date.now() < deadline && (streamingRef.current || backgroundPidRef.current)) {
        setTimeout(tick, 100);
        return;
      }
      try {
        handleSendRef.current?.(text, { ...opts, forceSend: true });
      } finally { releaseBusy(); }
      onSent?.(); // 与上面推入的气泡同一时刻(同一次渲染)
    };
    setTimeout(tick, 50);
  }, [getLocalSession, paneStillOn]);

  // Auto-reattach: when the backgroundPid poll finds this session has a live
  // CLI proc that nobody's listening to (user navigated away mid-stream),
  // re-open the SSE stream so the live tokens render again in this tab.
  // Without this the user would only see the static "still working in background"
  // banner — exactly what they complained about.
  const reattachedPidRef = useRef(null);
  const paneStreamWatchKey = selectedSession?.sessionId || sessionQueueKey;
  const paneStreamWatchKeyRef = useRef(paneStreamWatchKey);
  paneStreamWatchKeyRef.current = paneStreamWatchKey;
  // r273(修 r270 回归): 只响应同页「其他」窗格的流释放通知,且仅在自身确有 backgroundPid 等待接流时
  // 才触发 attachRetryNonce;绝不可在自身被 takeover 收尾(此时 backgroundPid 仍为 null)时自唤醒
  // effect 把刚落好的 takeover 闩锁冲清成 null,导致多窗口无限互踢。
  useEffect(() => subscribeActivePaneStreams((k, releasedToken) => {
    if (releasedToken === paneStreamTokenRef.current) return;
    if (!backgroundPidRef.current) return;
    if (!k || k === paneStreamWatchKeyRef.current) setAttachRetryNonce((n) => n + 1);
  }), [paneStreamWatchKey]);
  useEffect(() => {
    // 判据全在 utils/reattach.js 的 nextReattachGuard(纯函数,与 reattach 流收尾那个
    // 复位点共用同一套规则,有单测)。要点:backgroundPid 为空【不等于】后台进程没了 ——
    // 本地正在流时 poll 恒写 null(见它的 `!streamingRef.current` 判据),流式期间清掉守卫
    // 会让"刚被别的视图接管"的本视图立刻回连反踢对方,两边 1.5s 一轮互踢不停。
    // 失败计数已按 pid 记(nextAttachTry),pid 变了自然归零,这里不必也不该动它。
    const otherPaneStreaming = hasOtherActivePaneStream(paneStreamWatchKeyRef.current, paneStreamTokenRef.current);
    const { guard, reattach } = nextReattachGuard({
      guard: reattachedPidRef.current, backgroundPid, streaming: streamingRef.current, backgroundTurn, otherPaneStreaming,
    });
    reattachedPidRef.current = guard;
    if (reattach) handleSendRef.current?.(null, { reattachPid: backgroundPid });
    // attachRetryNonce:三振横幅上的「重试」按钮与同页另一窗格释放活跃流时的触发器。pid 不变时
    // setBackgroundPid 被 Object.is 短路,只依赖 backgroundPid 的话 effect 永不重跑。
    // backgroundTurn(r151c):同一进程开了新回合,pid 不变而回合身份变了 → effect 重跑、按回合判要不要接。
  }, [backgroundPid, backgroundTurn, attachRetryNonce]);

  // r317:响应 store.ensureTurnStreamAttached 的即时挂流通知（由打开对应会话的单个窗格 claim 接管，免去 1.5s 轮询空窗）。
  useEffect(() => {
    const onAttachTurnStream = (e) => {
      const detail = e?.detail;
      if (!detail || detail.claimed || !detail.pid || !detail.sessionId) return;
      const curSid = getLocalSession()?.sessionId || null;
      if (curSid !== detail.sessionId || streamingRef.current || !handleSendRef.current) return;
      detail.claimed = true;
      reattachedPidRef.current = null;
      handleSendRef.current?.(null, { reattachPid: String(detail.pid), expectedTurnEpoch: detail.turnEpoch ?? null });
    };
    window.addEventListener('cgui:attach-turn-stream', onAttachTurnStream);
    return () => window.removeEventListener('cgui:attach-turn-stream', onAttachTurnStream);
  }, [getLocalSession]);

  // H 转后台(用户主动):复用切走会话的 detach 路径 —— 只 abort 本端 SSE,进程照常
  // 在服务端跑、jsonl 继续落盘。与切走的区别:留在本会话,所以要 ① 预置 reattachedPidRef
  // 抑制 backgroundPid 轮询发现后的立即 auto-reattach(否则点了等于没点);② 标记
  // backgroundedRef 让被 abort 的 finally 跳过排队消息外发(回合还在跑,外发=双写)。
  // 已流式的半截内容由 AbortError catch 保留成气泡;后续内容经 jsonl 追加/回合完成刷新。
  // 切走再切回会清 reattach 守卫,届时照常续播。
  const handleBackgroundify = useCallback(() => {
    const pid = activeProcRef.current;
    if (!pid) return;
    releasePaneStreamReg();
    reattachedPidRef.current = String(pid);
    backgroundedRef.current = true;
    if (abortRef.current) {
      try { abortRef.current.abort(); } catch {}
      abortRef.current = null;
    }
    activeProcRef.current = null;
    // 记 detach 时刻(与切走会话一致)。截断口径已不再读它,见 detachTsBySidRef 声明处。
    if (selectedSession?.sessionId) detachTsBySidRef.current[selectedSession.sessionId] = Date.now();
    setBackgroundPid(String(pid)); // 立即出「后台工作中」横幅,不等下一轮 poll
  }, [selectedSession?.sessionId]);

  // 停止当前回合的本体:点停止(handleStop)与 r213「初始化期间被要求停止」那一轮认领进程号之后共用这一份。
  // abortLocalStream 为假时只少做一件事 —— 不中止本端流:r213 那一轮随后照常接流,页面才收得到这一轮的初始化事件
  // (拿到会话编号、新会话的草稿转成真会话)与被停止的结果。记已停进程号、置 killedRef、进「停止中」、带身份发停止请求、
  // 记这一轮异常结束都照做。
  const stopCurrentTurn = useCallback((abortLocalStream) => {
    // 记下要停的 pid → poll/reattach 不再把它当「还在后台跑」(它在服务端 60s grace 内
    // 仍 stoppable)。持 SSE 的 activeProc 与不持 SSE 的 background 两条路径都要记。
    const pid = activeProcRef.current || backgroundPid;
    if (pid) stoppedPidsRef.current.add(String(pid));
    killedRef.current = true; // 真杀进程 → finally 收后台化子代理为 stopped
    // r119 点击即时反馈(不依赖服务端回话,INTERFACE R1):①把可能挂着的流式提交先 flush 掉
    // —— 停止状态和新正文同帧出现,不会出现"按钮变了但正文还停在上上帧"的错位;②立刻进入
    // 「停止中」。清掉它只有两处:本轮收尾(见 handleSend 的 finally)与后台分支的停止请求
    // 回话(那条没有本地流、没有 finally 可等)。前台分支【不】在回话时就清,理由见下面注释。
    flushAgentDeltas(); // r148 P4:子代理的增量缓冲同样在停止这一刻落下去
    streamCommitFlushRef.current?.();
    setLiveStatus((prev) => (prev?.kind === 'hook_heartbeat' ? null : prev));
    if (pid) setStopping(true);
    if (abortLocalStream) abortRef.current?.abort();
    // R13:停止请求带上期望身份(owner)。只发【能证明属于这个 pid 的 owner】:本端起流时
    // 记下的(sid 或原始 draftId),或后台 pid 那条路径按本 pane 当前会话的 sid(pid 由
    // poll 按 sessionId 匹配出来的)。宁可退老路径(不带字段)也绝不发可能不符的身份 ——
    // 不符 = 409,停止会静默失效。
    const stopOwner = resolveStopOwner({
      pid,
      recordedPid: activeProcOwnerRef.current?.pid,
      recordedOwner: activeProcOwnerRef.current?.owner,
      backgroundPid,
      currentSessionId: selectedSession?.sessionId,
    });
    const stopInit = () => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(stopOwner ? { owner: stopOwner } : {}),
      signal: AbortSignal.timeout(8000),
    });
    // 条带折叠:由**中断动作自己**落一条"这一轮没正常收尾"的时间窗记录(坑 4 —— 判据不能挂在
    // 会被后续流式事件抹掉的瞬时态上,所以不问 isStreaming/streamingRef,就地写下这一笔)。
    // 不读消息列表:直播回合期间它是陈旧的(整轮不刷历史),"取最后一条 turn"会取到上一轮。
    // 窗口只用两个现成时刻:本轮流开始时刻 → 此刻;上一轮的首条记录必然早于 since,不会误撑开。
    {
      // ⚠️ 停止那一刻 owner 往往还是 draftId(`d<ts>-<n>`,不是 uuid)—— draft 期发的这条流
      // 直到 init 才拿到真 sid,而 init 不回头改 owner。所以按"长得像 uuid"挑,挑不到就不写。
      const _sid = [stopOwner, selectedSession?.sessionId].find(isSessionUuid) || null;
      if (_sid) {
        useStore.getState().markRoundAbnormal(_sid, {
          end: 'aborted', since: streamStartRef.current || Date.now(), until: Date.now(),
        });
      }
    }
    if (activeProcRef.current) {
      // 响应存 ref 供 finally 排除服务端保留的跨回合后台子代理(见 stopKeptRef 注释)。
      // 超时兜底:服务端挂死时 fetch 永不 settle → 挂在它上面的收尾永不跑,会话卡在"工作中"。
      // 超时走 catch → null → 回落全量收尾(原行为)。
      const _stopP = fetch(`/api/chat/${activeProcRef.current}/stop`, stopInit())
        .then((r) => r.json()).catch(() => null);
      stopKeptRef.current = _stopP;
      // 注意(实测踩过):**不**在这里清「停止中」。服务端回话只说明"停止请求受理了",
      // 本轮定稿气泡还在后台挂载(实测 1.5MB 正文 ≈1.6 秒),此刻把按钮翻回"停止"会让
      // 用户看到"点了停止 → 闪一下又变回停止",而且这一闪常常短于一帧、压根画不出来
      // (B1 第 3 轮实测就是这样丢的:反馈延迟算到 1879ms)。本轮真正结束由收尾 finally 负责。
    } else if (backgroundPid) {
      // 停止链路 #2:转后台后无本地流,finally 的 killedRef 收尾路径不存在 → 杀点
      // 就地按 sessionId 收尾本会话 taskManaged 等非终态子代理(进程死了不会再有信号)。
      // draft 会话(未拿到真 sid)用 draft-<hash> 键 —— 判官重要2 后 draft 阶段派出的
      // 子代理条目 sessionId 就是该键,不补会扫不到残留。
      // 收尾挂到 /stop 响应上(晚几毫秒):选择性停止会保留跨回合后台子代理,它们没被停、
      // 进程还活着,标 stopped 就是假终态。请求失败/无字段 → 回落全量收尾(原行为)。
      const _bsid = selectedSession?.sessionId || (selectedSession?.projectHash ? queueKeyFor(selectedSession) : null);
      const _stopP = fetch(`/api/chat/${backgroundPid}/stop`, stopInit())
        .then((r) => r.json()).catch(() => null);
      _stopP.then((d) => finalizeSessionAgents(_bsid, 'stopped', d?.keptToolUseIds));
      // r119:同前台分支 —— 停止请求回话即清「停止中」(幂等,与 finally 互为兜底)。
      _stopP.then(() => setStopping(false));
    }
    // 两种情况都立即清掉本地「后台运行中」标记,不等下一轮 poll(那一轮还会误报)。
    setBackgroundPid(null);
  }, [backgroundPid, selectedSession?.sessionId]);
  // 点停止。r213:这一轮已发出、还没拿到进程号(命令行初始化期间服务端还没回应,也没有后台进程号):没有可停的进程,
  // 记下「这一轮已被要求停止」并立即进入「停止中」;拿到进程号后由发送流程调 stopCurrentTurn(false) 停下
  // (见 handleSend 里 killedRef 重置之后)。只认本窗格当前这一代流、发起后没切过会话的那次发送。
  const handleStop = useCallback(() => {
    // r249-20:发送后正等用户在「信任此工作区？」框里选择(尚无命令行进程在跑):点停止等同取消这次发送并收起信任框。
    // 正在写入信任记录时吞掉这次停止(不关框、不记延迟停止记号,等写入结果);有真实进程时一律走原停止链路。
    const _trust = (!activeProcRef.current && !backgroundPid) ? cancelWorkspaceTrustPrompt() : 'none';
    if (_trust === 'cancelled') { setStopping(false); return; }
    if (_trust === 'busy') return;
    const preStart = preStartStopRef.current;
    if (!activeProcRef.current && !backgroundPid && preStart
      && preStart.token === streamTurnTokenRef.current && preStart.switchCount === paneSwitchCountRef.current) {
      preStart.requested = true;
      setStopping(true);
      return;
    }
    stopCurrentTurn(true);
  }, [backgroundPid, stopCurrentTurn]);
  // r213:handleSend 声明在前,经 ref 调 stopCurrentTurn(写法同下面的 handleStopRef)。
  const stopCurrentTurnRef = useRef(stopCurrentTurn);
  useEffect(() => { stopCurrentTurnRef.current = stopCurrentTurn; }, [stopCurrentTurn]);
  // CQ-15:把 handleStop / backgroundPid 包成 ref,供 ESC 监听读最新值而不必进 effect deps。
  // 原来 ESC effect 依赖 [isStreaming, backgroundPid, handleStop],而 backgroundPid 每 1.5s
  // poll 抖动、handleStop 随之重建 → effect 频繁 cleanup+register,切焦点同帧有「两个 pane
  // 都短暂挂着 listener」的竞态(双击 ESC 误停其它 pane 的根因之一)。
  const handleStopRef = useRef(handleStop);
  useEffect(() => { handleStopRef.current = handleStop; }, [handleStop]);

  // 空闲态双击 Esc 的副作用(判定在 utils/escAction.js,纯函数有单测)。
  // 被 Esc 清掉的输入文本记在这里:壳层没有输入框撤销栈,⌘Z 撤不回受控组件的 setText,
  // 所以"再双击一次 Esc"就是后悔药(和 CLI 一样只清不问,但比 CLI 多给一次找回机会)。
  // 必须带会话身份:SessionDetail 切会话不重挂,裸存字符串会让 A 会话清掉的文字在 B
  // 会话双击 Esc 时填进 B(串扰)。存 { key, text },key 不匹配当没有。
  const escClearedTextRef = useRef({ key: null, text: '' });
  // 时间戳信号:空手双击 Esc → 展开会话头 ⋮ 并自动弹开 Checkpoint 时间线(GUI 侧的 Rewind)。
  const [rewindSignal, setRewindSignal] = useState(0);
  const handleIdleDoubleEsc = useCallback(() => {
    const key = sessionQueueKey;
    // 输入框文本的真实来源:ChatInput 每次变更都持久化到 cgui-draft:<permKey>(permKey 即
    // sessionQueueKey)。直接读它,免得为一个快捷键把 text 状态提到父组件。
    let draft = '';
    try { draft = localStorage.getItem(`cgui-draft:${key}`) || ''; } catch {}
    // 只认本会话清掉的文字;别的会话留下的一律按"没有"处理(落 rewind 分支)。
    const cleared = escClearedTextRef.current?.key === key ? (escClearedTextRef.current.text || '') : '';
    const action = idleEscAction({
      draftText: draft,
      clearedText: cleared,
      hasSession: !!selectedSession?.sessionId,
    });
    if (action === 'clear-input') {
      escClearedTextRef.current = { key, text: draft };
      window.dispatchEvent(new CustomEvent('cgui:composer-clear', { detail: { targetKey: key } }));
      setProviderSwitchNotice({ text: '输入框已清空。再连按两次 Esc 可把刚才的文字放回来。' });
      return;
    }
    if (action === 'restore-input') {
      window.dispatchEvent(new CustomEvent('cgui:composer-fill', { detail: { targetKey: key, text: cleared } }));
      escClearedTextRef.current = { key: null, text: '' };
      return;
    }
    if (action === 'rewind-empty') {
      setProviderSwitchNotice({ text: '本会话还没有发送过消息，没有可回退的检查点。' });
      return;
    }
    setRewindSignal(Date.now());
  }, [sessionQueueKey, selectedSession?.sessionId]);
  const handleIdleDoubleEscRef = useRef(handleIdleDoubleEsc);
  useEffect(() => { handleIdleDoubleEscRef.current = handleIdleDoubleEsc; }, [handleIdleDoubleEsc]);

  // Esc 的会话级语义(对齐 CLI 原生,pty 实测):
  //   生成中          → 单击即中断(原来要 600ms 内双击,是 GUI 自造差异)
  //   空闲 + 有文字   → 双击(800ms 窗)清空输入框
  //   空闲 + 输入框空 → 双击打开 Checkpoint 时间线(GUI 侧的 Rewind)
  // 前提是浮层各自吃掉自己的 Esc(见 E1:斜杠菜单/@面板/取消编辑重发/权限卡都已
  // stopImmediatePropagation),否则"关个菜单"会连带停掉整回合。
  // 刻意 NOT gated on textarea/input focus:回复期间光标就在输入框里,加焦点守卫等于永不生效。
  useEffect(() => {
    // AZ1:分屏下 esc 语义只作用于【焦点窗格】。effect 挂 window 级,每个 pane 各注册一个
    // listener;不加这道守卫则一次 esc 广播到所有 pane → 中断/清空全部会话。
    // 与上方 Cmd+F effect 的 paneIsActive 守卫同构。单屏 activeTabIndex 恒 0,无回归。
    if (!paneIsActive) return;
    // 只在「焦点 pane」注册一次(deps 仅 paneIsActive)。是否有可停的流改为在按键时用 ref
    // 实时判断,不再让 isStreaming/backgroundPid 抖动驱动 effect 反复重注册(CQ-15 竞态根因)。
    let lastEsc = 0;
    // 已经为哪张卡让过行(卡片 id)。让行只给一击:卡片吃下这击就 deny 并消失,下一击
    // 自然落停止分支;若这张卡根本不吃 Esc(如 AskUserQuestion 选择卡)或压根没渲染,
    // 第二击也不再让行,Esc 不会变成哑键。
    let yieldedForId = null;
    const onKey = (e) => {
      // 输入法组字中按 Esc = 取消候选词,不是"停这一回合"。少了这道守卫,中文输入时
      // 撤个候选就把整轮生成停了(判据同 ChatInput.jsx:694;原生 keydown 上 isComposing
      // 在 event 本身,keyCode 229 兜底老 webview)。
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.repeat) return; // ignore held-key repeats
      // 本窗格挂着权限/计划/越界卡时,这一击让给卡片(它的监听同挂 window 冒泡,见
      // PermissionPrompt 顶部注释:捕获相位已被 8 个浮层占着,抢相位会互相误伤)。
      // 焦点在输入框/下拉里时卡片自己会跳过(TEXTAREA/INPUT/SELECT 守卫),那种情况不让行,
      // 否则 Esc 两边都没人接 = 哑键。
      // 判定内核抽在 utils/escAction.js(纯函数,tests/unit/check-esc-action.mjs 锁);
      // 归属口径同 hasPendingInteraction(:3534)。
      const st = useStore.getState();
      const yieldId = escYieldCardId({
        targetTag: e.target, // 传元素本身:只给 tagName 时 contentEditable 永远测不到(富文本焦点+卡片=哑键)
        pendingList: st.pendingPermissions,
        psid: (st.paneSessions && st.paneSessions[tabIndex])?.sessionId || null,
        yieldedForId,
      });
      if (yieldId) { yieldedForId = yieldId; return; }
      const now = e.timeStamp || performance.now();
      const route = escRoute({
        hasStream: !!(streamingRef.current || backgroundPidRef.current),
        lastEscAt: lastEsc,
        now,
      });
      if (route === 'arm') { lastEsc = now; return; } // 空闲首击:什么都不做,等第二击
      lastEsc = 0;
      e.preventDefault();
      // pending 卡片那一击已在上面让行 = 单击只 deny;卡片消失后再按 Esc 才停整轮
      // (/stop 会 dropPendingForSession 连带清残留卡片)。
      if (route === 'stop') handleStopRef.current?.();
      else handleIdleDoubleEscRef.current?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paneIsActive, tabIndex]);

  // ── 引导消息入流(设计丙 = Desktop 形态)────────────────────────────────
  // server 明确 accepted 的条目在流内画临时用户气泡；JSONL UUID 命中后交还历史，
  // 未命中则转 needs-review 并回到队列面板，不做文本签名推断。
  // "⚡ 并入" — 把队列里第一条还没注入过的消息推进正在跑的回合(设计乙)。
  // 旧实现是 abort 本端 SSE + POST /stop + 当成新消息重发(= interrupt 重来),在
  // backgroundPid 态与 connecting 窗口下三个动作全落空、队首弹出又被入队门塞回队尾 =
  // 用户看到的"点了没反应"(Bug1)。现在不碰停止链路:只做 steer 注入。
  // 注入成功后消息【留在队列区】换成"已并入"状态,不出队、不画气泡:
  //   · 它已送达 CLI,drain 再发就是双发(shiftMessage 跳过已注入条目,那条是红线);
  //   · 对话流里它由回合结束后的 jsonl 重排给出真实位置(用户实测确认终态正确);
  //   · r223:命令行开始处理后由 queue-lifecycle 推送移出,不再在回合收尾按会话记录对账。
  const handleAccelerate = useCallback(async () => {
    // queueKey 与流收尾 drain 同口径(F1):入队侧(enqueueMessage)用的也是这个 pane key。
    const sel = getLocalSession();
    const queueKey = queueKeyFor(sel);
    const q = useStore.getState().messageQueue[queueKey] || [];
    // 第一条【用户可见且没注入过】的消息(隐藏项=计划续跑等系统消息,不给引导入口)。
    const idx = firstSteerableIndex(q);
    if (idx < 0) return;
    // r223(接口 3.9.4):队首已交给命令行(queued)→ 接口 3.3 改为并入;本地待发 → 走 Cmd/Ctrl+Enter 同一条路径(/api/chat/steer)。
    await steerQueueItem(queueKey, q[idx].queueId);
  }, [getLocalSession, steerQueueItem]);

  // 防同帧双气泡:jsonl 一旦把它写成历史(reader 合成的消息带 uuid/steerUuid),本地就不画。
  // 出队与历史刷新是同一次回合收尾,以 persisted 为准才能无缝交接、不闪双。
  const persistedSteerIds = useMemo(() => persistedSteerKeys(finalizedMessages), [finalizedMessages]);
  const refreshQueueEvidence = useCallback(async (queueId) => {
    const before = getLocalSession();
    if (!before?.sessionId || !before?.projectHash) return { matched: false, current: false, refreshed: false };
    const refreshed = await fetchMessagesForTab(before.sessionId, before.projectHash, { silent: true });
    const after = getLocalSession();
    const current = after?.sessionId === before.sessionId && after?.projectHash === before.projectHash;
    const persisted = current ? getLocalMessages() : []; // r146 R5:await 之后按窗格当前位置读
    const keys = persistedSteerKeys(persisted);
    const item = (useStore.getState().messageQueue[sessionQueueKey] || []).find((entry) => entry?.queueId === queueId);
    // 第二批第 26 条:比对它交付过的全部编号(旧版并入编号、当前交付编号与 prev、去掉 delivery 时记下的旧编号)。
    const matched = reviewEvidenceUuids(item).some((id) => keys.has(id));
    // r223:对账函数已删(PLAN 1.4 第 2 条):命中 = 这条复核条目其实已经送达,直接移出;没命中原样留着,由用户决定。
    if (matched) useStore.getState().removeFromQueueById(sessionQueueKey, queueId);
    return { matched, current, refreshed };
  }, [fetchMessagesForTab, getLocalSession, getLocalMessages, sessionQueueKey, tabIndex]);
  // r308:渲染期先按会话键变化同步清旧会话缓存(避免切会话后 Render 先写新会话、Commit 后 useEffect 再清空的倒挂),
  // 再同步缓存当前会话队列中全部已交付条目(含 sending/withdrawing/queued/steering 及其 delivery.prev),
  // 确保 WS queue-lifecycle(started, absorbed) 快于 HTTP 返回或 useEffect 到达时仍能 100% 命中原文与附件。
  const steerCacheKeyRef = useRef(sessionQueueKey);
  if (steerCacheKeyRef.current !== sessionQueueKey) {
    steerCacheKeyRef.current = sessionQueueKey;
    steerItemCacheRef.current.clear();
  }
  for (const m of messageQueue) {
    if (!isDelivered(m)) continue;
    const ids = [m.delivery.uuid, ...(Array.isArray(m.delivery.prev) ? m.delivery.prev : [])];
    for (const id of ids) {
      if (typeof id !== 'string' || !id) continue;
      const prev = steerItemCacheRef.current.get(id.toLowerCase());
      rememberSteerCache(id, {
        ...m,
        steerId: id,
        steeredAt: prev?.steeredAt ?? m.delivery.at ?? m.queuedAt,
      });
    }
  }
  // r223:并入气泡改由已交给命令行、正等模型读到的 steering 条目画(Cmd/Ctrl+Enter、⚡ 被命令行收下后);并入编号即交付编号,
  // 映射成气泡与回退共用的 { steerId, steeredAt } 形态(renderSteerBubble、seenUuidsFrom、withdrawUuidsFrom 照旧读这两项)。
  const liveSteerItems = useMemo(
    () => messageQueue
      .filter((m) => isDelivered(m) && m.delivery.state === 'steering' && !persistedSteerIds.has(m.delivery.uuid))
      .map((m) => ({ ...m, steerId: m.delivery.uuid, steeredAt: m.delivery.at })),
    [messageQueue, persistedSteerIds]);
  // r217(接口 3.2):停回合的 withdrawUuids 要带上这类并入气泡的并入编号;回退各入口在调用时读最新的一份。
  const liveSteerItemsRef = useRef([]);
  useEffect(() => { liveSteerItemsRef.current = liveSteerItems; }, [liveSteerItems]);
  // r308:直播截断期间从 messages 抽出被 visibleMessages 截断的本回合已落盘 steered 消息,
  // 与本回合已吸收记忆(absorbedSteers,仅本窗格活跃流期间纳入)及待吸收队列(liveSteerItems)去重合并后交给下方切流渲染;
  // 回退用的 withdrawUuids 保持只用 liveSteerItemsRef(队列中未开始处理的条目),seenUuids 用 renderLiveSteerItemsRef(已显示并入)。
  const cutoffSteeredItems = useMemo(() => {
    if (!streamHistCutoff || streamOwnerKey !== sessionQueueKey) return EMPTY_ARRAY;
    const items = extractCutoffSteeredItems(messages, streamHistCutoff);
    return items.length ? items : EMPTY_ARRAY;
  }, [messages, streamHistCutoff, streamOwnerKey, sessionQueueKey]);
  const renderLiveSteerItems = useMemo(() => {
    const merged = mergeLiveSteerItems({
      cutoffSteered: cutoffSteeredItems,
      absorbedSteers: (isStreaming && streamOwnerKey === sessionQueueKey) ? absorbedSteers : EMPTY_ARRAY,
      queueSteers: liveSteerItems,
      persistedSteerIds,
    });
    return merged.length ? merged : EMPTY_ARRAY;
  }, [cutoffSteeredItems, isStreaming, absorbedSteers, streamOwnerKey, sessionQueueKey, liveSteerItems, persistedSteerIds]);
  const renderLiveSteerItemsRef = useRef(EMPTY_ARRAY);
  renderLiveSteerItemsRef.current = renderLiveSteerItems;
  // 把流式块按切口切段:[段1, 引导气泡, 段2, …]。没有待画的引导条目时返回 null,
  // 渲染走原来的单气泡路径(零结构变化)。
  const liveSteerSegments = useMemo(() => {
    if (!renderLiveSteerItems.length) return null;
    const anchors = steerAnchorRef.current;
    const cuts = renderLiveSteerItems
      .map((item) => {
        const sid = typeof item.steerId === 'string' ? item.steerId : '';
        const lower = sid.toLowerCase();
        const anchor = sid
          ? (Object.hasOwn(anchors, sid) ? anchors[sid] : (Object.hasOwn(anchors, lower) ? anchors[lower] : undefined))
          : undefined;
        return { item, at: Math.min(Number.isInteger(anchor) ? anchor : streamingBlocks.length, streamingBlocks.length) };
      })
      .sort((a, b) => a.at - b.at);
    const segs = [];
    let from = 0;
    for (const c of cuts) {
      const at = Math.max(from, c.at);
      segs.push({ blocks: streamingBlocks.slice(from, at), steer: c.item });
      from = at;
    }
    segs.push({ blocks: streamingBlocks.slice(from), steer: null });
    return segs;
  }, [renderLiveSteerItems, streamingBlocks]);
  // 条带:⚡并入切段时整轮被渲成 N 个 TurnBubble,头行只画在首段 —— 而摘要的 M/尾句
  // 若只按首段自己的 blocks 算,切口在途时这张摘要是残的(少算后面几段的过程块)。
  // 所以按**整轮**算好,经 StripRoundContext 注入首段(见下面 .map 里的 Provider)。
  const liveSteerSummary = useMemo(
    () => (liveSteerSegments ? stripSummary(liveSteerSegments.flatMap((s) => s.blocks), null) : null),
    [liveSteerSegments]);
  // 流式回复气泡这一刻在不在画(判据与原来 JSX 内联的那串逐字相同,只是提出来复用):
  // 它为真才有块可切;为假(后台态/切回重放/首字未到)时引导气泡走流末兜底,不能凭空消失。
  const liveTurnVisible = liveVisible && isStreaming && !reattachStream
    && !!(streamingText || streamingThinking || streamingToolCalls.length > 0
      || streamingBlocks.some((b) => (b?.content?.length > 0) || b?.toolCall));
  // R36:并入消息的回退。落盘前它只有 steerId(提交时的 uuid),磁盘上那条记录的
  // uuid 是 CLI 自己的、steerId 只出现在 attachment{queued_command}.source_uuid ——
  // 直接把它交给 handleRollback 会两处列表都查不到而静默 return(点了没反应)。
  // 所以先按 steerId 拉一次历史找落盘孪生(形态 A 按 steerUuid 命中;形态 B 是真
  // user 行、uuid 就是 steerId),再走与普通人工消息完全同一条回退链路;CLI 还没
  // 写出记录时如实告知,不画一个点了什么都不发生的入口。
  const resolveSteerAnchor = useCallback(async (steerId) => {
    const sel = getLocalSession();
    if (!sel?.sessionId || !sel?.projectHash || !steerId) return null;
    try { await fetchMessagesForTab(sel.sessionId, sel.projectHash, { silent: true }); } catch { return null; }
    const want = String(steerId).toLowerCase();
    return getLocalMessages().find((m) => m?.type === 'user'
      && (String(m.uuid || '').toLowerCase() === want || String(m.steerUuid || '').toLowerCase() === want)) || null;
  }, [fetchMessagesForTab, getLocalMessages, getLocalSession]);

  // r217(接口 3.2):读历史里已有它 → 照旧按落盘记录回退。还没有(还在命令行队列里)→ 同样按 ①–⑤ 回退这条气泡本身,锚点
  // 为并入编号(气泡的 uuid):预览为 absent,提交走「本来就不在」由账本撤回;命令行已开始处理时提交回 SESSION_CHANGED,
  // 重试器重新预览后按 fold 回退那一轮。成功后的善后(排队里这条并入条目去掉)在 handleRollback 里按 steered 做。
  const handleSteerRollback = useCallback(async (msg, opts) => {
    const anchor = await resolveSteerAnchor(msg?.uuid);
    if (!anchor) {
      handleRollbackRef.current?.(msg, opts);
      return;
    }
    handleRollbackRef.current?.(anchor, opts);
  }, [resolveSteerAnchor]);

  // 引导气泡的统一渲染:带"已并入"小标;回退先解析落盘锚点(见 handleSteerRollback),分叉不开。
  const renderSteerBubble = (item) => (
    <MessageBubble key={item.steerId} message={{
      role: 'user', type: 'user', uuid: item.steerId, text: item.text, steered: true,
      timestamp: item.steeredAt ? new Date(item.steeredAt).toISOString() : undefined,
      // R07:并入气泡必须与普通发送完全同形 —— meta(附件+displayText)在入队时就存在
      // 队列条目的 opts 里,漏传就是"并入带图消息时图片/说明当场不显示"(用户实报)。
      attachments: item.opts?.meta?.attachments,
      displayText: item.opts?.meta?.displayText,
    }} onRollback={handleSteerRollback} />
  );

  // Reset per-session UI state when the selectedSession object changes.
  // KEY DIFFERENCE FROM PREVIOUS IMPL: depend on the selectedSession reference,
  // not just sessionId. Otherwise: draft1 (sessionId=null) → real → click 新建 →
  // draft2 (sessionId=null) leaves sessionId unchanged, useEffect doesn't fire,
  // and the old chatMessages bleed into the new draft.
  //
  // The exception is the "draft promotion" — when the same draft acquires a
  // real sessionId mid-stream via the system/init event. We don't want to wipe
  // the user's just-sent message in that case.
  const prevSessionRef = useRef(selectedSession);
  // r246 新1:/clear 轮换在 init 到达时把窗格换成新编号(见 init 处理里的 resetIsOrigin 分支),换绑前写这个一次性标记
  // { from: 旧编号, to: 新编号, projectHash }。下面的 effect 只在新旧编号与工作区和它完全一致时按「不是切换」处理并消费它。
  // 不用「流归属等于新会话」做通用判据:切走时 detach 不改流归属 ref,A→B→A 会被误判成跟随本流而跳过清理。
  const clearRebindRef = useRef(null);
  // #4:{ [sessionId]: detach时刻 }。原用途是 reattach 的历史截断口径,现已废弃(turn 粒度
  // 时间戳让它恒失效,见 utils/reattach.js)——保留写入点,不再有读取点。
  const detachTsBySidRef = useRef({});
  useEffect(() => {
    const prev = prevSessionRef.current;
    const curr = selectedSession;
    if (prev !== curr) {
      const isPromotion =
        prev && curr &&
        !prev.sessionId && curr.sessionId &&
        prev.projectHash === curr.projectHash;
      // r246 新1:/clear 换编号 —— 同一条流,不是切换:不断流、不清本地条目、不计离开次数。标记只放过紧接着的这一次,
      // 对不上(期间又换了会话)也消费掉,按普通切换处理。
      const rebind = clearRebindRef.current;
      if (rebind) clearRebindRef.current = null;
      if (rebind && prev && curr && prev.sessionId
        && prev.sessionId === rebind.from && curr.sessionId === rebind.to
        && prev.projectHash === rebind.projectHash && curr.projectHash === rebind.projectHash) {
        prevSessionRef.current = curr;
        return;
      }
      if (!isPromotion) {
        // Detach (NOT kill) any in-flight stream. Aborting the client-side
        // fetch closes our SSE connection — the server now keeps the CLI
        // process running and the jsonl on disk continues to grow. When the
        // user navigates back to the original session, fetchMessages reads
        // whatever has been persisted so far. This trades live-streaming
        // continuity for the user's actual ask: "don't kill my reply just
        // because I clicked elsewhere."
        // Do NOT POST /api/chat/:pid/stop here — that would kill the proc.
        // Just forget the ref so we don't accidentally stop it later.
        const leavingOwnerKey = streamOwnerKeyRef.current; // r118:下面的用户气泡暂存要用(detach 不碰这个 ref)
        detachStream();
        paneSwitchCountRef.current += 1; // r177:离开过当前会话(草稿升级不算),在飞的最初那次发送据此让位
        // #4:记录本会话 detach 时刻(按 sessionId 键,不跨会话共享)。切回后 reattach 用它做
        // sinceTs 截断,只藏"detach 之后落盘、且会被 earlyLines 重放"的内容;detach 之前已产出
        // 的助手回复(在 jsonl、不在 earlyLines 回放里)照常从历史显示,不再凭空消失。
        if (prev?.sessionId) detachTsBySidRef.current[prev.sessionId] = Date.now();
        updateStreaming(false);
        // 保留旁问气泡(本地注记,ownerKey 门控):切会话不清 btw,使浮窗线程"切走隐藏、切回还在"。
        // 非 btw(turn/error/interrupted 半截回复)照旧清空——它们无 ownerKey 隔离,留着会串进新会话。
        // btw 由 visibleChat 的 ownerKey===sessionQueueKey 过滤,永不在别的会话渲染,留着安全。
        // r118:但**用户自己刚发出的乐观气泡**不能跟着丢 —— 会话进程还没开始处理时它还没写进
        // jsonl(用户机器 MCP 多,这个窗口十几秒),丢了就是"切走再切回,刚发的消息消失十几秒"
        // (用户实报)。按切走那个会话的键暂存(不渲染、跨会话不可见),切回时对账历史再补回。
        const leavingKey = queueKeyFor(prev);
        const leavingBubbles = pickStashableUserBubbles(chatMessagesRef.current, {
          ownerKey: leavingKey, streamOwnerKey: leavingOwnerKey,
        });
        if (leavingBubbles.length) stashUserBubbles(leavingKey, leavingBubbles);
        // r246(A4):本地提示(❌ 报错块、⏳ 启动超时、⚠️ 空回复、花费上限、静默超时、✅ 完成提示)没有历史孪生,下一行清掉之后
        // 切回就再也看不到 —— 同样按切走那个会话的键暂存,切回时由下面紧跟的 effect 补回。
        const leavingNotices = chatMessagesRef.current.filter((m) => isLocalNotice(m)
          && localEntryVisible({ ownerKey: m.ownerKey, streamOwnerKey: leavingOwnerKey, sessionQueueKey: leavingKey }));
        if (leavingNotices.length) stashLocalNotices(leavingKey, leavingNotices);
        setChatMessages((prev) => prev.filter((m) => m.type === 'btw'));
        setStreamingText('');
        setStreamingThinking('');
        setStreamingToolCalls([]);
        setStreamToolResultIds(EMPTY_ARRAY);
        setStreamingBlocks([]);
        setAbsorbedSteers(EMPTY_ARRAY);
        // R13:上一条流的连接状态/运行身份都属于刚切走的那个 owner,不能挂在新会话上。
        setStreamConnNotice(null);
        setStreamRunId(null);
        // r140(hunk16):liveChatPid 是刚才那条流的"可停止"身份。步骤③ 只挡 POST 窗口里的切走,
        // 这一句补上"流已 attach 之后才切走"的窗口 —— 不清的话 B 的 ⚡ 会拿 A 的 pid 误报可点。
        setLiveChatPid(null);
        // Clear reattach guard so navigating back to a session with the same
        // backgroundPid triggers a fresh reattach attempt.
        reattachedPidRef.current = null;
      }
      prevSessionRef.current = curr;
    }
  }, [selectedSession]);

  // r246(A4):切回本会话后,把切走时暂存的本地提示补回对话末尾(判据见 localNotice.js restorableLocalNotices:历史里已有
  // 晚于提示时刻的提问就不补)。必须定义在上面切会话 effect 之后:同一次提交里 effect 按定义顺序执行,那边先清、这边后补,
  // 补回不会被同一次切换清掉。
  // 本会话的历史读到之前先不判:切回后、历史读回之前窗格里还是上一个会话的历史,messagesOwned 为假,messages 是占位的空数组;
  // 空数组里没有提问,判据会一律放行 —— 切走期间别处(另一窗格、别的窗口)推进的新一轮还没读到,旧提示就补在新一轮之后,
  // 读到之后也不会撤。所以等 messagesOwned 变真(messages 随之换成本会话历史)再按判据判。暂存只在发新一轮、/clear、回退裁剪
  // 时清,这里只读不清,判定之前不会丢;之后 messages 每变一次再判一次,按 uuid 与当前列表去重,不会补两遍。
  // ownerKey 钉成本会话键:渲染层既有门控(localEntryVisible)保证它不出现在别的会话,且不依赖流归属。
  useEffect(() => {
    if (!sessionQueueKey || !messagesOwned) return; // 本会话历史还没读到:先不判(见上)
    const stashed = stashedLocalNotices(sessionQueueKey);
    if (!stashed.length) return;
    setChatMessages((prev) => {
      const add = restorableLocalNotices(stashed, messages, prev).map((m) => ({ ...m, ownerKey: sessionQueueKey }));
      return add.length ? [...prev, ...add] : prev;
    });
  }, [messages, messagesOwned, sessionQueueKey]);

  // r190:新会话首页的第一条消息在草稿挂上窗格时立即发出。首页 submit 只是把它存进草稿的待发
  // 队列再换窗格;原来真正发出要等后台状态轮询(上面 subscribeAgentsActive 那段)返回 + 50ms
  // 定时器。这之间切走,定时器复查不在本会话就把消息留在队列里 —— 而草稿没有侧栏入口、回不来,
  // 队列再没人排空,要到下次启动才变成「未发出的排队消息」。所以首发不能依赖轮询。
  // 必须声明在给 handleSendRef 赋值的副作用之后:同一次提交里它先跑,这里拿到的是本次渲染
  // (草稿)的发送函数。
  // 还必须声明在上面处理会话切换的副作用([selectedSession])之后:换上草稿的那次提交里,那个
  // 副作用把它当一次会话切换 —— 断开上一条流、清本地消息与流式状态、切换计数加一。首发若排在
  // 它前面,刚起的流状态和用户气泡会被清掉,切换计数又在发送之后变了,发送请求返回后的让位判断
  // 认为窗格离开过本会话、不连流,第一轮回复就不实时显示。排在它后面,切换的清理先做完再发。
  // 取出与调用在同一段同步代码里完成,不设定时器、不等请求;轮询排空保持原样当兜底,两边共用
  // shiftMessage,同一条只会被取出一次。
  // 判据口径与轮询排空一致:本地流、后台进程、流在收尾、回退等待任一成立都不发。
  const homeFirstDraftId = selectedSession?.draftId;
  useEffect(() => {
    if (!homeFirstDraftId) return;
    const paneSession = getLocalSession();
    if (paneSession?.draftId !== homeFirstDraftId) return;
    const draftKey = queueKeyFor(paneSession);
    const head = (useStore.getState().messageQueue[draftKey] || [])[0];
    const sendNow = shouldSendHomeFirstNow({
      session: paneSession,
      head,
      streaming: streamingRef.current,
      backgroundPid: backgroundPidRef.current,
      finalizing: finalizeInFlightRef.current > 0,
      rollbackBusy: rollbackBusyFor(rollbackBusyRef.current, draftKey),
    });
    if (!sendNow) return;
    const q = useStore.getState().shiftMessage(draftKey);
    if (q?.text || isAutoContinueItem(q)) handleSendRef.current?.(q.text ?? '', q.opts || {});
  }, [homeFirstDraftId]);

  // r211:回滚类操作动磁盘之前,停下本窗格在跑的回合并等它停稳(r188 修法 A,原写在 handleRollback 里)。
  // handleRollback(消息回退菜单)与 restoreCheckpoint(「Checkpoint 时间线」回到快照)共用这一份:
  //   · pid:发起方在本窗格仍显示该会话时取的进程号(activeProcRef || backgroundPidRef,前台流或转后台);
  //     等待之后不再读窗格 ref。没有进程号时不发停止请求、不挂提示。
  //   · ownerKey:发起回退的会话键,「正在停止」提示挂在它名下;sessionId 用来认回合身份(与 handleStop 同一个 resolveStopOwner)。
  // 中止本地流、记进「已停进程」、清后台标记,有进程号时发带身份的硬停并等回话(最多 5 秒,更晚由裁剪的重试接着等)。
  // Bug8 原注释要点仍成立:被杀 pid 必须记进 stoppedPidsRef(否则轮询把刚杀的进程当「后台还在跑」);
  // backgroundPidRef 同步清(state 有一帧延迟);转后台形态也要真发停止。
  // r217(接口 3.2、3.4):停回合请求另带 withdrawUuids(目标及其后本页面发出、还没写进记录的气泡编号)与 cancelQueued
  // (预览的目标已写进记录时为 true);调用方在预览通过之后、窗格仍是该会话时才调这里。
  const stopTurnForRollback = useCallback(async ({ pid, ownerKey, sessionId, withdrawUuids = null, cancelQueued = false }) => {
    const owner = pid ? resolveStopOwner({
      pid,
      recordedPid: activeProcOwnerRef.current?.pid,
      recordedOwner: activeProcOwnerRef.current?.owner,
      backgroundPid: backgroundPidRef.current,
      currentSessionId: sessionId,
    }) : null;
    killedRef.current = true; // 回退 = 停当前回合 → finally 收后台化子代理;被中止的半截照常进留存表
    if (abortRef.current) { try { abortRef.current.abort(); } catch {} }
    if (pid) stoppedPidsRef.current.add(String(pid));
    activeProcRef.current = null;
    setBackgroundPid(null);
    backgroundPidRef.current = null; // state 要下一帧才同步,先同步清
    if (pid) {
      setProviderSwitchNotice({ text: ROLLBACK_STOPPING_NOTICE, ttlMs: ROLLBACK_STOPPING_NOTICE_MS, ownerKey });
      await stopTurnAndWait({ pid, owner, withdrawUuids, cancelQueued });
    }
  }, []);

  // Roll back a user message. Modes:
  //   'message' — trim on-disk jsonl + trim UI only. Files stay untouched.
  //   'both'    — restore files (r228: the CLI's own file backups, files first) + trim jsonl + auto re-send original text.
  //   'edit'    — fill the composer only; the destructive part runs at send time as 'both' with resendText (r228: confirm there).
  //   'files'   — r228: restore files only (the CLI's own file backups); conversation untouched.
  //
  // We MUST trim the on-disk jsonl too. Claude CLI resumes a session by
  // reading the jsonl; without trimming it, the next prompt sees the rolled-
  // back AI reply as still-valid history, which defeats the whole rollback.
  //
  // Declared BEFORE the early returns below to keep hook order stable across
  // renders (React #310).
  const handleRollback = useCallback(async (msg, { mode, resendText = null, softFiles = false } = {}) => {
    const sel = getLocalSession();
    const proj = useStore.getState().selectedProject;
    // r146 R3:回退 / 重发链路里有好几个等待点(文件预演与确认、还原文件、裁剪会话、拉历史、等停止落地),
    // 每个等待点之后先确认本窗格仍是发起回退的会话;中途切走 → 后续的窗格动作(停流、裁界面、
    // 写窗格历史、重发)一律放弃 —— 原来没有这道复查:A 裁剪后的历史以 B 的名义写进窗格,原文被
    // 重发进 B 的会话文件,B 在跑的回合还会被强停。磁盘已经裁剪了才发现切走的,把原文留回 A 的
    // 输入框草稿(草稿为空时),回到 A 能看到、自己决定发不发。
    let rbKey = queueKeyFor(sel);
    const stillHere = () => paneStillOn(rbKey);
    // r146b:磁盘侧(还原文件 → 裁剪)只动本会话自己的文件与会话记录、与窗格无关,一旦开始就做完,
    // 中途切走也不停在"文件已回退、历史没裁"的半截;只在做完之后才判断窗格动作做不做。
    // 开始那一刻本会话在跑的进程记下来(窗格级 ref 切走后就属于别的会话了),切走时按它停。
    const startPid = activeProcRef.current || backgroundPidRef.current;
    // r188:回滚类操作删留存副本的截断点 = 被回退那条消息的时间戳(取不到为 NaN → 整表删)。
    const rbCutTs = cutTsOf(msg?.timestamp);
    // 磁盘侧的提示:仍在本会话 → 立刻显示;已切走 → 攒着,随留给本会话的提示一起给出(不挂到别的会话上)。
    const diskNotes = [];
    const noteHere = (text) => { if (stillHere()) setProviderSwitchNotice({ text }); else diskNotes.push(text); };
    // r146b:本来要重发的内容 —— 编辑后重发(resendText 是对象)取改后的文字与附件;其余取原消息的
    // 完整 outbound(含 @path 附件引用)。中途切走时留给本会话的就是它,不是改前原文。
    const pendingResend = () => {
      if (resendText && typeof resendText === 'object') return { prompt: resendText.prompt || '', meta: resendText.options?.meta || null };
      if (typeof resendText === 'string' && resendText) return { prompt: resendText, meta: null };
      const p = resendPayloadForMessage(msg);
      return { prompt: p?.prompt || '', meta: p?.meta || null };
    };
    // r146b/r146c:窗格切走、重发放弃时,把本来要重发的内容留给本会话,并留一条按实际结果措辞的提示。
    // 三个放弃点共用(裁剪期间 / 拉历史期间 / 等停止落地期间切走),不再有直接 return 丢内容的出口。
    //   · trimOk:会话记录裁剪是否成功 —— 失败时不说"已回退"(原来两句话自相矛盾);
    //   · wiped:会话已被裁空(或窗格已转成没有任何窗格承载的 draft)—— 侧栏不再列出它、回不去,内容进
    //     首页「未发出的消息」,提示挂在用户此刻所在的窗格上(带该窗格的会话键,换会话即隐藏);
    //   · 否则内容进本会话输入框草稿(已有草稿就追加在后面,整串 / 结尾相同才算已在),提示按会话键留言,
    //     回到本会话时显示。本会话若正显示在别的窗格,两件事立刻生效(事件)。
    // 把本来要重发的内容放进本会话输入框草稿(已有草稿就追加在后面,整串 / 结尾相同才算已在),返回按结果措辞的
    // 一句说明。leaveForOwner 与 r188 的「裁剪最终失败、不重发」共用。
    const placeBackForOwner = () => {
      const { prompt: left } = pendingResend();
      let outcome = 'none';
      if (left && rbKey) {
        try {
          const dk = `cgui-draft:${rbKey}`;
          const merged = mergeDraftText(localStorage.getItem(dk) || '', left);
          outcome = merged.outcome;
          localStorage.setItem(dk, merged.next);
          window.dispatchEvent(new CustomEvent('cgui:composer-fill', { detail: { text: merged.next, targetKey: rbKey } }));
        } catch { outcome = 'failed'; }
      }
      return {
        placed: '要重发的内容已放回输入框，确认后再发送。',
        appended: '要重发的内容已追加到输入框原有内容之后，确认后再发送。',
        same: '要重发的内容已在输入框里，确认后再发送。',
        failed: `要重发的内容没能放回输入框（本地存储写入失败），原文：${left.slice(0, 200)}${left.length > 200 ? '…' : ''}`,
      }[outcome] || '';
    };
    const leaveForOwner = ({ notes = [], trimOk = true, trimReason = '', wiped = false } = {}) => {
      const { prompt: left, meta: leftMeta } = pendingResend();
      if (wiped) {
        const saved = !!left && !!sel?.projectHash && useStore.getState().addOrphanDraftMessage(
          orphanKeyFor(sel.projectHash), sel.projectHash,
          { queueId: createQueueId('rollback'), text: left, queuedAt: Date.now(), opts: leftMeta ? { meta: attachmentMetaForPersistence(leftMeta) } : {} },
        );
        const where = !left ? ''
          : saved ? '要重发的内容已放到首页「未发出的消息」里，可在那里填回输入框。'
            : `要重发的内容没能保存（本地存储写入失败），原文：${left.slice(0, 200)}${left.length > 200 ? '…' : ''}`;
        showNoticeHere(['另一个会话的回退已完成：会话记录已清空，原定的重发没有发出。', where, ...notes].join(''));
        return;
      }
      const where = placeBackForOwner();
      leaveSessionNotice(rbKey, [
        trimOk ? '回退过程中切换了会话：会话记录已回退，原定的重发没有发出。'
          : '回退过程中切换了会话：会话记录裁剪失败（磁盘历史未改动），原定的重发没有发出。',
        trimOk ? '' : trimReason, // r205:裁剪失败的原因,接在第一句之后
        where,
        ...notes,
      ].filter(Boolean).join(''));
      window.dispatchEvent(new CustomEvent('cgui:session-notice', { detail: { key: rbKey } }));
    };
    // r188b:重入守卫。本会话已有一次回退在进行(等停止落地的几秒里)时,再来的回滚类操作一律不执行:不挂标记、
    // 不停流、不碰窗格状态,也排在各分支的确认框与等待点之前,只给一条带本会话键的提示。只回填输入框的
    // 「编辑后重发」(edit 且没带要发出的新内容)不动任何东西,不拦;带着新内容的发出被拦时(输入框此刻已清空),
    // 把新内容放回本会话输入框,不恢复待回退状态;其余被拦的操作不往输入框放任何东西。
    if (rollbackBusyFor(rollbackBusyRef.current, rbKey) && !(mode === 'edit' && !resendText)) {
      const where = resendText ? placeBackForOwner() : '';
      setProviderSwitchNotice({ text: [ROLLBACK_BUSY_NOTICE, where].filter(Boolean).join(''), ownerKey: rbKey });
      return;
    }
    // 会话优先于全局项目:setSelectedProject 支持"浏览别的项目、右侧会话不动",
    // 且 worktree 会话的 projectPath 与主项目不同。取全局项目会把 A 会话的快照写进
    // B 目录、trim 用错 hash(对齐 handleSend/FileReviewPanel 的会话优先口径)。
    const cwd = sel?.projectPath || proj?.path;
    const projectHash = sel?.projectHash || proj?.hash;
    let idxInChat = chatMessages.findIndex((m) => m.uuid === msg.uuid);
    let idxInStore = messages.findIndex((m) => m.uuid === msg.uuid);
    // uuid 失配兜底:流式期间点"重新编辑"拿到的是 chat-user-<ts> 临时气泡,回合
    // finalize 后 chatMessages 被清、历史换成 CLI uuid → 两处 findIndex 均 -1 →
    // 原来直接 return 把用户已改的文本吞掉(输入框已清)。
    // r216:按消息编号回落匹配 —— 命令行把它写成了提问行的 uuid(历史里 uuid === messageUuid),本地气泡也带着它。
    // 原来按页面时间与会话记录时间逐字相等匹配,两边是两台设备的时钟,几乎对不上。
    if (idxInChat === -1 && idxInStore === -1 && msg.messageUuid) {
      idxInStore = messages.findIndex((m) => m.uuid === msg.messageUuid);
      idxInChat = chatMessages.findIndex((m) => m.messageUuid === msg.messageUuid);
    }
    // r228(接口 3.1.2–3.1.4):文件还原走命令行自己的备份(utils/fileRewindFlow.js),这里只给它注入弹框与提示。
    //   rbRunning:确认框弹出那一刻本窗格这个会话是否有回合在跑(取法同 startPid;切走了按不在跑算)。
    //   fileNotice:文件这一步的结果句 —— 仍在本会话就显示在本窗格;已切走按会话键留言,回到本会话时显示(同 leaveForOwner)。
    //   重做整轮(softFiles)原来就不为文件弹框:确认框按「确认」处理(silent),预演失败也不弹提示框(见下方文件流程)。
    const rbRunning = () => !!(stillHere() && (activeProcRef.current || backgroundPidRef.current));
    const fileNotice = (text) => {
      if (stillHere()) { setProviderSwitchNotice({ text, ownerKey: rbKey }); return; }
      leaveSessionNotice(rbKey, text);
      window.dispatchEvent(new CustomEvent('cgui:session-notice', { detail: { key: rbKey } }));
    };
    const rbFileUi = {
      confirm: (message, opts = {}) => confirmDialog(message, { danger: true, ...opts }),
      alert: (message) => (softFiles ? Promise.resolve() : confirmDialog(message)),
      notify: fileNotice,
    };
    // r228(接口 3.1.2):编辑后重发在点发送时才弹确认框;取消(或文件这一步没让对话回退)= 不回退、不发送,输入框恢复成
    // 编辑后的内容(含附件),待回退目标照旧挂着,再点发送还走这里。窗格已切走时按「放回输入框草稿」留给本会话。
    const restoreEditComposer = () => {
      if (!stillHere()) { placeBackForOwner(); return; }
      const meta = resendText?.options?.meta;
      const atts = Array.isArray(meta?.attachments) && meta.attachments.length ? meta.attachments : null;
      const rawText = atts ? (meta.displayText || '') : (resendText?.prompt || '');
      const unpacked = unpackMessageForComposerEdit({ text: rawText, attachments: atts || [], role: 'user' });
      window.dispatchEvent(new CustomEvent('cgui:composer-fill', {
        detail: {
          text: unpacked.cleanText,
          targetKey: rbKey,
          editMode: true,
          ...(unpacked.normalAttachments.length ? { attachments: unpacked.normalAttachments } : {}),
          ...(unpacked.chips.length ? { chips: unpacked.chips } : {}),
        },
      }));
      setPendingEditRollback({ msg, targetKey: rbKey });
    };

    const truncateUi = () => {
      // r118:回滚把尾部从 jsonl 裁掉了 —— 暂存里的副本已不代表现实,留着会在切回时被补回来。
      dropUserStash(queueKeyFor(sel));
      dropStashedLocalNotices(queueKeyFor(sel)); // r246:裁掉记录后,暂存的本地提示同样不再代表现实
      // r182 / r188:回滚 / 编辑重发 → 只删停止时刻不早于被回退那条消息的留存副本(更早轮次留下的不动),
      // 并记墓碑。回合进行中回滚时,被中止那条流的半截已在等停止期间进表(停止时刻晚于截断点),在这里删掉;
      // 它若迟到才写表,起流时刻早于墓碑,会被拒收。
      for (const k of new Set([queueKeyFor(sel), sel?.sessionId].filter(Boolean))) dropRetainedSince(k, rbCutTs);
      if (idxInStore !== -1) {
        setLocalMessages(messages.slice(0, idxInStore));
        setChatMessages((prev) => prev.filter((m) => m.type === 'btw')); // 保留旁问气泡(本地注记)
      } else if (idxInChat !== -1) {
        // 保留旁问:回滚首条(draft,消息还在 chatMessages)走此支,原 slice 会连 btw 一起切掉。
        // 对齐 CLI 原生语义 —— /btw 是不落盘的临时 fork,主会话回滚与旁问物理无关,任何回滚都保留旁问(#6)。
        setChatMessages((prev) => prev.filter((m, i) => i < idxInChat || m.type === 'btw'));
      }
    };

    // ── 定向压缩(summarize-before / summarize-after)────────────────────
    // before:锚点之前的对话替换为 AI 摘要(原始记录保留在 jsonl,不再计入上下文);
    // after:回退到锚点之前,锚点及之后压缩为摘要保留。服务端生成摘要 + 改写 jsonl
    // (自动 .bak 备份)。见 server/routes/sessions.js compact-segment。
    if (mode === 'summarize-before' || mode === 'summarize-after') {
      const direction = mode === 'summarize-before' ? 'before' : 'after';
      if (!sel?.sessionId || !projectHash) { confirmDialog('会话尚未创建,无法压缩。'); return; }
      if (!msg.uuid || msg.uuid.startsWith('chat-')) { confirmDialog('该消息尚未写入会话记录,请稍后重试。'); return; }
      if (activeProcRef.current || backgroundPidRef.current) { confirmDialog('当前回合仍在进行,请先停止或等待完成后再压缩。'); return; }
      const okGo = await confirmDialog(direction === 'before'
        ? '将把这条消息之前的全部对话替换为一段 AI 生成的摘要。原始记录仍保留在会话文件中并可见,但不再计入上下文;改写前会写入 .bak 备份。摘要生成需要一到两分钟。是否继续?'
        : '将回退到这条消息之前,并把这条消息及之后的对话压缩为一段摘要保留在上下文中。改写前会写入 .bak 备份。摘要生成需要一到两分钟。是否继续?', { danger: true });
      if (!okGo) return;
      const compactModel = String(useStore.getState().modelBySession[sel.sessionId] || useStore.getState().currentModel || '');
      setProviderSwitchNotice({ text: '正在生成摘要并压缩会话,请勿在此期间发送消息…' });
      try {
        // R25:摘要由服务端在预览阶段生成并绑定进预览令牌,提交只送令牌 —— 客户端不替换摘要。
        markSelfWrite(sel.sessionId);
        const r = await runHistoryOp(sel.sessionId, 'compact-segment', { projectHash, uuid: msg.uuid, direction, model: compactModel });
        markSelfWrite(sel.sessionId);
        if (!r.ok) { setProviderSwitchNotice({ text: '压缩失败:' + (r.error || r.status) + '(会话未改动)' }); return; }
        if (direction === 'after') {
          setChatMessages((prev) => prev.filter((m) => m.type === 'btw')); // 尾段已被移除,清掉本地未落盘气泡(旁问除外)
          // r182 / r188:锚点及之后被压成摘要 → 只删停止时刻不早于锚点的留存副本并记墓碑(同 truncateUi)。
          for (const k of new Set([queueKeyFor(sel), sel?.sessionId].filter(Boolean))) dropRetainedSince(k, rbCutTs);
        }
        try { await fetchMessagesForTab(sel.sessionId, projectHash, { silent: true }); } catch {}
        setProviderSwitchNotice({ text: direction === 'before' ? '已把此前对话压缩为摘要,上下文占用已降低。' : '已回退并把后续对话保留为摘要。' });
      } catch (e) {
        setProviderSwitchNotice({ text: '压缩失败:' + e.message });
      }
      return;
    }

    // ── files only ────────────────────────────────────────────
    // r228(接口 3.1.1–3.1.4):「只还原文件」走命令行自己的文件备份,对话不动:预演 → 确认 → 回合在跑时先停回合并等停稳
    // (与回退共用 stopTurnForRollback,按开始那一刻记下的 startPid 停)→ 真还原 → 结果句。从预演起挂「回退进行中」标记
    // (排空不发、普通发送进排队),停下的回合之后不会有排队的消息趁机发出、让还原撞上 SESSION_RUNNING。
    if (mode === 'files') {
      if (!sel?.sessionId || !projectHash) { confirmDialog('缺少 sessionId 或工作目录，无法还原文件。'); return; }
      const fileUuid = trimAnchorForMessage(msg)?.uuid;
      if (!fileUuid) { confirmDialog(fileRewindPreviewFailedText(trimFailureCause({ code: 'SESSION_NOT_FOUND' }))); return; }
      const filesBusy = { key: rbKey };
      rollbackBusyRef.current = filesBusy;
      try {
        await runFileRewindFlow({
          sessionId: sel.sessionId, projectHash, messageUuid: fileUuid, kind: 'files', cwd: cwd || '', running: rbRunning, ui: rbFileUi,
          beforeRestore: async () => {
            if (startPid && stillHere()) await stopTurnForRollback({ pid: startPid, ownerKey: rbKey, sessionId: sel.sessionId });
            return true;
          },
        });
      } finally {
        if (rollbackBusyRef.current === filesBusy) rollbackBusyRef.current = null;
      }
      return;
    }

    // ── message / both / edit ─────────────────────────────────
    // For edit mode, fill the composer FIRST — before any state lookups,
    // index checks, or awaits. Even if idx lookup fails or the message has
    // already been removed from both arrays (re-fetch raced ahead, etc.),
    // the user still gets the original text in the input box, which is the
    // primary visible signal they expect from "重新编辑".
    // 附件消息:回填纯文本(displayText,去掉 @path 附件标签)而非含 @path 的 outbound(msg.text),
    // 并把原附件卡片数据一并带回,让输入框恢复成缩略图/文件名卡片(可删可再加),不再显示裸路径。
    // r63:composerText 仅供本 edit 分支回填输入框。message/both 的自动重发不得复用它 ——
    // 一变量两用曾把剥掉 @path 的文本直接发给 CLI(丢附件,回归 90a93f5),重发改走
    // resendPayloadForMessage(见函数底部)取完整 outbound + meta。
    const hasAttach = Array.isArray(msg.attachments) && msg.attachments.length > 0;
    const composerText = (hasAttach && msg.displayText !== undefined) ? msg.displayText : (msg.text || '');
    if (mode === 'edit' && (composerText || hasAttach)) {
      // Target THIS pane's composer only (key == its sessionQueueKey). The old
      // untargeted store write + broadcast filled EVERY split pane's input box.
      const targetKey = queueKeyFor(sel);
      const unpacked = unpackMessageForComposerEdit({ text: composerText, attachments: hasAttach ? msg.attachments : [], role: 'user' });
      window.dispatchEvent(new CustomEvent('cgui:composer-fill', {
        detail: {
          text: unpacked.cleanText,
          targetKey,
          editMode: true,
          attachments: unpacked.normalAttachments.length ? unpacked.normalAttachments : undefined,
          chips: unpacked.chips.length ? unpacked.chips : undefined,
        },
      }));
      // 非破坏式(#4):只回填输入框 + 记录待回滚目标,绝不在此刻 trim/截断/还原文件。
      // 等用户真正点发送时(handleSend 拦截)才回退;按 Esc 取消则历史毫发无损。
      setPendingEditRollback({ msg, targetKey });
      return;
    }

    // r217(接口 3.2):并入气泡(还在命令行队列里,读历史与本地列表里都没有它)不走下面这个出口,照样按 ①–⑤ 回退,
    // 锚点为并入编号(trimAnchorForMessage 取它的 uuid)。
    const steerTarget = msg.steered === true;
    if (idxInChat === -1 && idxInStore === -1 && !steerTarget) {
      // 仍找不到目标消息:不能静默丢弃用户已编辑的重发文本(输入框已被 handleSend 清空)。
      // 有重发文本就当普通消息发出去,别让它凭空消失。透传 options(附件 meta 等)。
      const txt = typeof resendText === 'object' ? (resendText?.prompt) : resendText;
      const opts = typeof resendText === 'object' ? (resendText?.options || {}) : {};
      if (txt && handleSendRef.current) {
        setProviderSwitchNotice({ text: '未能定位原消息位置,已作为新消息发送(未裁剪历史)。' });
        // r146 R4:50ms 里切走了就不发(handleSendRef 恒发进本窗格当前会话)
        setTimeout(() => { if (stillHere()) handleSendRef.current?.(txt, opts); }, 50);
      }
      return;
    }

    // r217(接口 3.2):顺序 = ①预览(probe:true,带 seenUuids;命令行在预览里先校验一次)→ 失败:显示原因,不停回合、不撤回、
    // 不还原文件,结束;②回合在跑时停回合(带 withdrawUuids、cancelQueued)并等停稳;③提交(遇 SESSION_RUNNING / SESSION_CHANGED
    // 重新预览再提交);④按模式重发或回填输入框。r228(方案 1.4):需要还原文件的模式先还原文件、再提交对话 —— 文件预演与确认在
    // ①之前,真还原在②之后、③之前(见下方 prepareConversation 与文件流程);提交失败时文件保持已还原,提示照接口 3.1.4。
    // 预览是第一个等待点,之后窗格可能已切走:停回合只在窗格仍是本会话时做(按开始那一刻记下的 startPid 停;切走了就不停,
    // 回合还在跑时提交按 SESSION_RUNNING 失败并如实留言)。磁盘侧(提交、还原文件)一旦开始就做完,与窗格无关。
    // 从这里起挂上窗格级「回退进行中」标记(排空不弹不发、普通发送进排队),交给 resendReplacing 之前的所有
    // 出口都在下面的 finally 里清掉。(为了局部改动,try 块内的原有代码沿用原缩进。)
    // r216:撤回在途气泡的交付(见 try 开头);提交结束时按结果 settle,没走到那一步的出口在 finally 里按「没有裁剪成功」收尾。
    // r217:页面显示过的、目标及其后的用户消息编号(预览与提交带同一份)与要撤回的在途气泡编号,在第一个等待点之前取。
    // 目标是还在命令行队列里的并入气泡(两处列表都没有它)时,seenUuids 取它及其后的并入编号(第四个参数,见 seenUuidsFrom)。
    const rbSeenUuids = seenUuidsFrom(msg, chatMessages, messages, renderLiveSteerItemsRef.current);
    const rbWithdrawUuids = withdrawUuidsFrom(msg, chatMessages, liveSteerItemsRef.current);
    let deliveryWithdrawal = null;
    const rbBusy = { key: rbKey }; // 只对发起回退的会话生效(会话被裁空转草稿时下面同步换键)
    rollbackBusyRef.current = rbBusy;
    let rbHandedOff = false;
    try {
    // r216:回退的是还没写进记录的在途气泡 → 先撤回它的交付:那次发送若还停在 POST 之前,就在交付门前等提交结果,
    // 提交成功(含「本来就不在」)就不再发出;已经发出 POST 的,由服务端的撤回登记保证判定之后不再交给命令行。
    // 本页面没登记这个编号(那次发送已结束)时什么都不做。
    if (msg.messageUuid && typeof msg.uuid === 'string' && msg.uuid.startsWith('chat-')) deliveryWithdrawal = withdrawDelivery(msg.messageUuid);

    //    r216:按消息编号定位(trimAnchorForMessage)。已写进记录的消息用记录 uuid;在途气泡(chat-user-…)用发送时交给命令行
    //    的 messageUuid —— 命令行把它原样写成提问行的 uuid。两样都没有(旧页面留下的 chat- 气泡)不发请求,按「找不到这条消息」
    //    失败。不再用发送设备的时间(fromTimestamp)。
    let sessionWasReset = false;
    let trimFailed = false;
    let trimFailure = null; // r205:裁剪失败的结果({code, error};请求抛了异常时是 {thrown:true}),黄字据此写原因
    let wipedAway = false; // r146b:会话被裁空(sessionReset)时窗格已切走 —— 见下方切走分支
    // r206:裁剪请求已成功、之后「会话被裁空 → 转成新草稿」那几步出错(磁盘已经裁好,不算裁剪失败)。
    let trimFollowupFailed = false;
    const trimAnchor = trimAnchorForMessage(msg);
    const body = trimAnchor ? { projectHash, ...trimAnchor, ...(rbSeenUuids ? { seenUuids: rbSeenUuids } : {}) } : null;
    // r228(方案 1.4):①预览、②停回合合成 prepareConversation。需要还原文件的模式在文件确认之后、真还原之前调它(作为
    // runFileRewindFlow 的 beforeRestore;预览失败 → 返回 false,文件不动);没走到那一步的(仅回退消息、清单为空、没有备份、
    // 文件这一步没成后选了「只回退对话」)在文件流程之后调。只调一次。(局部改动,函数体沿用原缩进。)
    let rbPreview = null;
    let convPrepared = false;
    const prepareConversation = async () => {
    convPrepared = true;
    // ① 预览:失败即结束(不停回合、不撤回、不还原文件),原因按失败结果写。
    if (sel?.sessionId && projectHash) {
      if (!body) {
        // r216:定位不到这条消息在会话记录里的编号 → 不猜、不截,原因按「会话记录里找不到这条消息」写。
        trimFailed = true;
        trimFailure = { code: 'SESSION_NOT_FOUND' };
      } else {
        try {
          const pv = await previewHistoryOp(sel.sessionId, 'trim', body);
          if (pv.ok) rbPreview = pv.preview;
          else { trimFailed = true; trimFailure = pv; }
        } catch { trimFailed = true; trimFailure = { thrown: true }; }
      }
    }
    // ② 停回合:中止本地流、记进「已停进程」、清后台标记(r211 起与「Checkpoint 时间线」共用 stopTurnForRollback),
    //    发带身份的硬停并等回话。
    if (!trimFailed && stillHere()) {
      await stopTurnForRollback({ pid: startPid, ownerKey: rbKey, sessionId: sel?.sessionId, withdrawUuids: rbWithdrawUuids, cancelQueued: cancelQueuedFor(rbPreview) });
    }
    // r228:预览说这条消息本来就不在会话记录里 → 文件流程不真还原(它没有单独的文件备份),提交失败时文件不会已被还原。
    if (!trimFailed && previewTargetAbsent(rbPreview)) return 'absent';
    return !trimFailed;
    };
    // r228(方案 1.4、接口 3.1.2–3.1.4):回退消息和文件(both)、编辑后重发(带着改后的内容进来,edit)先走文件流程:预演 → 确认框
    //   → prepareConversation → 真还原。文件这一步成功、清单为空、没有备份或失败后选了「只回退对话」才往下提交对话(proceed);
    //   取消、预演失败、部分还原 → 对话不回退,编辑后重发把改后的内容放回输入框。prepareConversation 里预览失败(aborted)照下面
    //   原有的裁剪失败分支提示。重做整轮(softFiles)不弹框,预演失败时照原来「没有快照就只回退对话」处理。仅回退消息不走这一步。
    // r246(R245-1):目标是会话第一条提问(已加载历史里第一条提问,且左边没有更早的页)时,确认框写明回退后会新建会话。
    // 判不准(历史没读全、目标是还没写进记录的气泡)不加这一行,由结束提示说明。
    const rbFirstPromptEntry = (Array.isArray(messages) ? messages : []).find((m) => m?.type === 'user' && !m.steered && !isInterruptMarker(m));
    const rbFirstPrompt = !historyHasMoreRef.current && !!msg?.uuid && rbFirstPromptEntry?.uuid === msg.uuid;
    const fileKind = mode === 'both' ? ((resendText && typeof resendText === 'object') ? 'edit' : 'both') : null;
    let rbFileNote = ''; // 文件这一步的结果句(已还原 / 未改动),对话提交成功后接在提示里,两种「不重发」的黄字也带上
    let rbFileRestored = false; // 文件已还原:对话提交若失败,提示改说「文件已还原，但对话没有回退」
    if (fileKind && sel?.sessionId && projectHash && trimAnchor) {
      const fr = await runFileRewindFlow({
        sessionId: sel.sessionId, projectHash, messageUuid: trimAnchor.uuid, kind: fileKind, cwd: cwd || '',
        running: rbRunning, ui: rbFileUi, beforeRestore: prepareConversation, silent: softFiles, firstPrompt: rbFirstPrompt,
      });
      if (!fr.proceed && fr.outcome !== 'aborted' && !(softFiles && fr.outcome === 'preview-failed')) {
        if (fileKind === 'edit') restoreEditComposer();
        return;
      }
      rbFileNote = fr.fileNote;
      rbFileRestored = fr.outcome === 'restored';
    }
    if (!convPrepared) await prepareConversation();
    // ③ 提交。r206:只有提交请求本身抛异常才算裁剪失败。请求回来之后的页面处理放在下面另一个 try 里 —— 转草稿那几步抛错
    //    不说成「裁剪失败、会话记录没有改动」。
    if (!trimFailed && sel?.sessionId && projectHash) {
      let tr = null;
      try {
        // r188:遇 SESSION_RUNNING / SESSION_CHANGED 重新预览再提交(最多约 6 秒)—— 刚停下的回合还在收尾窗里、
        // 或进程退出时又追加了一笔收尾记录。不以「本窗格发过停止」为前提。
        markSelfWrite(sel.sessionId);
        tr = await runHistoryOpSettled(sel.sessionId, 'trim', body);
        markSelfWrite(sel.sessionId);
        if (!tr.ok) { trimFailed = true; trimFailure = tr; }
      } catch { trimFailed = true; if (!trimFailure) trimFailure = { thrown: true }; }
      try {
        // If trim wiped the session (no real messages would remain), we must
        // drop the sessionId locally — otherwise the next /api/chat would
        // try --resume on a deleted jsonl and CLI silently exits with
        // "No conversation found".
        if (tr?.sessionReset && !stillHere()) wipedAway = true;
        if (tr?.sessionReset && stillHere()) { // r146 R3:转 draft 是窗格动作,切走了就不做
          sessionWasReset = true;
          // sessionId 失效 → 切到 draft 态。但 permissionMode / model 的 per-session
          // pin 还在 modelBySession[oldSid] / permissionModeBySession[oldSid] 下,
          // 下一轮 getModelFor / getPermissionModeFor(`draft-...`) 会回退到全局默认
          // → 用户切到"接受编辑"后回滚到首条 → 模式被重置为"默认"(Bug #8)。
          // 把 pin 迁移到 draft key,保留用户的会话级设置。
          // r26-B5:draft 键带将创建 draft 的 draftId(与 setSelectedSession 的 draftId 同一个)。
          const _nd = newDraftId();
          const draftKey = queueKeyFor({ projectHash: sel.projectHash, draftId: _nd });
          // force=true:当前会话的模型/模式选择必须覆盖 draft 残留,否则回滚首条后
          // 模型被重置(#5)。
          useStore.getState().migrateSessionKey(sel.sessionId, draftKey, true);
          setSelectedSession({
            ...sel,
            sessionId: null,
            draft: true,
            draftId: _nd,
          });
          rbKey = draftKey; // 窗格现在是这条新 draft,后续复查认它
          rbBusy.key = draftKey; // r188:「回退进行中」标记跟着换到新草稿键(同一个对象,清标记的身份比较不变)
        }
      } catch { trimFollowupFailed = true; }
    }
    // r216:提交结束(预览就失败的也在这里)→ 撤回的那次发送据此拦下(成功,含「本来就不在」:report.absent,按普通成功处理)
    // 或照常发出。与上面的结果之间只有同步的转草稿处理,没有等待。
    deliveryWithdrawal?.settle(!trimFailed);
    // r217(接口 3.2):回退的是并入气泡 → 成功后(含「本来就不在」)排队里这条并入条目去掉:它已撤回或被丢弃,接下来按模式
    // 重发或回填,不留一个已撤回却仍显示「已并入」(或被对账翻成待复核)的条目。失败时不动,按排队栏现有规则对账。
    if (!trimFailed && steerTarget) useStore.getState().dropRolledBackSteer(queueKeyFor(sel), msg.steerUuid || msg.uuid);

    // r228(接口 3.1.4):对话提交成功 → 结束提示接上文件这一步的结果句(重做整轮照原来不提示)。仍在本会话时等重发真正发出(重发的
    // 气泡出现)那一刻再显示(见下方 resendSentRef),没有可重发的内容时在最后显示;切走、放弃重发时随留给本会话的提示一起给出。
    const rbEndNote = !trimFailed && !softFiles ? rbFileNote : '';
    // r246(R245-1):回退到第一条提问、窗格转成了新草稿(sessionWasReset)→ 新建会话的说明在前、文件结果句在后,归属新草稿键
    // (发出后随草稿转正改挂)。说明句按重发是否真的发出来选,不按入口:仅回退消息、回退消息和文件、编辑后重发、重做此轮回退后
    // 都会重发,重发发出那一刻(resendSentRef,sent 为真)说「已新建会话并发送这条消息」;没有可重发的内容、回退后没有重发
    // (sent 为假)说「已回到会话开头」。切走、放弃重发时不出这句(随留给本会话的提示走的仍只有 rbEndNote)。
    const noteDone = (sent) => {
      const resetNote = !sessionWasReset ? '' : (sent ? FIRST_PROMPT_RESEND_DONE : FIRST_PROMPT_ROLLBACK_DONE);
      if (resetNote && stillHere()) setProviderSwitchNotice({ text: resetNote + rbEndNote, ownerKey: rbKey });
      else if (rbEndNote) noteHere(rbEndNote);
    };
    if (rbEndNote && !stillHere()) diskNotes.push(rbEndNote);

    // r146 R3:裁剪期间切走 —— 磁盘已裁,窗格动作与重发全部放弃,本来要重发的内容留给本会话。
    if (!stillHere()) {
      // r182 / r188:磁盘已裁,truncateUi 不会再执行 —— 本会话的留存副本在这里按截断点删并记墓碑(同 truncateUi)。
      if (!trimFailed) for (const k of new Set([queueKeyFor(sel), sel?.sessionId].filter(Boolean))) dropRetainedSince(k, rbCutTs);
      if (!trimFailed) for (const k of new Set([queueKeyFor(sel), sel?.sessionId].filter(Boolean))) { dropUserStash(k); dropStashedLocalNotices(k); }
      // 开始回退时本会话在跑的回合,r188 起已在破坏性阶段开头按 startPid 停过并等过回话,这里不再重复发停止。
      // 会话被裁空(wipedAway)→ 侧栏不再列出它、回不去:内容进首页「未发出的消息」(见 leaveForOwner)。
      // r188:「正在停止」提示挂在窗格上,窗格已换了会话 —— 仍是它时撤掉,别让它留在别的会话上。
      setProviderSwitchNotice((cur) => (cur?.text === ROLLBACK_STOPPING_NOTICE ? null : cur));
      // r206:转草稿那几步出错后窗格已不在本会话(只可能是出错前窗格已部分换走)。出错的那几步只在会话被裁空时
      // 才走,侧栏不再列出它 → 按「已裁空」留(内容进首页「未发出的消息」),不说裁剪失败,并提示刷新;
      // 窗格已不在本会话,不替它拉历史(拉取写的是当前窗格,回到本会话时会重新读)。
      if (trimFollowupFailed) { leaveForOwner({ notes: [...diskNotes, ROLLBACK_REFRESH_HINT], wiped: true }); return; }
      // r228:文件已还原而对话提交失败 → 留言里写明文件已还原(接口 3.1.4)。
      leaveForOwner({ notes: trimFailed && rbFileRestored ? [...diskNotes, FILE_NOTE_RESTORED] : diskNotes, trimOk: !trimFailed, trimReason: trimFailed ? trimFailureReason(trimFailure) : '', wiped: wipedAway });
      return;
    }
    // trim 失败(磁盘 jsonl 没裁)但 UI 已裁+即将重发 → 重发会落在未裁历史上、且
    // step5 refetch 把旧消息全拉回。如实告知,不再静默(对齐 CheckpointsPanel)。
    // r188:裁剪最终失败(仍在本会话)→ 不重发(重发会接在没裁掉的旧消息后面)、不截界面(被停下的那一轮
    // 留在屏幕上的内容不清);本来要发的内容放回本会话输入框,提示按文件侧与记录侧的实际结果措辞。
    // (原来是照样重发并提示「建议新建会话继续」;2026-11-15 用户确认改成这样。)
    // 工作区文件那一步的实际结果是 rbFileNote(下面两种「不重发」的黄字共用)。r228(接口 3.1.4):文件已还原而对话提交失败,
    // 改说「文件已还原，但对话没有回退：<原因>」。
    if (trimFailed) {
      const where = placeBackForOwner();
      setProviderSwitchNotice({ text: rbFileRestored
        ? [fileRestoredConversationFailedText(trimFailureCause(trimFailure)), where].filter(Boolean).join('')
        : ['会话记录裁剪失败，会话记录没有改动，原定的重发没有发出。', trimFailureReason(trimFailure), where, rbFileNote].filter(Boolean).join('') });
      return;
    }
    // r206:裁剪已成功、页面接着处理(转草稿)时出错 —— 磁盘已裁好,不说裁剪失败。不截界面、不重发,要发的内容
    // 放回输入框;留存副本按截断点删(磁盘已裁,truncateUi 不会再执行,同切走分支);照「重做此工具」失败的做法
    // 静默重新拉一次本会话的消息,让页面回到磁盘上的真实状态(会话文件已删时拉取 404,窗格保持原样不清空)。
    if (trimFollowupFailed) {
      for (const k of new Set([queueKeyFor(sel), sel?.sessionId].filter(Boolean))) dropRetainedSince(k, rbCutTs);
      for (const k of new Set([queueKeyFor(sel), sel?.sessionId].filter(Boolean))) { dropUserStash(k); dropStashedLocalNotices(k); }
      const where = placeBackForOwner();
      setProviderSwitchNotice({ text: rollbackFollowupFailedText({ where, fileNote: rbFileNote }) });
      try { await fetchMessagesForTab(sel.sessionId, projectHash, { silent: true }); } catch {}
      return;
    }

    // 3) 在跑的回合已在破坏性阶段开头停下(r188);这里只清本窗格的流式显示。
    updateStreaming(false);
    setStreamingText('');
    setStreamingThinking('');
    setStreamingToolCalls([]);
    setStreamToolResultIds(EMPTY_ARRAY);
    setStreamingBlocks([]);
    setAbsorbedSteers(EMPTY_ARRAY);
    setStreamHistCutoff(null); // BF-1:流已中止,截断随之作废(重发会设新的)

    // 4) trim UI
    truncateUi();
    // r188:回退已完成,撤掉「正在停止」那条提示(只在当前显示的仍是它时撤,文件侧的提示不动)。
    setProviderSwitchNotice((cur) => (cur?.text === ROLLBACK_STOPPING_NOTICE ? null : cur));

    // 5) Re-fetch the (now-trimmed) message list so the UI mirrors disk —
    //    avoids any drift between in-memory slice and what the CLI will see.
    //    Skip when the session was reset: its jsonl is deleted, so re-fetching
    //    the now-stale sessionId 404s and blanks the (correctly draft) pane —
    //    that 404→empty is exactly the "回滚后所有消息消失" the user hit.
    if (!sessionWasReset && sel?.sessionId && projectHash) {
      try { await fetchMessagesForTab(sel.sessionId, projectHash, { silent: true }); } catch {}
    }
    // r146c:拉历史期间切走 —— 不重发,本来要重发的内容同样留给本会话(原来直接 return,改后的文字就丢了)。
    if (rbEndNote && !stillHere()) diskNotes.push(rbEndNote);
    if (!stillHere()) { leaveForOwner({ notes: diskNotes, trimOk: !trimFailed, wiped: sessionWasReset }); return; }

    // 6) act per mode
    if (mode === 'edit') return; // composer was filled at the top of this branch
    // mode === 'message' | 'both': 直接重发原文,等价于"重做本轮"。只有"编辑后重发"(edit)
    // 才回输入框等用户手改。两者区别仅在文件:'both' 已在上面还原文件(r228:命令行自己的备份),'message' 不动文件。
    // r63:重发用完整 outbound(msg.text,含 @path)+ 原 meta。守卫判 resendPrompt 而非剥附件
    // 后的 composerText —— 纯附件消息 displayText 为空,旧守卫会让整条消息裁掉后不重发。
    const { prompt: resendPrompt, meta: resendMeta } = resendPayloadForMessage(msg);
    if (resendPrompt && handleSendRef.current) {
      // r146c:等停止落地(≤4s)期间切走 → resendReplacing 放弃重发时调这个善后(一次性登记、一次性取走)。
      // r228:放弃重发时文件结果句随留言给出;发出时在发出那一刻显示。
      if (rbEndNote) diskNotes.push(rbEndNote);
      resendSentRef.current = (sessionWasReset || rbEndNote) ? () => noteDone(true) : null;
      resendAbandonRef.current = () => leaveForOwner({ notes: diskNotes, trimOk: !trimFailed, wiped: sessionWasReset });
      // r188:「回退进行中」标记交给 resendReplacing,由它在重发真正发出或放弃时清。
      rbHandedOff = true;
      // Bug8:走 resendReplacing —— forceSend 绕过入队门 + 发前轮询本地 ref 等停止落地(≤4s)。
      if (typeof resendText === 'object' && resendText) {
        resendReplacing(resendText.prompt || resendPrompt, resendText.options || {}, rbBusy);
      } else {
        if (resendMeta?.attachments?.length) {
          // r63-根因C:附件本体在 tmp 有 7 天 TTL(upload.js sweep),旧消息的文件可能已被清理。
          // fire-and-forget 如实提示(绝不 await:不阻塞重发时序),不做恢复 —— 前端已无原
          // File 对象,CLI 读不到时也会自行报错,这里只负责别让用户以为模型看到了附件。
          fetch('/api/upload/check', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paths: resendMeta.attachments.map((a) => a?.path).filter(Boolean) }),
          }).then((r) => r.json()).then((d) => {
            if (Array.isArray(d?.missing) && d.missing.length) {
              setProviderSwitchNotice({ text: `${d.missing.length} 个附件文件已被临时目录清理(超过 7 天),本次重发模型将读不到它们。` });
            }
          }).catch(() => {});
        }
        resendReplacing(resendText || resendPrompt, resendMeta ? { meta: resendMeta } : {}, rbBusy);
      }
    } else if (sessionWasReset || rbEndNote) noteDone(false);
    } finally {
      // r188:没交给 resendReplacing 的所有出口(切走放弃、裁剪失败、edit 模式、没有可重发的内容、抛错)清标记。
      if (!rbHandedOff && rollbackBusyRef.current === rbBusy) rollbackBusyRef.current = null;
      // r216:没走到裁剪(没有会话编号、停回合或还原文件时抛错)的出口按「没有裁剪成功」放行那次发送;已 settle 过的这里是空操作。
      deliveryWithdrawal?.settle(false);
    }
  }, [chatMessages, messages, fetchMessagesForTab, setLocalMessages, setSelectedSession, getLocalSession, resendReplacing, paneStillOn, stopTurnForRollback, setPendingEditRollback]);
  useEffect(() => { handleRollbackRef.current = handleRollback; }, [handleRollback]);

  // r211 / r228:「检查点」下拉回到检查点。桌面(会话头 ⋮)与手机抽屉(经 CHECKPOINT_RESTORE_EVENT 交给本窗格)两个入口
  // 都走这里,与回退菜单同一套保护。r228(方案 1.4、接口 3.1.2–3.1.4):条目来自命令行自己的文件备份(3.2.2),文件还原走公共流程
  // runFileRewindFlow(kind 'checkpoint'),先还原文件、再回退对话:
  //   · 文件预演 → 确认框(本窗格显示的正是该会话且有回合在跑时多一行提示,取法同 handleRollback 的 startPid)→ 准备对话
  //     (prepareConversation)→ 真还原 → r217 带重试提交 → 结果弹窗(不再带快照编号)。会话编号、工作区标识、锚点在开始时记下,
  //     之后的异步回调里不读当前选中的会话。
  //   · 准备对话:同一会话已有回退在进行 → 不执行,只给带会话键的 ROLLBACK_BUSY_NOTICE;否则挂「回退进行中」标记(与回退菜单、
  //     重做此工具同一个互斥,所有出口在 finally 里清)→ 撤回在途交付 → r217 ① 预览(probe:true;失败即结束,不停回合、不还原文件)
  //     → ② 停回合并等停稳。清单非空时它作为 beforeRestore 在真还原之前调用;清单为空、没有备份时在文件流程之后调用。
  //   · 检查点在最近一次压缩之前(预览回 SESSION_REWIND_BEFORE_COMPACT,现有判定):有备份时问要不要只还原文件,确认后先停回合、
  //     只调用真还原(公共流程从这里起按只还原文件处理);没有备份时提示两样都做不了,不做改动。
  //   · 其余照旧:删留存副本、裁空转草稿、去掉本地气泡、重载本窗格消息。返回 true = 已执行(时间线据此收起)。
  const restoreCheckpoint = useCallback(async ({ entry, sessionId, cwd, projectHash, firstPrompt = false } = {}) => {
    if (!entry || !sessionId) return false;
    const ts = entry.ts ?? null;
    const label = typeof entry.label === 'string' ? entry.label : '';
    // r216:回退锚点按消息编号(trimAnchorForCheckpoint;r228 起条目都带 messageUuid)。
    const trimAnchor = trimAnchorForCheckpoint(entry);
    const trimByUuid = !!trimAnchor?.uuid;
    const rbKey = queueKeyFor({ sessionId, projectHash });
    // 本窗格此刻显示的不是该会话时,窗格 ref 里的回合属于别的会话:不提示、不停。
    const runningPidHere = () => (paneStillOn(rbKey) ? (activeProcRef.current || backgroundPidRef.current) : null);
    if (!projectHash || !trimByUuid) {
      confirmDialog(`${CHECKPOINT_PREVIEW_FAILED}${trimFailureReason({ code: 'SESSION_NOT_FOUND' })}`);
      return false;
    }
    const messageUuid = trimAnchor.uuid;
    let rbBusy = null;
    let deliveryWithdrawal = null;
    let trimParams = null;
    let cpPreview = null; // 对话预览的应答(previewTargetAbsent 据此判断这条消息是不是本来就不在会话记录里)
    let convPrepared = false;
    let beforeCompact = false; // 检查点在最近一次压缩之前,用户选了只还原文件
    const cpNotes = []; // 文件流程的结果句(部分还原、只还原文件的结果),流程结束后一并弹出
    const askFilesOnly = () => confirmDialog(CHECKPOINT_BEFORE_COMPACT_CONFIRM, { confirmText: '只还原文件', cancelText: '取消' });
    // 准备对话,返回 'ok' | 'busy' | 'failed'(已提示)| 'before-compact'(由调用处问要不要只还原文件)。只调一次。
    const prepareConversation = async () => {
      convPrepared = true;
      if (rollbackBusyFor(rollbackBusyRef.current, rbKey)) {
        setProviderSwitchNotice({ text: ROLLBACK_BUSY_NOTICE, ownerKey: rbKey });
        return 'busy';
      }
      rbBusy = { key: rbKey };
      rollbackBusyRef.current = rbBusy;
      // r216:这条消息的发送若还停在 POST 之前(本页面登记着它的交付),停回合之前先撤回;提交结束后 settle,其余出口在 finally
      // 里按「没有裁剪成功」收尾。没登记过的编号(那次发送早已结束,或是别的页面发的)什么都不做。
      deliveryWithdrawal = withdrawDelivery(messageUuid);
      // r217(接口 3.2):seenUuids 与 withdrawUuids 从该条目对应的消息起算;本窗格显示的不是该会话时两样都不给。
      const cpTarget = paneStillOn(rbKey) ? { messageUuid } : null;
      const cpSeenUuids = cpTarget ? seenUuidsFrom(cpTarget, chatMessagesRef.current, getLocalMessages(), renderLiveSteerItemsRef.current) : null;
      const cpWithdrawUuids = cpTarget ? withdrawUuidsFrom(cpTarget, chatMessagesRef.current, liveSteerItemsRef.current) : null;
      trimParams = { projectHash, ...trimAnchor, ...(cpSeenUuids ? { seenUuids: cpSeenUuids } : {}) };
      // ① 预览(probe:true):失败即结束 —— 不停回合、不还原文件。
      let pv;
      try { pv = await previewHistoryOp(sessionId, 'trim', trimParams); } catch { pv = { ok: false, thrown: true }; }
      if (!pv.ok) {
        if (pv.code === 'SESSION_REWIND_BEFORE_COMPACT') return 'before-compact';
        confirmDialog(`${CHECKPOINT_PREVIEW_FAILED}${trimFailureReason(pv)}`);
        return 'failed';
      }
      cpPreview = pv.preview;
      // ② 停回合(本窗格显示的正是该会话时;是否在跑以此刻为准),带 withdrawUuids、cancelQueued。
      if (paneStillOn(rbKey)) await stopTurnForRollback({ pid: runningPidHere(), ownerKey: rbKey, sessionId, withdrawUuids: cpWithdrawUuids, cancelQueued: cancelQueuedFor(pv.preview) });
      return 'ok';
    };
    try {
      const fr = await runFileRewindFlow({
        sessionId, projectHash, messageUuid, kind: 'checkpoint', cwd: cwd || '', label, firstPrompt: !!firstPrompt,
        running: () => !!runningPidHere(),
        ui: {
          confirm: (message, opts = {}) => confirmDialog(message, { danger: true, ...opts }),
          alert: (message) => confirmDialog(message),
          notify: (text) => { cpNotes.push(text); },
        },
        // 清单非空:确认之后、真还原之前准备对话。压缩之前 → 问要不要只还原文件;确认后回合在跑先停(同回退菜单的只还原文件),
        // 从这里起按只还原文件处理。
        // 预览说这条消息本来就不在会话记录里 → 不真还原(没有单独的文件备份),提交失败时文件与对话都保持原样。
        beforeRestore: async () => {
          const st = await prepareConversation();
          if (st === 'ok') return previewTargetAbsent(cpPreview) ? 'absent' : true;
          if (st !== 'before-compact' || !(await askFilesOnly())) return false;
          beforeCompact = true;
          const pid = runningPidHere();
          if (pid) await stopTurnForRollback({ pid, ownerKey: rbKey, sessionId });
          return 'files';
        },
      });
      if (!fr.proceed) {
        // 没有走到提交:预演失败、取消、准备对话没过(这几种已提示);部分还原;压缩之前只还原了文件。结果句在 cpNotes 里,
        // 压缩之前只还原文件成功时换成回到检查点的约定句(有跳过的文件时句末照样说明)。
        const filesOnlyDone = beforeCompact && fr.outcome === 'restored';
        const text = filesOnlyDone ? CHECKPOINT_BEFORE_COMPACT_RESTORED + (fr.skippedLinks > 0 ? fileRewindSkippedText(fr.skippedLinks) : '') : cpNotes.join('');
        if (text) confirmDialog(text);
        return beforeCompact && (fr.outcome === 'restored' || fr.outcome === 'empty');
      }
      if (!convPrepared) {
        // 清单为空或没有备份:文件这一步之后再准备对话。
        const st = await prepareConversation();
        if (st === 'before-compact') {
          if (fr.outcome === 'missing') { confirmDialog(CHECKPOINT_BEFORE_COMPACT_MISSING); return false; }
          // 有备份、这条消息之后没有要还原的文件:沿用确认;确认后没有可调用的真还原(清单为空不调用),照只还原文件的结果说明。
          if (!(await askFilesOnly())) return false;
          confirmDialog(FILE_REWIND_EMPTY_RESULT);
          return true;
        }
        if (st !== 'ok') return false;
      }
      // ③ 提交。R25:两步流(预览 → 带令牌提交);r211:遇 SESSION_RUNNING / SESSION_CHANGED 重新预览再提交(最多约 6 秒)。
      // 结果会话要新建时 sessionReset=true(回到第一条之前:转成新草稿,原会话原样保留)。
      let trimOk = false;
      let cpReset = false; // r246(R245-1):回到的是第一个检查点,会话转成了新草稿
      let trimFailure = null; // r216:失败的结果({code, error};请求抛了异常是 {thrown:true}),弹窗据此写原因
      try {
        markSelfWrite(sessionId);
        const tr = await runHistoryOpSettled(sessionId, 'trim', trimParams);
        markSelfWrite(sessionId);
        trimOk = tr.ok;
        // r182 / r188:会话回到这条提问之前 → 只删停止时刻不早于提问时间(ts,毫秒;为 null 时截断点为 0,等于整表删)的留存副本并记墓碑(同 truncateUi)。
        if (tr.ok) dropRetainedSince(sessionId, cutTsOf(new Date(ts).getTime()));
        if (!tr.ok) trimFailure = tr;
          if (tr.sessionReset) {
            cpReset = true;
            // 扫全部 pane(不只 selectedSession=pane0 镜像):检查点按钮可能开在 1-5 号
            // pane,或同会话开多 pane。漏扫 → 那些 pane 留僵尸 sessionId,下次发送 CLI
            // 报 "No conversation found"(本项目"按 sessionId 清理必扫全 paneSessions"惯性坑)。
            const st = useStore.getState();
            (st.paneSessions || []).forEach((p, i) => {
              if (p?.sessionId === sessionId) {
                const _nd = newDraftId(); // r26-B5:迁移目标键必须带将创建 draft 的 draftId
                st.migrateSessionKey(sessionId, queueKeyFor({ projectHash: p.projectHash, draftId: _nd }), true);
                st.setPaneSession(i, { ...p, sessionId: null, draft: true, draftId: _nd });
              }
            });
          }
      } catch { if (!trimOk && !trimFailure) trimFailure = { thrown: true }; } // 请求本身抛错 = 没发出去;成功后的页面处理出错不改结论
      // r216:提交结束 → 撤回的那次发送据此拦下(成功,含「本来就不在」)或照常发出。
      deliveryWithdrawal?.settle(trimOk);
      if (!trimOk) {
        // 接口 3.1.4:文件已还原而对话提交失败 →「文件已还原，但对话没有回退：<原因>」;文件没动 → 与预览失败同一句接原因句。
        confirmDialog(fr.outcome === 'restored'
          ? fileRestoredConversationFailedText(trimFailureCause(trimFailure))
          : `${CHECKPOINT_PREVIEW_FAILED}${trimFailureReason(trimFailure)}`);
        return false;
      }
      // r216:按编号裁剪成功(找到或本来就不在)→ 本地消息里这条的气泡及其后的本地内容去掉(旁问保留),并清掉该会话键的
      // 本地暂存气泡,做法同回退菜单(truncateUi)。只按 messageUuid 相等定位,没有相等的就不动。
      dropUserStash(rbKey);
      dropStashedLocalNotices(rbKey); // r246:同上,暂存的本地提示一并作废
      if (paneStillOn(rbKey)) setAbsorbedSteers(EMPTY_ARRAY);
      setChatMessages((prev) => {
        const at = prev.findIndex((m) => m.messageUuid === messageUuid);
        return at === -1 ? prev : prev.filter((m, i) => i < at || m.type === 'btw');
      });
      // 恢复后重载本窗格消息,让消息页跟着回到该时刻(会话被裁空转草稿时没有可拉的会话,不拉)。
      const s = getLocalSession();
      if (s?.sessionId && s?.projectHash) fetchMessagesForTab(s.sessionId, s.projectHash, { silent: true });
      // 接口 3.1.4:成功句后接文件这一步的结果句(已还原 / 未改动;有跳过的文件时带跳过句)。
      // r246(R245-1):回到的是第一个检查点(会话转成了新草稿)→ 同一个结果框把开头句换成写明已新建会话、原会话保留的那句,
      // 文件结果句照旧接在后面;其余检查点开头句不变。结果框要用户点掉,长句看得完,也不会留到别的会话上。
      confirmDialog((cpReset ? CHECKPOINT_FIRST_RESTORED : CHECKPOINT_RESTORED_PREFIX) + fr.fileNote);
      return true;
    } catch (err) {
      confirmDialog('恢复失败：' + err.message);
      return false;
    } finally {
      // 撤掉本次挂的「正在停止」提示(只撤挂在本会话名下的那条),清「回退进行中」标记(仍是本次挂的才清;被互斥拦下时没挂过)。
      setProviderSwitchNotice((cur) => (cur?.text === ROLLBACK_STOPPING_NOTICE && cur.ownerKey === rbKey ? null : cur));
      if (rollbackBusyRef.current === rbBusy) rollbackBusyRef.current = null;
      // r216:没走到提交(预览失败、停回合或还原文件出错、压缩之前只还原文件)的出口按「没有裁剪成功」放行那次发送;已 settle 过的是空操作。
      deliveryWithdrawal?.settle(false);
    }
  }, [getLocalSession, getLocalMessages, paneStillOn, fetchMessagesForTab, stopTurnForRollback]);
  // r211:手机抽屉里的时间线(MobileMenu,在 SessionDetail 之外)经 CHECKPOINT_RESTORE_EVENT 把「回到该 checkpoint」
  // 交给窗格:活动窗格(手机布局只渲染一个窗格,带 mobileChrome)且显示的正是该会话才接,执行结果写回 detail.result。
  useEffect(() => {
    if (!paneIsActive && !mobileChrome) return undefined;
    const onRestoreRequest = (e) => {
      const d = e.detail;
      if (!d || d.result || !d.sessionId || getLocalSession()?.sessionId !== d.sessionId) return;
      d.result = restoreCheckpoint(d);
    };
    window.addEventListener(CHECKPOINT_RESTORE_EVENT, onRestoreRequest);
    return () => window.removeEventListener(CHECKPOINT_RESTORE_EVENT, onRestoreRequest);
  }, [paneIsActive, mobileChrome, getLocalSession, restoreCheckpoint]);
  // 切换会话时清掉待回滚 + 即时上下文用量 + 打开的子代理视图,避免泄漏到另一会话。
  useEffect(() => {
    setPendingEditRollback(null);
    // U2:draft→真 sessionId 的同会话升级也会触发本 effect(sessionId null→真 id),
    // 且 init/message_start 常在同一批 setState 里到达 —— 无守卫会把新会话首轮刚写入
    // 的 usage 又清掉(新会话徽章不显示的根因)。流归属仍是本会话时不清。
    if (streamOwnerKeyRef.current !== sessionQueueKey) setLiveContextUsage(null);
    // AZ6:只清本 tab,不动其它 pane。R11:切到【本视图所属母会话】时不清 —— 监控「查看」
    // 是先切母会话再装视图,一刀切会把刚装上的视图立刻收掉(等于没打开)。切到无关会话
    // 照旧清掉(另有 resolveOwnedAgent 兜底,归属不符的条目渲染不出来)。
    const st = useStore.getState();
    const vid = st.viewingAgentByTab[tabIndex];
    const ownedByNewSession = !!vid && !!selectedSession?.sessionId && st.activeAgents[vid]?.sessionId === selectedSession.sessionId;
    if (!ownedByNewSession) st.setViewingAgent(tabIndex, null);
  }, [selectedSession?.sessionId, setPendingEditRollback, tabIndex]);

  // 编辑重发取消(#4):ChatInput 里按 Esc → 撤销待回滚(历史本就没动,纯清状态)。
  useEffect(() => {
    const onCancel = (e) => {
      const targetKey = e?.detail?.targetKey;
      const myKey = queueKeyFor(selectedSession);
      if (targetKey && targetKey !== myKey) return;
      setPendingEditRollback(null);
    };
    window.addEventListener('cgui:composer-cancel-edit', onCancel);
    return () => window.removeEventListener('cgui:composer-cancel-edit', onCancel);
  }, [selectedSession?.sessionId, selectedSession?.projectHash, setPendingEditRollback]);

  // Bug #6:重做一整轮 AI 回复。找 turn 之前最近的 user message,触发 handleRollback
  // (mode: 'message') — 等于 trim 到 user 之后 + 重发同一 prompt,让 AI 重新生成
  // (含重选/重调工具)。LLM 有随机性,不保证重做出"一模一样的工具序列",这是
  // 设计的:用户的诉求一般是"这轮回复(含工具调用)有问题,让 AI 换条路再试"。
  const handleRetryTurn = useCallback((turn) => {
    if (!turn || !turn.uuid) return;
    const all = [...messages, ...chatMessages];
    const turnIdx = all.findIndex((m) => m.uuid === turn.uuid);
    if (turnIdx === -1) return;
    let userMsg = null;
    for (let i = turnIdx - 1; i >= 0; i--) {
      if (all[i].type === 'user') { userMsg = all[i]; break; }
    }
    if (!userMsg) {
      confirmDialog('找不到该 AI 回复对应的用户消息,无法重做');
      return;
    }
    // 重做整轮:有文件快照就还原+重做;没有(非 git 项目/旧会话)则降级为只裁剪
    // 会话再重做,不能因为缺快照就 alert 中止(softFiles)。
    handleRollback(userMsg, { mode: 'both', softFiles: true });
  }, [messages, chatMessages, handleRollback]);

  // opts(r99):同一条链路的第二种用法 —— 不是"重做这个工具",而是"这个工具的输出被
  // 内容审核拒绝,裁掉它并换个方式继续"。停流/裁剪/refetch 那 40 行踩过 Bug8 全家坑,
  // 复制一份 = 复制一份将来会腐化的坑,所以只在三处分叉:
  //   contentRisk    —— 不走乐观截断(那会显示"正在重做此工具",而这条路径恰恰不重做)
  //   continuePrompt —— 顶掉"再执行一次该工具"的续跑指令,并且不注入 tool="X" 重试哨兵
  // 两者都不传时(既有「工具重做」两个调用点)行为逐字不变。
  const handleRetryTool = useCallback((turn, toolCall, opts = {}) => {
    if (!turn?.uuid || !toolCall?.id || !toolCall?.name) {
      confirmDialog('找不到该工具调用的 id，无法局部重做');
      return;
    }
    const sel = getLocalSession();
    const rtKey = queueKeyFor(sel); // r146:发起重做的会话键(异步落地前复查用)
    // r188b:重入守卫(与回退函数里的同一条):本会话已有一次回退在进行时不执行,排在乐观截断与一切副作用之前;
    // 不挂标记、不停流、不碰窗格状态、不通知调用方裁剪成功,只给一条带本会话键的提示。
    if (rollbackBusyFor(rollbackBusyRef.current, rtKey)) {
      setProviderSwitchNotice({ text: ROLLBACK_BUSY_NOTICE, ownerKey: rtKey });
      return;
    }
    const projectHash = sel?.projectHash || useStore.getState().selectedProject?.hash;
    if (!sel?.sessionId || !projectHash) {
      confirmDialog('缺少 sessionId 或 projectHash，无法局部重做工具');
      return;
    }

    // 乐观即时回退显示(只动显示,不动文件——按用户选择):立刻把展示内容裁到该
    // 工具调用之前,并给该 turn 打 _retryTrimToolId 标记,让 TurnBubble 在该工具处
    // 截断渲染 + 显示"正在重做此工具…"。随后服务端 trim + refetch 用真实裁剪结果
    // 覆盖,重跑以流式气泡出现在同一位置 → 读起来是"该工具在原位重跑",而非新发消息。
    // r99:内容审核回退不走乐观截断 —— `_retryTrimToolId` 会让 TurnBubble 显示
    // "正在重做此工具…",而这条路径恰恰是"不重做"。改用一条横幅说明正在做什么。
    // r182 / r188:该工具调用及之后都会被裁掉 → 留存副本只删停止时刻不早于该工具所在回合的(取不到回合时间
    // 则整表删),并记墓碑。删在裁剪成功之后(下面 IIFE 里):裁剪失败时会话文件没动,删掉的内容就回不来了。
    const rtCutTs = cutTsOf(turn.timestamp);
    // r217(接口 3.2):页面显示过的、该回合及其后的用户消息编号与要撤回的在途气泡编号,在乐观截断之前取。
    const rtSeenUuids = seenUuidsFrom({ uuid: turn.uuid }, chatMessagesRef.current, getLocalMessages(), renderLiveSteerItemsRef.current);
    const rtWithdrawUuids = withdrawUuidsFrom({ uuid: turn.uuid }, chatMessagesRef.current, liveSteerItemsRef.current);
    if (opts.contentRisk) {
      setProviderSwitchNotice({ text: '正在回退会话到该工具调用之前…' });
    } else {
      const curMsgs = getLocalMessages();
      const mi = curMsgs.findIndex((m) => m.uuid === turn.uuid);
      if (mi >= 0) {
        setLocalMessages([...curMsgs.slice(0, mi), { ...curMsgs[mi], _retryTrimToolId: toolCall.id }]);
        setChatMessages((prev) => prev.filter((m) => m.type === 'btw')); // 保留旁问气泡(本地注记)
      } else {
        setChatMessages((prev) => {
          const ci = prev.findIndex((m) => m.uuid === turn.uuid);
          return ci < 0 ? prev : [...prev.slice(0, ci), { ...prev[ci], _retryTrimToolId: toolCall.id }];
        });
      }
      setRetryActiveUuid(turn.uuid);  // 转圈指示器开;重跑内容一出现就清(下方 effect)
    }

    const input = JSON.stringify(toolCall.input || {}, null, 2).slice(0, 4000);
    // r99:内容审核那支绝不能复用下面的原文案 —— 让模型"再执行一次该工具"会立刻再产出
    // 同一段被拒内容 = 死循环;也不回贴原工具输入(那正是污染源)。
    const appendSystemPrompt = opts.continuePrompt || [
      'GUI 已把会话裁剪到某个工具调用之前。',
      `现在请重新执行 ${toolCall.name} 工具调用，并基于新的工具结果从当前位置继续。`,
      '不要重复已经保留在历史里的正文或更早的工具调用。',
      '如果原工具选择不合适，可以改用更合适的工具，但不要丢失原任务上下文。',
      '原工具输入如下：',
      '```json',
      input,
      '```',
    ].join('\n');
    (async () => {
      // r188:「回退进行中」标记(见 rollbackBusyRef 定义处):交给 resendReplacing 之前的所有出口在 finally 里清。
      const rtBusy = { key: rtKey }; // 只对发起重做的会话生效
      rollbackBusyRef.current = rtBusy;
      let rtHandedOff = false;
      try {
        // 顺序红线(r99-③):**先停在飞回合,再改会话文件**。反过来的话,被截断的 jsonl
        // 会被仍在跑的进程继续追加(它内存里还是旧上下文)—— 刚裁掉的内容原样写回,
        // 用户点了回退却发现污染还在。等停止有超时兜底(控制类调用绝不无限等,
        // memory: 停止链路 await interrupt 会挡住兜底)。
        // r188:停止带上能证明的回合身份(与 handleStop 同一个 resolveStopOwner),后端停下后等回合记录结算
        // 才回话 —— 原来不带身份,后端受理就回话,页面紧接着裁剪,回合记录没结算 → 必被 SESSION_RUNNING 拒绝。
        // 进程号与身份在中止本地流之前、本函数开始的同步段里取(等待之后不再读窗格 ref)。
        const _rtPid = activeProcRef.current || backgroundPidRef.current;
        const _rtOwner = _rtPid ? resolveStopOwner({
          pid: _rtPid,
          recordedPid: activeProcOwnerRef.current?.pid,
          recordedOwner: activeProcOwnerRef.current?.owner,
          backgroundPid: backgroundPidRef.current,
          currentSessionId: sel.sessionId,
        }) : null;
        // r217(接口 3.2)① 预览(probe:true,命令行先校验一次):失败即结束 —— 不停回合、不改文件,走下面的失败出口。
        const rtParams = { projectHash, toolUseId: toolCall.id, ...(rtSeenUuids ? { seenUuids: rtSeenUuids } : {}) };
        const pv = await previewHistoryOp(sel.sessionId, 'trim-before-tool', rtParams);
        if (!pv.ok) throw new Error(pv.error || pv.status);
        // ② 停回合:预览之后窗格可能已切走,只在仍是发起重做的会话时停(切走了就不停,回合还在跑时提交按 SESSION_RUNNING 失败)。
        if (paneStillOn(rtKey)) {
          killedRef.current = true; // 编辑重发(trim 分支)=停当前回合(POST /stop)→ finally 收后台化子代理
          if (abortRef.current) { try { abortRef.current.abort(); } catch {} }
          // Bug8 同批(调研点名:同一个病换个入口):被杀 pid 记账 + 后台态真发 /stop +
          // 立即清后台标记,三件事与 handleRollback / handleStop 同款。
          if (_rtPid) stoppedPidsRef.current.add(String(_rtPid));
          activeProcRef.current = null;
          setBackgroundPid(null);
          backgroundPidRef.current = null;
          if (_rtPid) {
            setProviderSwitchNotice({ text: ROLLBACK_STOPPING_NOTICE, ttlMs: ROLLBACK_STOPPING_NOTICE_MS, ownerKey: rtKey });
            // 编辑重发=全杀(hard):进程内存上下文与回退后的对话已分叉,留活任务会答非所问。最多等 5 秒。
            await stopTurnAndWait({ pid: _rtPid, owner: _rtOwner, fetchImpl: fetch, withdrawUuids: rtWithdrawUuids, cancelQueued: cancelQueuedFor(pv.preview) });
          }
        }

        // ③ 提交。r188:遇 SESSION_RUNNING / SESSION_CHANGED 重新预览再提交(最多约 6 秒)。
        markSelfWrite(sel.sessionId);
        const tr = await runHistoryOpSettled(sel.sessionId, 'trim-before-tool', { ...rtParams }, { runOp: runHistoryOp });
        markSelfWrite(sel.sessionId);
        if (!tr.ok) throw new Error(tr.error || tr.status);
        // r188:裁剪成功才删留存副本(只删停止时刻不早于截断点的)。磁盘已裁,与窗格是否还在本会话无关,
        // 所以放在切走复查之前。被这次操作中止的那条流的半截在等停止期间已进表,在这里一并删掉。
        for (const k of new Set([rtKey, sel.sessionId].filter(Boolean))) dropRetainedSince(k, rtCutTs);
        // r188:裁剪已成功(乐观截断早已画好),撤掉「正在停止」提示 —— 只在当前显示的仍是它时撤。
        setProviderSwitchNotice((cur) => (cur?.text === ROLLBACK_STOPPING_NOTICE ? null : cur));
        // r146 R3 同族:等停止 / 裁剪期间切走了 —— 后续窗格动作与重跑一律放弃(重跑会发进别的会话)。
        if (!paneStillOn(rtKey)) return;
        // r99b(Windows 审查中-1):截断真正成功后才通知调用方 —— Windows 上 rename 覆盖被
        // 占用的文件会 EPERM,失败时不该把"本会话唯一一次自动回退"的机会烧掉。
        opts.onTrimmed?.();

        updateStreaming(false);
        setStreamingText('');
        setStreamingThinking('');
        setStreamingToolCalls([]);
        setStreamToolResultIds(EMPTY_ARRAY);
        setStreamingBlocks([]);
        setAbsorbedSteers(EMPTY_ARRAY);
        setStreamHistCutoff(null); // BF-1:同上,截断随中止的流作废
        try { await fetchMessagesForTab(sel.sessionId, projectHash, { silent: true }); } catch {}

        // Bug8:同 handleRollback —— forceSend 绕门 + 发前轮询等停止落地。
        // r99-②:传了 continuePrompt 就【不注入重试哨兵】—— `tool="X"` 那句是明确的
        // "把这个工具再跑一遍",与"换个方式继续"的续跑指令正面打架。外层标签保留是因为
        // 隐藏哪些消息由服务端 session-reader 的标签白名单决定(本轮服务端零 diff),
        // 去掉它这条消息刷新后会变成一个用户看不懂的可见气泡。
        // ponytail: 标签名沿用既有白名单;要换成语义中立的标签得先改 session-reader。
        rtHandedOff = true; // r188:标记交给 resendReplacing,由它在重发发出或放弃时清
        resendReplacing(
          opts.continuePrompt
            ? `<cgui-tool-retry>${opts.continuePrompt}</cgui-tool-retry>`
            : `<cgui-tool-retry tool="${toolCall.name}">继续</cgui-tool-retry>`,
          { appendSystemPrompt, hiddenUserMessage: true },
          rtBusy,
        );
      } catch (err) {
        confirmDialog(opts.contentRisk ? '回退失败：' + err.message : '工具局部重做失败：' + err.message);
        setRetryActiveUuid(null);  // 关指示器,避免失败后一直转
        // 乐观截断已改了显示;失败则刷新回真实状态,避免停在半截视图。
        try { await fetchMessagesForTab(sel.sessionId, projectHash, { silent: true }); } catch {}
      } finally {
        if (!rtHandedOff && rollbackBusyRef.current === rtBusy) rollbackBusyRef.current = null;
      }
    })();
  }, [getLocalSession, fetchMessagesForTab, getLocalMessages, setLocalMessages, resendReplacing, paneStillOn]);

  // AZ11:给 memo 的 MessageList 传【引用稳定】的回调。原始 handleRollback/handleRetryTurn
  // 的 deps 含 messages/chatMessages → 流式中每 token 都会换新身份 → 直接传会让 memo
  // 每帧失效(=没 memo)。用 ref 包一层:身份恒定,内部调最新实现。
  const handleRetryTurnRef = useRef(null);
  useEffect(() => { handleRetryTurnRef.current = handleRetryTurn; }, [handleRetryTurn]);
  const handleRetryToolRef = useRef(null);
  useEffect(() => { handleRetryToolRef.current = handleRetryTool; }, [handleRetryTool]);
  const stableRetryTurn = useCallback((turn) => handleRetryTurnRef.current?.(turn), []);

  // r99-①b:本窗格里已经自动回退过内容审核的会话(按 sessionId 记,分屏与切会话都不串)。
  // 只为挡住"第二次自动回退覆盖 .bak"这一件事,不落盘 —— 刷新后重来一次是可接受的。
  const [riskRewoundSids, setRiskRewoundSids] = useState({});

  // r99:服务商内容审核拒绝 → 回退到污染源之前并让模型换个方式继续。
  // 锚点 = 最后一个已拿到 result 的 tool_use(见 utils/contentRisk.js);回退复用下方
  // 那条既有链路的纯截断(写 .bak),不压缩 —— 压缩要一两分钟,且会把被拒内容摘要
  // 进上下文 = 没解决问题。锚点是启发式,可能猜错,所以确认框里把工具名 + 入参亮出来。
  // deps 只留 getLocalMessages:直接依赖那个回调会让流式期每 token 换身份。
  const runContentRiskRewind = useCallback(async () => {
    const msgs = getLocalMessages();
    const anchor = locateRiskAnchor(msgs);
    const sid = getLocalSession()?.sessionId || '';
    const rewoundOnce = !!sid && !!riskRewoundSids[sid];
    // 退化三种情形,共用既有「重新编辑」(点击这一刻不改任何文件,按发送才真裁剪、
    // 按 Esc 全身而退)—— 所以不弹确认框,与今天的「重新编辑」一致:
    //   ① 没有工具输出可退;
    //   ② 锚点之后还有用户消息:污染完全可能就在那条消息里,原样自动重发只会再被拒
    //      (r99-①a);放回输入框让用户改写,由他决定发什么;
    //   ③ 本会话已经自动回退过一次:服务端截断写的 .bak 是固定路径,再回退一次
    //      会覆盖第一次的备份 = 原始历史不可恢复(r99-①b)。一次为限,之后只给
    //      "放回输入框"和"新开会话"。
    if (!anchor || anchor.carryText || rewoundOnce) {
      const ui = lastUserIndex(msgs);
      if (ui === -1) { confirmDialog('会话里没有可回退的消息，请新开会话。'); return; }
      const why = rewoundOnce
        ? '本会话已自动回退过一次，再次被拒说明触发内容在更早的位置或在你自己的消息里，不再自动回退（继续回退会覆盖上一次的 .bak 备份）。'
        : anchor
        ? '报错之后你又发过消息，直接原样重发大概率仍被拒绝。'
        : '未找到可回退的工具输出。';
      setProviderSwitchNotice({ text: why + '最后一条消息已放回输入框，改写后按发送才会回退会话；按 Esc 取消则会话不变。' });
      handleRollbackRef.current?.(msgs[ui], { mode: 'edit' });
      return;
    }
    const inputPreview = (() => { try { return JSON.stringify(anchor.toolInput ?? {}).slice(0, 120); } catch { return ''; } })();
    const ok = await confirmDialog(
      `将回退到工具调用 ${anchor.toolName}(${inputPreview})之前：该工具调用、它的输出，以及其后的全部对话都会从会话记录中移除，改写前会写入 .bak 备份。`
      + '\n\n回退后会让模型换一种方式继续原任务。本会话只会自动回退这一次（再回退会覆盖备份）。'
      + '\n\n本操作不生成摘要、不压缩。是否继续？',
      { danger: true });
    if (!ok) return;
    handleRetryToolRef.current?.(
      { uuid: anchor.turnUuid },
      { id: anchor.toolUseId, name: anchor.toolName, input: anchor.toolInput },
      {
        contentRisk: true,
        continuePrompt: RISK_CONTINUE_PROMPT,
        // r99b:只在截断成功后才记"已回退过一次"(截断失败时保留重试机会)。
        onTrimmed: () => { if (sid) setRiskRewoundSids((prev) => ({ ...prev, [sid]: true })); },
      },
    );
  }, [getLocalMessages, getLocalSession, riskRewoundSids]);

  // r99:新开会话并把最后一条用户消息预填进输入框。转 draft 那段与 ctxOverflow 横幅同源
  // (转 draft 不改任何会话文件)。composer-fill 按 targetKey 过滤,必须等新 draft key
  // 渲染落地后再发,否则预填落进旧窗格(同 cgui:add-project 的 60ms)。
  const newSessionWithLastUser = useCallback(() => {
    const msgs = getLocalMessages();
    const ui = lastUserIndex(msgs);
    const carry = ui === -1 ? '' : msgs[ui].text;
    const _s = getLocalSession();
    if (!_s) return;
    const _nd = newDraftId();
    const targetKey = queueKeyFor({ projectHash: _s.projectHash, draftId: _nd });
    useStore.getState().migrateSessionKey?.(_s.sessionId || '', targetKey);
    setSelectedSession({ ..._s, sessionId: null, draft: true, draftId: _nd });
    setChatMessages([]);
    useStore.getState().setPaneMessages(tabIndex, []);  // 转 draft 必清 pane 历史归属
    if (carry) setTimeout(() => window.dispatchEvent(new CustomEvent('cgui:composer-fill', { detail: { text: carry, targetKey } })), 60);
  }, [getLocalMessages, getLocalSession, setSelectedSession, tabIndex]);

  // 按钮文案随锚点在不在而变 —— 按钮绝不写"回退工具输出"却去做别的事。
  // 判据与 runContentRiskRewind 的退化条件逐字对齐:有后续用户消息、或本会话已回退过
  // 一次,都不再提供自动回退,按钮相应变成「放回输入框」。
  const contentRiskAnchor = useMemo(() => {
    const sid = selectedSession?.sessionId || '';
    if (sid && riskRewoundSids[sid]) return null;
    const a = locateRiskAnchor(messages);
    return a && !a.carryText ? a : null;
  }, [messages, riskRewoundSids, selectedSession?.sessionId]);

  // r176:接口报错下方动作区的共用参数(本地副本与历史回合各画一份,处理函数同一套)。
  const apiErrorActionProps = {
    mobileChrome,
    sessionId: selectedSession?.sessionId || null,
    projectHash: selectedSession?.projectHash,
    repairReport: selectedSession?.sessionId ? (repairHints[selectedSession.sessionId]?.report || null) : null,
    onOpenRepair: setRepairModal,
    riskRewound: !!(selectedSession?.sessionId && riskRewoundSids[selectedSession.sessionId]),
    contentRiskAnchor,
    onContentRiskRewind: runContentRiskRewind,
    onNewSessionWithLastUser: newSessionWithLastUser,
  };
  // r176:落盘的最后一个回合是接口报错(后端带出的 apiError 标记 / 老文件的 <synthetic> 兜底)→
  // 在它下面接着显示动作。本地还有用户消息或回合副本时不派生:本回合的副本自己带动作
  // (交接那一帧副本被认领、从 renderChat 消失,这里同一帧接上),新发的消息还没回复时旧报错不再挂。
  const historyApiErrorUi = useMemo(() => {
    if (renderChat.some((m) => m.type === 'user' || m.type === 'turn')) return null;
    return deriveHistoryApiErrorUi(peerPlacement.list);
  }, [renderChat, peerPlacement]);

  // /branch 分叉:从当前会话 fork 出一条新线,打开到本窗格,原会话不动。
  // 传 upToUuid(某条消息的 jsonl uuid)则【精确分叉】——新会话只保留到该消息所在回合
  // 为止的上下文,丢弃其后的对话,便于从中途换个方向重试。不传则整会话复制(在最后一条
  // 分叉即等价)。live/流式气泡的 uuid(streaming / chat-*)不在 jsonl 里,一律当整会话分叉。
  const forkCurrentSession = useCallback(async (upToUuid) => {
    const st = useStore.getState();
    const sess = st.paneSessions?.[tabIndex];
    if (!sess?.sessionId) { await confirmDialog('草稿会话尚未开始,无法分叉'); return; }
    // 本入口分支的永远是【本窗格】这条会话:直接读本窗格的运行态。两个都要看 ——
    // 只查 streamingRef 会漏"转后台"那半(v0.2.191 漏判律)。
    if (streamingRef.current || backgroundPidRef.current) {
      if (!(await confirmDialog(FORK_RUNNING_CONFIRM, { confirmText: '继续分叉' }))) return;
    }
    const anchor = (typeof upToUuid === 'string' && !upToUuid.startsWith('chat-') && upToUuid !== 'streaming') ? upToUuid : null;
    // r222:同一源会话已有分叉在进行时忽略重复点击;标题在请求前算好随请求发出(服务端写进新会话记录)。
    if (!beginFork(sess.sessionId)) return;
    try {
      const title = forkTitleFor(useStore.getState(), sess);
      const res = await fetch('/api/fork', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sess.sessionId, projectHash: sess.projectHash, ...(anchor ? { upToUuid: anchor } : {}), title }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.newSessionId) { await confirmDialog('分叉失败：' + (data.error || res.status)); return; }
      const fork = { sessionId: data.newSessionId, projectHash: sess.projectHash, projectPath: sess.projectPath, firstPrompt: sess.firstPrompt, model: sess.model };
      // 与侧栏分支按钮同待遇:标题「分支N」标识 + 继承 model/effort/权限。之前这里
      // 三样全缺 → 用户分不清窗口里是不是 fork(标题一模一样),列表也迟迟不出现。
      adoptFork(st, sess, data.newSessionId, title);
      // r146 R5:await 之后按窗格当前位置写(确认弹窗 / 请求期间关掉左边窗格,位置号会左移)。
      const _pi = paneIndexNow();
      if (_pi < 0) return;
      const st2 = useStore.getState();
      if (_pi === 0 && st2.paneCount === 1) st2.setSelectedSession(fork);
      else st2.setPaneSession(_pi, fork);
      // 锚点分叉的历史被截断,必须重拉;不拉的话窗格还挂着源会话的完整消息列表
      st2.fetchMessages(data.newSessionId, sess.projectHash, { tab: _pi, silent: true });
      // 列表立刻可见:打包版禁用了文件 watcher,新 jsonl 不会自动触发侧栏刷新
      if (st.selectedProject?.hash === sess.projectHash) st.fetchSessions(sess.projectHash, { silent: true });
    } catch (e) { await confirmDialog('分叉失败：' + String(e.message || e)); }
    finally { endFork(sess.sessionId); }
  }, [tabIndex, paneIndexNow]);
  const stableRetryTool = useCallback((turn, toolCall) => handleRetryToolRef.current?.(turn, toolCall), []);
  const stableRollback = useCallback((msg, opts) => handleRollbackRef.current?.(msg, opts), []);

  // r345: 当前窗格支线元数据、所属主会话面包屑、自动首句发送、从此开支线、引用到主输入框与 /btw 升级桥
  const currentSideBranch = useStore((s) => (
    selectedSession?.sessionId ? (s.sideBranchesById?.[selectedSession.sessionId.toLowerCase()] || null) : null
  ));
  const sideBranchParentCustomTitle = useStore((s) => (
    currentSideBranch?.parentSessionId ? s.customTitles?.[currentSideBranch.parentSessionId] : undefined
  ));
  const sideBranchParentAutoTitle = useStore((s) => (
    currentSideBranch?.parentSessionId ? s.autoTitles?.[currentSideBranch.parentSessionId] : undefined
  ));
  const sideBranchParentTitle = useMemo(() => {
    if (!currentSideBranch?.parentSessionId) return '';
    const loaded = useStore.getState().findSessionObject(currentSideBranch.parentSessionId, currentSideBranch.projectHash);
    return (
      sideBranchParentCustomTitle
      || loaded?.customTitle
      || sideBranchParentAutoTitle
      || loaded?.aiTitle
      || loaded?.firstPrompt
      || `主会话 ${currentSideBranch.parentSessionId.slice(0, 8)}`
    );
  }, [currentSideBranch?.parentSessionId, currentSideBranch?.projectHash, sideBranchParentCustomTitle, sideBranchParentAutoTitle]);

  // /side <问题> 切至新支线后自动触发首句发送
  useEffect(() => {
    const sidLow = selectedSession?.sessionId?.toLowerCase();
    if (!sidLow || !pendingSideBranchInitialPrompt.has(sidLow)) return;
    const initialQ = pendingSideBranchInitialPrompt.get(sidLow);
    pendingSideBranchInitialPrompt.delete(sidLow);
    if (!initialQ) return undefined;
    const timer = setTimeout(() => { handleSendRef.current?.(initialQ); }, 60);
    return () => clearTimeout(timer);
  }, [selectedSession?.sessionId]);

  const returnToSideBranchParent = useCallback(() => {
    if (!currentSideBranch?.parentSessionId) return;
    const st = useStore.getState();
    const parentSid = currentSideBranch.parentSessionId;
    const parentLow = parentSid.toLowerCase();
    const curCount = Math.max(1, Math.min(6, st.paneCount | 0));
    const existingIdx = st.paneSessions.slice(0, curCount).findIndex((p) => p?.sessionId?.toLowerCase() === parentLow);
    if (existingIdx >= 0) {
      st.setViewingAgent(existingIdx, null);
      st.setActiveTabIndex(existingIdx);
      return;
    }
    const loaded = st.findSessionObject(parentSid, currentSideBranch.projectHash) || {
      sessionId: parentSid,
      projectHash: currentSideBranch.projectHash,
      projectPath: selectedSession?.projectPath || selectedProject?.path || '',
    };
    const idx = paneIndexNow();
    if (idx < 0) return;
    st.setPaneSession(idx, loaded);
    st.setViewingAgent(idx, null);
    st.setActiveTabIndex(idx);
  }, [currentSideBranch?.parentSessionId, currentSideBranch?.projectHash, selectedSession?.projectPath, selectedProject?.path, paneIndexNow]);

  const openSideBranchAtTurn = useCallback(async (upToUuid) => {
    const st = useStore.getState();
    const sess = st.paneSessions?.[paneIndexNow()];
    if (!sess?.sessionId || sess?.draft) {
      st.showSideBranchNotice({ tone: 'warn', text: '草稿会话尚未开始，无法派生支线会话。' });
      return;
    }
    const anchor = (typeof upToUuid === 'string' && !upToUuid.startsWith('chat-') && upToUuid !== 'streaming') ? upToUuid : null;
    const projectHash = sess.projectHash || selectedProject?.hash || '';
    const res = await st.createSideBranch({
      parentSessionId: sess.sessionId,
      projectHash,
      ...(anchor ? { upToUuid: anchor } : {}),
    });
    if (!res?.ok) {
      if (!res?.busy) st.showSideBranchNotice({ tone: 'error', text: res?.error || '创建支线会话失败' });
      return;
    }
    st.openSessionInSplit(
      { sessionId: res.sessionId, projectHash, projectPath: sess.projectPath || selectedProject?.path || '', firstPrompt: res.title },
      { sourcePaneIndex: paneIndexNow(), projectHash },
    );
  }, [paneIndexNow, selectedProject?.hash, selectedProject?.path]);

  const quoteToParent = useCallback(async (rawText) => {
    const content = String(rawText || '').trim();
    if (!content || !currentSideBranch?.parentSessionId) return;
    const st = useStore.getState();
    const check = await st.verifyParentTargetBeforeBringBack(currentSideBranch);
    if (!check.ok) {
      const msg = check.reason === 'archived'
        ? '所属主会话已归档，暂不可用，无法直接引用到主输入框。可复制到剪贴板保存。'
        : (check.reason === 'deleted'
          ? '所属主会话已删除或不存在，当前支线已自动解绑。可复制到剪贴板保存。'
          : '核验所属主会话状态失败，请稍后重试。');
      st.showSideBranchNotice({ tone: 'warn', text: msg, copyText: content });
      return;
    }
    const branchTitle = sessionTitle || '支线会话';
    const quoted = `【引用自支线「${branchTitle}」】\n${content}`;
    await st.fillSessionComposer(currentSideBranch.parentSessionId, {
      text: quoted,
      append: true,
      projectHash: currentSideBranch.projectHash,
      focusSession: true,
      fallbackSession: check.parent || null,
    });
  }, [currentSideBranch, sessionTitle]);

  const promoteBtwToSideBranch = useCallback(async (thread) => {
    const st = useStore.getState();
    const sess = st.paneSessions?.[paneIndexNow()];
    if (!sess?.sessionId || sess?.draft) {
      return { ok: false, error: '当前会话尚未落盘，无法转为支线会话' };
    }
    const validPairs = (Array.isArray(thread) ? thread : []).filter((m) => m && !m.pending && !m.error && (m.question || m.text));
    if (validPairs.length === 0) {
      return { ok: false, error: '暂无完整的旁问问答可转为支线' };
    }
    const projectHash = sess.projectHash || selectedProject?.hash || '';
    const firstQ = String(validPairs[0].question || '').trim();
    const draftTitle = firstQ ? `${firstQ.slice(0, 48)} · 支线` : undefined;
    const res = await st.createSideBranch({
      parentSessionId: sess.sessionId,
      projectHash,
      ...(draftTitle ? { title: draftTitle } : {}),
    });
    if (!res?.ok) {
      return { ok: false, error: res?.error || '创建支线会话失败，请稍后重试' };
    }
    const draftBody = validPairs
      .map((m) => `【原旁问】${String(m.question || '').trim()}\n【旁问回复】${String(m.text || '').trim()}`)
      .join('\n\n')
      + '\n\n请基于以上旁问继续深入分析：';
    const newBranchObj = {
      sessionId: res.sessionId,
      projectHash,
      projectPath: sess.projectPath || selectedProject?.path || '',
      firstPrompt: res.title || firstQ,
    };
    const idx = paneIndexNow();
    if (idx < 0) return { ok: false, error: '目标窗格已关闭' };
    // 先预写新支线草稿键，确保 ChatInput 切换到新 draftKey 首帧即可从 localStorage 同步装载，杜绝 effect 竞态清零
    try { localStorage.setItem(`cgui-draft:${res.sessionId}`, draftBody); } catch {}
    // 先切入新支线并确认写入承接草稿，全部成功后返回 ok:true 再由 BtwWindow 收起浮窗
    st.setPaneSession(idx, newBranchObj);
    st.setViewingAgent(idx, null);
    st.setActiveTabIndex(idx);
    await st.fillSessionComposer(res.sessionId, {
      text: draftBody,
      append: false,
      projectHash,
      focusSession: false,
      fallbackSession: newBranchObj,
    });
    return { ok: true, sessionId: res.sessionId };
  }, [paneIndexNow, selectedProject?.hash, selectedProject?.path]);

  const lastAssistantTextForBranch = useMemo(() => {
    const extractFromTurn = (m) => {
      if (!m || m.type !== 'turn') return '';
      if (Array.isArray(m.text) && m.text.length > 0) return m.text.join('\n').trim();
      if (Array.isArray(m.blocks)) {
        return m.blocks.filter((b) => b?.type === 'text' && b.content).map((b) => b.content).join('\n').trim();
      }
      return '';
    };
    const liveList = Array.isArray(renderChat) ? renderChat : [];
    for (let i = liveList.length - 1; i >= 0; i -= 1) {
      const t = extractFromTurn(liveList[i]);
      if (t) return t;
    }
    const histList = Array.isArray(peerPlacement?.list) ? peerPlacement.list : [];
    for (let i = histList.length - 1; i >= 0; i -= 1) {
      const t = extractFromTurn(histList[i]);
      if (t) return t;
    }
    return '';
  }, [renderChat, peerPlacement]);

  // r119 流式气泡元素记忆化。**必须挂在 hook 区**(下面有早 return,放后面会被判"条件调用 hook")。
  // 理由:停止反馈之类的状态变化与正文无关,若每次都重建 <TurnBubble> 元素,React 会把整份
  // 累积正文重新渲染一遍(整份 markdown 重解析 = 实测 1.4MB 约 320ms 解析 + 等量 React 协调),
  // 停止按钮的变化排在这条长任务后面才画出来 —— 就是用户说的"点了没反应"。依赖里放的都是
  // "正文/段结构变了才会换身份"的值(streamingBlocks 恒为新数组 ⇒ 正文变就重算);
  // steer 气泡用 ref 取最新渲染函数,避免闭包过期。
  const renderSteerBubbleRef = useRef(renderSteerBubble);
  renderSteerBubbleRef.current = renderSteerBubble;
  // r191:重接尾巴。独立小组件、不并进历史回合(历史列表不随流逐帧重渲);退场在渲染期算,
  // 与历史换上新内容同一帧。headless:与那一轮接着往下写,不另起摘要行。
  const reattachTailView = useMemo(() => {
    if (!reattachTail || reattachTail.owner !== sessionQueueKey) return null;
    const vis = visibleTailBlocks(reattachTail, streamingBlocks, messages);
    if (!vis.length) return null;
    return (
      <div data-turn-role="reattach-tail">
        <StripRoundContext.Provider value={{ forceOpen: true, headless: true, summary: null }}>
          <TurnBubble turn={{
            uuid: 'reattach-tail', type: 'turn', timestamp: new Date().toISOString(), model: streamingModel,
            text: [], thinking: [], toolCalls: [],
            blocks: vis.map((b) => ({ type: b.type, content: b.content })),
            usage: null,
          }} />
        </StripRoundContext.Provider>
      </div>
    );
  }, [reattachTail, streamingBlocks, messages, sessionQueueKey, streamingModel]);
  const liveStreamBubble = useMemo(
    () => (liveSteerSegments || [{ blocks: streamingBlocks, steer: null }]).map((seg, si, segs) => {
      const first = si === 0;
      // 空段不画空壳气泡(点 ⚡ 时若一个块都还没产出,切口就在 0)
      const hasContent = seg.blocks.length > 0
        || (first && !!(streamingText || streamingThinking || streamingToolCalls.length > 0));
      return (
        <React.Fragment key={seg.steer?.steerId || `seg-${si}`}>
          {hasContent && (
            <StripRoundContext.Provider value={liveSteerSegments
              // 首段之外的段不渲染摘要行(headless),整轮恒 1 条头行;
              // forceOpen:非末段的哨兵是 'streaming-<i>',isLiveStream 为假,
              // 不强制展开就会在切口在途时画成收起(口径 3 要求整轮展开)。
              ? { forceOpen: true, headless: si > 0, summary: liveSteerSummary }
              : { forceOpen: false, headless: false, summary: null }}>
              <TurnBubble turn={{
                // 'streaming' 是 TurnBubble 的"这条还在产出"哨兵(头像转、入场动画、
                // isLive)。新内容只会追加到【最后一段】,所以哨兵给它;切口之前的
                // 段已经定型,拿到 streaming-<i> 就不再转圈。
                uuid: si === segs.length - 1 ? 'streaming' : `streaming-${si}`, type: 'turn', timestamp: new Date().toISOString(), model: streamingModel,
                // legacy 三件套只属于第一段:不发 partial stream_event 的 provider
                // 没有 blocks 可切,内容全在这里,复制到每段就是重复渲染。
                text: first && streamingText ? [streamingText] : [],
                thinking: first && streamingThinking ? [streamingThinking] : [],
                toolCalls: first ? streamingToolCalls.map((tc) => ({ ...tc, category: 'call' })) : [],
                blocks: seg.blocks,
                // r152a:折叠条右侧的整回合用时,与橙色状态行同一起点(ref 不进 useMemo 依赖:
                // 它在发送时就已写好,块一到这里就会重算)。
                startedAt: streamStartRef.current,
                usage: null,
                // 已完成的子代理各自那条金额(键 = toolUseId,见 liveSubUsageTurn)。
                subUsage: liveSubUsageTurn,
              }} />
            </StripRoundContext.Provider>
          )}
          {seg.steer && renderSteerBubbleRef.current(seg.steer)}
        </React.Fragment>
      );
    }),
    [streamingBlocks, streamingText, streamingThinking, streamingToolCalls, liveSteerSegments, streamingModel, liveSubUsageTurn],
  );
  // r157:流式气泡外的「实时状态行宿主」context(值变了只重渲订阅它的 CoworkBlocks,不打穿上面的记忆化)。
  // 是否由工作组头行承载走唯一判定 isLiveLineHostedByGroup;blocks 取最后一段(新内容只追加到它,
  // 也只有它是 'streaming' 哨兵 = isLive),与气泡里 CoworkBlocks 拿到的是同一份。
  const liveChatMode = useStore((s) => s.chatMode);
  const liveCompacting = !!liveStatus?.compacting;
  const liveHostValue = useMemo(() => ({ stopping, compacting: liveCompacting }), [stopping, liveCompacting]);
  const liveHostBlocks = liveSteerSegments ? (liveSteerSegments[liveSteerSegments.length - 1]?.blocks || []) : streamingBlocks;
  const liveLineHosted = isLiveLineHostedByGroup({ blocks: liveHostBlocks, stopping, compacting: liveCompacting, chatMode: liveChatMode });
  // r186:重接(reattachStream:历史回合画在跑的那一轮)时,找出那一轮在历史里的回合,由它最后一个工作组的头行
  // 承载实时状态行(判定见 utils/reattachLiveHost.js,认不准返回 null = 退回底部独立状态行)。
  // 条目顺序与页面一致:MessageList 的历史在前,下面 renderChat 里实际画出来的本地条目在后。
  // r201:再往后是页面画在它们之后的两样 —— 还没写进会话文件的「已并入」兜底气泡({!liveTurnVisible && liveSteerItems.map(renderSteerBubble)})
  // 与重接尾巴({!liveTurnVisible && reattachTailView}),同样按页面顺序补进条目:兜底气泡记成用户消息条目,尾巴记成尾巴条目。
  // 判定遇到它们返回 null,实时行退回底部独立状态行(画在两者之后),不再挂在它们上面那个历史回合的头行上、落到页面中间。
  // 尾巴元素每个流式片段都换身份,依赖里只放「尾巴画没画」的布尔值,免得这个记忆化每帧重算。
  const reattachTailShown = !liveTurnVisible && reattachTailView != null;
  const reattachStreamToolIds = useMemo(() => {
    if (!(liveVisible && isStreaming && reattachStream)) return EMPTY_ARRAY;
    if (!streamingToolCalls.length) return streamToolResultIds;
    const callIds = streamingToolCalls.map((tc) => tc?.id).filter(Boolean);
    if (!streamToolResultIds.length) return callIds;
    return [...callIds, ...streamToolResultIds];
  }, [liveVisible, isStreaming, reattachStream, streamingToolCalls, streamToolResultIds]);
  const reattachEntries = useMemo(() => {
    if (!(liveVisible && isStreaming && reattachStream)) return null;
    const shownLocal = renderChat.filter((m) => m.type !== 'btw' && !peerPlacement.placed.has(m.uuid) && !peerMerge.taken?.has(m.uuid));
    const shownSteer = liveTurnVisible ? [] : renderLiveSteerItems.map((item) => ({ type: 'user', uuid: item.steerId }));
    const shownTail = reattachTailShown ? [{ type: REATTACH_TAIL_ENTRY_TYPE, uuid: 'reattach-tail' }] : [];
    return [...peerPlacement.list, ...shownLocal, ...shownSteer, ...shownTail];
  }, [liveVisible, isStreaming, reattachStream, renderChat, peerPlacement, peerMerge, liveTurnVisible, renderLiveSteerItems, reattachTailShown]);
  const reattachHostUuid = useMemo(() => (
    reattachEntries
      ? pickReattachHostTurn(reattachEntries, {
          streamToolIds: reattachStreamToolIds,
          stopping, compacting: liveCompacting, chatMode: liveChatMode,
        })
      : null
  ), [reattachEntries, reattachStreamToolIds, stopping, liveCompacting, liveChatMode]);
  // r307:定位当前运行中的重接回合(不限折叠头承载,含聊天模式/末段正文/停止中/压缩中/带尾巴),
  // 供 TurnBubble 隐藏未完成回合的中间态用量与重做按钮。
  const reattachActiveUuid = useMemo(() => (
    reattachEntries
      ? pickReattachActiveTurn(reattachEntries, { streamToolIds: reattachStreamToolIds })
      : null
  ), [reattachEntries, reattachStreamToolIds]);
  // 词取自重新接上的流(与原来底部那行同源同函数);流里还什么都没有(「连接中」)时不给词,
  // 由头行按历史里这一组的 blocks 取词 —— 历史已经证明这一轮有产出,头行写「连接中」不对。
  const reattachLabel = reattachHostUuid ? streamingLineLabel({
    blocks: streamingBlocks, thinking: streamingThinking, text: streamingText, toolCalls: streamingToolCalls,
    sawModelOutput, stopping, compacting: liveCompacting,
  }) : null;
  const reattachLabelUse = reattachLabel && reattachLabel.phase !== 'connecting' ? reattachLabel : null;
  const reattachLabelKey = reattachLabelUse ? `${reattachLabelUse.phase}\u0000${reattachLabelUse.verb}\u0000${reattachLabelUse.object || ''}` : '';
  const reattachHeadExtra = useMemo(() => <LastUpdateAgo getAt={getHistFreshAt} />, [getHistFreshAt]);
  const reattachStartedAt = streamStartRef.current;
  // 值只在词 / 停止 / 压缩 / 起点变化时换身份:MessageList 是 memo 的,流式每帧不打穿它。
  // 依赖里用拼出来的词键 reattachLabelKey 代替 reattachLabelUse 对象:streamingLineLabel 每次渲染都返回新对象,
  // 直接放对象会让这个 useMemo 每帧都换身份;词键只在阶段 / 动词 / 对象文字真的变了才变。
  const reattachHostValue = useMemo(() => (reattachHostUuid ? {
    reattach: true, stopping, compacting: liveCompacting,
    label: reattachLabelUse, startedAt: reattachStartedAt, headExtra: reattachHeadExtra,
  } : null), [reattachHostUuid, stopping, liveCompacting, reattachLabelKey, reattachStartedAt, reattachHeadExtra]); // eslint-disable-line react-hooks/exhaustive-deps

  // r148 P6:会话汇总(费用 / 工具调用数 / 用过的模型)记忆化 —— 只在消息列表、provider 或查价数据变了才重算。
  // 原来这三样在下面的提前 return 之后做普通计算:会话组件每渲染一次(流式时每帧一次)就把全部历史消息
  // 过一遍、逐条查价。**必须放在这里(提前 return 之前)**:return 之后加 hook 会在切会话(loading 切换)时
  // 因 hook 数量变化而整页白屏。算法与求和顺序一字未改(先定稿消息、后本地派生条目)。
  // pricingVersion:查价读的三样数据(官方价目 / 用户单价 / 官方计费方式)是异步到达的,到了要重算。
  const pricingVersion = useSyncExternalStore(subscribePricingVersion, getPricingVersion, getPricingVersion);
  // r148 P8:启动时的价目加载延后了;这一格只要开着一条会话(要显示金额)就立刻确保有价目,不等启动闸。
  useEffect(() => { if (selectedSession?.sessionId) ensurePricingCatalog(); }, [selectedSession?.sessionId]);
  // r151l 窄复审②:费用计算与「全量 / 仅已加载」标签必须同一个判据(utils/historyStatsScope.js),
  // 不能再各判各的 —— 否则 historyStats 字段异常时会"标全量、按窗口算"。
  const statsFull = hasFullHistoryStats(serverHistoryStats);
  // r151q:本窗格分页账显示"没有更早消息"(全部已加载)时,费用按逐条消息计价 —— 与回复气泡同一算法,
  // 头部金额 = 各气泡金额之和,不是估算,也不显示估算说明;还有更早消息没加载时才走全量汇总估算(带说明)。
  // 两条路径都只算主文件消息;翻到最后一页时数字可能小幅变化、说明消失,这是预期。没有本会话的分页账时按"没加载全"。
  const costByMessage = pagingForHere?.hasMore === false;
  // 已落盘列表的逐条费用单独记忆:只随列表、provider(cc switch 改道要换价目表)、价目版本变;
  // 流式时下面只叠加直播部分,不在每个 token 上把整份历史重新查价。
  // 依赖里的 pricingVersion 是"查价数据变了"的信号,函数体里不读它。
  const finalizedCostUsd = useMemo(
    () => sumMessagesCostUsd(finalizedMessages, currentProvider),
    [finalizedMessages, currentProvider, pricingVersion],
  );
  const sessionSummary = useMemo(() => {
    const all = [...finalizedMessages, ...renderChat];
    const liveCostUsd = sumMessagesCostUsd(renderChat, currentProvider);
    const sumTools = (list) => list.reduce((acc, m) => acc + (m.toolCalls?.length || 0), 0);
    // r151l 判官修正:有服务端全量统计就按全量算费用/工具数/模型(含未落盘的直播条目),
    // 不再只统计已加载的 120 条窗口 —— 否则同一张弹层里 token 是全量、费用是窗口。
    // 没有 historyStats(旧服务端 / 加载失败)时保持旧口径回退到已加载窗口。
    // 窄复审②:判据统一走 hasFullHistoryStats(与下面的范围标签同一个函数)。
    if (statsFull) {
      // 本回合已落盘但被 streamHistCutoff 从 finalizedMessages 里藏起来的条目:它们**已经在**
      // 服务端全量统计里,而屏幕上画的是 renderChat 的直播副本 —— 先减掉再叠加直播,避免
      // 流式期间费用/工具数被算两遍。messages 与 historyStats 来自同一份响应快照。
      const shownKeys = new Set(finalizedMessages.map((m) => historyMessageKey(m)));
      const hiddenPersisted = messages.filter((m) => !shownKeys.has(historyMessageKey(m)));
      const liveModels = renderChat.filter((m) => m.model).map((m) => m.model);
      // r151q:全部已加载 → 逐条计价(已落盘部分取上面的缓存);否则全量汇总估算(减掉被藏起来的再叠加直播)。
      const totalCostUsd = costByMessage
        ? finalizedCostUsd + liveCostUsd
        : Math.max(0, (aggregateHistoryCost(serverHistoryStats.usageByModel, currentProvider).usd || 0)
          - sumMessagesCostUsd(hiddenPersisted, currentProvider)) + liveCostUsd;
      return {
        totalCostUsd,
        toolCallCount: Math.max(0, (serverHistoryStats.totalToolCalls || 0) - sumTools(hiddenPersisted)) + sumTools(renderChat),
        models: [...new Set([
          ...serverHistoryStats.models,
          ...hiddenPersisted.filter((m) => m.model).map((m) => m.model),
          ...liveModels,
        ])],
      };
    }
    return {
      totalCostUsd: finalizedCostUsd + liveCostUsd,
      toolCallCount: sumTools(all),
      models: [...new Set(all.filter((m) => m.model).map((m) => m.model))],
    };
    // 依赖里的 pricingVersion 是"查价数据变了"的信号,函数体里不读它。
  }, [finalizedMessages, renderChat, messages, currentProvider, pricingVersion, serverHistoryStats, statsFull, costByMessage, finalizedCostUsd]);

  // r148 P6:传给输入框的回调稳定下来(输入框已记忆化;每次渲染新建的内联函数会让记忆化白做)。
  // 同样必须在提前 return 之前。
  const dismissSuggestion = useCallback(
    () => useStore.getState().clearPromptSuggestion(sessionQueueKey, selectedSession?.sessionId),
    [sessionQueueKey, selectedSession?.sessionId],
  );
  // r196(F2):编辑 / 删除按条目自身的 queueId 操作 —— 渲染时的下标在排空弹走队首、后台排空标记 / 移除之后会指错条目。
  // r223(接口 3.9.4、3.9.10):已交给命令行的条目先撤回 —— queued 删除 / 取出编辑 / ↑ 召回:撤回确认才移出(编辑、召回再回填),
  // 已开始 → 移出并提示,没能确认 → 转待核对并提示;reconcile 删除(确认框在输入框里)→ 撤回结果只用于提示,条目一律移出。
  // 应答回来时只按发起时的会话键改写与提示(不读当前选中会话)。
  const removeFromQueueAt = useCallback((queueId) => {
    const key = sessionQueueKey;
    const item = (useStore.getState().messageQueue[key] || []).find((q) => q?.queueId === queueId);
    if (!isDelivered(item)) { useStore.getState().removeFromQueueById(key, queueId); return; }
    const purpose = item.delivery.state === 'reconcile' ? 'discard' : 'delete';
    void useStore.getState().withdrawDelivered(key, queueId, { purpose }).then((r) => {
      if (purpose === 'discard') { if (r.outcome === 'started') showQueueNotice(key, QUEUE_NOTICE.reconcileDeleteStarted); return; }
      if (r.outcome === 'started') showQueueNotice(key, QUEUE_NOTICE.started);
      else if (r.outcome === 'unknown') showQueueNotice(key, QUEUE_NOTICE.withdrawUnconfirmed);
    });
  }, [sessionQueueKey, showQueueNotice]);
  const editFromQueueAt = useCallback((queueId) => {
    const item = (useStore.getState().messageQueue[sessionQueueKey] || []).find((q) => q?.queueId === queueId);
    if (!item) return;
    const key = sessionQueueKey;
    // r223:已交给命令行的条目先撤回,撤回确认后用撤回回来的那份回填;已开始 / 没能确认只给提示,不回填。
    if (isDelivered(item)) {
      void useStore.getState().withdrawDelivered(key, queueId, { purpose: 'edit' }).then((r) => {
        if (r.outcome === 'withdrawn' && r.item) fillComposer(r.item);
        else if (r.outcome === 'started') showQueueNotice(key, QUEUE_NOTICE.started);
        else if (r.outcome === 'unknown') showQueueNotice(key, QUEUE_NOTICE.withdrawUnconfirmed);
      });
      return;
    }
    // 先删,删成了才往输入框里填:删不掉(那一条正在自动发出 / 已是未定态 / 落盘失败)就不填,免得同一条发两次。
    if (!useStore.getState().removeFromQueueById(sessionQueueKey, queueId)) return;
    fillComposer(item);
    // r192:附件还原成卡片(不再是文字里的「@路径」),追加在输入框已挂的附件后面。函数声明会提升,上面撤回的回调也用它。
    function fillComposer(item) {
      const restored = homeDraftFromOrphan(item);
      const unpacked = unpackMessageForComposerEdit({ text: restored.text, attachments: restored.attachments, role: 'user' });
      const detail = { text: unpacked.cleanText, targetKey: key };
      if (unpacked.normalAttachments.length) {
        detail.attachments = unpacked.normalAttachments;
        detail.appendAttachments = true;
      }
      if (unpacked.chips.length) {
        detail.chips = unpacked.chips;
        detail.appendChips = true;
      }
      window.dispatchEvent(new CustomEvent('cgui:composer-fill', { detail }));
    }
  }, [messageQueue, sessionQueueKey, showQueueNotice]);
  const openBtw = useCallback(() => setBtwToggleSignal((n) => n + 1), []);

  // r303: 向 ArtifactsPanel 实时同步本会话流式文本块（写 window.__cguiArtifactsLiveStream 并派发 cgui:artifacts-stream-sync）
  // 会话切换、流结束被历史吸收或卸载时及时清理，避免跨会话脏草稿残留。
  const artifactsStreamSidRef = useRef(null);
  useEffect(() => {
    const sid = selectedSession?.sessionId || null;
    const prevSid = artifactsStreamSidRef.current;

    const clearLiveStream = (targetSid) => {
      if (!targetSid) return;
      if (window.__cguiArtifactsLiveStream?.sessionId === targetSid) {
        delete window.__cguiArtifactsLiveStream;
      }
      window.dispatchEvent(new CustomEvent('cgui:artifacts-stream-sync', {
        detail: { sessionId: targetSid, isStreaming: false, cleared: true },
      }));
      if (artifactsStreamSidRef.current === targetSid) {
        artifactsStreamSidRef.current = null;
      }
    };

    if (prevSid && prevSid !== sid) {
      clearLiveStream(prevSid);
    }

    if (!sid) return undefined;

    const findLastUserTurn = () => {
      let count = 0;
      let lastUser = null;
      for (const m of finalizedMessages) {
        if (m?.type === 'user' && m.uuid) { count += 1; lastUser = m; }
      }
      for (const m of renderChat) {
        if (m?.type === 'user' && m.uuid) { count += 1; lastUser = m; }
      }
      return { count, lastUser };
    };

    if (liveVisible && isStreaming) {
      const textBlocks = Array.isArray(streamingBlocks)
        ? streamingBlocks
            .filter((b) => b && b.type === 'text' && typeof b.content === 'string' && b.content)
            .map((b) => ({ type: 'text', content: b.content }))
        : [];
      const fallbackText = textBlocks.length === 0 && typeof streamingText === 'string' ? streamingText : '';
      if (textBlocks.length > 0 || fallbackText) {
        const { count, lastUser } = findLastUserTurn();
        const payload = {
          sessionId: sid,
          isStreaming: true,
          turnKey: lastUser?.uuid || `turn-${count || 'live'}`,
          turnIndex: count,
          turnUuid: lastUser?.uuid || null,
          turnPrompt: String(lastUser?.displayText || lastUser?.text || '').slice(0, 120),
          timestamp: new Date().toISOString(),
          blocks: textBlocks,
          text: fallbackText,
        };
        window.__cguiArtifactsLiveStream = payload;
        artifactsStreamSidRef.current = sid;
        window.dispatchEvent(new CustomEvent('cgui:artifacts-stream-sync', { detail: payload }));
      }
      return undefined;
    }

    // 流刚结束但本地未落盘助手消息仍停留在 renderChat 的过渡窗口：保留已闭合文本供无缝接管，待历史吸收后即清理
    if (prevSid === sid && Array.isArray(renderChat) && renderChat.length > 0) {
      const localAssistantBlocks = [];
      for (let i = renderChat.length - 1; i >= 0; i -= 1) {
        const m = renderChat[i];
        if (!m || m.type === 'user' || m.type === 'btw') continue;
        if (Array.isArray(m.blocks)) {
          for (const b of m.blocks) {
            const c = typeof b?.content === 'string' ? b.content : (typeof b?.text === 'string' ? b.text : '');
            if (b && b.type === 'text' && c) localAssistantBlocks.push({ type: 'text', content: c });
          }
        } else if (typeof m.text === 'string' && m.text) {
          localAssistantBlocks.push({ type: 'text', content: m.text });
        }
        if (localAssistantBlocks.length > 0) break;
      }
      if (localAssistantBlocks.length > 0) {
        const { count, lastUser } = findLastUserTurn();
        const payload = {
          sessionId: sid,
          isStreaming: true,
          turnKey: lastUser?.uuid || `turn-${count || 'live'}`,
          turnIndex: count,
          turnUuid: lastUser?.uuid || null,
          turnPrompt: String(lastUser?.displayText || lastUser?.text || '').slice(0, 120),
          timestamp: new Date().toISOString(),
          blocks: localAssistantBlocks,
          text: '',
        };
        window.__cguiArtifactsLiveStream = payload;
        window.dispatchEvent(new CustomEvent('cgui:artifacts-stream-sync', { detail: payload }));
        return undefined;
      }
    }

    if (artifactsStreamSidRef.current === sid) {
      clearLiveStream(sid);
    }
    return undefined;
  }, [selectedSession?.sessionId, liveVisible, isStreaming, streamingBlocks, streamingText, renderChat, finalizedMessages]);

  useEffect(() => () => {
    const sid = artifactsStreamSidRef.current;
    if (!sid) return;
    if (window.__cguiArtifactsLiveStream?.sessionId === sid) {
      delete window.__cguiArtifactsLiveStream;
    }
    window.dispatchEvent(new CustomEvent('cgui:artifacts-stream-sync', {
      detail: { sessionId: sid, isStreaming: false, cleared: true },
    }));
    artifactsStreamSidRef.current = null;
  }, []);

  // r303: 监听 cgui:jump-to-turn（退出扩大主区 → rAF 帧守卫等待脱离 display:none → 扩窗 + relativeOffsetTop 滚动高亮 1.8s）
  const jumpTurnCtxRef = useRef(null);
  jumpTurnCtxRef.current = {
    sessionId: selectedSession?.sessionId || null,
    paneIsActive,
    finalizedMessages,
    renderChat,
    mountWindowEnabled,
    canLoadOlder,
    historyCapped,
    handleLoadOlder,
    markScrollReading,
  };
  useEffect(() => {
    let waitVisibleRaf = 0;
    let waitMountRaf = 0;
    let settleScrollRaf = 0;
    let highlightTimer = 0;
    let highlightCleanup = null;

    const clearHighlight = () => {
      if (highlightTimer) {
        clearTimeout(highlightTimer);
        highlightTimer = 0;
      }
      if (highlightCleanup) {
        try { highlightCleanup(); } catch {}
        highlightCleanup = null;
      }
    };

    const cancelPending = () => {
      if (waitVisibleRaf) { cancelAnimationFrame(waitVisibleRaf); waitVisibleRaf = 0; }
      if (waitMountRaf) { cancelAnimationFrame(waitMountRaf); waitMountRaf = 0; }
      if (settleScrollRaf) { cancelAnimationFrame(settleScrollRaf); settleScrollRaf = 0; }
    };

    const applyHighlight = (node) => {
      clearHighlight();
      if (!node || !node.style) return;
      const prev = {
        outline: node.style.outline,
        outlineOffset: node.style.outlineOffset,
        borderRadius: node.style.borderRadius,
        backgroundColor: node.style.backgroundColor,
        transition: node.style.transition,
      };
      node.setAttribute('data-turn-highlighted', 'true');
      node.style.transition = 'background-color 0.25s ease, outline-color 0.25s ease';
      node.style.outline = '2px solid var(--color-accent)';
      node.style.outlineOffset = '2px';
      node.style.borderRadius = 'var(--radius-panel, 8px)';
      node.style.backgroundColor = 'color-mix(in srgb, var(--color-accent) 10%, transparent)';
      highlightCleanup = () => {
        node.removeAttribute('data-turn-highlighted');
        node.style.outline = prev.outline;
        node.style.outlineOffset = prev.outlineOffset;
        node.style.borderRadius = prev.borderRadius;
        node.style.backgroundColor = prev.backgroundColor;
        node.style.transition = prev.transition;
      };
      highlightTimer = setTimeout(() => {
        highlightTimer = 0;
        if (highlightCleanup) {
          try { highlightCleanup(); } catch {}
          highlightCleanup = null;
        }
      }, 1800);
    };

    const onJumpToTurn = (e) => {
      const detail = e?.detail || {};
      const ctx = jumpTurnCtxRef.current;
      if (!ctx?.sessionId) return;
      if (detail.sessionId && detail.sessionId !== ctx.sessionId) return;
      const st = useStore.getState();
      const focusedSid = (st.paneSessions && st.paneSessions[st.activeTabIndex || 0])?.sessionId || null;
      if (!ctx.paneIsActive && focusedSid === ctx.sessionId) return;

      cancelPending();
      const expectedSid = ctx.sessionId;
      // 清空隐藏前滚动快照并抑制 isHidden 恢复，防止退出扩大主区时把目标回合拉回底部
      hiddenScrollSnapshotRef.current = null;
      suppressHiddenRestoreRef.current = true;
      const expandedShell = document.querySelector('[data-testid="right-panel-shell"][data-panel-mode="expanded"]');
      const wasHiddenBeforeExit = Boolean(expandedShell || (containerRef.current && containerRef.current.offsetParent === null));
      if (wasHiddenBeforeExit) {
        window.dispatchEvent(new CustomEvent('cgui:exit-panel-expand'));
      }

      let executed = false;
      const runLocateOnce = () => {
        if (executed) return;
        executed = true;
        pendingJumpExecutorRef.current = null;
        suppressHiddenRestoreRef.current = false;
        locateAndScroll();
      };

      const locateAndScroll = () => {
        const cur = jumpTurnCtxRef.current;
        if (!cur || cur.sessionId !== expectedSid) return;
        const all = [...cur.finalizedMessages, ...cur.renderChat];
        let targetUuid = null;
        if (detail.turnUuid && all.some((m) => m && m.uuid === detail.turnUuid)) {
          targetUuid = detail.turnUuid;
        } else if (
          (!detail.turnUuid || (!cur.canLoadOlder && !cur.historyCapped))
          && Number.isInteger(detail.turnIndex)
          && detail.turnIndex >= 1
        ) {
          const users = all.filter((m) => m?.type === 'user' && m.uuid);
          if (!cur.canLoadOlder && !cur.historyCapped && users[detail.turnIndex - 1]) {
            targetUuid = users[detail.turnIndex - 1].uuid;
          }
        }

        if (!targetUuid) {
          if (cur.canLoadOlder) {
            void confirmDialog(
              '该产物对应的对话回合位于尚未加载的更早历史分页中，是否立即加载更早消息？',
              { confirmText: '加载更早消息', cancelText: '取消' },
            ).then((ok) => {
              if (ok) void jumpTurnCtxRef.current?.handleLoadOlder?.();
            });
          } else {
            void confirmDialog(
              '当前已加载的对话历史中未找到该产物对应的回合（可能位于更早未加载分页或已被裁剪）。',
              { confirmText: '知道了', cancelText: '关闭' },
            );
          }
          return;
        }

        if (cur.mountWindowEnabled) {
          const rowIdx = cur.finalizedMessages.findIndex((m) => m && m.uuid === targetUuid);
          if (rowIdx >= 0) {
            mountCompRef.current = null;
            setMountFrom((prev) => {
              const base = prev == null ? initialSpan(cur.finalizedMessages.length, MOUNT_WINDOW_K).from : prev;
              return Math.min(base, rowIdx);
            });
          }
        }

        const escapedUuid = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(targetUuid)
          : String(targetUuid).replace(/["\\]/g, '\\$&');
        let mountTries = 0;
        const tryScrollToNode = () => {
          waitMountRaf = 0;
          const liveCtx = jumpTurnCtxRef.current;
          if (!liveCtx || liveCtx.sessionId !== expectedSid) return;
          const scrollEl = containerRef.current;
          const node = scrollEl?.querySelector(`[data-turn-uuid="${escapedUuid}"]`);
          if (scrollEl && node) {
            liveCtx.markScrollReading?.();
            const top = Math.max(0, relativeOffsetTop(node, scrollEl) - 16);
            scrollEl.scrollTop = top;
            applyHighlight(node);
            // r340: 历史消息块启用 content-visibility: auto 时，滚入视口解除 skipped 后高度可能修正，
            // 补 2 帧 rAF 复核真实偏移（偏差 >= 2px 时校正），并纳入 cancelPending 防止重入/卸载残留。
            let settleFramesLeft = 2;
            const settleScroll = () => {
              settleScrollRaf = 0;
              const curCtx = jumpTurnCtxRef.current;
              if (!curCtx || curCtx.sessionId !== expectedSid) return;
              if (!node.isConnected || !scrollEl.isConnected) return;
              const settledTop = Math.max(0, relativeOffsetTop(node, scrollEl) - 16);
              if (Math.abs(scrollEl.scrollTop - settledTop) >= 2) {
                scrollEl.scrollTop = settledTop;
              }
              settleFramesLeft -= 1;
              if (settleFramesLeft > 0) {
                settleScrollRaf = requestAnimationFrame(settleScroll);
              }
            };
            settleScrollRaf = requestAnimationFrame(settleScroll);
            return;
          }
          if (mountTries < 12) {
            mountTries += 1;
            waitMountRaf = requestAnimationFrame(tryScrollToNode);
          }
        };
        tryScrollToNode();
      };

      // 若从扩大主区退出，同时登记供 isHidden useLayoutEffect 恢复可见后首帧立即执行，消除 paint 前竞态
      if (wasHiddenBeforeExit) {
        pendingJumpExecutorRef.current = runLocateOnce;
      }

      // 帧守卫：退出扩大主区后最多等待 3 帧直至滚动容器脱离 display: none（offsetParent !== null）
      let waitFrames = 0;
      const waitForVisibleContainer = () => {
        waitVisibleRaf = 0;
        if (executed) return;
        const scrollEl = containerRef.current;
        if (scrollEl && scrollEl.offsetParent !== null) {
          runLocateOnce();
          return;
        }
        if (waitFrames < 3) {
          waitFrames += 1;
          waitVisibleRaf = requestAnimationFrame(waitForVisibleContainer);
          return;
        }
        runLocateOnce();
      };
      waitVisibleRaf = requestAnimationFrame(waitForVisibleContainer);
    };

    window.addEventListener('cgui:jump-to-turn', onJumpToTurn);
    return () => {
      window.removeEventListener('cgui:jump-to-turn', onJumpToTurn);
      pendingJumpExecutorRef.current = null;
      suppressHiddenRestoreRef.current = false;
      cancelPending();
      clearHighlight();
    };
  }, []);

  // In split mode, tab 0's `loading` would otherwise blank out tab 1 too.
  // We only let the loading screen short-circuit the primary tab — tab 1
  // fetches with silent:true so it never sets the global flag, and tab 0
  // remains the one that owns the spinner.
  // r11-②:无选中会话时按 homeView 判定 —— 有项目进 Home(新建会话形态),
  // 零项目保留既有 EmptyState(「添加一个项目开始」)。
  if (!selectedSession) {
    return homeView({ hasSession: false, projectCount }) === 'home'
      ? <HomeState tabIndex={tabIndex} mobileChrome={mobileChrome} />
      : <EmptyState tabIndex={tabIndex} />;
  }
  if (loading && tabIndex === 0) {
    const loadingPortalActive = paneCount === 1 && !mobileChrome && Boolean(topbarSlotEl);
    const loadingParentPath = selectedSession?.projectPath || selectedProject?.path || '';
    const loadingParentName = loadingParentPath ? formatPathShort(loadingParentPath) : '';
    return (
      <>
        {loadingPortalActive && createPortal(
          <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
            <div data-testid="session-breadcrumb" className="min-w-0 flex items-center gap-1.5 overflow-hidden">
              {isSubagentSession ? (
                <>
                  <button
                    type="button"
                    data-testid="breadcrumb-parent"
                    onClick={returnToParentSession}
                    className="cgui-breadcrumb-parent text-[0.8125rem] font-medium font-body text-ink-muted hover:text-ink transition-colors truncate max-w-[160px] shrink min-w-0"
                    title={`返回主会话：${subagentParentTitle}`}
                  >
                    {subagentParentTitle}
                  </button>
                  <span className="cgui-breadcrumb-sep text-[0.8125rem] text-ink-ghost select-none shrink-0" aria-hidden="true">/</span>
                </>
              ) : loadingParentName ? (
                <>
                  <TopbarWorkspacePicker
                    variant="breadcrumb"
                    overrideLabel={loadingParentName}
                    overrideTitle={formatPath(loadingParentPath)}
                  />
                  <span className="cgui-breadcrumb-sep text-[0.8125rem] text-ink-ghost select-none shrink-0" aria-hidden="true">/</span>
                </>
              ) : null}
              <div className="min-w-[64px] flex-1">
                <EditableSessionTitle session={selectedSession} />
              </div>
            </div>
            <button
              type="button"
              data-testid="pane-close"
              onClick={(e) => { e.stopPropagation(); closePaneGuarded(tabIndex); }}
              title="关闭此窗格（不结束会话 / 不杀进程）"
              aria-label="关闭此窗格"
              className="w-7 h-7 rounded-control inline-flex items-center justify-center shrink-0 transition-colors text-ink-muted hover:text-ink cg-hover"
            >
              <X size={14} />
            </button>
          </div>,
          topbarSlotEl,
        )}
        <div className="flex-1 flex items-center justify-center bg-canvas">
          <div className="flex gap-1.5">
            {[0, 0.2, 0.4].map((d) => (
              <div key={d} className="w-2 h-2 rounded-full bg-accent/40" style={{ animation: `breathe 1.4s ease-in-out infinite ${d}s` }} />
            ))}
          </div>
        </div>
      </>
    );
  }

  // C1:流式缓冲(chatMessages)只在它归属当前查看的会话时才计入统计/渲染 —— liveVisible
  // 与 visibleChat 已上移到 currentTodos 之前(串扰窗口2,hook 区),这里直接使用。
  // BF-1:展示口径统一走 finalizedMessages(=visibleMessages 再补历史中断态,活跃流
  // 期间剔除本回合半成品),回合进度条/成本等派生统计与消息列表同源。
  // r141:本地派生条目再走一道身份闸门(renderChat 定义在 hook 区,紧跟 finalizedMessages
  // 之后 —— 那里才能引用到已收口的 finalizedMessages;上提到更早只能用 messages,
  // 半成品 turn 会被误判成孪生)。上屏与 allMessages 派生统计只认这一份,不再双计。
  const allMessages = [...finalizedMessages, ...renderChat];
  // r146c:带所属会话键的提示(会话留言 / 别的会话的回退结果)只在键与本窗格当前会话一致时显示;
  // 不带键的照旧(窗格级瞬时提示)。原来一律显示,回到 A 不关、再切到 C,A 的提示就挂在了 C 上。
  const shownNotice = providerSwitchNotice && (!providerSwitchNotice.ownerKey || providerSwitchNotice.ownerKey === sessionQueueKey)
    ? providerSwitchNotice : null;
  // 右侧回合进度条数据 userTurns 已上移至上方 Hook 区（紧跟 renderChat）用 useMemo 缓存，
  // 仅随 finalizedMessages / renderChat 重算，避免流式输出每帧全量构造。
  // 渐进挂载:进度条跳远。被裁掉的行**没有 DOM 节点**,既有 scrollToTurn 的
  // querySelector+offsetTop 会静默落空(点了没反应)—— 所以先补齐到目标行再滚。
  // 下标必须在 userTurns 上算(与进度条同源);目标在定稿列表里找不到(本地/流式气泡)
  // 就返回 false,交给 TurnScrubber 走既有 DOM 路径(半回退兜底)。
  const jumpToTurn = (userMessageUuid) => {
    if (!userMessageUuid || !mountWindowEnabled) return false;
    if (!userTurns.some((t) => t.uuid === userMessageUuid)) return false;
    const rowIdx = finalizedMessages.findIndex((m) => m.uuid === userMessageUuid);
    if (rowIdx < 0) return false;
    // 跳转自己会把视野带走,不需要"补齐补偿"在中间插一脚。
    mountCompRef.current = null;
    setMountFrom((cur) => {
      const base = cur == null ? initialSpan(finalizedMessages.length, MOUNT_WINDOW_K).from : cur;
      return Math.min(base, rowIdx);
    });
    return true;
  };
  // 用量汇总:优先取服务端聚合(usageTotals,jsonl 全文件按 message.id 去重逐条求和的
  // 地面真值口径),前端只叠加尚未落盘的流式回合(chatMessages,条数很小)——避免几千条
  // 历史消息每帧全量 reduce。无服务端聚合时(端点旧形态/加载失败)回退全量 reduce。
  // 注意:流式回合的 m.usage 来自 result 事件(整轮消耗累加口径),对"累计消耗"求和是
  // 对的口径;回合落盘 refetch 后即被服务端聚合替换。上下文徽章仍走单次调用口径,别混。
  const totalTokens = (() => {
    const acc = serverUsageTotals
      ? { ...serverUsageTotals }
      : messages.reduce((a, m) => {
          if (m.usage) {
            a.input += m.usage.input_tokens || 0; a.output += m.usage.output_tokens || 0;
            a.cacheRead += m.usage.cache_read_input_tokens || 0; a.cacheCreation += m.usage.cache_creation_input_tokens || 0;
          }
          return a;
        }, { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
    for (const m of (liveVisible ? chatMessages : [])) {
      if (m.usage) {
        acc.input += m.usage.input_tokens || 0; acc.output += m.usage.output_tokens || 0;
        acc.cacheRead += m.usage.cache_read_input_tokens || 0; acc.cacheCreation += m.usage.cache_creation_input_tokens || 0;
      }
    }
    return acc;
  })();
  // 总 token = 四字段之和;命中率 = 缓存命中 / 提示侧总量(输入+缓存命中+缓存写入)。
  // r89:命中率/未命中量统一走 utils/cacheStats.js(与徽章本轮、用量面板同一口径)。
  const totalAllTokens = totalTokens.input + totalTokens.output + totalTokens.cacheRead + (totalTokens.cacheCreation || 0);
  const sessionCache = addCacheUsage(EMPTY_CACHE_USAGE, {
    input_tokens: totalTokens.input,
    cache_read_input_tokens: totalTokens.cacheRead,
    cache_creation_input_tokens: totalTokens.cacheCreation || 0,
  });
  const cacheHitPct = sessionCache.hitPct;
  // r151l 判官修正:统计范围必须可见 —— token 走服务端全量(usageTotals),费用/工具数/模型
  // 现在也走服务端 historyStats(全量);旧服务端没有 historyStats 时如实标注"仅已加载"。
  // 窄复审②:标签判据与费用计算统一(historyStatsScope.js 的 hasFullHistoryStats),
  // historyStats 存在但缺 usageByModel/models 时同样标"仅已加载",不再按 `!!stats` 误标全量。
  const historyLoadedCount = messages.length;
  const historyTotalCount = Number.isInteger(serverHistoryStats?.total)
    ? serverHistoryStats.total
    : (Number.isInteger(pagingForHere?.total) ? pagingForHere.total : historyLoadedCount);
  const statsScopeLabel = historyStatsScopeLabel(serverHistoryStats, historyLoadedCount, historyTotalCount);
  const usageDetailTitle = `输入 ${totalTokens.input.toLocaleString()} · 输出 ${totalTokens.output.toLocaleString()} · 缓存命中 ${totalTokens.cacheRead.toLocaleString()} · 缓存写入 ${(totalTokens.cacheCreation || 0).toLocaleString()}
总 token = 四项之和;命中率 = 缓存命中 / (输入 + 缓存命中 + 缓存写入)
未命中(按未命中价计费的提示 token)= 输入 + 缓存写入 = ${sessionCache.miss.toLocaleString()}
${statsScopeLabel}`;
  // r148 P6:费用 / 工具调用数 / 模型集合已挪到上面 hook 区的 sessionSummary(记忆化),这里只取结果。
  const { totalCostUsd, toolCallCount, models } = sessionSummary;

  // Context-window fill of the LATEST turn (= what the next send carries), so
  // you can see how full the context is and when to /compact (#13). The prompt
  // size = input + cache_read + cache_creation of the most recent message that
  // has usage. Window is 1M when the active model has the [1m] beta suffix.
  // After /compact the jsonl keeps the PRE-compact turns (with their large
  // usage) — only their context is dropped on the next --resume. So scope the
  // "current context" lookup to messages AFTER the last compact divider;
  // otherwise reverse().find keeps returning the stale pre-compact usage for
  // several turns until enough new turns push it out (#2 的延迟根因).
  let lastCompactIdx = -1;
  for (let i = allMessages.length - 1; i >= 0; i--) {
    if (allMessages[i]?.type === 'compact') { lastCompactIdx = i; break; }
  }
  const ctxScope = lastCompactIdx >= 0 ? allMessages.slice(lastCompactIdx + 1) : allMessages;
  // W8:server 现在区分两个口径 —— m.usage 是整轮累加(消耗口径,气泡用),
  // m.ctxUsage 是末次 API 调用的原始 usage(上下文口径,徽章必须用这个,
  // 否则 N 次调用的 cache_read 被累加 N 遍,徽章爆表)。
  // X2:ctxUsage 可能是【全零对象】(truthy!)——`ctxUsage || usage` 会被它短路,
  // 徽章恒 0。改为"ctxUsage 有效(非全零)才用,否则回退 usage",且有效性判断
  // 把 cache_creation 也计入(新会话首轮 usage 常常只有缓存写入)。
  const _usableCtx = (u) => u && ((u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)) > 0;
  const lastUsageMsg = [...ctxScope].reverse().find((m) => _usableCtx(m.ctxUsage) || _usableCtx(m.usage));
  const lastUsage = lastUsageMsg ? (_usableCtx(lastUsageMsg.ctxUsage) ? lastUsageMsg.ctxUsage : lastUsageMsg.usage) : null;
  // 优先用流式 result 的即时 usage(本轮刚结束就有,不等 jsonl refetch);没有则回退到
  // jsonl 解析出的最近一条 usage(加载历史会话时走这条)。(#5)
  const effectiveUsage = liveContextUsage || lastUsage;
  // V1:/context 实测值是权威分子 —— usage 是"上一次 API 调用收到的输入",会系统性
  // 低于"下一次发送的真实上下文"(工具结果/系统区增量等)。回合结束后台自动探测一次,
  // 实测比 live/jsonl 都新时直接用实测;之后有更新的流式 usage(新回合)再让位。
  const _liveTs = liveContextUsage?._ts || 0;
  const _jsonlTs = lastUsageMsg?.timestamp ? (Date.parse(lastUsageMsg.timestamp) || 0) : 0;
  // U3:分母 = 下一次发送将使用的模型(currentModel = pin → 代际戳之后的历史 → 全局,
  // 与发送解析完全一致)。[1m] 开关写入 pin,因此切换立即反映到徽章;
  // /context 实测过的窗口(ctxWindowBySession)是权威值,优先于按模型名猜测 ——
  // 之前"徽章显示 1M、点开 /context 却是 200k"的矛盾根因就是两套来源各算各的。
  // 显式 [1m] 后缀 > /context 实测缓存(实测可能是开 1m 之前测的) > 按名猜测。
  // (上移到分子之前,供下面的"usage 超窗 = 异常"健全性判断复用。)
  // 优先级:[1m] 显式 > 后端解析 resolvedWindow(与压缩联动同源;第三方按实抓/规则表/
  // 手填,盖 128K/256K/400K/1M 非两档谱系)> /context 实测 > 本地按名猜测(兜底)。
  // 【resolvedWindow 必须在 measuredCtx 之前】(判官抓):measuredCtx.windowTokens 来自
  // CLI /context 自报窗口,对第三方恰是它的 200K 默认假设(每会话首回合后台探测就会填充,
  // 常态路径),放前面会把更准的解析值压回 200K。官方场景 resolvedWindow 恒 null,自动
  // 落到 measuredCtx(CLI 对官方准确),无回归。
  const contextWindow = /\[1m\]/i.test(currentModel || '')
    ? 1_000_000
    : (resolvedWindow || measuredCtx?.windowTokens || nativeContextWindow(currentModel));
  const measuredFresh = measuredCtx && measuredCtx.totalTokens > 0 && measuredCtx.ts >= Math.max(_liveTs, _jsonlTs);
  // 单次调用的输入侧上下文(input+cache_read+cache_creation)物理上不可能超过上下文窗口
  // (一次能发的就是这么多)。若 usage 之和超窗,说明这条 usage 是异常累加/口径错误(实测
  // 部分第三方 provider 会冲到 200k 窗口的 2.5 倍)→ 判为不可信,不让它进徽章/触发 compact。
  const _usageSum = effectiveUsage
    ? (effectiveUsage.input_tokens || 0) + (effectiveUsage.cache_read_input_tokens || 0) + (effectiveUsage.cache_creation_input_tokens || 0)
    : 0;
  // Z1:官方端点单次调用物理上装不下超过名义窗口 → 超窗即累加错误,严守 1.05 天花板回退。
  // 第三方中转(providerHint≠anthropic)把模型名透传成 claude-* 但真实窗口更大(实测名义
  // 200k 可收 386k+),单次 ctxUsage 超名义窗口是【真·超窗】非 bug → 放宽到 ~1.2M 绝对上限
  // (覆盖所有真实窗口,仍挡得住整轮累加的爆表值),让徽章诚实显示 193% 而非回退到旧值。
  const _isThirdParty = !!(currentProvider?.providerHint && currentProvider.providerHint !== 'anthropic');
  const _saneCeil = _isThirdParty ? Math.max(contextWindow, 1_200_000) : contextWindow * 1.05;
  const _usageSane = _usageSum > 0 && _usageSum <= _saneCeil;
  const contextTokens = measuredFresh
    ? measuredCtx.totalTokens
    : (_usageSane
      ? _usageSum
      // usage 不可信或缺失(含 compact 收尾后本回合无 usage、后台 /context 探测要 5~30s 的空窗):
      // 回退到上次实测值(哪怕略旧),避免徽章爆表或整条消失(用户报告 #3),探测完成即刷新。
      : (measuredCtx?.totalTokens || 0));
  // I4:流式缓冲(chatMessages/streaming 气泡)只在它归属当前会话时显示。切到别的会话时
  // 隐藏(流仍在服务端跑,回到原会话或刷新后由 jsonl/reattach 呈现),不串到当前视图。
  // (liveVisible 已在上方 allMessages 处定义,统计与渲染同源,这里不再重复。)
  // BG2:不再把百分比截断到 100。第三方端点(模型名透传成 claude-* 但不强制该名义窗口)
  // 会让上下文真涨到 200k 窗口的 1.5~2.5 倍,CLI 自己的 /context 也照实报(如 386.7k/200k=193%)。
  // 截断成 100% 会和分子分母(387k/200k)自相矛盾、误导用户;直接显示真实占比更诚实,>100%
  // 即"已超出该模型名义窗口"的明确信号。tone(≥80 红)与 AutoCompactBanner(≥阈值)行为不变。
  const contextPct = contextTokens > 0 ? Math.round((contextTokens / contextWindow) * 100) : 0;
  const fmtTok = (n) => (n >= 1000 ? Math.round(n / 1000) + 'k' : String(n));
  const winLabel = contextWindow >= 1_000_000 ? '1M' : `${Math.round(contextWindow / 1000)}k`;

  // P1.2:会话头被收纳信息 → 徽章弹层。provider hint 文案与原行内 chip 同逻辑
  // (unknown 显 baseUrl hostname 而非丑的 "Unknown")。
  const providerHintLabel = currentProvider?.providerHint && currentProvider.providerHint !== 'anthropic'
    ? (currentProvider.providerHint === 'unknown'
      ? (() => { try { return new URL(currentProvider.baseUrl).hostname; } catch { return '自定义'; } })()
      : currentProvider.providerHint.charAt(0).toUpperCase() + currentProvider.providerHint.slice(1))
    : null;
  // 低危#3:第三方 provider + claude 系裸别名(sonnet/opus)→ 分母是本地默认猜测,
  // 真实窗口由中转服务商映射的后端模型决定。徽章追加提示,避免用户把 1M 分母当准数。
  const bareAliasWindowUnknown = _isThirdParty && isBareClaudeAlias(currentModel);
  // r11-⑨:分母来源(回退链命中的哪一级)→ 弹层口径脚注,与上面 contextWindow 的
  // 取值优先级逐字同链([1m] > resolvedWindow > /context 实测 > 按名推测)。
  // r103:后端解析那级不再笼统写"provider 配置 / CLI 自报",按缓存里记的实际来源
  // (手填 / 实抓 / 规则表 / 压缩联动 / CLI 自报)据实标注。
  const winSource = /\[1m\]/i.test(currentModel || '') ? `${winLabel}（[1m] 显式开关）`
    : resolvedWindow ? `${winLabel}（${winSourceLabel(currentModel ? resolvedWindowMeta.get(currentModel) : null)}）`
    : measuredCtx?.windowTokens ? `${winLabel}（/context ${measuredCtx?.estimated ? '估算' : '实测'}缓存）`
    : `${winLabel}（按模型名内置推测）`;
  // r89 本轮缓存命中率:必须用【单次 API 调用】的 usage(effectiveUsage = ctxUsage/流式 usage,
  // 与徽章分子同源),不能用整轮累加的 result.usage —— 那会把 cache_read 加 N 遍。
  const turnCache = readCacheUsage(effectiveUsage);
  const badgeInfo = {
    sessionId: selectedSession.sessionId || null,
    messageCount: historyTotalCount + chatMessages.filter((m) => m.type !== 'btw').length,
    historyLoadedCount,
    historyTotalCount,
    headerModel, models, toolCallCount,
    providerHintLabel, providerBaseUrl: currentProvider?.baseUrl || '',
    totalAllTokens, totalCostUsd, cacheRead: totalTokens.cacheRead, cacheHitPct, usageDetailTitle,
    turnCacheHitPct: turnCache.hitPct, turnCacheTotal: turnCache.total, turnCacheRead: turnCache.read,
    sessionCacheMiss: sessionCache.miss, sessionCacheTotal: sessionCache.total,
    bareAliasWindowUnknown, winSource,
    // r151l 判官修正:弹层里明确写统计范围(全量 / 仅已加载),费用与工具数不再和 token 打架。
    // 窄复审②:statsFull 与费用计算同一判据(hasFullHistoryStats)。
    statsScopeLabel, statsFull,
    statsLoaded: historyLoadedCount, statsTotal: historyTotalCount,
    // r151q:全部已加载时费用是逐条计价,弹层不再挂"按当前价目表估算"的说明。
    costByMessage,
  };
  // r151l 判官修正:窗内检索与回合进度条只能覆盖**已加载**的消息/回合。范围必须可见,
  // 且范围提示里可一键补加载更早消息(加载后检索自动重跑、进度条自动扩到更早回合)。
  const historyScope = {
    loaded: historyLoadedCount,
    total: historyTotalCount,
    hasMore: canLoadOlder,
    capped: historyCapped,
    loading: loadingOlder,
    onLoadOlder: handleLoadOlder,
  };

  const useTopbarPortal = paneCount === 1 && !mobileChrome && !showAgentView && Boolean(topbarSlotEl);
  const parentPath = selectedSession?.projectPath || selectedProject?.path || '';
  const parentName = parentPath ? formatPathShort(parentPath) : '';

  const sessionActionsCluster = (
    <div className="flex items-center gap-1 shrink-0">
      <WorktreeSessionPopover
        cwd={parentPath}
        branchHint={selectedSession?.worktreeBranch || null}
        isStreaming={liveVisible && isStreaming}
        onCleaned={(info) => {
          const st = useStore.getState();
          st.fetchProjects();
          if (info?.root) {
            const normCmp = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
            const targetNorm = normCmp(info.root);
            const mainProj = st.projects.find((p) => p?.path === info.root)
              || st.projects.find((p) => p?.path && normCmp(p.path) === targetNorm);
            if (mainProj) st.setSelectedProject(mainProj);
          }
          closePaneGuarded(tabIndex);
        }}
      />
      <SessionArtifactsButton
        sessionId={selectedSession?.sessionId || null}
        projectHash={selectedSession?.projectHash || null}
        tabIndex={tabIndex}
        isStreaming={liveVisible && isStreaming}
      />
      <SessionHeaderMore forceOpenSignal={rewindSignal}>
        <ExportSessionButton
          messages={[...messages, ...chatMessages]}
          title={sessionTitle || '会话'}
        />
        <CheckpointButton
          openSignal={rewindSignal}
          sessionId={selectedSession?.sessionId}
          cwd={parentPath}
          projectHash={selectedSession?.projectHash}
          onRestore={restoreCheckpoint}
        />
        {selectedSession?.sessionId && (
          <button
            onClick={() => setRepairModal({ sessionId: selectedSession.sessionId, projectHash: selectedSession.projectHash })}
            title="官方兼容体检与清理 — 检查历史是否含官方 API 不接受的空内容块,可一键清理（自动备份原文件）"
            className="p-1.5 rounded-lg transition-colors text-ink-muted hover:text-ink hover:bg-canvas-warm"
          >
            <Activity size={14} />
          </button>
        )}
        <XsInboundSelect sessionId={selectedSession?.sessionId} />
      </SessionHeaderMore>
      <button
        type="button"
        data-testid="pane-close"
        onClick={(e) => { e.stopPropagation(); closePaneGuarded(tabIndex); }}
        title="关闭此窗格（不结束会话 / 不杀进程）"
        aria-label="关闭此窗格"
        className={paneCount > 1
          ? 'w-5 h-5 rounded inline-flex items-center justify-center shrink-0 transition-colors text-ink-faint hover:text-ink hover:bg-canvas-deep'
          : 'w-7 h-7 rounded-control inline-flex items-center justify-center shrink-0 transition-colors text-ink-muted hover:text-ink cg-hover'}
      >
        <X size={paneCount > 1 ? 12 : 14} />
      </button>
    </div>
  );

  const portalSessionHeader = (
    <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
      <div data-testid="session-breadcrumb" className="min-w-0 flex items-center gap-1.5 overflow-hidden">
        {isSubagentSession ? (
          <>
            <button
              type="button"
              data-testid="breadcrumb-parent"
              onClick={returnToParentSession}
              className="cgui-breadcrumb-parent text-[0.8125rem] font-medium font-body text-ink-muted hover:text-ink transition-colors truncate max-w-[160px] shrink min-w-0"
              title={`返回主会话：${subagentParentTitle}`}
            >
              {subagentParentTitle}
            </button>
            <span
              className="cgui-breadcrumb-sep text-[0.8125rem] text-ink-ghost select-none shrink-0"
              aria-hidden="true"
            >
              /
            </span>
          </>
        ) : currentSideBranch ? (
          <>
            <button
              type="button"
              data-testid="side-branch-parent-breadcrumb"
              onClick={returnToSideBranchParent}
              className="cgui-breadcrumb-parent text-[0.8125rem] font-medium font-body text-accent hover:underline transition-colors truncate max-w-[180px] shrink min-w-0"
              title={`返回所属主会话：${sideBranchParentTitle}`}
            >
              {sideBranchParentTitle}
            </button>
            <span
              className="cgui-breadcrumb-sep text-[0.8125rem] text-ink-ghost select-none shrink-0"
              aria-hidden="true"
            >
              /
            </span>
          </>
        ) : parentName ? (
          <>
            <TopbarWorkspacePicker
              variant="breadcrumb"
              overrideLabel={parentName}
              overrideTitle={formatPath(parentPath)}
            />
            <span
              className="cgui-breadcrumb-sep text-[0.8125rem] text-ink-ghost select-none shrink-0"
              aria-hidden="true"
            >
              /
            </span>
          </>
        ) : null}
        <div className="min-w-[64px] flex-1">
          <EditableSessionTitle session={selectedSession} />
        </div>
      </div>
      <span data-cgui="badge-context" data-tour="ctx-badge" className="cgui-dev-only inline-flex shrink-0 text-[0.75rem]">
        <ContextBreakdownButton
          contextTokens={contextTokens}
          contextWindow={contextWindow}
          contextPct={contextPct}
          fmtTok={fmtTok}
          winLabel={winLabel}
          sessionId={selectedSession.sessionId}
          projectHash={selectedSession.projectHash}
          cwd={selectedSession.projectPath}
          model={currentModel}
          info={badgeInfo}
        />
      </span>
      {serverUsageTotals?.codes?.length > 0 && (
        <span className="text-[0.75rem] text-error font-body min-w-0 truncate max-w-[160px]"
          title={`服务端读到的用量字段有问题：${serverUsageTotals.codes.join(' / ')}。原始数字保留在接口响应里，费用一律按未知处理，不按脏数据算钱。`}>
          用量字段异常 {serverUsageTotals.codes.join(' / ')}
        </span>
      )}
      {hasPendingInteraction && (
        <span className="text-[0.75rem] text-violet-600 font-body min-w-0 truncate max-w-[150px] animate-pulse"
          title="存在等待你回应的选择/授权。token 已实时计入;你的答复将在模型下一次调用时计入上下文占用">
          等待回应 · 答复后占用刷新
        </span>
      )}
      {sessionActionsCluster}
    </div>
  );

  const splitPaneHeader = (!mobileChrome && !showAgentView && paneCount > 1) ? (
    <div
      data-testid="pane-header"
      className="h-[35px] min-h-[35px] rounded-none shrink-0 px-2.5 bg-canvas-warm/70 border-b border-canvas-deep relative z-30 flex items-center justify-between gap-1.5 min-w-0"
    >
      <div className="min-w-0 flex-1 flex items-center gap-1.5 overflow-hidden">
        <span className={`text-[0.75rem] font-body shrink-0 ${paneIsActive ? 'text-accent font-medium' : 'text-ink-faint'}`}>
          #{tabIndex + 1}
        </span>
        <div data-testid="session-breadcrumb" className="min-w-0 flex-1 flex items-center gap-1 overflow-hidden">
          {isSubagentSession ? (
            <>
              <button
                type="button"
                data-testid="breadcrumb-parent"
                onClick={returnToParentSession}
                className="cgui-breadcrumb-parent text-[0.75rem] font-medium font-body text-ink-muted hover:text-ink transition-colors truncate max-w-[120px] shrink min-w-0"
                title={`返回主会话：${subagentParentTitle}`}
              >
                {subagentParentTitle}
              </button>
              <span className="cgui-breadcrumb-sep text-[0.75rem] text-ink-ghost select-none shrink-0" aria-hidden="true">/</span>
            </>
          ) : currentSideBranch ? (
            <>
              <button
                type="button"
                data-testid="side-branch-parent-breadcrumb"
                onClick={returnToSideBranchParent}
                className="cgui-breadcrumb-parent text-[0.75rem] font-medium font-body text-accent hover:underline transition-colors truncate max-w-[140px] shrink min-w-0"
                title={`返回所属主会话：${sideBranchParentTitle}`}
              >
                {sideBranchParentTitle}
              </button>
              <span className="cgui-breadcrumb-sep text-[0.75rem] text-ink-ghost select-none shrink-0" aria-hidden="true">/</span>
            </>
          ) : null}
          <div className="min-w-[48px] flex-1">
            <EditableSessionTitle session={selectedSession} />
          </div>
        </div>
        <span data-cgui="badge-context" data-tour="ctx-badge" className="cgui-dev-only inline-flex shrink-0 text-[0.75rem]">
          <ContextBreakdownButton
            contextTokens={contextTokens}
            contextWindow={contextWindow}
            contextPct={contextPct}
            fmtTok={fmtTok}
            winLabel={winLabel}
            sessionId={selectedSession.sessionId}
            projectHash={selectedSession.projectHash}
            cwd={selectedSession.projectPath}
            model={currentModel}
            info={badgeInfo}
          />
        </span>
      </div>
      {sessionActionsCluster}
    </div>
  ) : null;

  return (
    <ChatWorkspaceContext.Provider value={paneChatWorkspaceValue}>
    {splitPaneHeader}
    <div
      ref={setMergedPaneShellRef}
      data-cgui-pane-shell=""
      data-cgui-single-chat={paneCount === 1 && !mobileChrome && !showAgentView ? '1' : undefined}
      data-has-scrubber={paneCount === 1 && !mobileChrome && !showAgentView && userTurns.length >= 2 ? '1' : undefined}
      className="flex-1 flex flex-col min-h-0 glass-base relative"
    >
      {/* ③ 背景层已升级为全局(见 App 根节点的 GlobalBackgroundLayer),此处不再各 pane
          单独渲染;pane 的 glass-base 半透明即透出全局背景。 */}
      {/* #9 子代理对话视图:覆盖在本 pane 之上,单窗格桌面态经 TopbarSessionSlotContext 融合进主区顶栏。 */}
      {showAgentView && (
        <div className="absolute inset-0 z-40 flex flex-col bg-canvas">
          <SubagentView
            agentId={viewingAgentId}
            paneId={paneId}
            tabIndex={tabIndex}
            active={paneIsActive}
            parentSessionId={selectedSession?.sessionId || null}
            parentTitle={sessionTitle || '母会话'}
            useTopbarPortal={paneCount === 1 && !mobileChrome}
            onAutoContinue={handleAutoContinue}
            onBack={() => useStore.getState().setViewingAgent(tabIndex, null)}
          />
        </div>
      )}
      {/* 窗内检索浮层(Cmd/Ctrl+F)+ 右侧回合进度条(子代理视图打开时不显示)。 */}
      {!showAgentView && searchOpen && (
        <ChatSearch containerRef={containerRef} scope={historyScope} onClose={() => {
          // 关检索 = 裁剪恢复(视口上方整批卸载)→ 先记下变化前的高度,靠差值把位置搬回去。
          captureMountBeforeRef.current?.();
          setSearchOpen(false);
        }} />
      )}
      {!showAgentView && (
        <TurnScrubber containerRef={containerRef} turns={userTurns} scope={historyScope} onNavigate={markScrollReading} onJumpToTurn={jumpToTurn} />
      )}
      {/* 旁问浮窗:右下角浮动小窗,把本会话 /btw 线程聚合成连续对话。z-46 高于子代理面板
          (z-40)故与之共存;suppressed=hasPendingInteraction 时让路授权/问题卡(收成浮标)。 */}
      <BtwWindow
        thread={visibleChat.filter((m) => m.type === 'btw')}
        onSend={sendBtw}
        onClearThread={() => setChatMessages((prev) => prev.filter((m) => !(m.type === 'btw' && m.ownerKey === sessionQueueKey)))}
        onPromoteToSideBranch={promoteBtwToSideBranch}
        sessionKey={sessionQueueKey}
        paneIsActive={paneIsActive}
        suppressed={hasPendingInteraction}
        mobile={mobileChrome}
        openSignal={btwOpenSignal}
        toggleSignal={btwToggleSignal}
        onUnreadChange={setBtwUnread}
      />
      {/* r325b: 单窗格桌面经 Portal 原地投递进主区融合顶栏（零 .cgui-session-header）；多分屏收敛为唯一单层 32px 轻薄窗格头 */}
      {useTopbarPortal && createPortal(portalSessionHeader, topbarSlotEl)}
      {/* r345: 支线会话顶部控制条（工具模式、完成后通知主会话、总结带回主输入框） */}
      {!showAgentView && currentSideBranch && (
        <SideBranchControlBar
          branch={currentSideBranch}
          model={currentModel}
          lastAssistantText={lastAssistantTextForBranch}
          onQuoteLastReply={quoteToParent}
        />
      )}

      {/* Mobile: compact stats strip (model · context · cost). The desktop title
          block above is skipped on phones (!mobileChrome), so surface the key
          numbers here — same data the desktop header shows beside the title. */}
      {mobileChrome && (headerModel || contextTokens > 0 || totalCostUsd > 0 || selectedSession?.sessionId) && (
        <>
          <div className="glass-bar shrink-0 px-3 py-1.5 flex items-center gap-x-2 gap-y-1 flex-wrap text-[0.75rem] font-mono border-b border-canvas-deep/40 relative z-30">
            {headerModel && <ModelBadge model={headerModel} compact />}
            {contextTokens > 0 && (
              <ContextBreakdownButton
                contextTokens={contextTokens}
                contextWindow={contextWindow}
                contextPct={contextPct}
                fmtTok={fmtTok}
                winLabel={winLabel}
                sessionId={selectedSession.sessionId}
                projectHash={selectedSession.projectHash}
                cwd={selectedSession.projectPath}
                model={currentModel}
              />
            )}
            <span className="text-ink-faint" title={usageDetailTitle}>{totalAllTokens.toLocaleString()} tok</span>
            {/* R24:三处口径名固定 —— 手机条上「会话累计命中率」+「最近API命中率」。 */}
            <span className="text-ink-ghost" title={usageDetailTitle}>会话累计命中率 {formatHitPctOrDash(cacheHitPct, sessionCache.total)}</span>
            <span className="text-ink" title="最近API命中率（最近一次 API 调用）；前一项为会话累计">最近API命中率 {formatHitPctOrDash(turnCache.hitPct, turnCache.total)}</span>
            {totalCostUsd > 0 && (
              <span className="text-accent/80" title={costByMessage ? statsScopeLabel : `${statsScopeLabel}
${HISTORY_COST_ESTIMATE_NOTE}`}>· {formatCost(totalCostUsd)}</span>
            )}
            <SessionArtifactsButton
              sessionId={selectedSession?.sessionId || null}
              projectHash={selectedSession?.projectHash || null}
              tabIndex={tabIndex}
              isStreaming={liveVisible && isStreaming}
              compact
            />
            <WorktreeSessionPopover
              cwd={selectedSession?.projectPath || selectedProject?.path || ''}
              branchHint={selectedSession?.worktreeBranch || null}
              isStreaming={liveVisible && isStreaming}
              onCleaned={(info) => {
                const st = useStore.getState();
                st.fetchProjects();
                if (info?.root) {
                  const normCmp = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
                  const targetNorm = normCmp(info.root);
                  const mainProj = st.projects.find((p) => p?.path === info.root)
                    || st.projects.find((p) => p?.path && normCmp(p.path) === targetNorm);
                  if (mainProj) st.setSelectedProject(mainProj);
                }
                closePaneGuarded(tabIndex);
              }}
            />
          </div>
          {/* r151l 窄复审②:手机上 title 提示看不到 → 费用口径必须有一行可见文字:
              估算依据(当前价目表)+ 已知偏差来源(跨生效日/分档/TTL 分项)+ 子代理口径差异。 */}
          {totalCostUsd > 0 && (
            <div data-cgui="mobile-cost-note"
              className="shrink-0 px-3 pb-1 text-[0.6875rem] leading-snug text-ink-ghost font-body border-b border-canvas-deep/40 relative z-30">
              {statsScopeLabel}。{!costByMessage && HISTORY_COST_ESTIMATE_NOTE}
            </div>
          )}
        </>
      )}

      {/* P2.5 横幅单条化(降级预案:三横幅保持独立组件,只做同帧单显仲裁)——
          同一时刻最多渲染一条,优先级:超窗恢复(错误) > 切换通知(5s 自消) > 规划
          模式提示(常驻可关)。低优先级横幅被压制期间条件仍在则待高优先级消失后自然
          回显;providerSwitchNotice 的 5s 计时独立运行,压制期间到期即清(可接受)。 */}
      {/* r151c:改接收设置失败的提示(会话头下方;没有时不渲染) */}
      <XsInboundNotice sessionId={selectedSession?.sessionId} />
      {/* Permission-mode hint banner — moved here from ChatInput so it sits
          directly under the session title. Banner is dismissible per-user. */}
      {!(ctxOverflow && ctxOverflow.ownerKey === sessionQueueKey) && !shownNotice && (
        <PermissionModeHintBanner permKey={sessionQueueKey} />
      )}

      {/* git-init 提示只在「项目头部」(侧栏)渲染一处(见 GitInitBanner @ 项目面板),
          这里不再重复挂载——两处同时显示同一提示且状态不同步(忽略/init 后只更新
          自己那份),造成重复+脱节。项目头部那处触发更早(选中项目即检测,空状态也覆盖)。 */}

      {/* R13 流连接状态(见 streamConnNotice 定义)。只陈述本窗格这条链路的事实:
          掉线→正在恢复 / 记录被截断→正在恢复历史 / 被别处接管→不夺回。
          它不是错误横幅:自动重连仍由既有三振路径驱动,这里只把过程说清楚。 */}
      {streamConnNotice && (
        <div data-testid="stream-conn-notice"
          className={`shrink-0 mx-6 mt-2 px-3 py-2 rounded-md border flex items-start gap-2 animate-fade-up ${
            streamConnNotice === 'takeover'
              ? 'cg-tone-info'
              : 'cg-tone-warn'
          }`}>
          <span className="text-[0.8125rem] font-body leading-snug flex-1">
            {streamConnNotice === 'takeover'
              ? '↪ 此运行已在另一处查看'
              : streamConnNotice === 'gap'
                ? '⏳ 实时记录已截断，正在恢复历史'
                : '⏳ 连接中断，正在恢复'}
          </span>
          <button
            onClick={() => setStreamConnNotice(null)}
            className="opacity-75 hover:opacity-100 text-[0.875rem] leading-none px-1"
            title="关闭"
          >×</button>
        </div>
      )}

      {/* r319: 多宿主同开 / 外部并发写入温和提醒条（peerCount <= 1 时多端冲突自动收起） */}
      {!!selectedSession?.sessionId && !selectedSession?.draft && ((sessionPeerCount >= 2 && !peerConflictDismissed) || externalWriteDetected) && (
        <div
          data-testid="session-conflict-notice"
          className="shrink-0 mx-6 mt-2 px-3 py-2 rounded-md border bg-sky-500/10 border-sky-500/30 text-ink flex flex-wrap items-start gap-2 animate-fade-up"
        >
          <span className="text-[0.8125rem] font-body leading-snug flex-1 min-w-0 break-words text-ink">
            {sessionPeerCount >= 2 && externalWriteDetected
              ? `当前会话已在 ${sessionPeerCount} 个窗口/设备同时打开，且检测到外部进程更新了会话记录，继续并行发送可能产生冲突。`
              : sessionPeerCount >= 2
                ? `当前会话已在 ${sessionPeerCount} 个窗口/设备同时打开，并行发送可能产生覆盖或上下文交错。`
                : '检测到外部窗口或终端进程更新了当前会话记录，建议先刷新确认最新内容。'}
          </span>
          <button
            type="button"
            onClick={() => {
              setExternalWriteDetected(false);
              if (selectedSession?.sessionId && selectedSession?.projectHash) {
                void fetchMessagesForTab(selectedSession.sessionId, selectedSession.projectHash, { silent: true });
              }
            }}
            className="shrink-0 px-2 py-0.5 rounded text-[0.8125rem] font-medium text-ink border border-sky-500/40 hover:bg-sky-500/15"
          >刷新</button>
          <button
            type="button"
            onClick={() => {
              setExternalWriteDetected(false);
              if (sessionPeerCount >= 2) setPeerConflictDismissed(true);
            }}
            className="text-ink-muted hover:text-ink text-[0.875rem] leading-none px-1"
            title="关闭"
          >×</button>
        </div>
      )}

      {/* r319: 跨 Provider / 账号续接旧会话温和提醒条 */}
      {!!selectedSession?.sessionId && !selectedSession?.draft && providerMismatch.mismatch && (
        <div
          data-testid="session-provider-mismatch-notice"
          className="shrink-0 mx-6 mt-2 px-3 py-2 rounded-md border bg-amber-500/10 border-amber-500/30 text-ink flex flex-wrap items-start gap-2 animate-fade-up"
        >
          <span className="text-[0.8125rem] font-body leading-snug flex-1 min-w-0 break-words text-ink">
            {providerMismatch.reason === 'provider_switched'
              ? `当前 Provider/账号（${providerMismatch.toLabel}）与该会话上次环境（${providerMismatch.fromLabel}）不一致，续接可能导致思维链签名不兼容、模型回退或缓存失效。`
              : `该会话历史模型（${providerMismatch.fromModel}）与当前环境（${providerMismatch.toLabel}）不一致，续接可能导致思维链签名不兼容、模型回退或缓存失效。`}
          </span>
          <button
            type="button"
            onClick={() => {
              const _s = getLocalSession();
              if (_s) {
                const _nd = newDraftId();
                seedNewSessionDefaults(_s.projectHash, _nd);
                setSelectedSession({
                  draft: true,
                  draftId: _nd,
                  sessionId: null,
                  projectHash: _s.projectHash,
                  projectPath: _s.projectPath,
                  firstPrompt: '新会话',
                });
              }
              setChatMessages([]);
              const i = paneIndexNow();
              if (i >= 0) useStore.getState().setPaneMessages(i, [], null);
            }}
            className="shrink-0 px-2 py-0.5 rounded text-[0.8125rem] font-medium text-ink border border-amber-500/40 hover:bg-amber-500/15"
          >新建会话</button>
          <button
            type="button"
            onClick={() => {
              if (selectedSession?.sessionId && currentProviderInfo?.providerFp) {
                writeDismissedProviderFp(selectedSession.sessionId, currentProviderInfo.providerFp);
                setProviderNoticeTick((n) => n + 1);
              }
            }}
            className="shrink-0 px-2 py-0.5 rounded text-[0.8125rem] font-medium text-ink-muted hover:text-ink border border-canvas-deep hover:bg-canvas-warm"
          >忽略</button>
        </div>
      )}

      {/* Provider-switch notice — fades after 5s. Tells the user we just
          stripped thinking blocks from on-disk jsonl so cc switch's new
          backend won't reject the resumed history. */}
      {!(ctxOverflow && ctxOverflow.ownerKey === sessionQueueKey) && shownNotice && (
        <div className="shrink-0 mx-6 mt-2 px-3 py-2 rounded-md cg-tone-warn border flex items-start gap-2 animate-fade-up">
          <span className="text-[0.8125rem] font-body leading-snug flex-1">
            {/* r198:plain 的提示(转到后台的结果)不带图标,整行就是提示原文 */}
            {shownNotice.plain ? null : '🔄 '}{shownNotice.text}
          </span>
          {/* 三振出局(attach 连败 ATTACH_MAX_TRIES 次)后的手动重连入口。原文案让用户
              "切走再切回"才能重试 —— 那是把复位动作交给用户去猜。点这里等价:清该 pid
              的失败计数 + 清 reattach 闩锁 + bump nonce 触发 auto-reattach effect。 */}
          {shownNotice.retryPid && (
            <button
              onClick={() => {
                if (attachFailRef.current?.pid === shownNotice.retryPid) attachFailRef.current = null;
                reattachedPidRef.current = null;
                setProviderSwitchNotice(null);
                // nonce 是必须的:重试时 backgroundPid 没变,effect 的 deps 被 Object.is
                // 短路就永不重跑(这条踩过)。
                setAttachRetryNonce((n) => n + 1);
              }}
              className="shrink-0 px-2 py-0.5 rounded text-[0.8125rem] font-medium border border-[var(--cg-warn-border)] hover:bg-[var(--cg-hover)]"
            >重试</button>
          )}
          <button
            onClick={() => setProviderSwitchNotice(null)}
            className="opacity-75 hover:opacity-100 text-[0.875rem] leading-none px-1"
            title="关闭"
          >×</button>
        </div>
      )}

      {/* 第三方 provider 上下文达阈值时的 GUI 侧压缩建议横幅(原生 auto-compact 对第三方
          不可靠;GUI 只提示,由用户点击确认才 /compact,绝不自动触发)。 */}
      <AutoCompactBanner
        key={selectedSession.sessionId || 'draft'}
        contextPct={contextPct}
        idle={!isStreaming && !compacting}
        enabled={paneIsActive && !!(currentProvider?.providerHint && currentProvider.providerHint !== 'anthropic') && !!selectedSession.sessionId}
        onCompact={() => handleSend('/compact')}
      />

      {/* G4:上下文超窗 / compact 失败(413) 的恢复引导。带操作按钮,不自动重试。
          串扰#8:按归属门控,只在触发它的会话下显示(切会话不残留,不搞异步清理)。 */}
      {ctxOverflow && ctxOverflow.ownerKey === sessionQueueKey && (
        <div className="shrink-0 mx-6 mt-2 px-3 py-2.5 rounded-md cg-tone-err border animate-fade-up">
          <div className="text-[0.8125rem] font-body leading-snug mb-2">
            ⚠️ {ctxOverflow.wasCompact ? '/compact 失败' : '上下文超出模型窗口'}：
            {ctxOverflow.limit
              ? `当前对话 ${Math.round(ctxOverflow.used / 1000)}k tokens，已超过该模型的真实上下文窗口 ${Math.round(ctxOverflow.limit / 1000)}k。`
              : '当前对话已超过模型上下文上限，'}
            {ctxOverflow.wasCompact ? '压缩需要把整段对话发给模型做摘要，请求本身也超限，所以压缩无法执行。' : '上游拒绝了整个请求。'}
            {ctxOverflow.limit && ctxOverflow.limit < 190000 ? (
              <span className="block mt-1">
                该第三方模型窗口（{Math.round(ctxOverflow.limit / 1000)}k）远小于官方 200k——CLI 按 200k 估算，自动压缩不会提前触发，长对话或多工具回合会在中途突然超限，且此时压缩多半也救不回。长任务建议换窗口更大的模型或档位；用这个模型时尽量勤开新会话。
              </span>
            ) : null}
            选择下面任一方式恢复：
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!ctxOverflow.has1m && (
              <button
                onClick={() => {
                  const base = String(currentModel || '').replace(/\[1m\]/i, '');
                  if (base) useStore.getState().setModelFor(sessionQueueKey, base + '[1m]');
                  setCtxOverflow(null);
                  setProviderSwitchNotice({ text: '已切到 1M 上下文模型，可继续对话或重试 /compact。' });
                }}
                className="px-2.5 py-1 rounded text-[0.8125rem] font-medium text-white bg-red-600 hover:bg-red-700"
                title="给当前模型加 [1m] 后缀，窗口扩到 1M（需 provider 支持）"
              >切 1M 上下文模型</button>
            )}
            <button
              onClick={() => {
                const _s = getLocalSession();
                if (_s) {
                  const _nd = newDraftId(); // r26-B5:迁移目标键与将创建 draft 同 draftId
                  useStore.getState().migrateSessionKey?.(_s.sessionId || '', queueKeyFor({ projectHash: _s.projectHash, draftId: _nd }));
                  setSelectedSession({ ..._s, sessionId: null, draft: true, draftId: _nd });
                }
                setChatMessages([]);
                // 转 draft 必清 pane 历史归属(claimPaneMessages 契约自守是兜底,这里是正路)
                useStore.getState().setPaneMessages(tabIndex, []);
                setCtxOverflow(null);
              }}
              className="px-2.5 py-1 rounded text-[0.8125rem] font-medium border border-[var(--cg-err-border)] hover:bg-[var(--cg-hover)]"
              title="在同一工作区新建一个空会话"
            >新建会话</button>
            <span className="text-[0.75rem]">或：把鼠标悬停到较早的消息上 → 回滚，删除最旧的对话轮次后再继续。</span>
            <button onClick={() => setCtxOverflow(null)} className="ml-auto opacity-75 hover:opacity-100 text-[0.875rem] leading-none px-1" title="关闭">×</button>
          </div>
        </div>
      )}

      {/* wrapper:让"回到底部"按钮锚定消息区底部(而非猜输入框高度的 bottom-24)——
          输入框高度可变(多行/任务清单/附件),固定偏移总有挡住输入框的时候 */}
      {/* genui action Provider 挂**窗格根**(PLAN §1.3.2)。往下一层挂到 MessageList 上是
          错的:那里只有已定稿消息,流式气泡与 visibleChat 是它的兄弟节点,流式期的围栏就会
          拿不到能力 = 按钮全只读且"点了没反应、无报错"。Provider 不产生 DOM 节点。 */}
      <GenuiActionProvider value={genuiAction}>
      <div ref={setScrollShellEl} className="flex-1 min-h-0 relative">
      {paneCount === 1 && !mobileChrome && !showAgentView && (
        <ChatWidthResizeHandles scrollContainerRef={containerRef} hasTurnScrubber={userTurns.length >= 2} />
      )}
      {/* data-chat-scroll:气泡用 closest() 找到"自己所在窗格的滚动容器"(分屏时每个窗格
          一个,不能拿 window),据其可视高度决定长回复要不要补底部复制按钮。 */}
      <div
        ref={setContainerRef}
        onScroll={handleScroll}
        onWheel={handleScrollWheel}
        onPointerDown={handleScrollPointer}
        data-cgui="message-list"
        data-chat-scroll
        data-generation={paneGeneration || undefined}
        data-run-id={streamRunId || undefined}
        className="h-full overflow-y-auto relative z-10"
      >
        <div className="min-h-full" style={{ paddingBottom: 'var(--cgui-drawer-pad-b, 0px)' }}>
          {visibleMessages.length === 0 && renderChat.filter((m) => m.type !== 'btw').length === 0 ? (
            <div className="mobile-draft-empty flex items-center justify-center h-full text-ink-muted text-sm font-body">
              {selectedSession?.draft ? '开始你的第一条消息 ↓'
                : (historyLoad?.failed && historyLoad.sessionId === selectedSession?.sessionId) ? (
                  <div className="flex flex-col items-center gap-2">
                    <span>{historyLoad.failed === 'timeout' ? '读取会话历史超时，可重试' : '读取会话历史失败，可重试'}</span>
                    <button
                      type="button"
                      onClick={() => {
                        const s = getLocalSession();
                        if (s?.sessionId && s?.projectHash) fetchMessagesForTab(s.sessionId, s.projectHash);
                      }}
                      className="px-3 py-1.5 rounded-lg border border-canvas-deep bg-canvas-warm text-[0.8125rem] font-body text-ink-muted hover:text-ink"
                    >重试</button>
                  </div>
                ) : '该会话没有可显示的消息'}
            </div>
          ) : (
            <>
              {/* r151l:服务端还有更早历史时的入口。与下面"本地渐进挂载"提示是两回事:
                  那条说的是"全量已在内存、只是没挂 DOM",这条说的是"磁盘里还有没取回来的"。 */}
              {(canLoadOlder || loadingOlder) && (
                <div data-history-load-older className="px-6 pt-3 pb-1 text-center">
                  <button
                    type="button"
                    onClick={handleLoadOlder}
                    disabled={loadingOlder}
                    className="px-3 py-1.5 rounded-lg border border-canvas-deep bg-canvas-warm text-[0.8125rem] font-body text-ink-muted hover:text-ink disabled:opacity-50 disabled:cursor-default"
                    title="从磁盘再取一页更早的历史消息"
                  >
                    {loadingOlder ? '正在加载更早的消息…' : '加载更早的消息'}
                  </button>
                </div>
              )}
              {historyCapped && (
                <div data-history-cap className="px-6 py-2 text-center text-[0.75rem] text-ink-faint font-body select-none">
                  已保留最近 2000 条消息，更旧的内容不再加载
                </div>
              )}
              {/* 渐进挂载:被裁掉的行在这里留**一行提示**(不带 data-turn-uuid —— 它不是一轮,
                  也不冒充高度占位)。它同时是"该补齐了"的可视提示:内容加在视口上方时,
                  锚定 effect 会把用户眼睛盯着的那一行搬回原位(§H.5)。 */}
              {mountFromResolved > 0 && (
                <div
                  data-turn-placeholder
                  className="px-6 py-2 text-center text-[0.75rem] text-ink-faint font-body select-none"
                >
                  更早的 {mountFromResolved} 条消息尚未加载，向上滚动继续加载
                </div>
              )}
              <MessageList
                messages={peerPlacement.list}
                onRetryTurn={stableRetryTurn}
                onRetryTool={stableRetryTool}
                onRollback={stableRollback}
                onFork={forkCurrentSession}
                onOpenSideBranch={openSideBranchAtTurn}
                onQuoteToParent={currentSideBranch ? quoteToParent : null}
                retryActiveUuid={retryActiveUuid}
                hiddenSendIds={sendNoticeSeen.perTurn}
                liveHostUuid={reattachHostUuid}
                liveHostValue={reattachHostValue}
                liveActiveUuid={reattachActiveUuid}
              />
              {historyApiErrorUi && (
                <div key={`api-error-actions-${historyApiErrorUi.uuid || ''}`}>
                  <ApiErrorActions action={historyApiErrorUi.action} hints={historyApiErrorUi.hints} {...apiErrorActionProps} />
                </div>
              )}
              {/* btw 旁问不再进主流内联渲染 —— 改由右下角 BtwWindow 浮窗聚合成连续线程。 */}
              {renderChat.filter((msg) => msg.type !== 'btw' && !peerPlacement.placed.has(msg.uuid) && !peerMerge.taken?.has(msg.uuid)).map((msg, i) => (
                <div key={msg.uuid || i} data-turn-uuid={msg.uuid} data-turn-role={msg.type}>
                  {msg.type === 'compact'
                    ? <CompactDivider />
                    : msg.type === 'goal'
                    ? null
                    : msg.type === 'task-notice'
                    ? <TaskNoticeRow notice={msg} />
                    : msg.type === 'peer-message'
                    ? <PeerMessageBubble message={msg} />
                    : msg.type === 'denial'
                    ? <DenialNotice denial={msg} />
                    : msg.type === 'denial-circuit-open'
                    ? <AutoDenialCircuitOpenNotice notice={msg} />
                    : msg.type === 'model-fallback'
                    ? <ModelFallbackNotice notice={msg} />
                    : msg.type === 'mode-mismatch'
                    ? <ModeMismatchNotice notice={msg} permKey={sessionQueueKey} />
                    : msg.type === 'turn'
                    ? <>
                        {/* r186:同 MessageList —— Provider 恒在,只有重接时那一轮的回合拿到宿主值 */}
                        <LiveHostContext.Provider value={reattachHostUuid && msg.uuid === reattachHostUuid ? reattachHostValue : null}>
                          <TurnBubble turn={msg} onRetry={handleRetryTurn} onRetryTool={(toolCall) => handleRetryTool(msg, toolCall)}
                            onOpenSideBranch={openSideBranchAtTurn} onQuoteToParent={currentSideBranch ? quoteToParent : null}
                            retryActive={retryActiveUuid === msg.uuid}
                            hiddenSendNotices={liveSendHidden.get(msg.uuid) || null} isLiveTurn={Boolean(reattachActiveUuid && msg.uuid === reattachActiveUuid)} />
                        </LiveHostContext.Provider>
                        {/* r176:动作区与历史回合共用 ApiErrorActions(三种动作的处理函数不变)。 */}
                        {(msg.errorAction || msg.errorHints) && (
                          <ApiErrorActions action={msg.errorAction || null} hints={msg.errorHints || null} {...apiErrorActionProps} />
                        )}
                      </>
                    : <MessageBubble message={{ ...msg, role: msg.type }}
                        onRollback={msg.type === 'user' ? handleRollback : undefined} />}
                </div>
              ))}
              {/* reattach(切走再切回)不画流式气泡:同一段内容已经完整留在上面的历史卡里,
                  再画一遍就是用户看到的"一条回复被拆成两个气泡 + 中间内容重复"。改由历史卡
                  单一来源渲染(流式事件降级成历史刷新触发器,见 refreshHistIfDue)。 */}
              {liveTurnVisible && (
                <>
                  {/* 动效统一:气泡在前(头像 ✻ 呼吸),状态文字行随内容之后,
                      不再让独立的 LoadingMark 与完成后的静态头像形成两套视觉物 */}
                  {/* 引导消息切流(设计丙):有并入条目时按切口把流式块切成几段,气泡落在切口,
                      其后的块开进新的回合容器;没有则是原来的单气泡。r119 起整块由 liveStreamBubble
                      记忆化(见组件顶层 useMemo 注释);下面的状态行必须留在外面 —— 它要跟着
                      isStreaming/stopping 变,不能被正文记忆化拖住。 */}
                  <LiveHostContext.Provider value={liveHostValue}>
                    {liveStreamBubble}
                  </LiveHostContext.Provider>
                  {/* r157:状态行被最后一个工作组的头行承载时,底部不再另起一行 */}
                  {!liveLineHosted && (
                    <StreamingStatusLine
                      blocks={streamingBlocks}
                      thinking={streamingThinking}
                      text={streamingText}
                      toolCalls={streamingToolCalls}
                      streamStart={streamStartRef.current}
                      stopping={stopping}
                      compacting={liveCompacting}
                      tokenRate={liveTokenRate}
                    />
                  )}
                </>
              )}
              {/* 兜底:流式气泡此刻没在画(后台态 / 切回重放 / 首字还没到)时,并入的消息
                  也必须看得见 —— chip 区已经不再显示它,这里不画就等于用户说的话凭空消失。
                  画在流末;回合收尾后由 jsonl 给出真实位置(persisted 去重接管)。 */}
              {!liveTurnVisible && renderLiveSteerItems.map(renderSteerBubble)}
              {/* r191:无快照重接的尾巴 —— 正在跑的那一轮接着往下写的正文 / 思考,画在底部状态行之上 */}
              {!liveTurnVisible && reattachTailView}
              {/* Connecting 占位:仅在「没有任何可见内容」时显示(空占位 block 不算)。
                  之前误用 streamingBlocks.length===0,而 content_block_start 一开始就
                  push 空 block→占位符消失但内容又没来→空白无动画(回归)。改用 .some
                  判断真正有内容的 block,和上面的回复气泡严格互斥,不再跳位也不再空白。*/}
              {/* reattach 同样不显示 Connecting:重放的首批 content_block_delta 找不到
                  detach 前就被消费掉的 content_block_start,会被丢弃 → 占位一直挂着,
                  就是用户看到的"切回先闪一段 Connecting"。 */}
              {liveVisible && isStreaming && !reattachStream && !streamingText && !streamingThinking && streamingToolCalls.length === 0 && !streamingBlocks.some((b) => (b?.content?.length > 0) || b?.toolCall) && (
                // 头像位统一用官方 Claude logo(ProviderAvatar,与完成后气泡头像同一视觉物),
                // 加载时 thinking 呼吸、完成静止 —— 一致不割裂(用户明确"用左上角 logo 做头像")。
                // 右侧是共享的底部状态行(连接中 / 正在压缩上下文 / 点停止后停止中),与流式行互斥,同一时刻只有一个;
                // 词只从 liveStatusLabel 取(与流式行同一个选词函数、同一个 stopping 状态),这里不手写词表。
                <div className="px-6 py-4 animate-fade-in">
                  <div className="max-w-[var(--content-max)] mx-auto flex items-start gap-4">
                    {showChatAvatar && <ProviderAvatar model={streamingModel} size={34} thinking />}
                    <div className="flex-1 min-w-0">
                      <div className={`flex items-center ${showChatAvatar ? 'min-h-[34px]' : 'min-h-[24px]'}`}>
                        <LiveStatusLine
                          label={liveStatusLabel({ stopping, compacting, sawModelOutput: false })}
                          startedAt={streamStartRef.current}
                        />
                      </div>
                      {/* 压缩进行中:不确定态动画条(SDK 无真实百分比)。 */}
                      {compacting && <CompactProgressBar />}
                      {contextTokens > 100_000 && (
                        <div className="text-[0.75rem] text-ink-faint font-body mt-1">
                          上下文较大({Math.round(contextTokens / 1000)}k)，首字可能较慢；若长时间无响应,可点停止后 <code className="font-mono">/compact</code> 压缩或换 provider。
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
              {/* reattach 唯一的活体指示:气泡与 Connecting 都关掉了,只留这一行状态
                  (在做什么 + 已用时长),否则历史卡两次刷新之间界面完全静止,像卡死。
                  r186:那一轮在历史里的回合最后一个工作组头行承载了状态行时,这里不再另起一行。 */}
              {liveVisible && isStreaming && reattachStream && !reattachHostUuid && (
                <StreamingStatusLine
                  blocks={streamingBlocks}
                  thinking={streamingThinking}
                  text={streamingText}
                  toolCalls={streamingToolCalls}
                  streamStart={streamStartRef.current}
                  lastUpdateAt={getHistFreshAt}
                  sawModelOutput={sawModelOutput}
                  stopping={stopping}
                  compacting={!!liveStatus?.compacting}
                />
              )}
              {/* 等待状态行(G):压缩中/API 重试/限流等待的明确说明。与 StreamingStatusLine
                  并存不互斥:那行说"正在产出什么",这行说"为什么在等"。缩进对齐正文列。 */}
              {liveVisible && isStreaming && liveStatus && (
                <div className="px-6 -mt-1 pb-3 animate-fade-in">
                  <div className={`max-w-[var(--content-max)] mx-auto ${showChatAvatar ? 'pl-[50px]' : ''}`}>
                    <div className="flex items-center gap-2 text-[0.8125rem] text-ink-faint font-body">
                      <Loader2 size={11} className="animate-spin shrink-0 text-amber-600" />
                      <span>{liveStatus.text}</span>
                    </div>
                    {/* r11-⑥:自动压缩进行中 —— 与手动压缩同一不确定态动画条
                        (CompactProgressBar),起止随真实 status/compact_boundary 事件。 */}
                    {liveStatus.compacting && <CompactProgressBar />}
                  </div>
                </div>
              )}
              {/* r151a:自动档审核进行中(CLI 的 permission_check_status)。按 tool_use_id 找不到工具名时说"操作"。 */}
              {liveVisible && isStreaming && auditChecking.length > 0 && (
                <div className="px-6 -mt-1 pb-3 animate-fade-in">
                  <div className={`max-w-[var(--content-max)] mx-auto ${showChatAvatar ? 'pl-[50px]' : ''}`}>
                    <div data-testid="audit-checking" className="flex items-center gap-2 text-[0.8125rem] text-ink-faint font-body">
                      <Loader2 size={11} className="animate-spin shrink-0 text-emerald-600" />
                      <span>{auditChecking[auditChecking.length - 1].toolName ? `正在审核 ${auditChecking[auditChecking.length - 1].toolName}…` : '正在审核操作…'}</span>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
        </div>

      {!autoScroll && (
        // 居中悬在消息区底沿 = 输入框正上方,由 wrapper 锚定,不再依赖输入框高度猜测
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20">
          {/* r169:只有图标,读屏与测试都按名字找不到 —— 补无障碍名称(悬停提示同名,与子代理视图一致) */}
          <button aria-label="回到底部" title="回到底部" onClick={() => {
              // Scroll ONLY the messages container — scrollIntoView would scroll
              // every scrollable ancestor (incl. the root flex), shoving the
              // header off-screen and leaving a blank gap at the bottom (#16).
              const el = containerRef.current;
              if (el) {
                const target = Math.max(0, el.scrollHeight - el.clientHeight);
                writeProgrammaticScroll(el, target, 'return-bottom');
              }
              userScrolledAwayRef.current = false;  // AZ3:显式回到底部 → 恢复跟随
              setAutoScroll(true);
            }}
            className="bg-canvas border border-canvas-deep hover:bg-canvas-warm rounded-full p-2 shadow-panel transition-colors">
            <ChevronRight size={14} className="text-ink-muted rotate-90" />
          </button>
        </div>
      )}
      </div>
      </GenuiActionProvider>

      {/* r11-⑤:居中体检/清理模态(portal 到 body;错误行动卡与 ⋮ 常驻入口共用)。 */}
      {repairModal && (
        <RepairCompatModal
          sessionId={repairModal.sessionId}
          projectHash={repairModal.projectHash}
          onClose={() => setRepairModal(null)}
          onHint={applyRepairHint}
          onCleaned={(sid, ph) => {
            dropRepairHint(sid); // 已清理/已干净 → 旧统计过时,连带清持久化条目
            if (ph) fetchMessagesForTab(sid, ph, { silent: true });
          }}
          onNotice={(n) => setProviderSwitchNotice(n)}
        />
      )}
      <ChatInput
        onSend={handleSend}
        onStop={handleStop}
        // r119:停止请求已发出、本轮还没结束 → 停止键进入「停止中」(禁用 + 文案变化)。
        // 就地反馈,不等任何网络回话 —— 这就是"点了没反应"那一半的修法。
        stopping={stopping}
        onStopBackground={stopSessionBackground}
        onAccelerate={messageQueue.length > 0 ? handleAccelerate : undefined}
        // ⚡「并入」只在服务端确实有本会话活 slot 时可点:前台流拿到 pid(liveChatPid)或
        // 回合已转后台(backgroundPid)。connecting 窗口两者皆空 → 置灰,不给"点了没反应"。
        canSteer={!!(liveChatPid || backgroundPid)}
        // H 转后台:仅本地前台流式时提供(backgroundPid-only 态已在后台,无意义)。
        onBackground={isStreaming ? handleBackgroundify : undefined}
        // A 输入预测:promptSuggestion 已按本会话的 key 取(见声明处),不会串窗;流式中不显示。
        suggestion={(!isStreaming && !backgroundPid && promptSuggestion) ? promptSuggestion : null}
        onDismissSuggestion={dismissSuggestion}
        disabled={false}
        // Composer treats "background CLI still running" the same as local
        // streaming for UI purposes: send button becomes the small rounded-
        // rect stop, banner shows "继续工作中…".
        isStreaming={isStreaming || !!backgroundPid}
        backgroundWorking={backgroundOnly && bgBannerDue}
        queueLength={messageQueue.length}
        queueItems={messageQueue}
        paneId={paneId}
        claimDraft={claimDraft}
        onRefreshQueueEvidence={refreshQueueEvidence}
        onRemoveFromQueue={removeFromQueueAt}
        onEditFromQueue={editFromQueueAt}
        todos={currentTodos}
        plans={currentPlans}
        goal={effectiveGoal}
        permKey={sessionQueueKey}
        sessionId={selectedSession?.sessionId || null}
        tabIndex={tabIndex}
        onBtwOpen={(messages.length > 0 || selectedSession?.sessionId || paneCount <= 1) ? openBtw : undefined}
        btwUnread={btwUnread}
        mobileChrome={mobileChrome}
        onAutoContinue={handleAutoContinue}
        coveredBySubagent={showAgentView}
      />
    </div>
    </ChatWorkspaceContext.Provider>
  );
});

// (P2.0) ModelSelector / ProviderSwitcher / RemoteControlButton 已抽离到
// components/SessionSelectors.jsx(消循环 import,composer 与 App 共用)。

// P1.4 Provider 管理(设置→Provider tab)。原顶栏 ProviderSwitcher 弹层的管理段整体
// 迁到这里:增删改/测试/隐藏/批量删除/cc-switch 导入/默认模型·档位映射/OpenAI 模型多选,
// 一项不少;点行仍可切换。顶栏 ProviderSwitcher 瘦身为纯切换列表(见下),底部链到本页。
// Switching overwrites ~/.claude/settings.json with the chosen provider snapshot
// (server backs it up first); the file-watcher then broadcasts provider-change.
function ProviderManager({ initialEditId = null }) {
  const ms = useMultiSelect();
  // r125:首帧用最近一次成功的列表(模块级缓存),加载失败时保留它(P3-1)。
  const [providers, setProviders] = useState(() => (Array.isArray(getCachedProviderList()?.providers) ? getCachedProviderList().providers : []));
  // OpenAI-format providers (codex/opencode) — routed through the embedded
  // Anthropic↔OpenAI proxy on switch so the claude CLI can use them.
  const [openaiProviders, setOpenaiProviders] = useState(() => (Array.isArray(getCachedProviderList()?.openaiProviders) ? getCachedProviderList().openaiProviders : []));
  const [customProviders, setCustomProviders] = useState(() => (Array.isArray(getCachedProviderList()?.customProviders) ? getCachedProviderList().customProviders : []));
  const [overrides, setOverrides] = useState({});
  const [switching, setSwitching] = useState(false);
  // Optimistic current id: the CC Switch db's is_current isn't updated by us
  // (we never write that db), so after a switch we mark the active one locally.
  const [activeId, setActiveId] = useState(null);
  // cc-switch providers can't be deleted from the read-only db, so "hiding" them
  // (server-persisted set of ids) is how a removal sticks. Custom providers are
  // truly deleted instead.
  const [hiddenProviders, setHiddenProviders] = useState(new Set());
  const [showHidden, setShowHidden] = useState(false);
  const currentProvider = useStore((s) => s.currentProvider);

  const [importStatus, setImportStatus] = useState({ imported: true, ccSwitchAvailable: false, ccSwitchCount: 0 });
  const [importing, setImporting] = useState(false);
  // r125:加载失败(服务端报错 / 形状不对 / 超时)不清空列表,只显示错误行 + 「重试」(P3-1);
  // /api/providers 经 fetchProviderList 在途复用(P3-2)。
  const [listError, setListError] = useState('');
  // r126:服务端的结构化警告(某份配置 json 损坏 / cc-switch 库出错),列表每次重拉都刷新,修好即消失。
  const [listWarnings, setListWarnings] = useState(() => (Array.isArray(getCachedProviderList()?.warnings) ? getCachedProviderList().warnings : []));
  const load = () => {
    fetchProviderList().then((d) => {
      setProviders(d.providers);
      setOpenaiProviders(Array.isArray(d.openaiProviders) ? d.openaiProviders : []);
      setCustomProviders(Array.isArray(d.customProviders) ? d.customProviders : []);
      setOverrides(d.overrides && typeof d.overrides === 'object' ? d.overrides : {});
      setListWarnings(Array.isArray(d.warnings) ? d.warnings : []);
      setListError('');
      // R3:顺手把用户自填单价装进计价层。pricing.js 自己也会 hydrate + 监听
      // cgui:provider-change,这里只是省掉一次往返,不是唯一入口。
      setUserPrices(Array.isArray(d.customProviders) ? d.customProviders : []);
    }).catch((e) => setListError(e?.message || '加载失败'));
    fetch('/api/providers/import-status').then((r) => r.json())
      .then((d) => setImportStatus(d || {})).catch(() => {});
    fetch('/api/prefs/hidden-providers').then((r) => r.json())
      .then((d) => setHiddenProviders(new Set(Array.isArray(d.hidden) ? d.hidden : [])))
      .catch(() => {});
  };
  const importFromCCSwitch = async () => {
    setImporting(true);
    try {
      const r = await fetch('/api/providers/import-from-ccswitch', { method: 'POST' });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '导入失败');
      load();
    } catch (e) { confirmDialog(`导入失败: ${e.message}`); }
    finally { setImporting(false); }
  };
  const persistHiddenProviders = (set) => {
    fetch('/api/prefs/hidden-providers', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden: [...set] }),
    }).catch(() => {});
  };
  const toggleHideProvider = (id) => {
    setHiddenProviders((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      persistHiddenProviders(next);
      return next;
    });
  };
  const removeCustom = async (id, name) => {
    if (!(await confirmDialog(`删除自定义 Provider「${name}」?`, { danger: true, confirmText: '删除' }))) return;
    // If this provider is open in the edit form, close it first — otherwise the
    // form lingers on a now-deleted target ("更新" would 404).
    setEditingProvider((cur) => (cur?.id === id ? null : cur));
    // r126:删除被拒(如 custom-providers.json 损坏 → 409 CONFIG_CORRUPT)要让用户看到原因,不再吞掉。
    try {
      const r = await fetch(`/api/custom-providers/${id}`, { method: 'DELETE' });
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || `删除失败（${r.status}）`); }
    } catch (e) { confirmDialog(`删除失败：${e.message}`); }
    load();
  };
  const [editingProvider, setEditingProvider] = useState(null);
  // 行内编辑直达(顶栏切换卡片每行的铅笔按钮):自定义项在列表加载后自动进编辑态;
  // 导入项(ccswitch/openai)的编辑内容(档位映射/模型管理)本就在行内展开,无需定位。
  // 每个 editId 只处理一次:列表刷新(import/provider-change 后的 load)会换 customProviders
  // 引用,不设闸会把用户正在编辑的表单反复重置(判官 S3)。
  const handledEditIdRef = useRef(null);
  useEffect(() => {
    // editId 清空(弹窗关闭)时复位闸:之后再次点同一行铅笔才能再进编辑态(判官 delta)。
    if (!initialEditId) { handledEditIdRef.current = null; return; }
    if (handledEditIdRef.current === initialEditId) return;
    const p = customProviders.find((x) => x.id === initialEditId);
    if (p) { handledEditIdRef.current = initialEditId; setEditingProvider(p); }
  }, [initialEditId, customProviders]);
  useEffect(() => {
    load();
    const onCh = () => load();
    window.addEventListener('cgui:provider-change', onCh);
    return () => window.removeEventListener('cgui:provider-change', onCh);
  }, []);

  // Always render — even with zero providers the panel still hosts the
  // "添加 Provider" form, so a fresh machine (no CC Switch, nothing added yet)
  // can set up its first provider.

  // 审计批挂账:isCur 兼配 dupOf 里的 id(raw 数组无 dupOf 时退化为原判定)。
  const isCur = (p) => rowIsCurrent(p, activeId);
  const cur = providers.find(isCur) || openaiProviders.find(isCur) || customProviders.find(isCur);
  // providerHint is lowercase server-side (pricing/compare logic depends on it),
  // so capitalize only for display.
  const capHint = (h) => (h ? h.charAt(0).toUpperCase() + h.slice(1) : h);

  const switchTo = async (id, model) => {
    setSwitching(true);
    try {
      const r = await fetch('/api/provider/switch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(model ? { id, model } : { id }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '切换失败');
      notifyOauthMissing(d); // r10-10:切官方但未检测到订阅登录 → 全局横幅指引
      setActiveId(id);
      useStore.getState().clearModelOverrides?.();
      useStore.getState().fetchProvider?.();
      useStore.getState().fetchModel?.();
      // Notify ModelSelector et al. so their live-fetched catalogue re-keys to the
      // new provider instead of showing the previous provider's fetched models.
      window.dispatchEvent(new CustomEvent('cgui:provider-change'));
    } catch (e) {
      confirmDialog('切换 provider 失败：' + e.message);
    }
    setSwitching(false);
  };

  const rows = mergeProviderLists({ providers, openaiProviders, customProviders, hidden: showHidden ? null : hiddenProviders });
  const hasCustom = customProviders.length > 0;
  const hiddenCount = [...providers, ...openaiProviders].filter((p) => hiddenProviders.has(p.id)).length;
  const [selectedRowId, setSelectedRowId] = useState(null);
  const inspectedRow = rows.find((p) => p.id === selectedRowId) || rows.find(isCur) || rows[0] || null;

  const masterListPane = (
    <div className="h-full flex flex-col min-h-0 bg-canvas-warm/25">
      <div className="px-3 py-2 border-b border-canvas-deep flex items-center gap-1 shrink-0">
        <div className="text-[0.75rem] text-ink-faint uppercase tracking-wider font-body flex-1 truncate">
          全部 Provider <span className="text-ink-ghost normal-case tracking-normal">· 点击切换</span>
        </div>
        {hasCustom && <SelModeToggle selMode={ms.selMode} onToggle={() => (ms.selMode ? ms.exit() : ms.enter())} size={12} />}
      </div>
      <ProviderListWarning warnings={listWarnings} className="mx-2.5 my-1.5" />
      {listError && (
        <div data-testid="provider-list-error"
          className="mx-2.5 my-1.5 px-2 py-1.5 rounded border border-warning/30 bg-warning/10 text-[0.75rem] text-warning font-body flex items-center gap-2">
          <span className="flex-1 min-w-0 truncate" title={listError}>
            Provider 列表加载失败：{listError}{rows.length ? '。当前显示的是上一次加载的结果。' : ''}
          </span>
          <button type="button" onClick={load}
            className="shrink-0 px-1.5 py-0.5 rounded border border-warning/40 hover:bg-warning/15 transition-colors">重试</button>
        </div>
      )}
      {ms.selMode && hasCustom && (
        <BatchBar count={ms.count} busy={ms.busy} noun="个 Provider" onExit={ms.exit}
          allIds={customProviders.map((p) => p.id)} onSetAll={ms.setAll} selectedSet={ms.selected}
          onDelete={async () => {
            const res = await ms.runDelete(
              (id) => fetch(`/api/custom-providers/${id}`, { method: 'DELETE' }).then(async (r) => { if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || '删除失败'); } }),
              { noun: '个 Provider', nameOf: (id) => customProviders.find((p) => p.id === id)?.name || id });
            if (res) load();
          }} />
      )}
      <div className="flex-1 min-h-0 overflow-y-auto p-1.5 space-y-0.5">
        {rows.map((p) => {
          const active = isCur(p);
          const selected = inspectedRow?.id === p.id;
          return (
            <div
              key={p.id}
              data-active={selected || active ? 'true' : undefined}
              className={`cgui-cds-soft rounded-lg px-2 py-1.5 ${hiddenProviders.has(p.id) ? 'opacity-50' : ''}`}
            >
              <div className="flex items-center gap-1.5 group/prov">
                {ms.selMode && p.source === 'custom' && (
                  <SelCheckbox checked={ms.selected.has(p.id)} onClick={() => ms.toggle(p.id)} size={13} />
                )}
                <button
                  type="button"
                  disabled={switching}
                  onClick={() => {
                    setSelectedRowId(p.id);
                    if (ms.selMode && p.source === 'custom') {
                      ms.toggle(p.id);
                    } else {
                      switchTo(p.id);
                    }
                  }}
                  className={`flex-1 min-w-0 text-left flex items-center gap-2 max-md:flex-wrap ${switching ? 'opacity-50' : ''}`}
                >
                  <ProviderMark row={p} name={p.name} official={p.source === 'official'} size={16} />
                  <span title={p.name} className={`flex-1 min-w-0 max-md:!basis-full text-xs font-body truncate ${active ? 'text-[var(--cgui-brand)] font-medium' : 'text-ink'}`}>{p.name}</span>
                  {p.models?.length > 0 && <span className="text-[0.6875rem] px-1 py-px bg-canvas-deep text-ink-faint rounded font-mono shrink-0">{p.models.length}</span>}
                  <ProviderSourceBadge p={p} />
                  {active && <Check size={12} className="text-[var(--cgui-brand)] shrink-0" />}
                </button>
                {!ms.selMode && p.source === 'custom' && (
                  <span className="flex items-center gap-0.5 opacity-0 group-hover/prov:opacity-100 group-focus-within/prov:opacity-100 max-md:opacity-100 transition-opacity shrink-0">
                    <button type="button" onClick={() => { setSelectedRowId(p.id); setEditingProvider(p); }} title="编辑" className="p-0.5 text-ink-faint hover:text-accent"><Pencil size={12} /></button>
                    <button type="button" onClick={() => removeCustom(p.id, p.name)} title="删除" className="p-0.5 text-ink-faint hover:text-error"><Trash2 size={12} /></button>
                  </span>
                )}
                {(p.source === 'ccswitch' || p.source === 'openai') && (
                  <button type="button" onClick={() => toggleHideProvider(p.id)} title={hiddenProviders.has(p.id) ? '取消隐藏' : '从列表隐藏'}
                    className="p-0.5 text-ink-faint hover:text-ink-muted shrink-0 opacity-0 group-hover/prov:opacity-100 group-focus-within/prov:opacity-100 max-md:opacity-100 transition-opacity">
                    {hiddenProviders.has(p.id) ? <ArchiveRestore size={12} /> : <EyeOff size={12} />}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {hiddenCount > 0 && (
        <button type="button" onClick={() => setShowHidden((v) => !v)}
          className="w-full text-left px-3 py-1.5 text-[0.75rem] text-ink-faint hover:text-ink-muted border-t border-canvas-deep font-body shrink-0">
          {showHidden ? '收起已隐藏' : `显示 ${hiddenCount} 个已隐藏的 provider`}
        </button>
      )}
      {importStatus.ccSwitchAvailable && (
        <div className="px-2.5 py-2 border-t border-canvas-deep shrink-0">
          <button type="button" onClick={importFromCCSwitch} disabled={importing}
            className="w-full text-[0.75rem] px-2 py-1.5 rounded border border-canvas-deep hover:bg-canvas-warm text-ink-muted font-body disabled:opacity-50">
            {importing
              ? '导入中…'
              : importStatus.imported
                ? `再次导入 cc-switch (${importStatus.ccSwitchCount} 项)`
                : `从 cc-switch 导入 (${importStatus.ccSwitchCount} 项)`}
          </button>
        </div>
      )}
    </div>
  );

  const detailConfigPane = (
    <div className="h-full overflow-y-auto">
      <div className="px-3.5 py-2.5 bg-canvas-warm/50 border-b border-canvas-deep">
        <div className="text-[0.75rem] text-ink-faint uppercase tracking-wider font-body">
          Provider 管理 · 当前:{cur?.name || capHint(currentProvider?.providerHint) || '—'}
        </div>
        <p className="text-[0.75rem] text-ink-faint font-body mt-1 leading-snug">
          切换会改写 <code className="font-mono">~/.claude/settings.json</code>（自动备份），<b>对新发的消息生效</b>。OpenAI 走本地代理 <code className="font-mono">:8788</code>、Anthropic 走 <code className="font-mono">:8789</code>（默认 300s 响应头超时，支持多 Key 池与档位覆盖）。
        </p>
      </div>
      <CustomProviderForm
        editing={editingProvider}
        customCount={customProviders.length}
        onCancel={() => setEditingProvider(null)}
        onSaved={() => { setEditingProvider(null); load(); }}
        onDirtyChange={(d) => { window.__cguiProviderFormDirty = d; }}
      />
      {inspectedRow && (inspectedRow.source === 'openai' || inspectedRow.source === 'ccswitch') && (
        <div className="px-3.5 py-2.5 border-t border-canvas-deep space-y-2">
          <div className="text-[0.75rem] font-medium text-ink font-body">
            当前项高级配置：{inspectedRow.name}
          </div>
          {inspectedRow.source === 'openai' && <OpenAIModelManager provider={inspectedRow} onSaved={load} />}
          <ProviderOverrideEditor provider={inspectedRow} override={overrides[inspectedRow.id]} onSaved={load} />
        </div>
      )}
    </div>
  );

  return (
    <div data-testid="provider-manager" className="border border-canvas-deep rounded-xl overflow-hidden bg-canvas min-h-[400px] flex flex-col">
      <SplitPane
        dimKey="setMasterW"
        resizerTestId="sub-panel-resizer"
        min={200}
        max={380}
        defaultSize={250}
        className="flex-1 min-h-[400px]"
        first={masterListPane}
        second={detailConfigPane}
      />
    </div>
  );
}

// r349 M2: 独立 ProviderManagerModal 已淘汰，ProviderManager 现内嵌于居中悬浮设置中心的「Provider」页（SettingsModalShell 承载脏表单守卫与 Esc 单层退场）。

// 上下文用量徽章 → 可点击,弹出 /context 风格的分项明细(#1)。数据来自后端
// `/api/context/:sessionId`(对会话 fork 副本跑 /context 后解析,原会话不受影响)。
const CTX_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#a3a3a3'];
// P1.2:徽章升级为「会话信息徽章」。info(可选)= 被收纳的会话头信息(模型/曾用/provider
// hint/工具调用数/token/费用/缓存统计),进弹层顶部分区;零态壳(contextTokens=0,新会话/
// 首回合前)按钮显 ModelBadge+provider hint,占用数据到达后切回 xx k/窗口 xx% 显示。
function ContextBreakdownButton({ contextTokens, contextWindow, contextPct, fmtTok, winLabel, sessionId, projectHash, cwd, model, info = null }) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState(null);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  // r11-⑨:产品原则 —— 点开立刻显示组成,任何情况不弹报错。精确计算失败/超时只置
  // 此标记(弹层底部一行小字"精确计算暂不可用"),已显示的组成保持不动(applyExactResult)。
  const [exactUnavailable, setExactUnavailable] = useState(false);
  const [justDone, setJustDone] = useState(false); // 刷新按钮:完成打勾闪一下
  const justDoneTimer = useRef(0);
  const [copiedHash, setCopiedHash] = useState(false);
  const hashCopyTimerRef = useRef(0);
  const [showMcp, setShowMcp] = useState(false);
  const wrapRef = useRef(null);
  const menuRef = useRef(null);
  const requestRef = useRef(null);
  // r148b A3:弹窗里的「刚刚 / N 分钟前」是按当前时间算的(relativeAgeLabel),却没有东西按时间刷新它 ——
  // 原来靠会话组件每 1.5 秒整体重渲染顺带更新,r148 去掉那个重渲染后,弹窗开着不动时这段文字就停住了。
  // 弹窗打开期间每 30 秒自己刷新一次;关着时不起定时器。
  const [, refreshAgeLabel] = useState(0);
  useEffect(() => {
    if (!open) return undefined;
    const id = setInterval(() => refreshAgeLabel((n) => n + 1), 30_000);
    return () => clearInterval(id);
  }, [open]);
  const canonicalKey = useMemo(
    () => contextCanonicalKey(sessionId, projectHash, cwd, model),
    [sessionId, projectHash, cwd, model],
  );
  const cachedBreakdown = useStore((s) => s.ctxBreakdownBySession[canonicalKey]);
  const contextCacheRevision = useStore((s) => s.contextCacheRevision);
  const localBreakdown = {
    model: model || '',
    totalTokens: contextTokens || 0,
    windowTokens: contextWindow || 0,
    pct: contextPct || 0,
    localOnly: true,
    categories: [
      { name: '当前上下文（本地统计）', tokens: contextTokens || 0, pct: contextPct || 0 },
      { name: 'Free space', tokens: Math.max(0, (contextWindow || 0) - (contextTokens || 0)), pct: Math.max(0, 100 - (contextPct || 0)) },
    ],
    mcpServers: [],
  };

  const cancelRequest = useCallback(() => {
    requestRef.current?.controller.abort();
    requestRef.current = null;
    setLoading(false);
  }, []);

  useEffect(() => {
    cancelRequest();
    if (open) {
      setData(cachedBreakdown || localBreakdown);
      setExactUnavailable(false);
    }
  // localBreakdown deliberately snapshots the current render when the identity changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canonicalKey, contextCacheRevision]);

  const effectiveSessionId = info?.sessionId || sessionId || null;
  const mountedRef = useRef(true);
  const activeSidRef = useRef(effectiveSessionId);
  activeSidRef.current = effectiveSessionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRequest();
      clearTimeout(justDoneTimer.current);
      clearTimeout(hashCopyTimerRef.current);
    };
  }, [cancelRequest]);

  useEffect(() => {
    setCopiedHash(false);
    clearTimeout(hashCopyTimerRef.current);
  }, [effectiveSessionId]);

  const handleCopySessionId = async (e) => {
    e.stopPropagation();
    const targetSid = effectiveSessionId;
    if (!targetSid) return;
    try {
      const ok = await copyText(targetSid);
      if (!ok || !mountedRef.current || activeSidRef.current !== targetSid) return;
      clearTimeout(hashCopyTimerRef.current);
      setCopiedHash(true);
      hashCopyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedHash(false);
      }, 1500);
    } catch {
      // 复制失败不置勾选、不关弹层、不抛未捕获异常
    }
  };

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e) => {
      if (wrapRef.current?.contains(e.target)) return;
      if (menuRef.current?.contains(e.target)) return;
      cancelRequest();
      setOpen(false);
    };
    // R1:window 捕获(同 ThemeToggle,详见那里注释);stopPropagation 仍挡住会话级停止监听。
    const onEsc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); cancelRequest(); setOpen(false); } };
    document.addEventListener('click', onDocClick);
    window.addEventListener('keydown', onEsc, true);
    return () => {
      document.removeEventListener('click', onDocClick);
      window.removeEventListener('keydown', onEsc, true);
    };
  }, [open, cancelRequest]);

  // 渲染后兜底钳制(回滚菜单同款):left=rLeft 是左对齐到按钮,而徽章位于右上统计区,
  // 340px 浮层易冲出右缘;窄屏/zoom 下 max-w 只收宽不挪 left,仍可能右溢。量真实矩形,
  // 任意方向越界就把 fixed left/top 拉回视口(视觉超出量 ÷ z 换算成布局px)。
  useLayoutEffect(() => {
    if (!open || !menuRef.current || !coords) return;
    const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const m = menuRef.current.getBoundingClientRect();
    const pad = 8;
    let nl = coords.left, nt = coords.top;
    if (m.right > window.innerWidth - pad) nl -= (m.right - (window.innerWidth - pad)) / z;
    if (m.left < pad) nl += (pad - m.left) / z;
    if (m.bottom > window.innerHeight - pad) nt -= (m.bottom - (window.innerHeight - pad)) / z;
    if (m.top < pad) nt += (pad - m.top) / z;
    if (Math.abs(nl - coords.left) > 0.5 || Math.abs(nt - coords.top) > 0.5) {
      setCoords((c) => ({ ...c, left: nl, top: nt }));
    }
  }, [open, coords, data]);

  const load = async () => {
    // r11-⑨:draft(还没 sessionId)没有可精确计算的对象 —— 静默跳过,不报错
    // (弹层继续显示本地估算/骨架,发送首条消息后自动可算)。
    if (!sessionId) { setExactUnavailable(true); return; }
    if (requestRef.current?.canonicalKey === canonicalKey) return;
    cancelRequest();
    const requestEpoch = useStore.getState().nextContextRequestEpoch();
    const controller = new AbortController();
    requestRef.current = { canonicalKey, requestEpoch, controller };
    setLoading(true);
    const t0 = Date.now();
    try {
      // V2:把会话当前模型传给 /context —— 否则 CLI 按 settings.json 默认模型
      // (如 haiku)计算窗口并显示,与会话实际模型不符。
      // r11-⑨:knownTokens=当前已知上下文规模 → 服务端快路超时预算自适应
      // (基础 8s,每 100k +2s,上限 30s),超时后服务端自动回落 spawn 慢路径。
      const qs = new URLSearchParams({ cwd: cwd || '', projectHash: projectHash || '', model: model || '', knownTokens: String(Math.max(0, Math.round(contextTokens || 0))) });
      const r = await fetch(`/api/context/${sessionId}?${qs.toString()}`, { signal: controller.signal });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw Object.assign(new Error('context-request-failed'), { code: d?.code });
      if (!isValidContextResponse(d)) throw Object.assign(new Error('context-response-invalid'), { code: 'context-response-invalid' });
      const current = requestRef.current;
      if (!current || current.canonicalKey !== canonicalKey || current.requestEpoch !== requestEpoch) return;
      d._elapsedMs = Date.now() - t0; // 弹层显示"计算耗时"(客户端标注,不参与校验字段)
      // 成功 → 无感原位更新;完成打勾闪一下。
      setData((prev) => applyExactResult(prev, { ok: true, data: d }).data);
      setExactUnavailable(false);
      setJustDone(true);
      clearTimeout(justDoneTimer.current);
      justDoneTimer.current = setTimeout(() => setJustDone(false), 1200);
      // U3/V1:把 CLI 实测的分子+分母回写为本会话徽章的权威值,徽章与明细从此一致。
      // r26-G3:estimated 透传 —— 估算路径的实测不是精确值,徽章脚注据此标「估算」。
      if (d?.windowTokens > 0) useStore.getState().setCtxMeasured(sessionId, { totalTokens: d.totalTokens || 0, windowTokens: d.windowTokens, estimated: d.estimated === true });
      useStore.getState().setCtxBreakdown(canonicalKey, d, requestEpoch);
    } catch (e) {
      if (e.name !== 'AbortError' && requestRef.current?.requestEpoch === requestEpoch) {
        // 静默降级(⑨验收硬标准:连点刷新 N 次永不出现错误弹窗/红字):
        // 保持已显示组成不动,只置"暂不可用"小字标记。
        setData((prev) => applyExactResult(prev, { ok: false }).data);
        setExactUnavailable(true);
      }
    } finally {
      if (requestRef.current?.requestEpoch === requestEpoch) {
        requestRef.current = null;
        setLoading(false);
      }
    }
  };

  const toggle = (e) => {
    e.stopPropagation();
    if (!open && wrapRef.current) {
      const r = wrapRef.current.getBoundingClientRect();
      const gap = 6;
      const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
      const visH = window.innerHeight / z;
      // getBoundingClientRect 是视觉px(×z),fixed 的 left/top 是布局px → r.* 需除以 z 折算
      // (与回滚菜单同一 zoom 坐标系修复)。否则 z>1 时弹层位置偏移/溢出。
      const rLeft = r.left / z, rTop = r.top / z, rBottom = r.bottom / z;
      const openBelow = (visH - rBottom) >= rTop;
      setCoords({ left: rLeft, top: openBelow ? rBottom + gap : rTop - gap, ty: openBelow ? '0' : '-100%' });
      // r11-⑨:打开即显组成(三级即时回退:精确缓存 > 本地估算 > 骨架),同时自动触发
      // 后台精确计算 —— 算成无感原位更新;算败/超时静默降级(底部一行小字),组成不动。
      setData(cachedBreakdown || localBreakdown);
      setExactUnavailable(false);
      if (sessionId) setTimeout(() => { load(); }, 0);
    } else if (open) {
      cancelRequest();
    }
    setOpen(!open);
  };

  const tone = contextPct >= 80 ? 'text-error bg-error-subtle'
    : contextPct >= 60 ? 'text-warning bg-warning/15'
    : 'text-ink-faint cg-hover';

  const cats = data?.categories || [];
  const totalForBar = data?.windowTokens || contextWindow || 1;

  const menu = open && coords && (
    <div
      ref={menuRef}
      style={{ position: 'fixed', left: coords.left, top: coords.top, transform: `translate(0, ${coords.ty})`, zIndex: 9999 }}
      className="glass-popover w-[340px] max-w-[calc(var(--app-w,100vw)-1.5rem)] max-h-[calc(var(--app-h,100dvh)*0.8)] overflow-y-auto py-2 animate-glass-rise"
    >
      <div className="px-3 pb-2 flex items-center gap-2 border-b border-black/5">
        <span className="text-xs font-medium text-ink font-body">{info ? '会话信息' : '上下文用量'}</span>
        {data?.model && <span className="text-[0.75rem] text-ink-faint font-mono truncate max-w-[130px]" title={data.model}>{data.model}</span>}
        {/* r11-⑨:数据来源与口径标注 —— 本地估算 / 精确(SDK·CLI 实测,第三方经代理) + 新鲜度 + 耗时。
            r26-G3(契约 C-G3):服务端估算路径回 estimated:true → 标「估算」,
            估算不得冒充精确值展示。 */}
        {data?.localOnly && !loading && <span className="text-[0.6875rem] text-ink-faint font-body">本地估算</span>}
        {loading && <span className="text-[0.6875rem] text-ink-faint font-body">正在精确计算…</span>}
        {!loading && !data?.localOnly && data?.sampledAt && (
          <span className="text-[0.6875rem] text-ink-faint font-body" title={data.sampledAt}>
            {data?.estimated ? '估算（约数）' : '精确'} · {data.source === 'sdk' ? 'SDK 实测' : 'CLI 实测'}{info?.providerHintLabel ? '（第三方经代理）' : ''} · {relativeAgeLabel(data.sampledAt)}
            {Number.isFinite(data._elapsedMs) ? ` · 耗时 ${(data._elapsedMs / 1000).toFixed(1)}s` : ''}
          </span>
        )}
        {/* 刷新按钮三态:空闲 / 计算中(spinner) / 完成打勾闪一下 —— 无失败红字态。 */}
        <button onClick={(e) => { e.stopPropagation(); load(); }} disabled={loading}
          aria-label="精确计算上下文"
          className="ml-auto p-0.5 text-ink-faint hover:text-ink shrink-0" title="重新精确计算 /context（稍慢）">
          {justDone && !loading
            ? <Check size={11} className="text-emerald-600" />
            : <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />}
        </button>
      </div>

      {/* P1.2/r324:会话头收纳区 —— 会话编号(含复制)/消息数/模型/曾用/provider hint/工具调用/token/费用/缓存统计/最近API命中率。 */}
      {info && (
        <div className="px-3 py-2 border-b border-black/5 space-y-1.5">
          <div className="flex items-center gap-2 text-[0.75rem] font-body">
            <span className="text-ink-faint w-14 shrink-0">会话编号</span>
            <span className="font-mono text-ink-muted inline-flex items-center gap-1 min-w-0">
              <Hash size={10} className="shrink-0" />
              <span className="truncate">{(info.sessionId || sessionId)?.slice(0, 8) || '新会话'}</span>
            </span>
            {(info.sessionId || sessionId) && (
              <button
                type="button"
                onClick={handleCopySessionId}
                title={copiedHash ? '已复制完整会话编号' : '复制完整会话编号'}
                aria-label={copiedHash ? '已复制完整会话编号' : '复制完整会话编号'}
                className="ml-auto p-1 rounded-control text-ink-faint hover:text-ink cg-hover transition-colors inline-flex items-center justify-center shrink-0"
              >
                {copiedHash ? <Check size={11} className="text-success" /> : <Copy size={11} />}
              </button>
            )}
          </div>
          {typeof info.messageCount === 'number' && (
            <div className="flex items-center gap-2 text-[0.75rem] font-body">
              <span className="text-ink-faint w-14 shrink-0">消息数</span>
              <span
                data-cgui="message-count"
                title={info.historyTotalCount > info.historyLoadedCount
                  ? `已加载 ${info.historyLoadedCount} 条，共 ${info.historyTotalCount} 条`
                  : undefined}
                className="font-mono text-ink-muted"
              >
                {info.messageCount} 条消息
              </span>
            </div>
          )}
          {info.headerModel && (
            <div className="flex items-center gap-2 text-[0.75rem] font-body">
              <span className="text-ink-faint w-14 shrink-0">模型</span>
              <ModelBadge model={info.headerModel} compact />
              {(info.models || []).filter((m) => m !== info.headerModel).length > 0 && (
                <span className="text-[0.6875rem] text-ink-ghost font-mono truncate"
                  title={`本会话历史用过: ${(info.models || []).join(', ')}`}>
                  曾用 {(info.models || []).filter((m) => m !== info.headerModel).length} 个其他
                </span>
              )}
            </div>
          )}
          {info.providerHintLabel && (
            <div className="flex items-center gap-2 text-[0.75rem] font-body">
              <span className="text-ink-faint w-14 shrink-0">Provider</span>
              <span className="text-[0.75rem] text-warning bg-warning/15 border border-warning/30 rounded px-1.5 py-px font-mono"
                title={info.providerBaseUrl ? `cc switch 路由：${info.providerBaseUrl}` : undefined}>
                {info.providerHintLabel}
              </span>
            </div>
          )}
          {info.toolCallCount > 0 && (
            <div className="flex items-center gap-2 text-[0.75rem] font-body">
              <span className="text-ink-faint w-14 shrink-0">工具调用</span>
              <span className="font-mono text-ink-muted">{info.toolCallCount} 次</span>
            </div>
          )}
          {/* 低危#3:第三方裸别名 → 分母为本地估算,实际窗口以服务商为准。点上方刷新
              可让上游 /context 实测校正。 */}
          {info.bareAliasWindowUnknown && (
            <div className="text-[0.75rem] text-amber-700 font-body leading-snug">
              第三方中转下发裸别名,{winLabel} 分母为本地估算,实际窗口以服务商为准。
            </div>
          )}
          <div className="flex items-center gap-2 text-[0.75rem] font-body" title={info.usageDetailTitle}>
            <span className="text-ink-faint w-14 shrink-0">累计 token</span>
            <span className="font-mono text-ink-muted">{(info.totalAllTokens || 0).toLocaleString()}</span>
            {info.totalCostUsd > 0 && (
              <span className="font-mono text-accent/80" title={`按各模型官网价估算的累计费用(人民币,按 1 USD ≈ 7.2 CNY 换算)。套餐制模型(Claude 官方订阅、Kimi Code 会员套餐)不按 token 计费,不计入此数。若模型经中转站接入,实际单价以服务商为准。
${info.statsScopeLabel || ''}${info.costByMessage ? '' : `
${HISTORY_COST_ESTIMATE_NOTE}`}`}>
                · {formatCost(info.totalCostUsd)}
              </span>
            )}
          </div>
          {/* r151l 判官修正:费用/工具数/模型与 token 同一统计范围,范围写在弹层里(全量/仅已加载)。 */}
          {info.statsScopeLabel && (
            <div data-cgui="badge-stats-scope"
              className={`text-[0.6875rem] leading-snug font-body ${info.statsFull ? 'text-ink-ghost' : 'text-amber-700'}`}
              title={info.statsScopeLabel}>
              {info.statsScopeLabel}
            </div>
          )}
          {/* r151l 窄复审②:全量费用是"当前价目表 + 固定代表时刻"的估算,不是逐条历史重算 ——
              跨价目生效日/长提示分档/TTL 分项缺失会有偏差;token 含子代理用量、费用只算主文件。
              r151q:全部已加载时费用按逐条计价(与气泡一致),这句说明不成立,不显示。 */}
          {info.totalCostUsd > 0 && !info.costByMessage && (
            <div data-cgui="badge-cost-scope"
              className="text-[0.6875rem] leading-snug font-body text-ink-ghost"
              title={HISTORY_COST_ESTIMATE_NOTE}>
              {HISTORY_COST_ESTIMATE_NOTE}
            </div>
          )}
          {info.cacheRead > 0 && (
            <div className="flex items-center gap-2 text-[0.75rem] font-body" title={info.usageDetailTitle}>
              <span className="text-ink-faint w-14 shrink-0">缓存命中</span>
              <span className="font-mono text-ink-muted">{info.cacheRead.toLocaleString()} · 会话累计命中率 {formatHitPctOrDash(info.cacheHitPct || 0, info.sessionCacheTotal || 0)}</span>
            </div>
          )}
          {/* r89/r324:本轮命中率 —— 单次 API 调用口径(与上方"当前占用"同一条 usage),
              与上一行的会话累计口径并列；无历史调用时仍保留展示「—」确保信息零丢失。 */}
          <div className="flex items-center gap-2 text-[0.75rem] font-body"
            title={`本轮缓存命中率 = 本次 API 调用的 cache_read /（cache_read + cache_creation + input）
本次命中 ${(info.turnCacheRead || 0).toLocaleString()} / 提示侧合计 ${(info.turnCacheTotal || 0).toLocaleString()}
单次调用的 ctxUsage 缺失时回退到整轮累加口径，该轮数值会偏低
会话累计未命中（按未命中价计费）${(info.sessionCacheMiss || 0).toLocaleString()}`}>
            <span className="text-ink-faint w-14 shrink-0">最近API命中率</span>
            <span className="font-mono text-ink-muted">{formatHitPctOrDash(info.turnCacheHitPct || 0, info.turnCacheTotal || 0)}</span>
            {info.turnCacheTotal > 0 && (
              <span className="text-ink-ghost">· 累计未命中 {(info.sessionCacheMiss || 0).toLocaleString()}</span>
            )}
          </div>
        </div>
      )}

      {loading && !data && <div className="px-3 py-6 text-center text-xs text-ink-faint">正在计算 /context…</div>}
      {/* r11-⑨:全新会话无任何数据 → 各类别骨架 +「计算中…」(三级回退的第三级)。 */}
      {data && pickBreakdownTier({ cached: !data.localOnly, localTokens: data.totalTokens }) === 'skeleton' && (
        <div className="px-3 pt-2 pb-1 space-y-2">
          {['系统提示', '工具定义', '消息'].map((n) => (
            <div key={n} className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-sm bg-[var(--cg-hover-strong)] shrink-0" />
              <span className="text-[0.75rem] text-ink-faint font-body flex-1">{n}</span>
              <span className="h-2 w-10 rounded bg-[var(--cg-hover-strong)] animate-pulse" />
            </div>
          ))}
          <div className="text-[0.75rem] text-ink-faint font-body">{sessionId ? '计算中…' : '发送首条消息后开始统计'}</div>
        </div>
      )}

      {data && pickBreakdownTier({ cached: !data.localOnly, localTokens: data.totalTokens }) !== 'skeleton' && (
        <div className="px-3 pt-2">
          <div className="flex items-baseline justify-between mb-1">
            <span className="text-[0.75rem] text-ink-muted font-mono">
              {fmtTok(data.totalTokens)} / {data.windowTokens >= 1_000_000 ? '1M' : Math.round(data.windowTokens / 1000) + 'k'}
            </span>
            <span className="text-[0.75rem] font-mono text-ink-muted">{data.pct}%</span>
          </div>
          {/* BG2:超出名义窗口时给提示 —— 第三方端点常放宽 claude-* 模型名的窗口限制。 */}
          {data.totalTokens > data.windowTokens && (
            <div className="text-[0.75rem] text-amber-700 font-body mb-2 leading-snug">
              已超出该模型名义窗口({data.windowTokens >= 1_000_000 ? '1M' : Math.round(data.windowTokens / 1000) + 'k'})。若用第三方端点,其实际可接受的上下文可能更大;否则建议 /compact 或换 provider。
            </div>
          )}
          {/* 分段进度条 */}
          <div className="h-2 w-full rounded-full bg-[var(--cg-hover-strong)] overflow-hidden flex mb-3">
            {cats.filter((c) => !/free space/i.test(c.name)).map((c, i) => (
              <div key={c.name} title={`${c.name}: ${fmtTok(c.tokens)}`}
                style={{ width: `${(c.tokens / totalForBar) * 100}%`, background: CTX_COLORS[i % CTX_COLORS.length] }} />
            ))}
          </div>
          <div className="space-y-1.5">
            {cats.map((c, i) => {
              const free = /free space/i.test(c.name);
              return (
                <div key={c.name} className="flex items-center gap-2 text-[0.75rem] font-body">
                  <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: free ? 'transparent' : CTX_COLORS[i % CTX_COLORS.length], border: free ? '1px solid var(--color-ink-faint,#bbb)' : 'none' }} />
                  <span className={`flex-1 truncate ${free ? 'text-ink-faint' : 'text-ink'}`}>{c.name}</span>
                  <span className="font-mono text-ink-muted tabular-nums">{fmtTok(c.tokens)}</span>
                  <span className="font-mono text-ink-faint tabular-nums w-10 text-right">{c.pct}%</span>
                </div>
              );
            })}
          </div>

          {data.mcpServers?.length > 0 && (
            <div className="mt-3 pt-2 border-t border-black/5">
              <button onClick={() => setShowMcp((v) => !v)} className="w-full flex items-center justify-between text-[0.75rem] text-ink-muted hover:text-ink font-body">
                <span>MCP 各服务 ({data.mcpServers.length})</span>
                <span className="font-mono">{showMcp ? '收起' : '展开'}</span>
              </button>
              {showMcp && (
                <div className="mt-1.5 space-y-1">
                  {data.mcpServers.map((s) => (
                    <div key={s.server} className="flex items-center gap-2 text-[0.75rem] font-body">
                      <span className="flex-1 truncate text-ink-muted">{s.server}</span>
                      <span className="font-mono text-ink-faint tabular-nums">{fmtTok(s.tokens)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {/* r11-⑨:静默降级小字(唯一的失败呈现,无弹窗无红字)+ 口径可视化脚注
          (分子/分母来源说明,防未来再盲修)。 */}
      {exactUnavailable && !loading && (
        <div className="px-3 pt-1.5 text-[0.6875rem] text-ink-faint font-body">
          精确计算暂不可用 · 显示{data?.localOnly ? '估算（来源：本地估算）' : '上次精确结果'}
        </div>
      )}
      <div className="px-3 pt-1.5 pb-0.5 text-[0.6875rem] text-ink-ghost font-body leading-relaxed border-t border-black/5 mt-2">
        口径：分子 = 单次请求实测（message_start/delta 事件，非整轮累加）；分母 = {info?.winSource || `${winLabel} 窗口`}
      </div>
    </div>
  );

  // P1.2 / r325: 浅底圆角胶囊；有缓存分母与上下文数据时显「命中 XX% · 42k/200k」，窄屏容器查询自动简写命中前缀。
  const zero = !(contextTokens > 0);
  const hitPctValue = (info?.turnCacheTotal > 0 && Number.isFinite(info?.turnCacheHitPct))
    ? Math.round(info.turnCacheHitPct)
    : ((info?.sessionCacheTotal > 0 && Number.isFinite(info?.cacheHitPct)) ? Math.round(info.cacheHitPct) : null);
  const hitTitleLine = hitPctValue !== null ? `缓存命中率 ${hitPctValue}% · 上下文 ${fmtTok(contextTokens)}/${winLabel} (${contextPct}%)\n` : '';
  return (
    <span ref={wrapRef} className="inline-flex shrink-0">
      <button
        onClick={toggle}
        className={`md:h-7 max-md:py-0.5 text-[0.75rem] font-mono tabular-nums whitespace-nowrap px-2.5 rounded-full border border-[var(--cg-border-subtle)] bg-canvas-warm/80 text-ink-soft hover:text-ink transition-colors cursor-pointer inline-flex items-center gap-1 ${tone}`}
        title={hitTitleLine + (contextPct > 100
          ? `当前模型上下文窗口为 ${winLabel}，该会话已使用约 ${fmtTok(contextTokens)} —— 下一条消息发送将超出窗口，可能触发压缩或被上游拒绝。可切换更大窗口的模型，或手动 /compact 压缩。\n`
          : '') + (info?.bareAliasWindowUnknown
          ? `${winLabel} 分母为本地估算：第三方中转下发的是裸别名，实际窗口以服务商为准。\n`
          : '') + (info ? '点击查看会话信息与上下文分项明细（/context）' : '点击查看上下文分项明细（/context）')}
      >
        {zero
          ? (info?.headerModel
            ? (<span className="truncate max-w-[140px]">{shortModelLabel(info.headerModel)}{info.providerHintLabel ? ` · ${info.providerHintLabel}` : ''}</span>)
            : '会话信息')
          : (hitPctValue !== null
            ? (
              <span>
                <span className="cgui-ctx-hit-prefix">命中 {hitPctValue}% ·&nbsp;</span>
                <span>{fmtTok(contextTokens)}/{winLabel}</span>
              </span>
            )
            : `${fmtTok(contextTokens)}/${winLabel}`)}
      </button>
      {createPortal(menu, document.body)}
    </span>
  );
}

// Full-screen password gate shown to EXTERNAL clients (phone over LAN/Tailscale)
// when a password is set. The Mac (loopback) never sees this. On success the
// server sets an HttpOnly cookie; we reload so WS + every fetch carry it.
function LoginScreen({ onSuccess, notice = '' }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    if (!password) return;
    setBusy(true); setError('');
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (res.ok) { onSuccess(); return; }
      // 透传后端错误体:429 限速返回"尝试过多,请 N 秒后再试",一律显示"密码错误"会误导用户重试
      const j = await res.json().catch(() => null);
      setError(j?.error || '密码错误');
    } catch { setError('网络错误'); }
    finally { setBusy(false); }
  };
  return (
    // 手机批#1:100dvh/w-screen 在真机不可靠 —— ①dvh 不折算 html zoom(字体缩放时
    // 高度失真);②iOS 软键盘不缩 layout viewport,autoFocus 弹键盘后输入框被盖,
    // 视觉上"没居中"。改用与 mobile root 相同的 zoom 不变量 px(--app-w/--app-h,
    // 均在 auth 门控前的 effect 里就已写入)并减去 --kb(软键盘高),始终真居中。
    <div
      data-testid="login-screen"
      className="flex items-center justify-center bg-canvas px-6"
      style={{
        position: 'fixed', left: 0, top: 0,
        width: 'var(--app-w, 100vw)',
        height: 'calc(var(--app-h, 100dvh) - var(--kb, 0px))',
      }}
    >
      <form onSubmit={submit} className="w-full max-w-[320px] flex flex-col items-center gap-5">
        <div className="flex items-center gap-2">
          <span className="text-accent text-2xl leading-none font-mono">✻</span>
          <span className="text-xl font-display font-semibold text-ink tracking-tight">Claude Code</span>
        </div>
        <p className="text-[0.8125rem] text-ink-muted font-body text-center">远程访问需要密码</p>
        {notice && (
          <div data-testid="login-revoked-notice" className="w-full text-[0.75rem] cg-tone-warn border rounded-lg px-3 py-2 font-body text-center leading-relaxed">
            {notice}
          </div>
        )}
        <input
          type="password" autoFocus autoComplete="current-password" value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="访问密码"
          className="w-full text-[0.9375rem] font-body rounded-panel border border-canvas-deep bg-canvas-warm px-4 py-3 text-ink focus:outline-none focus:border-accent"
        />
        {error && <span className="text-[0.8125rem] text-error font-body">{error}</span>}
        <button
          type="submit" disabled={busy || !password}
          className="w-full py-3 rounded-panel bg-accent text-on-accent font-body font-medium text-[0.9375rem] disabled:opacity-50 transition-opacity"
        >
          {busy ? '验证中…' : '进入'}
        </button>
      </form>
    </div>
  );
}

// ── Mobile menu (Claude-app style multi-level push navigation) ───
// Replaces the old cramped horizontal control strip. The phone's main view shows
// ONLY the current session; this panel slides in from the left and drills into
// sub-pages (会话/模型/外观/…) one screen at a time, so a control's options never
// overflow the viewport the way the desktop popovers (w-80 etc.) did.
function MobileMenuRow({ icon: Icon, label, value, onClick, danger = false, chevron = true, dot = false }) {
  return (
    <button onClick={onClick}
      className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-canvas-warm active:bg-canvas-deep/30 transition-colors">
      {Icon && <Icon size={18} strokeWidth={1.75} className={danger ? 'text-error' : 'text-ink-muted'} />}
      <span className={`flex-1 text-[0.875rem] font-body truncate ${danger ? 'text-error' : 'text-ink'}`}>{label}</span>
      {/* 审计批A5:红点提醒(有可用更新等)。桌面 PanelDock 同语义。 */}
      {dot && <span className="w-1.5 h-1.5 rounded-full bg-red-500 shrink-0 animate-pulse" />}
      {value != null && value !== '' && (
        <span className="text-[0.8125rem] text-ink-faint font-body truncate max-w-[44%] text-right shrink-0">{value}</span>
      )}
      {chevron && <ChevronRight size={16} className="text-ink-ghost shrink-0" />}
    </button>
  );
}

function MobileSegmented({ options, onChange }) {
  const compact = options.length >= 3;
  return (
    <div className={`flex items-center ${compact ? 'gap-0.5' : 'gap-1'} rounded-panel bg-canvas-warm p-0.5`}>
      {options.map((o) => (
        <button key={String(o.value)} onClick={() => onChange(o.value)}
          className={`flex-1 min-w-0 flex items-center justify-center ${compact ? 'gap-0.5 px-1 text-[0.75rem] sm:text-[0.8125rem] whitespace-nowrap' : 'gap-1 text-[0.8125rem]'} py-2 rounded-lg font-body transition-colors ${
            o.active ? 'bg-accent text-on-accent shadow-panel' : 'text-ink-muted hover:text-ink'}`}>
          {o.icon && <o.icon size={13} />}{o.label}
        </button>
      ))}
    </div>
  );
}

function MobileModelPage({ permKey }) {
  const availableModels = useStore((s) => s.availableModels);
  const customModels = useStore((s) => s.customModels);
  const storeProvider = useStore((s) => s.providerName || '');
  // 与桌面 ModelSelector / 徽章 / 发送同一条解析链(pin → 历史 → 全局 + context1m),
  // 见 utils/routing.js:旧的 `pin || global` 会让无 pin 的会话点 1M 开关时静默换模型,
  // 且手机页原先没叠 context1m,开关状态与徽章反向。
  const currentModel = useStore((s) => resolveSelectorModel(s, permKey));
  const catalog = useModelCatalog();
  const provider = catalog.provider || storeProvider;
  const curProv = catalog.curProv;
  const hasSelection = catalog.hasSelection;
  const fetched = useStore((s) => s.fetchedByProvider[provider]) || EMPTY_ARRAY;
  const [customInput, setCustomInput] = useState('');
  const [fetchNote, setFetchNote] = useState('');
  const [fetching, setFetching] = useState(false);
  const [query, setQuery] = useState('');
  const [pickCandidates, setPickCandidates] = useState(null);
  const [pickExisting, setPickExisting] = useState(EMPTY_ARRAY);
  const isCustomProvider = curProv?.kind === 'custom';
  // The desktop ModelSelector normally fetches the model catalogue; it isn't
  // mounted on phones. 手机批#3:改用 store.fetchModel(同一份 /api/model 落库逻辑,
  // 含 providerName/defaultEffort),不再内联重复一份。
  useEffect(() => { useStore.getState().fetchModel(); }, []);
  const has1m = /\[1m\]/i.test(currentModel || '');
  // 同桌面:原生 1M 的 claude 模型(4.7 起)开关无额外效果,只在 title 说明,不禁用。
  const native1m = /claude|opus|sonnet|haiku|fable|mythos/i.test(currentModel || '')
    && nativeContextWindow((currentModel || '').replace(/\[1m\]/i, '')) >= 1_000_000;
  const pick = (id) => {
    const base = id.replace(/\[1m\]/i, '');
    useStore.getState().setModelFor(permKey, has1m ? `${base}[1m]` : base);
  };
  const toggle1m = () => {
    const base = (currentModel || '').replace(/\[1m\]/i, '');
    if (!base) return;
    useStore.getState().setModelFor(permKey, has1m ? base : `${base}[1m]`);
  };
  const addCustom = (v) => { useStore.getState().addCustomModel(v); pick(v); };
  const safeCustomModels = sanitizeCustomModels(customModels);
  // r304: 手机端「拉取最新」复用桌面同一条候选拉取 + ModelPickModal 勾选写回链路。
  const doFetch = async () => {
    setFetching(true); setFetchNote('');
    try {
      const { candidates, existing, note } = await fetchProviderModelCandidates({
        curProv, provider, availableModels, customModels: safeCustomModels, fetched, hasSelection,
      });
      if (!candidates.length) {
        setFetchNote(note);
      } else {
        setPickExisting(existing);
        setPickCandidates(candidates);
        setFetchNote('');
      }
    } catch (e) { setFetchNote('拉取失败：' + e.message); }
    setFetching(false);
  };
  const applyPick = async (ids) => {
    const candidates = pickCandidates || [];
    setPickCandidates(null);
    try {
      const res = await savePickedProviderModels({ curProv, candidates, ids });
      if (res.note) setFetchNote(res.note);
    } catch (e) { setFetchNote('保存失败：' + e.message); }
  };
  const q = query.trim().toLowerCase();
  const match = (id, name) => !q || id.toLowerCase().includes(q) || (name || '').toLowerCase().includes(q);
  const customRows = safeCustomModels
    .filter((id) => !availableModels.some((m) => m.id === id))
    .map((id) => ({ id, name: id.replace(/\[1m\]/i, ''), context1m: /\[1m\]/i.test(id) }));
  const fetchedRows = ((isCustomProvider || hasSelection) ? EMPTY_ARRAY : fetched)
    .filter((id) => !availableModels.some((m) => m.id === id) && !safeCustomModels.includes(id))
    .filter((id) => match(id, id))
    .map((id) => ({ id, name: id }));
  return (
    <div className="py-1">
      <div className="px-4 py-2.5 border-b border-canvas-deep/40 space-y-2">
        <div className="flex gap-2">
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索模型…"
            className="flex-1 bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2 text-[0.8125rem] text-ink focus:outline-none focus:border-accent" />
          <button onClick={doFetch} disabled={fetching}
            className="px-3 py-2 text-[0.8125rem] border border-accent text-accent rounded-lg disabled:opacity-50 shrink-0">
            {fetching ? '拉取中…' : '拉取最新'}
          </button>
        </div>
        {/* 修正批#5:自定义模型 ID 输入框移到页顶(与桌面弹层一致),列表长了不用滚着找。 */}
        <div className="flex gap-2">
          <input value={customInput} onChange={(e) => setCustomInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) { const v = customInput.trim(); if (v) { addCustom(v); setCustomInput(''); } } }}
            placeholder="自定义模型 ID…"
            className="flex-1 bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2 text-[0.8125rem] font-mono text-ink focus:outline-none focus:border-accent" />
          <button onClick={() => { const v = customInput.trim(); if (v) { addCustom(v); setCustomInput(''); } }}
            disabled={!customInput.trim()}
            className="px-3 py-2 text-[0.8125rem] bg-accent text-on-accent rounded-lg disabled:bg-canvas-deep disabled:text-ink-ghost">应用</button>
        </div>
        {fetchNote && <div className="text-[0.75rem] text-ink-faint font-body">{fetchNote}</div>}
      </div>
      <button onClick={toggle1m}
        title={native1m ? '该模型原生 1M，开启无额外效果' : undefined}
        className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-canvas-warm transition-colors border-b border-canvas-deep/40">
        <div className="flex-1 min-w-0">
          <div className="text-[0.875rem] font-body text-ink">1M 上下文</div>
          <div className="text-[0.75rem] text-ink-faint font-body leading-snug">
            给当前模型追加 [1m] 后缀。opus-4.6 / sonnet-4.6 原生窗口为 200K，需开启此项才是 1M；opus-4.7 及以上、sonnet-5 及以上、haiku-5.5、fable-5 系列原生即 1M，开启无额外效果。改动在下一条消息发出时生效。
          </div>
        </div>
        <span className={`text-[0.75rem] px-2 py-0.5 rounded font-mono shrink-0 ${has1m ? 'bg-accent text-on-accent' : 'bg-canvas-deep text-ink-faint'}`}>
          {has1m ? '已开启' : '关闭'}
        </span>
      </button>
      {availableModels.filter((m) => match(m.id, m.name)).map((m) => {
        const active = currentModel === m.id || currentModel === `${m.id}[1m]`;
        return (
          <button key={m.id} onClick={() => pick(m.id)}
            className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-canvas-warm transition-colors">
            <div className="flex-1 min-w-0">
              <div className="text-[0.875rem] font-body text-ink truncate">{m.name}</div>
              <div className="text-[0.75rem] text-ink-faint font-mono truncate">{m.source === 'cli-alias' ? '由 CLI 解析到当前 tier 最新' : m.id}</div>
            </div>
            {/* 同 SessionSelectors:空 tier 不渲染空药丸,选中行让位给勾 */}
            {m.tier && !active && (
              <span className="text-[0.75rem] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono shrink-0">{m.tier}</span>
            )}
            {active && <Check size={16} className="text-accent shrink-0" />}
          </button>
        );
      })}
      {fetchedRows.map((m) => {
        const active = currentModel === m.id || currentModel === `${m.id}[1m]`;
        return (
          <button key={`f-${m.id}`} onClick={() => { useStore.getState().addCustomModel(m.id); pick(m.id); }}
            className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-canvas-warm transition-colors">
            <div className="flex-1 min-w-0">
              <div className="text-[0.875rem] font-body text-ink truncate">{m.name}</div>
              <div className="text-[0.75rem] text-ink-faint font-mono truncate">实时拉取</div>
            </div>
            {active && <Check size={16} className="text-accent shrink-0" />}
          </button>
        );
      })}
      {customRows.filter((m) => match(m.id, m.name)).map((m) => {
        const active = currentModel === m.id || currentModel === `${m.id}[1m]`;
        return (
          <div key={m.id} className="w-full flex items-center gap-3 px-4 py-3">
            <button onClick={() => pick(m.id)} className="flex-1 min-w-0 text-left">
              <div className="text-[0.875rem] font-body text-ink truncate flex items-center gap-1.5">
                {m.name}
                <span className="text-[0.6875rem] px-1 py-px bg-accent-subtle text-accent rounded font-mono shrink-0">自定义</span>
              </div>
              <div className="text-[0.75rem] text-ink-faint font-mono truncate">{m.id}</div>
            </button>
            {active && <Check size={16} className="text-accent shrink-0" />}
            <button onClick={() => useStore.getState().removeCustomModel(m.id)} title="移除"
              className="p-1.5 text-ink-faint hover:text-error shrink-0"><X size={16} /></button>
          </div>
        );
      })}
      {/* 修正批#5:原底部「自定义模型 ID」块已上移到页顶。 */}
      {pickCandidates && (
        <ModelPickModal
          candidates={pickCandidates}
          existing={pickExisting}
          title={curProv?.name || provider ? `选择模型（${curProv?.name || provider}）` : '选择模型'}
          onClose={() => setPickCandidates(null)}
          onConfirm={applyPick}
        />
      )}
    </div>
  );
}

// r325 模块 10: 手机端思考强度整合至「Provider / 模型」页固定底栏（原独立 MobileEffortPage 删除）。
function MobileEffortSection({ permKey, effortPermKey = undefined }) {
  const effectiveEffortKey = effortPermKey === undefined ? permKey : effortPermKey;
  const effort = useStore((s) => readOwnEffort(s.effortBySession, effectiveEffortKey, s.effort));
  const openAIProtocol = useStore((s) => (s.currentProvider?.protocol || 'anthropic') === 'openai');
  const defaultEffort = useStore((s) => s.defaultEffort || '');
  const modelEffortMeta = useStore((s) => s.modelEffortMeta);
  const selModel = useStore((s) => resolveSelectorModel(s, permKey));
  const caps = effortCapsFor(modelEffortMeta, selModel);
  const locked = caps.reasoning === false;
  const levels = EFFORT_LEVELS.filter((e) => e.id === '' || effortAllowed(caps, e.id));
  const capsNote = effortSourceNote(modelEffortMeta, selModel);
  const providerHint = useStore((s) => s.currentProvider?.providerHint || 'anthropic');
  const bareModelId = String(selModel || '').replace(/\[1m\]/i, '');
  useEffortFallback({
    permKey: effectiveEffortKey,
    bareModelId,
    meta: modelEffortMeta,
    effort,
    memoryKey: effortMemoryKey(providerHint, bareModelId),
    setEffort: (id) => useStore.getState().setEffortFor(effectiveEffortKey, id),
  });
  const defaultHint = (effectiveEffortKey != null && defaultEffort)
    ? `默认跟随全局：${EFFORT_LEVELS.find((x) => x.id === defaultEffort)?.label || defaultEffort}`
    : '默认由模型自适应';
  return (
    <div data-testid="mobile-effort-section" className="shrink-0 border-t border-canvas-deep bg-canvas px-4 py-3">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="text-[0.8125rem] font-medium text-ink font-body">
          {openAIProtocol ? '思考强度 (reasoning_effort)' : '思考强度'}
        </span>
        {!locked && (
          <span className="text-[0.75rem] text-ink-faint font-body truncate">{defaultHint}</span>
        )}
      </div>
      {!locked && capsNote && (
        <div className="mb-1.5 text-[0.75rem] text-ink-faint font-body leading-snug">{capsNote}</div>
      )}
      {locked ? (
        <div className="text-[0.75rem] text-ink-faint font-body">当前模型不支持思考，不会下发思考参数</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {levels.map((e) => {
            const active = effort === e.id;
            return (
              <button
                key={e.id || 'default'}
                type="button"
                aria-pressed={active}
                data-testid={`mobile-effort-option-${e.id || 'default'}`}
                onClick={() => {
                  useStore.getState().setEffortFor(effectiveEffortKey, e.id);
                  if (bareModelId) { try { localStorage.setItem(effortMemoryKey(providerHint, bareModelId), e.id); } catch {} }
                }}
                className={`px-2.5 py-1.5 rounded-control text-[0.8125rem] font-body border transition-colors ${
                  active
                    ? 'bg-accent text-on-accent border-accent font-medium'
                    : 'bg-canvas-warm text-ink-soft border-canvas-deep hover:bg-canvas-deep/60'
                }`}
              >
                {e.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// 修正批#1b:MobilePermissionPage(手机菜单权限分页)已删除——权限模式唯一入口
// 改为 composer 工具行最左的模式按钮(桌面/手机同一颗,五档门控同一份),菜单里
// 再留一份就是双入口。

// 修正批#2:MobileAgentPage(手机端主控 agent 分页)已删除——主控 agent 前端入口
// 整体移除(用户拍板);store 与发送链能力保留(agent 化会话仍可由服务端/API 驱动)。

// B 方案: 对【任意】provider(含 cc-switch 只读 / openai marker 组)设「默认模型 +
// 档位映射(haiku/sonnet/opus/fable)」。options 来自该 provider 的 models[];不暴露 baseURL/key。
// 保存写 ~/.claude-gui/provider-overrides.json(PUT /api/provider-overrides/:id),不碰
// cc-switch.db。空选项 = 清除该档(回退选中模型),全空 = 删除该 provider 的 override。
// 模块级:避免在 ProviderOverrideEditor 渲染内联定义(否则每次 setState 重定义组件类型
// → 3 个 select 每次 remount)。
function OverrideSelect({ label, value, onChange, models }) {
  return (
    <label className="flex items-center gap-2">
      <span className="text-[0.75rem] text-ink-faint font-body w-14 shrink-0">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}
        className="flex-1 min-w-0 text-[0.75rem] font-mono px-1.5 py-1 rounded border border-canvas-deep bg-canvas text-ink">
        <option value="">（选中模型）</option>
        {/* 防御:万一某 provider 的 models 是对象数组(如 /api/model 那样),取 .id 转字符串,
            绝不把对象当 React child 渲染(否则整页白屏,见 api-model 那次)。 */}
        {models.map((m) => { const s = typeof m === 'string' ? m : (m && m.id) || String(m); return <option key={s} value={s}>{s}</option>; })}
      </select>
    </label>
  );
}

function ProviderOverrideEditor({ provider, override, onSaved }) {
  const [open, setOpen] = useState(false);
  const models = provider.models || [];
  const ov = override || {};
  const [def, setDef] = useState(ov.defaultModel || '');
  const [tier, setTier] = useState({
    haiku: ov.tierModels?.haiku || '',
    sonnet: ov.tierModels?.sonnet || '',
    opus: ov.tierModels?.opus || '',
    fable: ov.tierModels?.fable || '',
  });
  const [busy, setBusy] = useState(false);
  const [saveMsg, setSaveMsg] = useState('');
  const save = async () => {
    setBusy(true); setSaveMsg('');
    try {
      const tierModels = {};
      for (const t of ['haiku', 'sonnet', 'opus', 'fable']) if (tier[t]) tierModels[t] = tier[t];
      const r = await fetch(`/api/provider-overrides/${provider.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultModel: def || undefined,
          tierModels: Object.keys(tierModels).length ? tierModels : null,
        }),
      });
      const d = await r.json().catch(() => ({}));
      // r151a 复审:先判成败(口径同下方模型选择的保存:2xx 且没写 ok:false),失败显示应答里的 error,不再一律"已保存"。
      const out = saveOutcome(r.status, d);
      if (!out.ok) { setSaveMsg(`保存失败：${out.error}`); setBusy(false); return; }
      // BG9:服务端若识别这是当前激活 provider,会自动重写 settings.json env(reapplied=true)
      // → 新会话立刻生效。否则提示用户:切回该 provider 时才生效。
      setSaveMsg(d?.reapplied ? '✓ 已保存并应用到当前 provider，新会话生效' : '✓ 已保存（切回该 provider 时生效）');
      setTimeout(() => { setSaveMsg(''); setOpen(false); onSaved?.(); }, 1500);
    } catch { setSaveMsg('保存失败'); }
    setBusy(false);
  };
  if (models.length === 0) return null; // 无可选模型 → 不显示(官方/无 _MODEL 列表)
  return (
    <div className="mt-1.5">
      <button onClick={() => setOpen((v) => !v)} className="text-[0.75rem] text-accent font-body flex items-center gap-1">
        <Settings size={12} /> 默认模型·档位映射{open ? ' ▴' : ' ▾'}
      </button>
      {open && (
        <div className="mt-1.5 rounded-lg border border-canvas-deep p-2 space-y-1.5">
          <OverrideSelect models={models} label="默认模型" value={def} onChange={setDef} />
          <div className="border-t border-canvas-deep/40 pt-1.5 space-y-1.5">
            <OverrideSelect models={models} label="haiku" value={tier.haiku} onChange={(v) => setTier((s) => ({ ...s, haiku: v }))} />
            <OverrideSelect models={models} label="sonnet" value={tier.sonnet} onChange={(v) => setTier((s) => ({ ...s, sonnet: v }))} />
            <OverrideSelect models={models} label="opus" value={tier.opus} onChange={(v) => setTier((s) => ({ ...s, opus: v }))} />
            <OverrideSelect models={models} label="fable" value={tier.fable} onChange={(v) => setTier((s) => ({ ...s, fable: v }))} />
          </div>
          <button onClick={save} disabled={busy}
            className="w-full px-3 py-1.5 text-[0.8125rem] bg-accent text-on-accent rounded-lg disabled:opacity-50">
            {busy ? '保存中…' : '保存'}
          </button>
          {saveMsg && (
            <div className="text-[0.75rem] font-body text-success mt-1 text-center">{saveMsg}</div>
          )}
        </div>
      )}
    </div>
  );
}

// Per-OpenAI-provider model manager: live-fetch the upstream's /v1/models and
// let the user multi-select which to show as switch targets. Selection persists
// server-side (~/.claude-gui/provider-models.json). `provider.models` is the
// current selection. onSaved() refreshes the parent list.
function OpenAIModelManager({ provider, onSaved }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState([]);
  const [checked, setChecked] = useState(() => new Set(provider.models || []));
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const load = async () => {
    setBusy('fetch'); setNote('');
    try {
      const r = await fetch('/api/provider/fetch-models', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: provider.id }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '拉取失败');
      setAll(d.models || []);
      setNote(d.models?.length ? `上游共 ${d.models.length} 个` : (d.note || '上游未返回模型'));
    } catch (e) { setNote('拉取失败：' + e.message); }
    setBusy('');
  };
  const toggleOpen = () => { const n = !open; setOpen(n); if (n && all.length === 0) load(); };
  const flip = (m) => setChecked((s) => { const n = new Set(s); n.has(m) ? n.delete(m) : n.add(m); return n; });
  const save = async () => {
    setBusy('save');
    try {
      const r = await fetch(`/api/provider-models/${provider.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models: [...checked] }),
      });
      // r126:被拒(如 provider-models.json 损坏 → 409 CONFIG_CORRUPT)要显示原因,不再静默当成功关掉。
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || `保存失败（${r.status}）`); }
      // Refresh the model picker NOW: the backend just synced this provider's
      // openai-active.json snapshot (if it's the active one), so re-read /api/model
      // and notify listeners — otherwise the dropdown only updates after a re-switch.
      useStore.getState().fetchModel?.();
      window.dispatchEvent(new CustomEvent('cgui:provider-change'));
      setOpen(false); onSaved?.();
    } catch (e) { setNote('保存失败：' + e.message); }
    setBusy('');
  };
  // Union of fetched models and any already-selected ones not in the fetch.
  const list = [...new Set([...all, ...(provider.models || [])])];
  return (
    <div className="mt-1.5">
      <button onClick={toggleOpen} className="text-[0.75rem] text-accent font-body flex items-center gap-1">
        <Cpu size={12} /> 管理模型(自动拉取·多选){open ? ' ▴' : ' ▾'}
      </button>
      {open && (
        <div className="mt-1.5 rounded-lg border border-canvas-deep p-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[0.75rem] text-ink-faint font-body">{busy === 'fetch' ? '拉取中…' : note}</span>
            <button onClick={load} disabled={!!busy} className="text-[0.75rem] text-accent disabled:opacity-50">重新拉取</button>
          </div>
          <div className="max-h-44 overflow-y-auto space-y-0.5">
            {list.map((m) => (
              <label key={m} className="flex items-center gap-2 px-1 py-1 rounded hover:bg-canvas-warm cursor-pointer">
                <input type="checkbox" checked={checked.has(m)} onChange={() => flip(m)} className="accent-[var(--color-accent)]" />
                <span className="text-[0.8125rem] font-mono text-ink truncate">{m}</span>
              </label>
            ))}
            {list.length === 0 && <div className="text-[0.75rem] text-ink-faint px-1 py-2">无模型,点「重新拉取」或检查 provider 配置</div>}
          </div>
          <button onClick={save} disabled={busy === 'save'}
            className="w-full px-3 py-1.5 text-[0.8125rem] bg-accent text-on-accent rounded-lg disabled:opacity-50">
            {busy === 'save' ? '保存中…' : `保存所选(${checked.size})`}
          </button>
        </div>
      )}
    </div>
  );
}

// R3:存储形态(数字 / {plan:true})↔ 编辑器形态(字符串 + plan 布尔)互转。
// 编辑器里存字符串是为了让输入框能停在 '1.' 这种中间态,保存时才转数字。
const pricesToForm = (mp) => Object.fromEntries(Object.entries(mp || {}).map(([id, e]) => [id, {
  in: e?.in != null ? String(e.in) : '',
  out: e?.out != null ? String(e.out) : '',
  cacheRead: e?.cacheRead != null ? String(e.cacheRead) : '',
  cacheWrite: e?.cacheWrite != null ? String(e.cacheWrite) : '',
  plan: e?.plan === true,
}]));
const pricesToWire = (form) => {
  const out = {};
  for (const [id, r] of Object.entries(form || {})) {
    if (r?.plan) { out[id] = { plan: true }; continue; }  // 套餐档:价格字段无意义
    const e = {};
    for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) {
      const v = String(r?.[k] ?? '').trim();
      if (v !== '' && Number.isFinite(Number(v))) e[k] = Number(v);
    }
    // 输入价与输出价都没填 = 这行等于没填(只填缓存价无法计价)→ 不提交,回落内置表。
    if (e.in !== undefined || e.out !== undefined) out[id] = e;
  }
  return out;
};

// E 项(INTERFACE §10.8):手填的 Base URL 撞上内置预设入口时的弹窗正文。
// 单命中用模板;多命中在末尾补一行"同一家的其它入口"(建议目标之外的全部)。
function presetSuggestionText({ preset, candidates }) {
  const others = (candidates || []).filter((c) => c.id !== preset.id)
    .map((c) => `${c.name}（${c.id} · ${c.type}）`).join('、');
  return `该 Base URL 是「${preset.name}」的官方入口（预设：${preset.id}）。\n`
    + '用这个预设新建 provider 才能拿到它带的计价规则与额度接口。\n\n'
    + '· 切到该预设：名称 / 协议 / Base URL 改为该预设的值，其余字段（API Key、模型、单价、额度密钥等）一律不动\n'
    + '· 保持不变：按你填的内容原样保存，行为与今天一致'
    + (others ? `\n\n同一家的其它入口：${others}` : '');
}

// Shared add-custom-provider form. Both protocols; can live-fetch the upstream's
// model catalogue via /v1/models. onSaved() refreshes the parent's list.
// customCount = 保存前父级自定义 provider 数:仅添加**第一个**自定义 provider 时
// 自动切换过去(新机首配免二次操作),已有自定义条目时只添加不切换(避免打断当前会话所用 provider)。
function CustomProviderForm({ onSaved, editing, onCancel, onDirtyChange, customCount = 0 }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [type, setType] = useState('openai');
  const [baseURL, setBaseURL] = useState('');
  const [apiKey, setApiKey] = useState('');
  // r16-4:额度查询密钥(可选)。部分 provider 的额度接口认的不是推理 key(OpenRouter 账户
  // 余额要 management key)。与 apiKey 同样从不回显明文 → 编辑态留空 = 不修改,
  // 要删掉已存的密钥只能靠这个显式标记(它让保存时发出空串 = 清除)。
  const [quotaKey, setQuotaKey] = useState('');
  const [quotaKeyCleared, setQuotaKeyCleared] = useState(false);
  // 自定义额度查询端点(可选)。与 quotaKey 同族但**语义相反**:这四格是非敏感的配置值,
  // 表单持有全值 → 地址清空即"清除"(保存时发空串,四键一起删);quotaKey 是密钥,留空=
  // 保留,要删得靠显式「清除」。
  const [quotaURL, setQuotaURL] = useState('');
  const [quotaPath, setQuotaPath] = useState('');
  const [quotaAuth, setQuotaAuth] = useState('bearer');
  const [quotaCurrency, setQuotaCurrency] = useState('');
  // 额度接口测试横幅:{ ok, text } | null。可见且不自动消失(与 testResult 同行为),
  // 下一次测试或切换编辑对象时清空。
  const [quotaTestResult, setQuotaTestResult] = useState(null);
  const [modelsText, setModelsText] = useState('');
  // r59:模型框 DOM 引用 —— 勾选确认的合并结果经 applyProgrammaticText 写入,否则纯
  // setState 不产生 input 事件,合并进来的几十行 ⌘Z 撤不回(用户实报)。
  const modelsRef = useRef(null);
  // r52:「拉取模型」的候选(非空 = 勾选弹窗打开)。目录只作候选,勾中的才进模型框。
  const [pickCandidates, setPickCandidates] = useState(null);
  const [testResult, setTestResult] = useState(null); // BZ-1:{ ok, error } | null
  const [defaultModel, setDefaultModel] = useState('');  // AZ8:该 provider 默认模型(空=用列表第一个)
  // BB6:档位映射 —— 子代理/标题/compact 用的 haiku/sonnet/opus/fable alias 各自映射到该
  // provider 的真实模型(空=回退默认模型/选中模型,即维持 BA1 行为)。
  const [tierModels, setTierModels] = useState({ haiku: '', sonnet: '', opus: '', fable: '' });
  // 上下文窗口(token,可选):自动压缩窗口按它联动(切到该 provider 时压缩线=窗口×0.85)。
  // 空 = 不联动(CLI 按 200K 假设;窗口更大的模型会被过早压缩用不满)。
  const [ctxWindow, setCtxWindow] = useState('');
  // R3:每模型实付单价(CNY/百万 token)。编辑器内部值是字符串(输入框原样),保存时转数字。
  // 形态 { [modelId]: { in, out, cacheRead, cacheWrite, plan } };空 = 全部回落内置官网价。
  const [modelPrices, setModelPrices] = useState({});
  // r10-9:每模型思考能力声明({[id]:{reasoning?:false,efforts?:[]}};空对象条目=全默认,后端 sanitize 丢弃)。
  const [modelCaps, setModelCaps] = useState({});
  // r328: 备用 API Key 池、轮换策略与 Ollama 显式标记（独立组件 ProviderKeyPoolEditor）。
  const [keyPoolStrategy, setKeyPoolStrategy] = useState('failover');
  const [providerKind, setProviderKind] = useState('');
  const [backupKeys, setBackupKeys] = useState([]);
  const [backupKeysDirty, setBackupKeysDirty] = useState(false);
  const [primaryKeySnap, setPrimaryKeySnap] = useState(null);
  // r78:该 provider 的头像。一个字符串,三形态(内置图标名 / 上传文件名 / emoji);
  // 空 = 未设置,渲染按名字关键字回落。avatarInput 是「图片 URL 或 emoji」那一格。
  const [avatar, setAvatar] = useState('');
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [avatarInput, setAvatarInput] = useState('');
  const [avatarErr, setAvatarErr] = useState('');
  const [avatarBusy, setAvatarBusy] = useState(false);
  // 内置图标 56 枚,平铺翻不动 —— 一个搜索框按【键名 / 显示名 / 别名】过滤。
  const [markQ, setMarkQ] = useState('');
  const markList = searchMarks(markQ);
  const avatarFileRef = useRef(null);
  const [busy, setBusy] = useState('');
  // E 项(INTERFACE §10.8):保存时若 Base URL 撞上内置预设入口,弹窗问一句要不要切过去
  // (自建 provider 拿不到预设带的计价规则与额度接口)。两条抑制条件的数据源:
  //   ① 打开表单时的初值(编辑态没动 URL 就不必再问);
  //   ② 最近一次经「内置模板」下拉填充的那条预设(刚选完模板,提示没有新信息)。
  const initialBaseURLRef = useRef('');
  const templateRef = useRef(null);
  const isEdit = !!editing;
  // 后端只下发 hasQuotaKey 布尔(明文永不出服务端);点过「清除」后按未配置显示。
  const savedQuotaKey = isEdit && !!editing?.hasQuotaKey && !quotaKeyCleared;
  const formRef = useRef(null);
  // 表单挂在列表顶部:点下方条目的「编辑」时列表往往已滚远,展开后把表单滚进视野。
  // block:'start' 而非 'nearest' —— 表单比滚动容器高,'nearest' 会因"已覆盖视口"
  // 而不滚,标题/名称字段留在视野外(实测)。scroll-mt-60 抵消下拉版 sticky 头部
  // 高度(scrollTop clamp 到 0 = 滚回容器顶),不写死滚动容器,设置面板版同样适用。
  useEffect(() => {
    if (open || isEdit) formRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [open, editing?.id]);
  // 新增态已填内容时点某条目「编辑」,预填会整表单覆盖 → 先经 confirmDialog 确认。
  // 每次渲染在**非编辑态**记录 dirty;进入编辑态的那次渲染不更新,ref 里留的就是
  // "点编辑前新增表单是否有未保存输入"。编辑态之间互切(A→B)不算新增态丢失,不拦。
  const addDirtyRef = useRef(false);
  useEffect(() => { if (!editing) addDirtyRef.current = dirty; });
  // Entering edit mode: pre-fill from the chosen provider. The apiKey is NEVER
  // sent to the client (only `hasKey`), so leave it blank — blank means "keep".
  useEffect(() => {
    if (!editing) return;
    let stale = false; // 确认框挂起期间 editing 又变了(再点别的编辑/删除)则放弃本次预填
    (async () => {
      if (addDirtyRef.current) {
        const ok = await confirmDialog(`放弃当前未保存的输入,改为编辑「${editing.name}」?`, { danger: true, confirmText: '放弃并编辑' });
        if (stale) return;
        if (!ok) { onCancel?.(); return; } // 保留新增表单已填内容,退回新增态
        addDirtyRef.current = false;
      }
      setName(editing.name || '');
      setType(editing.type || 'openai');
      setBaseURL(editing.baseURL || '');
      initialBaseURLRef.current = editing.baseURL || '';  // E 项抑制①
      templateRef.current = null;                          // E 项抑制②
      setApiKey('');
      setQuotaKey(''); setQuotaKeyCleared(false);
      // 自定义额度端点四格:缺省分别落 '' / '' / 'bearer' / ''(E.6)。
      setQuotaURL(editing.quotaURL || ''); setQuotaPath(editing.quotaPath || '');
      setQuotaAuth(editing.quotaAuth || 'bearer'); setQuotaCurrency(editing.quotaCurrency || '');
      setQuotaTestResult(null);
      setModelsText((editing.models || []).join('\n'));
      setDefaultModel(editing.defaultModel || '');
      setTierModels({ haiku: editing.tierModels?.haiku || '', sonnet: editing.tierModels?.sonnet || '', opus: editing.tierModels?.opus || '', fable: editing.tierModels?.fable || '' });
      setCtxWindow(editing.contextWindow ? String(editing.contextWindow) : '');
      setModelPrices(pricesToForm(editing.modelPrices));
      setModelCaps(editing.modelMeta ? { ...editing.modelMeta } : {});
      setKeyPoolStrategy(editing.keyPoolStrategy === 'round_robin' ? 'round_robin' : 'failover');
      setProviderKind(editing.providerKind === 'ollama' ? 'ollama' : '');
      const poolRows = Array.isArray(editing.keyPool) ? editing.keyPool : [];
      setPrimaryKeySnap(poolRows.find((k) => k.isPrimary) || (editing.hasKey ? { id: 'primary', hasKey: true, mask: editing.keyMask || '***', status: 'active' } : null));
      setBackupKeys(poolRows.filter((k) => !k.isPrimary).map((k) => ({
        id: k.id,
        label: k.label || '',
        enabled: k.enabled !== false,
        key: '',
        mask: k.mask || '',
        hasKey: !!k.hasKey,
        status: k.status || 'active',
        cooldownUntil: k.cooldownUntil || null,
        lastErrorCategory: k.lastErrorCategory || null,
        isExisting: true,
      })));
      setBackupKeysDirty(false);
      // r78:头像预填。**下发→预填→保存回传**这条链缺一环就会"改个名字把头像清掉"
      // (服务端 GET /api/providers 与 GET /api/custom-providers 都已下发 avatar)。
      setAvatar(editing.avatar || '');
      setAvatarOpen(false); setAvatarInput(''); setAvatarErr('');
      setTestResult(null); // 切到另一个 provider 编辑时清掉上一个的测试结果横幅(否则误导)
      setBusy('');
      setOpen(true);
    })();
    return () => { stale = true; };
  }, [editing?.id]);
  const reset = () => { initialBaseURLRef.current = ''; templateRef.current = null; setName(''); setType('openai'); setBaseURL(''); setApiKey(''); setQuotaKey(''); setQuotaKeyCleared(false); setQuotaURL(''); setQuotaPath(''); setQuotaAuth('bearer'); setQuotaCurrency(''); setQuotaTestResult(null); setModelsText(''); setDefaultModel(''); setTierModels({ haiku: '', sonnet: '', opus: '', fable: '' }); setCtxWindow(''); setModelPrices({}); setModelCaps({}); setKeyPoolStrategy('failover'); setProviderKind(''); setBackupKeys([]); setBackupKeysDirty(false); setPrimaryKeySnap(null); setAvatar(''); setAvatarOpen(false); setMarkQ(''); setAvatarInput(''); setAvatarErr(''); setTestResult(null); setOpen(false); };
  const close = () => { reset(); onCancel?.(); };
  const parseModels = () => modelsText.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  // BZ-2:有未保存内容时上报 dirty,父级据此阻止外部点击/Esc 关闭下拉(避免丢输入)。
  // R5-d:ctxWindow / modelPrices 原先不在判据里 —— 只填了上下文窗口或单价就点下拉外面,
  // 下拉静默关掉、输入没了。modelPrices 只要有行就算 dirty(值全空也是用户选过模型的结果,
  // 丢掉同样是丢输入);编辑态本来就因预填的 name/baseURL 恒 dirty,这两项只在新增态起作用。
  const dirty = (open || isEdit) && !!(name.trim() || baseURL.trim() || apiKey.trim() || quotaKey.trim()
    || quotaKeyCleared || modelsText.trim()
    || ctxWindow.trim() || Object.keys(modelPrices).length || Object.keys(modelCaps).length || avatar
    // 自定义额度端点四格:只改了额度接口地址就点关闭会静默丢输入 —— ctxWindow/modelPrices
    // 栽过同一个坑,新字段一律计入(三个下拉判"非缺省"即可,缺省态等价于没改)。
    || quotaURL.trim() || quotaPath.trim() || quotaCurrency || quotaAuth !== 'bearer'
    || backupKeysDirty || providerKind !== '' || keyPoolStrategy !== 'failover');
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty]);
  useEffect(() => () => onDirtyChange?.(false), []); // 卸载时清掉,避免残留 dirty 卡住关闭
  // BZ-1:测试连接 —— 给默认模型/列表第一个发最小请求,验证鉴权 + 模型可达。
  const testConnection = async () => {
    const model = (defaultModel && parseModels().includes(defaultModel)) ? defaultModel : parseModels()[0];
    if (!baseURL.trim()) return setTestResult({ ok: false, error: '先填 Base URL' });
    if (!model) return setTestResult({ ok: false, error: '先填一个模型 ID 再测试' });
    setBusy('test'); setTestResult(null);
    try {
      const r = await fetch('/api/custom-providers/test', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, baseURL, apiKey, model, id: editing?.id }),
      });
      const d = await r.json();
      // r181:借已保存 Key 而地址改了 —— 后端没发请求,给的是提示不是连接失败,原样显示。
      if (d.code === 'STORED_KEY_URL_MISMATCH') { setTestResult({ ok: false, notice: true, error: d.error }); setBusy(''); return; }
      setTestResult(d.ok ? { ok: true, model } : { ok: false, error: (typeof d.error === 'string' ? d.error : d.error?.message) || `HTTP ${d.status || '错误'}` });
    } catch (e) { setTestResult({ ok: false, error: e.message }); }
    setBusy('');
  };
  // 自定义额度接口的「测试」按钮:验证地址 + 路径填对没有(**不必切到该 provider**)。
  // key 优先用本次输入的额度密钥;编辑态没填则回落存储值(带 id,后端按 quotaKey → apiKey
  // 兜底)。新增态且一个 key 都没有时不拦 —— 让上游回 401,用户看到真实原因。
  const testQuotaEndpoint = async () => {
    if (!quotaURL.trim()) return setQuotaTestResult({ ok: false, text: '先填额度查询接口地址' });
    setBusy('quotaTest'); setQuotaTestResult(null);
    try {
      const r = await fetch('/api/custom-providers/quota-test', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quotaURL, quotaPath, quotaAuth, quotaCurrency,
          ...(quotaKey.trim() ? { quotaKey } : {}),
          ...(editing?.id ? { id: editing.id } : {}),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) setQuotaTestResult({ ok: false, text: d.error || `HTTP ${r.status}` });
      else if (d.ok) setQuotaTestResult({ ok: true, text: `读到余额 ${quotaValueText(d.value, d.currency)}${d.path ? `（取值路径 ${d.path}）` : ''}` });
      else setQuotaTestResult({
        ok: false,
        // 路径取不到时把"响应里有哪些键"接在后面(V4):路径写对是唯一的上手门槛。
        text: `${d.error || '请求失败'}` + (Array.isArray(d.pathHints) && d.pathHints.length ? `响应中的字段：${d.pathHints.join('、')}。` : ''),
      });
    } catch { setQuotaTestResult({ ok: false, text: '请求失败（网络不可达或超时）。' }); }
    setBusy('');
  };
  const fetchModels = async () => {
    if (!baseURL.trim()) return confirmDialog('先填 Base URL');
    setBusy('fetch');
    try {
      const r = await fetch('/api/custom-providers/fetch-models', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        // 编辑态带 id:key 框留空(=不修改)时后端按 id 读存储 key 兜底,不再空 key 打上游报 401。
        body: JSON.stringify({ type, baseURL, apiKey, ...(editing?.id ? { id: editing.id } : {}) }),
      });
      const d = await r.json();
      // r179:借已保存 Key 而地址改了 —— 后端拒绝并给出完整说明,原样显示(不拼「常见原因」)。
      if (!r.ok && d.code === 'STORED_KEY_URL_MISMATCH') { confirmDialog(d.error); setBusy(''); return; }
      if (!r.ok) throw Object.assign(new Error(d.error || '拉取失败'), { code: d.code });
      if (!d.models?.length) confirmDialog('该端点未返回模型,请直接在下方「模型」框手填模型 ID 再保存。');
      else {
        // r52:拉取结果不再直灌进模型框(中转站目录动辄几百条,全量灌入等于把噪音当配置)。
        // 过滤掉嵌入/语音/视频/重排这类噪音后开勾选弹窗,确认的才 merge 进模型框(只增不减)。
        const candidates = stripJunkModels(d.models);
        if (!candidates.length) confirmDialog('该端点返回的模型均为嵌入 / 语音 / 视频 / 重排类,不适用于对话。请在下方「模型」框手填模型 ID 再保存。');
        else setPickCandidates(candidates);
        // r11-⑩:目录预填 —— 拉到列表时对未手动声明过的模型套目录 meta(source:'catalog');
        // 已有声明(用户 source:'user'/历史无 source,或此前的目录预填)一律不动,保存路径
        // 服务端还会按最新目录兜一遍。
        if (d.catalogMeta && typeof d.catalogMeta === 'object') {
          setModelCaps((prev) => {
            const next = { ...prev };
            for (const [mid, pre] of Object.entries(d.catalogMeta)) {
              if (!next[mid]) next[mid] = pre;
            }
            return next;
          });
        }
      }
    } catch (e) {
      // 文案按 type 区分:
      // - openai 兼容:DeepSeek/OpenAI/Gemini 这些**官方端点**支持 /v1/models,
      //   失败一般是 key 没填或填错 → 提示检查 key。
      // - anthropic 兼容:很多 Claude 协议中转(MiMo 等)只 forward /v1/messages,
      //   /v1/models 直接 404,属正常 → 提示手填即可。
      // r181:上游跳转被拒(UPSTREAM_REDIRECT)时报错已说清原因,不再附下面这段说明(对它是误导)。
      const tail = e.code === 'UPSTREAM_REDIRECT' ? '' : type === 'openai'
        ? '\n\nOpenAI 兼容端点通常 /v1/models 可用。常见原因:\n• 上面 API Key 没填或填错\n• 端点路径有出入(部分网关需要 /v1 后缀)\n• 网络/防火墙拦截\n也可直接在下方「模型」框手填模型 ID(每行一个)再保存。'
        : type === 'gemini'
          ? '\n\nGemini 原生协议使用 /models 接口。常见原因:\n• 上面 API Key 没填或填错\n• Base URL 误带了 /openai 后缀（原生协议通常应去掉）\n• 网络/防火墙拦截\n也可直接在下方「模型」框手填模型 ID(每行一个)再保存。'
          : '\n\n很多 Claude 协议中转(如 MiMo 等)不提供 /v1/models 接口,这很正常。直接在下方「模型」框手填模型 ID(每行一个)再保存即可。';
      confirmDialog('拉取模型失败：' + e.message + tail);
    }
    setBusy('');
  };
  // r78:本地图片上传。原始字节流(同背景图上传口径),服务端生成 uuid 文件名回传。
  const uploadAvatarFile = async (file) => {
    if (!file) return;
    setAvatarBusy(true); setAvatarErr('');
    try {
      const r = await fetch('/api/provider-avatar', {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Upload-Name': encodeURIComponent(file.name) },
        body: file,
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '上传失败');
      setAvatar(d.file);
    } catch (e) { setAvatarErr(e.message); }
    setAvatarBusy(false);
  };
  // r78:同一格既收图片 URL 也收 emoji —— http(s) 开头交后端抓取一次落地(存的是落地
  // 后的本地文件名,渲染永不回访原地址),其余按 emoji/短文字直接存。
  const applyAvatarInput = async () => {
    const v = avatarInput.trim();
    if (!v) return;
    setAvatarErr('');
    if (/^https?:\/\//i.test(v)) {
      setAvatarBusy(true);
      try {
        const r = await fetch('/api/provider-avatar', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: v }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || '抓取失败');
        setAvatar(d.file); setAvatarInput('');
      } catch (e) { setAvatarErr(e.message); }
      setAvatarBusy(false);
      return;
    }
    if (!parseAvatar(v)) { setAvatarErr('只接受 8 个字符以内的 emoji/文字,或 https 图片地址'); return; }
    setAvatar(v); setAvatarInput('');
  };
  const save = async () => {
    if (!name.trim() || !baseURL.trim()) return confirmDialog('名称和 Base URL 必填');
    // E 项(INTERFACE §10.8):填的这个 Base URL 若是某家官方预设的入口,保存前问一句。
    // 只在用户点「切到该预设」后覆盖 名称/协议/Base URL 三项,其余字段一律不动;点
    // 「保持不变」(Esc/点遮罩同此)则原值提交 —— 服务端不参与本项,没有静默改写路径。
    let eff = { name, type, baseURL };
    const hit = presetSuggestion(baseURL, {
      type,
      initialBaseURL: initialBaseURLRef.current,
      template: templateRef.current,
    });
    if (hit) {
      const ok = await confirmDialog(presetSuggestionText(hit), {
        confirmText: '切到该预设', cancelText: '保持不变', testId: 'preset-suggest',
      });
      if (ok) {
        eff = { name: hit.preset.name, type: hit.preset.type, baseURL: hit.preset.baseURL };
        initialBaseURLRef.current = eff.baseURL; // 重新提交时不再为同一个决定问第二遍
        setName(eff.name); setType(eff.type); setBaseURL(eff.baseURL);
      }
    }
    const parsedModels = parseModels();
    if ((eff.type === 'openai' || eff.type === 'gemini') && parsedModels.length === 0) {
      return confirmDialog(eff.type === 'gemini'
        ? 'Gemini 原生 Provider 至少需要一个模型 ID。可以先点「拉取模型」,或在「模型」框每行填一个。'
        : 'OpenAI 兼容 Provider 至少需要一个模型 ID。可以先点「拉取模型」,或在「模型」框每行填一个。');
    }
    // 提醒设默认模型:不设的话新会话/未指定模型的调用回退到列表第一个。多模型时才提醒。
    const hasDefault = defaultModel && parsedModels.includes(defaultModel);
    if (!hasDefault && parsedModels.length > 1) {
      const ok = await confirmDialog(
        `未设置默认模型。新会话及未指定模型的调用将使用列表第一个:${parsedModels[0]}。\n建议在下方设置默认模型,以及 haiku / sonnet / opus / fable 四档对应的模型 id。\n\n仍以「${parsedModels[0]}」作默认保存?`,
      );
      if (!ok) return; // 用户返回去设置默认模型 / 档位映射
    }
    setBusy('save');
    try {
      // Store in the GUI's own custom-providers.json (no cc-switch.db dependency —
      // works on a fresh machine without CC Switch installed).
      const body = { name: eff.name, type: eff.type, baseURL: eff.baseURL, models: parsedModels };
      // AZ8:默认模型(后端校验须在 models 内,否则忽略)。空 = 不指定,回退列表第一个。
      body.defaultModel = defaultModel && parsedModels.includes(defaultModel) ? defaultModel : null;
      // BB6:档位映射。只收在 parsedModels 内的;后端再校验一遍。空档省略 = 回退选中模型。
      body.tierModels = {
        haiku:  parsedModels.includes(tierModels.haiku)  ? tierModels.haiku  : '',
        sonnet: parsedModels.includes(tierModels.sonnet) ? tierModels.sonnet : '',
        opus:   parsedModels.includes(tierModels.opus)   ? tierModels.opus   : '',
        fable:  parsedModels.includes(tierModels.fable)  ? tierModels.fable  : '',
      };
      // 上下文窗口(可选):空串 = 清除;后端校验范围 [1000, 10M]。
      body.contextWindow = ctxWindow.trim() ? Number(ctxWindow.trim()) : null;
      // R3:每模型单价(可选)。永远发全量 —— 删掉的行必须真的消失(后端整体覆盖)。
      body.modelPrices = pricesToWire(modelPrices);
      // r10-9:每模型思考能力,全量覆盖(全默认条目由后端 sanitize 丢弃 = 不落盘)。
      body.modelMeta = modelCaps;
      // r78:头像。null = 清除(与 defaultModel 同语义);后端再校验一次形态与文件存在性。
      body.avatar = avatar || null;
      // Edit mode: a blank key means "keep the stored one" (the client never holds
      // the real key), so only send apiKey when the user actually typed a new one.
      if (!isEdit || apiKey.trim()) body.apiKey = apiKey;
      // r16-4:额度查询密钥同上 —— 只在用户真填了时才发。留空 = 保留已存值(后端见字段
      // 缺失即不动),点过「清除」则显式发空串 = 删除已存值。填了新值时以新值为准。
      if (quotaKey.trim()) body.quotaKey = quotaKey;
      else if (isEdit && quotaKeyCleared) body.quotaKey = '';
      // 自定义额度端点四键:表单持有全值 → 永远发全量(整体覆盖)。地址清空 = 发空串
      // = 后端把四键一起删掉(与 quotaKey 的"留空=保留"**相反**,别照抄)。
      body.quotaURL = quotaURL.trim();
      body.quotaPath = quotaPath.trim();
      body.quotaAuth = quotaAuth;
      body.quotaCurrency = quotaCurrency || null;
      // r328: 多 Key 池与 Ollama 显式标记；编辑态未触碰备用池时不传 apiKeys（防止误清空）
      if (!isEdit ? backupKeys.length > 0 : backupKeysDirty) {
        body.apiKeys = backupKeys.map((k) => {
          const item = { id: k.id, enabled: k.enabled !== false };
          if (k.label && k.label.trim()) item.label = k.label.trim();
          if (k.key && k.key.trim()) item.key = k.key.trim();
          return item;
        });
      }
      if (!isEdit ? keyPoolStrategy !== 'failover' : true) body.keyPoolStrategy = keyPoolStrategy;
      if (eff.type === 'openai') body.providerKind = providerKind || null;
      else if (isEdit) body.providerKind = null;
      const sendSave = async (extra = {}) => {
        const resp = await fetch(isEdit ? `/api/custom-providers/${encodeURIComponent(editing.id)}` : '/api/custom-providers', {
          method: isEdit ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, ...extra }),
        });
        const data = await resp.json().catch(() => ({}));
        return { resp, data };
      };
      let { resp: r, data: d } = await sendSave();
      if (r.status === 409 && d.code === 'ENDPOINT_CHANGE_KEYS_CONFIRM') {
        const ok = await confirmDialog(d.error || '端点来源已变更且仍保留旧密钥，确认继续保存？', {
          danger: !!d.protocolDowngrade,
          confirmText: d.protocolDowngrade ? '仍按 HTTP 保存' : '确认换源并保存',
        });
        if (!ok) { setBusy(''); return; }
        ({ resp: r, data: d } = await sendSave({ confirmEndpointChange: true }));
      }
      if (!r.ok) throw new Error(d.error || '保存失败');
      if (!isEdit && d.id && customCount === 0) {
        const sr = await fetch('/api/provider/switch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: d.id }),
        });
        const sd = await sr.json().catch(() => ({}));
        if (!sr.ok) {
          // 添加已成功持久化,只是切换失败——绝不能报"保存失败"(用户会重试→重复条目,
          // 新机实报)。如实提示 + 正常关表单,列表里可手动切换。
          useStore.getState().fetchModel?.();
          window.dispatchEvent(new CustomEvent('cgui:provider-change'));
          reset();
          onSaved?.();
          setBusy('');
          confirmDialog(`Provider 已保存,但自动切换失败:${sd.error || '未知错误'}\n\n可稍后在 Provider 列表中手动点击切换。`);
          return;
        }
        useStore.getState().clearModelOverrides?.();
      }
      // If we just edited the ACTIVE provider, the backend synced its model
      // snapshot — re-read /api/model so the picker reflects it without a re-switch.
      useStore.getState().fetchModel?.();
      window.dispatchEvent(new CustomEvent('cgui:provider-change'));
      reset();
      onSaved?.();
    } catch (e) { confirmDialog('保存失败：' + e.message); }
    setBusy('');
  };
  const inputCls = 'w-full bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2 text-[0.8125rem] text-ink focus:outline-none focus:border-accent';
  if (!open && !isEdit) {
    return (
      <button onClick={() => { initialBaseURLRef.current = ''; templateRef.current = null; setOpen(true); }}
        data-testid="provider-add"
        className="w-full flex items-center gap-2 px-4 py-3 text-left text-accent hover:bg-canvas-warm transition-colors border-b border-canvas-deep/40 mb-1">
        <Plus size={16} /><span className="text-[0.875rem] font-body">添加 Provider</span>
      </button>
    );
  }
  return (
    <div ref={formRef} data-testid="provider-form" className="px-4 py-3 border-b border-canvas-deep/40 mb-1 space-y-2.5 scroll-mt-60">
      <div className="flex items-center gap-2">
        <button onClick={close} className="p-1 -ml-1 text-ink-faint hover:text-ink" title="返回"><ArrowLeft size={16} /></button>
        <span className="flex-1 text-[0.8125rem] font-display font-semibold text-ink">{isEdit ? '编辑 Provider' : '新增 Provider'}<span className="text-[0.75rem] font-body font-normal text-ink-faint ml-1">保存到本机</span></span>
        <button onClick={close} className="p-1 text-ink-faint hover:text-ink"><X size={16} /></button>
      </div>
      <MobileSegmented onChange={setType} options={[
        { value: 'openai', label: 'OpenAI 兼容', active: type === 'openai' },
        { value: 'anthropic', label: 'Anthropic 兼容', active: type === 'anthropic' },
        { value: 'gemini', label: 'Gemini 原生', active: type === 'gemini' },
      ]} />
      {/* 内置 provider 模板(Bug #2):一键填好 name/type/baseURL/models,
          用户只需填 API key 然后保存。编辑模式下不显示(避免误覆盖用户已有配置)。 */}
      {!isEdit && (
        <div className="flex items-center gap-2">
          <span className="text-[0.75rem] text-ink-faint shrink-0 whitespace-nowrap">内置模板</span>
          <select
            defaultValue=""
            onChange={(e) => {
              const tpl = findBuiltin(e.target.value);
              if (!tpl) return;
              templateRef.current = tpl; // E 项抑制②:刚选完模板,保存时不再提示切到它自己
              setName(tpl.name);
              setType(tpl.type);
              setBaseURL(tpl.baseURL);
              setModelsText((tpl.models || []).join('\n'));
              // 模板带保守的上下文窗口预设(取该家主力模型的最小主流窗口,宁小勿大)→ 自动
              // 压缩联动开箱即用;模板没配(聚合类/窗口差异大)则清空=CLI 默认。
              setCtxWindow(tpl.contextWindow ? String(tpl.contextWindow) : '');
              // 重置 select 自身,让用户能再次选(value 受控就不会卡)
              e.target.value = '';
            }}
            className={`${inputCls} flex-1 cursor-pointer`}
            title="只列与上方所选协议匹配的内置 provider;切换协议后此列表随之变化"
          >
            <option value="">— 选模板自动填充 —</option>
            {/* 只显示与当前所选协议(type)匹配的模板,避免"选了 Anthropic 兼容却点到
                OpenAI 型 deepseek"这类协议错配(用户实报)。切 segmented 即换这组。 */}
            <optgroup label={type === 'gemini' ? 'Gemini 原生' : type === 'anthropic' ? 'Anthropic 兼容' : 'OpenAI 兼容'}>
              {BUILTIN_PROVIDERS.filter((p) => p.type === type).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </optgroup>
          </select>
        </div>
      )}
      {/* r78:名称行左侧是头像按钮,点开下面三段(内置图标 / 上传图片 / URL 或 emoji)。
          用内联展开而不是浮层:表单本身就在滚动容器里,浮层在 WKWebView 里定位与
          sticky 都踩过坑(见 sticky-fails-under-transform-modal-flex-column)。 */}
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setAvatarOpen((v) => !v)} title="设置该 Provider 的头像"
          className={`shrink-0 w-[38px] h-[38px] flex items-center justify-center rounded-lg border bg-canvas-warm ${avatarOpen ? 'border-accent' : 'border-canvas-deep hover:border-accent'}`}>
          <ProviderMark row={{ avatar }} name={name} size={22} />
        </button>
        <input className={inputCls} placeholder="名称(如 我的中转)" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      {avatarOpen && (
        <div className="p-2.5 rounded-lg border border-canvas-deep bg-canvas-warm space-y-2">
          <div className="flex items-center gap-2">
            <span className="text-[0.75rem] text-ink-faint font-body shrink-0">内置图标 {markList.length} 枚(网格可滚动)</span>
            <input className={`${inputCls} flex-1`} placeholder="搜索图标(名称或厂商别名)" value={markQ}
              onChange={(e) => setMarkQ(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-1.5 max-h-[320px] overflow-y-auto">
            {markList.map((m) => (
              <button key={m} type="button" title={m} onClick={() => { setAvatar(m); setAvatarErr(''); }}
                className={`p-1 rounded-md border ${avatar === m ? 'border-accent' : 'border-transparent hover:border-canvas-deep'}`}>
                <ProviderMark row={{ avatar: m }} name={m} size={22} />
              </button>
            ))}
            {markList.length === 0 && (
              <p className="text-[0.75rem] text-ink-faint font-body py-1">没有匹配的内置图标。可改用下方的上传图片或 emoji。</p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => avatarFileRef.current?.click()} disabled={avatarBusy}
              className="px-2 py-1.5 text-[0.75rem] rounded-lg border border-canvas-deep text-ink-muted hover:border-accent disabled:opacity-50">上传图片</button>
            <input ref={avatarFileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden"
              onChange={(e) => { uploadAvatarFile(e.target.files?.[0]); e.target.value = ''; }} />
            {avatar && (
              <button type="button" onClick={() => { setAvatar(''); setAvatarErr(''); }}
                className="px-2 py-1.5 text-[0.75rem] rounded-lg border border-canvas-deep text-ink-faint hover:text-ink">移除头像</button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input className={inputCls} placeholder="图片 URL(https)或 emoji" value={avatarInput}
              onChange={(e) => setAvatarInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) { e.preventDefault(); applyAvatarInput(); } }} />
            <button type="button" onClick={applyAvatarInput} disabled={avatarBusy || !avatarInput.trim()}
              className="shrink-0 px-2 py-1.5 text-[0.75rem] rounded-lg border border-canvas-deep text-ink-muted hover:border-accent disabled:opacity-50">
              {avatarBusy ? '抓取中…' : '使用'}</button>
          </div>
          {avatarErr && <p className="text-[0.75rem] text-error font-body leading-relaxed">{avatarErr}</p>}
          <p className="text-[0.75rem] text-ink-faint font-body leading-relaxed">
            图片抓取后保存在本机 <code className="font-mono">~/.claude-gui/avatars</code>，显示时不再访问原地址。仅接受 https 地址与 png / jpeg / webp 格式，单张上限 1MB。未设置头像时按 Provider 名称取默认图标。
          </p>
        </div>
      )}
      <input data-testid="provider-baseurl" className={`${inputCls} font-mono`} placeholder="Base URL (https://...)" value={baseURL} onChange={(e) => setBaseURL(e.target.value)} />
      {type === 'gemini' && /\/openai\/?(?:[?#].*)?$/i.test(baseURL.trim()) && (
        <p data-testid="gemini-openai-suffix-hint" className="text-[0.75rem] text-warning font-body leading-relaxed">
          提示：当前已选「Gemini 原生」协议，但 Base URL 以 <code className="font-mono">/openai</code> 结尾。原生协议通常应去掉 <code className="font-mono">/openai</code> 后缀（例如 <code className="font-mono">https://generativelanguage.googleapis.com/v1beta</code>）。
        </p>
      )}
      <input className={`${inputCls} font-mono`} type="password" placeholder={isEdit ? 'API Key(留空 = 不修改)' : 'API Key'} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
      {/* r328: 多 Key 轮换池、健康态恢复与 Ollama 原生端点显式标记 */}
      <ProviderKeyPoolEditor
        providerId={editing?.id || ''}
        providerType={type}
        isEdit={isEdit}
        strategy={keyPoolStrategy}
        onStrategyChange={setKeyPoolStrategy}
        providerKind={providerKind}
        onProviderKindChange={setProviderKind}
        backupKeys={backupKeys}
        onBackupKeysChange={(next) => { setBackupKeys(next); setBackupKeysDirty(true); }}
        primarySnapshot={primaryKeySnap}
        hasPrimaryInput={!!apiKey.trim()}
        onPoolReset={(nextPool) => {
          setPrimaryKeySnap(nextPool.find((k) => k.isPrimary) || primaryKeySnap);
          setBackupKeys((prev) => prev.map((row) => {
            const matched = nextPool.find((k) => !k.isPrimary && k.id === row.id);
            return matched ? { ...row, status: matched.status, cooldownUntil: matched.cooldownUntil, lastErrorCategory: matched.lastErrorCategory } : row;
          }));
        }}
        inputCls={inputCls}
      />
      {/* r16-4:额度查询密钥。仅额度查询用,不参与推理请求。已保存时不回显明文(与 API Key
          同口径),留空即保留;要删除已存的密钥须点「清除」发出显式空串。 */}
      <div>
        <div className="flex items-center gap-2">
          <input className={`${inputCls} font-mono`} type="password"
            placeholder={savedQuotaKey ? '额度查询密钥(可选,留空 = 不修改)' : '额度查询密钥(可选)'}
            value={quotaKey} onChange={(e) => setQuotaKey(e.target.value)} />
          {savedQuotaKey && !quotaKey.trim() && (
            <button type="button" onClick={() => setQuotaKeyCleared(true)}
              className="shrink-0 px-2 py-2 text-[0.75rem] text-ink-faint hover:text-ink border border-canvas-deep rounded-lg">清除</button>
          )}
        </div>
        <p className="mt-1 text-[0.75rem] text-ink-faint leading-relaxed">
          {savedQuotaKey && !quotaKey.trim() ? '已保存密钥。' : ''}
          {quotaKeyCleared && !quotaKey.trim() ? '保存后清除已存密钥。' : ''}
          留空时使用上方的 API 密钥查询额度。OpenRouter 需填写 management key 才能读取账户余额，否则仅能读取该密钥的花费上限；MiniMax 的套餐额度接口可能要求订阅密钥。其余 provider 无需填写。
        </p>
      </div>
      {/* 自定义额度查询端点:地址一填就接管按 host 猜的那条通道(独占用,失败也不回落 ——
          否则用户会看到不是他配的那条产生的数字)。三格渐进披露:只有地址非空才出现。 */}
      <div className="space-y-1.5">
        <input data-testid="provider-quota-url" className={`${inputCls} font-mono`} type="text"
          placeholder="额度查询接口地址（可选，如 https://relay.example.com/api/user/balance）"
          value={quotaURL}
          onChange={(e) => { setQuotaURL(e.target.value); setQuotaTestResult(null); }} />
        {quotaURL.trim() && (
          <div className="space-y-1.5 pl-2 border-l border-canvas-deep/60">
            <input data-testid="provider-quota-path" className={`${inputCls} font-mono`} type="text"
              placeholder="取值路径，如 data.balance"
              value={quotaPath} onChange={(e) => setQuotaPath(e.target.value)} />
            <div className="flex items-center gap-2">
              <select data-testid="provider-quota-auth" className={`${inputCls} flex-1 cursor-pointer`}
                value={quotaAuth} onChange={(e) => setQuotaAuth(e.target.value)}>
                <option value="bearer">Bearer 认证（默认）</option>
                <option value="raw">不加 Bearer（裸密钥）</option>
                <option value="none">不带认证头</option>
              </select>
              <select data-testid="provider-quota-currency" className={`${inputCls} flex-1 cursor-pointer`}
                value={quotaCurrency} onChange={(e) => setQuotaCurrency(e.target.value)}>
                <option value="">不指定币种</option>
                <option value="CNY">人民币 CNY</option>
                <option value="USD">美元 USD</option>
              </select>
            </div>
            <button type="button" data-testid="provider-quota-test" onClick={testQuotaEndpoint} disabled={!!busy}
              className="px-3 py-2 text-[0.8125rem] border border-canvas-deep text-ink-muted hover:text-ink rounded-lg disabled:opacity-50">
              {busy === 'quotaTest' ? '测试中…' : '测试额度接口'}
            </button>
            {quotaTestResult && (
              <div data-testid="provider-quota-test-result" data-state={quotaTestResult.ok ? 'ok' : 'fail'}
                className={`text-[0.75rem] font-body rounded-lg px-3 py-2 border break-all whitespace-pre-wrap ${quotaTestResult.ok
                  ? 'text-success border-success/30 bg-success/10'
                  : 'text-error border-error/30 bg-error/10'}`}>
                {quotaTestResult.text}
              </div>
            )}
            <p className="text-[0.75rem] text-ink-faint font-body leading-relaxed">
              填写后额度查询改打这个地址，不再按 provider 地址自动识别。取值路径按点号分层、数组下标写作 [0]，例如 data.balance、balance_infos[0].total_balance。该地址会收到你的额度查询密钥（未填写时用上方 API 密钥）。
            </p>
          </div>
        )}
      </div>
      <div className="flex items-center gap-2">
        <textarea ref={modelsRef} className={`${inputCls} font-mono min-h-[60px]`} placeholder="模型(每行一个,或逗号分隔)" value={modelsText} onChange={(e) => setModelsText(e.target.value)} />
      </div>
      {/* AZ8:默认模型 —— 切到此 provider 且未指定模型时用它(否则永远用列表第一个),
          子代理 model-less 解析也回退到它。选项来自上方「模型」框。 */}
      <div className="flex items-center gap-2">
        <span className="text-[0.75rem] text-ink-faint shrink-0 whitespace-nowrap">默认模型</span>
        <select value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)}
          className={`${inputCls} flex-1 cursor-pointer font-mono`}
          title="切到此 provider 时的默认模型;留空则用模型列表第一个">
          <option value="">— 列表第一个(不指定)—</option>
          {parseModels().map((m) => (<option key={m} value={m}>{m}</option>))}
        </select>
      </div>
      {/* BB6:档位映射 —— 子代理/标题/compact 走 haiku/sonnet/opus/fable 别名,分别映射到该
          provider 的真实模型(简单任务用便宜的、难的用强的)。留空 = 回退默认模型/选中模型。
          要生效:agent .md 写别名(model: haiku)而非具体 id(具体 id 优先级更高,绕过映射)。 */}
      <div className="space-y-1.5 pt-0.5">
        <div className="text-[0.75rem] text-ink-faint">档位映射 <span className="text-ink-faint/70">子代理/标题/compact 走便宜档,主对话走强档;留空 = 用默认模型</span></div>
        {[['haiku', 'Haiku 档(子代理/标题/便宜)'], ['sonnet', 'Sonnet 档(常规)'], ['opus', 'Opus 档(最强)'], ['fable', 'Fable 档(CLI 第四档,agent 可写 model:fable)']].map(([tier, label]) => (
          <div key={tier} className="flex items-center gap-2">
            <span className="text-[0.75rem] text-ink-faint shrink-0 w-14 whitespace-nowrap">{tier}</span>
            <select value={tierModels[tier]} onChange={(e) => setTierModels((s) => ({ ...s, [tier]: e.target.value }))}
              className={`${inputCls} flex-1 cursor-pointer font-mono`} title={label}>
              <option value="">— 回退默认模型 —</option>
              {parseModels().map((m) => (<option key={m} value={m}>{m}</option>))}
            </select>
          </div>
        ))}
      </div>
      {/* 上下文窗口:自动压缩联动的数据源。填了 → 切到该 provider 时 CLI 自动压缩线=窗口×0.85
          (大窗模型不再被 200K 假设过早压缩);留空 → CLI 默认。带 [1m] 的模型名无需填(1M 开关
          自动联动)。 */}
      <div className="flex items-center gap-2 pt-0.5">
        <span className="text-[0.75rem] text-ink-faint shrink-0 whitespace-nowrap">上下文窗口</span>
        <input value={ctxWindow} onChange={(e) => setCtxWindow(e.target.value.replace(/[^\d]/g, ''))}
          placeholder="可选,token 数。如 1000000(qwen/gemini 1M)、262144(256K)"
          className={`${inputCls} flex-1 font-mono`}
          title="该 provider 模型的上下文窗口(token)。填了则切到此 provider 时自动压缩窗口按它联动(×0.85);留空 = CLI 默认 200K 假设。模型名带 [1m] 时无需填。" />
      </div>
      {/* R3:每模型实付单价。中转站按服务商自定价、套餐按月计费,内置官网价都算不准;
          jsonl 又不记 baseURL/provider 事后反推不了 → 只能由用户填。填了就赢过所有内置来源。 */}
      <ProviderPriceEditor value={modelPrices} onChange={setModelPrices} models={parseModels()} inputCls={inputCls} />
      {/* r10-9:每模型思考能力(可选)。强度选择器按声明自适应;未声明 = 全档(现状)。 */}
      <ProviderThinkingEditor value={modelCaps} onChange={setModelCaps} models={parseModels()} inputCls={inputCls} />
      <div className="flex gap-2">
        <button onClick={fetchModels} disabled={!!busy}
          className="flex-1 px-3 py-2 text-[0.8125rem] border border-accent text-accent rounded-lg disabled:opacity-50">
          {busy === 'fetch' ? '获取中…' : '获取模型'}
        </button>
        <button onClick={testConnection} disabled={!!busy}
          title="给默认模型(或列表第一个)发一个最小请求,验证鉴权 + 模型是否可达"
          className="flex-1 px-3 py-2 text-[0.8125rem] border border-canvas-deep text-ink-muted hover:text-ink rounded-lg disabled:opacity-50">
          {busy === 'test' ? '测试中…' : '测试连接'}
        </button>
        <button onClick={save} disabled={!!busy} data-testid="provider-save"
          className="flex-1 px-3 py-2 text-[0.8125rem] bg-accent text-on-accent rounded-lg disabled:opacity-50">
          {busy === 'save' ? '保存中…' : (isEdit ? '更新' : '保存')}
        </button>
      </div>
      {/* BZ-1:连接测试结果(成功/失败原因,可见且不自动消失) */}
      {testResult && (
        <div className={`text-[0.75rem] font-body rounded-lg px-3 py-2 border ${testResult.ok
          ? 'text-success border-success/30 bg-success/10'
          : testResult.notice
            ? 'text-warning border-warning/30 bg-warning/10'
            : 'text-error border-error/30 bg-error/10'}`}>
          {testResult.ok
            ? `✓ 连接成功 —— 模型「${testResult.model}」可正常响应`
            : testResult.notice
              ? <span className="break-all whitespace-pre-wrap">{testResult.error}</span>
              : <span className="break-all whitespace-pre-wrap">✗ 连接失败:{testResult.error}</span>}
        </div>
      )}
      {/* r52:拉取结果的勾选弹窗,弹窗只是文本域的编辑器。r125:确认后以勾选为准写回模型框
          (勾掉的候选移除、新勾的加入;不在本次目录里的既有行原样保留)。 */}
      {pickCandidates && (
        <ModelPickModal
          candidates={pickCandidates}
          existing={parseModels()}
          onClose={() => setPickCandidates(null)}
          onConfirm={(ids) => {
            const merged = replaceModelLines(parseModels(), pickCandidates, ids).join('\n');
            // r59:经撤销通道写入(旧值先入栈 + 派发 input 带动 onChange),合并结果可 ⌘Z 撤回。
            if (modelsRef.current) applyProgrammaticText(modelsRef.current, merged);
            else setModelsText(merged); // 框未挂载(理论上不可能)时不丢用户的勾选
            setPickCandidates(null);
          }}
        />
      )}
    </div>
  );
}

// 手机批#4:MobileModelChips(行内模型 chip 平铺)已删——合并入口下模型 id 收进
// 折叠区,按行列表展示,不再平铺撑爆页面。

// 手机批#4:「Provider / 模型」合并入口(用户定稿设计)。每个 provider 一行,默认
// **折叠**不显模型 id;点行展开;展开后:
//   - 当前激活 provider → 内嵌 MobileModelPage(原「模型」页全功能:搜索/拉取/自定义/
//     1M,选择走 setModelFor 的 per-pane 语义,不重复切换);
//   - 其它 provider → 该 provider 的模型 id 列表,点某个 id = 走既有 /api/provider/switch
//     切换链路 + setModelFor 选中该模型,成功后 onPicked() 返回菜单根。
// 数据仍走 mergeProviderLists(与桌面管理页/顶栏卡片同一选择器);桌面两个独立按钮零改动。
// 修正批#7:本页只留 切换/选模型;增删改/导入/隐藏/批量删除收进页顶「管理 Provider」
// 入口(onManage → 同一导航流全屏页,渲染与桌面弹窗同一个 ProviderManager 组件)。
function MobileProviderPage({ permKey, effortPermKey = undefined, onPicked, onManage }) {
  // r125:首帧用最近一次成功的列表(模块级缓存),加载失败时保留它(P3-1)。
  const [providers, setProviders] = useState(() => (Array.isArray(getCachedProviderList()?.providers) ? getCachedProviderList().providers : []));
  const [openaiProviders, setOpenaiProviders] = useState(() => (Array.isArray(getCachedProviderList()?.openaiProviders) ? getCachedProviderList().openaiProviders : []));
  const [customProviders, setCustomProviders] = useState(() => (Array.isArray(getCachedProviderList()?.customProviders) ? getCachedProviderList().customProviders : []));
  const [overrides, setOverrides] = useState({});
  const [switching, setSwitching] = useState(false);
  const [activeId, setActiveId] = useState(null);
  const [expandedId, setExpandedId] = useState(null); // 默认全折叠;一次只展开一个
  // 审计批C5:已隐藏的导入项手机页也过滤(桌面切换卡片/管理页早有此行为,手机漏了)。
  const [hiddenProviders, setHiddenProviders] = useState(new Set());
  // r125:加载失败不清空列表,只显示错误行 + 「重试」;/api/providers 经 fetchProviderList 在途复用。
  const [listError, setListError] = useState('');
  // r126:服务端的结构化警告(某份配置 json 损坏 / cc-switch 库出错),进本页即重拉,修好即消失。
  const [listWarnings, setListWarnings] = useState(() => (Array.isArray(getCachedProviderList()?.warnings) ? getCachedProviderList().warnings : []));
  const load = () => {
    fetchProviderList().then((d) => {
      setProviders(d.providers);
      setOpenaiProviders(Array.isArray(d.openaiProviders) ? d.openaiProviders : []);
      setCustomProviders(Array.isArray(d.customProviders) ? d.customProviders : []);
      setOverrides(d.overrides && typeof d.overrides === 'object' ? d.overrides : {});
      setListWarnings(Array.isArray(d.warnings) ? d.warnings : []);
      setListError('');
    }).catch((e) => setListError(e?.message || '加载失败'));
    fetch('/api/prefs/hidden-providers').then((r) => r.json())
      .then((d) => setHiddenProviders(new Set(Array.isArray(d.hidden) ? d.hidden : [])))
      .catch(() => {});
  };
  useEffect(() => {
    load();
    const onCh = () => load();
    window.addEventListener('cgui:provider-change', onCh);
    return () => window.removeEventListener('cgui:provider-change', onCh);
  }, []);
  const isCur = (p) => rowIsCurrent(p, activeId); // 审计批挂账:兼配 dupOf
  // 既有切换链路原样保留(/api/provider/switch + clearModelOverrides + 双 fetch +
  // provider-change 广播),只加了成功返回值供 pickModel 判断。
  const switchTo = async (id, model) => {
    setSwitching(true);
    let ok = false;
    try {
      const r = await fetch('/api/provider/switch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(model ? { id, model } : { id }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '切换失败');
      notifyOauthMissing(d); // r10-10:切官方但未检测到订阅登录 → 全局横幅指引
      setActiveId(id);
      useStore.getState().clearModelOverrides?.();
      useStore.getState().fetchProvider?.();
      // r16-1:必须 await —— pickModel 会在 switchTo 返回后立刻 setModelFor(新 provider 的
      // 模型),而显示侧白名单用的是 availableModels;不等它换成新 provider 的列表,新 pin
      // 会被判成"不属于当前 provider"→ 徽章卡在旧模型上直到 /api/model 回来(失败则一直卡)。
      await useStore.getState().fetchModel?.();
      window.dispatchEvent(new CustomEvent('cgui:provider-change'));
      ok = true;
    } catch (e) { confirmDialog('切换 provider 失败：' + e.message); }
    setSwitching(false);
    return ok;
  };
  // 展开列表里点某个模型 id:切到该 provider(既有链路)+ per-pane 选中该模型,
  // 成功后返回菜单根(onPicked)。m 为空 = 该 provider 无模型列表,仅切换。
  const pickModel = async (p, m) => {
    const ok = await switchTo(p.id, m || undefined);
    if (!ok) return;
    if (m) useStore.getState().setModelFor(permKey, m); // clearModelOverrides 之后再钉,pin 存活
    onPicked?.();
  };
  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 min-h-0 overflow-y-auto py-1">
      {/* 修正批#7:增删改/导入/隐藏/批量删除迁「管理 Provider」全屏页(与桌面弹窗同一
          ProviderManager 组件);本页只留 切换 + 选模型,原页顶内嵌表单/行内编辑删除/多选删除。 */}
      <button onClick={onManage}
        className="w-full flex items-center gap-2 px-4 py-3 text-left text-accent hover:bg-canvas-warm transition-colors border-b border-canvas-deep/40 mb-1">
        <Settings size={16} className="shrink-0" />
        <span className="flex-1 text-[0.875rem] font-body">管理 Provider（增删改 · 测试 · 隐藏 · 导入）</span>
        <ChevronRight size={16} className="text-ink-ghost shrink-0" />
      </button>
      {/* 修正批#6:单一列表(mergeProviderLists,与桌面同一数据选择器)——官方置顶、
          名称序、来源徽章。 */}
      {(() => {
        const rows = mergeProviderLists({ providers, openaiProviders, customProviders, hidden: hiddenProviders });
        return (<>
          <div className="px-4 pt-3 pb-1 border-t border-canvas-deep/40 mt-1">
            <div className="text-[0.75rem] text-ink-faint uppercase tracking-wider font-body">全部 Provider · 点行展开模型,选模型即切换</div>
          </div>
          {/* r126:配置文件损坏 / cc-switch 库出错的警告行(锚点 provider-list-warning,与桌面同一组件)。 */}
          <ProviderListWarning warnings={listWarnings} className="mx-4 my-1" textClass="text-[0.75rem]" />
          {/* r125:加载失败只加一行说明 + 「重试」,列表保持上一次成功的结果。 */}
          {listError && (
            <div data-testid="provider-list-error"
              className="mx-4 my-1 px-2 py-1.5 rounded border border-warning/30 bg-warning/10 text-[0.75rem] text-warning font-body flex items-center gap-2">
              <span className="flex-1 min-w-0 truncate" title={listError}>
                Provider 列表加载失败：{listError}{rows.length ? '。当前显示的是上一次加载的结果。' : ''}
              </span>
              <button type="button" onClick={load}
                className="shrink-0 px-1.5 py-0.5 rounded border border-warning/40 hover:bg-warning/15 transition-colors">重试</button>
            </div>
          )}
          {rows.map((p) => {
            const cur = isCur(p);
            const expanded = expandedId === p.id;
            const models = Array.isArray(p.models) ? p.models : [];
            return (
              <div key={p.id} className={cur ? 'bg-accent-subtle' : ''}>
                {/* 行头:点击=展开/收起。折叠态不显模型 id。 */}
                <div className="w-full flex items-center gap-1 pr-3 hover:bg-canvas-warm transition-colors">
                  <button
                    onClick={() => setExpandedId(expanded ? null : p.id)}
                    className="flex-1 min-w-0 flex items-center gap-2 px-4 py-3 text-left">
                    {/* min-w 保证名称永不被 shrink-0 徽章挤到 0 宽(实测 322px 抽屉里
                        徽章簇会吃光 flex-1;模型计数不进行头,展开即见列表)。 */}
                    {/* r78:同桌面同一枚头像组件。 */}
                    <ProviderMark row={p} name={p.name} official={p.source === 'official'} size={18} />
                    <span className={`flex-1 min-w-[64px] text-[0.875rem] font-body truncate ${cur ? 'text-accent font-medium' : 'text-ink'}`}>{p.name}</span>
                    {p.source === 'custom' && p.type && (
                      <span className="text-[0.6875rem] px-1 py-px bg-canvas-deep text-ink-faint rounded font-mono shrink-0">{p.type}</span>
                    )}
                    <ProviderSourceBadge p={p} />
                    {cur && <Check size={16} className="text-accent shrink-0" />}
                    <ChevronDown size={14} className={`text-ink-ghost shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
                  </button>
                </div>
                {expanded && (
                  <div className="pb-2 border-b border-canvas-deep/40">
                    {cur ? (
                      // 当前激活 provider:内嵌原「模型」页(选择=per-pane pin,不重复切换;
                      // 搜索/拉取最新/自定义 ID/1M 开关全保留)。
                      <>
                        <div className="px-4 pt-1 text-[0.75rem] text-ink-faint font-body">当前 Provider · 选择模型仅作用于当前会话</div>
                        <MobileModelPage permKey={permKey} />
                      </>
                    ) : (
                      <div className="py-1">
                        {(models.length ? models : [null]).map((m) => (
                          <button key={m ?? 'default'} disabled={switching} onClick={() => pickModel(p, m)}
                            className={`w-full flex items-center gap-2 pl-8 pr-4 py-2.5 text-left hover:bg-canvas-warm transition-colors ${switching ? 'opacity-50' : ''}`}>
                            <span className="flex-1 text-[0.8125rem] font-mono text-ink truncate">{m || '（默认模型）'}</span>
                            <span className="text-[0.75rem] text-ink-faint font-body shrink-0">切换并使用</span>
                          </button>
                        ))}
                      </div>
                    )}
                    {p.source === 'openai' && (
                      <div className="px-4"><OpenAIModelManager provider={p} onSaved={load} /></div>
                    )}
                    {(p.source === 'ccswitch' || p.source === 'openai') && (
                      <div className="px-4"><ProviderOverrideEditor provider={p} override={overrides[p.id]} onSaved={load} /></div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </>);
      })()}
      </div>
      <MobileEffortSection permKey={permKey} effortPermKey={effortPermKey} />
    </div>
  );
}

function MobileAppearancePage({ push }) {
  const themeFamily = useStore((s) => s.themeFamily);
  const themeTone = useStore((s) => s.themeTone);
  const setTheme = useStore((s) => s.setTheme);
  const uiFontScale = useStore((s) => s.uiFontScale);
  const setUiFontScale = useStore((s) => s.setUiFontScale);
  const readingFont = useStore((s) => s.readingFont);
  const chatMode = useStore((s) => s.chatMode);
  const setChatMode = useStore((s) => s.setChatMode);
  const showChatAvatar = useStore((s) => s.showChatAvatar);
  const setShowChatAvatar = useStore((s) => s.setShowChatAvatar);
  const extraThemeFamilies = useStore((s) => s.extraThemeFamilies);
  const famName = [...THEME_FAMILIES, ...extraThemeFamilies].find((f) => f.id === themeFamily)?.name || '默认';
  const fontName = FONT_OPTIONS.find((f) => f.id === readingFont)?.name || readingFont;
  return (
    <div className="py-2">
      <div className="px-4 pb-2 text-[0.75rem] text-ink-faint font-body">明暗</div>
      <div className="px-4 pb-1">
        <MobileSegmented onChange={(v) => setTheme(themeFamily, v)}
          options={TONES.map((t) => ({ value: t.id, label: t.label, icon: t.Icon, active: themeTone === t.id }))} />
      </div>
      <MobileMenuRow icon={Palette} label="配色方案" value={famName} onClick={() => push('theme')} />
      <div className="px-4 pt-2 pb-2 text-[0.75rem] text-ink-faint font-body">界面字体大小</div>
      <div className="px-4 pb-1">
        <MobileSegmented onChange={(v) => setUiFontScale(v)}
          options={FONT_SCALES.map((o) => ({ ...o, active: Math.abs(uiFontScale - o.value) < 0.03 }))} />
      </div>
      <MobileMenuRow icon={Type} label="界面与正文字体" value={fontName} onClick={() => push('readingfont')} />
      <div className="px-4 pt-2 pb-2 text-[0.75rem] text-ink-faint font-body">对话显示</div>
      <div className="px-4 py-2 flex items-center justify-between gap-3">
        <span className="text-[0.875rem] text-ink font-body">显示对话头像</span>
        <button
          type="button"
          role="switch"
          aria-checked={showChatAvatar}
          data-testid="mobile-show-chat-avatar-toggle"
          onClick={() => setShowChatAvatar(!showChatAvatar)}
          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
            showChatAvatar ? 'bg-accent border-accent' : 'bg-canvas-deep border-canvas-sunken'
          }`}
        >
          <span
            className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              showChatAvatar ? 'translate-x-4' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>
      <MobileMenuRow icon={MessageSquare} label="聊天模式" value={chatMode ? '开' : '关'} chevron={false} onClick={() => setChatMode(!chatMode)} />
      <div className="px-4 pt-1 text-[0.75rem] text-ink-faint font-body leading-snug">开启后折叠思考/工具/子代理/技能,只看对话文本,配「微信」配色最像微信</div>
      {/* P2.3:设置「外观」tab 删除后,加载动画与对话区背景在手机端的入口迁到这里
          (桌面端在顶栏「主题」弹层),不丢功能。 */}
      <div className="px-4 pt-3"><LoadingStylePicker /></div>
      <div className="px-4 pt-3 pb-4"><ChatBackgroundCard /></div>
    </div>
  );
}

function MobileThemePage() {
  const themeFamily = useStore((s) => s.themeFamily);
  const themeTone = useStore((s) => s.themeTone);
  const setTheme = useStore((s) => s.setTheme);
  const extraThemeFamilies = useStore((s) => s.extraThemeFamilies);
  const effDark = themeTone === 'auto' ? systemPrefersDark() : themeTone === 'dark';
  const toneKey = effDark ? 'dark' : 'light';
  return (
    <div className="grid grid-cols-2 gap-2 p-3">
      {[...THEME_FAMILIES, ...extraThemeFamilies].map((fam) => {
        const sw = fam[toneKey];
        const active = themeFamily === fam.id;
        return (
          <button key={fam.id} onClick={() => setTheme(fam.id, themeTone)}
            style={{ backgroundColor: sw.bg, color: sw.fg, borderColor: active ? sw.accent : sw.bg2, borderWidth: active ? 2 : 1, boxShadow: active ? `0 0 0 3px ${sw.accent}22` : 'none' }}
            className="text-left px-3 py-3 rounded-panel border flex items-center gap-2">
            <div className="flex gap-0.5 shrink-0 items-stretch">
              <div className="w-3 h-7 rounded-sm" style={{ background: sw.accent }} />
              <div className="w-1.5 h-7 rounded-sm" style={{ background: sw.bg2 }} />
              <div className="w-1.5 h-7 rounded-sm" style={{ background: sw.fg, opacity: 0.85 }} />
            </div>
            <span style={{ color: sw.fg }} className="text-[0.8125rem] font-body font-medium flex-1 min-w-0 truncate">{fam.name}</span>
            {active && <Check size={14} style={{ color: sw.accent }} className="shrink-0" />}
          </button>
        );
      })}
    </div>
  );
}

function MobileReadingFontPage() {
  return (
    <div className="px-3 py-2">
      <FontPicker />
    </div>
  );
}

function MobileMenu({ setRightPanel, onClose, updateNotice = null }) {
  const [stack, setStack] = useState(['root']);
  const page = stack[stack.length - 1];
  const push = (p) => setStack((s) => [...s, p]);
  // 审计批判官3:管理页返回补脏表单守卫 —— 桌面弹窗 Esc/点外有 confirmDialog,
  // 手机导航流的「返回」原来直接丢弃未保存输入。与 ProviderManagerModal 同语义。
  const back = async () => {
    if (page === 'providermanage' && window.__cguiProviderFormDirty) {
      const ok = await confirmDialog('Provider 表单有未保存的输入，返回将丢弃。仍要返回？', { danger: true, confirmText: '丢弃并返回' });
      if (!ok) return;
      window.__cguiProviderFormDirty = false;
    }
    setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
  };

  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const paneSessions = useStore((s) => s.paneSessions);
  const selectedSession = useStore((s) => s.selectedSession);
  const selectedProject = useStore((s) => s.selectedProject);
  const activeSession = (paneSessions && paneSessions[activeTabIndex]) || selectedSession;
  const permKey = queueKeyFor(activeSession);
  // r148 P1:导出文件名用的会话标题改成订阅(原来渲染时现读 store,见 SessionDetail 的 sessionTitle)。
  // r194:按编号取已加载列表里最新的那一项解析(与侧栏同口径)。
  const activeSessionTitle = useStore((s) => resolveLatestSessionTitle(s, activeSession));

  // r26-F2:手机菜单模型行走与桌面同一解析链 resolveSelectorModel(pin→元数据→全局,
  // 每环过 provider 白名单 + context1m 后缀)——裸 `pin || global` 会把 guard 拒掉的
  // 残留模型显示出来,与桌面徽章不一致。
  const currentModel = useStore((s) => resolveSelectorModel(s, permKey)) || null;
  // 审计批C2:导出 Markdown 需要当前会话消息(手机单窗格=pane0/activeTabIndex)。
  const menuMessages = useStore((s) => (s.paneMessages && s.paneMessages[s.activeTabIndex]) || s.messages || EMPTY_ARRAY);
  const effort = useStore((s) => readOwnEffort(s.effortBySession, permKey, s.effort));
  // r26-F3①:菜单行 effortLabel 过 caps —— 当前档不被该模型支持时显示回落后的档位,
  // 与分页列表(只列支持档)、发送侧(不支持的档摘空)三方一致。
  const menuEffortMeta = useStore((s) => s.modelEffortMeta);
  const menuCaps = effortCapsFor(menuEffortMeta, currentModel);
  const menuLocked = menuCaps.reasoning === false;
  const effortLabel = (effortAllowed(menuCaps, effort || '')
    ? (EFFORT_LEVELS.find((e) => e.id === effort) || EFFORT_LEVELS[0])
    : EFFORT_LEVELS[0]).label;

  // New chat: prefer the selected project; fall back to the open session's
  // project so ✎ isn't a dead no-op. With no project at all, drop into the
  // history page so the user can pick one (the old code silently did nothing).
  const startNew = () => {
    const st = useStore.getState();
    const sel = st.selectedSession;
    const proj = st.selectedProject || (sel?.projectHash ? { hash: sel.projectHash, path: sel.projectPath } : null);
    if (!proj) { push('history'); return; }
    // r13-p2-8:统一进 Home(清会话 → homeView 判定为 home),项目由 selectedProject 预设。
    st.clearPermissionModeOverride(HOME_DRAFT_KEY);
    if (st.selectedProject?.hash !== proj.hash && proj.path) st.setSelectedProject(proj);
    st.setSelectedSession(null);
    useStore.setState({ messages: [] });
    st.setPaneMessages(0, []);
    onClose();
  };
  const openPanel = (id) => { setRightPanel(id); onClose(); };

  // r325 模块 10: 思考强度整合进「Provider / 模型」页固定底栏，移除独立一级「推理力度」入口与 effort 路由。
  const TITLES = { history: '会话与工作区', provider: 'Provider / 模型', providermanage: '管理 Provider', appearance: '外观', theme: '配色方案', readingfont: '界面与正文字体' };

  return (
    <div className="flex flex-col h-full">
      <div className="shrink-0 flex items-center gap-1 px-3 h-12 border-b border-canvas-deep/60">
        {page === 'root' ? (
          <>
            <span className="flex-1 text-[0.9375rem] font-display font-semibold text-ink">菜单</span>
            <button onClick={onClose} className="p-2 -mr-1 text-ink-muted hover:text-ink"><X size={18} /></button>
          </>
        ) : (
          <>
            <button onClick={back} className="flex items-center gap-0.5 text-accent -ml-1 px-1 py-2">
              <ChevronLeft size={20} /><span className="text-[0.875rem] font-body">返回</span>
            </button>
            <span className="flex-1 text-center text-[0.9375rem] font-display font-semibold text-ink truncate pr-12">{TITLES[page]}</span>
          </>
        )}
      </div>

      {page === 'history' ? (
        <div data-cgui="sidebar" className="flex-1 min-h-0"><UnifiedSidebar /></div>
      ) : page === 'provider' ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <MobileProviderPage
            permKey={activeSession ? permKey : HOME_DRAFT_KEY}
            effortPermKey={activeSession ? permKey : null}
            onPicked={() => setStack(['root'])}
            onManage={() => push('providermanage')}
          />
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto">
          {page === 'root' && (
            <div className="py-1">
              <MobileMenuRow icon={SquarePen} label="新建会话" chevron={false} onClick={startNew} />
              <MobileMenuRow icon={MessageSquare} label="会话与工作区" onClick={() => push('history')} />
              <div className="px-4 pt-3 pb-1 text-[0.75rem] text-ink-faint uppercase tracking-wider font-body">当前会话</div>
              {/* 手机批#4 / r325 模块 10: 合并单一入口，右侧并排展示模型徽章与当前思考强度短标。 */}
              <button onClick={() => push('provider')}
                className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-canvas-warm active:bg-canvas-deep/30 transition-colors">
                <Server size={18} strokeWidth={1.75} className="text-ink-muted" />
                <span className="shrink-0 text-[0.875rem] font-body text-ink">Provider / 模型</span>
                <span className="flex-1 min-w-0 flex items-center justify-end gap-1.5">
                  <ModelBadge model={currentModel} compact />
                  {!menuLocked && (
                    <span className="text-[0.75rem] text-ink-muted font-body shrink-0">{effortLabel}</span>
                  )}
                </span>
                <ChevronRight size={16} className="text-ink-ghost shrink-0" />
              </button>
              {/* 审计批C1:手机会话内检索入口(桌面为 Cmd+F)。事件由活动窗格的
                  SessionDetail 接住并 setSearchOpen(true);先关抽屉让检索浮层可见。 */}
              {activeSession && (
                <MobileMenuRow icon={Search} label="会话内检索" chevron={false}
                  onClick={() => { onClose(); window.dispatchEvent(new CustomEvent('cgui:open-search')); }} />
              )}
              {/* 修正批#1b:权限模式行已删——唯一入口在输入框工具行最左(桌面/手机同)。 */}
              {activeSession?.sessionId && (
                <div className="px-4 py-2"><RemoteControlButton session={activeSession} /></div>
              )}
              {/* 审计批C2:导出 Markdown / Checkpoint 时间线手机入口 —— 桌面在会话头 ⋮ 内,
                  手机不渲染那块头部;组件原样复用(Checkpoint 弹层本就 body portal)。 */}
              {activeSession?.sessionId && (
                <div className="px-4 py-1 flex items-center gap-2">
                  <ExportSessionButton
                    messages={menuMessages}
                    title={activeSessionTitle || '会话'}
                  />
                  <CheckpointButton
                    sessionId={activeSession.sessionId}
                    cwd={activeSession.projectPath || selectedProject?.path}
                    projectHash={activeSession.projectHash}
                    onRestore={requestCheckpointRestoreInPane}
                  />
                </div>
              )}
              <div className="px-4 pt-3 pb-1 text-[0.75rem] text-ink-faint uppercase tracking-wider font-body">外观</div>
              <MobileMenuRow icon={Palette} label="主题与字体" onClick={() => push('appearance')} />
              <div className="px-4 pt-3 pb-1 text-[0.75rem] text-ink-faint uppercase tracking-wider font-body">工具</div>
              {Object.entries(PANEL_MAP).filter(([id]) => id !== 'settings' && !(id === 'term' && window.__cguiRemoteAuth?.viaTunnel)).map(([id, { icon: Icon, label }]) => (
                <MobileMenuRow key={id} icon={Icon} label={label} chevron={false} onClick={() => openPanel(id)} />
              ))}
              <div className="px-4 pt-3 pb-1 text-[0.75rem] text-ink-faint uppercase tracking-wider font-body">系统</div>
              {/* r325b: 移动端软件更新统一派发事件交由顶层 MobileUpdateModalHost Portal 模态承载（抽屉卸载不销毁模态） */}
              <MobileMenuRow
                icon={Sparkles}
                label="软件更新"
                chevron={false}
                dot={!!updateNotice}
                onClick={() => {
                  onClose();
                  window.dispatchEvent(new CustomEvent('cgui:open-update-popover'));
                }}
              />
              <MobileMenuRow icon={Settings} label="设置" chevron={false} onClick={() => openPanel('settings')} />
              {window.__cguiRemoteAuth?.isLocal === false && (
                <MobileMenuRow
                  icon={LogOut}
                  label="退出登录"
                  danger
                  chevron={false}
                  onClick={async () => {
                    onClose();
                    try { await fetch('/api/logout', { method: 'POST' }); } catch {}
                    window.dispatchEvent(new CustomEvent('cgui:remote-logout'));
                  }}
                />
              )}
              <div className="h-8" />
            </div>
          )}
          {/* 修正批#7:管理页 = 与桌面弹窗同一 ProviderManager 组件,宿主为导航流页面 */}
          {page === 'providermanage' && <div className="px-3 py-2"><ProviderManager /></div>}
          {page === 'appearance' && <MobileAppearancePage push={push} />}
          {page === 'theme' && <MobileThemePage />}
          {page === 'readingfont' && <MobileReadingFontPage />}
        </div>
      )}
    </div>
  );
}

// ── Mobile chrome (Claude-app style) ─────────────────────────────
// A minimal top app bar: drawer toggle · session title · new chat. The heavy
// desktop header (10+ controls) is replaced on phones by this bar plus the
// slide-in MobileMenu, so the layout reads like the Claude app instead of
// cramming every control into a wrapped header.
function MobileTopBar({ onMenu, onNew, title }) {
  return (
    <header data-cgui="topbar-mobile" className="mobile-topbar glass-bar h-12 px-2 flex items-center gap-1 shrink-0 relative z-40">
      <button type="button" onClick={onMenu} className="btn-glass p-2 shrink-0" aria-label="打开会话列表菜单" title="会话菜单">
        <Menu size={18} className="text-ink-muted" />
      </button>
      <div className="flex-1 min-w-0 flex items-center justify-center gap-1.5">
        <span className="text-accent text-[0.8125rem] leading-none shrink-0 select-none font-mono">✻</span>
        <span className="text-[0.8125rem] font-display font-semibold text-ink tracking-tight truncate">{title}</span>
      </div>
      <button onClick={onNew} className="btn-glass p-2 shrink-0" title="新建会话">
        <SquarePen size={18} className="text-ink-muted" />
      </button>
    </header>
  );
}

// M3(Q9): 非聚焦会话完成回复的悬浮提醒。固定在顶部标题栏下方,10s 自动消失
// (W2:用户反馈 5s 偏短);点击跳转:会话已在某个分屏窗格 → 聚焦该窗格;
// 否则替换当前聚焦窗格的会话。
function CompletionToasts() {
  const toasts = useStore((s) => s.completionToasts);
  const removeToast = useStore((s) => s.removeCompletionToast);
  // P1-4:每条 toast 独立计时。原实现把所有 toast 的 timer 放一个数组,toasts 数组一变
  // (新 toast push/旧的 remove → 新引用)effect 重跑、cleanup clearTimeout 全部 → 旧 toast
  // 计时从 0 重来,持续有新通知时旧的永不自动消失。改为 ref 记每条 timer,只给新出现的起
  // 计时,不动已存在的;被移除的清掉残留;卸载时全清。
  const timersRef = useRef({});
  useEffect(() => {
    const ids = new Set(toasts.map((t) => String(t.id)));
    toasts.forEach((t) => {
      if (!timersRef.current[t.id]) {
        timersRef.current[t.id] = setTimeout(() => {
          delete timersRef.current[t.id];
          removeToast(t.id);
        }, 10000);
      }
    });
    Object.keys(timersRef.current).forEach((id) => {
      if (!ids.has(id)) { clearTimeout(timersRef.current[id]); delete timersRef.current[id]; }
    });
  }, [toasts, removeToast]);
  useEffect(() => () => { Object.values(timersRef.current).forEach(clearTimeout); }, []);
  if (!toasts.length) return null;
  const jump = (t) => {
    const st = useStore.getState();
    const idx = st.paneSessions.slice(0, st.paneCount).findIndex((p) => p?.sessionId === t.sessionId);
    // r194:点击时按编号取已加载列表里最新的会话对象(浮条带的是推浮条那一刻的,可能只有编号),
    // 找不到才用浮条带的。跳过去后会话面板手里是完整对象,标题与侧栏同口径。
    const target = (t.sessionId && findLoadedSession(st, t.sessionId, t.projectHash || t.session?.projectHash)) || t.session;
    if (idx >= 0) {
      st.setActiveTabIndex(idx);
    } else if (target?.sessionId) {
      // 不在任何窗格:替换当前聚焦窗格的会话
      if (st.activeTabIndex === 0) st.setSelectedSession(target);
      else st.setPaneSession(st.activeTabIndex, target);
    }
    removeToast(t.id);
  };
  return (
    <div className="fixed top-[60px] left-1/2 -translate-x-1/2 z-[10100] flex flex-col gap-2 items-center pointer-events-none">
      {toasts.map((t) => (
        <button key={t.id} onClick={() => jump(t)}
          className="pointer-events-auto glass-popover max-w-[calc(var(--app-w,100vw)-2rem)] w-[440px] rounded-panel shadow-popover px-4 py-2.5 text-left animate-glass-rise hover:ring-2 hover:ring-accent/40 transition-shadow">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-success shrink-0" />
            {/* suffix 可覆盖默认文案(后台代理结束提醒复用同一浮条) */}
            <span className="text-[0.8125rem] font-medium text-ink font-body truncate flex-1">{t.title} · {t.suffix || '回复完成'}</span>
            <X size={12} className="text-ink-faint shrink-0 hover:text-ink" onClick={(e) => { e.stopPropagation(); removeToast(t.id); }} />
          </div>
          {t.summary && <div className="mt-1 text-[0.75rem] text-ink-muted font-body line-clamp-2">{t.summary}</div>}
        </button>
      ))}
    </div>
  );
}

function AttachmentRecoveryNotice() {
  const notice = useStore((s) => s.attachmentRecoveryNotice);
  const dismiss = useStore((s) => s.dismissAttachmentRecoveryNotice);
  if (!notice) return null;
  return (
    <div className="fixed top-[60px] right-4 z-[10100] pointer-events-none max-w-[calc(var(--app-w,100vw)-2rem)]" role="status">
      <div className="pointer-events-auto glass-popover w-[420px] max-w-full rounded-panel shadow-popover px-4 py-2.5 animate-glass-rise ring-1 ring-error/25">
        <div className="flex items-start gap-2">
          <span className="w-2 h-2 mt-1.5 rounded-full bg-error shrink-0" />
          <span className="text-[0.8125rem] leading-relaxed text-ink font-body flex-1">{notice.text}</span>
          <button type="button" onClick={dismiss} className="text-ink-faint shrink-0 hover:text-ink" aria-label="关闭附件恢复提示">
            <X size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}

function WorktreeNoticeBanner() {
  const notice = useStore((s) => s.worktreeNotice);
  const dismiss = useStore((s) => s.dismissWorktreeNotice);
  useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => { dismiss(); }, 8000);
    return () => clearTimeout(t);
  }, [notice, dismiss]);
  if (!notice) return null;
  return (
    <div className="fixed top-[60px] right-4 z-[10100] pointer-events-none max-w-[calc(var(--app-w,100vw)-2rem)]" role="status" aria-live="polite">
      <div className="pointer-events-auto glass-popover w-[420px] max-w-full rounded-panel border cg-tone-warn shadow-popover px-4 py-2.5 animate-glass-rise">
        <div className="flex items-start gap-2">
          <GitBranch size={13} className="mt-0.5 shrink-0" />
          <span className="text-[12px] leading-relaxed font-body flex-1 break-words">{notice.text}</span>
          <button type="button" onClick={dismiss} className="opacity-75 hover:opacity-100 shrink-0" aria-label="关闭 Worktree 提示">
            <X size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}

// r349 M2: 独立 ShortcutsPanel 模态已淘汰，快捷键速查已迁入居中悬浮设置中心「快捷键」页（Cmd/Ctrl+/ 直达）。
// 表 1 兼容路由：原管理类 PANEL_MAP 9 项统一分流至居中悬浮设置中心对应分类。
const SETTINGS_CENTER_PANEL_ROUTES = Object.freeze({
  settings: { tab: null },
  agents: { tab: 'agents' },
  usage: { tab: 'usage' },
  processes: { tab: 'runtime', section: 'set-processes' },
  mcp: { tab: 'mcp' },
  skills: { tab: 'plugins', subTab: 'skills' },
  market: { tab: 'plugins', subTab: 'market' },
  memory: { tab: 'memory', section: 'set-memory' },
  automations: { tab: 'automations', section: 'set-automations' },
});

// r319: 跨分屏共享的按 sessionId 键控本端写入时间戳（上限 200 条），避免多窗格同开或收尾刷新触发外部写入误报
const SESSION_SELF_WRITE_MAX = 200;
const sessionSelfWriteAt = new Map();
function markSessionSelfWrite(sid) {
  if (typeof sid !== 'string' || !sid) return;
  sessionSelfWriteAt.delete(sid);
  sessionSelfWriteAt.set(sid, Date.now());
  if (sessionSelfWriteAt.size > SESSION_SELF_WRITE_MAX) {
    const oldest = sessionSelfWriteAt.keys().next().value;
    if (oldest !== undefined) sessionSelfWriteAt.delete(oldest);
  }
}
function getSessionSelfWriteAt(sid) {
  if (typeof sid !== 'string' || !sid) return 0;
  return sessionSelfWriteAt.get(sid) || 0;
}

function resolveProviderNoticeLabel(provider, providerName = '') {
  const explicit = typeof providerName === 'string' ? providerName.trim() : '';
  if (explicit) return explicit;
  const hint = provider?.providerHint || 'anthropic';
  if (hint === 'anthropic') return 'Anthropic';
  if (hint === 'unknown') {
    try {
      return provider?.baseUrl ? new URL(provider.baseUrl).hostname : '自定义 Provider';
    } catch {
      return '自定义 Provider';
    }
  }
  return hint.charAt(0).toUpperCase() + hint.slice(1);
}

// ─── Main App ──────────────────────────────────────────────────
export default function App() {
  // r196:后台排空(全应用一份,见 utils/backgroundDrain.js)。只管当前没有任何窗格在排空的会话,不读任何窗格状态;
  // 请求经页面自己的 fetch 发出(与窗格同一个 /api/chat),卸载时停下(不改条目,在途的由兜底超时 / 刷新恢复收尾)。
  useEffect(() => {
    const drainer = startBackgroundDrainer({
      subscribe: subscribeAgentsActive,
      fetchFresh: fetchAgentsActiveFresh,
      store: useStore,
      runId: RUN_ID,
      postChat: async (body, { signal } = {}) => {
        if (typeof body?.sessionId === 'string' && body.sessionId) markSessionSelfWrite(body.sessionId);
        const r = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
        let json = null;
        try { json = await r.json(); } catch { /* 不是 JSON:按结果不明处理 */ }
        if (typeof body?.sessionId === 'string' && body.sessionId) markSessionSelfWrite(body.sessionId);
        return { status: r.status, body: json };
      },
      getServerEpoch: () => serverEpochCache || fetchServerEpoch(),
      clearServerEpoch: () => { serverEpochCache = null; },
      persistAttachmentSidecar,
      leaveNotice: leaveSessionNotice,
      onTurnStarted: bgTurnStarted,
      onTurnAccepted: bgTurnAccepted,
      promoteDraftArtifacts,
      // r217(接口 3.2、3.3):后台发出时带回退点启动即退出(500 带 rewindCleared),条目已转复核、不重发;会话历史已回到回退前的
      // 内容 —— 正显示这个会话的窗格走与 WS 文件变更同一条刷新 + 去重链(SessionDetail 的 cgui:sessions-changed 监听)重新拉取。
      // 没有窗格显示它时什么都不用做:下次打开这个会话时照常拉取历史,排队栏显示复核原因。
      onRewindCleared: (key, { sessionId } = {}) => {
        markSessionSelfWrite(sessionId || key);
        try { window.dispatchEvent(new CustomEvent('cgui:sessions-changed', { detail: { path: `/${sessionId || key}.jsonl`, internal: true } })); } catch { /* 没有 window */ }
      },
    });
    return () => drainer.stop();
  }, []);
  useWebSocket();
  // r319: 汇总所有打开窗格的已落盘 sessionId（非 draft），返回原始字符串避免新引用与无谓重渲染
  const focusedSessionIdsKey = useStore((s) => {
    const count = Math.max(1, Number(s.paneCount) || 1);
    const list = s.paneSessions;
    if (!Array.isArray(list)) return '';
    let key = '';
    for (let i = 0; i < count && i < list.length; i += 1) {
      const p = list[i];
      const sid = p && !p.draft && typeof p.sessionId === 'string' ? p.sessionId.trim() : '';
      if (!sid) continue;
      if (!key) key = sid;
      else if (!`,${key},`.includes(`,${sid},`)) key += `,${sid}`;
    }
    return key;
  });
  useEffect(() => {
    sendSessionFocus(focusedSessionIdsKey ? focusedSessionIdsKey.split(',') : []);
  }, [focusedSessionIdsKey]);
  // r250:原生 Tauri 外壳宿主在应用挂载时就取一次面板凭证(免等首屏 WS 建立;非 Tauri 立即返回空串)。
  useEffect(() => { void loadCuGrantTokenFromTauri(); }, []);
  // 应用重启后恢复所有已绑定真实 session 的附件 sidecar。失败项仍在持久 outbox，
  // SessionDetail 挂载和后续发送还会按 session 重试。
  useEffect(() => { void retryAttachmentSidecars(); }, []);
  // R20:官方价目在应用起来后先取一次(失败不影响任何功能),用量面板的价格区打开即有。
  // r148 P8:价目不在启动第一批里取,延后到启动闸之后;有界面要显示金额时会更早取(见 ensurePricingCatalog 的调用处)。
  useEffect(() => afterBoot(() => ensurePricingCatalog()), []);
  // r149 S2:启动后把输入历史瘦身一次(幂等)。存量里每个会话键都躺着旧全局 100 条的副本,合起来能占掉
  // 本地存储的九成;剔掉副本不丢任何历史(上键仍从旧全局键翻得出)。放在启动闸之后,不在首屏关键路径上。
  // r150 J2:只在这份本地存储没瘦过身时跑(slimInputHistoryOnce 用一个标记键记着),不再每次启动都跑 ——
  // 每次都剔的话,用户在会话里重发过、又恰好在旧全局里的那一条,重启后会从第 1 位掉到后面。
  // 存储写满时腾空间那条路(freeInputHistoryAndRetry)仍然无条件瘦身。
  useEffect(() => afterBoot(() => { slimInputHistoryOnce(localStorage); }), []);
  // R4-b:记下"官方 provider 当前是怎么计费的"(OAuth 订阅 / API key 按量)。历史消息里
  // 没有当时的鉴权方式,拿此刻的顶替会让切一次 provider 就把订阅期的 Claude 消息按 API
  // 单价重算(判官实测 ¥4,690 → ¥498,876)。这里是全局唯一观察点,跟随 store 的刷新节奏。
  const _provForBilling = useStore((s) => s.currentProvider);
  useEffect(() => { observeOfficialBilling(_provForBilling); }, [_provForBilling]);
  // #12 后台任务全局活性探测(判官打回修复):bgTasks 的 status 只有创建时的 'running'
  // (自然结束无退出码事件;监控卡的 phase 是组件本地态、面板关了就没人测)→ 任务清单
  // 转圈据 status 判会永转。这里全局唯一轮询:对非终态任务每 5s 查 output 文件 size,
  // 连续 6 轮(≈30s)无增长标 livePhase:'idle'(≈不再工作,不谎称完成),有增长标 'running'。
  // ChatInput 的 bgWorking 据 livePhase 判;无任务时零请求。
  useEffect(() => {
    const sizes = {}; // taskId -> { size, stale }
    const id = setInterval(async () => {
      const st = useStore.getState();
      const live = Object.values(st.bgTasks || {}).filter(
        (t) => t && t.outputPath && !['done', 'failed', 'killed', 'stopped', 'error'].includes(t.status),
      );
      for (const t of live) {
        try {
          const prev = sizes[t.id] || { size: 0, stale: 0 };
          const r = await fetch(`/api/bgtask/output?path=${encodeURIComponent(t.outputPath)}&offset=${prev.size}`);
          const d = await r.json();
          if (!d.exists) continue; // 文件未落盘/被清,不妄判
          if (d.size > prev.size) {
            sizes[t.id] = { size: d.size, stale: 0 };
            if (t.livePhase !== 'running') st.upsertBgTask(t.id, { livePhase: 'running' });
          } else {
            const stale = prev.stale + 1;
            sizes[t.id] = { size: prev.size, stale };
            if (stale >= 6 && t.livePhase !== 'idle') st.upsertBgTask(t.id, { livePhase: 'idle' });
          }
        } catch { /* 网络瞬断,下轮再试 */ }
      }
    }, 5000);
    return () => clearInterval(id);
  }, []);
  // r148 P1:只订阅用到的四个字段(原来是整库订阅:store 任何写入都重渲染根组件 → 侧栏 → 所有窗格)。
  const sidebarCollapsed = useStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const selectedProject = useStore((s) => s.selectedProject);
  const appChatWorkspaceValue = useMemo(
    () => ({ workspaceRoot: selectedProject && selectedProject.exists !== false ? (selectedProject.path || '') : '', baseDir: '' }),
    [selectedProject],
  );
  const selectedSession = useStore((s) => s.selectedSession);
  // r202/r277:顶栏选择器(Provider/远程)只作用于聚焦窗格的会话,聚焦窗格为空时取 null,不退回 selectedSession。
  // 模型/权限/思考强度均已迁入每个会话窗格与首页输入框工具行内(首页模型绑 HOME_DRAFT_KEY)。
  const headerPane = useStore((s) => (s.paneSessions && s.paneSessions[s.activeTabIndex || 0]) || null);
  // r194:顶栏会话名按编号取已加载列表里最新的那一项解析(与侧栏同口径;headerPane 可能只有编号或是旧快照)。
  // 选择器返回字符串,改名、自动标题生成、列表刷新后都跟着变(U6:顶栏也要跟随 AI 自动标题)。
  const headerPaneTitle = useStore((s) => (headerPane ? resolveLatestSessionTitle(s, headerPane) : ''));
  // r349 M2: 居中悬浮设置中心单一事实源（桌面 1020×680 居中，移动端全屏）
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [settingsModalTab, setSettingsModalTab] = useState(null);
  const [settingsModalSubTab, setSettingsModalSubTab] = useState(null);
  const [settingsProviderEditId, setSettingsProviderEditId] = useState(null);
  const settingsModalOpenRef = useRef(false);
  settingsModalOpenRef.current = settingsModalOpen;
  const settingsModalTabRef = useRef(null);
  settingsModalTabRef.current = settingsModalTab;

  const openSettingsCenter = useCallback((tab = null, { subTab = null, section = null, editId = null, toggle = false } = {}) => {
    const resolvedTab = tab !== null && tab !== undefined ? normalizeSettingsTab(tab) : null;
    if (toggle && settingsModalOpenRef.current && (!resolvedTab || settingsModalTabRef.current === resolvedTab)) {
      setSettingsModalOpen(false);
      setSettingsProviderEditId(null);
      return;
    }
    if (resolvedTab) setSettingsModalTab(resolvedTab);
    setSettingsModalSubTab(subTab || null);
    setSettingsProviderEditId(editId || null);
    setSettingsModalOpen(true);
    if (section || resolvedTab) {
      window.__cguiSettingsJump = section && !resolvedTab ? section : { section, tab: resolvedTab || undefined };
      window.dispatchEvent(new CustomEvent('cgui:settings-jump', { detail: { section, tab: resolvedTab || undefined } }));
    }
  }, []);

  const lastCanvasPanelRef = useRef('files');
  const [rightPanel, setRightPanelRaw] = useState(() => {
    try {
      const stored = localStorage.getItem('cgui-active-right-panel');
      if (!stored) return null;
      const norm = normalizePanelId(stored);
      if (norm === 'monitor' || Object.hasOwn(SETTINGS_CENTER_PANEL_ROUTES, norm)) {
        try { localStorage.removeItem('cgui-active-right-panel'); } catch { /* ignore */ }
        return null;
      }
      if (Object.prototype.hasOwnProperty.call(PANEL_MAP, norm)) {
        if (norm !== stored) {
          try { localStorage.setItem('cgui-active-right-panel', norm); } catch { /* ignore */ }
        }
        lastCanvasPanelRef.current = norm;
        return norm;
      }
      return null;
    } catch {
      return null;
    }
  });
  const rightPanelRef = useRef(rightPanel);
  const closingRightPanelRef = useRef(false);
  // r331/r338: 统一右侧面板关闭入口。所有令 rightPanel 归 null 的路径（关闭钮、侧栏二次 toggle、快捷键二次关闭、
  // cgui:open-panel 关闭、Esc 关面板）均经此确认：若浏览器（本地直连或外网画布任一模式）存在未填评论，先经 confirmDialog 确认，
  // 确认后清空并按所持 sessionId 销毁本地预览代理再关闭；取消则留驻不关不清空。
  const requestCloseRightPanel = useCallback(async () => {
    if (closingRightPanelRef.current) return;
    if (hasAnyPendingBrowserAnnotations()) {
      closingRightPanelRef.current = true;
      let ok = false;
      try {
        ok = await confirmDialog('浏览器中仍有未填入输入框的评论，关闭右侧面板将清空这些评论并释放本地预览代理。确认关闭？', {
          danger: true,
          confirmText: '清空并关闭',
        });
      } finally {
        closingRightPanelRef.current = false;
      }
      if (!ok) return;
    }
    clearPendingBrowserOpenQueue();
    setManagedCanvasPendingAnnotationsCount(0);
    if (hasActivePreviewSession() || hasPendingPreviewAnnotations()) {
      void destroyActivePreviewSession();
    }
    rightPanelRef.current = null;
    setRightPanelRaw(null);
  }, []);
  const setRightPanel = useCallback((next) => {
    const rawTarget = typeof next === 'function' ? next(rightPanelRef.current) : next;
    const target = typeof rawTarget === 'string' ? normalizePanelId(rawTarget) : rawTarget;
    if (target === 'monitor') {
      window.dispatchEvent(new CustomEvent('cgui:toggle-session-monitor'));
      return;
    }
    if (typeof target === 'string' && Object.hasOwn(SETTINGS_CENTER_PANEL_ROUTES, target)) {
      const route = SETTINGS_CENTER_PANEL_ROUTES[target];
      openSettingsCenter(route.tab, {
        subTab: route.subTab || null,
        section: route.section || null,
        toggle: target === 'settings',
      });
      return;
    }
    if (target === null && rightPanelRef.current !== null) {
      void requestCloseRightPanel();
      return;
    }
    rightPanelRef.current = target;
    if (typeof target === 'string') lastCanvasPanelRef.current = target;
    // r303: 任何路径切至 artifacts 面板时一律关闭任何已打开的 ArtifactDock（含 coexist=true），杜绝双预览并排。
    if (target === 'artifacts') {
      useStore.getState().closeArtifactDock();
    }
    setRightPanelRaw(target);
  }, [requestCloseRightPanel, openSettingsCenter]);
  const [tourOpen, setTourOpen] = useState(false); // CK-3 使用指引浮层
  const [tourModal, setTourModal] = useState(true); // 自动弹出=非模态(不拦截顶栏),手动打开=模态
  // r10-10:切官方但未检测到订阅登录 → 顶栏下横幅(可关)。由切换调用点的
  // notifyOauthMissing 派发 cgui:oauth-missing 驱动;再次切换命中会重新弹出。
  const [oauthMissing, setOauthMissing] = useState(false);
  useEffect(() => {
    const on = () => setOauthMissing(true);
    window.addEventListener('cgui:oauth-missing', on);
    return () => window.removeEventListener('cgui:oauth-missing', on);
  }, []);
  // 代码块 ▶ 运行 & 远程主机 SSH 终端:终端面板未开时先开它
  useEffect(() => {
    const on = () => setRightPanel((cur) => (cur === 'term' ? cur : 'term'));
    window.addEventListener('cgui-run-in-terminal', on);
    window.addEventListener('cgui-open-ssh-terminal', on);
    return () => {
      window.removeEventListener('cgui-run-in-terminal', on);
      window.removeEventListener('cgui-open-ssh-terminal', on);
    };
  }, [setRightPanel]);
  // Auth gate: external clients with a password set must log in first. Loopback
  // (Mac) always reports authed, so this is a no-op locally.
  const [authLocked, setAuthLocked] = useState(false);
  const [authNotice, setAuthNotice] = useState('');
  const [remoteAuthInfo, setRemoteAuthInfo] = useState({ isLocal: true, viaTunnel: false, required: false });
  useEffect(() => {
    fetch('/api/auth-status', { cache: 'no-store' }).then((r) => r.json())
      .then((d) => {
        const info = { isLocal: d.isLocal !== false, viaTunnel: Boolean(d.viaTunnel), required: Boolean(d.required), accessProfile: d.accessProfile || null };
        window.__cguiRemoteAuth = info;
        setRemoteAuthInfo(info);
        useStore.getState().setRemoteAccessProfile(info.accessProfile);
        setAuthLocked(!!(d.required && !d.authed));
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    const onRevoked = () => {
      useStore.getState().setRemoteAccessProfile(null);
      setAuthNotice('当前远程会话已被关闭、踢下线或已过期，请重新输入访问密码登录。');
      setAuthLocked(true);
    };
    const onLogout = () => {
      useStore.getState().setRemoteAccessProfile(null);
      setAuthNotice('已退出登录，请重新输入访问密码进入。');
      setAuthLocked(true);
    };
    window.addEventListener('cgui:session-revoked', onRevoked);
    window.addEventListener('cgui:remote-logout', onLogout);
    return () => {
      window.removeEventListener('cgui:session-revoked', onRevoked);
      window.removeEventListener('cgui:remote-logout', onLogout);
    };
  }, []);

  // CK-6: Cmd/Ctrl+N 在「当前聚焦窗格的会话所属项目」下新建草稿会话(Mac+Win 通用)。
  // 复用 startNew 的草稿逻辑;写 activeTabIndex 对应窗格,不打扰分屏里其它窗格。
  // 没有项目上下文(还停在项目列表)就不动。
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'n' || e.key === 'N')) {
        const st = useStore.getState();
        const idx = st.activeTabIndex || 0;
        const sel = (st.paneSessions && st.paneSessions[idx]) || st.selectedSession;
        const proj = st.selectedProject || (sel?.projectHash ? { hash: sel.projectHash, path: sel.projectPath } : null);
        if (!proj) return; // 没有项目 → 交给浏览器默认(本地无害)
        e.preventDefault();
        // r13-p2-8:Cmd+N 同样进 Home(与侧栏「+」/新会话按钮一致口径)。
        st.clearPermissionModeOverride(HOME_DRAFT_KEY);
        if (st.selectedProject?.hash !== proj.hash && proj.path) st.setSelectedProject(proj);
        st.setPaneSession(idx, null);
        st.setPaneMessages(idx, []);
        window.dispatchEvent(new CustomEvent('cgui:exit-panel-expand'));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // F1: 全局截图热键。Rust 侧注册系统快捷键(默认 CmdOrCtrl+Shift+2)→ emit
  // 'cgui:screenshot-hotkey'。这里在 App 顶层单点监听:确定当前活动窗格 → 调 /api/screenshot →
  // 成功后复用 composer-fill(append 模式)把图塞进活动窗格输入框。取消静默,失败给提示。
  const [shotStatus, setShotStatus] = useState(null); // {kind:'busy'|'done'|'error', text}
  const shotBusyRef = useRef(false);
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten = null;
    let toastTimer = null;
    const showStatus = (kind, text, ttl) => {
      setShotStatus({ kind, text });
      if (toastTimer) clearTimeout(toastTimer);
      if (ttl) toastTimer = setTimeout(() => setShotStatus(null), ttl);
    };
    const onHotkey = async () => {
      if (shotBusyRef.current) return; // 防重复触发(截图进行中再按无效)
      shotBusyRef.current = true;
      showStatus('busy', '正在截图，请框选区域或点击窗口…');
      try {
        const r = await fetch('/api/screenshot', { method: 'POST' });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          showStatus('error', d.error || '截图失败', 8000);
          return;
        }
        if (d.canceled) { setShotStatus(null); return; }
        // 目标窗格 = 当前活动窗格,key 与 SessionDetail 的 sessionQueueKey 同构。
        // r203:聚焦窗格为空(新会话首页)时落 HOME_DRAFT_KEY 由首页接收,不再退回 selectedSession(最左一格)。
        const targetKey = focusedComposerKey(useStore.getState());
        const name = String(d.path || 'screenshot.png').split(/[/\\]+/).pop();
        window.dispatchEvent(new CustomEvent('cgui:composer-fill', {
          detail: {
            targetKey,
            appendAttachments: true,
            attachments: [{ kind: 'image', path: d.path, preview: d.preview, name, bytes: d.bytes }],
          },
        }));
        // 截图完成后把 GUI 带回前台展示已入框的图(热键回调不再提前置前——那会盖住目标窗口)。
        // 仅成功路径调;取消(上面已 return)不打扰。
        import('@tauri-apps/api/core').then(({ invoke }) => invoke('focus_main_window')).catch(() => {});
        showStatus('done', '截图已添加到输入框', 2500);
      } catch (err) {
        showStatus('error', '截图失败: ' + (err?.message || err), 8000);
      } finally {
        shotBusyRef.current = false;
      }
    };
    import('@tauri-apps/api/event')
      .then(({ listen }) => listen('cgui:screenshot-hotkey', onHotkey))
      .then((fn) => { unlisten = fn; })
      .catch(() => {});
    return () => {
      if (typeof unlisten === 'function') unlisten();
      if (toastTimer) clearTimeout(toastTimer);
    };
  }, []);

  // 全局快捷键(单实例挂 App 顶层,处理器内 getState() 读活动窗格,避免闭包陈旧):
  //  · Cmd/Ctrl+,       打开/关闭居中悬浮设置中心
  //  · Cmd/Ctrl+/       打开/关闭设置中心「快捷键」页
  //  · Cmd/Ctrl+Shift+C 一键切换纯聊天模式（焦点在 .xterm 内置终端内一律放行给终端复制）
  //  · Ctrl+Tab         分屏窗格轮换(仅 paneCount>1)
  //  · Cmd/Ctrl+↑/↓     当前项目会话列表内切上/下一条
  useEffect(() => {
    const isEditable = isEditableTarget; // 口径统一在 utils/escAction.js
    const onKey = (e) => {
      const meta = e.metaKey || e.ctrlKey;
      if (meta && !e.shiftKey && !e.altKey && e.key === ',') {
        e.preventDefault();
        openSettingsCenter(null, { toggle: true });
        return;
      }
      if (meta && !e.shiftKey && !e.altKey && e.key === '/') {
        e.preventDefault();
        openSettingsCenter('shortcuts', { toggle: true });
        return;
      }
      if (meta && e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'c') {
        if (e.target?.closest?.('.xterm') || document.activeElement?.closest?.('.xterm')) return;
        e.preventDefault();
        const st = useStore.getState();
        st.setChatMode(!st.chatMode);
        return;
      }
      if (meta && !e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'j') {
        e.preventDefault();
        setRightPanel((cur) => (cur ? null : (lastCanvasPanelRef.current || 'files')));
        return;
      }
      if (meta && !e.shiftKey && !e.altKey && e.key === '\\') {
        e.preventDefault();
        const st = useStore.getState();
        st.setPaneCount((st.paneCount || 1) > 1 ? 1 : 2);
        return;
      }
      if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.key === 'Tab') {
        const st = useStore.getState();
        if ((st.paneCount || 1) > 1) {
          e.preventDefault();
          st.setActiveTabIndex(((st.activeTabIndex || 0) + 1) % st.paneCount);
        }
        return;
      }
      if (meta && !e.shiftKey && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        if (isEditable(document.activeElement)) return;
        const st = useStore.getState();
        const list = (st.sessions || []).filter((s) => !s.archived && s.sessionId);
        if (!list.length) return;
        const idx = st.activeTabIndex || 0;
        const cur = (st.paneSessions && st.paneSessions[idx]) || st.selectedSession;
        // 当前会话不在列表(draft/别的项目)时:↑ 落到最后一条,↓ 落到第一条。
        let pos = cur?.sessionId ? list.findIndex((s) => s.sessionId === cur.sessionId) : -1;
        pos = e.key === 'ArrowUp'
          ? (pos <= 0 ? list.length - 1 : pos - 1)
          : (pos < 0 || pos >= list.length - 1 ? 0 : pos + 1);
        const target = list[pos];
        if (!target || target.sessionId === cur?.sessionId) return;
        e.preventDefault();
        // 与侧栏 handleSelect 同一加载路径:keyed 写活动窗格 + 按 tab 拉消息。
        st.setPaneSession(idx, target);
        st.fetchMessages(target.sessionId, target.projectHash, { tab: idx });
        return;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openSettingsCenter, setRightPanel]);

  // 面板页(设置/MCP/技能…)开着时 Esc 先关面板,不穿透到会话级「生成中单击即停」。
  // 边界(别回归 0.2.268):吃 Esc 的是【打开的面板页】,面板坞 rail 展开但没开面板页时
  // rightPanel=null → 本 effect 不挂监听,Esc 照常走停止/双击语义。
  // 相位选 document 捕获(不是 window 捕获):浮层(图片灯箱/预览/右键菜单/快捷键录制/
  // Provider 弹窗/速查/主题与分屏下拉/会话更多菜单/上下文徽章/模型选择器/回滚菜单/窗内检索)
  // 都挂在 window 捕获且 stopPropagation,捕获顺序 window → document,故面板内浮层恒先吃到
  // 这一击,面板不会被越级关掉;它们没接的那一击才轮到这里关面板,stopPropagation 再挡住
  // 冒泡阶段 SessionDetail 的停止监听。
  // 例外(R1):权限/计划/越界卡的键盘监听刻意留在 window 冒泡(捕获相位曾引发误 deny 竞争,
  // 见 PermissionPrompt 顶部注释),相位上抢不过本监听 → 只能由本监听主动让行:本 pane 挂着
  // 卡片时这一击归卡片(Esc=拒绝),面板不关。判据复用 SessionDetail 停止监听的同一纯函数
  // escYieldCardId(焦点在输入框/下拉里时卡片自己会跳过键盘 → 那种情况不让行,免得两边都没人接)。
  // rightPanel 是 App 级单值状态(面板无 per-pane 语义),effect 只此一份,无需分屏门控。
  useEffect(() => {
    if (!rightPanel) return;
    // 已为哪张卡让过行。与 SessionDetail 停止监听里的同名变量【各自独立】:两处让行是
    // 两件事(那边让的是"停整轮",这边让的是"关面板"),共享会互相吃掉对方的那一击。
    // 没有这笔账时,遇上不吃 Esc 的卡(AskUserQuestion 选择卡)= 每一击都让行 → 面板永远关不掉。
    let yieldedForId = null;
    const onEsc = (e) => {
      if (isImeKeydown(e)) return; // IME 组字中的 Esc = 取消候选词
      if (e.key !== 'Escape' || e.repeat) return;
      // r52:模型勾选弹窗开着时整块让行 —— 它 portal 在面板外,焦点在它的搜索框时下面的
      // isEditableTarget 分支会把这一击截走(弹窗收不到 = Esc 哑),焦点在按钮上则直接关掉
      // 整个面板(生图面板连同勾选与未保存表单一起没)。同 data-cgui-confirm 的让行手法。
      if (document.querySelector('[data-cgui-modelpick]')) return;
      // R2:焦点在面板内的输入框/文本域/下拉/富文本里时,这一击是"取消本次编辑/退出输入",
      // 不是"关掉整个面板" —— 不守卫的话在设置里改到一半按 Esc,面板连同未保存的编辑一起没了。
      // 判据统一走 escAction.js 的 isEditableTarget。
      // 且【面板内】的这一击必须就地截断:不 stopPropagation 的话它会冒到 window 上的
      // 会话级监听(SessionDetail),生成中一击停整轮、空闲双击清聊天草稿 —— 在设置面板
      // 里打字按个 Esc 把正在跑的回合停了。截断只针对面板容器内的目标:聊天输入框在
      // pane 里,closest 命中不到 [data-cgui-panel],语义原样不动。
      // 面板内没有任何组件用 React onKeyDown 接 Esc(录制快捷键/文件树右键菜单都挂 window
      // 捕获、相位在本监听之前),所以捕获阶段截断不会掐掉面板自己的"取消编辑"。
      // r147 K1 例外:内置终端(xterm)接键盘的也是一个 TEXTAREA,但终端里的 Esc 是给终端程序的
      // (vim 退插入模式、less / fzf 退出),捕获阶段截断它就到不了 xterm。终端目标在这里放行,
      // 由下面的 onTermEscBubble 在冒泡阶段截断 —— 先让 xterm 收到,再挡住会话级监听。
      const _t = e.target;
      if (isEditableTarget(_t)) {
        if (_t.closest?.('[data-cgui-panel]') && !_t.closest('.xterm')) e.stopPropagation();
        return;
      }
      // confirmDialog 挂在 document 冒泡阶段(晚于本监听),不避让会「面板关了、确认框还在」。
      if (document.querySelector('[data-cgui-confirm]')) return;
      const _st = useStore.getState();
      const _yieldId = escYieldCardId({
        targetTag: e.target, // 传元素本身:只给 tagName 时 contentEditable 永远测不到(富文本焦点+卡片=哑键)
        pendingList: _st.pendingPermissions,
        psid: (_st.paneSessions && _st.paneSessions[_st.activeTabIndex || 0])?.sessionId || null,
        yieldedForId,
      });
      if (_yieldId) { yieldedForId = _yieldId; return; } // 让给权限/计划卡,面板不关
      e.stopPropagation();
      setRightPanel(null);
    };
    // r147 K1:终端里的 Esc 在目标阶段已经交给 xterm(它处理完通常自己会 stopPropagation),
    // 这里在 document 冒泡阶段再兜一层:不管 xterm 截没截,都不让它冒到 window 上的会话级
    // 停止监听(生成中一击停整轮)。document 冒泡早于 window 冒泡,所以挡得住。
    const onTermEscBubble = (e) => {
      if (e.key !== 'Escape') return;
      if (e.target?.closest?.('[data-cgui-panel] .xterm')) e.stopPropagation();
    };
    document.addEventListener('keydown', onEsc, true);
    document.addEventListener('keydown', onTermEscBubble);
    return () => {
      document.removeEventListener('keydown', onEsc, true);
      document.removeEventListener('keydown', onTermEscBubble);
    };
  }, [rightPanel, setRightPanel]);

  // r349 M2: 顶栏 Provider 切换底部「管理 Provider」与行内编辑统一路由至居中设置中心「Provider」页
  useEffect(() => {
    const onOpenMgr = (e) => {
      openSettingsCenter('provider', { editId: e?.detail?.editId || null });
    };
    window.addEventListener('cgui:open-provider-manager', onOpenMgr);
    return () => window.removeEventListener('cgui:open-provider-manager', onOpenMgr);
  }, [openSettingsCenter]);

  // r349 M2: 设置「关于」页等处唤起使用指引
  useEffect(() => {
    const onOpenTour = () => {
      setSettingsModalOpen(false);
      setTourModal(true);
      setTourOpen(true);
    };
    window.addEventListener('cgui:open-guide-tour', onOpenTour);
    return () => window.removeEventListener('cgui:open-guide-tour', onOpenTour);
  }, []);

  // r338 + r339: 统一经模块顶层加载期预注册的唯一 cgui:open-in-browser 代理监听器消费
  // （恒早于一切组件 useEffect，彻底消除同批挂载事件注册序竞态），并统一经 browserOpenQueue 路由至唯一「浏览器」面板。
  const appOpenInBrowserHandlerRef = useRef(null);
  appOpenInBrowserHandlerRef.current = (ev) => {
    if (isBrowserOpenHandled(ev)) return;
    const detail = ev?.detail && typeof ev.detail === 'object' ? ev.detail : {};
    const st = useStore.getState();
    if (st.artifactDock && !st.artifactDock.coexist) {
      st.closeArtifactDock();
    }
    // 非本机远程访问：优雅提示仅限电脑本机使用，绝不拉起浏览器或发起后端请求
    if (!isLocalBrowserClient()) {
      setPendingBrowserErrorBanner('内置浏览器仅限电脑本机回环访问，当前远程模式不可使用');
      setRightPanel('browser');
      return;
    }
    const rawMode = detail.mode === undefined ? 'auto' : detail.mode;
    if (!isValidOpenBrowserMode(rawMode)) {
      setPendingBrowserErrorBanner(`不支持的浏览器打开模式 (${String(rawMode)})，已拒绝导航`);
      setRightPanel('browser');
      return;
    }
    const route = classifyBrowserUrl(detail.url, { mode: rawMode, allowAboutBlank: false });
    if (!route.ok) {
      setPendingBrowserErrorBanner(route.error);
      setRightPanel('browser');
      return;
    }
    enqueueBrowserOpenRequest({
      url: route.normalizedUrl,
      mode: rawMode,
      newTab: detail.newTab !== false,
      source: typeof detail.source === 'string' ? detail.source : '',
      localFileSession: detail.localFileSession && typeof detail.localFileSession === 'object' ? detail.localFileSession : null,
    });
    setRightPanel('browser');
  };
  useEffect(() => {
    activeAppOpenInBrowserHandler = (ev) => appOpenInBrowserHandlerRef.current?.(ev);
    return () => { activeAppOpenInBrowserHandler = null; };
  }, []);

  // r16-2 / r303 / r338: 任意组件经此事件打开/切换/关闭右侧面板，兼容 detail.id 与 detail.panel 与历史 preview→browser，支持 forceOpen / toggle / close。
  useEffect(() => {
    const onOpenPanel = (e) => {
      const detail = e?.detail || {};
      const rawId = detail.id !== undefined ? detail.id : detail.panel;
      if (rawId === null || detail.close === true) {
        setRightPanel(null);
        return;
      }
      const id = normalizePanelId(rawId);
      if (!id) return;
      if (id === 'monitor') {
        window.dispatchEvent(new CustomEvent('cgui:toggle-session-monitor'));
        return;
      }
      if (Object.hasOwn(SETTINGS_CENTER_PANEL_ROUTES, id)) {
        const route = SETTINGS_CENTER_PANEL_ROUTES[id];
        openSettingsCenter(route.tab, {
          subTab: route.subTab || null,
          section: route.section || null,
          toggle: Boolean(detail.toggle && !detail.forceOpen),
        });
        return;
      }
      if (!Object.hasOwn(PANEL_MAP, id)) return;
      if (detail.toggle && !detail.forceOpen) {
        setRightPanel((cur) => {
          const hasDock = Boolean(useStore.getState().artifactDock);
          if (cur === id && !hasDock) return null;
          return id;
        });
        return;
      }
      setRightPanel(id);
    };
    const onOpenAutomationSession = (e) => {
      const run = e?.detail?.run;
      if (run) openAutomationSession(run);
    };
    window.addEventListener('cgui:open-panel', onOpenPanel);
    window.addEventListener('cgui:open-automation-session', onOpenAutomationSession);
    return () => {
      window.removeEventListener('cgui:open-panel', onOpenPanel);
      window.removeEventListener('cgui:open-automation-session', onOpenAutomationSession);
    };
  }, [setRightPanel, openSettingsCenter]);

  // P1.4 / r325b / r349 M2: 任意组件经此事件打开居中设置中心并定位到指定分组；
  // 若指向 gui-update / cc-update，统一转发至左下角「软件更新」毛玻璃浮层（单入口不重复）。
  useEffect(() => {
    const onOpenSettings = (e) => {
      const section = e?.detail?.section;
      const tab = e?.detail?.tab;
      if (section === 'gui-update' || section === 'cc-update') {
        window.__cguiPendingUpdatePopoverFocus = section;
        window.dispatchEvent(new CustomEvent('cgui:open-update-popover', { detail: { focus: section } }));
        return;
      }
      openSettingsCenter(tab || null, { section: section || null });
    };
    window.addEventListener('cgui:open-settings', onOpenSettings);
    return () => window.removeEventListener('cgui:open-settings', onOpenSettings);
  }, [openSettingsCenter]);

  // P2.6 导引兜底:composer 系步骤进入时若活跃窗格无会话,自动建 draft(不落盘、无副作用),
  // 让 composer/模式/模型/力度/⋮ 锚点进 DOM。无项目态不建 —— 这些步骤保持自动跳过,
  // 导引末步文案引导"添加项目后重看"。复用 Cmd+N 的草稿逻辑,只写活跃窗格 keyed slot。
  useEffect(() => {
    const onEnsureDraft = () => {
      const st = useStore.getState();
      const idx = st.activeTabIndex || 0;
      const cur = (st.paneSessions && st.paneSessions[idx]) || st.selectedSession;
      if (cur) return; // 已有会话/draft,composer 已在
      const proj = st.selectedProject;
      if (!proj) return;
      st.setPaneSession(idx, { draft: true, draftId: newDraftId(), sessionId: null, projectHash: proj.hash, projectPath: proj.path, firstPrompt: '新会话' });
      st.setPaneMessages(idx, []);
    };
    window.addEventListener('cgui:tour-ensure-draft', onEnsureDraft);
    return () => window.removeEventListener('cgui:tour-ensure-draft', onEnsureDraft);
  }, []);

  // r349 §3.1: Cmd/Ctrl+1..9 快捷键直达（移除易与浏览器缩放冲突的 Cmd/Ctrl+0）：
  // 1 文件 · 2 终端 · 3 审查 · 4 向上会话监控抽屉 · 5 自定义 Agent · 6 用量 · 7 环境与进程 · 8 MCP · 9 插件与技能
  useEffect(() => {
    const digitRoutes = {
      '1': { kind: 'panel', id: 'files' },
      '2': { kind: 'panel', id: 'term' },
      '3': { kind: 'panel', id: 'changes' },
      '4': { kind: 'monitor' },
      '5': { kind: 'settings', tab: 'agents' },
      '6': { kind: 'settings', tab: 'usage' },
      '7': { kind: 'settings', tab: 'runtime', section: 'set-processes' },
      '8': { kind: 'settings', tab: 'mcp' },
      '9': { kind: 'settings', tab: 'plugins', subTab: 'skills' },
    };
    const onKey = (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      if (e.repeat) return;
      if (!/^[1-9]$/.test(e.key)) return;
      const route = digitRoutes[e.key];
      if (!route) return;
      e.preventDefault();
      if (route.kind === 'monitor') {
        window.dispatchEvent(new CustomEvent('cgui:toggle-session-monitor'));
      } else if (route.kind === 'settings') {
        openSettingsCenter(route.tab, { subTab: route.subTab || null, section: route.section || null });
      } else {
        setRightPanel((cur) => (cur === route.id ? null : route.id));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openSettingsCenter, setRightPanel]);

  // P2.2(T2):内置 6 个 agent 首启静默安装一次(复用现有 install 端点,skip 不覆盖
  // 用户同名文件)。marker 只跑一次;失败静默、不置 marker,下次启动再试;不阻断任何发送。
  // 防"用户删过 agent 又被装回":仅当内置 agent 一个都没装时才安装;已装过任意一个
  // 视为用户已接管,直接记 marker 不再打扰。
  useEffect(() => {
    try { if (localStorage.getItem('cgui-builtin-agents-installed') === '1') return; } catch {}
    (async () => {
      try {
        const d = await (await fetch('/api/agents/builtin')).json();
        const list = Array.isArray(d?.agents) ? d.agents : [];
        if (!list.length) return; // 接口异常/无预设:静默,下次再试
        if (!list.some((a) => a.installed)) {
          const r = await fetch('/api/agents/builtin/install', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });
          if (!r.ok) return; // 失败静默(磁盘/权限),下次启动再试
        }
        try { localStorage.setItem('cgui-builtin-agents-installed', '1'); } catch {}
      } catch { /* 静默,下次启动再试 */ }
    })();
  }, []);

  // Bug #11:首次启动检测 claude CLI;没装就弹模态按系统给安装指引(给小白用户)。
  // dismissed 仅本次会话生效 — 跳过后下次启动还会再问,不本地永存(用户可能装了又卸)。
  const [cliInstalled, setCliInstalled] = useState(true);  // 乐观:有就当装了,errored 才显示
  // 用户点"跳过"后写 localStorage 永久 dismiss(下次启动也不弹)。
  // 但 server 检测到装了的话仍自动隐藏,无需用户操心(installed=true 优先)。
  const [cliCheckDismissed, setCliCheckDismissed] = useState(() => {
    try { return localStorage.getItem('cgui-cli-check-dismissed') === '1'; } catch { return false; }
  });
  const checkCli = useCallback(async () => {
    try {
      const r = await fetch('/api/cli-check');
      const d = await r.json();
      setCliInstalled(!!d.installed);
      // 检测到装了 → 同步清除 dismiss flag(用户之前可能误跳过,现在装好了)
      if (d.installed) {
        try { localStorage.removeItem('cgui-cli-check-dismissed'); } catch {}
        setCliCheckDismissed(false);
      }
    } catch { /* server 自己挂了就不弹,免得让用户更晕 */ }
  }, []);
  useEffect(() => { checkCli(); }, [checkCli]);
  const dismissCliCheck = useCallback(() => {
    try { localStorage.setItem('cgui-cli-check-dismissed', '1'); } catch {}
    setCliCheckDismissed(true);
  }, []);

  // r327: 首启两步开箱向导与免 VPN 一键安装 CLI（接管首启模态，单层互斥不叠压）
  const onboardingOpen = useOnboardingStore((s) => s.wizardOpen);
  const onboardingStatusLoaded = useOnboardingStore((s) => s.statusLoaded);
  const onboardingStatus = useOnboardingStore((s) => s.onboardingStatus);
  const onboardingBgNotice = useOnboardingStore((s) => s.bgNotice);
  const openOnboardingManual = useOnboardingStore((s) => s.openWizardManual);
  const onboardingHandledEnv = !onboardingStatusLoaded || onboardingStatus !== null || onboardingOpen;
  useEffect(() => {
    void useOnboardingStore.getState().loadOnboardingStatus({ autoOpen: true });
    const onCliChanged = () => { checkCli(); };
    window.addEventListener('cgui:cli-status-changed', onCliChanged);
    return () => window.removeEventListener('cgui:cli-status-changed', onCliChanged);
  }, [checkCli]);

  // L2: macOS 首次启动权限引导。本机 dismissed flag 落盘到 ~/.claude-gui/(避免 localStorage 跨壳不一致)。
  const [needsFDA, setNeedsFDA] = useState(false);
  const [fdaDismissed, setFdaDismissed] = useState(false);
  useEffect(() => {
    (async () => {
      try {
        // FDA 引导只对 Tauri 打包 app 有意义(文案即"给 /Applications/cc-gui.app 授权",
        // TCC 按 bundle ID);浏览器访问 node server 的场景弹它纯属误弹,还会用全屏遮罩
        // 挡住顶栏入口 —— 只在 Tauri 环境检测/弹出。
        if (!isTauri()) return;
        const [s, d] = await Promise.all([
          fetch('/api/system/permission-status').then((r) => r.json()),
          fetch('/api/system/permission-guide-dismissed').then((r) => r.json()),
        ]);
        setNeedsFDA(!!s.needsFullDiskAccess);
        setFdaDismissed(!!d.dismissed);
      } catch {}
    })();
  }, []);
  const dismissFDA = useCallback(async () => {
    setFdaDismissed(true);
    try { await fetch('/api/system/permission-guide-dismissed', { method: 'POST' }); } catch {}
  }, []);
  const openFDASettings = useCallback(async () => {
    try { await fetch('/api/system/open-fda-settings', { method: 'POST' }); } catch {}
    dismissFDA();
  }, [dismissFDA]);

  // 每次打开 GUI 检查 GUI + Claude Code 是否有新版,有则顶部弹横幅(本次会话可关闭)。
  // 不固定时间——只在启动时查一次。详细更新操作在 设置 → 概览。
  const [updateNotice, setUpdateNotice] = useState(null); // { gui?: ver, cc?: ver }
  // CJ-2:弹窗"稍后"只关弹窗、不清 updateNotice —— 顶栏「更新」按钮据此长期提醒(没点更新就一直在)。
  const [updateModalDismissed, setUpdateModalDismissed] = useState(false);
  // r325b: 统一跳转左下角「软件更新」毛玻璃浮层并聚焦 gui-update / cc-update 对应卡片。
  const jumpToUpdate = useCallback((section) => {
    setUpdateModalDismissed(true);
    const focus = section === 'cc-update' ? 'cc-update' : 'gui-update';
    window.__cguiPendingUpdatePopoverFocus = focus;
    window.dispatchEvent(new CustomEvent('cgui:open-update-popover', { detail: { focus } }));
  }, []);
  useEffect(() => {
    // 原实现只在启动查一次且只置不清 → 用户随后把 CLI/GUI 更到最新,红色「更新」按钮
    // 仍常亮到重启(用户报告)。改为可重跑 + 无更新即清:启动 / 每 30 分钟 / 窗口重获
    // 焦点(限 5 分钟一次,覆盖"在终端更完 CLI 切回来")/ 设置页更新完成事件,都重查。
    let lastRun = 0;
    let pendingAfterResize = null;
    const checkUpdates = async (force = false) => {
      // 面板拖拽期间延后至松手（cgui:resize-end）再触发更新检查，避免底栏更新按钮在 120fps 拖行窗口内重渲染抖动。
      if (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-cgui-resizing')) {
        pendingAfterResize = Boolean(pendingAfterResize || force);
        return;
      }
      const now = Date.now();
      if (!force && now - lastRun < 5 * 60_000) return;
      lastRun = now;
      // r275: 经由 updateStore.checkGuiUpdate / checkCcUpdate 并行发起，
      // 请求在途期间立即置 checking，底栏版本号位实时显示「检查中」，返回后自动恢复最新状态。
      await Promise.all([
        checkGuiUpdate(),
        checkCcUpdate({ withInstalls: false }),
      ]);
      const { guiInfo, ccInfo } = useUpdateStore.getState();
      const n = {};
      if (guiInfo?.hasUpdate && !guiInfo.localBuild) n.gui = guiInfo.latestVersion;
      if (ccInfo?.hasUpdate) n.cc = ccInfo.latestVersion;
      setUpdateNotice((n.gui || n.cc) ? n : null);
    };
    const onResizeEndFlush = () => {
      if (pendingAfterResize === null) return;
      const forceFlag = pendingAfterResize;
      pendingAfterResize = null;
      void checkUpdates(forceFlag);
    };
    // r148 P8:启动时的这一次延后到启动闸之后(两个接口都要问外网,不必和首屏请求挤在第一批)。
    // 闸开之前的窗口聚焦事件不抢跑(闸一开这里就会查)。
    // r252:启动后同步对账后台 CLI 更新任务，页面刷新/重开时右下角自动续看进度。
    const cancelBootCheck = afterBoot(() => { checkUpdates(true); reconcileCcUpdate(); });
    const timer = setInterval(() => checkUpdates(true), 30 * 60_000);
    const onFocus = () => { if (bootSettled()) checkUpdates(false); };
    const onRecheck = () => checkUpdates(true);
    const onDismissModal = () => setUpdateModalDismissed(true);
    window.addEventListener('focus', onFocus);
    window.addEventListener('cgui:recheck-updates', onRecheck);
    window.addEventListener('cgui:dismiss-update-modal', onDismissModal);
    window.addEventListener('cgui:resize-end', onResizeEndFlush);
    return () => {
      cancelBootCheck();
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('cgui:recheck-updates', onRecheck);
      window.removeEventListener('cgui:dismiss-update-modal', onDismissModal);
      window.removeEventListener('cgui:resize-end', onResizeEndFlush);
    };
  }, []);

  // r17-2:装完新版打开 GUI → 弹「更新说明」。内容全程离线(CHANGELOG.md 构建期切成
  // bundle 内的 JSON,这里本地 import),不问 GitHub Release API。
  const [releaseNotes, setReleaseNotes] = useState(null);        // 预加载好的当前版正文
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    let idleId = 0;
    let fallbackTimer = 0;
    const ver = typeof __BUILD_VERSION__ === 'string' ? __BUILD_VERSION__ : '';
    (async () => {
      // 「已读版本」读服务端 prefs.json(不用 localStorage:绑 WebView 数据目录会丢)。
      let lastSeen = null;
      try { lastSeen = await fetchLastSeen(); } catch { return; }
      if (!alive || !shouldShowReleaseNotes(ver, lastSeen) || !hasReleaseNotes(ver)) return;
      let data = null;
      try { data = await loadVersionNotes(ver); } catch { return; }
      if (!alive) return;
      // 内容备好就标记已读,不等关窗:弹窗中途卡死或用户强杀进程,下次启动不该重弹。
      try { await markSeen(ver); } catch { /* 标记失败最多下次再弹一次,不该拦住展示 */ }
      if (!alive) return;
      setReleaseNotes(data);
      // 不用固定 setTimeout 决定何时弹:等首屏渲染完(浏览器空闲)再弹,3s 兜底。
      const show = () => { if (alive) setReleaseNotesOpen(true); };
      if (typeof requestIdleCallback === 'function') idleId = requestIdleCallback(show, { timeout: 3000 });
      else fallbackTimer = setTimeout(show, 800);
    })();
    return () => {
      alive = false;
      if (idleId && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId);
      if (fallbackTimer) clearTimeout(fallbackTimer);
    };
  }, []);
  // 手动入口:设置 → 通用 → GUI 版本与更新 的「更新说明」。不受"同版本只弹一次"限制。
  useEffect(() => {
    const onOpen = () => setReleaseNotesOpen(true);
    window.addEventListener('cgui:open-release-notes', onOpen);
    return () => window.removeEventListener('cgui:open-release-notes', onOpen);
  }, []);

  // Q1: bundle↔server 版本握手。__BUILD_VERSION__ 由 vite 烤进 bundle;server 版本
  // 走 /api/health(no-store,永远新鲜)。不一致说明本页面是旧 bundle(WebView 缓存/
  // 代理/打包塞了旧 dist),先带 ?v= 强制换缓存键重载一次自愈;重载后仍不一致则是
  // dist 本身是旧的(重载救不了),挂红色横幅报警——旧版界面从此不可能"伪装"成新版。
  const [bundleMismatch, setBundleMismatch] = useState(null); // { bundle, server }
  useEffect(() => {
    (async () => {
      try {
        const h = await (await fetch('/api/health')).json();
        if (!h.version || typeof __BUILD_VERSION__ === 'undefined') return;
        if (h.version === __BUILD_VERSION__) {
          sessionStorage.removeItem('cgui-ver-busted');
          return;
        }
        if (sessionStorage.getItem('cgui-ver-busted') !== h.version) {
          sessionStorage.setItem('cgui-ver-busted', h.version);
          // CL-3:重载目标带 ?v=版本 + &t=时间戳。固定的 /?v=X 在 Windows WebView2 上可能被
          // 当成可缓存条目重新端出旧 bundle(用户报"重装后爆红、设置版本却一致");加每次不同的
          // &t= 让它永远 cache-miss、强制取新 index.html(→新 hash 资源)。SPA 不读 query 无副作用。
          window.location.replace('/?v=' + encodeURIComponent(h.version) + '&t=' + Date.now());
          return;
        }
        setBundleMismatch({ bundle: __BUILD_VERSION__, server: h.version });
      } catch {}
    })();
  }, []);

  // 更新完成后的安装包清理:GUI 一键更新把安装包下到 ~/Downloads 并记录路径;
  // 以新版本首次启动时(后端比对版本判定更新已完成)提示删除。同意才删;
  // 选择保留则清除记录,之后不再提示。
  useEffect(() => {
    (async () => {
      try {
        const d = await (await fetch('/api/update-cleanup')).json();
        if (!d?.pending) return;
        const ok = await confirmDialog(
          `更新已完成。是否删除更新时下载的安装包?\n\n${d.name}(${d.sizeMB}MB)\n${d.path}`,
          { danger: true, confirmText: '删除', cancelText: '保留' },
        );
        await fetch(ok ? '/api/update-cleanup/delete' : '/api/update-cleanup/dismiss', { method: 'POST' });
      } catch { /* 查询/删除失败静默,不影响启动 */ }
    })();
  }, []);

  // Pull the shared session-title map so a rename on the phone shows on the Mac
  // (and vice-versa). Live updates arrive via the ws 'custom-titles' broadcast.
  // 审计批A6:ws-reconnected 时重跑 —— 断线期间的 custom/auto-titles、context-1m
  // 广播已永久丢失,重连补拉一次收敛(与权限卡/列表对账同构;hydrate 均幂等)。
  useEffect(() => {
    const hydrate = () => { useStore.getState().hydrateCustomTitles(); useStore.getState().hydrateAutoTitles(); useStore.getState().hydrateContext1m(); useStore.getState().hydrateDisplayName(); useStore.getState().hydrateSidebarView(); useStore.getState().hydrateSideBranches(); };
    hydrate();
    window.addEventListener('cgui:ws-reconnected', hydrate);
    return () => window.removeEventListener('cgui:ws-reconnected', hydrate);
  }, []);

  // R13:serverEpoch 是"当前服务实例"的身份,进程重启必变,而重启必然断开 WS —— 重连即重取,
  // 免得重启后的下一次发送被 409 TURN_SERVER_CHANGED 打回(启动那一份在这里顺带取)。
  useEffect(() => {
    fetchServerEpoch();
    const onReconn = () => { serverEpochCache = null; fetchServerEpoch(); };
    window.addEventListener('cgui:ws-reconnected', onReconn);
    return () => window.removeEventListener('cgui:ws-reconnected', onReconn);
  }, []);

  // r11-③:皮肤启动对账(main.jsx 已同步重放缓存防 FOUC;此处拉 GET /api/skins 校对:
  // id 失效静默清、manifest 有变以服务端为准)+ 明暗切换重跑应用循环的观察器。
  useEffect(() => {
    watchThemeForSkin();
    reconcileSkinOnBoot();
  }, []);

  // 停止链路 #3:回合间到达的子代理权威终态通知(server 无活跃 SSE 时经全局 WS
  // 广播 task-notification-bg → useWebSocket 转 window 事件)。按 tool_use_id 调
  // finalizeAgent 收尾(幂等:已终态条目 no-op),级联嵌套子代理一并收。
  useEffect(() => {
    const onBgTaskNotification = (e) => {
      const { tool_use_id, task_id, status, sessionId: notifySid } = e.detail || {};
      const st = useStore.getState();
      // 双键(批A A4) + r317 复开别名表归位
      const aliased = resolveSendAlias(tool_use_id);
      const id = (aliased && st.activeAgents[aliased]) ? aliased
        : ((tool_use_id && st.activeAgents[tool_use_id]) ? tool_use_id : findAgentIdByTaskId(st, task_id));
      const ag = id ? st.activeAgents[id] : null;
      // authoritative=true:真 task_notification 允许覆盖 taskManaged 的猜测性 stopped(#1 UI 侧)。
      // 归属校验:迟到/跨会话广播不得改写 fork 副本或其他会话的同 id 条目(条目未记 sessionId 时才放行)。
      if (id && (!notifySid || !ag?.sessionId || ag.sessionId === notifySid)) finalizeAgent(st, id, status, undefined, true);
    };
    // 直播补齐(2026-09-13):子代理【完成那一刻】服务端定向读它那一条转写,把金额条目
    // 经全局 WS 兜底送来(跨回合跑完的后台子代理只走这条路,那时它的 SSE 早已关)。
    // 单开一个事件类型、不并进上面那条终态通知:那条在客户端会调 finalizeAgent,
    // 迟到的"已完成"会把用户刚按出来的"已停止"覆盖掉。这里只写金额,不动任何状态。
    const onSubagentUsage = (e) => {
      const { subagentUsage, tool_use_id } = e.detail || {};
      if (!subagentUsage) return;
      const rawTu = subagentUsage.toolUseId || tool_use_id || null;
      useStore.getState().pushLiveSubUsage({
        ...subagentUsage,
        toolUseId: resolveSendAlias(rawTu) || rawTu,
      });
    };
    // 批A A4:服务端按 CLI 的 background_tasks_changed 对完账后广播的【存活集】。
    // 只做两件事:① settled 里的条目直接收尾;② 本会话 taskManaged 且不在集内的僵尸卡剪掉。
    // 【永不据此 finalize 流 / abort 进程】—— 纯 UI 收敛。收出来的终态标 settledBy,
    // 表示"成败未知,只知道它结束了";随后到达的权威终态可以覆盖它(finalizeAgent canOverride)。
    const settleByLevel = (id) => {
      const st = useStore.getState();
      const targetId = resolveSendAlias(id) || id;
      const a = st.activeAgents[targetId];
      // 已是终态就不碰:那可能是刚到的【权威】终态,盖上 settledBy 会把绿勾降级成中性"已结束"。
      if (!a || ['done', 'error', 'stopped'].includes(a.status)) return;
      // 先钉 settledBy(成败未知)再走既有收尾 —— finalizeAgent 还会级联收未终态的嵌套
      // 子代理、给悬空的内部 toolCall 补合成结果,直接 upsert 拿不到这两件事。
      // 非 authoritative:这只是对账推断,不解除 optimisticStop 的待回滚保护。
      st.upsertAgent(targetId, { settledBy: 'level' });
      finalizeAgent(st, targetId, 'completed');
    };
    const reconcileReopenedSubagents = (sessionId, tasks) => {
      if (!Array.isArray(tasks) || !tasks.length) return;
      const st = useStore.getState();
      for (const item of tasks) {
        if (!item || item.kind !== 'subagent') continue;
        const tid = item.taskId || item.task_id || null;
        if (!tid) continue;
        const origKey = resolveReopenedAgentOrigKey({
          activeAgents: st.activeAgents,
          sessions: st.sessions,
          sessionId: sessionId || null,
          taskId: tid,
        });
        if (!origKey) continue;
        const runToolUseId = item.toolUseId || item.tool_use_id || null;
        if (runToolUseId && runToolUseId !== origKey) {
          registerSendAlias(runToolUseId, origKey);
        }
        const cur = st.activeAgents[origKey];
        if (!cur || ['done', 'error', 'stopped'].includes(cur.status) || cur.followupStarted === false || (runToolUseId && cur.activeRunToolUseId !== runToolUseId)) {
          st.upsertAgent(origKey, {
            status: 'working',
            taskId: tid,
            agentTaskId: tid,
            taskManaged: true,
            ...(runToolUseId ? { activeRunToolUseId: runToolUseId } : {}),
            followupStarted: true,
            followupError: null,
            optimisticStop: false,
            terminalAuthoritative: false,
            sessionId: cur?.sessionId || sessionId || null,
          });
        }
      }
    };
    const onBackgroundTasks = (e) => {
      const d = e.detail || {};
      // r317:页面刷新/重连活跃任务同步归位 —— 消费服务端真实 d.tasks，仅对 kind === 'subagent' 归位（绝不误归位 shell/workflow）。
      if (Array.isArray(d.tasks) && d.tasks.length) {
        reconcileReopenedSubagents(d.sessionId || null, d.tasks);
      }
      for (const tuid of (d.settled || [])) settleByLevel(tuid);
      for (const id of pruneByLiveSet(useStore.getState().activeAgents, d)) settleByLevel(id);
    };
    // 停止链路 #2:监控面板杀 Claude 子进程后按 sessionId 级联收尾(流外杀点无流内信号)。
    const onSessionProcsKilled = (e) => {
      const sid = e.detail?.sessionId;
      if (sid) finalizeSessionAgents(sid);
    };
    // r114:工作流跨回合在后台跑时,回合的 SSE 早已关闭,进度只能经全局 WS 到达 ——
    // 这是"回合结束后界面还能继续看到工作流进度"的唯一通路。
    const onWorkflowProgressBg = (e) => {
      const d = e.detail || {};
      // sessionId / task_id 一并递下去:缺条目时要按它们补建(见 applyWorkflowProgress)。
      applyWorkflowProgress(useStore.getState(), d.tool_use_id, d.workflow_progress,
        { taskId: d.task_id || null, sessionId: d.sessionId || null });
    };
    window.addEventListener('cgui:task-notification-bg', onBgTaskNotification);
    window.addEventListener('cgui:subagent-usage-bg', onSubagentUsage);
    window.addEventListener('cgui:background-tasks', onBackgroundTasks);
    window.addEventListener('cgui:session-procs-killed', onSessionProcsKilled);
    window.addEventListener('cgui:workflow-progress-bg', onWorkflowProgressBg);
    return () => {
      window.removeEventListener('cgui:task-notification-bg', onBgTaskNotification);
      window.removeEventListener('cgui:subagent-usage-bg', onSubagentUsage);
      window.removeEventListener('cgui:background-tasks', onBackgroundTasks);
      window.removeEventListener('cgui:session-procs-killed', onSessionProcsKilled);
      window.removeEventListener('cgui:workflow-progress-bg', onWorkflowProgressBg);
    };
  }, []);

  // r223(接口 3.9.5):交给命令行排队的消息状态推送,全应用只在这里处理一次(全部会话,不论是否显示在窗格):按事件里的 sessionId 与
  // 编号改状态库,随后交付器看一次这个会话(只认「排队回合在跑」;显示它的窗格另按自己的流与后台进程判断)。排队消息新开了一轮
  // (started、kind:'turn')且这个会话正显示在某个窗格 → 经会话文件变更同一条刷新与去重链重新拉历史;拉到的历史里还没有这个编号的
  // 提问(uuid 或 mergedUuids)→ 300 毫秒后再拉,最多 3 次。
  // 推送通道重连成功(断线期间的推送可能丢了)→ 全部会话里 queued / steering 条目改为待核对,与重载时一致;窗格显示的会话由窗格
  // 核对,其余等显示时再核(接口 3.9.7)。
  useEffect(() => {
    const timers = new Set();
    const panesOf = (sid) => {
      const st = useStore.getState();
      return (st.paneSessions || []).map((s, i) => (s?.sessionId === sid ? i : -1)).filter((i) => i >= 0);
    };
    const promptShown = (sid, uuid) => {
      const st = useStore.getState();
      return panesOf(sid).every((i) => (st.paneMessages[i] || []).some((m) => m?.type === 'user'
        && (m.uuid === uuid || (Array.isArray(m.mergedUuids) && m.mergedUuids.includes(uuid)))));
    };
    const refetch = (sid, uuid, tries) => {
      if (!panesOf(sid).length) return;
      markSessionSelfWrite(sid);
      window.dispatchEvent(new CustomEvent('cgui:sessions-changed', { detail: { path: `/${sid}.jsonl`, internal: true } }));
      if (tries >= 3) return;
      const t = setTimeout(() => { timers.delete(t); if (!promptShown(sid, uuid)) refetch(sid, uuid, tries + 1); }, 300);
      timers.add(t);
    };
    const onQueueLifecycle = (e) => {
      const ev = e?.detail || {};
      const st = useStore.getState();
      const out = st.applyQueueLifecycle(ev);
      if (!out.matched) return;
      markSessionSelfWrite(ev.sessionId);
      if (out.refetch) refetch(ev.sessionId, ev.uuid, 0);
      void st.deliverQueued(ev.sessionId, { turnActive: false, rollbackBusy: () => isRollbackBusy(ev.sessionId) }).catch(() => {});
    };
    const onReconnect = () => { useStore.getState().markAllQueuedForReconcile(); };
    window.addEventListener('cgui:queue-lifecycle', onQueueLifecycle);
    window.addEventListener('cgui:ws-reconnected', onReconnect);
    return () => {
      window.removeEventListener('cgui:queue-lifecycle', onQueueLifecycle);
      window.removeEventListener('cgui:ws-reconnected', onReconnect);
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };
  }, []);

  // Optional local-only widgets (client/src/components/*.local.jsx). Fresh
  // checkouts have none; public builds temporarily move them out of the build
  // graph so personal controls do not enter client/dist or Tauri bundles.
  // Render EVERY local widget (not just the first) so multiple *.local.jsx can
  // coexist — e.g. a bot control + a local-only theme skin.
  const [localWidgets, setLocalWidgets] = useState([]);
  useEffect(() => {
    const mods = import.meta.glob('./components/*.local.jsx');
    Promise.all(Object.values(mods).map((fn) => fn().then((m) => m.default).catch(() => null)))
      .then((list) => setLocalWidgets(list.filter(Boolean)));
  }, []);
  const LocalWidgets = () => localWidgets.map((W, i) => <W key={i} />);

  // 全局轮询正在运行的 chat-process → store,驱动侧栏状态符号(ProjectList /
  // SessionItem)。与按会话的 backgroundPid 轮询相互独立。
  // 顺带算出"在等你"的代理(后台代理卡在授权 / 外部会话停下等人)——复用这条已有轮询,
  // 不为角标另起一条。存成逗号串而不是数组:新数组引用会让 App 根组件每 1.5s 白重渲一次。
  const [waitingKeys, setWaitingKeys] = useState('');
  useEffect(() => {
    let cancelled = false;
    // r148 P2:与各窗格、监控面板共用同一份轮询(utils/agentsActivePoller.js),不再自己另起一份。
    const poll = (d) => {
      try {
        if (cancelled) return;
        // #26:排除 idle(常驻保活)——它不是"正在跑",否则会话绿点永远亮着
        const running = (d.agents || []).filter((a) => a.kind === 'chat-process' && a.stoppable === true && a.status !== 'idle');
        useStore.getState().setRunningStatus(
          new Set(running.map((a) => a.sessionId).filter(Boolean)),
          new Set(running.map((a) => a.cwd).filter(Boolean)),
        );
        setWaitingKeys(waitingSessionKeys(d.agents));
        // r198:前台任务表与被转走命令的进程面板条目按轮询对账(切回 / 刷新 / 事件丢了之后以它为准;没变化不 set)
        useStore.getState().reconcileLiveTurns(d.agents);
        // r317:页面刷新后初始加载 /api/agents/active 时，对活跃 chat-process 的 liveSubagents 同步执行一次复开归位。
        const stActive = useStore.getState();
        for (const proc of (d.agents || [])) {
          if (proc?.kind !== 'chat-process' || proc.stoppable !== true || !Array.isArray(proc.liveSubagents) || !proc.liveSubagents.length) continue;
          for (const sub of proc.liveSubagents) {
            if (!sub?.taskId) continue;
            const origKey = resolveReopenedAgentOrigKey({
              activeAgents: stActive.activeAgents,
              sessions: stActive.sessions,
              sessionId: proc.sessionId || null,
              taskId: sub.taskId,
            });
            if (!origKey) continue;
            if (sub.toolUseId && sub.toolUseId !== origKey) registerSendAlias(sub.toolUseId, origKey);
            const cur = stActive.activeAgents[origKey];
            if (!cur || ['done', 'error', 'stopped'].includes(cur.status) || cur.followupStarted === false || (sub.toolUseId && cur.activeRunToolUseId !== sub.toolUseId)) {
              stActive.upsertAgent(origKey, {
                status: 'working',
                taskId: sub.taskId,
                agentTaskId: sub.taskId,
                taskManaged: true,
                ...(sub.toolUseId ? { activeRunToolUseId: sub.toolUseId } : {}),
                followupStarted: true,
                followupError: null,
                optimisticStop: false,
                terminalAuthoritative: false,
                sessionId: cur?.sessionId || proc.sessionId || null,
              });
            }
          }
        }
      } catch {}
    };
    const unsubscribe = subscribeAgentsActive(poll);
    return () => { cancelled = true; unsubscribe(); };
  }, []);
  // app 级"在等你"提示:待处理卡片 + 在等你的代理(同一会话两边都有则只算一件事)。
  // Dock 角标(mac)+ 窗口标题计数(跨平台兜底)+ 坞图标小红点(前台可见)。
  // 选择器只返回字符串(基元):返回数组会因新引用触发 React #185 整页白屏。
  const pendingKeys = useStore((s) => s.pendingPermissions.map((p) => p.sessionId || '').join(','));
  const attentionCount = countAttention(waitingKeys, pendingKeys);
  useEffect(() => { applyAttentionBadge(attentionCount); }, [attentionCount]);
  // r151b:跨会话消息 —— 读总开关、WS 重连后对账(状态收敛全在 utils/xsession.js)。
  useEffect(() => startXsession(), []);
  // L2:窗口不在前台时,后台代理【新】转 waiting/blocked 发一条系统通知。依赖是等待集合
  // 本身(字符串),notifyWaiting 内部只挑上升沿 —— 按水平值发会每 1.5s 重发一遍。
  useEffect(() => { notifyWaiting(waitingKeys); }, [waitingKeys]);
  // Per-session permission key for the header chip + bypass auto-resolve.
  // Follows the ACTIVE pane (not always pane 0) so in split mode the top-bar
  // mode chip controls whichever pane the user last focused — matching the
  // sessionQueueKey that pane's composer sends with.
  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const paneSessions = useStore((s) => s.paneSessions);
  const paneCount = useStore((s) => s.paneCount);
  // r194:顶栏与手机顶栏的会话名改成各自订阅一个字符串(headerPaneTitle、mobileSelTitle,
  // 都走 resolveLatestSessionTitle,已含 U6「跟随 AI 自动标题」),原来这里的 customTitles / autoTitles
  // 两张整表订阅只给那两处用,已去掉 —— 任何一个会话改名不再让整个 App 重渲染。
  // (P2.1) 顶栏会话级选择器已迁 composer:App 根不再需要 activeSession/permKey
  // (各 pane 的 composer 用自己的 sessionQueueKey/sessionId)。

  // 分屏焦点切换 / focus pane 的 session 变化时,让左侧 selectedProject 自动跟到
  // 对应项目,顺便 silent-refresh 该项目的 sessions 列表 — 这样用户切焦点时
  // 左侧能直接看到当前 pane 在用的会话(并被高亮),不用手动回项目列表找。
  //
  // ⚠️ 用于本同步的活动会话【分屏下只认活动窗格,绝不回退到 selectedSession】:
  // 删除聚焦窗格的会话时 handleDelete 把该窗格设 null,若沿用 activeSession 的
  // `|| selectedSession` 回退,activeProjectHash 会跳到别的窗格(tab0)会话所属的
  // 【另一个项目】→ 左侧列表莫名跳走(用户实报)。窗格空(null)时 activeProjectHash
  // 为 undefined,effect 早退,selectedProject 留在原项目不动。非分屏仍用 selectedSession。
  const syncActiveSession = paneCount > 1 ? ((paneSessions && paneSessions[activeTabIndex]) || null) : ((paneSessions && paneSessions[activeTabIndex]) || selectedSession);
  const focusedSessionId = syncActiveSession?.sessionId || null;
  useEffect(() => {
    completionTracker.syncFocusedSession(focusedSessionId);
  }, [focusedSessionId]);
  const activeProjectHash = syncActiveSession?.projectHash;
  useEffect(() => {
    if (!activeProjectHash) return;
    const st = useStore.getState();
    if (st.selectedProject?.hash === activeProjectHash) return;
    let proj = (st.projects || []).find((p) => p.hash === activeProjectHash);
    // 兜底:未落盘的 worktree draft(新建会话没发消息)不在 projects 列表 → find 落空 → 原来直接
    // return,导致切走再切回该空会话时左侧列表回不到它的项目(停在上一个窗格的项目,用户实报)。
    // enterWorktree 首次进入时有同款兜底构造,这里对齐:用 draft 自带的 projectPath 构造最小 project
    // (hash+path 都在 draft 里,不需请求)。仅对带 projectPath 的会话兜底,不给真落盘项目临时读不到瞎造。
    if (!proj && syncActiveSession?.projectPath) {
      const path = syncActiveSession.projectPath;
      proj = { hash: activeProjectHash, path, isWorktree: /-worktrees[\\/]|[\\/]\.claude[\\/]worktrees[\\/]/.test(path), sessionCount: 0, lastActivity: null };
    }
    if (!proj) return;
    st.setSelectedProject(proj);
    st.fetchSessions(proj.hash, { silent: true });
  }, [activeProjectHash]);

  // Apply persisted UI font scale on mount. Use document.documentElement.style
  // .zoom so even text-[0.8125rem]-style hardcoded sizes scale (not just rem).
  const isMobile = useIsMobile();
  // On entering a phone-sized viewport, collapse the sidebar so the chat
  // (not the drawer) is what's visible first. Desktop keeps its own state.
  // Also force single-pane: a phone only renders pane 0, but a stale paneCount>1
  // (from desktop split usage persisted in this browser's localStorage) would
  // leave splitMode=true, so SessionList.handleSelect routes picks into the
  // hidden pane 1 instead of selectedSession — making "选会话/新建会话" look dead.
  useEffect(() => {
    if (!isMobile) return;
    const st = useStore.getState();
    if (!st.sidebarCollapsed) st.toggleSidebar();
    if (st.paneCount > 1) st.setPaneCount(1);
    if (rightPanelRef.current !== 'browser') setRightPanel(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMobile]);

  // 首次启动自动弹使用指引(仅桌面端):localStorage 无 cgui-tour-seen 标志即弹,
  // 看完/跳过在 onClose 写标志,此后只能从顶栏问号手动打开。手机布局不弹(导览
  // 高亮的顶栏按钮在手机上大多不渲染,逐个跳过体验差)。
  // ⚠️ 必须等首启的一次性弹窗(EnvCheckPanel 环境检查 / updateNotice 更新提示)先关闭再弹:
  // 导览的高亮是"四周压暗 + 中间镂空透出下面内容",若叠在那些弹窗的遮罩之上,镂空透出的是
  // 被盖灰的顶栏,看着就是一堆灰框(用户实测:更新弹窗关掉后手动点问号即正常)。deps 含这些
  // 弹窗态 → 它们关闭后 effect 重跑,届时界面干净才弹。手动点问号不受此 gate 限制。
  useEffect(() => {
    if (isMobile || tourOpen) return;
    try { if (localStorage.getItem('cgui-tour-seen')) return; } catch { return; }
    const envBlocking = (!cliInstalled && !cliCheckDismissed && !onboardingHandledEnv) || onboardingOpen;
    const updateBlocking = !!updateNotice && !updateModalDismissed; // 更新大弹窗在显示
    if (envBlocking || updateBlocking || releaseNotesOpen) return; // 让路,等其关闭后重跑
    const t = setTimeout(() => { setTourModal(false); setTourOpen(true); }, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMobile, tourOpen, cliInstalled, cliCheckDismissed, onboardingHandledEnv, onboardingOpen, updateNotice, updateModalDismissed, releaseNotesOpen]);
  const closeTour = useCallback(() => {
    setTourOpen(false);
    setTourModal(true);
    try { localStorage.setItem('cgui-tour-seen', '1'); } catch {}
  }, []);

  // Mobile: picking a session (or starting a new chat) auto-closes the drawer so
  // the chat is revealed — matching the Claude app. selectedSession changes
  // identity on every pick; project-only changes don't touch it, so the drawer
  // stays open while browsing a project's session list.
  const mobileSelSession = useStore((s) => s.selectedSession);
  useEffect(() => {
    if (isMobile && mobileSelSession && !useStore.getState().sidebarCollapsed) {
      useStore.getState().toggleSidebar();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mobileSelSession]);

  // New chat from the mobile top bar's ✎. Needs a selected project; if none,
  // just open the drawer so the user can pick one first.
  const startMobileNewChat = () => {
    const st = useStore.getState();
    // Prefer the explicitly-selected project; otherwise fall back to the project
    // of the session currently open, so the ✎ button creates a new chat in the
    // SAME project folder you're chatting in (not a dead no-op).
    const sel = st.selectedSession;
    const proj = st.selectedProject
      || (sel && sel.projectHash ? { hash: sel.projectHash, path: sel.projectPath } : null);
    if (!proj) { if (st.sidebarCollapsed) st.toggleSidebar(); return; }
    const draftId = newDraftId();
    seedNewSessionDefaults(proj.hash, draftId);
    st.setSelectedSession({
      draft: true, draftId, sessionId: null, projectHash: proj.hash,
      projectPath: proj.path, firstPrompt: '新会话',
    });
    useStore.setState({ messages: [] });
    st.setPaneMessages(0, []);
  };
  // r194:按编号取已加载列表里最新的那一项解析(与侧栏同口径),列表刷新后跟着变。
  const mobileSelTitle = useStore((s) => (mobileSelSession ? resolveLatestSessionTitle(s, mobileSelSession) : ''));
  const mobileTitle = mobileSelSession
    ? (mobileSelTitle.slice(0, 24) || '新会话')
    : 'Claude Code';

  const uiFontScale = useStore((s) => s.uiFontScale);
  // r293: 启动恢复已由 main.jsx 首帧前完成；此处监听跨标签页 storage 变更保持同步。
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key !== null && e.key !== STORAGE_KEY_CHAT_CONTENT_WIDTH) return;
      applyChatContentWidth(readChatContentWidth());
      try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  useEffect(() => {
    const html = document.documentElement;
    const apply = () => {
      if (html.hasAttribute('data-cgui-resizing')) return;
      try {
        applyFontScaleToDocument(uiFontScale, document);
        const nextW = window.innerWidth + 'px';
        const nextH = window.innerHeight + 'px';
        if (html.style.getPropertyValue('--app-w') !== nextW) html.style.setProperty('--app-w', nextW);
        if (html.style.getPropertyValue('--app-h') !== nextH) html.style.setProperty('--app-h', nextH);
      } catch {}
    };
    apply();
    // Tauri 启动首屏:WKWebView 第一帧上报的 window.innerWidth 常常偏小/未定型,
    // apply() 拿到窄宽 → --app-w 偏小 → 顶部工具栏按窄宽 flex-wrap 换行,直到用户
    // 拖拽窗口(触发 resize)才回正(用户报告"每次打开菜单栏分行,拖宽才同行")。
    // 窗口定型后再补几次 apply,无需用户手动 resize。
    const raf = requestAnimationFrame(apply);
    const timers = [60, 200, 500, 1000].map((ms) => setTimeout(apply, ms));
    window.addEventListener('resize', apply);
    return () => {
      window.removeEventListener('resize', apply);
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
    };
  }, [uiFontScale]);

  // Soft-keyboard awareness (#1): publish the keyboard height as `--kb` so the
  // mobile root can lift its bottom above it. Divided by the font zoom because
  // the root's `bottom` inset is itself scaled by the <html> zoom.
  useEffect(() => {
    if (!isMobile) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      document.documentElement.style.setProperty('--kb', `${kb}px`);
    };
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
      document.documentElement.style.removeProperty('--kb');
    };
  }, [isMobile]);

  // Apply persisted color theme on mount. Maps `cguiTheme` store value to
  // the `data-cgui-theme="<name>"` attribute on <html>, picked up by the
  // theme blocks in index.css.
  const cguiTheme = useStore((s) => s.cguiTheme);
  const themeTone = useStore((s) => s.themeTone);
  const extraThemeFamilies = useStore((s) => s.extraThemeFamilies);
  const nativeThemeSyncerRef = useRef(null);
  useEffect(() => {
    try {
      if (cguiTheme) document.documentElement.setAttribute('data-cgui-theme', cguiTheme);
      else document.documentElement.removeAttribute('data-cgui-theme');
    } catch {}
  }, [cguiTheme]);

  // r324/P2-1: 前端深浅与命名主题切换同步原生 Tauri 窗口外观（Windows 标题栏 / macOS 外观），
  // 走串行合并同步器防止快切并发乱序覆盖；双态家族 auto 严格返回 null 交还系统跟随；纯浏览器静默跳过。
  useEffect(() => {
    if (!isTauri()) return;
    if (!nativeThemeSyncerRef.current) {
      nativeThemeSyncerRef.current = createNativeThemeSyncer({
        applyTheme: async (theme) => {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          await getCurrentWindow().setTheme(theme);
        },
        onError: (err) => console.warn('[native-theme] setTheme failed', err),
      });
    }
    const allFams = [...THEME_FAMILIES, ...(Array.isArray(extraThemeFamilies) ? extraThemeFamilies : [])];
    const next = resolveNativeWindowTheme(themeTone, cguiTheme, allFams);
    void nativeThemeSyncerRef.current.sync(next);
  }, [themeTone, cguiTheme, extraThemeFamilies]);

  // Resync remote-control locks on mount. The `remoteControlled` map lives in
  // memory only, so a refresh would clear the composer lock while the server's
  // hidden RC pty is still alive — re-enabling sends and risking a double-write
  // to the same session jsonl. Pull the server's active list and restore locks.
  useEffect(() => {
    fetch('/api/remote-control')
      .then((r) => r.json())
      .then((d) => (d?.active || []).forEach((sid) => useStore.getState().setRemoteControl(sid, true)))
      .catch(() => {});
  }, []);

  // A1 裁决单点化:原"切到放任批量放行本会话 pending"effect 已删 —— 切档的
  // POST /chat/permission-mode 在服务端按新档对 pending 重裁(resolvePendingForSession),
  // allow/deny/撤卡全由服务端 settle + resolved 广播完成,客户端不再抢答。

  // Rehydrate after refresh: if a session was persisted, reload its message
  // history + the project's session list. silent:true so we don't render the
  // loading screen and lose the page's restored scroll position.
  useEffect(() => {
    let { selectedProject: p, selectedSession: s } = useStore.getState();
    const { fetchProjects, fetchSessions, fetchMessages, setSelectedProject, setSelectedSession } = useStore.getState();

    // r219:选中工作区的目录名(hash)不再按路径自算 —— 页面取不到真实路径,经符号链接、超长、含分解字符、大小写与磁盘不同的
    // 路径上自算的名字不是命令行存会话的目录,刷新后会把选中的工作区改成别的。一律用服务端给的:工作区列表拉回来后,hash 不在
    // 列表里(例如以前的 bug 存了缺前导 - 的名字)而 path 能对上某一条时,换成那一条的 hash 并重拉它的会话;对不上不改。
    if (p?.path) {
      // Normalize the SELECTED PROJECT's path for nice display + clean git
      // operations. But DO NOT touch selectedSession.projectHash — that hash
      // must continue to match the on-disk jsonl directory exactly, even if
      // it has trailing dashes, because the CLI uses it to locate the session
      // for --resume. Sanitizing it here would orphan the session pointer.
      const cleanPath = p.path.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
      if (p.path !== cleanPath) {
        const corrected = { ...p, path: cleanPath };
        setSelectedProject(corrected);
        p = corrected;
        // selectedSession kept as-is on purpose.
      }
    }

    const restoredProject = p;
    void useStore.getState().hydrateHiddenProjects();
    Promise.resolve(fetchProjects()).then(() => {
      if (!restoredProject?.path) return;
      const st = useStore.getState();
      const list = Array.isArray(st.projects) ? st.projects : [];
      if (restoredProject.hash && list.some((x) => x?.hash === restoredProject.hash)) return;
      const match = list.find((x) => x?.path === restoredProject.path);
      if (!match?.hash) return;
      // 拉列表期间用户换了选中的工作区就不动。
      const cur = st.selectedProject;
      if (!cur || cur.hash !== restoredProject.hash || cur.path !== restoredProject.path) return;
      setSelectedProject({ ...cur, hash: match.hash });
      fetchSessions(match.hash, { silent: true });
    }).catch(() => {});
    if (p?.hash) fetchSessions(p.hash, { silent: true });
    if (s?.sessionId && s?.projectHash) fetchMessages(s.sessionId, s.projectHash, { silent: true });
    // Detect the active upstream provider (anthropic / deepseek / mimo / ...)
    // so pricing is computed against the real backend even when cc switch
    // routes Claude-shaped API calls elsewhere. Refresh on settings.json
    // change (the WS file-watcher dispatches cgui:provider-change).
    useStore.getState().fetchProvider();
    // 手机批#3:全局默认模型(settings.json 解析结果)在挂载时就拉一次。桌面顶栏的
    // ModelSelector 也会拉,但手机端不挂它 → currentModel 一直是 null,菜单里模型
    // 徽章显示"?",被用户误读为"手机不继承、必须重新选"。实际发送链(pin→历史→
    // 全局默认)一直是对的,这里只把"解析后的全局默认"显示出来。
    useStore.getState().fetchModel();
    // 审计批A2:会话级偏好(权限档/模型 pin/力度 pin)水合 —— 服务端值优先收敛,
    // 本地存量实键回推。挂载 + ws-reconnected 触发;provider-change 不触发(切换
    // 链路里 clearModelOverrides 的 clear PUT 与 GET 会竞速,旧 pin 可能被拉回)。
    useStore.getState().hydrateSessionSync();
    // r300: 挂载静默拉取自动化摘要与任务（无任务时服务端零写盘），驱动入口数字角标与运行绿点
    void useAutomationStore.getState().fetchTasks({ silent: true });
    const onProvCh = () => { useStore.getState().fetchProvider(); useStore.getState().fetchModel(); };
    window.addEventListener('cgui:provider-change', onProvCh);
    // 审计批A1:断线期间 provider-change 广播已丢(半死连接常态)→ 重连成功即补拉
    // provider/model 对账,与权限卡 refetchPendingPermissions 同构。
    const onReconn = () => {
      onProvCh();
      useStore.getState().hydrateSessionSync();
      void useAutomationStore.getState().reconcileOnReconnect();
    };
    window.addEventListener('cgui:ws-reconnected', onReconn);
    // 回前台补拉(手机切后台期间 WS 冻结,回来时广播早丢):节流 60s,频繁切 tab 不打。
    // 审计批收尾#4:session-sync 也补拉,与 ws-reconnected 路径对齐(后台期间对端改的
    // 权限档/模型 pin/力度 pin 广播已丢);首次迁移后水合纯拉取(收尾#1),多拉无副作用。
    let lastVisPull = Date.now();
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastVisPull < 60_000) return;
      lastVisPull = Date.now();
      onProvCh();
      useStore.getState().hydrateSessionSync();
      void useAutomationStore.getState().reconcileOnReconnect();
    };
    document.addEventListener('visibilitychange', onVis);
    // Warm the MCP cache so the first click on the MCP panel is instant
    // (claude mcp list cold spawn is ~2s).
    // r148 P8:预热延后到启动闸之后(它要起子进程,不必和首屏请求挤在第一批)。
    const cancelMcpWarm = afterBoot(() => { fetch('/api/mcp').catch(() => {}); });
    return () => {
      cancelMcpWarm();
      window.removeEventListener('cgui:provider-change', onProvCh);
      window.removeEventListener('cgui:ws-reconnected', onReconn);
      document.removeEventListener('visibilitychange', onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // r275/r324: macOS Tauri Overlay 标题栏原生全屏态感知（仅非全屏 macOS 桌面应用挂 data-cgui-mac-overlay="1"，
  // 进入原生全屏红黄绿灯隐藏时自动摘除、退出全屏恢复；同时持续挂 data-cgui-mac-shell="1" 维持 44pt 视觉顶栏高度，
  // 确保全屏进出零高度跳变；Windows 与浏览器不受影响）。
  useEffect(() => {
    const html = document.documentElement;
    const isMacTauri = isTauri()
      && typeof navigator !== 'undefined'
      && /Mac/i.test(navigator.platform || navigator.userAgent || '');
    if (!isMacTauri) {
      html.removeAttribute('data-cgui-mac-overlay');
      html.removeAttribute('data-cgui-mac-shell');
      return undefined;
    }

    let cancelled = false;
    let unlisten = null;
    // 首帧先按非全屏预置，避免原生红黄绿灯与顶栏按钮重叠闪烁
    html.setAttribute('data-cgui-mac-shell', '1');
    html.setAttribute('data-cgui-mac-overlay', '1');

    const applyFullscreenState = (fs) => {
      if (cancelled) return;
      if (fs) html.removeAttribute('data-cgui-mac-overlay');
      else html.setAttribute('data-cgui-mac-overlay', '1');
    };

    let syncFullscreen = null;
    import('@tauri-apps/api/window')
      .then(async ({ getCurrentWindow }) => {
        if (cancelled) return;
        const win = getCurrentWindow();
        syncFullscreen = async () => {
          try {
            const fs = await win.isFullscreen();
            applyFullscreenState(fs);
          } catch {
            // 读取失败保持当前状态
          }
        };
        await syncFullscreen();
        if (cancelled) return;
        try {
          const fn = await win.onResized(() => { void syncFullscreen(); });
          if (cancelled) {
            try { fn?.(); } catch {}
            return;
          }
          unlisten = fn;
        } catch {}
        if (cancelled) return;
        window.addEventListener('resize', syncFullscreen);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (typeof unlisten === 'function') {
        try { unlisten(); } catch {}
      }
      if (syncFullscreen) window.removeEventListener('resize', syncFullscreen);
      html.removeAttribute('data-cgui-mac-overlay');
      html.removeAttribute('data-cgui-mac-shell');
    };
  }, []);

  const [singleHeaderSlotEl, setSingleHeaderSlotEl] = useState(null);
  const activeViewingAgentId = useStore((s) => s.viewingAgentByTab?.[s.activeTabIndex || 0] || null);
  const activeViewingAgent = useStore((s) => {
    const idx = s.activeTabIndex || 0;
    const id = s.viewingAgentByTab?.[idx];
    if (!id) return null;
    const parentSid = (s.paneSessions?.[idx] || s.selectedSession)?.sessionId || null;
    return resolveOwnedAgent(s.activeAgents?.[id], parentSid);
  });
  const showTopbarWorkspacePicker = paneCount > 1 || (!headerPane && !(activeViewingAgentId && activeViewingAgent));

  // r325b: 同步 html[data-cgui-sidebar-collapsed="1"]（桌面收起态将 macOS 78px 安全区切换至主区融合顶栏）
  useLayoutEffect(() => {
    const html = document.documentElement;
    if (!isMobile && sidebarCollapsed) {
      html.setAttribute('data-cgui-sidebar-collapsed', '1');
    } else {
      html.removeAttribute('data-cgui-sidebar-collapsed');
    }
    return () => html.removeAttribute('data-cgui-sidebar-collapsed');
  }, [isMobile, sidebarCollapsed]);

  // r296 / r299 / r325b: 自定义皮肤在窗口顶部注入独立标题栏（如 QQ2007，含异步 DOM 注入）时，
  // 同时检测 [data-cgui="sidebar-header"] 与 [data-cgui="topbar"] 是否被推离顶边（top >= 18），
  // 命中即各自标记 data-cgui-topbar-displaced="1" 消除多余的 78px 留白。
  useEffect(() => {
    const html = document.documentElement;
    let raf1 = 0;
    let raf2 = 0;
    let overlayActive = false;
    let observedRoot = null;
    let observedBar = null;
    let observedSideHeader = null;
    let observedPrev = null;
    const rootMo = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => schedule())
      : null;
    const bodyMo = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => schedule())
      : null;
    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
        if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
        schedule();
      })
      : null;

    const teardownOverlayObservers = () => {
      if (rootMo) rootMo.disconnect();
      if (bodyMo) bodyMo.disconnect();
      if (ro) ro.disconnect();
      if (overlayActive) {
        window.removeEventListener('resize', schedule);
        overlayActive = false;
      }
      observedRoot = null;
      observedBar = null;
      observedSideHeader = null;
      observedPrev = null;
    };

    const bindOverlayObservers = () => {
      if (!overlayActive) {
        overlayActive = true;
        if (bodyMo && document.body) bodyMo.observe(document.body, { childList: true });
        window.addEventListener('resize', schedule);
      }
      const appRoot = document.querySelector('[data-cgui-app-root]');
      const bar = document.querySelector('[data-cgui="topbar"]');
      const sideHeader = document.querySelector('[data-cgui="sidebar-header"]');
      const prev = bar?.previousElementSibling || null;
      const rootChanged = appRoot !== observedRoot;
      if (rootMo && rootChanged) {
        rootMo.disconnect();
        observedRoot = appRoot;
        if (appRoot) rootMo.observe(appRoot, { childList: true });
      }
      if (ro && (rootChanged || bar !== observedBar || sideHeader !== observedSideHeader || prev !== observedPrev)) {
        ro.disconnect();
        observedRoot = appRoot;
        observedBar = bar;
        observedSideHeader = sideHeader;
        observedPrev = prev;
        if (appRoot) ro.observe(appRoot);
        if (bar) ro.observe(bar);
        if (sideHeader) ro.observe(sideHeader);
        if (prev) ro.observe(prev);
      }
    };

    const syncOne = (el) => {
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      if (Number.isFinite(top) && top >= 18) {
        el.setAttribute('data-cgui-topbar-displaced', '1');
      } else {
        el.removeAttribute('data-cgui-topbar-displaced');
      }
    };

    const syncDisplaced = () => {
      if (html.hasAttribute('data-cgui-resizing')) return;
      const bar = document.querySelector('[data-cgui="topbar"]');
      const sideHeader = document.querySelector('[data-cgui="sidebar-header"]');
      const macChromeActive = html.getAttribute('data-cgui-mac-overlay') === '1'
        || html.getAttribute('data-cgui-mac-shell') === '1';
      if (!macChromeActive) {
        teardownOverlayObservers();
        if (bar) bar.removeAttribute('data-cgui-topbar-displaced');
        if (sideHeader) sideHeader.removeAttribute('data-cgui-topbar-displaced');
        return;
      }
      bindOverlayObservers();
      syncOne(bar);
      syncOne(sideHeader);
    };
    const schedule = () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      raf1 = requestAnimationFrame(() => {
        raf1 = 0;
        syncDisplaced();
        raf2 = requestAnimationFrame(() => {
          raf2 = 0;
          syncDisplaced();
        });
      });
    };
    schedule();
    const mo = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(schedule)
      : null;
    if (mo) {
      mo.observe(html, { attributes: true, attributeFilter: ['data-cgui-mac-overlay', 'data-cgui-mac-shell', 'data-cgui-skin', 'style'] });
    }
    window.addEventListener('cgui:resize-end', schedule);
    return () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (mo) mo.disconnect();
      window.removeEventListener('cgui:resize-end', schedule);
      teardownOverlayObservers();
      const bar = document.querySelector('[data-cgui="topbar"]');
      const sideHeader = document.querySelector('[data-cgui="sidebar-header"]');
      if (bar) bar.removeAttribute('data-cgui-topbar-displaced');
      if (sideHeader) sideHeader.removeAttribute('data-cgui-topbar-displaced');
    };
  }, [sidebarCollapsed, isMobile]);

  // r275 贯通顶栏「新建会话」按钮：与 Cmd/Ctrl+N 保持同一口径（作用于当前聚焦窗格）。
  const startDesktopNewChat = useCallback(() => {
    const st = useStore.getState();
    const idx = st.activeTabIndex || 0;
    const sel = (st.paneSessions && st.paneSessions[idx]) || st.selectedSession;
    const proj = st.selectedProject || (sel?.projectHash ? { hash: sel.projectHash, path: sel.projectPath } : null);
    if (!proj) {
      if (st.sidebarCollapsed) st.toggleSidebar();
      return;
    }
    if (st.selectedProject?.hash !== proj.hash && proj.path) st.setSelectedProject(proj);
    st.clearPermissionModeOverride(HOME_DRAFT_KEY);
    st.setPaneSession(idx, null);
    st.setPaneMessages(idx, []);
    window.dispatchEvent(new CustomEvent('cgui:exit-panel-expand'));
  }, []);

  // Layout C 顶栏三组协同原子退化（必须在 authLocked / isMobile 早返回之前无条件调用，遵循 React hooks 规则）
  const topbarProviderName = useStore((s) => s.providerName || '');
  const appLoading = useStore((s) => s.loading);
  const singlePaneLoading = Boolean(headerPane && appLoading);
  const topbarRef = useRef(null);
  const topLeftRef = useRef(null);
  const topModelRef = useRef(null);
  const topSysRef = useRef(null);
  const topbarAtomic = useAtomicTopbarGroups(
    topbarRef,
    { left: topLeftRef, model: topModelRef, sys: topSysRef },
    [
      selectedProject?.hash,
      selectedProject?.path,
      headerPane?.sessionId,
      headerPaneTitle,
      showTopbarWorkspacePicker,
      Boolean(singleHeaderSlotEl),
      singlePaneLoading,
      activeViewingAgentId,
      Boolean(activeViewingAgent),
      topbarProviderName,
      paneCount,
      sidebarCollapsed,
      uiFontScale,
      isMobile,
      authLocked,
    ],
  );

  // All hooks above; safe to short-circuit to the login gate here.
  if (authLocked) return <LoginScreen notice={authNotice} onSuccess={() => window.location.reload()} />;

  // 审计批A3:版本不一致横幅抽成共享块 —— 手机经局域网访问同一前端,旧 bundle 告警
  // 同样需要可见(原来只在桌面 return 里渲染,手机端旧前端会静默伪装成新版)。
  const bundleMismatchBanner = bundleMismatch && (
    <div className="fixed top-0 inset-x-0 z-[10100] bg-red-600 text-white text-[0.8125rem] font-body px-4 py-2 flex items-center justify-center gap-3 flex-wrap shadow-popover">
      <span className="inline-flex items-center gap-1.5"><AlertTriangle size={14} className="shrink-0" />界面 v{bundleMismatch.bundle} 与服务端 v{bundleMismatch.server} 不一致。请依次尝试：① 完全退出应用再打开（会自动换用新版服务并绕过缓存）② 仍出现则说明安装包内是旧前端，请重新下载安装</span>
      <button
        onClick={() => { sessionStorage.removeItem('cgui-ver-busted'); window.location.replace('/?r=' + bundleMismatch.server); }}
        className="px-2 py-0.5 rounded bg-white text-red-600 font-medium hover:bg-white/90 transition-colors shrink-0">重试</button>
      <button onClick={() => setBundleMismatch(null)} className="px-2 py-0.5 rounded bg-white/20 hover:bg-white/30 transition-colors shrink-0">知道了</button>
    </div>
  );

  // r10-10:官方订阅登录态预检横幅(切官方响应带 warning 时弹出,可关;桌面+手机共用)。
  const oauthMissingBanner = oauthMissing && (
    <div className="fixed top-12 inset-x-0 z-[10100] bg-amber-500 text-white text-[0.8125rem] font-body px-4 py-2 flex items-center justify-center gap-3 flex-wrap shadow-popover">
      <span>{OFFICIAL_LOGIN_HINT}</span>
      <button onClick={() => setOauthMissing(false)}
        className="px-2 py-0.5 rounded bg-white/20 hover:bg-white/30 transition-colors shrink-0">知道了</button>
    </div>
  );

  const settingsModalNode = (
    <SettingsModalShell
      open={settingsModalOpen}
      onClose={() => { setSettingsModalOpen(false); setSettingsProviderEditId(null); }}
      isMobile={isMobile}
    >
      <SettingsPanel
        initialTab={settingsModalTab}
        initialSubTab={settingsModalSubTab}
        providerEditId={settingsProviderEditId}
        isMobile={isMobile}
        renderAppearance={(props) => <ThemeAppearanceBody {...props} />}
        renderProvider={(props) => <ProviderManager {...props} />}
        onOpenGuide={() => { setSettingsModalOpen(false); setTourModal(true); setTourOpen(true); }}
        onOpenAutomationSession={(run) => {
          setSettingsModalOpen(false);
          openAutomationSession(run);
        }}
      />
    </SettingsModalShell>
  );

  if (isMobile) {
    // CSS zoom scales fixed-size UI too. Keep the mobile root's layout box
    // divided by the zoom factor so "超大" text does not push the app outside
    // the physical viewport. `--kb` still lifts it above the soft keyboard.
    return (
      <div
        className="cgui-mobile-root flex flex-col overflow-hidden isolate"
        style={{
          position: 'fixed',
          left: 0,
          top: 0,
          // Same zoom-invariant px sizing as the desktop root (--app-w/--app-h
          // are window.innerWidth/Height ÷ zoom). CSS calc(100vw/zoom) here
          // DOUBLE-compensated in WKWebView (phone PWA / Safari), so scaling the
          // font shrank the page to viewport÷zoom² — content jammed into a
          // corner. --kb still lifts the bottom above the soft keyboard.
          width: 'var(--app-w, 100vw)',
          height: 'calc(var(--app-h, 100dvh) - var(--kb, 0px))',
        }}
      >
        {/* ③ 全局自定义背景层(手机端同桌面)。 */}
        <GlobalBackgroundLayer />
        <MobileTopBar onMenu={toggleSidebar} onNew={startMobileNewChat} title={mobileTitle} />
        <XsPausedBanner />
        <MainLayout
          sidebarCollapsed={sidebarCollapsed}
          selectedProject={selectedProject}
          rightPanel={rightPanel}
          setRightPanel={setRightPanel}
          settingsOpen={settingsModalOpen}
          onToggleSettings={() => openSettingsCenter(null, { toggle: true })}
          isMobile={isMobile}
          updateNotice={updateNotice}
        />
        {LocalWidgets()}
        {settingsModalNode}
        {/* 审计批A3/A4:版本告警横幅 + 非聚焦会话完成提醒,手机端同样渲染
            (toast 点击跳转走 paneSessions[0],手机单窗格语义一致)。 */}
        {bundleMismatchBanner}
        {oauthMissingBanner}
        <CompletionToasts />
        <AttachmentRecoveryNotice />
        <SideBranchNoticeBanner />
        <OnboardingWizard />
        <WorktreeNoticeBanner />
        <MobileUpdateModalHost
          updateNotice={updateNotice}
          appVersion={typeof __BUILD_VERSION__ === 'string' ? __BUILD_VERSION__ : ''}
        />
        {onboardingBgNotice && !onboardingOpen && (
          <button
            type="button"
            data-testid="onboarding-bg-resume-pill"
            onClick={() => openOnboardingManual(1)}
            className="fixed bottom-4 right-4 z-[110] px-3 py-1.5 rounded-full bg-accent text-on-accent text-[0.75rem] font-body shadow-popover"
          >
            CLI 正在后台下载 · 点击查看进度
          </button>
        )}
        {!cliInstalled && !cliCheckDismissed && !onboardingHandledEnv && (
          <EnvCheckPanel onRecheck={checkCli} onDismiss={dismissCliCheck} />
        )}
      </div>
    );
  }

  const renderDesktopTopbar = ({ collapsedControls }) => (
    <header ref={topbarRef} data-cgui="topbar" className="glass-bar h-[var(--cgui-topbar-h)] min-h-[var(--cgui-topbar-h)] px-3 flex items-center gap-2 flex-nowrap overflow-hidden shrink-0 relative z-40">
      {collapsedControls}

      <div
        ref={setSingleHeaderSlotEl}
        data-testid="topbar-session-slot"
        className="flex items-center gap-2 min-w-0 flex-initial shrink overflow-hidden"
      />

      {showTopbarWorkspacePicker && (
        <div ref={topLeftRef} data-cgui-group="topbar-left" className={`flex items-center gap-1.5 min-w-0 shrink${topbarAtomic.left ? ' group-icon-only' : ''}`}>
          <TopbarWorkspacePicker />
        </div>
      )}

      <div data-tauri-drag-region="" className="flex-1 min-w-6 self-stretch" />

      <div className="flex items-center gap-2 min-w-0 shrink-0">
        <div ref={topModelRef} data-cgui-group="topbar-model" className={`flex items-center gap-1 shrink-0${topbarAtomic.model ? ' group-icon-only' : ''}`}>
          <ProviderSwitcher tourAnchor respondOpenProvider />
          <PaneCountPicker />
        </div>
        <div className="h-4 w-px bg-canvas-deep shrink-0" aria-hidden="true" />
        <div ref={topSysRef} data-cgui-group="topbar-sys" className={`flex items-center gap-1 shrink-0${topbarAtomic.sys ? ' group-icon-only' : ''}`}>
          <span data-tour="remote-control" className="inline-flex">
            <RemoteControlButton session={headerPane} />
          </span>
          <ThemeToggle />
          <button
            type="button"
            data-tour="help"
            onClick={() => { setTourModal(true); setTourOpen(true); }}
            title="使用指引 — 逐个介绍界面功能"
            aria-label="使用指引"
            className="cgui-atomic-btn min-w-7 h-7 px-2 rounded-control text-ink-muted hover:text-ink cg-hover transition-colors flex items-center justify-center gap-1 text-[0.75rem] font-body shrink-0"
          >
            <HelpCircle size={13} className="shrink-0" />
            <span className="ctrl-label whitespace-nowrap">指引</span>
          </button>
          {remoteAuthInfo.isLocal === false && (
            <button
              type="button"
              data-testid="topbar-logout-btn"
              onClick={async () => {
                try { await fetch('/api/logout', { method: 'POST' }); } catch {}
                window.dispatchEvent(new CustomEvent('cgui:remote-logout'));
              }}
              title="退出远程登录"
              aria-label="退出登录"
              className="cgui-atomic-btn min-w-7 h-7 px-2 rounded-control text-error hover:bg-canvas-warm transition-colors flex items-center justify-center gap-1 text-[11px] font-body shrink-0"
            >
              <LogOut size={13} className="shrink-0" />
              <span className="ctrl-label whitespace-nowrap">退出</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );

  return (
    <ChatWorkspaceContext.Provider value={appChatWorkspaceValue}>
    <TopbarSessionSlotContext.Provider value={singleHeaderSlotEl}>
    <div data-cgui-app-root className="flex flex-row overflow-hidden relative isolate" style={{ width: 'var(--app-w, 100vw)', height: 'var(--app-h, 100dvh)' }}>
      {/* r11-③ 皮肤背景层(-z-20 最底);既有全局背景(-z-10)与 pane 背景在其上共存。 */}
      <SkinBackgroundLayer />
      {/* ③ 全局自定义背景层:垫在所有面板之下(root relative+isolate 兜住 -z-10)。 */}
      <GlobalBackgroundLayer />

      {/* Main content (双纵列通顶骨架：左栏通顶 + 右侧主区含融合顶栏) */}
      <MainLayout
        sidebarCollapsed={sidebarCollapsed}
        selectedProject={selectedProject}
        rightPanel={rightPanel}
        setRightPanel={setRightPanel}
        settingsOpen={settingsModalOpen}
        onToggleSettings={() => openSettingsCenter(null, { toggle: true })}
        isMobile={isMobile}
        onNewChat={startDesktopNewChat}
        updateNotice={updateNotice}
        jumpToUpdate={jumpToUpdate}
        attentionCount={attentionCount}
        renderDesktopTopbar={renderDesktopTopbar}
      />
      {LocalWidgets()}
      <GuideTour open={tourOpen} onClose={closeTour} hasProject={!!selectedProject} modal={tourModal} />
      <ChatLinkPopoverHost />
      {settingsModalNode}
      {bundleMismatchBanner}
      {oauthMissingBanner}
      <CompletionToasts />
      <AttachmentRecoveryNotice />
      <SideBranchNoticeBanner />
      <WorktreeNoticeBanner />
      {/* F1: 截图热键状态提示(截图中/成功/失败)。取消不显示。 */}
      {shotStatus && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[10100] max-w-[calc(var(--app-w,100vw)-2rem)]">
          <div
            className={`flex items-center gap-2 px-4 py-2 rounded-full shadow-popover text-sm font-body ${
              shotStatus.kind === 'error'
                ? 'bg-error text-white'
                : shotStatus.kind === 'done'
                ? 'bg-ink text-canvas'
                : 'bg-ink/90 text-canvas'
            }`}
            role="status"
          >
            {shotStatus.kind === 'busy' && (
              <span className="w-3.5 h-3.5 rounded-full border-2 border-canvas/40 border-t-canvas animate-spin shrink-0" />
            )}
            <span className="leading-snug">{shotStatus.text}</span>
            {shotStatus.kind === 'error' && (
              <X size={14} className="shrink-0 cursor-pointer hover:opacity-80" onClick={() => setShotStatus(null)} />
            )}
          </div>
        </div>
      )}
      <OnboardingWizard />
      {onboardingBgNotice && !onboardingOpen && (
        <button
          type="button"
          data-testid="onboarding-bg-resume-pill"
          onClick={() => openOnboardingManual(1)}
          className="fixed bottom-4 right-4 z-[110] px-3 py-1.5 rounded-full bg-accent text-on-accent text-[0.75rem] font-body shadow-popover"
        >
          CLI 正在后台下载 · 点击查看进度
        </button>
      )}
      {!cliInstalled && !cliCheckDismissed && !onboardingHandledEnv && (
        <EnvCheckPanel onRecheck={checkCli} onDismiss={dismissCliCheck} />
      )}
      {needsFDA && !fdaDismissed && !onboardingOpen && (
        <FullDiskAccessModal onOpenSettings={openFDASettings} onDismiss={dismissFDA} />
      )}
      {/* r17-2 层级门控:GUI 更新说明弹窗开着时,压住下层的 Claude/GUI 更新提示;叉掉或
          点「已知晓」后 releaseNotesOpen 转 false,本弹窗自动露出来。用布尔门而不是堆
          z-index —— 被压住的那层根本不渲染,不存在两层遮罩叠出的灰底。 */}
      {/* r17-2b(判官建议2):套一层 ErrorBoundary —— 更新说明是【构建期切片的静态内容】,
          真崩了也只该崩这一个弹窗,不该把整个 App 打成错误页。配合 modal 内的
          (g.items || []).map,把爆炸半径收进弹窗自己。 */}
      <ErrorBoundary label="更新说明">
        <HistoryBackupNotice />
        <ReleaseNotesModal
          open={releaseNotesOpen && !onboardingOpen}
          initialVersion={typeof __BUILD_VERSION__ === 'string' ? __BUILD_VERSION__ : undefined}
          initialNotes={releaseNotes}
          onClose={() => setReleaseNotesOpen(false)}
        />
      </ErrorBoundary>
      {updateNotice && !updateModalDismissed && !releaseNotesOpen && !onboardingOpen && (
        // 更新提示是低优先级通知,不做全屏模态(遮罩会锁死顶栏/会话交互,与导览
        // 看门狗同款教训):浮层无遮罩,页面保持可点,顶栏「更新」按钮持续提醒。
        // r144:定位用 absolute(相对根容器)而不是 fixed —— 用户在大字号档下实测到"偏左上、也不在顶层";
        // 怀疑是 fixed 的包含块与 html zoom 的交互(WKWebView 与 Chromium 行为可能不同,**待真机确认**,
        // 本机 Playwright 复现不出)。根容器是 position:relative,absolute 跟着正常 zoom 坐标走,
        // 居中/尺寸/层级都不依赖那个未确认的结论。基准取"可见内容区"(变量由内容区容器实测得到)。
        <div
          className="absolute top-0 bottom-0 z-[200] flex items-center justify-center pointer-events-none"
          style={{ left: 'var(--content-left, 0px)', width: 'var(--content-w, 100%)' }}
        >
          <div className="glass-popover w-[420px] max-w-[calc(100%-1.5rem)] rounded-panel shadow-popover animate-glass-rise overflow-hidden pointer-events-auto">
            <div className="px-5 py-4 flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg cg-tone-warn flex items-center justify-center shrink-0"><Sparkles size={18} /></div>
              <div className="flex-1 min-w-0">
                <div className="text-[0.875rem] font-medium text-ink font-body">发现新版本</div>
                <div className="text-[0.8125rem] text-ink-soft font-body mt-1 space-y-0.5">
                  {updateNotice.gui && <div>桌面客户端 → <b className="font-mono text-accent">v{updateNotice.gui}</b></div>}
                  {updateNotice.cc && <div>Claude Code → <b className="font-mono text-accent">v{updateNotice.cc}</b></div>}
                </div>
              </div>
            </div>
            <div className="px-5 py-3 border-t border-canvas-deep flex items-center justify-end gap-2 bg-canvas-warm/40">
              <button onClick={() => setUpdateModalDismissed(true)}
                className="px-3 py-1.5 text-[0.8125rem] text-ink-muted hover:text-ink rounded-md hover:bg-canvas-warm transition-colors">稍后</button>
              <button onClick={() => jumpToUpdate(updateNotice.gui ? 'gui-update' : 'cc-update')}
                className="px-3 py-1.5 text-[0.8125rem] text-on-accent bg-accent hover:bg-accent/90 rounded-md transition-colors">前往更新</button>
            </div>
          </div>
        </div>
      )}
    </div>
    </TopbarSessionSlotContext.Provider>
    </ChatWorkspaceContext.Provider>
  );
}
