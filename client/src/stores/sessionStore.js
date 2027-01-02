import { create } from 'zustand';
import { finalizeBgTaskInMap, reconcileBgTasksAfterReconnect } from '../utils/bgTaskState.js';
import { nextDockCode } from '../utils/artifactDock.js';
import {
  setPaneWeightsDim,
  readSideBranchSplitRatio,
  DEFAULT_SIDE_BRANCH_SPLIT_RATIO,
} from '../utils/layoutDims.js';
import { writePaneWeightsForCount } from '../utils/layoutBudget.js';
import { equalPaneWeights } from '../utils/home.js';
import {
  VALID_EFFORT_VALUES,
  isDangerousObjectKey,
  sanitizeGlobalEffort,
  readGlobalEffort,
  sanitizeEffortBySession,
  readEffortBySession,
  readOwnEffort,
  sanitizeCustomModels,
  readCustomModels,
} from '../utils/effortCaps.js';
export { sanitizeEffortBySession, sanitizeCustomModels };
import {
  mergeSyncedMap,
  syncableKey,
  pushLocalOnlyKeys,
  createInFlightCounter,
  shouldMarkMigrated,
  VALID_PERMISSION_MODES,
  normalizeDefaultPermissionMode,
  sanitizePermissionModeBySession,
  resolvePermissionModeFor,
} from '../utils/sessionSync.js';
export { resolvePermissionModeFor, sanitizePermissionModeBySession };
import {
  FONT_OPTIONS, readingFontCss, sanitizeReadingFontId,
  readStoredReadingFont, writeStoredReadingFont,
} from '../utils/systemFonts.js';
import { resolveLoadingStyle, readLoadingSpeed, normalizeLoadingSpeed } from '../utils/loadingPrefs.js';
import {
  FONT_SCALE_STORAGE_KEY,
  FONT_SCALE_SCHEMA_KEY,
  FONT_SCALE_SCHEMA_VERSION,
  normalizeFontScaleInput,
  resolveAndMigrateFontScale,
  applyFontScaleToDocument,
} from '../utils/fontScale.js';
import { createQueueId, firstDrainableIndex, isSteerBarrier, reclaimClaimItem, stripSteerState, queueKeyFor, HOME_DRAFT_KEY, focusedComposerKey, isDraftQueueKey, draftQueueProjectHash, withoutBgSendFields, isDelivered, isMsgUuid, firstDeliverableIndex, firstSteerableIndex, orderQueue, placeLocal, DELIVERY_UNCONFIRMED } from '../utils/steerQueue.js';
import { newDeliveryUuid, deliveryUuids, requestDeliver, requestSteer, requestWithdraw, requestPromote, requestStatus, withdrawResultOf, decideAfterDeliver, decideAfterSteer, decideAfterPromote, decideAfterWithdraw, decideAfterStatus, decideRecheck, RECONCILE_RETRY_MS, RECONCILE_HOLD_LIMIT, RECONCILE_MAX_WAIT_MS, QUEUE_UUIDS_MAX } from '../utils/nativeQueue.js';
import { isValidContextResponse, shouldReplaceContextCache } from '../utils/contextCache.js';
import { reducePinned, initialExpandedProjects, toggleExpanded, mergeSessionList, mergeHiddenOrder, DEFAULT_SIDEBAR_FILTERS } from '../utils/projectPanel.js';
import { mergeProviderLists } from '../utils/providerList.js';
import {
  appendAgentModel, isRealModelName, agentStreamMark,
  CONTROLLED_PROMPT_MAX_CHARS, sanitizeUserFollowupText, subagentDraftKey,
  resolveReopenedAgentOrigKey, collectFollowupDeadlockRollbacks,
} from '../utils/agentView.js';
import { invalidateWorkflowSnapshotCache } from '../utils/workflowView.js';
import { fetchProviderList } from '../utils/providerListFetch.js';
import { HOME_DRAFT_BINDING_KEY } from '../utils/sessionProviderModel.js';
import { attachmentMetaForPersistence, attachmentSidecarNotice, draftSidecarBindingsForSessions, recoverAttachmentSidecarBindings, writeDraftAttachmentsMirror, readDraftAttachmentsMirror, moveDraftAttachmentsMirror, findMissingUploads, newDraftAttachmentId } from '../utils/attachments.js';
import {
  CONTEXT_CHIP_LIMITS,
  normalizeContextChip,
  serializeDraftChipsMirror,
} from '../utils/contextChips.js';
import { removeChipWithRestoredGroupSync } from '../utils/contextChipEnvelope.js';
import {
  bumpCanvasRecomposeGen,
  clearCanvasRecomposeGen,
  composeAnnotatedImage,
  isLatestCanvasRecomposeGen,
  runGuardedCanvasRecompose,
} from '../utils/canvasCompose.js';
import {
  buildProposalFetchOptions,
  getCuGrantToken,
  isTauriWindow,
  loadCuGrantTokenFromTauri,
} from '../utils/cuGrantToken.js';

export { bumpCanvasRecomposeGen, isLatestCanvasRecomposeGen, clearCanvasRecomposeGen };

/**
 * r366: 跨 Worktree 子会话统一辅助函数（与服务端 side-branches.js 口径完全一致）。
 * - resolveBranchProjectHash: 子会话自身所在项目 hash（可能指向独立 Worktree）。
 * - resolveParentProjectHash: 母会话所在项目 hash（缺省回退 branch.projectHash 保 r345/r365 兼容）。
 * - isBranchOfParent: 判定支线是否归属指定母会话与母项目。
 */
export function resolveBranchProjectHash(branch) {
  return typeof branch?.projectHash === 'string' ? branch.projectHash : '';
}

export function resolveParentProjectHash(branch) {
  if (typeof branch?.parentProjectHash === 'string' && branch.parentProjectHash) {
    return branch.parentProjectHash;
  }
  return resolveBranchProjectHash(branch);
}

export function isBranchOfParent(branch, parentSessionId, parentProjectHash = null) {
  if (!branch || typeof branch !== 'object') return false;
  const pid = typeof parentSessionId === 'string' ? parentSessionId.trim().toLowerCase() : '';
  const bPid = typeof branch.parentSessionId === 'string' ? branch.parentSessionId.trim().toLowerCase() : '';
  if (!pid || !bPid || pid !== bPid) return false;
  if (parentProjectHash !== null && parentProjectHash !== undefined && parentProjectHash !== '') {
    return resolveParentProjectHash(branch) === String(parentProjectHash);
  }
  return true;
}

export const EMPTY_CONTEXT_CHIPS = Object.freeze([]);
export const EMPTY_SDK_SESSION_STATE = Object.freeze({});
const LAST_WS_SEQ_MAX = 256;
const lastWsSeqBySid = new Map(); // normalized sessionIdLower -> latest monotonic wsSeq

function normSidKey(sid) {
  return typeof sid === 'string' ? sid.trim().toLowerCase() : '';
}

function hasPendingDelete(set, sid) {
  if (!(set instanceof Set) || set.size === 0 || typeof sid !== 'string' || !sid) return false;
  if (set.has(sid)) return true;
  const low = normSidKey(sid);
  if (!low) return false;
  for (const item of set) {
    if (normSidKey(item) === low) return true;
  }
  return false;
}

function findMatchingKey(obj, lowKey) {
  if (!obj || typeof obj !== 'object' || !lowKey) return null;
  if (Object.prototype.hasOwnProperty.call(obj, lowKey)) return lowKey;
  for (const k of Object.keys(obj)) {
    if (normSidKey(k) === lowKey) return k;
  }
  return null;
}

function deleteMatchingKeys(obj, lowKey) {
  let deleted = false;
  for (const k of Object.keys(obj)) {
    if (normSidKey(k) === lowKey) {
      delete obj[k];
      deleted = true;
    }
  }
  return deleted;
}

function getWsSeqForSid(sid) {
  const low = normSidKey(sid);
  return low ? (lastWsSeqBySid.get(low) || 0) : 0;
}

function rememberWsSeq(sid, seq) {
  const low = normSidKey(sid);
  if (!low) return;
  if (lastWsSeqBySid.has(low)) lastWsSeqBySid.delete(low);
  lastWsSeqBySid.set(low, seq);
  if (lastWsSeqBySid.size > LAST_WS_SEQ_MAX) {
    const oldest = lastWsSeqBySid.keys().next().value;
    if (oldest !== undefined) lastWsSeqBySid.delete(oldest);
  }
}

export function _resetSdkStateSeqForTest() {
  lastWsSeqBySid.clear();
}
const pendingCanvasRecomposes = new Map(); // key -> Set<Promise>

export function registerPendingCanvasRecompose(key, promise) {
  if (!key || !promise) return;
  let setForKey = pendingCanvasRecomposes.get(key);
  if (!setForKey) {
    setForKey = new Set();
    pendingCanvasRecomposes.set(key, setForKey);
  }
  setForKey.add(promise);
  promise.finally(() => {
    setForKey.delete(promise);
    if (setForKey.size === 0) pendingCanvasRecomposes.delete(key);
  });
}

export async function waitForPendingCanvasRecompose(key) {
  let rounds = 0;
  while (rounds < 16) {
    const setForKey = pendingCanvasRecomposes.get(key);
    if (!setForKey || setForKey.size === 0) return;
    await Promise.allSettled([...setForKey]);
    rounds += 1;
  }
}
import { rotatedPaneGenerations } from '../utils/sessionFlowIdentity.js';
import { createStreamCommit } from '../utils/streamCommit.js';
import { freeInputHistoryAndRetry } from '../utils/inputHistory.js';
import { isRecentlyDeleted } from '../utils/recentlyDeletedSessions.js';
import {
  HISTORY_LOADED_MAX,
  HISTORY_PAGE_SIZE,
  HISTORY_PANE_SLOTS,
  historyFetchLimit,
  resolveSessionFetchLimit,
  historyMessageKey,
  historyTabIndex,
  isHistoryJumpCurrent,
  isHistoryRequestCurrent,
  nextHistoryJumpSeq,
  nextHistoryRequestSeq,
  prependOlderMessages,
  reconcileRefreshedMessages,
  resetHistoryJumpSeq,
  resetHistoryRequestSeq,
  resolveHistoryPagingFlags,
  trimRecentMessages,
} from '../utils/historyPaging.js';
import { sessionHistoryCache } from '../utils/sessionHistoryCache.js';

const recoverDraftSidecarsFromSessions = (sessions, projectHash) => (
  recoverAttachmentSidecarBindings(draftSidecarBindingsForSessions(sessions, projectHash))
);

// ── r168:历史请求作废即取消 ────────────────────────────────────────────────
// 每窗格两条历史请求线(refresh = fetchMessages,older = loadOlderMessages)各自在飞请求的
// 取消控制器,与请求代号同步作废:同线新请求领号时取消旧的;切会话 / 清空 / 关窗格
// (invalidateHistoryRequests)时两条线一起取消。为什么必须取消:Chromium 内核里没读完的
// 大响应会一直占着与后端的连接(同一后端最多 6 条),攒满后后续请求全部排队,会话区一直
// 转圈;取消后后端也会因对方断开而提前停手。
// 放模块级而不放 store:控制器不可序列化,增删也不该触发订阅者重渲染。
// 格数与窗格下标的夹取规则取自 historyPaging.js(与请求代号表同一处定义)。
const historyInFlight = Array.from({ length: HISTORY_PANE_SLOTS }, () => ({ refresh: null, older: null, jump: null }));
let _hiddenProjectsInFlight = null;

/** r364: 单源全量 remoteAuth -> 隔离作用域派生（与 swrCache.js 共享同一口径）。 */
export function deriveAuthScopeFromState(state) {
  const ra = state?.remoteAuth;
  if (!ra?.resolved) return 'pending';
  if (ra.isLocal === true) return 'local';
  if (ra.viaTunnel) return `tunnel:${ra.accessProfile || 'restricted'}`;
  return `remote:${ra.accessProfile || 'lan'}`;
}

const authScopeListeners = new Set();
let lastDispatchedAuthScope = 'pending';

export function subscribeAuthScopeChange(listener) {
  if (typeof listener !== 'function') return () => {};
  authScopeListeners.add(listener);
  return () => { authScopeListeners.delete(listener); };
}

export function dispatchAuthScopeChange(nextScope) {
  const norm = typeof nextScope === 'string' && nextScope.trim()
    ? (nextScope.trim() === 'lan-parity' ? 'local' : nextScope.trim())
    : 'pending';
  if (norm === lastDispatchedAuthScope) return false;
  const prev = lastDispatchedAuthScope;
  lastDispatchedAuthScope = norm;
  for (const fn of [...authScopeListeners]) {
    try { fn(norm, prev); } catch {}
  }
  return true;
}

export function getCurrentAuthScope() {
  return lastDispatchedAuthScope;
}

export const HIDDEN_PROJECTS_CACHE_KEY = 'cgui-hidden-projects-cache';

export function readHiddenProjectsCache(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  try {
    const raw = storage.getItem(HIDDEN_PROJECTS_CACHE_KEY);
    if (raw == null) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string' && x.trim().length > 0)) {
      try { storage.removeItem?.(HIDDEN_PROJECTS_CACHE_KEY); } catch {}
      return null;
    }
    return parsed;
  } catch {
    try { storage.removeItem?.(HIDDEN_PROJECTS_CACHE_KEY); } catch {}
    return null;
  }
}

// sessionId + seq 记下这条请求是谁:fetchMessages 的 skipIfInFlight 据此判断"本窗格本会话
// 已有一条仍有效的刷新在路上"。
function beginHistoryRequest(tab, lane, sessionId, seq) {
  const slot = historyInFlight[historyTabIndex(tab)];
  slot[lane]?.controller.abort();
  const controller = new AbortController();
  slot[lane] = { controller, sessionId, seq };
  return controller;
}

function endHistoryRequest(tab, lane, controller) {
  const slot = historyInFlight[historyTabIndex(tab)];
  if (slot[lane]?.controller === controller) slot[lane] = null;
}

// 本窗格登记的那条刷新是否仍有效:没被取消、代号仍是最新、窗格仍停在它的会话上(与
// fetchMessages 里 stillCurrent 同口径)。有效的那条落地或再被作废时,会自己收 tab 0 的 loading。
function hasLiveHistoryRefresh(state, tab) {
  const inFlight = historyInFlight[historyTabIndex(tab)].refresh;
  return !!inFlight && !inFlight.controller.signal.aborted
    && isHistoryRequestCurrent(state.historyReqSeqByTab, tab, inFlight.sessionId, 'refresh', inFlight.seq)
    && state.paneSessions[tab]?.sessionId === inFlight.sessionId;
}

function hasLiveHistoryJump(state, tab, sessionId = null) {
  const idx = historyTabIndex(tab);
  const inFlight = historyInFlight[idx].jump;
  if (!inFlight || inFlight.controller.signal.aborted) return false;
  if (sessionId && inFlight.sessionId !== sessionId) return false;
  return isHistoryJumpCurrent(state.historyJumpSeqByTab, idx, inFlight.sessionId, inFlight.seq)
    && state.paneSessions[idx]?.sessionId === inFlight.sessionId;
}

function withHistoryLoad(state, tab, value) {
  const arr = [...(state.historyLoadByTab || [null, null, null, null, null, null])];
  arr[tab] = value;
  return arr;
}

function withPaneTurnIndex(state, tab, value) {
  const arr = [...(state.paneTurnIndexByTab || [null, null, null, null, null, null])];
  arr[tab] = value;
  return arr;
}

function withHistoryJumpState(state, tab, value) {
  const arr = [...(state.historyJumpStateByTab || [null, null, null, null, null, null])];
  arr[tab] = value;
  return arr;
}

function noteHistoryLoadFailure(get, set, tab, sessionId, kind) {
  const st = get();
  const cur = st.historyLoadByTab?.[tab] || null;
  if (cur && cur.sessionId === sessionId && cur.ok) return;
  const shown = st.paneMessagesSid?.[tab] === sessionId && Array.isArray(st.paneMessages?.[tab]) && st.paneMessages[tab].length > 0;
  if (shown) return;
  set({ historyLoadByTab: withHistoryLoad(st, tab, { sessionId, failed: kind }) });
}

function abortHistoryLaneInStore(get, set, tab, lane) {
  const idx = historyTabIndex(tab);
  const slot = historyInFlight[idx];
  if (slot[lane]) {
    try { slot[lane].controller.abort(); } catch {}
    slot[lane] = null;
  }
  const st = get();
  if (lane === 'jump') {
    set({
      historyJumpSeqByTab: resetHistoryJumpSeq(st.historyJumpSeqByTab, idx),
      historyJumpStateByTab: withHistoryJumpState(st, idx, null),
    });
    return;
  }
  const sid = st.paneSessions?.[idx]?.sessionId || null;
  const req = nextHistoryRequestSeq(st.historyReqSeqByTab, idx, sid, lane);
  set({ historyReqSeqByTab: req.seqs });
}

function invalidateHistoryRequests(seqs, tab) {
  const idx = historyTabIndex(tab);
  const slot = historyInFlight[idx];
  for (const lane of ['refresh', 'older', 'jump']) {
    if (slot[lane]) {
      try { slot[lane].controller.abort(); } catch {}
      slot[lane] = null;
    }
  }
  return resetHistoryRequestSeq(seqs, idx);
}

function invalidateAllThreeLanesPatch(cur, tab) {
  const idx = historyTabIndex(tab);
  return {
    historyReqSeqByTab: invalidateHistoryRequests(cur.historyReqSeqByTab, idx),
    historyJumpSeqByTab: resetHistoryJumpSeq(cur.historyJumpSeqByTab, idx),
    historyJumpStateByTab: withHistoryJumpState(cur, idx, null),
  };
}

// r364: 统一 403 全局权限撤销清理（覆盖 fetchMessages / loadOlderMessages / jumpToHistoryTurn / exitAnchorToTail 四条路径）：
// 清空全部最多 15 条已缓存会话与 64 条窗格滚位、递增 scopeEpoch、中止全 6 窗格三线在途请求、清空全 6 窗格旧数据，
// 并将触发 403 的当前窗格置为 failed:'forbidden'，同步派发 cgui:reconcile-auth 触发 /api/auth-status 对账。
function applyForbiddenRevocationInStore(get, set, tab, sessionId) {
  const idx = historyTabIndex(tab);
  sessionHistoryCache.revokeAll();
  const st = get();
  let reqSeqs = st.historyReqSeqByTab;
  let jumpSeqs = st.historyJumpSeqByTab;
  for (let i = 0; i < HISTORY_PANE_SLOTS; i += 1) {
    reqSeqs = invalidateHistoryRequests(reqSeqs, i);
    jumpSeqs = resetHistoryJumpSeq(jumpSeqs, i);
  }
  const nextSids = [null, null, null, null, null, null];
  const nextLoad = [null, null, null, null, null, null];
  if (sessionId) {
    nextSids[idx] = sessionId;
    nextLoad[idx] = { sessionId, failed: 'forbidden' };
  }
  set({
    paneMessages: [[], [], [], [], [], []],
    messages: [],
    paneMessagesSid: nextSids,
    paneTurnIndexByTab: [null, null, null, null, null, null],
    historyPagingByTab: [null, null, null, null, null, null],
    historyLoadByTab: nextLoad,
    historyJumpStateByTab: [null, null, null, null, null, null],
    historyReqSeqByTab: reqSeqs,
    historyJumpSeqByTab: jumpSeqs,
    usageTotalsBySession: {},
    historyStatsBySession: {},
    inheritanceSummaryBySession: {},
    loading: false,
  });
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try { window.dispatchEvent(new CustomEvent('cgui:reconcile-auth')); } catch {}
  }
}

// r364: 统一 404 外部删除收口（四条历史读取路径共用）：精准驱逐该会话缓存与滚位并清空当前窗格旧消息。
function applySessionNotFoundInStore(get, set, tab, sessionId, projectHash) {
  const idx = historyTabIndex(tab);
  sessionHistoryCache.invalidateSession(sessionId, projectHash);
  const curSt = get();
  const nextMsgs = [...curSt.paneMessages];
  nextMsgs[idx] = [];
  const nextSids = [...curSt.paneMessagesSid];
  nextSids[idx] = sessionId;
  const nextPaging = [...(curSt.historyPagingByTab || [null, null, null, null, null, null])];
  nextPaging[idx] = null;
  const errPatch = {
    paneMessages: nextMsgs,
    paneMessagesSid: nextSids,
    historyPagingByTab: nextPaging,
    paneTurnIndexByTab: withPaneTurnIndex(curSt, idx, null),
    historyLoadByTab: withHistoryLoad(curSt, idx, { sessionId, failed: 'not_found' }),
  };
  if (idx === 0) {
    errPatch.messages = [];
    errPatch.loading = false;
  }
  set(errPatch);
}

function buildCacheHydrationPatch(cur, tab, session) {
  const sid = session?.sessionId || null;
  const ph = session?.projectHash || null;
  if (!sid || !ph || session?.draft) return null;
  const hit = sessionHistoryCache.peek(ph, sid);
  if (!hit || hit.paging?.anchorMode === true) return null;

  const msgs = [...cur.paneMessages];
  msgs[tab] = hit.messages;
  const sids = [...cur.paneMessagesSid];
  sids[tab] = sid;
  const paging = [...(cur.historyPagingByTab || [null, null, null, null, null, null])];
  paging[tab] = hit.paging
    ? { ...hit.paging, sessionId: sid, loading: false, anchorMode: false, hasNewer: false }
    : {
        sessionId: sid,
        hasMore: false,
        beforeCursor: 0,
        loaded: hit.messages.length,
        total: hit.messages.length,
        loading: false,
        capped: false,
        anchorMode: false,
        hasNewer: false,
      };
  const turnIndices = [...(cur.paneTurnIndexByTab || [null, null, null, null, null, null])];
  turnIndices[tab] = Array.isArray(hit.turnIndex)
    ? {
        sessionId: sid,
        turnIndex: hit.turnIndex,
        turnIndexTotal: Number.isInteger(hit.turnIndexTotal) ? hit.turnIndexTotal : hit.turnIndex.length,
        turnIndexTruncated: hit.turnIndexTruncated === true,
      }
    : null;

  const patch = {
    paneMessages: msgs,
    paneMessagesSid: sids,
    historyPagingByTab: paging,
    paneTurnIndexByTab: turnIndices,
    historyLoadByTab: withHistoryLoad(cur, tab, { sessionId: sid, ok: true }),
  };
  if (tab === 0) {
    patch.messages = hit.messages;
    patch.loading = false;
  }
  if (hit.usageTotals) {
    patch.usageTotalsBySession = { ...cur.usageTotalsBySession, [sid]: hit.usageTotals };
  }
  if (hit.historyStats) {
    patch.historyStatsBySession = { ...cur.historyStatsBySession, [sid]: hit.historyStats };
  }
  if (hit.inheritanceSummary) {
    patch.inheritanceSummaryBySession = { ...cur.inheritanceSummaryBySession, [sid]: hit.inheritanceSummary };
  } else if (cur.inheritanceSummaryBySession && Object.prototype.hasOwnProperty.call(cur.inheritanceSummaryBySession, sid)) {
    const nextInh = { ...cur.inheritanceSummaryBySession };
    delete nextInh[sid];
    patch.inheritanceSummaryBySession = nextInh;
  }
  return patch;
}

// 判为过期 / 不再读取的响应:先取消响应体再放手,别让它占着连接直到整个响应传完。
function discardHistoryResponse(res, controller) {
  try {
    const pending = res?.body?.cancel?.();
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch { /* 响应体已被读取 / 锁定:没有可取消的 */ }
  controller.abort();
}

// ── 启动期请求去重(只合并「同一时刻的同一读请求」,不是结果缓存)──────────────
// 启动时 /api/projects 被两个调用点各拉一次(UnifiedSidebar 与 App),同一 hash 的
// sessions 也有两个并发调用点(fetchSessions / fetchSessionsForPanel)—— 服务端要为此
// 白扫两遍磁盘。这里让同刻重复的调用共享同一次网络往返:
//   · 结束即清(无论成败),**不跨时间**:写操作后该刷新的照旧刷新,watcher 600 ms 兜底。
//   · 只共享往返,不共享写回:两个 sessions 消费者拿同一份响应体走各自的分支
//     (silent 语义、403 分支、错误态按 hash 隔离、mergeSessionList 身份复用全部不变)。
const inflightReqs = new Map();
function dedupeRequest(key, run) {
  const inflight = inflightReqs.get(key);
  if (inflight) return inflight;
  const p = (async () => {
    try { return await run(); } finally { inflightReqs.delete(key); }
  })();
  inflightReqs.set(key, p);
  return p;
}
/** /api/projects/:hash/sessions 的网络往返(同 hash 并发共享);调用方各自处理响应。 */
function fetchSessionsResponse(projectHash) {
  return dedupeRequest(`sessions:${projectHash}`, async () => {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectHash)}/sessions`);
    return { res, data: await res.json().catch(() => null) };
  });
}

// r398 M2: 统一业务 HTTP 401 认证吊销处理（与 WS 4001/session_revoked 共用 cgui:session-revoked 事件，
// 500ms 同源去重防并发请求风暴；登录成功后在 applyBootstrapSnapshot 清零冷却）。
let lastUnauthorizedDispatchAt = 0;
const UNAUTHORIZED_DISPATCH_COOLDOWN_MS = 500;

export function resetUnauthorizedDispatchCooldown() {
  lastUnauthorizedDispatchAt = 0;
}

export function handleUnauthorizedResponse(res, { source = 'http' } = {}) {
  if (!res || Number(res.status) !== 401) return false;
  const now = Date.now();
  if (now - lastUnauthorizedDispatchAt >= UNAUTHORIZED_DISPATCH_COOLDOWN_MS) {
    lastUnauthorizedDispatchAt = now;
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try {
        const ev = typeof CustomEvent === 'function'
          ? new CustomEvent('cgui:session-revoked', { detail: { code: 401, reason: 'http_401', source } })
          : { type: 'cgui:session-revoked', detail: { code: 401, reason: 'http_401', source } };
        window.dispatchEvent(ev);
      } catch {}
    }
  }
  return true;
}

// Re-exported so existing importers (App.jsx) keep working; the list and its
// css-resolution logic now live in utils/systemFonts.js alongside the enumeration.
export { FONT_OPTIONS };

// Helper: read JSON from localStorage with fallback.
const readLs = (key, fallback) => {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch { return fallback; }
};
const writeLs = (key, val) => {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
};
const writeLsIfChanged = (key, val) => {
  if (typeof localStorage === 'undefined') return;
  try {
    const serialized = JSON.stringify(val);
    if (localStorage.getItem(key) === serialized) return;
    localStorage.setItem(key, serialized);
  } catch {}
};

// r365: 纯内存草稿支线身份、Web Storage 隔离、远端权限全正向白名单与创建中止表
export function isSideBranchDraftSession(s) {
  return Boolean(s && s.sideBranchDraft === true && !s.sessionId);
}

export function isEphemeralDraftKey(key) {
  return typeof key === 'string' && key.startsWith('sb-draft:');
}

export function canPromoteSideBranchByAuth(remoteAuth) {
  if (!remoteAuth || remoteAuth.resolved !== true) return false;
  return remoteAuth.isLocal === true || remoteAuth.accessProfile === 'lan-parity';
}

export function canCreateSideBranchByAuth(remoteAuth) {
  if (!remoteAuth || remoteAuth.resolved !== true) return false;
  return remoteAuth.isLocal === true
    || remoteAuth.accessProfile === 'lan-parity'
    || remoteAuth.accessProfile === 'standard';
}

export function mustForceNoToolsByAuth(remoteAuth) {
  if (!remoteAuth || remoteAuth.resolved !== true) return true;
  return remoteAuth.isLocal !== true && remoteAuth.accessProfile !== 'lan-parity';
}

export function hasAnySideBranchDraftPane(state) {
  const count = Math.max(1, Math.min(6, (state?.paneCount | 0) || 1));
  const panes = state?.paneSessions || [];
  for (let i = 0; i < count; i += 1) {
    if (isSideBranchDraftSession(panes[i])) return true;
  }
  return false;
}

export function isSideBranchDraftDirty(state, session) {
  if (!isSideBranchDraftSession(session)) return false;
  if (session.dirty === true) return true;
  const key = `sb-draft:${session.draftId}`;
  const atts = state?.draftAttachments?.[key];
  if (Array.isArray(atts) && atts.length > 0) return true;
  const chips = state?.draftContextChips?.[key];
  if (Array.isArray(chips) && chips.length > 0) return true;
  return false;
}

const sideBranchDraftAbortMap = new Map(); // draftId -> AbortController
const sideBranchDraftAbortedIds = new Set(); // 已触发主动中止的 draftId（防 abort 后响应瞬间返回误绑定）

export function registerSideBranchDraftAbort(draftId, controller) {
  if (!draftId || !controller) return;
  sideBranchDraftAbortedIds.delete(draftId);
  sideBranchDraftAbortMap.set(draftId, controller);
}

export function unregisterSideBranchDraftAbort(draftId, controller = null) {
  if (!draftId) return;
  if (!controller || sideBranchDraftAbortMap.get(draftId) === controller) {
    sideBranchDraftAbortMap.delete(draftId);
  }
}

export function hasSideBranchDraftAbort(draftId) {
  return Boolean(draftId && sideBranchDraftAbortMap.has(draftId));
}

export function wasSideBranchDraftAborted(draftId) {
  return Boolean(draftId && sideBranchDraftAbortedIds.has(draftId));
}

export function clearSideBranchDraftAborted(draftId) {
  if (draftId) sideBranchDraftAbortedIds.delete(draftId);
}

const MAX_ABORTED_DRAFT_IDS = 200;

export function abortSideBranchDraftCreation(draftId) {
  if (!draftId) return false;
  sideBranchDraftAbortedIds.add(draftId);
  if (sideBranchDraftAbortedIds.size > MAX_ABORTED_DRAFT_IDS) {
    for (const oldId of sideBranchDraftAbortedIds) {
      if (sideBranchDraftAbortedIds.size <= MAX_ABORTED_DRAFT_IDS) break;
      if (oldId !== draftId && !sideBranchDraftAbortMap.has(oldId)) {
        sideBranchDraftAbortedIds.delete(oldId);
      }
    }
  }
  const ctrl = sideBranchDraftAbortMap.get(draftId);
  if (ctrl) {
    sideBranchDraftAbortMap.delete(draftId);
    try { ctrl.abort(); } catch {}
    return true;
  }
  return false;
}

export async function compensateDeleteOrphanBranch(sessionId, projectHash) {
  if (!sessionId || !projectHash) return;
  const st = useStore.getState();
  if (!canPromoteSideBranchByAuth(st.remoteAuth)) return;
  try {
    await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}?projectHash=${encodeURIComponent(projectHash)}`,
      { method: 'DELETE' },
    );
  } catch { /* 容错 403/404/网络错 */ }
}

let lastRealActiveTabIndex = 0;

/**
 * r365: Web Storage 草稿投影写出口 + 序列化等值比较短路：
 * - 剔除所有纯内存草稿支线窗格；
 * - 剔除后剩 0 窗格（如单屏打开草稿）跳过全部写盘；
 * - 剩 >=1 窗格重算 paneCount、夹紧 activeTabIndex、回落 selectedSession；
 * - 与既有存储序列化逐字相等时短路零写入。
 */
function persistPaneLayoutProjected(state) {
  if (typeof localStorage === 'undefined' || !state) return;
  const count = Math.max(1, Math.min(6, (state.paneCount | 0) || 1));
  const panes = Array.isArray(state.paneSessions) ? state.paneSessions : [];
  const visible = panes.slice(0, count);
  const realEntries = [];
  for (let i = 0; i < visible.length; i += 1) {
    if (!isSideBranchDraftSession(visible[i])) {
      realEntries.push({ origIdx: i, sess: visible[i] });
    }
  }
  if (realEntries.length === 0) return;

  const projectedCount = realEntries.length;
  const projectedSessions = realEntries.map((e) => e.sess);
  while (projectedSessions.length < 6) projectedSessions.push(null);

  const rawActive = Math.max(0, Math.min(count - 1, state.activeTabIndex | 0));
  const activeSess = visible[rawActive];
  let projectedActive;
  if (!isSideBranchDraftSession(activeSess)) {
    const mapped = realEntries.findIndex((e) => e.origIdx === rawActive);
    projectedActive = mapped >= 0 ? mapped : Math.min(rawActive, projectedCount - 1);
    lastRealActiveTabIndex = projectedActive;
  } else {
    const parentLow = String(activeSess.parentSessionId || '').toLowerCase();
    const parentIdx = parentLow
      ? realEntries.findIndex((e) => e.sess?.sessionId && String(e.sess.sessionId).toLowerCase() === parentLow)
      : -1;
    projectedActive = parentIdx >= 0
      ? parentIdx
      : Math.max(0, Math.min(projectedCount - 1, lastRealActiveTabIndex));
  }

  writeLsIfChanged('cgui-pane-count', projectedCount);
  writeLsIfChanged('cgui-active-tab-index', projectedActive);
  writeLsIfChanged('cgui-pane-sessions', projectedSessions);
  writeLsIfChanged('cgui-selected-session', projectedSessions[0]);
}

function buildSideBranchPairWeights(branchPaneIdx, ratio = readSideBranchSplitRatio()) {
  const safeRatio = Number.isFinite(ratio) ? ratio : DEFAULT_SIDE_BRANCH_SPLIT_RATIO;
  const mainRatio = Math.round((1 - safeRatio) * 10000) / 10000;
  return branchPaneIdx === 0 ? [safeRatio, mainRatio] : [mainRatio, safeRatio];
}
// r247:输入框附件草稿的恢复登记,只在本次页面运行内有效。会话键 → { promise, lost, taken }:每个键只从本地存储镜像
// 恢复一次;lost 是恢复不了的个数,由之后显示这个会话的输入框取走、提示一次(恢复完成时原来的输入框可能已切走或被重挂载)。
const draftAttachmentRestores = new Map();
// 数组类字段:只防解析错不够,残留对象/字符串(旧版格式漂移/手改)会让 .filter/.map 崩(判官 B#4)。
const readLsArr = (key) => { const v = readLs(key, []); return Array.isArray(v) ? v : []; };

// r11-②:启动是否恢复上次会话(默认否 → 进 Home)。裸字符串旗标,非 JSON(与
// SettingsPanel 的 RestoreLastSessionToggle 同一 key/口径)。
const RESTORE_LAST_ON_BOOT = (() => {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem('cgui-restore-last-session') === '1'; }
  catch { return false; }
})();

// 分屏布局的两个持久化键**互相约束**:activeTabIndex 必须落在 [0, paneCount-1]。
// 其余三个写入点(setPaneCount / closePane / setActiveTabIndex)都夹紧了,只有启动
// 水合这处原来只校验 0..5 —— 陈旧存储(旧版开着 6 窗格、这次启动 paneCount=1)或手改
// 存储会让聚焦索引指向一个不存在的窗格,而 Home 的默认目录正是读
// paneSessions[activeTabIndex] → 新建会话开到另一个窗格的项目里(r25-②)。
// 在这里夹一次,所有读 activeTabIndex 的地方(渲染/快捷键/setPaneSession)一并封死。
const INITIAL_PANE_COUNT = (() => {
  const n = parseInt(readLs('cgui-pane-count', 1), 10);
  return Number.isFinite(n) && n >= 1 && n <= 6 ? n : 1;
})();
const INITIAL_ACTIVE_TAB = (() => {
  const n = parseInt(readLs('cgui-active-tab-index', 0), 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, INITIAL_PANE_COUNT - 1) : 0;
})();

// r302: 置顶与侧栏视图偏好串行发送队列、单调写代际及按 ID/字段追踪已确认基线与最新意向
let pinnedFullSeq = 0;
const pinnedProjectSeq = new Map();
let pinOpSeq = 0;
let pinnedWriteGen = 0;
let pinnedWriteChain = Promise.resolve();
function enqueuePinnedWrite(task) {
  const run = pinnedWriteChain.then(task, task);
  pinnedWriteChain = run.then(() => {}, () => {});
  return run;
}
const inFlightSessionPinOps = new Map(); // sid -> { seq: number, desired: boolean, basePinned: boolean, baseMeta: object | null }
const inFlightProjectPinOps = new Map(); // hash -> { seq: number, desired: boolean, basePinned: boolean, baseExpanded: boolean }

let sidebarViewOpSeq = 0;
let sidebarViewWriteGen = 0;
let sidebarViewWriteChain = Promise.resolve();
function enqueueSidebarViewWrite(task) {
  const run = sidebarViewWriteChain.then(task, task);
  sidebarViewWriteChain = run.then(() => {}, () => {});
  return run;
}
const inFlightSidebarViewFields = new Map(); // field -> { seq: number, desired: any, base: any }
const SIDEBAR_VIEW_FIELDS = ['groupMode', 'sortMode', 'projectOrder', 'showAutomationSessions'];
let limitedPanelsGen = 0;

function reconcilePinnedWithInFlight(serverProjects, serverSessions) {
  const projSet = new Set(serverProjects);
  for (const [hash, op] of inFlightProjectPinOps.entries()) {
    if (op.desired) projSet.add(hash);
    else projSet.delete(hash);
  }
  const sessSet = new Set(serverSessions);
  for (const [sid, op] of inFlightSessionPinOps.entries()) {
    if (op.desired) sessSet.add(sid);
    else sessSet.delete(sid);
  }
  return {
    pinnedProjects: [...projSet],
    pinnedSessions: [...sessSet],
  };
}

function reconcileSidebarViewWithInFlight(view) {
  if (inFlightSidebarViewFields.size === 0) return view;
  const merged = { ...view };
  for (const [field, op] of inFlightSidebarViewFields.entries()) {
    merged[field] = op.desired;
  }
  return merged;
}

function normalizeSidebarViewClient(v, fallbackShowAuto = true) {
  const o = v && typeof v === 'object' ? v : {};
  return {
    groupMode: o.groupMode === 'single' ? 'single' : 'project',
    sortMode: o.sortMode === 'manual' ? 'manual' : 'recent',
    projectOrder: Array.isArray(o.projectOrder) ? o.projectOrder.filter((h) => typeof h === 'string' && h) : [],
    showAutomationSessions: typeof o.showAutomationSessions === 'boolean' ? o.showAutomationSessions : fallbackShowAuto,
  };
}

function toPinnedMetaEntry(s) {
  if (!s || typeof s !== 'object' || !s.sessionId) return null;
  if (s.accessDenied === true) {
    return {
      sessionId: s.sessionId,
      projectHash: typeof s.projectHash === 'string' ? s.projectHash : '',
      accessDenied: true,
    };
  }
  return {
    sessionId: s.sessionId,
    projectHash: s.projectHash || '',
    projectPath: s.projectPath || '',
    firstPrompt: s.firstPrompt || '',
    customTitle: s.customTitle || '',
    aiTitle: s.aiTitle || '',
    messageCount: s.messageCount,
    startTime: s.startTime || null,
    lastActivity: s.lastActivity || null,
    model: s.model ?? null,
    archived: !!s.archived,
    isAutomation: !!s.isAutomation,
  };
}

function samePinnedMetaEntry(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.sessionId === b.sessionId
    && a.projectHash === b.projectHash
    && a.projectPath === b.projectPath
    && a.firstPrompt === b.firstPrompt
    && a.customTitle === b.customTitle
    && a.aiTitle === b.aiTitle
    && a.messageCount === b.messageCount
    && a.startTime === b.startTime
    && a.lastActivity === b.lastActivity
    && a.model === b.model
    && !!a.archived === !!b.archived
    && !!a.isAutomation === !!b.isAutomation
    && !!a.accessDenied === !!b.accessDenied
  );
}

function projectPinnedMetaFromList(prevMeta, pinnedSessions, list) {
  if (!Array.isArray(pinnedSessions) || pinnedSessions.length === 0 || !Array.isArray(list) || list.length === 0) {
    return prevMeta;
  }
  const pinSet = new Set(pinnedSessions);
  let next = null;
  for (const s of list) {
    if (!s?.sessionId || !pinSet.has(s.sessionId)) continue;
    const entry = toPinnedMetaEntry(s);
    if (!entry) continue;
    const cur = prevMeta?.[s.sessionId];
    if (cur && samePinnedMetaEntry(cur, entry)) continue;
    if (!next) next = { ...(prevMeta || {}) };
    next[s.sessionId] = entry;
  }
  return next || prevMeta;
}

// Push one session-title change to the shared server store.
// Returns Promise<boolean> so callers can roll back optimistic metadata on failure.
const putCustomTitle = (sessionId, title) => (
  fetch('/api/prefs/custom-titles', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, title: title || '' }),
  }).then((r) => r.ok).catch(() => false)
);

// 审计批A2:会话级偏好(权限档/模型 pin/力度 pin)同步提交器。fire-and-forget,
// 失败静默不崩 UI —— 挂载/重连的 GET 收敛是兜底。in-flight 记账(收尾#3 计数化,
// 同键两连改时第一个 PUT 的 finally 不再误摘第二个在途的保护标签):广播/水合期间
// 不覆盖正在提交中的键,防「刚点的选择被旧广播闪回」。
const syncInFlight = createInFlightCounter(); // tag = `${kind}:${sessionId}`
// 直播子代理金额条目的上限(见 liveSubUsage)。一个子代理一条,完成才入表,正常规模是几十条。
const LIVE_SUB_USAGE_MAX = 500;
// 返回 Promise<boolean>(PUT 是否成功);现有 setter 调用点忽略返回值仍是
// fire-and-forget,首次迁移回推靠此判据门控 marker(低危#1)。
const putSessionSync = (kind, sessionId, value, { untracked = false } = {}) => {
  const tag = `${kind}:${sessionId}`;
  // outbox:先记账,ok 才清。seq 随记账拿到(untracked 的重放路径读当前 seq),
  // 响应回来只清"自己那次"的记账,过期响应不动新 pending。
  const seq = untracked ? pendingSeq.get(tag) : trackPending(kind, sessionId, value);
  syncInFlight.acquire(tag);
  return fetch('/api/prefs/session-sync', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, sessionId, value }),
  }).then((res) => { if (res.ok) clearPending(kind, sessionId, seq); return res.ok; })
    .catch(() => false).finally(() => syncInFlight.release(tag));
};

const DEFAULT_PERM_SYNC_KIND = 'defaultPermissionMode';
const DEFAULT_PERM_SYNC_KEY = '__global__';
const DEFAULT_PERM_FLIGHT_TAG = `${DEFAULT_PERM_SYNC_KIND}:${DEFAULT_PERM_SYNC_KEY}`;
const DEFAULT_PERM_REJECT_FALLBACK = '无法修改新建会话默认权限模式（当前连接可能处于只读或受限状态）';

// r346 R3: 单槽串行发送队列 + 独立未确认回滚基线 + 单调版本号：
// - 同一时刻最多 1 个 defaultPermissionMode PUT 在途，防连点乱序反超；
// - unconfirmedDefaultPermBase 记录本轮未获服务端确认前的稳定基线，防双 403 重叠或 5xx→403 时被乐观高风险档污染；
// - defaultPermVersion 在每次本地设置与远端同步落地时单调自增，防慢 GET 在 WS 收敛或后续 200 后倒覆状态。
let defaultPermFlight = null; // { latestMode, latestSeq, latestVersion, promise }
let unconfirmedDefaultPermBase = null;
let defaultPermVersion = 0;

async function syncServerDefaultPermissionModeAfterReject(errorText, sentSeq, expectedVersion, fallbackBase) {
  let rollbackMode = null;
  try {
    const r = await fetch('/api/prefs/session-sync');
    if (r.ok) {
      const d = await r.json().catch(() => null);
      if (d && typeof d.defaultPermissionMode === 'string' && PERMISSION_MODES.includes(d.defaultPermissionMode)) {
        rollbackMode = d.defaultPermissionMode;
      }
    }
  } catch {}
  // 消除 ABA 与 WS 收敛竞态：若期间启动了新 flight、seq 推进或版本号已变化（含 WS 广播落地），
  // 绝不用旧 GET 或旧错误倒覆新状态。
  if (
    defaultPermFlight
    || pendingSeq.get(DEFAULT_PERM_FLIGHT_TAG) !== sentSeq
    || defaultPermVersion !== expectedVersion
  ) {
    return;
  }
  const targetMode = rollbackMode || normalizeDefaultPermissionMode(fallbackBase);
  unconfirmedDefaultPermBase = null;
  writeLs('cgui-default-permission-mode', targetMode);
  useStore.setState({
    defaultPermissionMode: targetMode,
    permissionMode: targetMode,
    defaultPermissionModeError: errorText || DEFAULT_PERM_REJECT_FALLBACK,
  });
}

const putDefaultPermissionMode = (mode, { untracked = false, expectedVersion } = {}) => {
  const tag = DEFAULT_PERM_FLIGHT_TAG;
  if (defaultPermFlight) {
    // 建议-2：outbox 重放（untracked）遇在途 flight 直接复用，绝不覆写当前页最新意图。
    if (untracked) return defaultPermFlight.promise;
    const seq = trackPending(DEFAULT_PERM_SYNC_KIND, DEFAULT_PERM_SYNC_KEY, mode);
    defaultPermFlight.latestMode = mode;
    defaultPermFlight.latestSeq = seq;
    defaultPermFlight.latestVersion = expectedVersion ?? defaultPermVersion;
    return defaultPermFlight.promise;
  }
  const seq = untracked ? pendingSeq.get(tag) : trackPending(DEFAULT_PERM_SYNC_KIND, DEFAULT_PERM_SYNC_KEY, mode);
  const flight = {
    latestMode: mode,
    latestSeq: seq,
    latestVersion: expectedVersion ?? defaultPermVersion,
    promise: null,
  };
  defaultPermFlight = flight;
  syncInFlight.acquire(tag);

  flight.promise = (async () => {
    let lastOk = false;
    try {
      for (;;) {
        const sentMode = flight.latestMode;
        const sentSeq = flight.latestSeq;
        const sentVersion = flight.latestVersion;
        let res = null;
        try {
          res = await fetch('/api/prefs/session-sync', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ defaultPermissionMode: sentMode }),
          });
        } catch {
          lastOk = false;
        }

        if (res && res.ok) {
          clearPending(DEFAULT_PERM_SYNC_KIND, DEFAULT_PERM_SYNC_KEY, sentSeq);
          unconfirmedDefaultPermBase = sentMode;
          lastOk = true;
          if (flight.latestMode === sentMode && flight.latestSeq === sentSeq) {
            unconfirmedDefaultPermBase = null;
            useStore.setState({ defaultPermissionModeError: null });
          }
        } else if (res && (res.status === 400 || res.status === 403)) {
          // 确定性拒绝（参数非法或远端隧道只读/受限）：立即清除对应 seq 的 pending 防止毒化 outbox
          const body = await res.json().catch(() => null);
          const msg = (body && typeof body.error === 'string' && body.error.trim())
            ? body.error.trim()
            : (res.status === 403
              ? '当前连接处于受限/只读状态，不允许修改新建会话默认权限模式'
              : DEFAULT_PERM_REJECT_FALLBACK);
          clearPending(DEFAULT_PERM_SYNC_KIND, DEFAULT_PERM_SYNC_KEY, sentSeq);
          lastOk = false;
          if (flight.latestMode === sentMode && flight.latestSeq === sentSeq) {
            const fallbackBase = unconfirmedDefaultPermBase || 'default';
            defaultPermFlight = null;
            syncInFlight.release(tag);
            await syncServerDefaultPermissionModeAfterReject(msg, sentSeq, sentVersion, fallbackBase);
            return false;
          }
        } else {
          lastOk = false;
        }

        if (flight.latestMode !== sentMode || flight.latestSeq !== sentSeq) {
          continue;
        }
        return lastOk;
      }
    } finally {
      if (defaultPermFlight === flight) {
        defaultPermFlight = null;
        syncInFlight.release(tag);
      }
    }
  })();

  return flight.promise;
};

// ── 同步 outbox(调研③根修):同步 PUT 全是 fire-and-forget,写丢(开完开关立刻 Cmd+Q/
// 半死连接)服务端停留旧值,重启水合"服务端为准"把本地新值打回——1M 开关重启退回 200k
// 的根因。修法不是合并时猜新旧(无法区分"服务端没见过"与"对端已删除",会复活删除),
// 而是记账重放:写入先落 pending,PUT ok 才清;水合先重放 pending 再拉取,重放失败的键
// 合并时不被服务端覆盖。对端正常删除(其 PUT 成功,无 pending)不受影响。
const readPendingSync = () => readLs('cgui-sync-pending', {});
// 每 tag 一个单调 seq(内存态即可:pending 记账本身在 localStorage,seq 只用来识别
// "这条响应对应的是不是最后一次记账")。连拨竞态(判官重要项):1M 开→关,先发的
// "开"的 PUT 后回 ok,无值校验就把 pending 整条删了;此时后发的"关"若失败,已无人
// 重放 → 水合按服务端旧值把 UI 打回"开",正是 outbox 要根治的写丢在竞态窗口复活。
const pendingSeq = new Map();
const trackPending = (kind, sessionId, value) => {
  if (!sessionId) return null;
  const tag = `${kind}:${sessionId}`;
  const seq = (pendingSeq.get(tag) || 0) + 1;
  pendingSeq.set(tag, seq);
  const m = readPendingSync();
  m[tag] = value;
  writeLs('cgui-sync-pending', m);
  return seq;
};
// seq = 发请求时那次记账的序号;与当前不符 = 期间又写了新值,这条是过期响应,不清。
// (重放路径传发请求前读到的 seq;启动后从 localStorage 恢复的 pending 尚无 seq,
// 两侧同为 undefined 仍相等 → 照常清除,不回归。)
const clearPending = (kind, sessionId, seq) => {
  const tag = `${kind}:${sessionId}`;
  if (pendingSeq.get(tag) !== seq) return;
  const m = readPendingSync();
  // 不删 pendingSeq 条目:计数器必须对该 tag 单调递增。清空后重新从 1 起会让"刚清掉的
  // 那次"与"下一次记账"撞上同一个 seq,迟到的旧响应又能误清新 pending(每 tag 一个小整数,
  // 常驻内存开销可忽略)。
  if (tag in m) { delete m[tag]; writeLs('cgui-sync-pending', m); }
};
const pendingKeysOf = (kind) => new Set(
  Object.keys(readPendingSync()).filter((t) => t.startsWith(kind + ':')).map((t) => t.slice(kind.length + 1)),
);
// 重放全部 pending(context1m 走自己的端点,其余走 session-sync)。返回仍失败的 tag 集。
async function replayPendingSync() {
  const entries = Object.entries(readPendingSync());
  if (!entries.length) return new Set();
  const failed = new Set();
  await Promise.all(entries.map(async ([tag, value]) => {
    const i = tag.indexOf(':');
    const kind = tag.slice(0, i), sessionId = tag.slice(i + 1);
    const seq = pendingSeq.get(tag); // 重放期间用户又改了值 → 记账 seq 前移,重放的 ok 不清新 pending
    let ok = false;
    try {
      if (kind === 'context1m') {
        const r = await fetch('/api/prefs/context-1m', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, on: value === true }),
        });
        ok = r.ok;
      } else if (kind === DEFAULT_PERM_SYNC_KIND) {
        ok = PERMISSION_MODES.includes(value)
          ? await putDefaultPermissionMode(value, { untracked: true })
          : true;
      } else {
        ok = await putSessionSync(kind, sessionId, value, { untracked: true });
      }
    } catch {}
    if (ok) clearPending(kind, sessionId, seq); else failed.add(tag);
  }));
  return failed;
}

// Valid `--permission-mode` values per `claude --help`。
// P2.2:'auto' 为 SDK 原生自动档;是否显示由 useVisiblePermissionModes 门控
// (仅官方 Anthropic provider + 未记 auto-unavailable 标记)。
// 批O:'dontAsk'(不打扰)由服务端 autoDecide 模拟,不透传给 SDK(理由见 chat.js
// VALID_PERMISSION_MODES);对 provider 无要求,恒显示。
export const PERMISSION_MODES = VALID_PERMISSION_MODES;

const readPermissionModeBySession = () => sanitizePermissionModeBySession(readLs('cgui-perm-mode-by-session', {}));
const INITIAL_DEFAULT_PERMISSION_MODE = normalizeDefaultPermissionMode(
  readLs('cgui-default-permission-mode', 'default'),
);

// A1:切档 POST 送达为止重试(仿 respondPermission:失败快退避,1s/2s/4s/8s 封顶递增间隔;
// 单次请求超时 r151g 起为 30s —— 服务端最长要约 22s:复用热切 5 + 换模型 5 + 切档 10 +
// 回 200 前等档案落盘 2,排在别的切档后面还会更长)。裁决单点化后这条 POST 是切档生效+服务端重裁 pending 的唯一通道,半死连接
// 上 fire-and-forget 静默丢 = 切档不生效。
// 防乱序:每会话【串行化】—— 同会话永远只有一条在途请求;在途未 settle 时连切档只更新
// latestMode,在途 settle 后发现目标档已变再补发一次最新档。(cancelled 标志方案召不回
// 已发出的 fetch:快速连切 bypass→default 时旧 bypass 请求可在半死连接上迟到反超,
// slot.guiMode 错成 bypass、pending 被按 bypass 重裁全放行。串行化让新档必然在旧档
// settle 之后才发出,服务端按到达序处理即最终一致。)服务端对合法 body 只有三种终态:
// 200(送达,或会话闲置本无进程可送)、400(参数非法)、409(CLI guard 全拒),重试只在
// 网络失败时发生,必然收敛。
// ponytail: 客户端 30s abort 后请求仍可能被服务端迟处理,残余乱序窗口极窄;真踩到再上服务端单调 seq。
// r49b①:prevMode = 本次 flight 发起【前】该会话的档位(undefined = 原本没有会话级档位)。
// 服务端回 409(全部 slot 被 CLI guard 拒)时按它回滚,免得界面停在没生效的档上。
const modePostFlights = new Map(); // sessionId → { latestMode, prevMode }
export function hasInflightPermissionModeSwitch(sessionId) {
  return Boolean(sessionId && modePostFlights.has(sessionId));
}
async function postPermissionMode(sessionId, mode, prevMode) {
  const inflight = modePostFlights.get(sessionId);
  if (inflight) { inflight.latestMode = mode; return; } // 在途循环 settle 后补发最新档
  const flight = { latestMode: mode, prevMode };
  modePostFlights.set(sessionId, flight);
  try {
    let attempt = 0;
    // 逃逸口(判官 S4):无限重试没有终止条件——会话已删/服务端长死时循环空转一辈子。
    // 5 分钟上限:本地服务端真挂了整个 app 都不可用,到时未送达放弃即可(用户重切档会
    // 另起 flight;旧 flight 由 finally 清 Map,不挡新 flight)。
    const deadline = Date.now() + 5 * 60_000;
    for (;;) {
      const target = flight.latestMode;
      let delivered = false;
      try {
        const r = await fetch('/api/chat/permission-mode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, mode: target }),
          // r151g 项4:30s 比服务端最长的切档链路还宽(见上面的超时构成),让服务端的 409(含 CLI
          // 原文 / "切档请求超时")能送到界面,由既有回滚/提示逻辑显示,而不是 8s 就放弃重发。
          signal: AbortSignal.timeout(30_000),
        });
        // r49b①:服务端不再对切档失败谎报 200。409 = 该会话所有在跑进程都被 CLI 的
        // guardPermissionModeChange 拒了(auto 受模型门控、bypass 未带 dangerously-skip
        // 启动),这是终态:重试自愈不了,回滚档位并把 CLI 原文透给用户。
        let body = null;
        try { body = await r.json(); } catch {}
        if (r.status === 409 || r.status === 403 || (r.ok && body && body.ok === false)) {
          // 判官r49b / r345: 409 与 403(如支线越权 SIDE_BRANCH_PERMISSION_EXCEEDED)均为终态,不重试;
          // 在途期间用户又切了新档(latestMode 已变)→ 补发新意图,目标未变则回滚并展示提示。
          if (flight.latestMode !== target) { attempt = 0; continue; }
          useStore.getState().rollbackPermissionMode(sessionId, flight.prevMode,
            body?.error || body?.failed?.[0]?.error || '权限档位切换被拒绝');
          if (r.status === 403 && body?.code === 'SIDE_BRANCH_PERMISSION_EXCEEDED') {
            useStore.getState().showSideBranchNotice({
              tone: 'warn',
              text: body?.error || '支线会话权限档位不能超越所属主会话类别',
            });
          }
          return;
        }
        // r313:200 且 CLI 回执生效档位与请求目标不同 → 仅在无更新用户选择时静默校正选择器,绝不触发二次 POST。
        if (r.ok && typeof body?.effectiveMode === 'string' && PERMISSION_MODES.includes(body.effectiveMode) && body.effectiveMode !== target) {
          if (flight.latestMode === target) {
            const notice = body?.failed?.length
              ? body.failed[0].error
              : `权限档位已调整为 ${body.effectiveMode}（原请求 ${target}）`;
            useStore.getState().syncEffectivePermissionMode(sessionId, body.effectiveMode, notice);
          }
        } else if (r.ok && body?.failed?.length) {
          // 部分成功(有 slot 收下了):不回滚,但失败原文照报。
          useStore.getState().setPermissionModeNotice(sessionId, body.failed[0].error);
        }
        // 收敛判据【不能】要求 delivered>0:会话闲置时 attempted:0、本就无进程可送达,
        // 那不是失败,当成未送达会一路空转到 5 分钟上限。
        delivered = r.ok || r.status === 400; // 400=参数非法,重试无法自愈,视为终态
      } catch { /* 半死连接/超时,落到重试 */ }
      if (delivered) {
        if (flight.latestMode === target) return; // 送达且期间没再切档 → 收敛
        attempt = 0; // 期间又切了档:立即补发最新档,不背旧退避
        continue;
      }
      if (Date.now() > deadline) return;
      await new Promise((ok) => setTimeout(ok, Math.min(1_000 * 2 ** attempt, 8_000)));
      attempt++;
    }
  } finally {
    if (modePostFlights.get(sessionId) === flight) modePostFlights.delete(sessionId);
  }
}

// ── Theme families ───────────────────────────────────────────────
// Each family carries a light + dark variant. `id` is the data-cgui-theme
// value (empty = default Apple-system palette driven purely by data-theme).
// bg/bg2/fg/accent are preview swatch colors for the theme popover cards.
// r13-p2-4:展示名一律用中性描述词,不借用商标/产品名(Claude/OpenCode/GitHub/微信
// 等已改为色彩意象名)。id 保持不变 —— 已落 localStorage、prefs 与皮肤 manifest 的
// base 字段,改 id 会让用户已选主题与已装皮肤失配。
export const THEME_FAMILIES = [
  { id: 'default', name: '默认',
    light: { id: '', bg: '#FFFFFF', bg2: '#F6F6F7', fg: '#1A1A1A', accent: '#1A1A1A' },
    dark:  { id: '', bg: '#18181A', bg2: '#1F1F23', fg: '#F4F4F5', accent: '#F4F4F5' } },
  { id: 'opencode', name: '炭橘',
    light: { id: 'opencode-light', bg: '#F0F0F0', bg2: '#EAEAEA', fg: '#1A1A1A', accent: '#D2691E' },
    dark:  { id: 'opencode-dark',  bg: '#141414', bg2: '#050505', fg: '#EEEEEE', accent: '#FAB283' } },
  { id: 'claude', name: '暖陶',
    light: { id: 'claude-warm', bg: '#F2EDE3', bg2: '#E2DBCC', fg: '#1A1A1A', accent: '#D97757' },
    dark:  { id: 'claude-dark', bg: '#29251F', bg2: '#161412', fg: '#F5F0E8', accent: '#D97757' } },
  { id: 'wechat', name: '青碧',
    light: { id: 'wechat-light', bg: '#EDEDED', bg2: '#E3E3E3', fg: '#1A1A1A', accent: '#07C160' },
    dark:  { id: 'wechat-dark',  bg: '#1A1A1A', bg2: '#0D0D0D', fg: '#EDEDED', accent: '#07C160' } },
  { id: 'skyline', name: '晴空',
    light: { id: 'skyline-light', bg: '#EEF5FA', bg2: '#E4EFF6', fg: '#1F2E3A', accent: '#C8901E' },
    dark:  { id: 'skyline-dark',  bg: '#141E28', bg2: '#1C2A36', fg: '#E6EEF4', accent: '#F0C24E' } },
  // r325b: 完整恢复 11 套经典编程配色（浅/深变体 id 与 index.css 一字不改）
  { id: 'tokyonight', name: 'Tokyo Night',
    light: { id: 'tokyonight-day', bg: '#D5D6DB', bg2: '#C8C9CE', fg: '#3760BF', accent: '#2E7DE9' },
    dark:  { id: 'tokyonight',     bg: '#1E2030', bg2: '#16161E', fg: '#C8D3F5', accent: '#82AAFF' } },
  { id: 'nord', name: 'Nord',
    light: { id: 'nord-light', bg: '#E5E9F0', bg2: '#DDE3EC', fg: '#2E3440', accent: '#5E81AC' },
    dark:  { id: 'nord',       bg: '#3B4252', bg2: '#242933', fg: '#ECEFF4', accent: '#88C0D0' } },
  { id: 'rosepine', name: 'Rosé Pine',
    light: { id: 'rose-pine-dawn', bg: '#FFFAF3', bg2: '#F2E9E1', fg: '#575279', accent: '#31748F' },
    dark:  { id: 'rosepine',       bg: '#1F1D2E', bg2: '#131019', fg: '#E0DEF4', accent: '#9CCFD8' } },
  { id: 'catppuccin', name: 'Catppuccin',
    light: { id: 'catppuccin-latte', bg: '#E6E9EF', bg2: '#CCD0DA', fg: '#4C4F69', accent: '#1E66F5' },
    dark:  { id: 'catppuccin-mocha', bg: '#313244', bg2: '#181825', fg: '#CDD6F4', accent: '#89B4FA' } },
  { id: 'dracula', name: 'Dracula',
    light: { id: 'dracula-light', bg: '#F5F1E0', bg2: '#EDE9D8', fg: '#1F1F1F', accent: '#644AC9' },
    dark:  { id: 'dracula',       bg: '#383A4A', bg2: '#21222C', fg: '#F8F8F2', accent: '#BD93F9' } },
  { id: 'gruvbox', name: 'Gruvbox',
    light: { id: 'gruvbox-light', bg: '#F2E5BC', bg2: '#EBDBB2', fg: '#3C3836', accent: '#076678' },
    dark:  { id: 'gruvbox-dark',  bg: '#3C3836', bg2: '#1D2021', fg: '#EBDBB2', accent: '#FE8019' } },
  { id: 'kanagawa', name: 'Kanagawa',
    light: { id: 'kanagawa-lotus', bg: '#EAE4D7', bg2: '#E3DCD2', fg: '#54433A', accent: '#2D4F67' },
    dark:  { id: 'kanagawa',       bg: '#2A2A37', bg2: '#16161D', fg: '#DCD7BA', accent: '#7E9CD8' } },
  { id: 'everforest', name: 'Everforest',
    light: { id: 'everforest-light', bg: '#FFFFFF', bg2: '#EAF1E4', fg: '#2C4A33', accent: '#4B8B3B' },
    dark:  { id: 'everforest-dark',  bg: '#1A211C', bg2: '#131A15', fg: '#A8D5A2', accent: '#7FC06E' } },
  { id: 'solarized', name: 'Solarized',
    light: { id: 'solarized-light', bg: '#F5EFD6', bg2: '#EEE8D5', fg: '#586E75', accent: '#268BD2' },
    dark:  { id: 'solarized-dark',  bg: '#073642', bg2: '#00212B', fg: '#93A1A1', accent: '#268BD2' } },
  { id: 'github', name: '素笺',
    light: { id: 'github-light', bg: '#F6F8FA', bg2: '#EAEEF2', fg: '#24292F', accent: '#0969DA' },
    dark:  { id: 'github-dark',  bg: '#161B22', bg2: '#010409', fg: '#E6EDF3', accent: '#58A6FF' } },
  { id: 'flexoki', name: 'Flexoki',
    light: { id: 'flexoki-light', bg: '#F2F0E5', bg2: '#E6E4D9', fg: '#100F0F', accent: '#205EA6' },
    dark:  { id: 'flexoki-dark',  bg: '#1C1B1A', bg2: '#0A0908', fg: '#CECDC3', accent: '#4385BE' } },
  // r325: 精选 9 套高区分度浅/深双态配色（画布两两唯一，全量 WCAG 验算通过）
  { id: 'porcelain-teal', name: '青瓷静石',
    light: { id: 'porcelain-teal-light', bg: '#ECF6F5', bg2: '#DCEEED', fg: '#0F2428', accent: '#0D736B' },
    dark:  { id: 'porcelain-teal-dark',  bg: '#0C1B1F', bg2: '#12272D', fg: '#E8F6F7', accent: '#2DD4BF' } },
  { id: 'indigo-studio', name: '靛青工坊',
    light: { id: 'indigo-studio-light', bg: '#F2F1FC', bg2: '#E4E2F7', fg: '#161630', accent: '#4338CA' },
    dark:  { id: 'indigo-studio-dark',  bg: '#111126', bg2: '#181836', fg: '#EFEFFF', accent: '#818CF8' } },
  { id: 'moss-pine', name: '松烟苔绿',
    light: { id: 'moss-pine-light', bg: '#EFF5EE', bg2: '#E0EBE0', fg: '#152319', accent: '#276749' },
    dark:  { id: 'moss-pine-dark',  bg: '#0E1A13', bg2: '#15261C', fg: '#EAF5EE', accent: '#52B788' } },
  { id: 'vermilion-ink', name: '绯砂赤墨',
    light: { id: 'vermilion-ink-light', bg: '#FCF2F0', bg2: '#F4E3DF', fg: '#231514', accent: '#B93826' },
    dark:  { id: 'vermilion-ink-dark',  bg: '#1D1111', bg2: '#291818', fg: '#FAF0EE', accent: '#EC6E57' } },
  { id: 'amber-slate', name: '琥珀黑金',
    light: { id: 'amber-slate-light', bg: '#FBF6E8', bg2: '#F1E7CE', fg: '#211B11', accent: '#A84E08' },
    dark:  { id: 'amber-slate-dark',  bg: '#161922', bg2: '#1F2330', fg: '#F7F4EC', accent: '#E8AE3E' } },
  { id: 'mist-plum', name: '雾梅烟紫',
    light: { id: 'mist-plum-light', bg: '#F8F0FA', bg2: '#ECDEF4', fg: '#21162B', accent: '#6D28D9' },
    dark:  { id: 'mist-plum-dark',  bg: '#181022', bg2: '#231732', fg: '#F5EEFF', accent: '#B394FC' } },
  { id: 'glacier-cobalt', name: '冰川钴蓝',
    light: { id: 'glacier-cobalt-light', bg: '#EAF3FC', bg2: '#D9E9F8', fg: '#0F1E33', accent: '#1D4ED8' },
    dark:  { id: 'glacier-cobalt-dark',  bg: '#0A1526', bg2: '#10213A', fg: '#EDF4FF', accent: '#60A5FA' } },
  { id: 'titanium-mono', name: '钛灰无彩',
    light: { id: 'titanium-mono-light', bg: '#E7E9ED', bg2: '#DADDE3', fg: '#111317', accent: '#1E293B' },
    dark:  { id: 'titanium-mono-dark',  bg: '#0C0D0F', bg2: '#14161A', fg: '#F5F6F8', accent: '#D0D7E2' } },
  { id: 'espresso-copper', name: '焙铜暖啡',
    light: { id: 'espresso-copper-light', bg: '#F3ECE3', bg2: '#E6D9C9', fg: '#231912', accent: '#9A4A20' },
    dark:  { id: 'espresso-copper-dark',  bg: '#1C140E', bg2: '#281D15', fg: '#F8EFE6', accent: '#E3925C' } },
  // r11-⑧:全局默认扁平化后,原玻璃观感整体保留为独立主题家族。色值=默认主题
  // (variant 块只恢复形状 token:圆角/阴影/磨砂/透底,见 index.css shape 恢复块)。
  { id: 'glass', name: '玻璃拟态(经典)',
    light: { id: 'glass-classic', bg: '#FFFFFF', bg2: '#F6F6F7', fg: '#1A1A1A', accent: '#1A1A1A' },
    dark:  { id: 'glass-classic-dark', bg: '#18181A', bg2: '#1F1F23', fg: '#F4F4F5', accent: '#F4F4F5' } },
];

// Extra theme families registered at runtime by optional local-only widgets
// (client/src/components/*.local.jsx). Kept in a module array so the non-React
// helpers below (resolveTheme / initThemeFamily) can see them, and mirrored into
// store state (extraThemeFamilies) so the theme popover re-renders when one lands.
// Empty on a public build — no bundled family depends on it.
const extraThemeFamilies = [];
export function allThemeFamilies() { return THEME_FAMILIES.concat(extraThemeFamilies); }

// r325b: 严格按 26 套内置家族及运行时注册家族白名单校验，未知或损坏值静默回退 'default'
export function sanitizeThemeFamily(raw) {
  if (typeof raw !== 'string' || !raw) return 'default';
  return allThemeFamilies().some((f) => f.id === raw) ? raw : 'default';
}

const VALID_THEME_TONES = new Set(['auto', 'light', 'dark']);

export function sanitizeThemeTone(raw) {
  return typeof raw === 'string' && VALID_THEME_TONES.has(raw) ? raw : 'auto';
}

export function systemPrefersDark() {
  try { return window.matchMedia('(prefers-color-scheme: dark)').matches; }
  catch { return false; }
}

// Resolve a family + tone to the concrete { dataTheme, cguiTheme } pair.
// tone 'auto' picks light/dark from the OS at call time; presets are fixed
// palettes so the variant id itself must flip (CSS can't auto-switch them).
export function resolveTheme(familyId, tone) {
  const safeId = sanitizeThemeFamily(familyId);
  const safeTone = sanitizeThemeTone(tone);
  const fam = allThemeFamilies().find((f) => f.id === safeId) || THEME_FAMILIES[0];
  const effDark = safeTone === 'auto' ? systemPrefersDark() : safeTone === 'dark';
  return { dataTheme: safeTone, cguiTheme: (effDark ? fam.dark.id : fam.light.id) || '' };
}

// Initial family: explicit choice (validated), else derive from a legacy preset id, else default.
function initThemeFamily() {
  try {
    const fam = localStorage.getItem('cgui-theme-family');
    if (fam) return sanitizeThemeFamily(fam);
    const preset = localStorage.getItem('cgui-theme-preset') || '';
    if (!preset) return 'default';
    const m = allThemeFamilies().find((f) => f.light.id === preset || f.dark.id === preset);
    return m ? m.id : 'default';
  } catch { return 'default'; }
}
function initThemeTone() {
  try { return sanitizeThemeTone(localStorage.getItem('cgui-theme')); }
  catch { return 'auto'; }
}

// ── Reading font (Claude message prose) ──────────────────────────
// Like Claude Desktop's font setting. FONT_OPTIONS (built-in presets) and the
// css-resolution live in utils/systemFonts.js; a stored value is either a preset
// id or an enumerated system family name (readingFontCss resolves both).
function initReadingFont() {
  return readStoredReadingFont();
}
// Favorite fonts are per-device (each device enumerates its own families, so its
// favorites are its own too) — plain localStorage, never in the cross-device sync.
function initFavoriteFonts() {
  const v = readLs('cgui-font-favorites', []);
  return Array.isArray(v) ? v : [];
}
// Apply a reading-font value to both --font-reading and --font-ui on <html>
// so the full interface (home, sidebar, topbar, inputs, chat prose) follows the
// user's choice while --font-mono stays intact for code and tabular figures.
// For Google Sans Flex, mark data-cgui-reading-font so CSS suppresses contextual
// ligatures outside code/terminal containers.
export function applyReadingFont(id) {
  try {
    const safeId = sanitizeReadingFontId(id);
    const root = document.documentElement;
    root.style.setProperty('--font-reading', readingFontCss(safeId));
    root.style.setProperty('--font-ui', readingFontCss(safeId));
    if (safeId === 'google-sans') root.setAttribute('data-cgui-reading-font', 'google-sans');
    else root.removeAttribute('data-cgui-reading-font');
  } catch {}
}

// Monotonic counter for fresh stable pane identity tokens (see paneIds).
let nextPaneId = 6;
const freshPaneId = () => `p${nextPaneId++}`;
// R13:窗格的 owner 绑定代际(每个会话窗格发布 data-generation)。换 owner(切到别的会话 /
// 换一个 draft)才轮换一次;同一 owner 换对象引用、以及 draft 首发绑定真实 sid(init)都
// 算【同一轮】—— INTERFACE「原 clientTurnId/generation 及当前消息仍属于同轮」。
let nextPaneGeneration = 1;
const freshGeneration = () => `g${nextPaneGeneration++}`;
// 判定与轮换规则在 utils/sessionFlowIdentity.js(纯函数,单测直调)。
// prev 可显式给(调用点手里已经有旧值),不给就从 state 现取。
function rotatedGenerations(state, idx, next, prev = (state.paneSessions || [])[idx]) {
  return rotatedPaneGenerations({
    generations: state.paneGenerations, idx, prev, next, fresh: freshGeneration,
  });
}

// 子代理有序 blocks:末块同类型(text/thinking)则并入 content,否则新起一块。
// 因 append 按时序调用,可据此还原"思考→工具→思考"的先后(供 CoworkBlocks 渲染)。
function appendAgentBlock(blocks, type, delta) {
  const arr = Array.isArray(blocks) ? blocks : [];
  const last = arr[arr.length - 1];
  if (last && last.type === type && !last.errorText) {   // r183b:不并进报错原文块
    return [...arr.slice(0, -1), { ...last, content: (last.content || '') + delta }];
  }
  return [...arr, { type, content: delta }];
}

// ── 子代理流式增量的合并提交(r148 P4)────────────────────────────
// 病灶:主回合的流式正文早就按帧合并了(utils/streamCommit.js),子代理没有 —— 每来一条文字 / 思考增量
// 就 set 一次,每次都拷贝整张子代理表和该子代理的全部文字数组,并通知全部订阅者。几个子代理并发时每秒上百次。
// 改法:文字 / 思考增量只进这个队列,用与主回合**同一个合并器**提交(每个动画帧最多一次,一次 set)。
// 一个字不丢、顺序不乱靠两条:
//   ① 队列按到达顺序保存,提交时逐条按原规则并块(末块同类型则并入,否则新起一块);
//   ② **任何别的子代理写入之前先把队列落下去**(upsertAgent / appendAgentTool / updateAgentTool / 迁移 / 清空):
//      子代理结束、回合收尾、停止、存活集剪枝改状态走的都是 upsertAgent,所以这些时刻写进去时文字已经完整。
// 页面不可见时浏览器不给动画帧,那时改用定时器(否则缓冲要等到回到可见才落)。
// r151a:审核状态的写入序号 —— 广播 / 开关变化每来一次就 +1,拉取返回时序号变了就丢弃(旧结果不盖新广播)。
let autoAuditSeq = 0;
let agentDeltaQueue = [];   // { id, kind: 'text' | 'thinking', delta }[]
const agentHistoryFloor = (agent) => (Number.isFinite(agent?.historyBlockCount) && agent.historyBlockCount > 0 ? agent.historyBlockCount : 0);
function applyAgentDeltaQueue() {
  if (!agentDeltaQueue.length) return;
  const queue = agentDeltaQueue;
  agentDeltaQueue = [];
  useStore.setState((s) => {
    const work = new Map();   // id → { cur, text, thinking, blocks, ownLast } | null(没有这条记录:丢,与原来一致)
    for (const { id, kind, delta, errorText } of queue) {
      let w = work.get(id);
      if (w === undefined) {
        const cur = s.activeAgents[id];
        w = cur ? { cur, text: [], thinking: [], blocks: Array.isArray(cur.blocks) ? cur.blocks.slice() : [], ownLast: false } : null;
        work.set(id, w);
      }
      if (!w) continue;
      (kind === 'text' ? w.text : w.thinking).push(delta);
      const last = w.blocks[w.blocks.length - 1];
      if (errorText) {
        // r183b:子代理的合成报错消息(上游报错原文)单独成块并打标,不并进前面的正文块。
        w.blocks.push({ type: kind, content: delta, errorText: true });
        w.ownLast = true;
      } else if (last && last.type === kind && !last.errorText && w.blocks.length > agentHistoryFloor(w.cur)) {
        // 之后到来的普通文字也不并进报错块(上面的 !last.errorText)。
        // r244c:末块在 historyBlockCount 之前(历史已经画了、子代理页面不再画的块)时不并入、另起一块 ——
        // 否则续派唤醒后新一轮的首段正文并进上一轮的末块,跟着被丢弃(agentStreamMark 按同一规则推块号)。
        // 末块同类型:并入。末块还是 store 里那个对象时先换成新对象,不原地改旧 state。
        if (w.ownLast) last.content += delta;
        else { w.blocks[w.blocks.length - 1] = { ...last, content: (last.content || '') + delta }; w.ownLast = true; }
      } else {
        w.blocks.push({ type: kind, content: delta });
        w.ownLast = true;
      }
    }
    let next = null;
    for (const [id, w] of work) {
      if (!w) continue;
      if (!next) next = { ...s.activeAgents };
      next[id] = {
        ...w.cur,
        text: w.text.length ? [...w.cur.text, ...w.text] : w.cur.text,
        thinking: w.thinking.length ? [...w.cur.thinking, ...w.thinking] : w.cur.thinking,
        blocks: w.blocks,
      };
    }
    return next ? { activeAgents: next } : s;
  });
}
const agentDeltaCommit = createStreamCommit(applyAgentDeltaQueue, {
  raf: (fn) => ((typeof requestAnimationFrame === 'function' && !(typeof document !== 'undefined' && document.hidden))
    ? { frame: requestAnimationFrame(fn) }
    : { timer: setTimeout(fn, 32) }),
  cancelRaf: (h) => { if (h.frame !== undefined) cancelAnimationFrame(h.frame); else clearTimeout(h.timer); },
});
/** 立刻把缓冲里的子代理增量落进 store(没有就什么都不做)。 */
export function flushAgentDeltas() { agentDeltaCommit.flush(); }

// ── 子代理记录的回收(r148 P4)──────────────────────────────────
// 病灶:activeAgents 只增不减(clearAgents 没人调),跑过的每个子代理的全文一直留在内存里,GUI 常连开好几天。
// 规则:**已结束、且不在任何打开的视图里**的记录最多留最近 AGENT_RECYCLE_KEEP 条,更早的回收。
// 「在打开的视图里」= 所属会话开在某个窗格里(口径与 Subagent 监控面板相同:paneSessions 的前 paneCount 格)
// 或正在主区放大查看。这样的记录卡片 / 监控面板 / 放大视图还在用,一条不动。
// 不回收的还有:没结束的(运行中 / 启动中 / 等输入 —— 存活集剪枝与单卡停止管的就是它们);
// 单卡停止还在等核对的(optimisticStop);没记归属会话的老条目(卡片对它不做归属校验,判断不了有没有人在用)。
// 被回收的记录,再打开那条会话时卡片按历史里的结果显示、点放大时按历史补建 —— 与刷新页面后重新打开完全一样。
// 时机:每次写子代理记录(upsertAgent)时顺手检查;总数没超过上限时是一次长度比较。
export const AGENT_RECYCLE_KEEP = 30;
const AGENT_RECYCLE_TERMINAL = ['done', 'error', 'stopped'];
function recycleAgentRecords(agents, s) {
  const ids = Object.keys(agents);
  if (ids.length <= AGENT_RECYCLE_KEEP) return agents;
  const openSessions = new Set((s.paneSessions || []).slice(0, s.paneCount || 1).filter(Boolean).map((p) => p.sessionId).filter(Boolean));
  const viewing = new Set(Object.values(s.viewingAgentByTab || {}).filter(Boolean));
  const idle = [];
  for (const id of ids) {
    const a = agents[id];
    if (!a || !AGENT_RECYCLE_TERMINAL.includes(a.status)) continue;
    if (a.optimisticStop || !a.sessionId) continue;
    if (openSessions.has(a.sessionId) || viewing.has(id)) continue;
    idle.push(id);
  }
  if (idle.length <= AGENT_RECYCLE_KEEP) return agents;
  const endedAt = (id) => agents[id].finishedAt || agents[id].startedAt || 0;
  idle.sort((x, y) => endedAt(y) - endedAt(x));
  const next = { ...agents };
  for (const id of idle.slice(AGENT_RECYCLE_KEEP)) delete next[id];
  return next;
}

const QUEUE_STORAGE_KEY = 'cgui-message-queue';
// r196:本次运行(本页面这次加载)的运行号,只在状态库加载时生成、只在入队 / 放回时写进条目(runId)。后台排空只发
// runId 等于它的条目 —— 刷新或重启之后遗留的排队不在后台自动发(等用户进入那个会话再由窗格发)。
export const RUN_ID = createQueueId('run');
const rawQueueSnapshot = readLs(QUEUE_STORAGE_KEY, {});
const initialQueueMap = {};
if (rawQueueSnapshot && typeof rawQueueSnapshot === 'object' && !Array.isArray(rawQueueSnapshot)) {
  for (const [key, value] of Object.entries(rawQueueSnapshot)) {
    if (Array.isArray(value)) initialQueueMap[key] = value;
  }
}
const recoveredQueueMap = stripSteerState(initialQueueMap);

// ── r26-B1:孤儿 draft 队列启动回收 ─────────────────────────────
// 「已入队、服务端进程还没起」的窗口内刷新 → 消息留在 draft-* 队列里;draft 窗格
// 默认不还原(RESTORE_LAST_ON_BOOT=false)→ 队列成无 UI 孤儿;下次同项目新发消息时
// drain 会把它当首条自动发出。这里【不静默删】(队列语义=用户点过发送的输入):
// 无存活 draft 窗格对应的 draft-* 键整表移入 orphanDraftQueues(保留原文),
// 从 messageQueue 摘除 → drain 状态式判据永远够不着它们。Home 挂载时按项目过滤
// 展示「填入输入框 / 丢弃」。旧形态 `draft-<hash>` 键(B5 之前)无法安全归属到
// 任何一个 draft,同批进孤儿表,不做猜测性归属。
const ORPHAN_QUEUE_STORAGE_KEY = 'cgui-orphan-draft-queues';
const liveDraftQueueKeysAtBoot = (() => {
  const keys = new Set();
  if (!RESTORE_LAST_ON_BOOT) return keys; // 默认形态:启动无任何存活 draft 窗格
  try {
    for (const p of readLs('cgui-pane-sessions', [])) {
      if (p && !p.sessionId) keys.add(queueKeyFor(p));
    }
    const sel0 = readLs('cgui-selected-session', null);
    if (sel0 && !sel0.sessionId) keys.add(queueKeyFor(sel0));
  } catch {}
  return keys;
})();
const initialOrphanDraftQueues = (() => {
  // 上次会话留下的孤儿表(用户没处置完就关了页面)继续保留,与新扫出的合并。
  const prev = readLs(ORPHAN_QUEUE_STORAGE_KEY, {});
  const out = (prev && typeof prev === 'object' && !Array.isArray(prev)) ? { ...prev } : {};
  for (const key of Object.keys(recoveredQueueMap)) {
    if (!isDraftQueueKey(key) || liveDraftQueueKeysAtBoot.has(key)) continue;
    out[key] = { projectHash: draftQueueProjectHash(key), items: recoveredQueueMap[key] };
    delete recoveredQueueMap[key];
  }
  return out;
})();
const persistOrphanDraftQueues = (map, verify = false) => {
  if (typeof localStorage === 'undefined') return true;
  try {
    const serialized = JSON.stringify(map);
    localStorage.setItem(ORPHAN_QUEUE_STORAGE_KEY, serialized);
    return !verify || localStorage.getItem(ORPHAN_QUEUE_STORAGE_KEY) === serialized;
  } catch { return false; }
};
persistOrphanDraftQueues(initialOrphanDraftQueues);

// 当前各窗格正在显示的会话键(r149 S4:本地存储满了自动清输入历史时,这些会话的不许删)。
export const openPaneSessionKeys = () => {
  try {
    const s = useStore.getState();
    return (s.paneSessions || []).slice(0, s.paneCount || 1).filter(Boolean).map((p) => queueKeyFor(p)).filter(Boolean);
  } catch { return []; }
};
// r247-1:队列快照写入 localStorage 前剥离 claimDraft.attachments 中超预算的 base64 preview,
// 避免内存中保留缩略图供 UI 使用的同时在 subscribe 回写时把大图塞进 localStorage。
const sanitizeQueueForPersistence = (messageQueue) => {
  if (!messageQueue || typeof messageQueue !== 'object') return messageQueue;
  let changed = false;
  const out = {};
  for (const [key, list] of Object.entries(messageQueue)) {
    if (!Array.isArray(list) || !list.some((it) => Array.isArray(it?.claimDraft?.attachments) && it.claimDraft.attachments.length > 0)) {
      out[key] = list;
      continue;
    }
    changed = true;
    out[key] = list.map((it) => {
      if (!Array.isArray(it?.claimDraft?.attachments) || !it.claimDraft.attachments.length) return it;
      return {
        ...it,
        claimDraft: {
          ...it.claimDraft,
          attachments: attachmentMetaForPersistence({ attachments: it.claimDraft.attachments }).attachments,
        },
      };
    });
  }
  return changed ? out : messageQueue;
};
const persistQueueSnapshot = (messageQueue, verify = false) => {
  if (typeof localStorage === 'undefined') return true;
  let serialized = '';
  try { serialized = JSON.stringify(sanitizeQueueForPersistence(messageQueue)); } catch { return false; }
  const attempt = () => {
    try {
      localStorage.setItem(QUEUE_STORAGE_KEY, serialized);
      return !verify || localStorage.getItem(QUEUE_STORAGE_KEY) === serialized;
    } catch { return false; }
  };
  if (attempt()) return true;
  // r149 S4:存不进(本地存储满)时先自动腾空间再重试一次 —— 只在"先落盘成功才算排上"的那条路上
  // (verify=true:入队 / 改队列的各个动作,调用方据返回值决定排没排上、报不报错)。
  // 能腾的只有输入历史(先瘦身;不够再按占用从大到小删没在任何窗格显示的会话的),别的键一律不碰。
  // 用户实报的现场:输入历史占了本地存储的九成,首页发一条不带附件的消息被"本地存储空间不足"拦下。
  if (!verify) return false;
  return freeInputHistoryAndRetry(localStorage, attempt, openPaneSessionKeys());
};
persistQueueSnapshot(recoveredQueueMap);

// ── r223:命令行自带消息队列的状态机(接口 3.9;请求与纯决策在 utils/nativeQueue.js)─────────────────────────────
// 「本页面撤回在途」的交付编号:这些编号的 cancelled 推送由撤回接口的应答处理,推送忽略(接口 3.9.5)。
const pageWithdrawing = new Set();
// 已交付条目去掉 delivery、仍留在队列里时记下的旧交付编号上限(formerDeliveryUuids,只给回退并入气泡时认条目用;保留最近的几个)。
const FORMER_DELIVERY_MAX = 8;
// 已交付条目去掉 delivery、仍留在队列里(转本地待发或人工复核)时要记下的编号:已记的加这次的当前编号与 prev,去重后保留最近
// FORMER_DELIVERY_MAX 个。回退并入气泡时 dropRolledBackSteer 靠它按并入编号认出这条,免得它被再发一遍。只有两处调用:
// setQueueDelivery 的 delivery:null(应答、核对、撤回、⚡、切设置、转人工复核都经它改写)与 cancelled 推送(applyQueueLifecycle
// 在同一次写入里按当前编号或 prev 找条目,不经 setQueueDelivery)。
const formerUuidsOnLocal = (item) => {
  const former = Array.isArray(item?.formerDeliveryUuids) ? item.formerDeliveryUuids : [];
  return [...new Set([...former, ...deliveryUuids(item)])].slice(-FORMER_DELIVERY_MAX);
};
// 待核对 / 再核的连续保持次数与下次可查时刻(接口 3.9.7;按 queueId,只在本次页面运行内计)。
const reconcileHolds = new Map();

// 排序(orderQueue)后先落盘核验;返回要并入状态的片段,写不成返回 null。
const commitQueueList = (s, sessionKey, nextList) => {
  const nextQueue = { ...s.messageQueue, [sessionKey]: orderQueue(nextList) };
  return persistQueueSnapshot(nextQueue, true) ? { messageQueue: nextQueue } : null;
};
const findQueueItem = (sessionKey, queueId) => (useStore.getState().messageQueue[sessionKey] || []).find((it) => it?.queueId === queueId) || null;
const pidOf = (res) => (res?.body?.pid != null && res.body.pid !== '' ? String(res.body.pid) : null);
const withFields = (item, fields) => {
  const next = { ...item };
  for (const [k, v] of Object.entries(fields || {})) { if (v === undefined) delete next[k]; else next[k] = v; }
  return next;
};
// 换掉第 index 条:null = 移除;已交付转回本地待发的按入队时刻插回本地组(placeLocal),其余原位替换。
const replaceQueueItem = (list, index, next) => {
  if (next === null) return [...list.slice(0, index), ...list.slice(index + 1)];
  if (isDelivered(list[index]) && !isDelivered(next)) return placeLocal(list, index, next);
  return list.map((it, i) => (i === index ? next : it));
};
// 按 queueId 改写一个条目,判断与改写在同一次写入里:mutate(item, list, index) 返回新条目、null(移除)或 undefined(不改)。
// 返回改没改成(落盘失败也算没改成)。
function patchQueueItem(sessionKey, queueId, mutate) {
  let done = false;
  useStore.setState((s) => {
    const list = s.messageQueue[sessionKey] || [];
    const index = queueId ? list.findIndex((it) => it?.queueId === queueId) : -1;
    if (index < 0) return s;
    const next = mutate(list[index], list, index);
    if (next === undefined) return s;
    const patch = commitQueueList(s, sessionKey, replaceQueueItem(list, index, next));
    if (!patch) return s;
    done = true;
    return patch;
  });
  return done;
}
// 把一条本地待发条目写成在途交付(state:'sending',新编号);canClaim 为假或写不成返回 null,调用方不发请求(接口 3.9.1「写不成 →
// 不交付」、5.2「写成的一方才发请求」)。fromReconcile 随之去掉(3.9.7「随后去掉该标记」)。
function claimDelivery(sessionKey, queueId, mode, canClaim) {
  let claimed = null;
  const ok = patchQueueItem(sessionKey, queueId, (item, list, index) => {
    if (isDelivered(item) || !canClaim(list, index)) return undefined;
    const { fromReconcile, ...rest } = item;
    void fromReconcile;
    claimed = { ...rest, delivery: { uuid: newDeliveryUuid(), prev: [], mode, pid: null, at: Date.now(), state: 'sending' } };
    return claimed;
  });
  return ok ? claimed : null;
}
// 3.9.10「核对撤回」的去向:任一 started → 移除;全部 beforeHandoff / cancelled → 本地待发;其余 → reconcile(全部编号保留)。
const verifyChange = (outcome) => (outcome === 'started' ? { remove: true }
  : outcome === 'withdrawn' ? { delivery: null } : { delivery: { state: 'reconcile' } });
// 第二批第 26 条、第三批第 28 条:撤回(或 ⚡)过程中的改写没写进本地存储时,条目停在在途状态 stuckState(默认 withdrawing;
// 交付 / 并入结果不明后的核对撤回第一步就没写进时是 sending)—— 没有按钮、没有定时器,还挡住交付、排空与 ⚡。这时只在内存里按
// restore(delivery) 改回去(编号全部保留,推送与核对仍认得出它;本地存储里那份仍是在途状态,重载时按 3.9.7 转待核对)。
// 条目已被推送改走或移除时不动。返回改回了没有。
function restoreStuckInFlight(sessionKey, queueId, uuid, restore, stuckState = 'withdrawing') {
  let restored = false;
  useStore.setState((s) => {
    const list = s.messageQueue[sessionKey] || [];
    const index = list.findIndex((it) => it?.queueId === queueId);
    const item = index >= 0 ? list[index] : null;
    if (!isDelivered(item) || item.delivery.uuid !== uuid || item.delivery.state !== stuckState) return s;
    restored = true;
    const nextList = orderQueue(list.map((it, i) => (i === index ? { ...it, delivery: restore(it.delivery) } : it)));
    return { messageQueue: { ...s.messageQueue, [sessionKey]: nextList } };
  });
  return restored;
}
// 写入前是在途状态(交付 / 并入结果不明后的核对撤回,写入前是 sending)或是 ⚡(改回 queued 会放开 ⚡,命令行可能已收下新编号,
// 再并入一次就是两份)时,改回去的状态取待核对:3.9.10 没能确认结果时的去向,由 3.9.7 核出结论。
const toReconcile = (delivery) => ({ ...delivery, state: 'reconcile' });
// 撤回一个已交付条目的全部编号(接口 3.2):条目先写 withdrawing、编号记进「本页面撤回在途」,应答按 changeFor(outcome, before)
// 比对并改写(期望 { 当前编号, 'withdrawing' }),最后放开编号。返回 { outcome:'withdrawn'|'started'|'unknown'|'stale', item }。
async function withdrawAndApply(sessionKey, queueId, expect, changeFor, restore = toReconcile) {
  let before = null;
  const ok = patchQueueItem(sessionKey, queueId, (item) => {
    if (!isDelivered(item) || item.delivery.uuid !== expect.uuid || item.delivery.state !== expect.state) return undefined;
    before = item;
    return { ...item, delivery: { ...item.delivery, state: 'withdrawing' } };
  });
  if (!ok || !before) {
    // 第二批第 26 条、第三批第 28 条:写入前是在途状态 —— ⚡ 结果不明后的核对撤回(⚡ 写下的 withdrawing),或交付 / 并入结果不明后
    // 的核对撤回(sending)—— 这一步就写不进时同样不能停在那里,按 restore 转待核对。用户主动撤回写入前是 queued / reconcile,
    // 没写进就还是撤回前的状态,不用改。
    if (!ok && (expect.state === 'withdrawing' || expect.state === 'sending')) restoreStuckInFlight(sessionKey, queueId, expect.uuid, restore, expect.state);
    return { outcome: 'stale', item: null };
  }
  const uuids = deliveryUuids(before);
  for (const id of uuids) pageWithdrawing.add(id);
  let outcome = 'unknown';
  try {
    const res = await requestWithdraw({ sessionId: sessionKey, uuids: uuids.slice(0, QUEUE_UUIDS_MAX) });
    outcome = decideAfterWithdraw(withdrawResultOf(res));
    if (outcome === 'withdrawn' && uuids.length > QUEUE_UUIDS_MAX) outcome = 'unknown'; // 超出一次上限的编号没核到
    const applied = useStore.getState().setQueueDelivery(sessionKey, queueId, { uuid: before.delivery.uuid, state: 'withdrawing' }, changeFor(outcome, before));
    // 第二批第 26 条:改写没写进本地存储 → 按 restore 改回去,按没确认处理(返回 stale:编辑、召回不回填输入框)。
    if (applied === 'stale' && restoreStuckInFlight(sessionKey, queueId, before.delivery.uuid, restore)) outcome = 'stale';
  } finally {
    for (const id of uuids) pageWithdrawing.delete(id);
  }
  return outcome === 'stale' ? { outcome, item: null } : { outcome, item: before };
}
// 3.4 应答:只认 200、ok 且带 items 的;verdictItemsOf 按请求的编号取结论,应答里缺的按 unknown。
const statusBodyOf = (res) => (res && !res.networkError && res.status === 200 && res.body?.ok === true && Array.isArray(res.body.items) ? res.body : null);
const verdictItemsOf = (body, uuids) => {
  const map = new Map(body.items.filter((x) => x && typeof x.uuid === 'string').map((x) => [x.uuid, x.verdict]));
  return uuids.map((uuid) => ({ uuid, verdict: map.has(uuid) ? map.get(uuid) : 'unknown' }));
};
// 保持一次(接口 3.9.7):计次数(busyBy 为 'cli' 或 'backend' 不计),连续 12 次或总等待达 RECONCILE_MAX_WAIT_MS
// (覆盖旧版 CLI 无终态导致的永久挂死)→ 去掉 delivery / fromReconcile,转人工复核(delivery-unconfirmed)。
// expect 给出时按已交付条目比对并改写,否则改本地待发条目。返回 true = 仍在等(5000 毫秒后再查),false = 已转人工复核。
function noteHold(sessionKey, item, decision, expect) {
  const now = Date.now();
  const prev = reconcileHolds.get(item.queueId);
  const firstAt = prev?.firstAt ?? now;
  const count = (prev?.count || 0) + (decision.countsTowardLimit ? 1 : 0);
  if (count < RECONCILE_HOLD_LIMIT && now - firstAt < RECONCILE_MAX_WAIT_MS) {
    reconcileHolds.set(item.queueId, { count, firstAt, nextAt: now + RECONCILE_RETRY_MS });
    return true;
  }
  reconcileHolds.delete(item.queueId);
  const fields = { steerState: 'needs-review', holdReason: { code: DELIVERY_UNCONFIRMED }, fromReconcile: undefined };
  if (expect) useStore.getState().setQueueDelivery(sessionKey, item.queueId, expect, { delivery: null, fields });
  else patchQueueItem(sessionKey, item.queueId, (it) => (isDelivered(it) || !it.fromReconcile ? undefined : withFields(it, fields)));
  return false;
}

// 条带折叠 · 异常轮判据(纯函数,零 React/零 DOM,单测 check-strip-abnormal)。
// 入参 rec 是**已经按 turn.sessionId 取出来的那一条**(查表在调用处:选择器只订阅本会话的
// 记录,别的会话写入不会打穿这一行的重渲染)。判据落在 turn 自己的现成字段上:
// since ≤ 该轮首条记录的落盘时刻 ≤ until。窗外(上一轮/更早的轮/下一轮)→ 不撑开。
export function roundStripEnd(rec, sessionId, timestamp) {
  if (!rec || !sessionId) return null;
  const ts = Date.parse(timestamp || '');
  if (!Number.isFinite(ts)) return null;
  return ts >= rec.since && ts <= rec.until ? rec.end : null;
}

// r198:直播事件刚标的前台任务,在这段时间内不被轮询对账抹掉(在途的旧轮询结果可能早于这条事件生成)。
export const FG_LIVE_GRACE_MS = 3000;
const BG_EMPTY = Object.freeze({ moved: [], pending: [], skipped: [] });
const idList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
// r198:POST /api/chat/background-tasks,把各种结局归一成 { ok, code, error, moved, pending, skipped }:
//   200 → ok;后端的 4xx / 5xx 照带 code 与 error;401 / 403(全局鉴权或来源校验)→ BG_FORBIDDEN;
//   10 秒没应答、网络失败、应答不是 JSON → BG_NETWORK。export 仅为可单测。
export async function requestMoveToBackground(sessionId, toolUseId = null) {
  const network = { ok: false, code: 'BG_NETWORK', error: '没连上后台服务,结果未知', ...BG_EMPTY };
  let r;
  try {
    r = await fetch('/api/chat/background-tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toolUseId ? { sessionId, toolUseId } : { sessionId }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { return network; }
  if (r.status === 401 || r.status === 403) {
    return { ok: false, code: 'BG_FORBIDDEN', error: '请求被拒绝(登录或来源校验未通过)', ...BG_EMPTY };
  }
  let d = null;
  try { d = await r.json(); } catch { d = null; }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return network;
  const lists = {
    moved: idList(d.moved),
    pending: idList(d.pending),
    skipped: Array.isArray(d.skipped) ? d.skipped.filter((x) => x && typeof x.toolUseId === 'string') : [],
  };
  if (r.ok && d.ok === true) return { ok: true, code: null, error: '', ...lists };
  return {
    ok: false,
    code: typeof d.code === 'string' && d.code ? d.code : 'BG_INTERNAL',
    error: typeof d.error === 'string' && d.error ? d.error : `HTTP ${r.status}`,
    ...lists,
  };
}

// r317:store 层按 pid 去重挂载 SSE 流、回合结算代数守卫与复开子代理别名表。
// 使用工厂封装状态对象：
//   - attachedTurnPids 存每次挂载的唯一连接令牌 token，finally 仅在令牌仍匹配时删除，绝不抹除接管后的新窗格登记；
//   - lastSettledTurnEpoch 仅记录精确有限正整数（绝不写 Infinity）；
//   - exitedTurnEpochs 仅在确认收到 procExited === true 时记录该次退出的精确代数 exitedEpoch，绝不毒化新回合。
export function createTurnTracker() {
  let attachTokenSeq = 0;
  const attachedTurnPids = new Map(); // pid -> token
  const lastSettledTurnEpoch = new Map(); // pid -> 精确有限正整数（绝不写 Infinity）
  const exitedTurnEpochs = new Map(); // pid -> 真实退出时的精确有限正整数 exitedEpoch
  const sendAliasToOrigToolUse = new Map(); // SendMessage tool_use_id -> orig Agent tool_use_id
  const resumingRunBindings = new Map(); // runId -> { pid, sid, turnEpoch }

  const recordExitedEpoch = (key, turnEpoch) => {
    const prevExited = exitedTurnEpochs.get(key) || 0;
    const lastSettled = lastSettledTurnEpoch.get(key) || 0;
    const candidate = Number.isFinite(turnEpoch) && turnEpoch > 0
      ? turnEpoch
      : (lastSettled > 0 ? lastSettled : 1);
    exitedTurnEpochs.set(key, Math.max(prevExited, candidate));
  };

  return {
    registerSendAlias(sendToolUseId, origToolUseId) {
      if (!sendToolUseId || !origToolUseId) return;
      sendAliasToOrigToolUse.set(String(sendToolUseId), String(origToolUseId));
    },
    resolveSendAlias(toolUseId) {
      if (!toolUseId) return null;
      return sendAliasToOrigToolUse.get(String(toolUseId)) || null;
    },
    clearSendAliasesForOrig(origToolUseId) {
      if (!origToolUseId) return;
      const target = String(origToolUseId);
      for (const [k, v] of [...sendAliasToOrigToolUse.entries()]) {
        if (v === target) sendAliasToOrigToolUse.delete(k);
      }
    },
    markTurnStreamAttached(pid) {
      if (!pid) return null;
      const key = String(pid);
      const token = ++attachTokenSeq;
      attachedTurnPids.set(key, token);
      return token;
    },
    markTurnStreamDetached(pid, { procExited = false, settledTurnEpoch = null, token = null } = {}) {
      if (!pid) return false;
      const key = String(pid);
      let removed = false;
      if (token == null || attachedTurnPids.get(key) === token) {
        removed = attachedTurnPids.delete(key);
      }
      if (procExited === true) recordExitedEpoch(key, settledTurnEpoch);
      return removed;
    },
    isTurnStreamAttached(pid) {
      return !!pid && attachedTurnPids.has(String(pid));
    },
    getAttachToken(pid) {
      if (!pid) return null;
      return attachedTurnPids.get(String(pid)) ?? null;
    },
    getLastSettledTurnEpoch(pid) {
      if (!pid) return 0;
      return lastSettledTurnEpoch.get(String(pid)) || 0;
    },
    getExitedTurnEpoch(pid) {
      if (!pid) return null;
      const v = exitedTurnEpochs.get(String(pid));
      return v == null ? null : v;
    },
    isTurnPidExited(pid, expectedTurnEpoch = null) {
      if (!pid) return false;
      const v = exitedTurnEpochs.get(String(pid));
      if (v == null) return false;
      if (expectedTurnEpoch == null) return true;
      return Number.isFinite(expectedTurnEpoch) && expectedTurnEpoch > 0 && v >= expectedTurnEpoch;
    },
    hasSettledTurnEpoch(pid, expectedTurnEpoch) {
      if (!pid) return false;
      if (!Number.isFinite(expectedTurnEpoch) || expectedTurnEpoch <= 0) return false;
      const key = String(pid);
      const lastSettled = lastSettledTurnEpoch.get(key) || 0;
      if (lastSettled >= expectedTurnEpoch) return true;
      const exitedEpoch = exitedTurnEpochs.get(key);
      return exitedEpoch != null && exitedEpoch >= expectedTurnEpoch;
    },
    recordSettledTurnEpoch(pid, turnEpoch, { procExited = false } = {}) {
      if (!pid) return 0;
      const key = String(pid);
      const prev = lastSettledTurnEpoch.get(key) || 0;
      const next = Number.isFinite(turnEpoch) && turnEpoch > 0 ? Math.max(prev, turnEpoch) : prev;
      if (next > 0) lastSettledTurnEpoch.set(key, next);
      if (procExited === true) recordExitedEpoch(key, turnEpoch);
      return next;
    },
    clearPid(pid) {
      if (!pid) return;
      const key = String(pid);
      attachedTurnPids.delete(key);
      lastSettledTurnEpoch.delete(key);
      exitedTurnEpochs.delete(key);
    },
    bindResumingRun(runId, { pid, sid, turnEpoch }) {
      if (!runId || !pid) return;
      resumingRunBindings.set(String(runId), {
        pid: String(pid),
        sid: sid || null,
        turnEpoch: Number.isFinite(turnEpoch) && turnEpoch > 0 ? turnEpoch : null,
      });
    },
    unbindResumingRun(runId) {
      if (!runId) return;
      resumingRunBindings.delete(String(runId));
    },
    releaseResumingRunsForSession(sessionId) {
      if (!sessionId) return [];
      const released = [];
      for (const [rid, info] of [...resumingRunBindings.entries()]) {
        if (info?.sid === sessionId) {
          released.push(rid);
          resumingRunBindings.delete(rid);
        }
      }
      return released;
    },
    releaseResumingRunsForPid(pid, { settledTurnEpoch = null, streamClosed = false, procExited = false } = {}) {
      const key = String(pid || '');
      if (!key) return [];
      const released = [];
      for (const [rid, info] of [...resumingRunBindings.entries()]) {
        if (String(info?.pid || '') !== key) continue;
        const matched = (procExited === true && (!Number.isFinite(settledTurnEpoch) || !Number.isFinite(info.turnEpoch) || info.turnEpoch <= settledTurnEpoch))
          || (Number.isFinite(settledTurnEpoch) && (!Number.isFinite(info.turnEpoch) || info.turnEpoch <= settledTurnEpoch))
          || (streamClosed === true && !Number.isFinite(settledTurnEpoch) && !Number.isFinite(info.turnEpoch));
        if (!matched) continue;
        released.push(rid);
        resumingRunBindings.delete(rid);
      }
      return released;
    },
    getPendingResumingEpochForPid(pid) {
      const key = String(pid || '');
      if (!key) return null;
      let maxEpoch = null;
      for (const info of resumingRunBindings.values()) {
        if (String(info?.pid || '') === key && Number.isFinite(info.turnEpoch)) {
          maxEpoch = maxEpoch === null ? info.turnEpoch : Math.max(maxEpoch, info.turnEpoch);
        }
      }
      return maxEpoch;
    },
  };
}

const defaultTurnTracker = createTurnTracker();

export function registerSendAlias(sendToolUseId, origToolUseId) {
  return defaultTurnTracker.registerSendAlias(sendToolUseId, origToolUseId);
}

export function resolveSendAlias(toolUseId) {
  return defaultTurnTracker.resolveSendAlias(toolUseId);
}

export function clearSendAliasesForOrig(origToolUseId) {
  return defaultTurnTracker.clearSendAliasesForOrig(origToolUseId);
}

export function markTurnStreamAttached(pid) {
  return defaultTurnTracker.markTurnStreamAttached(pid);
}

export function markTurnStreamDetached(pid, opts = {}) {
  return defaultTurnTracker.markTurnStreamDetached(pid, opts);
}

export function isTurnStreamAttached(pid) {
  return defaultTurnTracker.isTurnStreamAttached(pid);
}

export function getExitedTurnEpoch(pid) {
  return defaultTurnTracker.getExitedTurnEpoch(pid);
}

export function getLastSettledTurnEpoch(pid) {
  return defaultTurnTracker.getLastSettledTurnEpoch(pid);
}

export function hasSettledTurnEpoch(pid, expectedTurnEpoch) {
  return defaultTurnTracker.hasSettledTurnEpoch(pid, expectedTurnEpoch);
}

export function recordSettledTurnEpoch(pid, turnEpoch, opts = {}) {
  return defaultTurnTracker.recordSettledTurnEpoch(pid, turnEpoch, opts);
}

function dispatchWindowEventSafe(type, detail) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(type, { detail }));
  }
}

async function consumeBackgroundTurnStream(pid, sessionId, turnEpoch, myToken, getState) {
  const key = String(pid);
  let lastEpoch = Number.isFinite(turnEpoch) && turnEpoch > 0 ? turnEpoch : null;
  let sawDone = false;
  let procExited = false;
  let wasTakenOver = false;
  try {
    const res = await fetch(`/api/chat/${encodeURIComponent(key)}/stream`);
    if (!res.ok || !res.body) {
      if (res.status === 404) procExited = true;
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of raw.split(/\r?\n/)) {
          if (!line.startsWith('data: ')) continue;
          let ev;
          try { ev = JSON.parse(line.slice(6)); } catch { continue; }
          if (ev?.type === 'detached') {
            wasTakenOver = true;
            break;
          }
          if (ev?.type === 'system' && ev.subtype === 'task_started' && ev.task_id && !ev.tool_use_id && ev.task_type === 'local_bash') {
            const st = getState();
            const ownerSid = ev.session_id || sessionId || null;
            const prevBg = st.bgTasks?.[ev.task_id];
            st.upsertBgTask(ev.task_id, {
              command: prevBg?.command || '',
              description: ev.description || prevBg?.description || '',
              status: 'running',
              startedAt: prevBg?.startedAt || Date.now(),
              shellId: ev.task_id || prevBg?.shellId,
              ...(ev.output_file ? { outputPath: ev.output_file } : {}),
              sessionId: prevBg?.sessionId || ownerSid,
            });
          } else if (ev?.type === 'system' && ev.subtype === 'task_started' && ev.task_id && ev.tool_use_id) {
            const st = getState();
            const ownerSid = ev.session_id || sessionId || null;
            if (ev.task_type === 'local_agent') {
              const origKey = resolveReopenedAgentOrigKey({
                activeAgents: st.activeAgents,
                sessions: st.sessions,
                sessionId: ownerSid,
                taskId: ev.task_id,
              });
              if (origKey) {
                if (ev.tool_use_id !== origKey) registerSendAlias(ev.tool_use_id, origKey);
                const prevOrig = st.activeAgents?.[origKey];
                st.upsertAgent(origKey, {
                  status: 'working',
                  taskManaged: true,
                  taskId: ev.task_id,
                  agentTaskId: ev.task_id,
                  activeRunToolUseId: ev.tool_use_id,
                  followupStarted: true,
                  followupError: null,
                  optimisticStop: false,
                  terminalAuthoritative: false,
                  historyFinal: true,
                  sessionId: prevOrig?.sessionId || ownerSid,
                });
              }
            } else if (ev.task_type === 'local_workflow' && !st.activeAgents?.[ev.tool_use_id]) {
              st.upsertAgent(ev.tool_use_id, {
                workflow: true,
                taskManaged: true,
                name: ev.workflow_name || 'workflow',
                description: ev.description || '',
                status: 'working',
                startedAt: Date.now(),
                taskId: ev.task_id,
                sessionId: ownerSid,
              });
            }
          } else if (ev?.type === 'system' && ev.subtype === 'task_notification') {
            // 与服务端 writeStampedLine 的 WS 兜底（task-notification-bg）字段 100% 对齐，避免后台消费占住监听器导致丢终态。
            dispatchWindowEventSafe('cgui:task-notification-bg', {
              type: 'task-notification-bg',
              sessionId: ev.session_id || sessionId || null,
              tool_use_id: ev.tool_use_id || null,
              task_id: ev.task_id || null,
              status: ev.status || 'completed',
              timestamp: ev.timestamp || null,
            });
          } else if (ev?.type === 'system' && ev.subtype === 'task_progress') {
            if (ev.tool_use_id) {
              const st = getState();
              const targetId = resolveSendAlias(ev.tool_use_id) || ev.tool_use_id;
              const desc = ev.summary || ev.description;
              if (desc && st.activeAgents?.[targetId]) {
                st.upsertAgent(targetId, { description: desc });
              }
            }
            if (Array.isArray(ev.workflow_progress)) {
              // 与服务端 writeStampedLine 的 WS 兜底（workflow-progress-bg）字段 100% 对齐。
              dispatchWindowEventSafe('cgui:workflow-progress-bg', {
                type: 'workflow-progress-bg',
                sessionId: ev.session_id || sessionId || null,
                tool_use_id: ev.tool_use_id || null,
                task_id: ev.task_id || null,
                workflow_progress: ev.workflow_progress,
                ts: Date.now(),
              });
            }
          } else if (ev?.type === 'system' && ev.subtype === 'task_updated') {
            const stStatus = ev.patch?.status;
            if (stStatus === 'completed' || stStatus === 'failed' || stStatus === 'killed') {
              dispatchWindowEventSafe('cgui:task-notification-bg', {
                type: 'task-notification-bg',
                sessionId: ev.session_id || sessionId || null,
                tool_use_id: ev.tool_use_id || null,
                task_id: ev.task_id || null,
                status: stStatus === 'killed' ? 'stopped' : stStatus,
                timestamp: ev.timestamp || null,
              });
            }
          } else if (ev?.type === 'subagent_usage' && ev.subagentUsage) {
            // 与服务端 writeStampedLine 的 WS 兜底（subagent-usage-bg）字段 100% 对齐。
            dispatchWindowEventSafe('cgui:subagent-usage-bg', {
              type: 'subagent-usage-bg',
              sessionId: ev.sessionId || ev.session_id || sessionId || null,
              tool_use_id: ev.tool_use_id || null,
              subagentUsage: ev.subagentUsage,
            });
          } else if (ev?.type === 'prompt_suggestion' && ev.suggestion) {
            const targetSid = ev.session_id || sessionId || null;
            if (targetSid) getState().setPromptSuggestionFor?.(targetSid, ev.suggestion);
          } else if (ev?.type === 'result' && !ev.parent_tool_use_id) {
            const ep = Number.isFinite(ev.turnEpoch) && ev.turnEpoch > 0 ? ev.turnEpoch : lastEpoch;
            if (Number.isFinite(ep)) lastEpoch = ep;
            getState().settleTurnEpoch(key, ep, { streamClosed: false, procExited: false });
          } else if (ev?.type === 'done') {
            sawDone = true;
            if (Number.isFinite(ev.turnEpoch) && ev.turnEpoch > 0) lastEpoch = ev.turnEpoch;
            if (ev.procExited === true) procExited = true;
          }
        }
        if (wasTakenOver) break;
      }
      if (wasTakenOver) break;
    }
  } catch {
    /* 网络异常不直接将可能仍存活的常驻进程标记为永久退出 */
  } finally {
    if (wasTakenOver) {
      // 被新窗格接管：仅按本连接令牌清理，绝不抹除新窗格登记、不误触发回滚、不释放续跑禁用态、不记进程退出。
      markTurnStreamDetached(key, { procExited: false, token: myToken });
    } else {
      markTurnStreamDetached(key, { procExited, settledTurnEpoch: lastEpoch, token: myToken });
      if (sawDone || procExited) {
        getState().settleTurnEpoch(key, lastEpoch, { streamClosed: true, procExited });
      }
    }
  }
}

export const BUSY_SEND_MODE_STORAGE_KEY = 'cgui-busy-send-mode';
export const DEFAULT_BUSY_SEND_MODE = 'queue';
const VALID_BUSY_SEND_MODES = new Set(['queue', 'steer']);
export function readBusySendMode(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage || typeof storage.getItem !== 'function') return DEFAULT_BUSY_SEND_MODE;
  try {
    const raw = storage.getItem(BUSY_SEND_MODE_STORAGE_KEY);
    return typeof raw === 'string' && VALID_BUSY_SEND_MODES.has(raw) ? raw : DEFAULT_BUSY_SEND_MODE;
  } catch {
    return DEFAULT_BUSY_SEND_MODE;
  }
}
let busySendModeWriteSeq = 0;
let busySendModeReadSeq = 0;
let busySendModeInFlightPuts = 0;
let pendingBusySendModeHydrate = false;

export const useStore = create((set, get) => ({
  // Data
  projects: [],
  sessions: [],
  messages: [],
  currentModel: null,
  availableModels: [],
  modelEffortMeta: null, // r10-9:当前 provider 的 {modelId:{reasoning?,efforts?}},null=无声明全档可用
  // Live-detected backend (set by fetchProvider). When cc switch routes the
  // CLI's Claude-shaped API calls to deepseek/mimo/etc, this tells us the
  // real upstream so pricing.js can charge correctly. Defaults to anthropic.
  currentProvider: { providerHint: 'anthropic', baseUrl: '', model: null },
  // r376: 单会话服务商绑定内存缓存（按 session:<sid> / draft:<draftId> 分域）与存储/摘要密钥损坏告警状态
  sessionProviderByKey: {},
  // r380: 全部 Provider 原始目录（GET /api/providers）与每 Provider 勾选集（GET /api/provider-models）共享内存缓存，
  // 供独立绑定会话的模型下拉、resolveSelectorModel 与发送路径纯同步、响应式解析本会话 Provider 的模型列表。
  providerCatalogRaw: null,
  providerModelSelections: {},
  sessionProviderAlert: null, // null | 'store_corrupt' | 'fp_key_corrupt'
  setSessionProviderState: (key, data) => {
    if (typeof key !== 'string' || !key || isDangerousObjectKey(key)) return;
    set((s) => ({
      sessionProviderByKey: {
        ...s.sessionProviderByKey,
        [key]: data || null,
      },
    }));
  },
  clearSessionProviderState: (key) => {
    if (typeof key !== 'string' || !key || isDangerousObjectKey(key)) return;
    set((s) => {
      const cur = s.sessionProviderByKey;
      if (!cur || !Object.prototype.hasOwnProperty.call(cur, key)) return s;
      const next = { ...cur };
      delete next[key];
      return { sessionProviderByKey: next };
    });
  },
  clearSessionProviderStates: () => set({ sessionProviderByKey: {} }),
  setSessionProviderAlert: (kind) => set({
    sessionProviderAlert: (kind === 'store_corrupt' || kind === 'fp_key_corrupt') ? kind : null,
  }),
  // r151a:GET /api/auto-audit/status 的应答(第三方 auto 审计:official / enabled / providerId / 审核模型…);
  // null = 还没取到(此时"是不是第三方"沿用 providerHint、总开关按关)。WS auto-audit / third-party-auto 广播刷新。
  autoAuditStatus: null,
  // r361a: AI 运行中发送消息默认方式（queue=排队 / steer=并入，默认 queue），经 /api/prefs/busy-send-mode 持久化与 WS 同步。
  busySendMode: readBusySendMode(),
  applyRemoteBusySendMode: (value) => {
    if (typeof value !== 'string' || !VALID_BUSY_SEND_MODES.has(value)) return;
    busySendModeWriteSeq += 1;
    try { localStorage.setItem(BUSY_SEND_MODE_STORAGE_KEY, value); } catch {}
    set({ busySendMode: value });
  },
  hydrateBusySendMode: async () => {
    if (busySendModeInFlightPuts > 0) {
      pendingBusySendModeHydrate = true;
      return;
    }
    const myRead = ++busySendModeReadSeq;
    const snapWrite = busySendModeWriteSeq;
    try {
      const res = await fetch('/api/prefs/busy-send-mode', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const val = data?.value;
      if (typeof val !== 'string' || !VALID_BUSY_SEND_MODES.has(val)) return;
      if (busySendModeInFlightPuts === 0 && myRead === busySendModeReadSeq && snapWrite === busySendModeWriteSeq) {
        try { localStorage.setItem(BUSY_SEND_MODE_STORAGE_KEY, val); } catch {}
        set({ busySendMode: val });
      }
    } catch { /* 网络暂不可用，等待重连或下次打开设置 */ }
  },
  setBusySendMode: async (value) => {
    if (typeof value !== 'string' || !VALID_BUSY_SEND_MODES.has(value)) {
      return { ok: false, status: 400, code: 'BUSY_SEND_MODE_INVALID', error: 'value 必须是 queue / steer 之一' };
    }
    const myWrite = ++busySendModeWriteSeq;
    busySendModeInFlightPuts += 1;
    try {
      const res = await fetch('/api/prefs/busy-send-mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          code: data?.code || null,
          error: data?.error || `保存失败（HTTP ${res.status}）`,
        };
      }
      const confirmed = typeof data?.value === 'string' && VALID_BUSY_SEND_MODES.has(data.value) ? data.value : value;
      if (myWrite === busySendModeWriteSeq) {
        try { localStorage.setItem(BUSY_SEND_MODE_STORAGE_KEY, confirmed); } catch {}
        set({ busySendMode: confirmed });
      }
      return { ok: true, value: confirmed };
    } catch {
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: '网络错误，请重试' };
    } finally {
      busySendModeInFlightPuts = Math.max(0, busySendModeInFlightPuts - 1);
      if (busySendModeInFlightPuts === 0 && pendingBusySendModeHydrate) {
        pendingBusySendModeHydrate = false;
        void get().hydrateBusySendMode();
      }
    }
  },
  // r344 / r352: 响应式远端/公网访问态（Fail-Closed：未落定前 resolved=false, isLocal=false），
  // 由 App.jsx 与 SettingsPanel.jsx 的 /api/auth-status 同步写入，消除首帧 Fail-Open 与静态 window 读滞后。
  remoteAccessProfile: null,
  remoteAuth: { resolved: false, authed: false, isLocal: false, viaTunnel: false, accessProfile: null },
  setRemoteAccessProfile: (profile) => set((s) => {
    const nextProfile = typeof profile === 'string' && profile ? profile : null;
    const nextAuth = s.remoteAuth
      ? { ...s.remoteAuth, accessProfile: nextProfile }
      : { resolved: false, authed: false, isLocal: false, viaTunnel: false, accessProfile: nextProfile };
    if (typeof window !== 'undefined') window.__cguiRemoteAuth = nextAuth;
    return {
      remoteAccessProfile: nextProfile,
      remoteAuth: nextAuth,
    };
  }),
  setRemoteAuth: (next) => set(() => {
    const resolved = next?.resolved === true;
    const authed = resolved ? (typeof next?.authed === 'boolean' ? next.authed : true) : false;
    const profile = typeof next?.accessProfile === 'string' && next.accessProfile ? next.accessProfile : null;
    const auth = {
      resolved,
      authed,
      isLocal: resolved ? next?.isLocal === true : false,
      viaTunnel: next?.viaTunnel === true,
      accessProfile: profile,
    };
    if (typeof window !== 'undefined') window.__cguiRemoteAuth = auth;
    return { remoteAuth: auth, remoteAccessProfile: profile };
  }),
  // r76:已配置 provider 行(mergeProviderLists 的输出,含 name + models[])。
  // 助手气泡头按消息的 model id 在这里找归属 provider。恒为数组(选择器直取,
  // 不许写 `|| []` —— 新引用会触发 React #185 白屏)。
  providerRows: [],
  // CLI session knobs. Persisted to localStorage so they survive reload.
  effort: readGlobalEffort(),
  addDirs: readLsArr('cgui-add-dirs'),
  // r346:新建会话默认权限模式(严格 6 档白名单,跨设备走 /api/prefs/session-sync)。
  // 首页/新草稿未手动单次切换时读此值;单次切换仅写 permissionModeBySession[key] 不覆写此值。
  defaultPermissionMode: INITIAL_DEFAULT_PERMISSION_MODE,
  // r346:修改默认权限模式被服务端确定性拒绝（400/403）时的行内提示。
  defaultPermissionModeError: null,
  // 兼容镜像:与 defaultPermissionMode 保持一致,避免历史回退读取 s.permissionMode 分叉。
  permissionMode: INITIAL_DEFAULT_PERMISSION_MODE,
  // Per-session override map { [sessionKey]: mode }. Each session (or draft)
  // remembers its OWN mode so switching from session A (plan) to session B
  // (bypass) shows B's mode, not A's. Keyed by sessionId, or `draft-<hash>`
  // for unsent drafts (mirrors sessionQueueKey).
  permissionModeBySession: readPermissionModeBySession(),
  // r49b①:切档被 CLI 拒绝/部分失败时的即时反馈 { key, text }(text = CLI 错误原文)。
  // 只保留最新一条:档位选择器按 key 认领并在几秒后自清,不落盘。
  permissionModeNotice: null,
  // Same per-session pattern for model + effort (#9). currentModel/effort stay
  // as the GLOBAL default (resolved from settings.json / WS); these maps hold
  // each session's explicit override. A session with no entry uses the default.
  modelBySession: readLs('cgui-model-by-session', {}),
  // 开了 1M 上下文的会话 { [sessionId]: true }。服务端持久化(prefs.json)+ 本地镜像:
  // [1m] 后缀只活在 modelBySession 的 pin 里,重装丢 localStorage 后历史消息恢复不了
  // 它(jsonl 的 model 字段不带后缀)→ 启动时从服务端水合,解析模型时兜底补回后缀。
  context1mBySession: readLs('cgui-context-1m', {}),
  // Per-SESSION reasoning effort (cgui-effort-by-session)。与 model/permission 一致:
  // 按会话隔离 + 持久化,同一模型在不同会话可设不同力度、互不影响。无 entry 的会话
  // 回落全局 `effort`(最终 settings.json env)。切模型时若该档不被新模型支持,CLI 自动
  // 降级到 ≤该档的最高支持档,不报错。
  effortBySession: readEffortBySession(),
  // Per-session "active agent / mode" (BG5). When set, the session is started
  // with `--agent <name>` so that agent (e.g. orchestrator) becomes the primary
  // controller and delegates to subagents. Empty = 普通模式 (no --agent). Only
  // applied on NEW sessions (CLI rejects --agent on --resume).
  activeAgentBySession: readLs('cgui-agent-by-session', {}),
  // User-defined session titles { [sessionId]: title }. When set, overrides the
  // auto firstPrompt everywhere the title shows (sidebar / header / breadcrumb).
  // We never touch the on-disk jsonl — titles live only in localStorage.
  customTitles: readLs('cgui-custom-titles', {}),
  // AI 自动生成的会话标题 { [sessionId]: title }(首轮对话后由 /api/chat/title 生成)。
  // 优先级低于用户自定义 customTitles、高于 firstPrompt。仅存 localStorage。
  autoTitles: readLs('cgui-auto-titles', {}),
  // The provider (providerHint) each session last sent under. A provider switch
  // (e.g. mimo → official) invalidates the prior turns' thinking-block
  // signatures. We can't infer the old provider from the model name — mimo is a
  // claude-protocol relay so its turns carry claude-* names and look identical
  // to official — so we record the REAL provider per send and compare next time.
  lastProviderBySession: readLs('cgui-last-provider-by-session', {}),
  // U1/U4:最近一次 provider 切换的时间戳。发送路径的"历史模型回退"(_hist)只信任
  // 晚于该时刻的消息 —— 否则切走 provider 后,老会话历史里的旧 provider 模型 id
  // (如 mimo-v2.5-pro)会继续被发给新 provider,上游报"模型无可用渠道/para error"。
  providerEpoch: readLs('cgui-provider-epoch', 0),
  // U3/V1:/context 实测结果 { [sessionId]: { totalTokens, windowTokens, ts } }。
  // 这是权威来源 —— 徽章的分子/分母与按事件 usage/模型名猜测不一致时,以实测为准
  // (回合结束后台自动探测一次 + 点徽章手动探测都会回写)。仅内存态,不持久化。
  ctxMeasuredBySession: {},
  // /context 精确缓存按 canonical key 隔离；requestEpoch 只负责生成实例内唯一请求代次。
  ctxBreakdownBySession: {},
  contextRequestEpoch: 0,
  contextCacheRevision: 0,
  // Sessions currently handed off to phone remote control (sessionId → true).
  // While set, the GUI must NOT spawn `-p` turns for that session (both would
  // write the same jsonl). The composer locks and shows a reclaim banner.
  remoteControlled: {},

  // r345: 支线会话权威元数据缓存（key 为小写 sessionId）、创建中防连点状态与非阻塞全局提示条。
  sideBranchesById: {},
  creatingBranchByParent: {},
  sideBranchNotice: null,
  // r366: AI 建议子会话提案缓存（按小写 parentSessionId 分桶）及桌面宿主跨窗口无令牌占位标记。
  subsessionProposalsByParent: {},
  subsessionProposalsAuthBlockedByParent: {},
  // r247:输入框里还没发出的附件,按会话键分份(会话键 = 输入框的 permKey,与文字草稿 cgui-draft:<键> 同一个键;
  // 分屏各格共用这份映射、按各自的键取)。只在内存,含上传中 / 失败项、原始文件对象与预览;
  // 每次改动按键同步写本地存储镜像(utils/attachments.js writeDraftAttachmentsMirror,不含预览与文件内容)。
  draftAttachments: {},
  // r347: 全站结构化折叠上下文芯片队列（按 permKey 分槽，全局每条消息上限 20 张）
  draftContextChips: {},
  // r347: 可视化画布预合成快照缓存（permKey -> { [groupKey]: { cleanBaseBlob, cleanBaseWidth, cleanBaseHeight, itemsSnapshot, compositeBlob, compositeObjectUrl, updatedAt } }，跨会话全局 LRU 上限 6 组）
  draftCanvasSnapshots: {},
  // r347: 上下文芯片/配额/只读模式即时提示（{ text, level, at } | null）
  contextChipNotice: null,
  setContextChipNotice: (notice) => set({ contextChipNotice: notice ? { ...notice, at: Date.now() } : null }),
  setDraftContextChips: (key, updater) => {
    if (!key) return;
    const all = get().draftContextChips || {};
    const current = Array.isArray(all[key]) ? all[key] : [];
    const rawNext = typeof updater === 'function' ? updater(current) : updater;
    const list = (Array.isArray(rawNext) ? rawNext : [])
      .map((c) => (c && c.id && c.kind ? c : normalizeContextChip(c)))
      .filter(Boolean)
      .slice(0, CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE);
    const map = { ...all };
    if (list.length) map[key] = list;
    else delete map[key];
    set({ draftContextChips: map });
    if (isEphemeralDraftKey(key)) return;
    try {
      const storageKey = `cgui-draft-context-chips:${key}`;
      if (list.length) localStorage.setItem(storageKey, serializeDraftChipsMirror(list));
      else localStorage.removeItem(storageKey);
    } catch { /* ignore quota */ }
  },
  addDraftContextChip: (key, rawChip) => {
    const targetKey = key || focusedComposerKey(get());
    if (!targetKey) return { ok: false, reason: 'no-key' };
    const normalized = normalizeContextChip(rawChip);
    if (!normalized) return { ok: false, reason: 'invalid' };
    const all = get().draftContextChips || {};
    const current = Array.isArray(all[targetKey]) ? all[targetKey] : [];
    if (current.length >= CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE) {
      get().setContextChipNotice({
        level: 'warning',
        text: `上下文芯片已达上限（最多 ${CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE} 张），请先删除已有芯片后再添加`,
      });
      return { ok: false, reason: 'quota' };
    }
    get().setDraftContextChips(targetKey, [...current, normalized]);
    return { ok: true, chip: normalized, key: targetKey };
  },
  replaceDraftContextChipGroup: (key, groupKey, rawChips) => {
    const targetKey = key || focusedComposerKey(get());
    if (!targetKey || !groupKey) return { ok: false, reason: 'no-key' };
    const all = get().draftContextChips || {};
    const current = Array.isArray(all[targetKey]) ? all[targetKey] : [];
    const prevGroup = current.filter((c) => c?.groupKey === groupKey);
    const others = current.filter((c) => c?.groupKey !== groupKey);
    const quota = Math.max(0, CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE - others.length);
    const incoming = (Array.isArray(rawChips) ? rawChips : [])
      .map((c) => normalizeContextChip({ ...c, groupKey }))
      .filter(Boolean);
    const exceeded = incoming.length > quota;
    const keptIncoming = incoming.slice(0, quota);
    const keptBlobUrls = new Set(
      keptIncoming
        .map((c) => c?.cropPreviewUrl)
        .filter((u) => typeof u === 'string' && u.startsWith('blob:')),
    );
    for (const oldChip of prevGroup) {
      const u = oldChip?.cropPreviewUrl;
      if (typeof u === 'string' && u.startsWith('blob:') && !keptBlobUrls.has(u)) {
        try { URL.revokeObjectURL(u); } catch { /* ignore */ }
      }
    }
    if (exceeded) {
      for (const dropped of incoming.slice(quota)) {
        const u = dropped?.cropPreviewUrl;
        if (typeof u === 'string' && u.startsWith('blob:') && !keptBlobUrls.has(u)) {
          try { URL.revokeObjectURL(u); } catch { /* ignore */ }
        }
      }
      get().setContextChipNotice({
        level: 'warning',
        text: `上下文芯片已达上限（最多 ${CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE} 张），超出部分已跳过`,
      });
    }
    // 保持原组内卡片相对插入位置或追加在末尾
    const next = [...others, ...keptIncoming];
    get().setDraftContextChips(targetKey, next);
    if (keptIncoming.length === 0) {
      get().removeDraftCanvasSnapshot(targetKey, groupKey);
    }
    return { ok: !exceeded, count: keptIncoming.length, quota };
  },
  updateDraftContextChip: (key, chipId, patch) => {
    if (!key || !chipId) return;
    const all = get().draftContextChips || {};
    const current = Array.isArray(all[key]) ? all[key] : [];
    if (!current.some((c) => c?.id === chipId)) return;
    const next = current.map((c) => {
      if (c?.id !== chipId) return c;
      const merged = typeof patch === 'function' ? patch(c) : { ...c, ...patch };
      return normalizeContextChip(merged) || c;
    });
    get().setDraftContextChips(key, next);
  },
  removeDraftContextChip: (key, chipId) => {
    if (!key || !chipId) return null;
    const all = get().draftContextChips || {};
    const current = Array.isArray(all[key]) ? all[key] : [];
    const { nextChips, removed } = removeChipWithRestoredGroupSync(current, chipId);
    if (!removed) return null;
    if (removed.cropPreviewUrl && removed.cropPreviewUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(removed.cropPreviewUrl); } catch { /* ignore */ }
    }
    get().setDraftContextChips(key, nextChips);

    // 若属于某个活跃画布组（groupKey），关画布后在左侧删单张子芯片仍需无残影重合成最新大图
    if (removed.groupKey) {
      const gk = removed.groupKey;
      const remainingGroupChips = nextChips.filter((c) => c?.groupKey === gk);
      const snap = get().draftCanvasSnapshots?.[key]?.[gk];
      if (remainingGroupChips.length === 0) {
        get().removeDraftCanvasSnapshot(key, gk);
      } else if (snap?.cleanBaseBlob && Array.isArray(snap.itemsSnapshot)) {
        const remainingIds = new Set(remainingGroupChips.map((c) => c.id));
        const nextItems = snap.itemsSnapshot.filter((it) => remainingIds.has(it.chipId || it.id));
        if (nextItems.length === 0) {
          get().removeDraftCanvasSnapshot(key, gk);
        } else {
          // 同步更新 itemsSnapshot 并经单调代次校验触发后台无残影重合成（登记 pending promise 供发送前等待）
          const recomposePromise = runGuardedCanvasRecompose({
            key,
            groupKey: gk,
            cleanBaseBlob: snap.cleanBaseBlob,
            nextItems,
            composeFn: composeAnnotatedImage,
            isStillValid: () => Boolean(get().draftCanvasSnapshots?.[key]?.[gk]),
            onApply: (composed, gen) => {
              const latestSnap = get().draftCanvasSnapshots?.[key]?.[gk];
              if (!latestSnap) {
                if (composed.objectUrl) { try { URL.revokeObjectURL(composed.objectUrl); } catch { /* ignore */ } }
                return;
              }
              get().setDraftCanvasSnapshot(key, gk, {
                ...latestSnap,
                itemsSnapshot: nextItems,
                compositeBlob: composed.blob,
                compositeObjectUrl: composed.objectUrl,
                updatedAt: Date.now(),
              }, { expectedGen: gen });
            },
          });
          registerPendingCanvasRecompose(key, recomposePromise);
        }
      }
      // 通知当前仍挂载的画布同步删除该项
      try {
        window.dispatchEvent(new CustomEvent('cgui:context-chip-removed', {
          detail: { key, chipId, groupKey: gk, sourceCommentId: removed.sourceCommentId || null },
        }));
      } catch { /* ignore */ }
    } else if (removed.sourceCommentId) {
      try {
        window.dispatchEvent(new CustomEvent('cgui:context-chip-removed', {
          detail: { key, chipId, groupKey: null, sourceCommentId: removed.sourceCommentId },
        }));
      } catch { /* ignore */ }
    }
    return removed;
  },
  clearDraftContextChips: (key) => {
    if (!key) return;
    const current = get().draftContextChips?.[key] || [];
    for (const c of current) {
      if (c?.cropPreviewUrl && c.cropPreviewUrl.startsWith('blob:')) {
        try { URL.revokeObjectURL(c.cropPreviewUrl); } catch { /* ignore */ }
      }
    }
    get().setDraftContextChips(key, []);
    get().clearDraftCanvasSnapshotsForKey(key);
    dispatchWindowEventSafe('cgui:context-chips-cleared', { key });
  },
  setDraftCanvasSnapshot: (key, groupKey, snap, opts = null) => {
    if (!key || !groupKey) return;
    if (!snap) {
      get().removeDraftCanvasSnapshot(key, groupKey);
      return;
    }
    if (opts && Number.isInteger(opts.expectedGen)) {
      if (!isLatestCanvasRecomposeGen(key, groupKey, opts.expectedGen)) {
        if (snap.compositeObjectUrl) {
          try { URL.revokeObjectURL(snap.compositeObjectUrl); } catch { /* ignore */ }
        }
        return;
      }
    } else {
      bumpCanvasRecomposeGen(key, groupKey);
    }
    const all = get().draftCanvasSnapshots || {};
    const prevKeyMap = all[key] || {};
    const prevSnap = prevKeyMap[groupKey];
    if (prevSnap?.compositeObjectUrl && prevSnap.compositeObjectUrl !== snap.compositeObjectUrl) {
      try { URL.revokeObjectURL(prevSnap.compositeObjectUrl); } catch { /* ignore */ }
    }
    const nextEntry = {
      ...snap,
      updatedAt: Number.isFinite(snap.updatedAt) ? snap.updatedAt : Date.now(),
    };
    const nextAll = {
      ...all,
      [key]: { ...prevKeyMap, [groupKey]: nextEntry },
    };

    // 跨会话全局 LRU 上限 6 组：超限时淘汰最久未用组并严格 revokeObjectURL
    const flat = [];
    for (const [k, gm] of Object.entries(nextAll)) {
      if (!gm || typeof gm !== 'object') continue;
      for (const [gk, entry] of Object.entries(gm)) {
        if (!entry) continue;
        flat.push({ k, gk, updatedAt: entry.updatedAt || 0, entry });
      }
    }
    if (flat.length > CONTEXT_CHIP_LIMITS.MAX_CANVAS_SNAPSHOT_LRU) {
      flat.sort((a, b) => a.updatedAt - b.updatedAt);
      const excess = flat.length - CONTEXT_CHIP_LIMITS.MAX_CANVAS_SNAPSHOT_LRU;
      for (let i = 0; i < excess; i += 1) {
        const victim = flat[i];
        if (victim.k === key && victim.gk === groupKey) continue;
        if (victim.entry?.compositeObjectUrl) {
          try { URL.revokeObjectURL(victim.entry.compositeObjectUrl); } catch { /* ignore */ }
        }
        clearCanvasRecomposeGen(victim.k, victim.gk);
        const cloneKm = { ...(nextAll[victim.k] || {}) };
        delete cloneKm[victim.gk];
        if (Object.keys(cloneKm).length === 0) delete nextAll[victim.k];
        else nextAll[victim.k] = cloneKm;
      }
    }
    set({ draftCanvasSnapshots: nextAll });
  },
  removeDraftCanvasSnapshot: (key, groupKey) => {
    if (!key || !groupKey) return;
    clearCanvasRecomposeGen(key, groupKey);
    const all = get().draftCanvasSnapshots || {};
    const prevKeyMap = all[key];
    if (!prevKeyMap || !prevKeyMap[groupKey]) return;
    const oldSnap = prevKeyMap[groupKey];
    if (oldSnap?.compositeObjectUrl) {
      try { URL.revokeObjectURL(oldSnap.compositeObjectUrl); } catch { /* ignore */ }
    }
    const nextKeyMap = { ...prevKeyMap };
    delete nextKeyMap[groupKey];
    const nextAll = { ...all };
    if (Object.keys(nextKeyMap).length === 0) delete nextAll[key];
    else nextAll[key] = nextKeyMap;
    set({ draftCanvasSnapshots: nextAll });
  },
  clearDraftCanvasSnapshotsForKey: (key) => {
    if (!key) return;
    clearCanvasRecomposeGen(key);
    const all = get().draftCanvasSnapshots || {};
    const prevKeyMap = all[key];
    if (!prevKeyMap) return;
    for (const snap of Object.values(prevKeyMap)) {
      if (snap?.compositeObjectUrl) {
        try { URL.revokeObjectURL(snap.compositeObjectUrl); } catch { /* ignore */ }
      }
    }
    const nextAll = { ...all };
    delete nextAll[key];
    set({ draftCanvasSnapshots: nextAll });
  },
  migrateDraftContextChips: (fromKey, toKey) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    const allChips = get().draftContextChips || {};
    const moving = Array.isArray(allChips[fromKey]) ? allChips[fromKey] : [];
    if (moving.length > 0) {
      const existing = Array.isArray(allChips[toKey]) ? allChips[toKey] : [];
      const seen = new Set(existing.map((c) => c?.id));
      const merged = [...moving.filter((c) => !seen.has(c?.id)), ...existing].slice(0, CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE);
      const nextChips = { ...allChips, [toKey]: merged };
      delete nextChips[fromKey];
      set({ draftContextChips: nextChips });
      try {
        if (!isEphemeralDraftKey(toKey)) {
          localStorage.setItem(`cgui-draft-context-chips:${toKey}`, serializeDraftChipsMirror(merged));
        }
        if (!isEphemeralDraftKey(fromKey)) {
          localStorage.removeItem(`cgui-draft-context-chips:${fromKey}`);
        }
      } catch { /* ignore */ }
    }
    const allSnaps = get().draftCanvasSnapshots || {};
    if (allSnaps[fromKey]) {
      const nextSnaps = {
        ...allSnaps,
        [toKey]: { ...(allSnaps[toKey] || {}), ...allSnaps[fromKey] },
      };
      delete nextSnaps[fromKey];
      set({ draftCanvasSnapshots: nextSnaps });
    }
  },
  restoreDraftContextChips: (key) => {
    if (!key || isEphemeralDraftKey(key)) return;
    const existing = get().draftContextChips?.[key];
    if (Array.isArray(existing) && existing.length > 0) return;
    try {
      const raw = localStorage.getItem(`cgui-draft-context-chips:${key}`);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length === 0) return;
      const restored = parsed.map((c) => normalizeContextChip(c)).filter(Boolean);
      if (restored.length > 0) {
        get().setDraftContextChips(key, restored);
      }
    } catch { /* ignore */ }
  },
  // 整份改写某个会话键下的附件:输入框添加、移除、回填、发送后清空都走这里,键由调用方显式给出。
  setDraftAttachments: (key, updater) => {
    if (!key) return;
    const all = get().draftAttachments || {};
    const current = Array.isArray(all[key]) ? all[key] : [];
    const next = typeof updater === 'function' ? updater(current) : updater;
    const list = Array.isArray(next) ? next.filter(Boolean) : [];
    const map = { ...all };
    if (list.length) map[key] = list; else delete map[key];
    set({ draftAttachments: map });
    if (!isEphemeralDraftKey(key)) writeDraftAttachmentsMirror(key, list);
  },
  // 按附件编号改写(上传完成 / 失败、恢复后剔除服务端已不存在的):编号全局唯一,在哪个会话键下找到就改哪一份,
  // 不看哪个窗格正在显示哪个会话 —— 上传途中切走不会写进别的会话;新会话途中拿到正式编号(迁移)后照样找得到。
  // fn 返回 null 即移除该项;编号已不在任何一份里(用户已移除或已发送)时什么也不做。
  patchDraftAttachments: (ids, fn) => {
    const idSet = ids instanceof Set ? ids : new Set(ids || []);
    if (!idSet.size) return;
    const all = get().draftAttachments || {};
    let map = null;
    for (const [key, list] of Object.entries(all)) {
      if (!Array.isArray(list) || !list.some((a) => idSet.has(a?.id))) continue;
      const next = list.map((a) => (idSet.has(a?.id) ? fn(a) : a)).filter(Boolean);
      if (!map) map = { ...all };
      if (next.length) map[key] = next; else delete map[key];
      if (!isEphemeralDraftKey(key)) writeDraftAttachmentsMirror(key, next);
    }
    if (map) set({ draftAttachments: map });
  },
  // 新会话拿到正式编号:与文字草稿在同一处迁移(App.jsx 草稿迁移块),内存那份与本地存储镜像一起改到新键下。
  migrateDraftAttachments: (fromKey, toKey) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    if (draftAttachmentRestores.has(fromKey) && !draftAttachmentRestores.has(toKey)) {
      draftAttachmentRestores.set(toKey, draftAttachmentRestores.get(fromKey));
    }
    const all = get().draftAttachments || {};
    const moving = Array.isArray(all[fromKey]) ? all[fromKey] : [];
    if (!moving.length) {
      if (!isEphemeralDraftKey(fromKey) && !isEphemeralDraftKey(toKey)) {
        moveDraftAttachmentsMirror(fromKey, toKey);
      }
      return;
    }
    const existing = Array.isArray(all[toKey]) ? all[toKey] : [];
    const seen = new Set(existing.map((a) => a?.id));
    const merged = [...moving.filter((a) => !seen.has(a?.id)), ...existing];
    const map = { ...all, [toKey]: merged };
    delete map[fromKey];
    set({ draftAttachments: map });
    if (!isEphemeralDraftKey(toKey)) writeDraftAttachmentsMirror(toKey, merged);
    if (!isEphemeralDraftKey(fromKey)) writeDraftAttachmentsMirror(fromKey, []);
  },
  // 刷新或重开应用后第一次进入某会话、内存里还没有它的附件时,从本地存储镜像恢复(每个键每次页面运行只读一次)。
  // 已上传完成的按保存时的样子先放回,再经 POST /api/upload/check 核对,服务端已不存在的剔除;刷新前没上传完成或
  // 上传失败的不恢复。检查请求失败时附件按原样恢复,恢复不了的只算没上传完成的那些。
  restoreDraftAttachments: (key) => {
    if (!key || isEphemeralDraftKey(key)) return Promise.resolve();
    const known = draftAttachmentRestores.get(key);
    if (known) return known.promise;
    const entry = { promise: null, lost: 0, taken: false };
    draftAttachmentRestores.set(key, entry);
    entry.promise = (async () => {
      const all = get().draftAttachments || {};
      if (Array.isArray(all[key]) && all[key].length) return;
      const { restorable, unrecoverable } = readDraftAttachmentsMirror(key);
      entry.lost = unrecoverable;
      if (!restorable.length) {
        if (unrecoverable) writeDraftAttachmentsMirror(key, []);
        return;
      }
      const restored = restorable.map((a) => ({ ...a, preview: null, status: 'uploaded', id: newDraftAttachmentId() }));
      get().setDraftAttachments(key, (prev) => [...restored, ...prev]);
      const missing = await findMissingUploads(restored.map((a) => a.path));
      if (!missing || !missing.size) return;
      const gone = new Set(restored.filter((a) => missing.has(a.path)).map((a) => a.id));
      get().patchDraftAttachments(gone, () => null);
      entry.lost += gone.size;
    })().catch(() => {});
    return entry.promise;
  },
  // 取走某会话「附件未能恢复」的个数(只给一次,之后返回 0)。
  takeDraftAttachmentRestoreNotice: (key) => {
    const entry = draftAttachmentRestores.get(key);
    if (!entry || entry.taken || !entry.lost) return 0;
    entry.taken = true;
    return entry.lost;
  },
  // When enabled, spawn includes `--add-dir $HOME` so Claude can READ any file
  // under the user's home directory by default. Writes/edits still require
  // permission (unless mode is bypassPermissions / acceptEdits).
  globalRead: readLs('cgui-global-read', true),

  // UI state — selectedProject persisted so refresh keeps the project context.
  // r11-②:selectedSession 的启动恢复改为默认关闭 —— 启动/刷新进 Home(首页新建
  // 会话形态),设置「启动时恢复上次会话」('cgui-restore-last-session'='1')保留旧
  // 行为。仅门控启动读取;运行期写入照旧,开着开关的下次启动仍能恢复。
  selectedProject: readLs('cgui-selected-project', null),
  selectedSession: RESTORE_LAST_ON_BOOT ? readLs('cgui-selected-session', null) : null,

  // Multi-pane state (Phase 2). paneCount = 1..6 panes visible side-by-side.
  // Pane 0 MIRRORS the legacy selectedSession / messages so existing reads
  // outside SessionDetail keep working unchanged. Panes 1..5 live in the
  // sparse arrays below — each slot is independently null-able so closing a
  // middle pane just splices it out without disturbing other slots.
  //
  // splitMode is derived (paneCount > 1) but exported for legacy code that
  // checks `if (splitMode)` for branching.
  paneCount: INITIAL_PANE_COUNT,
  // paneSessions[0] always == selectedSession; index 1..5 are extra panes.
  // r11-②:启动默认进 Home → 全窗格不恢复会话(与 selectedSession 同一开关门控;
  // 只恢复 pane 0 不恢复其余会造成分屏半恢复的怪态)。
  paneSessions: (() => {
    if (!RESTORE_LAST_ON_BOOT) return [null, null, null, null, null, null];
    const arr = readLs('cgui-pane-sessions', [null, null, null, null, null, null]);
    const padded = Array.isArray(arr) ? arr.slice(0, 6) : [];
    while (padded.length < 6) padded.push(null);
    // pane 0 reload from legacy slot so refresh in single mode also restores
    padded[0] = readLs('cgui-selected-session', null);
    return padded;
  })(),
  // paneMessages is in-memory only (re-fetched on session load). Persisting
  // it would bloat localStorage and the on-disk jsonl is the source of truth.
  paneMessages: [[], [], [], [], [], []],
  // 串扰窗口1(跨会话串显根源):paneMessages 每格的归属 sessionId(draft/空=null)。
  // 切会话只换 paneSessions、fetch 异步回来前 paneMessages 仍是上个会话的 —— 渲染层
  // 据此标记同步判定"这份历史属于当前会话吗",不属于就当空数组,零窗口期。
  paneMessagesSid: [null, null, null, null, null, null],
  // r151l:每个窗格的历史分页账 { sessionId, hasMore, beforeCursor, loaded, total, loading, capped }。
  // 只在 sessionId 与窗格当前会话一致时可信;切会话/关窗格时清空(setPaneSession / closePane)。
  historyPagingByTab: [null, null, null, null, null, null],
  // r207:各窗格本次打开的会话第一次加载历史的结果:{ sessionId, ok:true } | { sessionId, failed:'timeout'|'failed' } | null。
  // 失败且窗格里还没有这个会话的消息时,对话区显示失败原因与「重试」;切会话 / 重新请求成功时清掉。
  historyLoadByTab: [null, null, null, null, null, null],
  // r151l 判官修正(窄复审①细化为按 (sessionId, tab, lane) 分账):每窗格一条 refresh
  // (fetchMessages)+ 一条 older(loadOlderMessages)请求代号,互不作废;切会话/换 pane
  // 会话时 resetHistoryRequestSeq 统一作废。见 utils/historyPaging.js 的 nextHistoryRequestSeq。
  historyReqSeqByTab: [null, null, null, null, null, null],
  // r364: 6 格窗格专属全会话回合索引（取代无界按会话表）、jump 线代号与跳转加载反馈态。
  paneTurnIndexByTab: [null, null, null, null, null, null],
  historyJumpSeqByTab: [null, null, null, null, null, null],
  historyJumpStateByTab: [null, null, null, null, null, null],
  // 整会话用量聚合(keyed by sessionId,服务端随 /messages 端点返回)。按 sessionId
  // 而非 pane 索引存放 —— 分屏关窗/换绑不需要 splice 同步,同会话多窗格天然共享。
  usageTotalsBySession: {},
  // r151l 判官修正:整会话的**全量**统计(工具数/模型/按模型用量),同样随 /messages 返回。
  // 会话徽章/弹层/手机条不再对已加载窗口做 reduce —— 300+ 条会话只加载 120 条时,
  // 费用/工具数/模型也必须是全量,和 token 同一范围。
  historyStatsBySession: {},
  // r365: 跨页继承历史摘要（sessionId -> { inheritedTurnCount, inheritedItemCount, lastInheritedParentUuid }）
  inheritanceSummaryBySession: {},
  // r365: 纯内存分屏权重覆盖（用于 1 主 + 1 支的 62/38 或记忆比例、以及含草稿支线时冻结 cgui-layout-dims-v1 写盘）
  ephemeralPaneWeights: null,
  setEphemeralPaneWeights: (next) => set({ ephemeralPaneWeights: next || null }),
  // Stable per-pane identity tokens. SplitMain keys each SessionDetail by these
  // (not by position), so closePane's left-shift keeps every surviving pane's
  // React instance — and its live streaming state — paired with its session.
  // In-memory only; layout positions are restored from paneSessions on reload.
  paneIds: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'],
  // R13:每个窗格当前 owner 绑定轮次的代际(发布为该 pane 与其流动内容容器的
  // data-generation)。与 paneIds 同生命周期:splice/清空时同步轮换。
  paneGenerations: Array.from({ length: 6 }, freshGeneration),
  activeTabIndex: INITIAL_ACTIVE_TAB, // 已夹到 [0, paneCount-1](见 INITIAL_ACTIVE_TAB)
  // Background-process pids per session, surfaced for sidebar dots + top
  // badge. Populated by SessionDetail's backgroundPid poll. Shape:
  //   { [sessionId]: pid }
  backgroundSessions: {},

  // M3(Q9): 非聚焦会话完成回复时的悬浮提醒。[{id, sessionId, projectHash, title, summary, ts}]
  completionToasts: [],
  pushCompletionToast: (t) => set((s) => ({
    completionToasts: [...s.completionToasts.filter((x) => x.sessionId !== t.sessionId), { ...t, id: `${t.sessionId}-${Date.now()}` }],
  })),
  removeCompletionToast: (id) => set((s) => ({
    completionToasts: s.completionToasts.filter((x) => x.id !== id),
  })),
  // 跨重启 draft→real sidecar 恢复发生在 session 列表水合层，不属于任一仍挂载的
  // composer；失败必须进入全局可见状态，不能被 fire-and-forget 的 Promise 吞掉。
  attachmentRecoveryNotice: null,
  reportAttachmentRecovery: (result) => {
    const text = attachmentSidecarNotice(result);
    if (text) set({ attachmentRecoveryNotice: { id: Date.now(), text } });
  },
  dismissAttachmentRecoveryNotice: () => set({ attachmentRecoveryNotice: null }),
  // r333: 跨页面 Worktree 操作提醒（如 HomeState 复用本地已有分支后页面切换卸载，提醒仍持续可见）
  worktreeNotice: null,
  showWorktreeNotice: (text) => set({ worktreeNotice: text ? { id: Date.now(), text: String(text) } : null }),
  dismissWorktreeNotice: () => set({ worktreeNotice: null }),

  // splitMode = 派生自 `paneCount > 1`,导出给按 `if (splitMode)` 分支的调用方(App.jsx 多处)。
  // 取同一个 INITIAL_PANE_COUNT:原来这里重读一次存储且不夹上界,存了 8 就成了
  // 「paneCount=1 而 splitMode=true」的自相矛盾态。
  splitMode: INITIAL_PANE_COUNT > 1,

  // In-flight subagent state keyed by the parent Task tool_use.id. Each entry:
  //   { id, name, description, status, startedAt,
  //     text: [], thinking: [], toolCalls: [], result }
  // App.jsx reader populates this; AgentMonitorPanel + TaskCard render it.
  activeAgents: {},
  viewingAgentByTab: {},  // #9/AZ6:per-tab 在主区打开的子代理 id(分屏隔离,原全局单值会让 A 的子代理占用 B 窗格)
  // r355: 追踪由 openSubagentInSplit 专开的子智能体分屏 paneId 集合，以及显式重置均分权重的递增代号
  subagentSplitPaneIds: {},
  paneWeightsEpoch: 0,
  // r317:工作流续跑联动禁用表 { [runId]: true }、工作流内单停防连点表 { [agentId]: true }、子代理独立草稿表 { [`${sid}:${agentId}`]: string }
  resumingWorkflowRuns: {},
  stoppingWfAgents: {},
  subagentDrafts: {},

  // 直播补齐(2026-09-13):子代理【完成那一刻】服务端随事件推来的金额条目,键 = toolUseId
  // (与卡片、与历史 subUsage.agents[] 同一把键)。条目形状与历史那条逐字段相同,故消费端
  // (TurnBubble 的索引 / 监控面板)一个字不用改。历史接管后是整体替换,不叠加 —— 只有
  // uuid 以 streaming/chat- 开头的本地副本才读它(那时历史那份还没到)。
  // 不随流结束清:后台子代理跨回合完成,面板要一直看得见;上限只为防长会话无限累积。
  liveSubUsage: {},
  pushLiveSubUsage: (entry) => set((s) => {
    const id = entry?.toolUseId;
    if (!id) return s; // r148 P1:没东西可写就原样返回(返回 {} 也会通知全部订阅者)
    const next = { ...s.liveSubUsage, [id]: entry };
    const keys = Object.keys(next);
    if (keys.length > LIVE_SUB_USAGE_MAX) delete next[keys[0]]; // 插入序 = 最老的在最前
    return { liveSubUsage: next };
  }),

  // 侧栏状态符号数据源:有活跃 chat-process 的 sessionId(转圈)+ 它们的 cwd(让
  // ProjectList 在任一会话运行时给项目转圈)。App 每 1.5s 轮询 /agents/active 写入;
  // setter 在内容不变时原样返回 state:Set 引用稳定,且**不通知任何订阅者**。
  // r148 P1:这里原来返回 {} —— zustand 5 里返回 {} 照样换一个新的 state 对象并通知全部订阅者
  // (只有返回原 state 才不通知),于是空闲时每 1.5 秒把所有选择器白跑一遍、整库订阅的组件整体重渲染。
  runningSessionIds: new Set(),
  runningCwds: new Set(),
  // r363 M2: SDK 会话状态（仅存非 idle: running / requires_action）+ 单调 wsSeq 防重连对账倒灌与 idle 复活。
  wsSeq: 0,
  sdkSessionStateBySid: {},
  sdkIdleExplicitBySid: {},
  isSessionPendingDelete: (sid) => hasPendingDelete(get().pendingDeleteSessions, sid),
  clearExplicitIdleForSession: (sessionId) => set((s) => {
    const low = normSidKey(sessionId);
    if (!low) return s;
    if (hasPendingDelete(s.pendingDeleteSessions, sessionId) || isRecentlyDeleted(sessionId)) return s;
    const matchKey = findMatchingKey(s.sdkIdleExplicitBySid, low);
    if (!matchKey) return s;
    const nextSeq = (s.wsSeq || 0) + 1;
    rememberWsSeq(low, nextSeq);
    const nextIdle = { ...s.sdkIdleExplicitBySid };
    deleteMatchingKeys(nextIdle, low);
    return {
      wsSeq: nextSeq,
      sdkIdleExplicitBySid: nextIdle,
    };
  }),
  applyWsSessionState: ({ sessionId, state, projectHash = null } = {}) => set((s) => {
    const low = normSidKey(sessionId);
    if (!low) return s;
    if (state !== 'idle' && state !== 'running' && state !== 'requires_action') return s;
    const nextSeq = (s.wsSeq || 0) + 1;
    rememberWsSeq(low, nextSeq);
    if (state === 'idle') {
      const hadState = findMatchingKey(s.sdkSessionStateBySid, low) !== null;
      const nextStates = hadState ? { ...s.sdkSessionStateBySid } : s.sdkSessionStateBySid;
      if (hadState) deleteMatchingKeys(nextStates, low);
      const existingIdleKey = findMatchingKey(s.sdkIdleExplicitBySid, low);
      const sameIdle = existingIdleKey !== null && s.sdkIdleExplicitBySid[existingIdleKey] === true;
      const nextIdle = sameIdle ? s.sdkIdleExplicitBySid : { ...s.sdkIdleExplicitBySid };
      if (!sameIdle) {
        deleteMatchingKeys(nextIdle, low);
        nextIdle[sessionId] = true;
      }
      return {
        wsSeq: nextSeq,
        ...(hadState ? { sdkSessionStateBySid: nextStates } : {}),
        ...(nextIdle !== s.sdkIdleExplicitBySid ? { sdkIdleExplicitBySid: nextIdle } : {}),
      };
    }
    const curKey = findMatchingKey(s.sdkSessionStateBySid, low);
    const cur = curKey ? s.sdkSessionStateBySid[curKey] : null;
    const nextHash = (typeof projectHash === 'string' && projectHash) ? projectHash : (cur?.projectHash || null);
    const sameState = Boolean(cur && curKey === sessionId && cur.state === state && cur.projectHash === nextHash);
    const nextStates = sameState ? s.sdkSessionStateBySid : { ...s.sdkSessionStateBySid };
    if (!sameState) {
      deleteMatchingKeys(nextStates, low);
      nextStates[sessionId] = { state, projectHash: nextHash };
    }
    const hadIdle = findMatchingKey(s.sdkIdleExplicitBySid, low) !== null;
    const nextIdle = hadIdle ? { ...s.sdkIdleExplicitBySid } : s.sdkIdleExplicitBySid;
    if (hadIdle) deleteMatchingKeys(nextIdle, low);
    return {
      wsSeq: nextSeq,
      ...(sameState ? {} : { sdkSessionStateBySid: nextStates }),
      ...(hadIdle ? { sdkIdleExplicitBySid: nextIdle } : {}),
    };
  }),
  reconcileSdkSessionStates: (activeList, reqSeq = 0) => set((s) => {
    const seqThreshold = Number.isFinite(reqSeq) ? reqSeq : 0;
    const liveFromServer = new Map(); // low -> { sessionId, state, projectHash }
    const liveProcessLows = new Set(); // stoppable && status not idle/done/error
    const activeRunningLows = new Set(); // liveProcessLows && sdkSessionState !== 'idle'
    for (const a of Array.isArray(activeList) ? activeList : []) {
      if (!a || a.kind !== 'chat-process' || a.stoppable !== true || !a.sessionId) continue;
      const sid = a.sessionId;
      const low = normSidKey(sid);
      if (!low) continue;
      if (hasPendingDelete(s.pendingDeleteSessions, sid) || isRecentlyDeleted(sid)) continue;
      const isFinishedOrIdle = a.status === 'idle' || a.status === 'done' || a.status === 'error';
      if (isFinishedOrIdle) continue;
      liveProcessLows.add(low);
      if (a.sdkSessionState !== 'idle') {
        activeRunningLows.add(low);
      }
      if (a.sdkSessionState === 'running' || a.sdkSessionState === 'requires_action') {
        liveFromServer.set(low, {
          sessionId: sid,
          state: a.sdkSessionState,
          projectHash: typeof a.projectHash === 'string' && a.projectHash ? a.projectHash : null,
        });
      }
    }
    const nextStates = { ...s.sdkSessionStateBySid };
    let statesChanged = false;
    for (const sid of Object.keys(nextStates)) {
      const low = normSidKey(sid);
      if (liveFromServer.has(low)) continue;
      if (getWsSeqForSid(low) > seqThreshold) continue;
      delete nextStates[sid];
      statesChanged = true;
    }
    for (const [low, info] of liveFromServer.entries()) {
      if (getWsSeqForSid(low) > seqThreshold) continue;
      const curKey = findMatchingKey(nextStates, low);
      const cur = curKey ? nextStates[curKey] : null;
      const nextHash = info.projectHash || cur?.projectHash || null;
      if (!cur || curKey !== info.sessionId || cur.state !== info.state || cur.projectHash !== nextHash) {
        if (curKey && curKey !== info.sessionId) delete nextStates[curKey];
        nextStates[info.sessionId] = { state: info.state, projectHash: nextHash };
        statesChanged = true;
      }
    }
    // 清理已退出/转空闲或已进入新一轮运行(sdkSessionState !== 'idle')进程的陈旧 sdkIdleExplicitBySid：
    // 仅在 reqSeq >= lastWsSeqBySid 且会话不在删除/最近删除保护窗口内时执行，严守 B11 防旧回包复活。
    let idleChanged = false;
    const nextIdle = { ...s.sdkIdleExplicitBySid };
    for (const sid of Object.keys(nextIdle)) {
      const low = normSidKey(sid);
      if (!low) { delete nextIdle[sid]; idleChanged = true; continue; }
      if (hasPendingDelete(s.pendingDeleteSessions, sid) || isRecentlyDeleted(sid)) continue;
      if (getWsSeqForSid(low) > seqThreshold) continue;
      if (!liveProcessLows.has(low) || activeRunningLows.has(low)) {
        delete nextIdle[sid];
        idleChanged = true;
      }
    }
    if (!statesChanged && !idleChanged) return s;
    return {
      ...(statesChanged ? { sdkSessionStateBySid: nextStates } : {}),
      ...(idleChanged ? { sdkIdleExplicitBySid: nextIdle } : {}),
    };
  }),
  clearSdkSessionStateForIds: (sessionIds) => set((s) => {
    const ids = (Array.isArray(sessionIds) ? sessionIds : [sessionIds]).filter((x) => typeof x === 'string' && x);
    if (ids.length === 0) return s;
    const nextSeq = (s.wsSeq || 0) + 1;
    let statesChanged = false;
    let idleChanged = false;
    const nextStates = { ...s.sdkSessionStateBySid };
    const nextIdle = { ...s.sdkIdleExplicitBySid };
    for (const sid of ids) {
      const low = normSidKey(sid);
      if (!low) continue;
      rememberWsSeq(low, nextSeq);
      if (deleteMatchingKeys(nextStates, low)) statesChanged = true;
      const existingIdleKey = findMatchingKey(nextIdle, low);
      if (existingIdleKey !== sid || nextIdle[sid] !== true) {
        deleteMatchingKeys(nextIdle, low);
        nextIdle[sid] = true;
        idleChanged = true;
      }
    }
    return {
      wsSeq: nextSeq,
      ...(statesChanged ? { sdkSessionStateBySid: nextStates } : {}),
      ...(idleChanged ? { sdkIdleExplicitBySid: nextIdle } : {}),
    };
  }),
  setRunningStatus: (ids, cwds) => set((s) => {
    const sameIds = s.runningSessionIds.size === ids.size && [...ids].every((x) => s.runningSessionIds.has(x));
    const sameCwds = s.runningCwds.size === cwds.size && [...cwds].every((x) => s.runningCwds.has(x));
    if (sameIds && sameCwds) return s;
    return {
      runningSessionIds: sameIds ? s.runningSessionIds : ids,
      runningCwds: sameCwds ? s.runningCwds : cwds,
    };
  }),

  // Message queue per session: { [sessionKey]: [{ text, attachments, queuedAt }] }
  // Keyed by sessionId (or 'draft' for unsent drafts). When user types during
  // streaming + clicks 入队, message goes here. handleSend pops the queue after
  // the current chat finishes.
  // 持久化(#6):队列只活内存时刷新/崩溃即丢(排队消息凭空消失)。init 从 localStorage
  // 读回,每次变更由文件尾 subscribe 镜像写入。崩溃后恢复 = 消息留在队列里等重发,
  // 不自动发送(自动发可能撞正在进行的回合)。
  messageQueue: recoveredQueueMap,
  // r223(接口 3.9.5 / 3.9.9):会话级标记,只在内存。queuedTurnRunning = 命令行正在跑由排队消息开始的一轮(收到 started 且
  // kind:'turn' 时记);settingsChangedMidTurn = 回合中切过模型 / 思考强度(在时交付器不交付)。窗格看到这一轮的流结束、或后台
  // 进程消失时用 clearTurnFlags 一起清。reconcileBusyBy = 各会话最近一次核对(接口 3.4)的 busyBy,排队栏状态行据此选文字。
  queuedTurnRunning: {},
  settingsChangedMidTurn: {},
  reconcileBusyBy: {},
  // r223 第二批第 24 条:各会话回过 409 native-queue-unsupported(旧版命令行)的进程号。交付器对同一个进程不再交付,进程换了再试;只在内存。
  nativeQueueUnsupportedPid: {},
  // r196:正在删除(含撤销窗口)的会话键。后台排空不发这些会话的排队;不落盘(刷新后遗留排队本来就不在后台发)。
  pendingDeleteSessions: new Set(),
  markSessionDeleting: (keys) => set((s) => {
    const list = (Array.isArray(keys) ? keys : [keys]).filter((k) => typeof k === 'string' && k);
    if (!list.length || list.every((k) => s.pendingDeleteSessions.has(k))) return s;
    return { pendingDeleteSessions: new Set([...s.pendingDeleteSessions, ...list]) };
  }),
  unmarkSessionDeleting: (keys) => set((s) => {
    const list = (Array.isArray(keys) ? keys : [keys]).filter((k) => typeof k === 'string' && k);
    if (!list.length) return s;
    const lowSet = new Set(list.map((k) => normSidKey(k)).filter(Boolean));
    let removed = false;
    const next = new Set();
    for (const item of s.pendingDeleteSessions) {
      if (list.includes(item) || lowSet.has(normSidKey(item))) {
        removed = true;
      } else {
        next.add(item);
      }
    }
    return removed ? { pendingDeleteSessions: next } : s;
  }),

  // r26-B1:孤儿 draft 队列 { [queueKey]: { projectHash, items[] } }。
  // 启动时从 messageQueue 里摘出的无主 draft 排队消息(见模块顶部回收段)。
  // 保留数据等用户处置:Home 横幅按 projectHash 过滤展示,「填入输入框」逐条
  // 摘除、「丢弃」整键移除 —— 两条路都从此表出清,绝不回流 messageQueue。
  orphanDraftQueues: initialOrphanDraftQueues,
  // 丢弃单个孤儿键(整键消息全丢)。persist 同步,刷新不复活。
  discardOrphanDraftQueue: (queueKey) => set((s) => {
    if (!s.orphanDraftQueues?.[queueKey]) return s;
    const next = { ...s.orphanDraftQueues };
    delete next[queueKey];
    persistOrphanDraftQueues(next);
    return { orphanDraftQueues: next };
  }),
  // 「全部丢弃」只清当前项目可见集(跨项目隔离:不把别的项目的孤儿一并抹掉)。
  discardOrphanDraftQueuesFor: (projectHash) => set((s) => {
    const cur = s.orphanDraftQueues || {};
    const next = Object.fromEntries(Object.entries(cur)
      .filter(([, v]) => v?.projectHash !== projectHash));
    if (Object.keys(next).length === Object.keys(cur).length) return s;
    persistOrphanDraftQueues(next);
    return { orphanDraftQueues: next };
  }),
  // r146b:运行中补一条孤儿。回退中途切走、会话又被裁空(侧栏不再列出它)时,本来要重发的内容
  // 无处可去 —— 进首页「未发出的消息」横幅(按 projectHash 过滤,可填回输入框、含附件)。持久化
  // 写失败就不改表,返回 false(调用方据此知道没留住)。
  addOrphanDraftMessage: (queueKey, projectHash, item) => {
    let ok = false;
    set((s) => {
      if (!queueKey || !item) return s;
      const cur = s.orphanDraftQueues || {};
      const entry = cur[queueKey] || { projectHash: projectHash || draftQueueProjectHash(queueKey), items: [] };
      const next = { ...cur, [queueKey]: { ...entry, items: [...(entry.items || []), item] } };
      // r150 J3:写不进(本地存储满)时同样先腾空间再重试一次 —— 与待发队列入队同一条路(persistQueueSnapshot)。
      // 这条消息已经无处可去,这里再存不进就真丢了;能腾的只有输入历史,别的键不碰。
      if (!persistOrphanDraftQueues(next, true)
        && !freeInputHistoryAndRetry(localStorage, () => persistOrphanDraftQueues(next, true), openPaneSessionKeys())) return s;
      ok = true;
      return { orphanDraftQueues: next };
    });
    return ok;
  },
  // 「填入输入框」:从孤儿表摘出该条(返回它),键空即删。一次只填一条,
  // 填入即从孤儿表摘除(防连点重复填入)。
  takeOrphanDraftMessage: (queueKey, queueId) => {
    let taken = null;
    set((s) => {
      const entry = s.orphanDraftQueues?.[queueKey];
      if (!entry) return s;
      let candidate = null;
      const items = (entry.items || []).filter((it) => {
        if (!candidate && it?.queueId === queueId) { candidate = it; return false; }
        return true;
      });
      const next = { ...s.orphanDraftQueues };
      if (items.length) next[queueKey] = { ...entry, items };
      else delete next[queueKey];
      if (!candidate || !persistOrphanDraftQueues(next, true)) return s;
      taken = candidate;
      return { orphanDraftQueues: next };
    });
    return taken;
  },

  // Pending CLI permission requests waiting on the user. Each entry:
  //   { id, toolName, toolInput, sessionId, cwd, hookEvent, createdAt, nonce? }
  // r26-H1(契约 C-H1):nonce 随 permission:request 广播/loopback 补拉透传入卡
  // (addPendingPermission 展开原对象,不剥字段),respond 时由 PermissionPrompt
  // 回带 body.nonce / useWebSocket 补 X-CGUI-Nonce 头。
  // Populated by useWebSocket on `permission:request`. Removed when
  // /respond is called OR `permission:resolved` arrives (e.g. CLI exited).
  pendingPermissions: [],

  // r325: 默认无头像极简对话流（cgui-show-chat-avatar === '1' 才开启头像显示，三端双向同步）。
  showChatAvatar: (() => {
    try { return localStorage.getItem('cgui-show-chat-avatar') === '1'; } catch { return false; }
  })(),

  // r325: 原生 1×（零 zoom）四档字号缩放，由 html.style.fontSize = 16 * scale 驱动。
  uiFontScale: (() => {
    try { return resolveAndMigrateFontScale(typeof localStorage !== 'undefined' ? localStorage : null); }
    catch { return 1; }
  })(),

  // "AI 思考中"加载动画样式(主题弹窗可选)。默认 random(随机,r159 起);r164 起升级后第一次打开
  // 把所有人(含选过别的)重置为 random 一次,之后用户选什么存什么(见 loadingPrefs.resolveLoadingStyle)。
  // 'cli' = 原 ASCII 帧 spinner;其余对应 index.css 的 .loading-<id> 纯 CSS 动画(移植自 clawd-station)。
  // (访问 localStorage 本身在禁用存储时也会抛,所以包在 try 里)
  loadingStyle: (() => { try { return resolveLoadingStyle(localStorage); } catch { return resolveLoadingStyle(null); } })(),
  // 旋转类加载动画的转速:slow | normal | fast,默认 normal(r165 起;原 slow),非法值回落默认;选过的人原样保留
  loadingSpeed: (() => { try { return readLoadingSpeed(localStorage); } catch { return readLoadingSpeed(null); } })(),

  // 对话区自定义背景(全局,localStorage 持久化)。null = 默认外观(完全维持现状)。
  // 形如 { kind:'color'|'image'|'video', color:'#RRGGBB', file:'uuid.png', maskOpacity:0-100 }。
  // maskOpacity = 遮罩不透明度:主题底色(--color-canvas)以该比例盖在背景上,保证文字可读。
  chatBackground: readLs('cgui-chat-background', null),

  // 界面不透明度(百分比 55~100)。缩放各玻璃面板 background 的 alpha,让全局背景
  // 图按需透出。100 = 各主题原始外观(默认,不改变现状)。per-device(localStorage),
  // 切主题不重置。运行时写 :root --surface-alpha(main.jsx 启动前也预置一次防闪)。
  surfaceAlpha: (() => {
    try {
      const v = parseInt(localStorage.getItem('cgui-surface-alpha') || '', 10);
      if (Number.isFinite(v) && v >= 55 && v <= 100) return v;
    } catch {}
    return 100;
  })(),

  // r104:原「缓存优化」三态字段已移除(真机 A/B 证实单独开对缓存命中无效,能力并入
  // 静态系统提示快照)。旧的 localStorage 键 cgui-exclude-dynamic-prompt 不再读取,残留无害。

  // 会话常驻进程(#26):回合结束后 CLI 进程保活,同会话下一条消息复用 —— 免掉每回合
  // 冷启动(二进制+settings+全部 MCP server,实测 ~5s)。默认开;出问题可在设置关掉
  // 回到逐回合冷启。
  persistentChat: (() => {
    try { return localStorage.getItem('cgui-persistent-chat') !== '0'; } catch { return true; }
  })(),

  // 花费上限(美元,localStorage):>0 时随每次发送传给 SDK 的 maxBudgetUsd,进程
  // 累计花费达到上限即停止并返回 error_max_budget_usd。null = 不限(默认)。
  maxBudgetUsd: (() => {
    try {
      const v = parseFloat(localStorage.getItem('cgui-max-budget-usd'));
      return Number.isFinite(v) && v > 0 ? v : null;
    } catch { return null; }
  })(),

  // 输入预测:回合结束后 SDK 追发一条 prompt_suggestion(预测的下一条用户输入),
  // 在输入框上方显示为可点击的建议。三态:'auto'(默认,server 按 provider 定 ——
  // 第三方关、官方开)| true | false(用户显式设过就一直尊重)。r90 之前只有开/关且
  // 默认开,老用户存的 '1'/'0' 原样迁移成显式值,没存过的走 'auto'。
  promptSuggestions: (() => {
    try {
      const v = localStorage.getItem('cgui-prompt-suggestions');
      return v === '1' ? true : v === '0' ? false : 'auto';
    } catch { return 'auto'; }
  })(),

  // genui 渲染开关(决策 7:默认开)。**只管本浏览器渲不渲染围栏**,不改模型行为、
  // 不碰 ~/.claude —— 教不教模型这套语法是另一件事(设置里的技能装/卸,真相在磁盘)。
  // 两件事各有唯一归属,故此处不做任何对账,也不镜像服务端。
  genuiRender: (() => {
    try { return localStorage.getItem('cgui-genui') !== '0'; } catch { return true; }
  })(),

  // r122 过程块自动折叠开关的状态与键(cgui-auto-fold-process,'1' = 开,'0' / 没有键 = 关)。
  // r159:总栏与设置里的开关显示已按用户要求去掉,这里按「后端接口留着」只作保留,没有界面消费者,不影响任何显示。
  autoFoldProcess: (() => {
    try { return localStorage.getItem('cgui-auto-fold-process') === '1'; } catch { return false; }
  })(),

  // 收到的建议本身:{ [sessionId]: '建议文本' }。放 store 而非 SessionDetail 的 useState
  // ——建议在回合末到达,此时用户常已切走窗格/关掉分屏,组件 state 随卸载消失,切回来
  // 建议就没了;而 SSE 与 WS 兜底两条送达路径也需要同一个落点。按 sessionId(draft 期是
  // draft-key)存,渲染方按自己的 sid 取,不会跨窗格串。
  promptSuggestionBySid: {},


  // 聊天模式(全局,localStorage):开启后消息流只显示 AI 最终文本 + 用户消息,把
  // thinking / 工具 / 子代理 / skill 折叠成一行可点开的标记,像微信聊天。默认关。
  chatMode: (() => {
    try { return localStorage.getItem('cgui-chat-mode') === '1'; } catch { return false; }
  })(),

  // r349: 空间呼吸密度（紧凑 / 标准 / 疏朗）与首页动效模式（正常 / 定格）
  uiDensity: (() => {
    try {
      const v = localStorage.getItem('cgui-ui-density');
      return (v === 'compact' || v === 'balanced' || v === 'relaxed') ? v : 'balanced';
    } catch { return 'balanced'; }
  })(),

  homeMotion: (() => {
    try {
      return localStorage.getItem('cgui-home-motion') === 'reduced' ? 'reduced' : 'normal';
    } catch { return 'normal'; }
  })(),

  // 简洁首页(全局,localStorage):开启后单屏首页也隐藏热力图与用量概览,仅保留
  // 问候语与输入框,避免遮挡人物/主题皮肤背景。默认关。
  hideHomeUsage: (() => {
    try { return localStorage.getItem('cgui-home-hide-usage') === '1'; } catch { return false; }
  })(),

  // 条带折叠 · 异常收尾记录(每会话恒 1 条时间窗,**不落盘**、不进 localStorage):
  //   roundStrip: { [sessionId]: { end: 'aborted'|'error', since: ms, until: ms } }
  // 只记"没正常收尾"的两态 —— 正常完成什么都不写(默认收起就是正常完成的表达)。
  // 判据落在 turn 自己的现成字段上:turn.sessionId 命中 + since ≤ Date.parse(turn.timestamp) ≤ until。
  // 为什么不是按 uuid 的扁平 map:直播回合期间 paneMessages 是陈旧的(整轮不刷历史),
  // "取最后一条 turn"会取到上一轮;而本地停止/报错副本的 uuid 是 chat-* 哨兵,按 uuid 查必然落空。
  // 时间窗只用"本轮流开始时刻 + 写记录那一刻",两个值在动作里现成可得,完全不读消息列表;
  // 单调性给出比 uuid 更强的保证:上一轮的首条记录必然早于 since,不可能被误撑开。
  roundStrip: {},

  // Theme as a (family, tone) pair. `cguiTheme` is the derived data-cgui-theme
  // variant id ('' = default Apple-system palette). themeTone drives data-theme.
  themeFamily: initThemeFamily(),
  themeTone: initThemeTone(),
  cguiTheme: resolveTheme(initThemeFamily(), initThemeTone()).cguiTheme,
  // Families registered at runtime by local widgets (empty on public builds).
  extraThemeFamilies: [],

  // Reading font for Claude's message prose (see FONT_OPTIONS).
  readingFont: initReadingFont(),
  // Favorited font keys (preset id or system family name), per-device.
  favoriteFonts: initFavoriteFonts(),

  loading: false,
  // Separate from `loading`: list refreshes (projects/sessions) must NOT flip
  // `loading`, because SessionDetail reads `loading` to show a full-screen
  // spinner over the CHAT. Sharing one flag meant every background sessions
  // refresh (file-watcher poll) or project fetch blanked the open conversation
  // — the "新建没反应 / 列表闪烁" bugs. `loading` is now message-view only.
  listLoading: false,
  error: null,
  searchQuery: '',
  sidebarCollapsed: (() => {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('cgui-sidebar-collapsed') : null;
      return raw === '1' || raw === 'true';
    } catch {
      return false;
    }
  })(),

  // Actions
  setProjects: (projects) => set({ projects }),
  setSessions: (sessions) => set({ sessions }),
  setMessages: (messages) => set({ messages }),
  setCurrentModel: (model) => set({ currentModel: model }),
  setEffort: (e) => {
    const clean = sanitizeGlobalEffort(e);
    set({ effort: clean });
    try { localStorage.setItem('cgui-effort', clean); } catch {}
  },
  setAddDirs: (dirs) => { set({ addDirs: dirs }); writeLs('cgui-add-dirs', dirs); },
  // r346:设置新建会话默认权限模式(严格 6 档白名单 + 本地持久化 + 单槽串行 session-sync 跨端同步)。
  setDefaultPermissionMode: (m) => {
    if (typeof m !== 'string' || !PERMISSION_MODES.includes(m)) return;
    // 仅当无未结清基线且 outbox 无待送达项时捕获当前稳定值；否则沿用已有基线，防止乐观值污染。
    if (unconfirmedDefaultPermBase === null && !pendingKeysOf(DEFAULT_PERM_SYNC_KIND).has(DEFAULT_PERM_SYNC_KEY)) {
      unconfirmedDefaultPermBase = normalizeDefaultPermissionMode(get().defaultPermissionMode);
    }
    defaultPermVersion += 1;
    const expectedVersion = defaultPermVersion;
    writeLs('cgui-default-permission-mode', m);
    set({ defaultPermissionMode: m, permissionMode: m, defaultPermissionModeError: null });
    putDefaultPermissionMode(m, { expectedVersion });
  },
  clearDefaultPermissionModeError: () => set({ defaultPermissionModeError: null }),
  // r346:清除指定会话/草稿键的单次权限覆写(如点「新建对话」清空 HOME_DRAFT_KEY 残留),
  // 使新草稿立即回落到最新 defaultPermissionMode,不影响全局默认也不触发同步表写操作。
  clearPermissionModeOverride: (key) => {
    if (!key) return;
    const cur = get().permissionModeBySession;
    if (!cur || !Object.prototype.hasOwnProperty.call(cur, key)) return;
    const next = { ...cur };
    delete next[key];
    writeLs('cgui-perm-mode-by-session', next);
    set({ permissionModeBySession: next });
  },
  // setPermissionMode(mode, key?) — 单会话/草稿权限覆写,绝不改写全局 defaultPermissionMode。
  // 未显式传 key 时兜底落到 HOME_DRAFT_KEY(草稿单次覆写)。
  setPermissionMode: (m, key) => {
    const mode = PERMISSION_MODES.includes(m) ? m : 'default';
    const targetKey = key || HOME_DRAFT_KEY;
    // r49b①:切换【前】的会话级档位,供 CLI 拒绝时回滚(必须在写 map 之前读)。
    const prev = get().permissionModeBySession[targetKey];
    const map = { ...get().permissionModeBySession, [targetKey]: mode };
    writeLs('cgui-perm-mode-by-session', map);
    // 同 setModelFor:keyed 时不动全局,避免分屏跨窗格污染(显示靠 permissionModeBySession[key])。
    set({ permissionModeBySession: map });
    // 审计批A2:偏好层跨设备同步(只影响下次 spawn 的档位;运行时切档仍走下方 POST)。
    if (syncableKey(targetKey)) putSessionSync('permissionMode', targetKey, mode);
    // W3②:该会话有正在运行的 CLI 回合时,经 server 向其 stdin 发
    // set_permission_mode control 消息 —— 模式切换对【当前回合】立即生效
    // (plan 模式切出当场停止规划)。draft key 无运行进程,server 找不到即 no-op。
    // A1 裁决单点化后,这条 POST 是"切档生效 + 服务端对 pending 重裁"的唯一通道,
    // 不能再 fire-and-forget 静默丢 → 送达为止重试(postPermissionMode)。
    if (targetKey && !String(targetKey).startsWith('draft-')) {
      postPermissionMode(targetKey, mode, prev);
    }
  },
  // r49b①:切档被 CLI 拒绝 → 回到切换前的档位 + 把原文挂到该会话上(档位选择器旁显示)。
  // prev===undefined 表示原本没有会话级档位:回滚是【删掉这一条】回全局默认,不是写死某档。
  // 偏好同步一并纠正,否则服务端还存着那个被拒的档,下次同步又把它推回来。
  rollbackPermissionMode: (key, prev, text) => {
    const map = { ...get().permissionModeBySession };
    if (prev === undefined) delete map[key]; else map[key] = prev;
    writeLs('cgui-perm-mode-by-session', map);
    set({ permissionModeBySession: map, permissionModeNotice: text ? { key, text } : null });
    if (syncableKey(key)) putSessionSync('permissionMode', key, prev === undefined ? null : prev);
  },
  // r313:纯静默同步 CLI 实际生效档位(不触发二次 postPermissionMode,防回执校对死循环)。
  syncEffectivePermissionMode: (key, effectiveMode, noticeText) => {
    if (!key || !PERMISSION_MODES.includes(effectiveMode)) return;
    const map = { ...get().permissionModeBySession, [key]: effectiveMode };
    writeLs('cgui-perm-mode-by-session', map);
    const patch = { permissionModeBySession: map };
    if (typeof noticeText === 'string' && noticeText) {
      patch.permissionModeNotice = { key, text: noticeText };
    }
    set(patch);
    if (syncableKey(key)) putSessionSync('permissionMode', key, effectiveMode);
  },
  setPermissionModeNotice: (key, text) => set({ permissionModeNotice: text ? { key, text } : null }),
  clearPermissionModeNotice: () => set({ permissionModeNotice: null }),
  // Resolve the effective mode for a session key:
  // explicit override wins; drafts fall back to defaultPermissionMode;
  // existing real sessions without an explicit entry always fall back to 'default'.
  getPermissionModeFor: (key) => resolvePermissionModeFor(
    get().permissionModeBySession,
    get().defaultPermissionMode,
    key,
  ),
  // Per-session active agent / mode (BG5). Keyed like model/permission.
  setActiveAgentFor: (key, name) => {
    if (!key) return;
    const map = { ...get().activeAgentBySession };
    if (name) map[key] = name; else delete map[key];
    writeLs('cgui-agent-by-session', map);
    set({ activeAgentBySession: map });
  },
  getActiveAgentFor: (key) => {
    if (!key) return '';
    return (get().activeAgentBySession || {})[key] || '';
  },

  // Per-session model. No entry → global currentModel (the resolved default).
  // Does NOT write settings.json — a per-session pick must not change the CLI's
  // global default (which terminal use + cc switch rely on).
  setModelFor: (key, model) => {
    if (!model) return;
    if (key) {
      const map = { ...get().modelBySession, [key]: model };
      const homeBound = get().sessionProviderByKey?.[HOME_DRAFT_BINDING_KEY]?.mode === 'session';
      if (homeBound && Object.prototype.hasOwnProperty.call(map, HOME_DRAFT_KEY)) {
        const persisted = { ...map };
        delete persisted[HOME_DRAFT_KEY];
        writeLs('cgui-model-by-session', persisted);
      } else {
        writeLs('cgui-model-by-session', map);
      }
      // 只写本会话的钉选,不动全局 currentModel —— 否则分屏下在 A 窗格选模型会污染
      // 全局,未钉选的 B/C 窗格(尤其切过 provider、historyModel 被 epoch 门控失效后)
      // 回退到这个被改过的全局值 → 看起来"所有窗格共用模型"。单窗格显示靠 pinnedModel
      // (= modelBySession[key]) 已即时反映,无需写全局。与 setEffortFor 同构。
      set({ modelBySession: map });
      // [1m] 标记同步到服务端(pin 是唯一携带 [1m] 的地方,localStorage 重装即丢,
      // 服务端 prefs 兜底)。所有 pin 写入都流经这里=单一同步点;draft key 无稳定
      // sessionId 不同步(migrateSessionKey 落到真 sid 时补)。
      get().syncContext1m(key, model);
      // 审计批A2:模型 pin 跨设备同步(会话→模型映射,per-pane=per-会话语义不变)。
      if (syncableKey(key)) putSessionSync('modelPin', key, model);
    } else {
      set({ currentModel: model });
    }
  },
  // r380: 仅清理指定会话的过时模型钉选（如单会话切回「跟随全局」且原绑定模型不在全局白名单内），绝不动全局与其他窗格。
  clearModelFor: (key) => {
    if (!key || isDangerousObjectKey(key)) return;
    const cur = get().modelBySession || {};
    if (!Object.prototype.hasOwnProperty.call(cur, key)) return;
    const next = { ...cur };
    delete next[key];
    writeLs('cgui-model-by-session', next);
    set({ modelBySession: next });
    get().syncContext1m(key, '');
    if (syncableKey(key)) putSessionSync('modelPin', key, null);
  },
  // key 为真 sessionId 时,把该会话的 1M 开关状态(model 是否带 [1m])同步到
  // 本地镜像 + 服务端 /api/prefs/context-1m。状态没变不发请求。
  syncContext1m: (key, model) => {
    if (!key || key.startsWith('draft-')) return;
    const on = /\[1m\]/i.test(model || '');
    const cur = get().context1mBySession || {};
    if (!!cur[key] === on) return;
    const next = { ...cur };
    if (on) next[key] = true; else delete next[key];
    writeLs('cgui-context-1m', next);
    set({ context1mBySession: next });
    const seq = trackPending('context1m', key, on); // outbox:写丢可重放(重启退回 200k 的根修)
    fetch('/api/prefs/context-1m', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: key, on }),
    }).then((r) => { if (r.ok) clearPending('context1m', key, seq); }).catch(() => {});
  },
  // 启动水合:服务端为准,不回推。此前 legacy 合并回推无法区分「服务端删过该 key」
  // (对端关 1m/切 provider/删会话 GC)和「服务端没见过」——跨设备离线场景会把已删
  // 的旧 key 复活。context1m 只是模型 pin([1m] 后缀)的重装兜底副本,主数据是 pin;
  // 放弃回推最坏在「PUT 失败+随后清 localStorage」双重失败下丢兜底,pin 仍在。
  // fetch 失败(catch)保留本地镜像不覆盖。
  hydrateContext1m: async () => {
    try {
      // outbox 重放先行(调研③):本地有未送达的 1M 变更时先补写服务端,再拉取合并;
      // 重放仍失败的键保留本地值,不被服务端旧值打回(对端正常删除无 pending,不受影响)。
      const failedReplay = await replayPendingSync();
      const res = await fetch('/api/prefs/context-1m');
      const d = await res.json();
      const server = (d && d.sessions && typeof d.sessions === 'object') ? d.sessions : {};
      const local = get().context1mBySession || {};
      const merged = { ...server };
      for (const tag of failedReplay) {
        if (!tag.startsWith('context1m:')) continue;
        const k = tag.slice('context1m:'.length);
        if (local[k]) merged[k] = true; else delete merged[k];
      }
      writeLs('cgui-context-1m', merged);
      set({ context1mBySession: merged });
    } catch {}
  },
  // ws 'context-1m' 广播:全量替换(删除也要传播)。outbox 未送达的键除外(判官 S):
  // 本地刚改还没写进服务端时,旧广播不该把新状态闪回(与 applyRemoteSessionSync 同款 skip)。
  applyRemoteContext1m: (sessions) => {
    const incoming = (sessions && typeof sessions === 'object') ? sessions : {};
    const local = get().context1mBySession || {};
    const next = { ...incoming };
    for (const k of pendingKeysOf('context1m')) {
      if (local[k]) next[k] = true; else delete next[k];
    }
    writeLs('cgui-context-1m', next);
    set({ context1mBySession: next });
  },
  // 审计批A2:三张同步 map(权限档/模型 pin/力度 pin)的水合与广播收敛。
  // 服务端值优先于 localStorage;draft 键与服务端缺失的本地实键保留、提交中的键
  // 不被覆盖(合并规则见 utils/sessionSync.js)。正在流式中的会话不受影响 —— 这些
  // map 只在【发送时】被读取(getModelFor/getEffortFor/getPermissionModeFor),
  // 收敛不会改写已发出回合的参数,下一条消息才生效。providerEpoch 语义不变:
  // 同步来的 pin 与本地 pin 同一存放地,切 provider 的 clearModelOverrides(本地
  // fp 门控 + 服务端 clear)照常使其失效。
  applyRemoteSessionSync: (d, { pushLocalOnly = false } = {}) => {
    const specs = [
      ['permissionModes', 'permissionModeBySession', 'cgui-perm-mode-by-session', 'permissionMode'],
      ['modelPins', 'modelBySession', 'cgui-model-by-session', 'modelPin'],
      ['effortPins', 'effortBySession', 'cgui-effort-by-session', 'effortPin'],
    ];
    const patch = {};
    const pushes = []; // Promise<boolean>[];仅 pushLocalOnly 时非空,供 marker 门控
    for (const [srvKey, stateKey, lsKey, kind] of specs) {
      const rawServer = (d && d[srvKey] && typeof d[srvKey] === 'object' && !Array.isArray(d[srvKey])) ? d[srvKey] : {};
      const rawLocal = get()[stateKey];
      const server = stateKey === 'effortBySession'
        ? sanitizeEffortBySession(rawServer)
        : (stateKey === 'permissionModeBySession' ? sanitizePermissionModeBySession(rawServer) : rawServer);
      const local = stateKey === 'effortBySession'
        ? sanitizeEffortBySession(rawLocal)
        : (stateKey === 'permissionModeBySession'
          ? sanitizePermissionModeBySession(rawLocal)
          : ((rawLocal && typeof rawLocal === 'object' && !Array.isArray(rawLocal)) ? rawLocal : {}));
      const skip = new Set(
        syncInFlight.keys().filter((t) => t.startsWith(kind + ':')).map((t) => t.slice(kind.length + 1)),
      );
      // outbox 未送达的键同样不被服务端旧值覆盖(调研③:重放失败的键本地胜,下次水合再重放)。
      for (const k of pendingKeysOf(kind)) skip.add(k);
      const nextRaw = mergeSyncedMap(local, server, skip);
      const next = stateKey === 'effortBySession'
        ? sanitizeEffortBySession(nextRaw)
        : (stateKey === 'permissionModeBySession' ? sanitizePermissionModeBySession(nextRaw) : nextRaw);
      // 首次水合:本地有而服务端没有的实键(本功能上线前的存量 pin)推上去,
      // 其他设备也能看到(同 hydrateCustomTitles 的 legacy 合并回推)。
      // 审计批收尾#1:只在初次迁移执行(hydrateSessionSync 以 marker 门控),
      // 键集计算见 pushLocalOnlyKeys 注释 —— 每次水合都回推会复活对端已清的旧键。
      if (pushLocalOnly) {
        for (const k of pushLocalOnlyKeys(local, server)) pushes.push(putSessionSync(kind, k, local[k]));
      }
      writeLs(lsKey, next);
      patch[stateKey] = next;
    }
    // r346:同步新建会话默认权限模式(在途 PUT 或未送达 outbox 保护期间跳过,防旧广播闪回)。
    if (d && typeof d.defaultPermissionMode === 'string' && PERMISSION_MODES.includes(d.defaultPermissionMode)) {
      const defaultInFlight = syncInFlight.has(DEFAULT_PERM_FLIGHT_TAG)
        || pendingKeysOf(DEFAULT_PERM_SYNC_KIND).has(DEFAULT_PERM_SYNC_KEY);
      if (!defaultInFlight) {
        defaultPermVersion += 1;
        unconfirmedDefaultPermBase = null;
        writeLs('cgui-default-permission-mode', d.defaultPermissionMode);
        patch.defaultPermissionMode = d.defaultPermissionMode;
        patch.permissionMode = d.defaultPermissionMode;
      }
    }
    set(patch);
    return pushes; // 供 hydrateSessionSync 判断是否全部回推成功再置 marker
  },
  // 审计批收尾#1:pushLocalOnly 仅首次水合执行(localStorage marker),此后纯拉取。
  // 场景:设备 B 切 provider(本地清+服务端 clear modelPins)期间设备 A 离线;若 A
  // 每次重连都回推,本地残留的旧 provider pin 会重新填进服务端并广播回 B → 该会话
  // 下次发送旧模型 id 报 invalid model。离线期间本机新钉的 pin 不靠回推 —— setter
  // 的 fire-and-forget PUT 是主通道,丢了也会在用户下次操作时补写。
  // 低危#1:marker 只在「回推批次全部成功 settle」后置位 —— 此前 GET 成功即置位,
  // 但回推 PUT 若全失败(离线/5xx),存量键就此只留本机、再不回推。改为整批成功才
  // 置位,任一失败不置位、下次重连重试整批(空批=无存量键 → 视为成功直接置位)。
  hydrateSessionSync: async () => {
    try {
      await replayPendingSync(); // outbox 重放先行(调研③):未送达的 pin/档位先补写再拉取
      const res = await fetch('/api/prefs/session-sync');
      const d = await res.json();
      const migrated = readLs('cgui-session-sync-migrated', false);
      const pushes = get().applyRemoteSessionSync(d, { pushLocalOnly: !migrated });
      if (!migrated) {
        const results = await Promise.all(pushes || []);
        if (shouldMarkMigrated(results)) writeLs('cgui-session-sync-migrated', true);
      }
    } catch {}
  },
  getModelFor: (key) => (key && get().modelBySession[key]) || get().currentModel,
  // Drop every per-session model pin. Called on a provider switch: those pins
  // reference the OLD provider's models (and would otherwise mask the new
  // provider's default model + survive as invalid ids on the new backend).
  clearModelOverrides: () => {
    writeLs('cgui-model-by-session', {});
    // U1/U4:清 pin 的同时推进 provider 代际戳,使发送路径不再信任此前的历史模型。
    const now = Date.now();
    writeLs('cgui-provider-epoch', now);
    // 1M 标记随 pin 一起清(切 provider 语义:旧 provider 的 1M 支持不可假设迁移),
    // 服务端全表同步清空,否则水合兜底会把 [1m] 又补回来。
    writeLs('cgui-context-1m', {});
    set({ modelBySession: {}, providerEpoch: now, context1mBySession: {} });
    fetch('/api/prefs/context-1m', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear: true }),
    }).catch(() => {});
    // 审计批A2:服务端同步表的模型 pin 一并清,否则下次水合把旧 provider 的 pin 又拉回来。
    fetch('/api/prefs/session-sync', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear: 'modelPins' }),
    }).catch(() => {});
  },
  // U3/V1:记录 /context 实测结果(分子+分母),徽章优先采用。
  setCtxMeasured: (sessionId, payload) => set((s) => (
    sessionId && payload?.windowTokens > 0
      ? { ctxMeasuredBySession: { ...s.ctxMeasuredBySession, [sessionId]: { ...payload, ts: payload.ts || Date.now() } } }
      : s
  )),
  nextContextRequestEpoch: () => {
    let epoch = 0;
    set((s) => { epoch = s.contextRequestEpoch + 1; return { contextRequestEpoch: epoch }; });
    return epoch;
  },
  setCtxBreakdown: (canonicalKey, data, requestEpoch) => set((s) => {
    if (!canonicalKey || !isValidContextResponse(data)) return s;
    const previous = s.ctxBreakdownBySession[canonicalKey];
    if (!shouldReplaceContextCache(previous, data, requestEpoch)) return s;
    return {
      ctxBreakdownBySession: {
        ...s.ctxBreakdownBySession,
        [canonicalKey]: { ...data, requestEpoch },
      },
    };
  }),
  clearContextExactCache: () => set((s) => ({
    ctxBreakdownBySession: {},
    contextCacheRevision: s.contextCacheRevision + 1,
  })),
  // When a draft session (keyed `draft-<projectHash>`) gets its real CLI session
  // id, carry its per-session model + permission pins over to the new key. Without
  // this the pins orphan under the draft key, so the model the user picked for a
  // brand-new chat silently reverts to the global default once they navigate away
  // and back (the remount re-seeds currentModel from settings.json).
  // force=true:目标 key 已有值也覆盖。回滚首条消息(真 sid → draft)时,当前会话的
  // 显式模型/模式/力度选择必须赢过 draft-<项目> 里上一次草稿的残留值,否则迁移被
  // `toKey==null` 守卫跳过 → 回滚后恢复成残留/默认模型(#5)。
  migrateSessionKey: (fromKey, toKey, force = false) => {
    if (!fromKey || !toKey || fromKey === toKey) return;
    const patch = {};
    const mbs = get().modelBySession;
    if (mbs[fromKey] != null && (force || mbs[toKey] == null)) {
      const m = { ...mbs, [toKey]: mbs[fromKey] }; delete m[fromKey];
      writeLs('cgui-model-by-session', m); patch.modelBySession = m;
      // draft 期开的 [1m] 落到真 sessionId 时补同步服务端标记(draft key 不同步)。
      get().syncContext1m(toKey, mbs[fromKey]);
      // 审计批A2:draft 期钉的模型落到真 sid 时补推同步表。
      if (syncableKey(toKey)) putSessionSync('modelPin', toKey, mbs[fromKey]);
    }
    const pms = sanitizePermissionModeBySession(get().permissionModeBySession);
    const hasFromPerm = !isDangerousObjectKey(fromKey) && Object.prototype.hasOwnProperty.call(pms, fromKey);
    const hasToPerm = !isDangerousObjectKey(toKey) && Object.prototype.hasOwnProperty.call(pms, toKey);
    if (hasFromPerm && (force || !hasToPerm)) {
      const p = { ...pms, [toKey]: pms[fromKey] }; delete p[fromKey];
      writeLs('cgui-perm-mode-by-session', p); patch.permissionModeBySession = p;
      if (syncableKey(toKey)) putSessionSync('permissionMode', toKey, pms[fromKey]);
    } else if (isDraftQueueKey(fromKey) && syncableKey(toKey) && !hasFromPerm && !hasToPerm) {
      // r346: 兜底固化新建草稿升格为真 sessionId 时的默认权限模式并同步服务端，
      // 避免后续修改 defaultPermissionMode 漂移或无记录老会话跌回 'default'。
      const effectiveMode = normalizeDefaultPermissionMode(get().defaultPermissionMode);
      const p = { ...pms, [toKey]: effectiveMode };
      writeLs('cgui-perm-mode-by-session', p); patch.permissionModeBySession = p;
      putSessionSync('permissionMode', toKey, effectiveMode);
    } else if (syncableKey(fromKey) && isDraftQueueKey(toKey) && !hasFromPerm && (force || !hasToPerm)) {
      // r346 R2: 无显式记录的老会话因失效/首条回滚转回草稿时，原有效档恒为 'default'；
      // 显式写入目标草稿键，防止自动重发读到全局高风险 defaultPermissionMode 造成静默提权。
      const p = { ...pms, [toKey]: 'default' };
      writeLs('cgui-perm-mode-by-session', p); patch.permissionModeBySession = p;
    }
    // effort 也按会话隔离,draft→真 sessionId 时一并迁移,否则草稿里设的力度会丢。
    const ebs = sanitizeEffortBySession(get().effortBySession);
    if (!isDangerousObjectKey(fromKey) && !isDangerousObjectKey(toKey)
      && Object.prototype.hasOwnProperty.call(ebs, fromKey)
      && (force || !Object.prototype.hasOwnProperty.call(ebs, toKey))) {
      const e2 = sanitizeEffortBySession(ebs);
      e2[toKey] = ebs[fromKey];
      delete e2[fromKey];
      writeLs('cgui-effort-by-session', e2); patch.effortBySession = e2;
      if (syncableKey(toKey)) putSessionSync('effortPin', toKey, ebs[fromKey]);
    }
    // BG5:活跃 Agent / 模式也按会话隔离,draft→真 sid 一并迁移,否则发送后模式开关回落"普通模式"。
    const abs = get().activeAgentBySession;
    if (abs[fromKey] != null && (force || abs[toKey] == null)) {
      const a = { ...abs, [toKey]: abs[fromKey] }; delete a[fromKey];
      writeLs('cgui-agent-by-session', a); patch.activeAgentBySession = a;
    }
    // Q2 修复:messageQueue 也按会话隔离,draft 期间排队的消息要随 init 后的真 sid 迁移。
    // 否则:用户在新会话连续发 A/B,A 时还是 draft → 进 messageQueue[draft-xxx];
    // init 拿到真 sid 后 sessionQueueKey 变,B 进 messageQueue[真sid];
    // UI 只渲染当前 key 的队列 → A 看起来"消失"了。
    const mq = get().messageQueue;
    if (Array.isArray(mq[fromKey]) && mq[fromKey].length) {
      const next = { ...mq };
      // 与 routing.migrateDraftQueue 同口径:按 queuedAt 升序合并(无 queuedAt 按 0 兜底),
      // 不依赖拼接方向 —— 保证先发先入队的消息先出队,两条迁移路径行为一致。
      const merged = force ? mq[fromKey] : [...(mq[fromKey] || []), ...(mq[toKey] || [])].sort((a, b) => (a?.queuedAt || 0) - (b?.queuedAt || 0));
      // r26-B2③:claim 槽随队列迁移时同步 claimDraft.sessionKey —— 否则 ChatInput 的
      // 「切会话释放 claim」判据(sessionKey !== 新 permKey)会把刚随 draft→真 sid 升级
      // 搬过来的 claim 误判成"别人的"而释放,用户正在编辑的取回草稿被抽走。
      // r223:合并后仍保持「已交付在前、本地待发在后」(orderQueue;只有本地待发时顺序不变)。
      next[toKey] = orderQueue(merged.map((it) => (it?.claimDraft ? { ...it, claimDraft: { ...it.claimDraft, sessionKey: toKey } } : it)));
      delete next[fromKey];
      patch.messageQueue = next;
    }
    // 判官重要2②:draft 阶段 upsert 的子代理/后台任务条目的 sessionId 是 draft-<hash> 键
    // (App.jsx streamOwnerSid draft 回落),init 后必须随真 sid 迁移 —— 否则清理路径
    // (finalizeSessionAgents 按真 sid 严格相等扫)永远扫不到 → 残留 + 监控幽灵条目。
    flushAgentDeltas(); // r148 P4:整表重建之前先把缓冲里的子代理增量落下去
    const aas = get().activeAgents;
    if (aas && Object.values(aas).some((ag) => ag && ag.sessionId === fromKey)) {
      const next = {};
      for (const [id, ag] of Object.entries(aas)) {
        next[id] = (ag && ag.sessionId === fromKey) ? { ...ag, sessionId: toKey } : ag;
      }
      patch.activeAgents = next;
    }
    const bgs = get().bgTasks;
    if (bgs && Object.values(bgs).some((t) => t && t.sessionId === fromKey)) {
      const next = {};
      for (const [id, t] of Object.entries(bgs)) {
        next[id] = (t && t.sessionId === fromKey) ? { ...t, sessionId: toKey } : t;
      }
      patch.bgTasks = next;
    }
    if (Object.keys(patch).length) set(patch);
  },
  // Live-fetched model catalogue per provider (in-memory; re-fetched on reload).
  // Lets the official catalogue (incl. latest Opus) show automatically and SURVIVE
  // closing/reopening the picker instead of vanishing with the component's state.
  fetchedByProvider: {},
  setFetchedModels: (provider, models) => {
    if (!provider || isDangerousObjectKey(provider)) return;
    set({ fetchedByProvider: { ...get().fetchedByProvider, [provider]: Array.isArray(models) ? models : [] } });
  },
  // User-defined model ids, persisted GUI-side and merged into the model list so
  // a typed-in custom id actually SHOWS as a selectable row (the server's
  // auto-enumeration only knows models from settings.json env + the provider's
  // config). Kept separate from availableModels because that array is replaced
  // wholesale on every /api/model fetch.
  customModels: readCustomModels(),
  addCustomModel: (id) => {
    const v = typeof id === 'string' ? id.trim() : '';
    const cur = sanitizeCustomModels(get().customModels);
    if (!v || cur.includes(v)) return;
    const list = [...cur, v];
    writeLs('cgui-custom-models', list);
    set({ customModels: list });
  },
  removeCustomModel: (id) => {
    const list = sanitizeCustomModels(get().customModels).filter((m) => m !== id);
    writeLs('cgui-custom-models', list);
    set({ customModels: list });
  },
  // Mark/unmark a session as handed off to phone remote control.
  setRemoteControl: (sessionId, on) => {
    if (!sessionId) return;
    const map = { ...get().remoteControlled };
    if (on) map[sessionId] = true; else delete map[sessionId];
    set({ remoteControlled: map });
  },
  // Per-SESSION effort。'' 是合法值(CLI 默认)。key 为 sessionId 或 draft-<hash>。
  // 无 key 时写全局兜底 `effort`。与 setModelFor/setPermissionMode 同构,实现会话隔离。
  setEffortFor: (key, e) => {
    const cleanVal = (typeof e === 'string' && VALID_EFFORT_VALUES.has(e)) ? e : '';
    if (key) {
      if (isDangerousObjectKey(key)) return;
      const map = sanitizeEffortBySession(get().effortBySession);
      map[key] = cleanVal;
      writeLs('cgui-effort-by-session', map);
      set({ effortBySession: map });
      // 审计批A2:力度 pin 跨设备同步('' 是合法档位「默认」,服务端按值存不删)。
      if (syncableKey(key)) putSessionSync('effortPin', key, cleanVal);
    } else {
      set({ effort: cleanVal });
      try { localStorage.setItem('cgui-effort', cleanVal); } catch {}
    }
  },
  getEffortFor: (key) => readOwnEffort(get().effortBySession, key, get().effort),
  setGlobalRead: (v) => {
    set({ globalRead: !!v });
    writeLs('cgui-global-read', !!v);
  },
  setSelectedProject: (project) => {
    // Only switch which project's session list shows in the sidebar — do NOT
    // touch selectedSession or messages. User explicitly wants to browse other
    // projects' session lists while keeping the current chat in the right
    // panel running. The session detail only switches when user clicks a
    // session entry (setSelectedSession).
    set({ selectedProject: project });
    writeLs('cgui-selected-project', project);
  },
  setSelectedSession: (session) => {
    // Setting selectedSession also writes pane 0, keeping the mirror in sync.
    // 侧栏点会话走的是这里(不经 setPaneSession),所以 R13 的代际轮换也要在这一点执行,
    // 否则"切到别的会话"代际不变 = 该身份失去意义。
    const cur = get();
    const panes = [...(cur.paneSessions || [])];
    const prevSid = panes[0]?.sessionId || null;
    panes[0] = session;
    const patch = { selectedSession: session, paneSessions: panes };
    const gens = rotatedGenerations(cur, 0, session);
    if (gens) patch.paneGenerations = gens;
    // r151l 窄复审① / r364:换会话 → tab0 正在飞的三线历史请求全部作废并尝试从纯内存 LRU 零闪白同步水合。
    if (prevSid !== (session?.sessionId || null)) {
      Object.assign(patch, invalidateAllThreeLanesPatch(cur, 0));
      patch.historyLoadByTab = withHistoryLoad(cur, 0, null);   // r207:换了会话,上一个的加载结果作废
      patch.paneTurnIndexByTab = withPaneTurnIndex(cur, 0, null);
      if (cur.viewingAgentByTab?.[0]) {
        patch.viewingAgentByTab = { ...cur.viewingAgentByTab, 0: null };
      }
      const p0 = cur.paneIds?.[0];
      if (p0 && cur.subagentSplitPaneIds?.[p0]) {
        const nextSubSplit = { ...cur.subagentSplitPaneIds };
        delete nextSubSplit[p0];
        patch.subagentSplitPaneIds = nextSubSplit;
      }
      const cachedHydration = buildCacheHydrationPatch(cur, 0, session);
      if (cachedHydration) Object.assign(patch, cachedHydration);
    }
    set(patch);
    persistPaneLayoutProjected(get());
  },

  // Rename a session. Empty/whitespace title clears the override (reverts to
  // the auto firstPrompt). Optimistic local update (localStorage cache + state)
  // then pushed to the shared server store so the phone/Mac stay in sync.
  setCustomTitle: (sessionId, title) => {
    if (!sessionId) return;
    const prevTitles = get().customTitles;
    const prevTitle = prevTitles[sessionId];
    const prevPinnedEntry = get().pinnedSessionMeta?.[sessionId];
    const next = { ...prevTitles };
    const trimmed = (title || '').trim();
    if (trimmed) next[sessionId] = trimmed;
    else delete next[sessionId];
    writeLs('cgui-custom-titles', next);
    set((s) => {
      const curMeta = s.pinnedSessionMeta?.[sessionId];
      if (!curMeta || curMeta.accessDenied || curMeta.customTitle === trimmed) {
        return { customTitles: next };
      }
      return {
        customTitles: next,
        pinnedSessionMeta: {
          ...s.pinnedSessionMeta,
          [sessionId]: { ...curMeta, customTitle: trimmed },
        },
      };
    });
    void putCustomTitle(sessionId, trimmed).then((ok) => {
      if (ok) return;
      const cur = get();
      const curNow = cur.customTitles?.[sessionId] || '';
      if (curNow !== trimmed) return;
      const rolled = { ...cur.customTitles };
      if (prevTitle !== undefined) rolled[sessionId] = prevTitle;
      else delete rolled[sessionId];
      writeLs('cgui-custom-titles', rolled);
      set((s) => {
        const curMeta = s.pinnedSessionMeta?.[sessionId];
        if (!prevPinnedEntry || !curMeta || curMeta.accessDenied) {
          return { customTitles: rolled };
        }
        return {
          customTitles: rolled,
          pinnedSessionMeta: {
            ...s.pinnedSessionMeta,
            [sessionId]: { ...curMeta, customTitle: prevPinnedEntry.customTitle ?? '' },
          },
        };
      });
    });
  },

  // 写入 AI 自动标题。仅当该会话还没有自定义标题时生效(自定义优先)。
  // W4:同时推送服务端共享并广播 —— 否则标题只存生成端浏览器,其他端永远看不到。
  setAutoTitle: (sessionId, title) => {
    const t = (title || '').trim();
    if (!sessionId || !t) return;
    const next = { ...get().autoTitles, [sessionId]: t };
    writeLs('cgui-auto-titles', next);
    set({ autoTitles: next });
    fetch('/api/prefs/auto-titles', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, title: t }),
    }).catch(() => {});
  },

  // W4:启动时从服务端水合自动标题;本地多出的旧条目合并并回推。
  hydrateAutoTitles: async () => {
    try {
      const res = await fetch('/api/prefs/auto-titles');
      const d = await res.json();
      const server = (d && d.titles && typeof d.titles === 'object') ? d.titles : {};
      const legacy = readLs('cgui-auto-titles', {}) || {};
      const merged = { ...legacy, ...server };
      writeLs('cgui-auto-titles', merged);
      set({ autoTitles: merged });
      for (const sid of Object.keys(legacy)) {
        if (!(sid in server)) {
          fetch('/api/prefs/auto-titles', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: sid, title: legacy[sid] }),
          }).catch(() => {});
        }
      }
    } catch {}
  },

  // W4:应用服务端广播的自动标题全量 map。
  applyRemoteAutoTitles: (titles) => {
    const next = (titles && typeof titles === 'object') ? titles : {};
    writeLs('cgui-auto-titles', next);
    set({ autoTitles: next });
  },

  // Load the shared title map on startup. Server is the source of truth; any
  // legacy localStorage-only entries (from before the server move) are merged
  // and pushed up so they're not lost and reach the other device too.
  hydrateCustomTitles: async () => {
    try {
      const res = await fetch('/api/prefs/custom-titles');
      const d = await res.json();
      const server = (d && d.titles && typeof d.titles === 'object') ? d.titles : {};
      const legacy = readLs('cgui-custom-titles', {}) || {};
      const merged = { ...legacy, ...server };
      writeLs('cgui-custom-titles', merged);
      set({ customTitles: merged });
      for (const sid of Object.keys(legacy)) {
        if (!(sid in server)) putCustomTitle(sid, legacy[sid]);
      }
    } catch {}
  },

  // Apply a title map pushed from the server (ws 'custom-titles' broadcast).
  // Full replace — that's how a delete on the other device propagates here.
  applyRemoteTitles: (titles) => {
    const next = (titles && typeof titles === 'object') ? titles : {};
    writeLs('cgui-custom-titles', next);
    set({ customTitles: next });
  },

  // r13-②/r302:侧栏分组/排序与自动化显示偏好(prefs.sidebarView,多端共享;展开态留 localStorage)。
  sidebarView: { groupMode: 'project', sortMode: 'recent', projectOrder: [], showAutomationSessions: true },
  hydrateSidebarView: async () => {
    const startWriteGen = sidebarViewWriteGen;
    try {
      const r = await fetch('/api/prefs/sidebar-view');
      if (!r.ok) return;
      const d = await r.json();
      if (sidebarViewWriteGen !== startWriteGen) return;
      if (d && typeof d === 'object') {
        set({ sidebarView: reconcileSidebarViewWithInFlight(normalizeSidebarViewClient(d)) });
      }
    } catch {}
  },
  applyRemoteSidebarView: (v) => {
    if (v && typeof v === 'object') {
      set({
        sidebarView: reconcileSidebarViewWithInFlight(
          normalizeSidebarViewClient(v, get().sidebarView?.showAutomationSessions ?? true),
        ),
      });
    }
  },
  putSidebarView: async (patch) => {
    // r26-I1:含 projectOrder 的写入先并回再落库 —— 调用方(拖拽松手)给的 preview 只含
    // 可见非置顶 hash,整体覆盖会把「不可见但在旧 order 里」的项目(隐藏/被过滤)排位
    // 静默抹掉。并回是唯一真相源,集中在 store 这层:组件层不再自行并回(防双重并回),
    // 任何未来的 projectOrder 写入点也自动受益。mergeHiddenOrder 纯函数按旧 order 的
    // 原相对位次插回 missing(不读 hiddenProjects——旧 order 里缺谁补谁,与
    // sortProjectRows「已删项目读时自然出列」的存量语义一致)。其它字段写入不受影响。
    const curView = get().sidebarView;
    let out = patch;
    if (Array.isArray(patch?.projectOrder)) {
      out = { ...patch, projectOrder: mergeHiddenOrder(patch.projectOrder, get().sidebarView?.projectOrder) };
    }
    const touchedKeys = SIDEBAR_VIEW_FIELDS.filter(
      (k) => out && Object.prototype.hasOwnProperty.call(out, k) && out[k] !== undefined,
    );
    const seq = ++sidebarViewOpSeq;
    sidebarViewWriteGen += 1;
    for (const k of touchedKeys) {
      const existing = inFlightSidebarViewFields.get(k);
      const base = existing ? existing.base : curView?.[k];
      inFlightSidebarViewFields.set(k, { seq, desired: out[k], base });
    }
    set((s) => ({ sidebarView: { ...s.sidebarView, ...out } })); // 乐观,串行写回包校准
    const rollbackFields = () => {
      const restoreEntries = [];
      for (const k of touchedKeys) {
        const curOp = inFlightSidebarViewFields.get(k);
        if (curOp?.seq === seq) {
          inFlightSidebarViewFields.delete(k);
          restoreEntries.push([k, curOp.base]);
        }
      }
      if (restoreEntries.length === 0) return;
      set((s) => {
        const nextView = { ...s.sidebarView };
        for (const [k, baseVal] of restoreEntries) nextView[k] = baseVal;
        return { sidebarView: nextView };
      });
    };
    return enqueueSidebarViewWrite(async () => {
      try {
        const r = await fetch('/api/prefs/sidebar-view', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(out),
        });
        const d = await r.json().catch(() => ({}));
        if (r.ok) {
          const confirmedView = normalizeSidebarViewClient(d, get().sidebarView?.showAutomationSessions ?? true);
          for (const k of touchedKeys) {
            const curOp = inFlightSidebarViewFields.get(k);
            if (!curOp) continue;
            if (curOp.seq === seq) {
              inFlightSidebarViewFields.delete(k);
            } else {
              // 前序请求已获服务端确认，推进同字段后续在途操作的确认基线
              curOp.base = confirmedView[k];
            }
          }
          const nextView = reconcileSidebarViewWithInFlight(confirmedView);
          set({ sidebarView: nextView });
          return { ok: true, view: nextView };
        }
        rollbackFields();
        return { ok: false, error: d?.error || '写入侧栏视图偏好失败，请重试' };
      } catch {
        rollbackFields();
        return { ok: false, error: '写入侧栏视图偏好失败，请重试' };
      }
    });
  },

  // r302: 3 项临时会话态精选筛选（纯内存不落盘，刷新自动归位防“空列表恐慌”）
  sidebarFilters: { ...DEFAULT_SIDEBAR_FILTERS },
  setSidebarFilters: (patch) => set((s) => ({
    sidebarFilters: { ...s.sidebarFilters, ...(patch && typeof patch === 'object' ? patch : {}) },
  })),
  resetSidebarFilters: () => set({ sidebarFilters: { ...DEFAULT_SIDEBAR_FILTERS } }),

  // r11-⑫:称呼(prefs.displayName,服务端多端共享)。启动/重连水合 + WS 广播收敛;
  // 写走 PUT(服务端截 20 去空白),本地乐观更新以服务端回包为准。
  displayName: '',
  hydrateDisplayName: async () => {
    try {
      const res = await fetch('/api/prefs/display-name');
      const d = await res.json();
      if (typeof d?.displayName === 'string') set({ displayName: d.displayName });
    } catch {}
  },
  applyRemoteDisplayName: (name) => {
    set({ displayName: typeof name === 'string' ? name : '' });
  },
  putDisplayName: async (name) => {
    const next = typeof name === 'string' ? name.trim().slice(0, 20) : '';
    set({ displayName: next });
    try {
      const res = await fetch('/api/prefs/display-name', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: next }),
      });
      const d = await res.json();
      if (res.ok && typeof d?.displayName === 'string') set({ displayName: d.displayName });
    } catch {}
  },

  // Record which provider a session last sent under (see lastProviderBySession).
  setLastProvider: (sessionId, providerHint) => {
    if (!sessionId || !providerHint) return;
    const cur = get().lastProviderBySession || {};
    if (cur[sessionId] === providerHint) return;
    const nextMap = { ...cur, [sessionId]: providerHint };
    writeLs('cgui-last-provider-by-session', nextMap);
    set({ lastProviderBySession: nextMap });
  },

  // BH-1b: ChatWise 式右侧停靠面板。全局单 dock(同一时刻只一个),纯内存不持久化。
  // { lang, code, tabIndex } | null。打开时分屏只渲聚焦窗格 + 右栏让位给 dock。
  artifactDock: null,
  openArtifactDock: (payload) => set({ artifactDock: payload }),
  // r388: 已是关闭态时不写入空 set（避免每次切聚焦触发第二轮全量 store 通知）。
  closeArtifactDock: () => { if (get().artifactDock) set({ artifactDock: null }); },
  // #3 流式回写:内联块每 token 拿到新 code 同步进 dock,让停靠面板随流式实时刷新(不冻结在
  // 点击瞬间快照)。双闸短路:仅"正被停靠的那个 artifact(id 匹配)"且"code 真变了"才 set,
  // 防流式每 token 空 setState 风暴。
  updateArtifactDockCode: (id, code) => set((s) => {
    const next = nextDockCode(s.artifactDock, id, code);
    return next === s.artifactDock ? {} : { artifactDock: next };
  }),

  // ── Multi-pane actions (Phase 2) ───────────────────────────
  // Set how many panes are visible (1..6). Snaps activeTabIndex if it ends
  // up out of range. Persists so refresh restores the layout.
  // r355: equalWeights=true 时按新分屏数同步写入等权均分（分屏打开新会话/子智能体默认均分，不继承历史偏斜权重）。
  setPaneCount: (n, { equalWeights = false, customWeights = null, ephemeralOnly = false } = {}) => {
    const next = Math.max(1, Math.min(6, n | 0));
    const cur = get();
    const hasDraft = ephemeralOnly || hasAnySideBranchDraftPane(cur);
    let weightsReset = false;
    let nextEphemeralWeights = cur.ephemeralPaneWeights && cur.ephemeralPaneWeights.count === next
      ? cur.ephemeralPaneWeights
      : null;

    if (Array.isArray(customWeights) && customWeights.length === next && next > 1) {
      nextEphemeralWeights = { count: next, weights: [...customWeights] };
      weightsReset = true;
    } else if (equalWeights && next > 1) {
      const eq = equalPaneWeights(next);
      if (hasDraft) {
        nextEphemeralWeights = { count: next, weights: eq.map((w) => w / next) };
      } else {
        setPaneWeightsDim(next, eq);
        writePaneWeightsForCount(next, eq);
        nextEphemeralWeights = null;
      }
      weightsReset = true;
    } else if (next <= 1) {
      nextEphemeralWeights = null;
    }
    const newActive = cur.activeTabIndex >= next ? 0 : cur.activeTabIndex;
    const patch = {
      paneCount: next,
      activeTabIndex: newActive,
      splitMode: next > 1,
      ephemeralPaneWeights: nextEphemeralWeights,
    };
    if (weightsReset) {
      patch.paneWeightsEpoch = (cur.paneWeightsEpoch || 0) + 1;
    }
    if (next <= 1) {
      if (cur.subagentSplitPaneIds && Object.keys(cur.subagentSplitPaneIds).length > 0) {
        patch.subagentSplitPaneIds = {};
      }
    } else if (next < cur.paneCount) {
      const visibleIds = new Set((cur.paneIds || []).slice(0, next));
      if (cur.subagentSplitPaneIds && Object.keys(cur.subagentSplitPaneIds).length > 0) {
        const nextSubSplit = {};
        let changed = false;
        for (const k of Object.keys(cur.subagentSplitPaneIds)) {
          if (visibleIds.has(k)) nextSubSplit[k] = true;
          else changed = true;
        }
        if (changed) patch.subagentSplitPaneIds = nextSubSplit;
      }
    }
    if (next < cur.paneCount && cur.viewingAgentByTab) {
      const nextViewing = {};
      let vChanged = false;
      for (const [k, v] of Object.entries(cur.viewingAgentByTab)) {
        const idx = Number(k);
        if (Number.isInteger(idx) && idx >= 0 && idx < next) {
          nextViewing[idx] = v;
        } else {
          vChanged = true;
        }
      }
      if (vChanged) patch.viewingAgentByTab = nextViewing;
    }
    set(patch);
    persistPaneLayoutProjected(get());
  },
  // Close one pane — splice it out (panes after shift left), paneCount--.
  // Sessions in closed panes are DROPPED from view only; their CLI processes
  // keep running. The sidebar's background-dot is how the user finds them
  // again.
  closePane: (i) => {
    const cur = get();
    const closingSid = cur.paneSessions?.[i]?.sessionId || null;
    if (cur.paneCount <= 1) {
      // Last pane: don't drop count to 0, just clear its session binding.
      const next = [...cur.paneSessions];
      next[0] = null;
      const nextMsgs = [...cur.paneMessages];
      nextMsgs[0] = [];
      const nextSids = [...cur.paneMessagesSid];
      nextSids[0] = null;
      // Fresh id so the now-empty pane's SessionDetail unmounts cleanly.
      const ids = [...cur.paneIds];
      ids[0] = freshPaneId();
      const gens = [...(cur.paneGenerations || [])];
      gens[0] = freshGeneration(); // 空窗格 = 新一轮绑定
      const paging = [...(cur.historyPagingByTab || [])];
      paging[0] = null;
      const turnIdx = [...(cur.paneTurnIndexByTab || [null, null, null, null, null, null])];
      turnIdx[0] = null;
      set({
        paneSessions: next,
        paneMessages: nextMsgs,
        paneMessagesSid: nextSids,
        paneIds: ids,
        paneGenerations: gens,
        historyPagingByTab: paging,
        paneTurnIndexByTab: turnIdx,
        ...invalidateAllThreeLanesPatch(cur, 0),
        viewingAgentByTab: {},
        subagentSplitPaneIds: {},
        ephemeralPaneWeights: null,
        selectedSession: null,
        messages: [],
      });
      persistPaneLayoutProjected(get());
      get().reclaimOrphanClaimDrafts(); // ②旧 pane id 已被换掉,回收指向它的 claim 槽
      if (isSideBranchDraftSession(cur.paneSessions?.[0])) {
        get().clearSideBranchDraftMemory(cur.paneSessions[0].draftId);
      }
      if (closingSid) get().cleanupSessionEphemeralState(closingSid);
      return;
    }
    const closingPaneId = cur.paneIds?.[i] || null;
    const sessions = [...cur.paneSessions];
    const msgs = [...cur.paneMessages];
    const sids = [...cur.paneMessagesSid];
    const ids = [...cur.paneIds];
    const gens = [...(cur.paneGenerations || [])];
    const paging = [...(cur.historyPagingByTab || [])];
    const turnIdx = [...(cur.paneTurnIndexByTab || [null, null, null, null, null, null])];
    const jumpState = [...(cur.historyJumpStateByTab || [null, null, null, null, null, null])];
    // Splice (i) out then pad back to length 6 so index math stays stable.
    // paneIds splices in lockstep so surviving panes keep their React instance.
    // paneMessagesSid 同步 splice —— 错位会让幸存窗格的历史被归属守卫误藏/误显。
    // paneGenerations 同样 splice:幸存窗格的代际必须原样跟着自己的 owner 走。
    sessions.splice(i, 1); sessions.push(null);
    msgs.splice(i, 1); msgs.push([]);
    sids.splice(i, 1); sids.push(null);
    ids.splice(i, 1); ids.push(freshPaneId());
    gens.splice(i, 1); gens.push(freshGeneration());
    paging.splice(i, 1); paging.push(null);
    turnIdx.splice(i, 1); turnIdx.push(null);
    jumpState.splice(i, 1); jumpState.push(null);
    const newCount = cur.paneCount - 1;
    const newActive = cur.activeTabIndex >= newCount
      ? Math.max(0, newCount - 1)
      : cur.activeTabIndex;
    // 同步左移按 tab 索引保存的子代理视图，并清理已关闭或缩回单屏的子代理专开分屏标记
    const nextViewing = {};
    for (const [k, v] of Object.entries(cur.viewingAgentByTab || {})) {
      const idx = Number(k);
      if (!Number.isInteger(idx) || idx < 0 || idx === i || !v) continue;
      const shifted = idx > i ? idx - 1 : idx;
      if (shifted < newCount) nextViewing[shifted] = v;
    }
    let nextSubSplit = {};
    if (newCount > 1 && cur.subagentSplitPaneIds) {
      const visibleIds = new Set(ids.slice(0, newCount));
      for (const pid of Object.keys(cur.subagentSplitPaneIds)) {
        if (pid !== closingPaneId && visibleIds.has(pid)) nextSubSplit[pid] = true;
      }
    }
    const closingSess = cur.paneSessions?.[i] || null;
    set({
      paneCount: newCount,
      // Keep splitMode derived (paneCount>1) in sync — without this, closing
      // 2→1 leaves splitMode stale-true so MainLayout keeps rendering the split
      // chrome around a single pane instead of collapsing to the default view.
      splitMode: newCount > 1,
      paneSessions: sessions,
      paneMessages: msgs,
      paneMessagesSid: sids,
      paneIds: ids,
      paneGenerations: gens,
      historyPagingByTab: paging,
      paneTurnIndexByTab: turnIdx,
      historyJumpStateByTab: jumpState,
      viewingAgentByTab: nextViewing,
      subagentSplitPaneIds: nextSubSplit,
      ephemeralPaneWeights: newCount > 1 && cur.ephemeralPaneWeights?.count === newCount ? cur.ephemeralPaneWeights : null,
      // 窄复审① / r364:被关掉的那格在飞三线请求作废(计数器保留,切回同一会话不撞号)。
      historyReqSeqByTab: invalidateHistoryRequests(cur.historyReqSeqByTab, i),
      historyJumpSeqByTab: resetHistoryJumpSeq(cur.historyJumpSeqByTab, i),
      activeTabIndex: newActive,
      // pane 0 changed if we removed pane 0 — keep legacy mirrors current.
      selectedSession: sessions[0],
      messages: msgs[0] || [],
    });
    persistPaneLayoutProjected(get());
    get().reclaimOrphanClaimDrafts(); // ②被关 pane 的 id 已出列,回收指向它的 claim 槽
    if (isSideBranchDraftSession(closingSess)) {
      get().clearSideBranchDraftMemory(closingSess.draftId);
    }
    if (closingSid && !sessions.slice(0, newCount).some((p) => p?.sessionId === closingSid)) {
      get().cleanupSessionEphemeralState(closingSid);
    }
  },
  // Tab-index setter, clamped.
  setActiveTabIndex: (i) => {
    const cur = get();
    const idx = Math.max(0, Math.min(cur.paneCount - 1, i | 0));
    if ((cur.activeTabIndex || 0) === idx) return;
    set({ activeTabIndex: idx });
    persistPaneLayoutProjected(get());
  },
  // Write session to a specific pane. Pane 0 also updates the legacy
  // selectedSession mirror so reads outside SessionDetail keep working.
  setPaneSession: (i, session) => {
    const idx = Math.max(0, Math.min(5, i | 0));
    const cur = get();
    const sessions = [...cur.paneSessions];
    const prev = sessions[idx];
    sessions[idx] = session;
    const patch = { paneSessions: sessions };
    const sessionChanged = !session || (prev?.sessionId || null) !== (session?.sessionId || null);
    const draftChanged = (prev?.draftId || null) !== (session?.draftId || null);
    if (sessionChanged || draftChanged) {
      const curPaneId = cur.paneIds?.[idx];
      if (curPaneId && cur.subagentSplitPaneIds?.[curPaneId]) {
        const nextSubSplit = { ...cur.subagentSplitPaneIds };
        delete nextSubSplit[curPaneId];
        patch.subagentSplitPaneIds = nextSubSplit;
      }
      if (cur.viewingAgentByTab?.[idx]) {
        patch.viewingAgentByTab = { ...cur.viewingAgentByTab, [idx]: null };
      }
    }
    // R13:只有换 owner 才算新一轮(draft→真 sid 升级保持同一代际)。
    const gens = rotatedGenerations(cur, idx, session, prev);
    if (gens) patch.paneGenerations = gens;
    // r151l / r364:换会话后旧分页账与索引清掉，三线作废，并尝试从纯内存 LRU 同步水合。
    if ((prev?.sessionId || null) !== (session?.sessionId || null) || (prev?.draftId || null) !== (session?.draftId || null)) {
      const paging = [...(cur.historyPagingByTab || [])];
      paging[idx] = null;
      patch.historyPagingByTab = paging;
      patch.paneTurnIndexByTab = withPaneTurnIndex(cur, idx, null);
      Object.assign(patch, invalidateAllThreeLanesPatch(cur, idx));
      patch.historyLoadByTab = withHistoryLoad(cur, idx, null);   // r207
      const cachedHydration = buildCacheHydrationPatch(cur, idx, session);
      if (cachedHydration) Object.assign(patch, cachedHydration);
    }
    if (idx === 0) {
      patch.selectedSession = session;
    }
    set(patch);
    persistPaneLayoutProjected(get());
    if (isSideBranchDraftSession(prev) && prev.draftId !== session?.draftId) {
      get().clearSideBranchDraftMemory(prev.draftId);
    }
  },
  // sid = 这批消息归属的 sessionId(draft/清空传 null,fetchMessages 传拉取的 sid)。
  // 渲染层按 paneMessagesSid[i] === 当前会话 sid 决定可见性(串扰窗口1守卫)。
  setPaneMessages: (i, messages, sid = null) => {
    const idx = Math.max(0, Math.min(5, i | 0));
    const arr = [...get().paneMessages];
    arr[idx] = Array.isArray(messages) ? messages : [];
    const sids = [...get().paneMessagesSid];
    sids[idx] = sid || null;
    const patch = { paneMessages: arr, paneMessagesSid: sids };
    // 归属被清空(新会话/草稿/重置)时分页账与索引一并作废,防旧 hasMore 漏到新内容上。
    if (!sid) {
      const curNow = get();
      const paging = [...(curNow.historyPagingByTab || [])];
      paging[idx] = null;
      patch.historyPagingByTab = paging;
      patch.paneTurnIndexByTab = withPaneTurnIndex(curNow, idx, null);
      // 窄复审① / r364:归属清空 = 身份已换 → 该窗格在飞三线历史请求作废(计数器保留)。
      Object.assign(patch, invalidateAllThreeLanesPatch(curNow, idx));
    }
    if (idx === 0) patch.messages = arr[0];
    set(patch);
  },
  // r151l:写某窗格的分页账(传 null 清空)。只改账,不碰消息本身。
  setHistoryPaging: (i, paging) => {
    const idx = Math.max(0, Math.min(5, i | 0));
    const arr = [...(get().historyPagingByTab || [])];
    arr[idx] = paging || null;
    set({ historyPagingByTab: arr });
  },
  setPaneTurnIndex: (i, turnIndexData) => {
    const idx = Math.max(0, Math.min(5, i | 0));
    set({ paneTurnIndexByTab: withPaneTurnIndex(get(), idx, turnIndexData || null) });
  },
  cancelHistoryJump: (tab = 0) => {
    const idx = Math.max(0, Math.min(5, tab | 0));
    abortHistoryLaneInStore(get, set, idx, 'jump');
  },
  invalidateSessionHistoryCache: (sessionId, projectHash = null) => {
    if (!sessionId) return;
    sessionHistoryCache.invalidateSession(sessionId, projectHash);
  },
  markSessionHistoryDirty: (sessionId, projectHash = null) => {
    if (!sessionId) return;
    sessionHistoryCache.markDirty(sessionId, projectHash);
  },
  // draft→真 sid 升级(init 绑定点):pane 里 draft 期的历史(空数组)归属从 null 升级为
  // 真 sid,避免绑定后、首次 fetch 回来前,归属守卫把活会话误判成"别人的"而藏空。
  claimPaneMessages: (i, sid) => {
    const idx = Math.max(0, Math.min(5, i | 0));
    const sids = [...get().paneMessagesSid];
    if (sids[idx] === (sid || null)) return;
    // 契约自守:槽位已归属别的真 sid(非 draft 空槽)→ 说明某个重置点漏清了消息,
    // 直接认领会把旧会话内容污染进新会话。此时清空消息再认领(setPaneMessages
    // 同时写 arr+sid+pane0 镜像),以后新增重置点漏清也被这里兜住。
    if (sids[idx] !== null) { get().setPaneMessages(idx, [], sid || null); return; }
    sids[idx] = sid || null;
    set({ paneMessagesSid: sids });
  },
  // Writes a session into whichever pane is active. Used by SessionList click.
  setActiveTabSession: (session) => {
    const idx = get().activeTabIndex;
    get().setPaneSession(idx, session);
  },
  // Mark/unmark a session as having a live background CLI process. Drives
  // sidebar dots + top "运行中" badge.
  setBackgroundSession: (sessionId, pid) => {
    if (!sessionId) return;
    const cur = { ...get().backgroundSessions };
    if (pid) cur[sessionId] = pid;
    else delete cur[sessionId];
    set({ backgroundSessions: cur });
  },

  // ── 已停会话表(sid → 停止时刻) ─────────────────────────────
  // 主会话被用户停止/删除/杀进程时记录。监控页 workflow 内层 agent 的状态来自服务端
  // 扫 jsonl mtime(只有 done/running/idle,无 stopped 态)——停止后进程已死但 mtime
  // 在存活窗内仍判 running,监控页据此表覆盖显示"已停止"。同 sid 新回合开始时清除。
  stoppedSessions: {},
  markSessionStopped: (sid) => set((s) => (
    sid && !s.stoppedSessions[sid] ? { stoppedSessions: { ...s.stoppedSessions, [sid]: Date.now() } } : s
  )),
  clearSessionStopped: (sid) => set((s) => {
    if (!sid || !s.stoppedSessions[sid]) return s;
    const n = { ...s.stoppedSessions };
    delete n[sid];
    return { stoppedSessions: n };
  }),

  // ── Permission popup helpers ───────────────────────────────
  addPendingPermission: (req) => set((s) => {
    if (s.pendingPermissions.some((p) => p.id === req.id)) return s;
    // A2:进本地列表时打【客户端时钟】戳 receivedAt。对账 remove 判据用它与本机
    // fetchStart 比较(同钟可比);request.createdAt 是服务端时钟,跨机漂移时会把
    // GET 飞行窗口内刚广播的新卡误判为"早于拉取"而误删。所有入列路径(WS 广播/
    // 对账补拉/水合)都经这里,天然全覆盖。展开序保留调用方显式传入的 receivedAt
    // (仅单测构造场景用)。
    return { pendingPermissions: [...s.pendingPermissions, { receivedAt: Date.now(), ...req }] };
  }),
  removePendingPermission: (id) => set((s) => ({
    pendingPermissions: s.pendingPermissions.filter((p) => p.id !== id),
  })),
  setPendingPermissions: (list) => set({ pendingPermissions: Array.isArray(list) ? list : [] }),
  // "本会话内永远允许 X" — write to localStorage so future incoming requests
  // for `toolName` under `sessionId` auto-resolve in useWebSocket without
  // popping the dialog.
  setLoadingStyle: (id) => {
    const v = String(id || 'cli');
    set({ loadingStyle: v });
    try { localStorage.setItem('cgui-loading-style', v); } catch {}
  },
  setLoadingSpeed: (speed) => {
    const v = normalizeLoadingSpeed(speed);
    set({ loadingSpeed: v });
    try { localStorage.setItem('cgui-loading-speed', v); } catch {}
  },


  setPersistentChat: (on) => {
    set({ persistentChat: !!on });
    try { localStorage.setItem('cgui-persistent-chat', on ? '1' : '0'); } catch {}
  },

  setMaxBudgetUsd: (v) => {
    const n = parseFloat(v);
    const val = Number.isFinite(n) && n > 0 ? n : null;
    set({ maxBudgetUsd: val });
    try {
      if (val) localStorage.setItem('cgui-max-budget-usd', String(val));
      else localStorage.removeItem('cgui-max-budget-usd');
    } catch {}
  },

  // 三态写入:true/false 落 '1'/'0'(显式,永久尊重),'auto' 删键回到按 provider 决定。
  setPromptSuggestions: (v) => {
    const next = v === true ? true : v === false ? false : 'auto';
    set({ promptSuggestions: next });
    try {
      if (next === 'auto') localStorage.removeItem('cgui-prompt-suggestions');
      else localStorage.setItem('cgui-prompt-suggestions', next ? '1' : '0');
    } catch {}
  },

  setGenuiRender: (on) => {
    set({ genuiRender: !!on });
    try { localStorage.setItem('cgui-genui', on ? '1' : '0'); } catch {}
  },

  setAutoFoldProcess: (on) => {
    set({ autoFoldProcess: !!on });
    try { localStorage.setItem('cgui-auto-fold-process', on ? '1' : '0'); } catch {}
  },

  // 建议入位。SSE(流内)与 WS 兜底(prompt-suggestion-bg)都调这里:同一条建议两条
  // 路径都到时内容相等 → 直接返回,不重复 set(免多余渲染,也就无所谓谁先谁后)。
  setPromptSuggestionFor: (sid, text) => {
    const s = String(text || '').trim();
    if (!sid || !s) return;
    const cur = get().promptSuggestionBySid;
    if (cur[sid] === s) return;
    set({ promptSuggestionBySid: { ...cur, [sid]: s } });
  },

  // 清除(发新回合作废上一条 / 用户手动关掉)。一个会话在 draft 期与拿到真 id 后有两个
  // key,故收变长参数一次清干净。
  clearPromptSuggestion: (...sids) => {
    const cur = get().promptSuggestionBySid;
    const hit = sids.filter((k) => k && k in cur);
    if (!hit.length) return;
    const next = { ...cur };
    for (const k of hit) delete next[k];
    set({ promptSuggestionBySid: next });
  },


  setChatMode: (on) => {
    const next = !!on;
    set({ chatMode: next });
    try { localStorage.setItem('cgui-chat-mode', next ? '1' : '0'); } catch {}
    try { document.documentElement?.setAttribute('data-chat-mode', next ? 'pure' : 'dev'); } catch {}
    try { window.dispatchEvent(new CustomEvent('cgui:view-density-change', { detail: { chatMode: next } })); } catch {}
  },

  setUiDensity: (density) => {
    const next = (density === 'compact' || density === 'balanced' || density === 'relaxed') ? density : 'balanced';
    set({ uiDensity: next });
    try { localStorage.setItem('cgui-ui-density', next); } catch {}
    try { document.documentElement?.setAttribute('data-density', next); } catch {}
    try { window.dispatchEvent(new CustomEvent('cgui:view-density-change', { detail: { density: next } })); } catch {}
  },

  setHomeMotion: (motion) => {
    const next = motion === 'reduced' ? 'reduced' : 'normal';
    set({ homeMotion: next });
    try { localStorage.setItem('cgui-home-motion', next); } catch {}
    try { document.documentElement?.setAttribute('data-home-motion', next); } catch {}
  },

  setHideHomeUsage: (on) => {
    set({ hideHomeUsage: !!on });
    try { localStorage.setItem('cgui-home-hide-usage', on ? '1' : '0'); } catch {}
  },

  // 对话区自定义背景。传 null 恢复默认;对象整体替换(引用变更触发订阅组件重渲)。
  setChatBackground: (bg) => {
    const v = bg && bg.kind ? bg : null;
    set({ chatBackground: v });
    writeLs('cgui-chat-background', v);
  },

  // 界面不透明度设置(55~100)。写 store + localStorage + :root --surface-alpha(带 %)。
  setSurfaceAlpha: (v) => {
    const n = Math.max(55, Math.min(100, Math.round(Number(v) || 100)));
    set({ surfaceAlpha: n });
    try {
      localStorage.setItem('cgui-surface-alpha', String(n));
      document.documentElement.style.setProperty('--surface-alpha', n + '%');
    } catch {}
  },

  setShowChatAvatar: (on) => {
    const v = Boolean(on);
    set({ showChatAvatar: v });
    try { localStorage.setItem('cgui-show-chat-avatar', v ? '1' : '0'); } catch {}
  },

  setUiFontScale: (v) => {
    const n = normalizeFontScaleInput(v);
    set({ uiFontScale: n });
    try {
      localStorage.setItem(FONT_SCALE_STORAGE_KEY, String(n));
      localStorage.setItem(FONT_SCALE_SCHEMA_KEY, FONT_SCALE_SCHEMA_VERSION);
    } catch {}
    applyFontScaleToDocument(n);
  },
  // Apply a (family, tone) pair: persists both, derives the variant id, and
  // syncs data-theme + data-cgui-theme on <html>. data-theme-system is handled
  // separately by the OS-preference listener (needed by the default family).
  setTheme: (familyId, tone) => {
    const safeFamily = sanitizeThemeFamily(familyId);
    const safeTone = sanitizeThemeTone(tone);
    const { dataTheme, cguiTheme } = resolveTheme(safeFamily, safeTone);
    set({ themeFamily: safeFamily, themeTone: safeTone, cguiTheme });
    try {
      localStorage.setItem('cgui-theme-family', safeFamily);
      localStorage.setItem('cgui-theme', safeTone);
      localStorage.setItem('cgui-theme-preset', cguiTheme);
    } catch {}
    try {
      const root = document.documentElement;
      root.setAttribute('data-theme', dataTheme);
      if (cguiTheme) root.setAttribute('data-cgui-theme', cguiTheme);
      else root.removeAttribute('data-cgui-theme');
    } catch {}
  },
  // Runtime theme-family registration for optional local widgets. Pushes into
  // the module array (so resolveTheme sees it) + store state (so the popover
  // re-renders). If the just-registered family is the one already selected
  // (e.g. restored from localStorage before the widget loaded), re-apply so the
  // data-cgui-theme attribute is corrected. Idempotent by id.
  registerThemeFamily: (fam) => {
    if (!fam || !fam.id) return;
    if (extraThemeFamilies.some((f) => f.id === fam.id)) return;
    extraThemeFamilies.push(fam);
    set({ extraThemeFamilies: [...extraThemeFamilies] });
    const s = get();
    if (s.themeFamily === fam.id) s.setTheme(fam.id, s.themeTone);
  },
  // Reading font: persist + apply the --font-reading custom property.
  setReadingFont: (id) => {
    const next = writeStoredReadingFont(undefined, id);
    set({ readingFont: next });
    applyReadingFont(next);
  },
  // Toggle a font as favorite (bubbles to the top of the picker). Per-device.
  toggleFavoriteFont: (key) => {
    const cur = get().favoriteFonts;
    const next = cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key];
    set({ favoriteFonts: next });
    writeLs('cgui-font-favorites', next);
  },

  whitelistPermissionTool: (sessionId, toolName) => {
    // 守卫下沉:draft(sessionId 为 null/undefined/空串)直接不写 —— 旧的 `|| 'none'` 兜底
    // 会落到共享键 cgui-perm-wl-none,任何 draft 的同名工具都会被 auto-allow 误放行。
    // 读取侧(useWebSocket / PermissionPrompt)已对称地不读该共享键。
    if (!sessionId) return;
    try {
      const key = `cgui-perm-wl-${sessionId}`;
      const cur = JSON.parse(localStorage.getItem(key) || '[]');
      if (!cur.includes(toolName)) cur.push(toolName);
      localStorage.setItem(key, JSON.stringify(cur));
    } catch {}
  },

  // ── Active subagent helpers ─────────────────────────────────
  // 除旧的三数组(text/thinking/toolCalls,result 兜底/isStreaming 判定仍读)外,
  // 维护一份有序 `blocks`(与主会话 orderedBlocks 同形 {type,content|toolCall}[]),
  // 喂给 CoworkBlocks 与母会话共用同一套 cowork 渲染(§1.5)。因 append 调用本就按
  // 时序到达,直接在 reducer 里"末块同类型则并入、否则新起一块"即可重建时序,
  // App.jsx 两条子代理路径(stream_event / 整块 assistant)无需改动。
  // r148 P4:文字 / 思考增量走合并队列(见文件顶部「子代理流式增量的合并提交」);其余写入一律先把队列落下去,
  // 保证到达顺序;upsertAgent 顺手做记录回收(见「子代理记录的回收」)。
  upsertAgent: (id, patch) => {
    flushAgentDeltas();
    set((s) => ({
      activeAgents: recycleAgentRecords({
        ...s.activeAgents,
        [id]: { ...(s.activeAgents[id] || { id, text: [], thinking: [], toolCalls: [], blocks: [] }), ...patch },
      }, s),
    }));
  },
  // r200:子代理每次调用都报一次模型(message_start / 整条 assistant)。按先后记下用过的模型(models,
  // 命令行中途换了模型时卡片等处显示「原 → 新」);model 仍是最近一次的。伪模型名(`<synthetic>` 等)不算。
  // 记录还不存在时照旧由这一步建出来(task_started 那刻还没有);没有变化就不写,省一次重绘。
  // r244:子代理流里每条整条 assistant 消息的对账标记(streamMarks)。重新打开在跑的子代理页面时先画读回的历史,
  // 流里已落盘的部分据此去掉(utils/agentView.js 的 agentLiveBlocks)。r244c:除记录编号(uuid,真命令行与转写记录相同)外
  // 还记 API 消息编号与每个内容块落进第几块、它的身份(工具调用编号 / 消息编号 # 块序号)—— 实时事件另起编号、
  // 一条记录装多个块时也对得上。块号按本文件 applyAgentDeltaQueue / appendAgentTool 的并块规则推(agentStreamMark)。
  // 记之前先把缓冲的增量落下去,块数才是这条消息到达前的。条目不存在时不建。
  noteAgentStreamUuid: (id, uuid, content = [], { messageId = null, errorText = false } = {}) => {
    if (!uuid && !messageId) return;
    flushAgentDeltas();
    const cur = get().activeAgents[id];
    if (!cur) return;
    const mark = agentStreamMark(cur.blocks, cur.streamMarks, { uuid, messageId, content, errorText, floor: agentHistoryFloor(cur) });
    if (!mark) return;
    get().upsertAgent(id, { streamMarks: [...(Array.isArray(cur.streamMarks) ? cur.streamMarks : []), mark] });
  },
  noteAgentModel: (id, model) => {
    if (!isRealModelName(model)) return;
    const cur = get().activeAgents[id];
    const models = appendAgentModel(cur?.models, model);
    if (cur && cur.model === model && models === cur.models) return;
    get().upsertAgent(id, { model, models });
  },
  appendAgentText: (id, delta) => { agentDeltaQueue.push({ id, kind: 'text', delta }); agentDeltaCommit.schedule(); },
  // r183b:子代理的报错原文(合成报错消息的文字)。与 appendAgentText 同进一个队列保序,只是单独成块并打 errorText。
  appendAgentErrorText: (id, text) => { agentDeltaQueue.push({ id, kind: 'text', delta: text, errorText: true }); agentDeltaCommit.schedule(); },
  appendAgentThinking: (id, delta) => { agentDeltaQueue.push({ id, kind: 'thinking', delta }); agentDeltaCommit.schedule(); },
  appendAgentTool: (id, tc) => {
    flushAgentDeltas();
    set((s) => {
      const cur = s.activeAgents[id];
      if (!cur) return s;
      return { activeAgents: { ...s.activeAgents, [id]: { ...cur, toolCalls: [...cur.toolCalls, tc], blocks: [...(cur.blocks || []), { type: 'tool_use', toolCall: tc }] } } };
    });
  },
  updateAgentTool: (id, toolId, patch) => {
    flushAgentDeltas();
    set((s) => {
      const cur = s.activeAgents[id];
      if (!cur) return s;
      return { activeAgents: { ...s.activeAgents, [id]: {
        ...cur,
        toolCalls: cur.toolCalls.map((tc) => tc.id === toolId ? { ...tc, ...patch } : tc),
        blocks: (cur.blocks || []).map((b) => (b.type === 'tool_use' && b.toolCall?.id === toolId) ? { ...b, toolCall: { ...b.toolCall, ...patch } } : b),
      } } };
    });
  },

  // ── 后台任务(Bash run_in_background)──────────────────────────
  // keyed by tool_use id(创建时);result 到达后补 shellId + outputPath(供 tail)。
  // 后台 bash 的实时输出不进 stream,落盘到 outputPath,由 AgentMonitorPanel 轮询 tail。
  bgTasks: {},
  upsertBgTask: (id, patch) => set((s) => ({
    bgTasks: { ...s.bgTasks, [id]: { ...(s.bgTasks[id] || { id }), ...patch } },
  })),
  finalizeBgTask: (payload) => set((s) => {
    const next = finalizeBgTaskInMap(s.bgTasks, payload);
    return next === s.bgTasks ? s : { bgTasks: next };
  }),
  reconcileBgTasks: (activeAgentsList, opts) => set((s) => {
    const next = reconcileBgTasksAfterReconnect(s.bgTasks, activeAgentsList, opts);
    return next === s.bgTasks ? s : { bgTasks: next };
  }),

  // ── r198 转到后台 ──────────────────────────
  // 主线程里仍在前台运行的任务 { [tool_use_id]: { sessionId, taskId, at } }。命令卡片据此显示「移到后台」按钮。
  // 两个来源:直播事件即时增删(markFgTask / clearFgTask,at = 标记时刻);/agents/active 轮询按会话整份对账
  // (reconcileLiveTurns,切走再切回、刷新、事件丢了之后以它为准)。
  fgTasks: {},
  // r396 FEAT-02: 每会话服务端权威存活后台任务 ID 列表（小写 sessionId -> 排序去重 string[]）
  liveBgTaskIdsBySession: Object.create(null),
  markFgTask: (toolUseId, { sessionId = null, taskId = null } = {}) => {
    if (!toolUseId) return;
    set((s) => ({ fgTasks: { ...s.fgTasks, [toolUseId]: { sessionId, taskId, at: Date.now() } } }));
  },
  clearFgTask: (toolUseId) => set((s) => {
    if (!toolUseId || !s.fgTasks[toolUseId]) return s;
    const next = { ...s.fgTasks };
    delete next[toolUseId];
    return { fgTasks: next };
  }),
  // 轮询对账(根组件那份全局订阅每 1.5 秒调一次)。没有变化就不 set —— 否则每次轮询都白渲染一遍(#185 同族)。
  //   fgTasks:轮询里出现的会话以它报的为准,没出现的会话(没有活进程)清掉;直播刚标的(FG_LIVE_GRACE_MS 内)
  //     先留着,防在途的旧轮询把它抹掉一拍。
  //   movedTasks:被转到后台、还活着的命令,bgTasks 里没有(或还没有输出路径)的补登记,进程面板据此列出。
  reconcileLiveTurns: (agents) => {
    const list = Array.isArray(agents) ? agents.filter((a) => a && a.kind === 'chat-process' && a.sessionId) : [];
    const st = get();
    const now = Date.now();
    const reported = new Map();
    for (const a of list) {
      const ids = reported.get(a.sessionId) || new Set();
      for (const id of (Array.isArray(a.fgTasks) ? a.fgTasks : [])) if (typeof id === 'string' && id) ids.add(id);
      reported.set(a.sessionId, ids);
    }
    let fgChanged = false;
    const nextFg = {};
    for (const [id, e] of Object.entries(st.fgTasks || {})) {
      const ids = e && e.sessionId ? reported.get(e.sessionId) : null;
      if ((ids && ids.has(id)) || now - ((e && e.at) || 0) < FG_LIVE_GRACE_MS) nextFg[id] = e;
      else fgChanged = true;
    }
    for (const [sessionId, ids] of reported) {
      for (const id of ids) if (!nextFg[id]) { nextFg[id] = { sessionId, taskId: null, at: 0 }; fgChanged = true; }
    }
    let nextBg = null;
    let nextAgents = null;
    for (const a of list) {
      for (const mt of (Array.isArray(a.movedTasks) ? a.movedTasks : [])) {
        if (!mt || typeof mt.toolUseId !== 'string' || !mt.toolUseId || typeof mt.outputPath !== 'string' || !mt.outputPath) continue;
        const cur = (nextBg || st.bgTasks || {})[mt.toolUseId];
        if (cur && cur.outputPath) continue;
        nextBg = nextBg || { ...(st.bgTasks || {}) };
        nextBg[mt.toolUseId] = {
          id: mt.toolUseId, status: 'running', startedAt: now, command: '',
          ...(cur || {}),
          description: (cur && cur.description) || mt.description || '',
          shellId: (cur && cur.shellId) || mt.taskId || null,
          outputPath: mt.outputPath,
          sessionId: (cur && cur.sessionId) || a.sessionId,
          moved: true,
        };
      }
      for (const bt of (Array.isArray(a.liveBgTasks) ? a.liveBgTasks : [])) {
        if (!bt || typeof bt.toolUseId !== 'string' || !bt.toolUseId) continue;
        const cur = (nextBg || st.bgTasks || {})[bt.toolUseId];
        if (cur && (cur.outputPath || !bt.outputPath) && cur.shellId) continue;
        nextBg = nextBg || { ...(st.bgTasks || {}) };
        nextBg[bt.toolUseId] = {
          id: bt.toolUseId, status: 'running', startedAt: now, command: '',
          ...(cur || {}),
          description: (cur && cur.description) || bt.description || '',
          shellId: (cur && cur.shellId) || bt.taskId || null,
          outputPath: (cur && cur.outputPath) || bt.outputPath || null,
          sessionId: (cur && cur.sessionId) || a.sessionId,
        };
      }
      for (const sub of (Array.isArray(a.liveSubagents) ? a.liveSubagents : [])) {
        if (!sub || typeof sub.toolUseId !== 'string' || !sub.toolUseId) continue;
        const cur = (nextAgents || st.activeAgents || {})[sub.toolUseId];
        if (cur && cur.taskId) continue;
        nextAgents = nextAgents || { ...(st.activeAgents || {}) };
        nextAgents[sub.toolUseId] = {
          id: sub.toolUseId,
          name: (cur && cur.name) || sub.subagentType || 'Agent',
          description: (cur && cur.description) || sub.description || '',
          status: (cur && cur.status) || 'working',
          startedAt: (cur && cur.startedAt) || now,
          ...(cur || {}),
          taskManaged: true,
          taskId: (cur && cur.taskId) || sub.taskId || null,
          agentTaskId: (cur && cur.agentTaskId) || sub.taskId || null,
          sessionId: (cur && cur.sessionId) || a.sessionId,
        };
      }
    }
    const nextLiveBgIds = new Map();
    for (const a of list) {
      if (typeof a.sessionId !== 'string' || !a.sessionId) continue;
      const sidLow = a.sessionId.toLowerCase();
      if (!sidLow) continue;
      let idSet = nextLiveBgIds.get(sidLow);
      for (const taskList of [a.liveBgTasks, a.movedTasks]) {
        if (!Array.isArray(taskList)) continue;
        for (const t of taskList) {
          if (!t) continue;
          if (typeof t === 'string' && t) {
            if (!idSet) { idSet = new Set(); nextLiveBgIds.set(sidLow, idSet); }
            idSet.add(t);
            continue;
          }
          if (typeof t.toolUseId === 'string' && t.toolUseId) {
            if (!idSet) { idSet = new Set(); nextLiveBgIds.set(sidLow, idSet); }
            idSet.add(t.toolUseId);
          }
          if (typeof t.taskId === 'string' && t.taskId) {
            if (!idSet) { idSet = new Set(); nextLiveBgIds.set(sidLow, idSet); }
            idSet.add(t.taskId);
          }
        }
      }
    }
    const prevLiveBgMap = st.liveBgTaskIdsBySession || Object.create(null);
    const prevKeys = Object.keys(prevLiveBgMap);
    const nextKeys = [...nextLiveBgIds.keys()];
    let liveBgChanged = prevKeys.length !== nextKeys.length;
    const finalizedLiveBgMap = Object.create(null);
    for (const k of nextKeys) {
      const sorted = [...nextLiveBgIds.get(k)].sort();
      const prevArr = Object.prototype.hasOwnProperty.call(prevLiveBgMap, k) ? prevLiveBgMap[k] : undefined;
      if (Array.isArray(prevArr) && prevArr.length === sorted.length && prevArr.every((v, i) => v === sorted[i])) {
        finalizedLiveBgMap[k] = prevArr;
      } else {
        liveBgChanged = true;
        finalizedLiveBgMap[k] = sorted;
      }
    }
    if (fgChanged || nextBg || nextAgents || liveBgChanged) {
      set({
        ...(fgChanged ? { fgTasks: nextFg } : {}),
        ...(nextBg ? { bgTasks: nextBg } : {}),
        ...(nextAgents ? { activeAgents: nextAgents } : {}),
        ...(liveBgChanged ? { liveBgTaskIdsBySession: finalizedLiveBgMap } : {}),
      });
    }
  },
  // 请求把前台任务转到后台:不带 toolUseId =「全部」(回车 / 并入那一路),带 = 只转这一条(按钮那一路)。
  // 页面 10 秒超时(大于后端 5 秒总时限)。结果归一成 { ok, code, error, moved, pending, skipped },不弹窗,提示由调用方按场景给。
  // 转成的、以及按钮那一条回了"没有移动"的,清掉本地前台标记(它们都已不在前台)。
  moveToBackground: async (sessionId, toolUseId = null) => {
    const result = await requestMoveToBackground(sessionId, toolUseId);
    if (result.ok) {
      const gone = toolUseId && !result.moved.length ? [...result.moved, toolUseId] : result.moved;
      for (const id of gone) get().clearFgTask(id);
    }
    return result;
  },
  clearAgents: () => { agentDeltaQueue = []; agentDeltaCommit.cancel(); set({ activeAgents: {} }); },
  // 部件①单卡精确停止:停某一个子代理/teammate。做成 store action 而非 App handler+props——
  // TaskCard 深嵌在 TurnBubble(3 处渲染)下,透传要改 TurnBubble(不在方案文件清单里),
  // 且卡片本就自带 fetch+getState 直调风格(见 TaskCard.openAgentView)。
  //   1. 乐观收尾:非终态目标即刻标 stopped(第三方 provider 不发 task_notification 也能收敛);
  //      保留 taskManaged,真权威终态到达时 finalizeAgent(authoritative) 仍可覆盖为真实状态。
  //   2. 复用 stopSessionProcs 的 pid 解析(按 sessionId 扇出该会话全部 slot),POST stop-task
  //      {toolUseId, sessionId};只属主且会话匹配的 slot stopped:true,其余无害 no-op。
  stopSingleTask: async (sessionId, toolUseId, { targetToolUseId = null, agentId = null } = {}) => {
    if (!toolUseId) return;
    const st = get();
    const ag = st.activeAgents[toolUseId];
    // r317:分离前端 UI 状态键(toolUseId / origKey)与服务端任务定位键(复开后的 activeRunToolUseId 与刷新兜底 agentId)。
    const reqToolUseId = targetToolUseId || ag?.activeRunToolUseId || toolUseId;
    const reqAgentId = agentId || ag?.agentTaskId || ag?.taskId || null;
    const prevStatus = ag?.status;
    const didOptimistic = ag && !['done', 'error', 'stopped'].includes(prevStatus);
    // optimisticStop 显式标记「这条 stopped 是我们乐观写的」——权威 stopped 落到乐观 stopped 上
    // 时 status 同值、finalizeAgent 是 no-op,靠 status 区分不了两者;标记由 finalizeAgent 在
    // 任何权威终态到达时清掉(App.jsx),回滚只认还带此标记的乐观 stopped。
    if (didOptimistic) st.upsertAgent(toolUseId, { status: 'stopped', finishedAt: Date.now(), optimisticStop: true });
    try {
      const d = await fetch('/api/agents/active', { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
      const procs = (d.agents || []).filter((a) => a.kind === 'chat-process' && a.sessionId === sessionId && a.stoppable === true);
      // R12 合同:请求带母 pid 与 toolUseId,母归属字段用 parentSessionId(sessionId 是旧拼写,
      // 服务端两条都认)。response.ok 不判定成败 —— 四档结果都可能是 409/200,判据在 body.code/stopped。
      const results = await Promise.allSettled(procs.map((a) => fetch(`/api/chat/${a.pid}/stop-task`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentSessionId: sessionId,
          parentPid: String(a.pid),
          toolUseId: reqToolUseId,
          ...(reqAgentId ? { agentId: reqAgentId } : {}),
        }),
        signal: AbortSignal.timeout(25000),
      }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))));
      // S1:无一命中(所有属主 pid 都 stopped:false)= 该 task 已不在任何 slot 的 liveTasks。
      // 【落终态,不回滚成"工作中"】(批A A6):原来回滚成 prevStatus(working)。可落空恰恰
      // 说明服务端任务表里已经没有它了 —— 既不会再有权威 task_notification 来纠正,回滚就
      // 造出一张永远转圈的僵尸卡(用户实报)。成败未知,故标 settledBy 让 UI 显示中性"已结束"
      // 而非绿勾"完成";真权威终态若还是到了,finalizeAgent 的 canOverride 会覆盖并清标记。
      // 仍只动我们乐观写的那条 stopped:其间到达的权威终态(finalizeAgent 已清 optimisticStop)
      // 即便 status 同为 stopped 也够不着。
      const bodies = results.filter((r) => r.status === 'fulfilled').map((r) => r.value || {});
      const anyStopped = bodies.some((b) => b.body?.ok === true && b.body.stopped === true);
      // 停止请求网络抛错或超时(AbortSignal.timeout)会被 allSettled 吞成 rejected;没有确认停掉时
      // 交给 catch 回滚乐观态,不许当成"查无任务"落 done 谎称已结束。
      if (results.some((r) => r.status === 'rejected') && !anyStopped) throw new Error('停止请求失败或超时');
      // 服务端四档 → 人话。stopped:false 带真实终态 = 它早已结束(诚实落终态,不冒充刚停);
      // AGENT_NOT_RUNNING = 只有历史、没有运行实例;AGENT_OWNER_MISMATCH = 归属不符(不动状态);
      // AGENT_STOP_TIMEOUT = 15 秒没确认退出,不能宣称已停(回滚乐观态,提示可重试)。
      const fail = bodies.find((b) => b.body?.ok === false) || {};
      const failCode = fail.body?.code || null;
      const endStatus = bodies.map((b) => b.body?.status).find((s) => s && s !== 'running' && s !== 'stopping') || null;
      if (didOptimistic && !anyStopped) {
        const cur = get().activeAgents[toolUseId];
        if (cur && cur.status === 'stopped' && cur.optimisticStop) {
          if (failCode === 'AGENT_STOP_TIMEOUT' || failCode === 'AGENT_OWNER_MISMATCH') {
            // 还在跑(或根本没停):把乐观的 stopped 撤回,免得卡片谎称已停止。
            get().upsertAgent(toolUseId, { status: prevStatus || 'working', finishedAt: null, optimisticStop: false });
          } else {
            get().upsertAgent(toolUseId, { status: 'done', settledBy: 'gone', finishedAt: Date.now(), optimisticStop: false });
          }
        }
      }
      if (didOptimistic && anyStopped) {
        // 服务端已确认停掉:摘掉乐观标记,写可信终态,防止随后的权威通知清标记后又被误回滚。
        const cur = get().activeAgents[toolUseId];
        if (cur && cur.status === 'stopped' && cur.optimisticStop) {
          get().upsertAgent(toolUseId, { optimisticStop: false, terminalAuthoritative: true });
        }
      } else if (!didOptimistic && anyStopped) {
        // 水合在跑(hydratedInFlight)的后台子代理被停掉:落可信 stopped,否则视图永远停在「工作中」。
        // 历史已完成/失败的水合条目(hydrated 无 hydratedInFlight)不被改写。
        const cur = get().activeAgents[toolUseId];
        if (cur?.hydratedInFlight === true) {
          get().upsertAgent(toolUseId, { status: 'stopped', settledBy: null, finishedAt: Date.now(), optimisticStop: false, terminalAuthoritative: true });
        }
      } else if (!didOptimistic && !anyStopped) {
        // 水合在跑且服务端查无任务:落中性已结束(成败未知),不冒充完成;历史水合终态不碰。
        const cur = get().activeAgents[toolUseId];
        if (cur?.hydratedInFlight === true && failCode !== 'AGENT_STOP_TIMEOUT' && failCode !== 'AGENT_OWNER_MISMATCH') {
          get().upsertAgent(toolUseId, { status: 'done', settledBy: 'gone', finishedAt: Date.now(), optimisticStop: false, hydratedInFlight: false });
        }
      }
      if (failCode === 'AGENT_STOP_TIMEOUT') {
        return { stopped: false, noOwner: false, procAlive: procs.length > 0, code: failCode, error: '停止未被确认(15 秒内没有看到它退出)。它可能仍在运行,可稍后重试。' };
      }
      if (failCode === 'AGENT_OWNER_MISMATCH') {
        return { stopped: false, noOwner: false, procAlive: procs.length > 0, code: failCode, error: '这个子代理不属于当前母会话,没有发出停止。请在它所属的会话里停止。' };
      }
      // 只有历史、没有运行实例:它就是已经结束了,走既有"落终态 + 提示"那一路(不是失败)。
      if (failCode === 'AGENT_NOT_RUNNING') {
        return { stopped: false, noOwner: didOptimistic, procAlive: procs.length > 0, code: failCode };
      }
      // 400/404/5xx 等其他失败:如实说,不假成功。
      if (!anyStopped && !endStatus && procs.length > 0 && fail.body) {
        return { stopped: false, noOwner: false, procAlive: true, code: failCode, error: fail.body.error || '停止失败。' };
      }
      // D5:回滚是静默的 —— 不发 task 事件的 provider 下没有任何 slot 认领,卡片"闪一下又
      // 转回去了",用户以为按钮坏了。把结果回给调用方(两处单卡停止按钮)提示一次;store 里
      // 不直接弹窗,confirmDialog 是 JSX 模块,导进来会让 tests/unit 的 node 直跑 store 挂掉。
      // procAlive:本会话是否还有可停的 chat 进程。落空原因两种,提示文案据此细分——
      // 无进程 = 回合早已结束;有进程却无人认领 = 该 task 已不在服务端任务表(早已结束,
      // 或宿主进程重启后丢了记账)。与 provider 无关:代码从没判过 provider。
      return { stopped: anyStopped, noOwner: didOptimistic && !anyStopped, procAlive: procs.length > 0 };
    } catch {
      const cur = get().activeAgents[toolUseId];
      if (didOptimistic && cur && cur.status === 'stopped' && cur.optimisticStop) {
        get().upsertAgent(toolUseId, { status: prevStatus || 'working', finishedAt: null, optimisticStop: false });
      }
      return { stopped: false, noOwner: false, procAlive: false, code: 'STOP_REQUEST_FAILED', error: '停止请求失败或超时，子代理可能仍在运行，请重试。' };
    }
  },
  // r317:子代理独立草稿管理（键 `${parentSessionId}:${agentId}`，与主会话草稿完全隔离）。
  setSubagentDraft: (parentSessionId, agentId, text) => {
    const key = subagentDraftKey(parentSessionId, agentId);
    if (!key) return;
    const val = typeof text === 'string' ? text : '';
    set((s) => {
      if ((s.subagentDrafts?.[key] || '') === val) return s;
      const next = { ...(s.subagentDrafts || {}) };
      if (!val) delete next[key];
      else next[key] = val;
      return { subagentDrafts: next };
    });
  },
  clearSubagentDraft: (parentSessionId, agentId) => {
    const key = subagentDraftKey(parentSessionId, agentId);
    if (!key) return;
    set((s) => {
      if (!s.subagentDrafts || !(key in s.subagentDrafts)) return s;
      const next = { ...s.subagentDrafts };
      delete next[key];
      return { subagentDrafts: next };
    });
  },
  clearSubagentFollowupError: (toolUseId) => {
    if (!toolUseId) return;
    const cur = get().activeAgents?.[toolUseId];
    if (cur?.followupError) get().upsertAgent(toolUseId, { followupError: null });
  },
  // r317:会话关闭/删除时清理该会话绑定的临时草稿、续跑标记与别名映射。
  cleanupSessionEphemeralState: (sessionId) => {
    if (!sessionId) return;
    const prefix = `${sessionId}:`;
    set((s) => {
      let draftsChanged = false;
      const nextDrafts = { ...(s.subagentDrafts || {}) };
      for (const k of Object.keys(nextDrafts)) {
        if (k.startsWith(prefix)) { delete nextDrafts[k]; draftsChanged = true; }
      }
      let resumingChanged = false;
      const nextResuming = { ...(s.resumingWorkflowRuns || {}) };
      for (const rid of defaultTurnTracker.releaseResumingRunsForSession(sessionId)) {
        if (rid in nextResuming) { delete nextResuming[rid]; resumingChanged = true; }
      }
      if (!draftsChanged && !resumingChanged) return s;
      return {
        ...(draftsChanged ? { subagentDrafts: nextDrafts } : {}),
        ...(resumingChanged ? { resumingWorkflowRuns: nextResuming } : {}),
      };
    });
    const agents = get().activeAgents || {};
    for (const [origKey, a] of Object.entries(agents)) {
      if (a?.sessionId === sessionId) {
        clearSendAliasesForOrig(origKey);
        if (a.followupPid) defaultTurnTracker.clearPid(a.followupPid);
      }
    }
  },
  // r317:查询指定 pid 当前尚未结算的期望 turnEpoch（用于自动重接流抢先挂载时精确对齐防死锁回滚）。
  getPendingTurnEpochForPid: (pid) => {
    if (!pid) return null;
    const key = String(pid);
    let maxEpoch = defaultTurnTracker.getPendingResumingEpochForPid(key);
    const agents = get().activeAgents || {};
    for (const a of Object.values(agents)) {
      if (!a || a.followupStarted !== false) continue;
      if (String(a.followupPid || '') !== key) continue;
      if (Number.isFinite(a.followupTurnEpoch)) {
        maxEpoch = maxEpoch === null ? a.followupTurnEpoch : Math.max(maxEpoch, a.followupTurnEpoch);
      }
    }
    return maxEpoch;
  },
  // r317:按 pid 去重协调挂载 SSE 流（有窗格则直接交由窗格接流，无窗格则后台轻量消费确保结算回滚不漏）。
  ensureTurnStreamAttached: (sessionId, pid, turnEpoch = null) => {
    if (!pid) return false;
    const key = String(pid);
    if (defaultTurnTracker.isTurnStreamAttached(key)) return false;
    const myToken = defaultTurnTracker.markTurnStreamAttached(key);
    let claimed = false;
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      const detail = { sessionId, pid: key, turnEpoch, claimed: false };
      window.dispatchEvent(new CustomEvent('cgui:attach-turn-stream', { detail }));
      claimed = detail.claimed === true;
    }
    if (!claimed && typeof fetch === 'function') {
      void consumeBackgroundTurnStream(key, sessionId, turnEpoch, myToken, get);
    }
    return true;
  },
  // r317:主回合 result 或流结束时按 turnEpoch 结算并触发未唤醒子代理追问的防死锁回滚，同步按 turnEpoch 释放同 pid 的续跑禁用态。
  settleTurnEpoch: (pid, settledTurnEpoch = null, { streamClosed = false, procExited = false } = {}) => {
    if (!pid) return [];
    const key = String(pid);
    defaultTurnTracker.recordSettledTurnEpoch(key, settledTurnEpoch, { procExited });
    // 释放绑定到该 pid 且代数匹配的的工作流续跑禁用态
    const releaseRunIds = defaultTurnTracker.releaseResumingRunsForPid(key, {
      settledTurnEpoch,
      streamClosed,
      procExited,
    });
    if (releaseRunIds.length) {
      set((s) => {
        const next = { ...(s.resumingWorkflowRuns || {}) };
        let changed = false;
        for (const rid of releaseRunIds) {
          if (rid in next) { delete next[rid]; changed = true; }
        }
        return changed ? { resumingWorkflowRuns: next } : s;
      });
    }
    // 查未唤醒的历史子代理追问并回滚防死锁
    const rollbacks = collectFollowupDeadlockRollbacks({
      activeAgents: get().activeAgents,
      pid: key,
      settledTurnEpoch,
      streamClosed,
      procExited,
    });
    for (const rb of rollbacks) {
      get().upsertAgent(rb.origKey, rb.patch);
      if (rb.draftKey && rb.draftText) {
        set((s) => ({
          subagentDrafts: { ...(s.subagentDrafts || {}), [rb.draftKey]: rb.draftText },
        }));
      }
    }
    return rollbacks;
  },
  // r317:单停工作流内运行中指定子代理。
  stopWorkflowAgent: async (sessionId, workflowToolUseId, agentId) => {
    if (!sessionId || !workflowToolUseId || !agentId) {
      return { ok: false, stopped: false, error: '缺少停止所需的标识参数' };
    }
    if (get().stoppingWfAgents?.[agentId]) {
      return { ok: false, stopped: false, busy: true };
    }
    set((s) => ({ stoppingWfAgents: { ...(s.stoppingWfAgents || {}), [agentId]: true } }));
    try {
      const d = await fetch('/api/agents/active', { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
      const procs = (d.agents || []).filter((a) => a.kind === 'chat-process' && a.sessionId === sessionId && a.stoppable === true);
      if (!procs.length) {
        return { ok: false, stopped: false, code: 'AGENT_NOT_RUNNING', error: '对应运行进程已退出或父工作流已结束' };
      }
      const results = await Promise.allSettled(procs.map((a) => fetch(`/api/chat/${encodeURIComponent(a.pid)}/stop-workflow-agent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentSessionId: sessionId, workflowToolUseId, agentId }),
        signal: AbortSignal.timeout(25000),
      }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))));

      const bodies = results.filter((r) => r.status === 'fulfilled').map((r) => r.value || {});
      const okHit = bodies.find((b) => b.body?.ok === true);
      if (okHit) {
        const finalStatus = okHit.body.status || (okHit.body.stopped ? 'skipped' : 'done');
        const innerKey = `agent-${agentId}`;
        if (get().activeAgents?.[innerKey]) {
          get().upsertAgent(innerKey, {
            status: finalStatus === 'done' ? 'done' : (finalStatus === 'error' ? 'error' : 'stopped'),
            finishedAt: Date.now(),
            terminalAuthoritative: true,
          });
        }
        const wfAgent = get().activeAgents?.[workflowToolUseId];
        if (Array.isArray(wfAgent?.wfProgress)) {
          const nextProgress = wfAgent.wfProgress.map((row) => (
            row?.type === 'workflow_agent' && row.agentId === agentId
              ? (finalStatus === 'done'
                ? { ...row, state: 'done', skipped: false }
                : { ...row, state: finalStatus === 'skipped' ? 'error' : finalStatus, skipped: finalStatus === 'skipped' })
              : row
          ));
          get().upsertAgent(workflowToolUseId, { wfProgress: nextProgress, wfProgressAt: Date.now() });
        }
        return { ok: true, stopped: okHit.body.stopped === true, status: finalStatus };
      }
      if (results.some((r) => r.status === 'rejected')) {
        return { ok: false, stopped: false, code: 'STOP_REQUEST_FAILED', error: '停止请求失败或超时，助手可能仍在运行，请重试。' };
      }
      const fail = bodies.find((b) => b.body?.ok === false) || {};
      const code = fail.body?.code || null;
      const errMap = {
        AGENT_STOP_TIMEOUT: '停止未被确认（15 秒内未见助手转入终态），它可能仍在运行，可稍后重试。',
        AGENT_OWNER_MISMATCH: '该工作流不属于当前母会话，未发出停止。',
        AGENT_NOT_RUNNING: '对应运行进程已退出或父工作流已结束。',
        AGENT_STOP_FAILED: '底层停止指令执行失败，请重试。',
      };
      return { ok: false, stopped: false, code, error: errMap[code] || fail.body?.error || '停止工作流助手失败。' };
    } catch {
      return { ok: false, stopped: false, code: 'STOP_REQUEST_FAILED', error: '停止请求失败或超时，助手可能仍在运行，请重试。' };
    } finally {
      set((s) => {
        const next = { ...(s.stoppingWfAgents || {}) };
        delete next[agentId];
        return { stoppingWfAgents: next };
      });
    }
  },
  // r317:触发工作流一键断点续跑（同 runId 全界面联动禁用防重复提交）。
  resumeWorkflowRun: async ({ projectHash, sid, runId, cwd, model, permissionMode, effort, clientTurnId }) => {
    if (!projectHash || !sid || !runId) {
      return { ok: false, code: 'WORKFLOW_INVALID_INPUT', error: '缺少工作流断点续跑参数' };
    }
    if (get().resumingWorkflowRuns?.[runId]) {
      return { ok: false, code: 'WORKFLOW_STILL_RUNNING', error: '该工作流正在发起断点续跑' };
    }
    set((s) => ({ resumingWorkflowRuns: { ...(s.resumingWorkflowRuns || {}), [runId]: true } }));
    const releaseNow = () => {
      defaultTurnTracker.unbindResumingRun(runId);
      set((s) => {
        if (!s.resumingWorkflowRuns || !(runId in s.resumingWorkflowRuns)) return s;
        const next = { ...s.resumingWorkflowRuns };
        delete next[runId];
        return { resumingWorkflowRuns: next };
      });
    };
    try {
      const r = await fetch('/api/workflow-run/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectHash,
          sid,
          runId,
          ...(cwd ? { cwd } : {}),
          ...(model ? { model } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(effort ? { effort } : {}),
          ...(clientTurnId ? { clientTurnId } : {}),
        }),
        signal: AbortSignal.timeout(30000),
      });
      const data = await r.json().catch(() => null);
      if (!r.ok || !data?.ok) {
        releaseNow();
        return {
          ok: false,
          status: r.status,
          code: data?.code || 'WORKFLOW_RESUME_FAILED',
          reason: data?.reason || null,
          error: data?.error || '发起工作流断点续跑失败',
        };
      }
      invalidateWorkflowSnapshotCache(runId);
      const turnEpoch = Number.isFinite(data.turnEpoch) && data.turnEpoch >= 1 ? data.turnEpoch : 1;
      defaultTurnTracker.bindResumingRun(runId, { pid: String(data.pid), sid, turnEpoch });
      if (hasSettledTurnEpoch(data.pid, turnEpoch)) {
        releaseNow();
      } else {
        get().ensureTurnStreamAttached(sid, data.pid, turnEpoch);
      }
      return { ok: true, ...data };
    } catch {
      releaseNow();
      return { ok: false, code: 'WORKFLOW_RESUME_FAILED', error: '发起工作流断点续跑请求失败，请重试' };
    }
  },
  // r317:向历史已结束普通子代理复开追问（请求前预置态 + 早到 SSE 不覆写 + turnEpoch 防死锁回滚）。
  sendSubagentFollowup: async ({ parentSessionId, projectHash, toolUseId, agentId, text, cwd, model, permissionMode, effort, clientTurnId }) => {
    const normalizedText = sanitizeUserFollowupText(text);
    if (!parentSessionId || !projectHash || !toolUseId || !agentId || !normalizedText || normalizedText.length > CONTROLLED_PROMPT_MAX_CHARS) {
      return { ok: false, code: 'SUBAGENT_INVALID_INPUT', error: '追问内容为空、超长或缺少必要参数' };
    }
    const prev = get().activeAgents?.[toolUseId];
    const prevStatusBeforeFollowup = prev?.status || 'done';
    const baseHistoryLen = Array.isArray(prev?.historyMessages) ? prev.historyMessages.length : 0;
    const sentAt = Date.now();
    get().upsertAgent(toolUseId, {
      sessionId: parentSessionId,
      status: 'working',
      agentTaskId: agentId,
      taskId: prev?.taskId || agentId,
      prevStatusBeforeFollowup,
      historyFinal: true,
      terminalAuthoritative: false,
      followupPending: true,
      followupStarted: false,
      followupError: null,
      pendingFollowup: { text: normalizedText, sentAt, baseHistoryLen },
    });

    const rollbackImmediate = (errText) => {
      get().upsertAgent(toolUseId, {
        status: prevStatusBeforeFollowup,
        terminalAuthoritative: true,
        followupPending: false,
        followupStarted: null,
        followupPid: null,
        followupTurnEpoch: null,
        prevStatusBeforeFollowup: null,
        pendingFollowup: null,
        followupError: errText || '发送子代理追问失败',
      });
    };

    try {
      const r = await fetch('/api/subagents/followup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parentSessionId,
          projectHash,
          toolUseId,
          agentId,
          text: normalizedText,
          ...(cwd ? { cwd } : {}),
          ...(model ? { model } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(effort ? { effort } : {}),
          ...(clientTurnId ? { clientTurnId } : {}),
        }),
        signal: AbortSignal.timeout(30000),
      });
      const data = await r.json().catch(() => null);
      if (!r.ok || !data?.ok) {
        rollbackImmediate(data?.error || '发送子代理追问失败');
        return {
          ok: false,
          status: r.status,
          code: data?.code || 'SUBAGENT_FOLLOWUP_FAILED',
          error: data?.error || '发送子代理追问失败',
        };
      }
      // 成功：清空草稿，合并写入 followupPid/followupTurnEpoch，绝不覆写早到 SSE 已置 true 的 followupStarted！
      get().clearSubagentDraft(parentSessionId, agentId);
      const cur = get().activeAgents?.[toolUseId];
      const alreadyStarted = cur?.followupStarted === true;
      const turnEpoch = Number.isFinite(data.turnEpoch) ? data.turnEpoch : 1;
      get().upsertAgent(toolUseId, {
        followupPending: false,
        followupStarted: alreadyStarted,
        followupPid: String(data.pid),
        followupTurnEpoch: turnEpoch,
      });
      // 常驻进程极快结束竞态守卫：若 result 已早于 HTTP 响应到达且仍未唤醒，当场触发回滚防死锁！
      if (!alreadyStarted && hasSettledTurnEpoch(data.pid, turnEpoch)) {
        get().settleTurnEpoch(data.pid, turnEpoch, {
          streamClosed: false,
          procExited: defaultTurnTracker.isTurnPidExited(data.pid, turnEpoch),
        });
      } else {
        get().ensureTurnStreamAttached(parentSessionId, data.pid, turnEpoch);
      }
      return { ok: true, ...data };
    } catch {
      rollbackImmediate('发送子代理追问请求失败，请重试');
      return { ok: false, code: 'SUBAGENT_FOLLOWUP_FAILED', error: '发送子代理追问请求失败，请重试' };
    }
  },
  // #9/AZ6 子代理会话窗口:按 tab 记录在主区打开查看的子代理 id(null = 看正常会话)。
  setViewingAgent: (tab, id) => set((s) => {
    const nextViewing = { ...s.viewingAgentByTab, [tab]: id || null };
    if (!id) {
      const pid = s.paneIds?.[tab];
      if (pid && s.subagentSplitPaneIds?.[pid]) {
        const nextSubSplit = { ...s.subagentSplitPaneIds };
        delete nextSubSplit[pid];
        return { viewingAgentByTab: nextViewing, subagentSplitPaneIds: nextSubSplit };
      }
    }
    return { viewingAgentByTab: nextViewing };
  }),

  // ── 条带折叠 · 异常收尾记录(写点多在 App.jsx 的中断/报错动作里,读点在 TurnBubble)──
  // 单槽后写覆盖:同一会话恒 1 条,不需要淘汰/上限。形状见 state 声明处。
  markRoundAbnormal: (sessionId, { end, since, until }) => set((s) => {
    if (!sessionId || (end !== 'aborted' && end !== 'error')) return s;
    // since 是判据**下界**:漏传/不可解析一律**拒写**,绝不兜底成 0 —— `[0, until]` 会把
    // 该会话全部历史轮撑开(公共 action 里埋"灾难默认值"迟早被漏传的写点踩中)。宁可这
    // 一轮不显示异常态,也不翻旧账;留一条痕让漏传在开发期可见(与上面两条静默守卫不同:
    // 那两条是"调用方本意如此",这条是"调用方写错了")。
    const sinceMs = Number(since);
    if (!Number.isFinite(sinceMs)) {
      console.error('[roundStrip] markRoundAbnormal 没有可解析的 since,已拒绝写入', { sessionId, end, since });
      return s;
    }
    // until 缺失兜底成此刻:方向安全(只把窗口收窄到"本轮流开始 → 现在",不越界)。
    const untilMs = Number.isFinite(Number(until)) ? Number(until) : Date.now();
    const rec = { end, since: sinceMs, until: untilMs };
    const prev = s.roundStrip[sessionId];
    if (prev && prev.end === rec.end && prev.since === rec.since && prev.until === rec.until) return s;
    return { roundStrip: { ...s.roundStrip, [sessionId]: rec } };
  }),
  clearRoundAbnormal: (sessionId) => set((s) => {
    if (!sessionId || !s.roundStrip[sessionId]) return s;
    const next = { ...s.roundStrip };
    delete next[sessionId];
    return { roundStrip: next };
  }),

  // ── Message queue helpers (#3) ──────────────────────────────
  enqueueMessage: (sessionKey, msg) => {
    // r196:runId = 本次运行(后台排空只发本次运行排进来的)
    const queued = { ...msg, queueId: msg?.queueId || createQueueId('queue'), runId: RUN_ID };
    let persisted = false;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      const nextQueue = { ...s.messageQueue, [sessionKey]: [...list, queued] };
      // 先写并回读核验，再提交内存态。quota/禁写时返回 null，调用方不得切 pane、
      // 清附件或降级成纯文本；此前 subscriber 事后静默 catch 会伪装“已入队”。
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      persisted = true;
      return { messageQueue: nextQueue };
    });
    return persisted ? queued : null;
  },
  // r223:旧 ⚡ 的未定态(prepareSteer → settleSteer accepted / ambiguous / explicit-reject)与回合收尾对账
  // (reconcileSteerQueue)已删(PLAN 1.4 第 2 条),只剩「保留不发」:resolved 终态,必须清 attemptWasAmbiguous
  // (isSteerBarrier 也认它)。
  settleSteer: (sessionKey, queueId, outcome) => set((s) => {
    if (outcome !== 'kept') return s;
    const list = s.messageQueue[sessionKey] || [];
    const index = list.findIndex((item) => item?.queueId === queueId);
    if (index < 0) return s;
    const nextItem = { ...list[index], steerState: 'kept', attemptWasAmbiguous: false };
    const nextQueue = { ...s.messageQueue, [sessionKey]: list.map((item, i) => (i === index ? nextItem : item)) };
    if (!persistQueueSnapshot(nextQueue, true)) return s;
    return { messageQueue: nextQueue };
  }),
  beginQueueClaim: (sessionKey, queueId, targetPaneId) => {
    const claimId = createQueueId('claim');
    let claimed = false;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      const index = list.findIndex((item) => item?.queueId === queueId && item.steerState === 'needs-review');
      const paneHasDraft = Object.values(s.messageQueue).some((items) => Array.isArray(items)
        && items.some((item) => item?.claimDraft?.targetPaneId === targetPaneId));
      if (index < 0 || !targetPaneId || paneHasDraft) return s;
      const nextItem = { ...list[index], steerState: 'claiming', claimId, targetPaneId };
      const nextQueue = { ...s.messageQueue, [sessionKey]: list.map((item, i) => (i === index ? nextItem : item)) };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      claimed = true;
      return { messageQueue: nextQueue };
    });
    return claimed ? claimId : null;
  },
  writePendingClaimDraft: (sessionKey, queueId, claimId, targetPaneId) => {
    let written = false;
    set((s) => {
      const item = (s.messageQueue[sessionKey] || []).find((entry) => entry?.queueId === queueId
        && entry.steerState === 'claiming' && entry.claimId === claimId && entry.targetPaneId === targetPaneId);
      if (!item) return s;
      const attachments = Array.isArray(item.opts?.meta?.attachments) ? item.opts.meta.attachments : [];
      const claimDraft = {
        sessionKey,
        sourceQueueId: queueId,
        claimId,
        targetPaneId,
        text: attachments.length ? (item.opts?.meta?.displayText || '') : item.text,
        queueText: item.text,
        // ②孤儿回收要能还原 steerId:finalize 的 draftSlot 会丢掉原条目全部字段,
        // 复位后仍靠它做 UUID 落盘对账(其实已送达的条目自动清掉)。
        steerId: item.steerId || null,
        attachments,
        sendable: false,
      };
      const nextQueue = {
        ...s.messageQueue,
        [sessionKey]: (s.messageQueue[sessionKey] || []).map((entry) => (
          entry === item ? { ...entry, claimDraft } : entry
        )),
      };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      written = true;
      return { messageQueue: nextQueue };
    });
    return written;
  },
  finalizeQueueClaim: (sessionKey, queueId, claimId, targetPaneId) => {
    let finalized = false;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      const item = list.find((entry) => entry?.queueId === queueId && entry.steerState === 'claiming'
        && entry.claimId === claimId && entry.targetPaneId === targetPaneId);
      const draft = item?.claimDraft;
      if (!item || !draft || draft.sendable || draft.sessionKey !== sessionKey
        || draft.sourceQueueId !== queueId || draft.claimId !== claimId || draft.queueText !== item.text) return s;
      const draftSlot = {
        text: '',
        queuedAt: item.queuedAt,
        hidden: true,
        queueId: createQueueId('claim-draft'),
        claimDraft: { ...draft, sendable: true },
      };
      const nextQueue = { ...s.messageQueue, [sessionKey]: list.map((entry) => (entry === item ? draftSlot : entry)) };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      finalized = true;
      return { messageQueue: nextQueue };
    });
    return finalized;
  },
  rollbackQueueClaim: (sessionKey, queueId, claimId, targetPaneId) => set((s) => {
    const list = s.messageQueue[sessionKey] || [];
    const nextList = list.map((item) => {
      if (item?.queueId !== queueId || item.claimId !== claimId || item.targetPaneId !== targetPaneId) return item;
      const { claimId: _claimId, targetPaneId: _targetPaneId, claimDraft: _claimDraft, ...rest } = item;
      void _claimId; void _targetPaneId; void _claimDraft;
      return { ...rest, steerState: 'needs-review', attemptWasAmbiguous: true };
    });
    const nextQueue = { ...s.messageQueue, [sessionKey]: nextList };
    if (!persistQueueSnapshot(nextQueue, true)) return s;
    return { messageQueue: nextQueue };
  }),
  updateClaimDraft: (targetPaneId, claimId, patch) => {
    let saved = false;
    set((s) => {
      let found = false;
      const persistedPatch = Array.isArray(patch?.attachments)
        ? { ...patch, attachments: attachmentMetaForPersistence({ attachments: patch.attachments }).attachments }
        : patch;
      const mapQueue = (p) => Object.fromEntries(Object.entries(s.messageQueue).map(([key, list]) => [key, list.map((item) => {
        const cur = item?.claimDraft;
        if (!cur?.sendable || cur.targetPaneId !== targetPaneId || cur.claimId !== claimId) return item;
        found = true;
        return { ...item, claimDraft: { ...cur, ...p } };
      })]));
      const nextQueue = mapQueue(patch);
      const persistedQueue = persistedPatch === patch ? nextQueue : mapQueue(persistedPatch);
      if (!found || !persistQueueSnapshot(persistedQueue, true)) return s;
      saved = true;
      return { messageQueue: nextQueue };
    });
    return saved;
  },
  // ②孤儿回收:claim 槽的 targetPaneId 已不在当前 paneIds(关窗格/单窗格换新 id)时,
  // 该槽永远无人认领 —— hidden 空文本槽既不可见也不可删,还永久阻塞 drain。复位为
  // 可见 needs-review 原条目(①的出口接手)。closePane 两个分支收尾时调用。
  reclaimOrphanClaimDrafts: () => set((s) => {
    const valid = new Set(Array.isArray(s.paneIds) ? s.paneIds : []);
    let changed = false;
    const nextQueue = Object.fromEntries(Object.entries(s.messageQueue).map(([key, list]) => [
      key,
      (Array.isArray(list) ? list : []).map((item) => {
        const pane = item?.claimDraft?.targetPaneId ?? item?.targetPaneId;
        if ((!item?.claimDraft && item?.steerState !== 'claiming') || valid.has(pane)) return item;
        changed = true;
        return reclaimClaimItem(item);
      }),
    ]));
    if (!changed || !persistQueueSnapshot(nextQueue, true)) return s;
    return { messageQueue: nextQueue };
  }),
  clearClaimDraft: (targetPaneId, claimId) => set((s) => {
    let found = false;
    const nextQueue = Object.fromEntries(Object.entries(s.messageQueue).map(([key, list]) => [key, list.filter((item) => {
      const matches = item?.claimDraft?.targetPaneId === targetPaneId && item.claimDraft.claimId === claimId;
      if (matches) found = true;
      return !matches;
    })]));
    if (!found || !persistQueueSnapshot(nextQueue, true)) return s;
    return { messageQueue: nextQueue };
  }),
  // r26-B2:显式放弃取回(清空输入框 / 切到别的会话)→ 把 hidden 占位槽还原为可见
  // needs-review 条目,解死锁(占位槽沉到队首恒不可 drain,且 claimDraft 槽拒删,
  // 没有这条路径队列永久卡死)。与孤儿回收的差别:这里是用户【主动放弃编辑】,
  // 还原文本恒取 queueText 原文(discardEdits),编辑文本随清空动作一并放弃。
  releaseClaimDraft: (targetPaneId, claimId) => set((s) => {
    let found = false;
    const nextQueue = Object.fromEntries(Object.entries(s.messageQueue).map(([key, list]) => [
      key,
      (Array.isArray(list) ? list : []).map((item) => {
        const cd = item?.claimDraft;
        if (!cd?.sendable || cd.targetPaneId !== targetPaneId || cd.claimId !== claimId) return item;
        found = true;
        return reclaimClaimItem(item, { discardEdits: true });
      }),
    ]));
    if (!found || !persistQueueSnapshot(nextQueue, true)) return s;
    return { messageQueue: nextQueue };
  }),
  // r151q 第 9 项:发出去被服务端回 409 CHAT_SESSION_BUSY(会话正被跨会话回合占着)的消息放回【发送时那个会话】队列的最前面,
  // 与其它排队消息一样先落盘核验再提交内存态;busyRetryAt 之前不排空(见 utils/steerQueue.js firstDrainableIndex)。
  // afterBusy:排在队首那一串同样被退回、等着重发的条目(带 busyRetryAt)之后 —— 新发的消息不越过先被退回的;
  // 不给(出队重试又被退回的那条)= 放回最前。返回入队的条目;存不进(配额满 / 禁写)返回 null,调用方不得当成已排队。
  requeueMessageFront: (sessionKey, msg, { afterBusy = false } = {}) => {
    // r196:放回的一律记成本次运行(被退回的是本次运行发过的)
    const queued = { ...msg, queueId: msg?.queueId || createQueueId('queue'), runId: RUN_ID };
    let persisted = false;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      let at = 0;
      if (afterBusy) while (at < list.length && list[at]?.busyRetryAt) at += 1;
      // r223:放回的是本地待发条目,排在已交付条目之后(命令行先处理它手上的,orderQueue)。
      const nextQueue = { ...s.messageQueue, [sessionKey]: orderQueue([...list.slice(0, at), queued, ...list.slice(at)]) };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      persisted = true;
      return { messageQueue: nextQueue };
    });
    return persisted ? queued : null;
  },
  shiftMessage: (sessionKey) => {
    // 原子 pop(#7):取 head 与写回 rest 必须在同一次 setState 里 —— 先 getState 再
    // setState 的两步写法下,并发调用方(流收尾 drain / ⚡引导)会各读到同一个 head,
    // 同一条排队消息被发出两遍。
    // 设计乙:跳过【已注入(steer)】的条目 —— 它已经送达 CLI 在等这一回合读,drain 再发
    // 一次就是双发。两个调用方(流收尾 drain / poll drain)都是排空,故判据放在这里一处
    // 生效(见 utils/steerQueue.js 的 firstDrainableIndex)。
    let head = null;
    useStore.setState((s) => {
      const list = s.messageQueue[sessionKey] || [];
      const i = firstDrainableIndex(list);
      if (i < 0) return s;
      head = list[i];
      return { messageQueue: { ...s.messageQueue, [sessionKey]: [...list.slice(0, i), ...list.slice(i + 1)] } };
    });
    return head;
  },
  // 队列整体替换。调用方负责用纯函数算好新数组。
  replaceQueue: (sessionKey, list) => set((s) => (
    { messageQueue: { ...s.messageQueue, [sessionKey]: Array.isArray(list) ? list : [] } }
  )),
  clearQueue: (sessionKey) => set((s) => {
    const next = { ...s.messageQueue };
    delete next[sessionKey];
    return { messageQueue: next };
  }),
  removeFromQueue: (sessionKey, index) => set((s) => {
    const list = s.messageQueue[sessionKey] || [];
    if (index < 0 || index >= list.length || list[index]?.claimDraft) return s;
    if (isDelivered(list[index])) return s; // r223:已交付条目只在撤回确认后由 removeFromQueueById(…, { withdrawn:true }) 删
    // ①needs-review 必须有删除逃生口（取回失败/附件丢失时这是唯一出路）；'kept' 本就非
    // barrier。仍拒删在途确认态（unknown/accepted/claiming）——那些是"结果未定"，删了会
    // 与对账竞态。确认弹窗在 ChatInput（store 不能 import confirmDialog，JSX 模块）。
    if (isSteerBarrier(list[index]) && list[index].steerState !== 'needs-review') return s;
    const next = [...list.slice(0, index), ...list.slice(index + 1)];
    return { messageQueue: { ...s.messageQueue, [sessionKey]: next } };
  }),
  // r196(F2):按条目自身的 queueId 删除,返回删没删(先落盘核验再提交)。渲染时的下标在排空弹走队首、后台排空标记 / 移除
  // 之后会指错条目,编辑 / 删除一律改走这里。拒删规则与 removeFromQueue 相同(取回中的、在途未定的不删;needs-review 可删)。
  // expectBgSending:后台排空移除自己在途的那条 —— 只删 'bg-sending' 的条目,别的状态一律不删。
  // r223:已交付条目(带 delivery)一律拒删,只在撤回确认后带 { withdrawn:true } 删(接口 3.9.4;本地副本只在 started、completed、
  // processed、撤回确认四种结论下删)。
  removeFromQueueById: (sessionKey, queueId, { expectBgSending = false, withdrawn = false } = {}) => {
    let removed = false;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      const index = queueId ? list.findIndex((item) => item?.queueId === queueId) : -1;
      if (index < 0 || list[index]?.claimDraft) return s;
      const item = list[index];
      if (isDelivered(item) && !withdrawn) return s;
      if (expectBgSending ? item.steerState !== 'bg-sending'
        : (isSteerBarrier(item) && item.steerState !== 'needs-review')) return s;
      const nextQueue = { ...s.messageQueue, [sessionKey]: [...list.slice(0, index), ...list.slice(index + 1)] };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      removed = true;
      return { messageQueue: nextQueue };
    });
    return removed;
  },
  // r217(接口 3.2):回退并入气泡成功后,按并入编号去掉这条并入条目(它已撤回或被丢弃,接下来按模式重发或回填)——
  // 不论此刻是「已并入」还是已被对账翻成待复核。正被认领(claimDraft)、后台排空在途的不动。返回去掉没有。
  dropRolledBackSteer: (sessionKey, steerId) => {
    const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
    const want = norm(steerId);
    if (!want) return false;
    let removed = false;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      // r223:并入气泡改由已交付的 steering 条目画,并入编号是它的交付编号(当前编号或还没确认撤回的旧编号)。
      // 停回合撤回排队(回退带 cancelQueued)发出的 cancelled 推送可能先到、已把这条转回本地待发:按它交过的编号(formerDeliveryUuids)
      // 同样认出、同样丢掉,免得回退重发或回填之后它又被排空 / 交付器发一遍。只认本地待发的(再次交付过的不在这里移除)。
      const index = list.findIndex((item) => (norm(item?.steerId) === want)
        || (isDelivered(item) && (norm(item.delivery.uuid) === want
          || (Array.isArray(item.delivery.prev) && item.delivery.prev.some((u) => norm(u) === want))))
        || (!isDelivered(item) && Array.isArray(item?.formerDeliveryUuids)
          && item.formerDeliveryUuids.some((u) => norm(u) === want)));
      if (index < 0 || list[index].claimDraft || list[index].steerState === 'bg-sending') return s;
      const nextQueue = { ...s.messageQueue, [sessionKey]: [...list.slice(0, index), ...list.slice(index + 1)] };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      removed = true;
      return { messageQueue: nextQueue };
    });
    return removed;
  },
  // r361a (P0-ROLLBACK-01 / B05): 回退提交成功后、释放 rollbackBusyRef 前的受截断后续排队清理。
  // - 子路径 A（目标重试窗内落盘，!absentTarget）：服务端步骤 6c 已撤回在途排队，前端仅清残留本地副本；
  // - 子路径 B（absentTarget === true）：服务端 settleAbsent 仅撤目标自身，前端按两态分流：
  //   ① 已交付后续项经 POST /api/chat/queue/withdraw 分批补撤（cancelled/beforeHandoff 移除，started 保留对账，unknown/错转 reconcile）；
  //   ② 尚在本地待发的受截断后续项直接移除（不误删 kept、认领中、后台在途或目标之前的条目）。
  cleanupRolledBackTailQueue: async (sessionKey, {
    anchorUuid = '',
    tailUuids = [],
    absentTarget = false,
    sessionId = null,
    anchorTs = 0,
  } = {}) => {
    if (!sessionKey) return;
    const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
    const anchorLow = norm(anchorUuid);
    const tailSet = new Set((Array.isArray(tailUuids) ? tailUuids : []).map(norm).filter((u) => u && u !== anchorLow));
    const itemHasAnyUuid = (item, set) => {
      if (!item || !set.size) return false;
      if (set.has(norm(item.steerId))) return true;
      if (isDelivered(item)) {
        if (set.has(norm(item.delivery.uuid))) return true;
        if (Array.isArray(item.delivery.prev) && item.delivery.prev.some((u) => set.has(norm(u)))) return true;
      } else if (Array.isArray(item.formerDeliveryUuids) && item.formerDeliveryUuids.some((u) => set.has(norm(u)))) {
        return true;
      }
      return false;
    };
    if (!absentTarget) {
      for (const u of tailSet) get().dropRolledBackSteer(sessionKey, u);
      return;
    }
    const snap = get().messageQueue[sessionKey] || [];
    if (!snap.length) return;
    const anchorSet = anchorLow ? new Set([anchorLow]) : new Set();
    const anchorIdx = anchorLow ? snap.findIndex((it) => itemHasAnyUuid(it, anchorSet)) : -1;
    // 注意：当服务端 settleAbsent 撤回目标并广播 cancelled 后，orderQueue 会将已取消的本地目标排到
    // 仍处于 delivered 态的后方排队项之后，因此不可单纯依赖数组下标 i > anchorIdx，而应以入队时刻 queuedAt 为主判据。
    const anchorItem = anchorIdx >= 0 ? snap[anchorIdx] : null;
    const queueGroupOf = (it) => (isDelivered(it) ? (it.delivery.mode === 'now' ? 'now' : 'later') : 'local');
    const anchorGroup = anchorItem ? queueGroupOf(anchorItem) : null;
    const hasAnchorQueuedAt = Number.isFinite(anchorItem?.queuedAt) && anchorItem.queuedAt > 0;
    const refTs = hasAnchorQueuedAt
      ? anchorItem.queuedAt
      : (anchorTs > 0 ? anchorTs : 0);
    const deliveredTargets = [];
    const localRemoveIds = new Set();
    for (let i = 0; i < snap.length; i += 1) {
      const it = snap[i];
      if (!it || it.claimDraft || it.steerState === 'bg-sending' || it.steerState === 'kept') continue;
      if (anchorIdx >= 0 && i === anchorIdx) continue;
      if (anchorLow && itemHasAnyUuid(it, anchorSet)) continue;
      // 同源 anchorItem.queuedAt 与双方有效时间戳存在时按时间严格保序；同毫秒及缺 queuedAt 的下标保序严格限定在同一分组
      // (orderQueue: [...now, ...later, ...local])，绝不跨组误伤前序；无时间戳离队(anchorIdx < 0 && refTs <= 0)绝不全清队列。
      const sameGroup = anchorGroup !== null && queueGroupOf(it) === anchorGroup;
      const hasItemQueuedAt = Number.isFinite(it.queuedAt) && it.queuedAt > 0;
      let inTailByOrder = false;
      if (refTs > 0 && hasItemQueuedAt) {
        inTailByOrder = hasAnchorQueuedAt
          ? (it.queuedAt > refTs || (it.queuedAt === refTs && sameGroup && anchorIdx >= 0 && i > anchorIdx))
          : it.queuedAt >= refTs;
      } else if (sameGroup && anchorIdx >= 0) {
        inTailByOrder = i > anchorIdx;
      }
      const inTail = itemHasAnyUuid(it, tailSet) || inTailByOrder;
      if (!inTail) continue;
      if (isDelivered(it)) {
        deliveredTargets.push(it);
      } else {
        localRemoveIds.add(it.queueId);
      }
    }
    const removeDeliveredIds = new Set();
    const reconcileDeliveredIds = new Set();
    if (deliveredTargets.length > 0 && sessionId) {
      const validUuids = [];
      const seenUuid = new Set();
      const withdrawGuardIds = new Set();
      for (const it of deliveredTargets) {
        for (const rawU of deliveryUuids(it)) {
          if (typeof rawU === 'string' && rawU) withdrawGuardIds.add(rawU);
          const low = norm(rawU);
          if (low) withdrawGuardIds.add(low);
          if (isMsgUuid(low) && !seenUuid.has(low)) {
            seenUuid.add(low);
            validUuids.push(low);
          }
        }
      }
      const removedUuids = new Set();
      const startedUuids = new Set();
      const unknownUuids = new Set();
      const addedGuardIds = [];
      for (const id of withdrawGuardIds) {
        if (!pageWithdrawing.has(id)) {
          pageWithdrawing.add(id);
          addedGuardIds.push(id);
        }
      }
      try {
        for (let i = 0; i < validUuids.length; i += QUEUE_UUIDS_MAX) {
          const batch = validUuids.slice(i, i + QUEUE_UUIDS_MAX);
          const res = await requestWithdraw({ sessionId, uuids: batch });
          const body = withdrawResultOf(res);
          if (!body) {
            for (const u of batch) unknownUuids.add(u);
            continue;
          }
          for (const u of (Array.isArray(body.beforeHandoff) ? body.beforeHandoff : [])) removedUuids.add(norm(u));
          for (const u of (Array.isArray(body.cancelled) ? body.cancelled : [])) removedUuids.add(norm(u));
          for (const u of (Array.isArray(body.started) ? body.started : [])) startedUuids.add(norm(u));
          for (const u of (Array.isArray(body.unknown) ? body.unknown : [])) unknownUuids.add(norm(u));
        }
      } finally {
        for (const id of addedGuardIds) pageWithdrawing.delete(id);
      }
      for (const it of deliveredTargets) {
        const uuids = deliveryUuids(it).map(norm).filter(isMsgUuid);
        if (!uuids.length) {
          reconcileDeliveredIds.add(it.queueId);
          continue;
        }
        if (uuids.some((u) => startedUuids.has(u))) continue; // started: 交由历史刷新对账，不硬删
        if (uuids.some((u) => unknownUuids.has(u)) || !uuids.every((u) => removedUuids.has(u))) {
          reconcileDeliveredIds.add(it.queueId);
        } else {
          removeDeliveredIds.add(it.queueId);
        }
      }
    } else if (deliveredTargets.length > 0) {
      for (const it of deliveredTargets) reconcileDeliveredIds.add(it.queueId);
    }
    if (!localRemoveIds.size && !removeDeliveredIds.size && !reconcileDeliveredIds.size) return;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      let changed = false;
      const nextList = [];
      for (const it of list) {
        if (!it || it.claimDraft || it.steerState === 'bg-sending' || it.steerState === 'kept') { nextList.push(it); continue; }
        if (!isDelivered(it) && localRemoveIds.has(it.queueId)) { changed = true; continue; }
        // 即使在途期间被 WS 抢跑降级为 !isDelivered，已确认撤回的条目仍须彻底移除，防止释锁后排空重发。
        if (removeDeliveredIds.has(it.queueId)) { changed = true; continue; }
        if (isDelivered(it) && reconcileDeliveredIds.has(it.queueId)) {
          if (it.delivery.state !== 'reconcile') {
            changed = true;
            nextList.push({ ...it, delivery: { ...it.delivery, state: 'reconcile' } });
            continue;
          }
        }
        nextList.push(it);
      }
      if (!changed) return s;
      const nextQueue = { ...s.messageQueue, [sessionKey]: nextList };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      return { messageQueue: nextQueue };
    });
  },
  // r196:给刚入队的条目补写入队快照 owner(按 queueId,先落盘核验;返回写没写成)。窗格入队那句的写法被源码守卫锁着,
  // 快照在同一个同步段里另写一次。
  setQueueItemOwner: (sessionKey, queueId, owner) => {
    let ok = false;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      const index = queueId && owner ? list.findIndex((item) => item?.queueId === queueId) : -1;
      if (index < 0) return s;
      const nextQueue = { ...s.messageQueue, [sessionKey]: list.map((it, i) => (i === index ? { ...it, owner } : it)) };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      ok = true;
      return { messageQueue: nextQueue };
    });
    return ok;
  },
  // r196:后台排空选中队首。只标「此刻可排空的队首」(与窗格排空同一判据 firstDrainableIndex,同一次 setState 里判与改,
  // 与 shiftMessage 互斥);隐藏项、不是本次运行排的不标。先落盘核验,写不进返回 null(这一拍放弃)。返回标好的条目。
  markBgSending: (sessionKey, queueId, { bgTurnId, bgStartedAt } = {}) => {
    let marked = null;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      const index = queueId ? list.findIndex((item) => item?.queueId === queueId) : -1;
      if (index < 0 || index !== firstDrainableIndex(list)) return s;
      const item = list[index];
      if (item.hidden || item.runId !== RUN_ID) return s;
      const next = { ...item, steerState: 'bg-sending', bgTurnId, bgStartedAt };
      const nextQueue = { ...s.messageQueue, [sessionKey]: list.map((it, i) => (i === index ? next : it)) };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      marked = next;
      return { messageQueue: nextQueue };
    });
    return marked;
  },
  // r196:后台排空的结果写回在途条目(按 queueId;找不到或已不是 'bg-sending' → 什么也不做,返回 false)。先落盘核验。
  //   { kind: 'accepted', pid, startTimedOut }:服务端收下(200)或初始化超时(504 带 pid)→ 记 bgAcceptedPid(504 另记
  //     bgStartTimedOut),条目保持 'bg-sending',等确认 / 等这一轮终态后由 removeFromQueueById(…, { expectBgSending:true }) 移除;
  //   { kind: 'release' }:确定没被收下(如 409 会话忙)→ 退回普通排队态;
  //   { kind: 'review', code, detail }:转复核(needs-review + holdReason {code, detail, at}),不再自动发出。
  settleBgSend: (sessionKey, queueId, outcome = {}) => {
    let settled = false;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      const index = queueId ? list.findIndex((item) => item?.queueId === queueId) : -1;
      if (index < 0 || list[index].steerState !== 'bg-sending') return s;
      const current = list[index];
      let nextItem = null;
      if (outcome.kind === 'accepted' && outcome.pid != null && outcome.pid !== '') {
        nextItem = { ...current, bgAcceptedPid: String(outcome.pid) };
        if (outcome.startTimedOut) nextItem.bgStartTimedOut = true;
      } else if (outcome.kind === 'release') {
        const { steerState, ...rest } = withoutBgSendFields(current);
        void steerState;
        nextItem = rest;
      } else if (outcome.kind === 'review' && outcome.code) {
        nextItem = {
          ...withoutBgSendFields(current),
          steerState: 'needs-review',
          attemptWasAmbiguous: true,
          holdReason: { code: String(outcome.code), ...(outcome.detail ? { detail: String(outcome.detail) } : {}), at: Date.now() },
        };
      }
      if (!nextItem) return s;
      const nextQueue = { ...s.messageQueue, [sessionKey]: list.map((it, i) => (i === index ? nextItem : it)) };
      if (!persistQueueSnapshot(nextQueue, true)) return s;
      settled = true;
      return { messageQueue: nextQueue };
    });
    return settled;
  },
  // ── r223:命令行自带消息队列(接口 3.9)。请求与纯决策在 utils/nativeQueue.js,状态改写都在这里 ─────────────────────
  // 会话标记:排队回合在跑(收到 started 且 kind:'turn',或 POST /api/chat 回 409 queued-turn-running);回合中切过设置。
  markQueuedTurnRunning: (sessionId) => set((s) => (sessionId && !s.queuedTurnRunning[sessionId]
    ? { queuedTurnRunning: { ...s.queuedTurnRunning, [sessionId]: true } } : s)),
  // 回合中在顶栏切模型 / 思考强度(接口 3.9.9):记标记,并撤回这个会话全部 queued 条目(steering 属于当前这一轮,不动);
  // 撤回结果按「切设置撤回」:撤回成功 → 本地待发,已开始 → 移除,其余 → reconcile。返回各条的撤回结果。
  markSettingsChangedMidTurn: (sessionId) => {
    if (!sessionId) return Promise.resolve([]);
    set((s) => (s.settingsChangedMidTurn[sessionId] ? s : { settingsChangedMidTurn: { ...s.settingsChangedMidTurn, [sessionId]: true } }));
    const ids = (get().messageQueue[sessionId] || []).filter((it) => isDelivered(it) && it.delivery.state === 'queued').map((it) => it.queueId);
    return Promise.all(ids.map((queueId) => get().withdrawDelivered(sessionId, queueId, { purpose: 'settings' })));
  },
  // 这一轮结束(窗格看到流结束、或后台进程消失)时一起清两个标记。
  clearTurnFlags: (sessionId) => set((s) => {
    if (!sessionId || (!s.queuedTurnRunning[sessionId] && !s.settingsChangedMidTurn[sessionId])) return s;
    const queuedTurnRunning = { ...s.queuedTurnRunning };
    const settingsChangedMidTurn = { ...s.settingsChangedMidTurn };
    delete queuedTurnRunning[sessionId];
    delete settingsChangedMidTurn[sessionId];
    return { queuedTurnRunning, settingsChangedMidTurn };
  }),
  isPageWithdrawing: (uuid) => pageWithdrawing.has(uuid),
  // 比对并改写(接口 3.9.10):只在条目仍在、delivery.uuid === expect.uuid、state === expect.state 时改写。change:{ remove:true } 移除;
  // 否则 delivery(null = 去掉,转本地待发或人工复核,并记下交过的编号;对象 = 合并进当前 delivery)与 fields(并进条目,值为 undefined 的删掉)。推送已先改了
  // 状态(编号相同、状态不同)时只在给了 change.pid 时补记 pid。改写后按 orderQueue 排序、先落盘核验。返回 'applied' | 'pid-only' | 'stale'。
  setQueueDelivery: (sessionKey, queueId, expect, change = {}) => {
    let result = 'stale';
    const ok = patchQueueItem(sessionKey, queueId, (item) => {
      if (!isDelivered(item) || item.delivery.uuid !== expect?.uuid) return undefined;
      if (item.delivery.state !== expect.state) {
        if (change.pid == null || change.pid === '' || item.delivery.pid === String(change.pid)) return undefined;
        result = 'pid-only';
        return { ...item, delivery: { ...item.delivery, pid: String(change.pid) } };
      }
      result = 'applied';
      if (change.remove) return null;
      const next = withFields(item, change.fields);
      if (change.delivery === null) {
        // 去掉 delivery、条目仍留在队列里的转移都经过这里,一律记下交过的编号(回退并入气泡时 dropRolledBackSteer 认条目用)。
        delete next.delivery;
        next.formerDeliveryUuids = formerUuidsOnLocal(item);
      } else if (change.delivery) next.delivery = { ...item.delivery, ...change.delivery };
      return next;
    });
    return ok ? result : 'stale';
  },
  // 推送 queue-lifecycle(接口 3.9.5,全部会话):按 sessionId 与编号(当前编号或 prev 里)找条目,一次写入改完;找不到忽略。
  // 返回 { matched, action, refetch }:refetch = 排队消息新开了一轮(started 且 kind:'turn'),窗格据此重拉历史。
  applyQueueLifecycle: (event) => {
    const out = { matched: false, action: 'ignored', refetch: false };
    const { sessionId, uuid, state } = event || {};
    if (!sessionId || typeof uuid !== 'string' || !uuid) return out;
    set((s) => {
      const list = s.messageQueue[sessionId] || [];
      const index = list.findIndex((it) => isDelivered(it)
        && (it.delivery.uuid === uuid || (Array.isArray(it.delivery.prev) && it.delivery.prev.includes(uuid))));
      if (index < 0) return s;
      out.matched = true;
      const item = list[index];
      const isCurrent = item.delivery.uuid === uuid;
      let next;
      let flags = null;
      if (state === 'queued') {
        if (!isCurrent || item.delivery.state !== 'sending') return s;
        next = { ...item, delivery: { ...item.delivery, state: item.delivery.mode === 'now' ? 'steering' : 'queued' } };
        out.action = 'queued';
      } else if (state === 'started' || state === 'completed') {
        next = null;
        out.action = 'removed';
        if (state === 'started' && event.kind === 'turn') {
          flags = { queuedTurnRunning: { ...s.queuedTurnRunning, [sessionId]: true } };
          out.refetch = true;
        }
      } else if (state === 'cancelled') {
        if (pageWithdrawing.has(uuid)) return s; // 本页面发起的撤回:由撤回接口的应答处理
        if (!isCurrent) {
          next = { ...item, delivery: { ...item.delivery, prev: item.delivery.prev.filter((id) => id !== uuid) } };
          out.action = 'prev-dropped';
        } else if (event.closing === true) {
          next = { ...item, delivery: { ...item.delivery, state: 'reconcile' } }; // 后端正在退出,孤儿命令行可能还在跑
          out.action = 'reconcile';
        } else {
          // 被动取消(如回退清掉排队)→ 本地待发,交付器换新编号再交。记下交过的编号(最多 FORMER_DELIVERY_MAX 个):回退并入气泡时
          // 这条推送可能先于回退收尾到达,dropRolledBackSteer 靠它按并入编号认出这条。
          next = { ...item, formerDeliveryUuids: formerUuidsOnLocal(item) };
          delete next.delivery;
          out.action = 'local';
        }
      } else {
        return s;
      }
      const patch = commitQueueList(s, sessionId, replaceQueueItem(list, index, next));
      if (!patch) out.action = 'write-failed';
      if (!patch && !flags) return s;
      return { ...(patch || {}), ...(flags || {}) };
    });
    return out;
  },
  // 交付器(接口 3.9.2;窗格与后台排空共用):有真会话编号;页面认为有在跑的回合(ctx.turnActive,可为函数,或本会话「排队回合
  // 在跑」);不是回退进行中(ctx.rollbackBusy);没有「回合中切过设置」;按 firstDeliverableIndex 一次交一条(3.1),应答之后再看
  // 下一条。遇带 fromReconcile 的本地待发条目先停下(回合中不再核;会话空闲后由排空在发出前按 3.9.7 再核,主会话裁定②)。ctx.onDelivered(item, { uuid, body }) 在 200 后调(窗格补附件旁存、图片提示)。
  // 返回 { delivered, stop, code? }:stop 'local' 且 code 'no-active-turn' 时会话已空闲,调用方按现有排空检查一次;stop 'unsupported'
  // = 这个会话的进程回过 native-queue-unsupported、进程没换(ctx.pid),条目留本地待发。
  deliverQueued: async (sessionId, ctx = {}) => {
    const live = (v) => (typeof v === 'function' ? !!v() : v === true);
    // ctx.pid(可为函数):调用方眼中这个会话此刻在跑的进程号(窗格:流或后台进程;后台排空:刚受理队首的进程);不知道时不给。
    const pidNow = () => { const v = typeof ctx.pid === 'function' ? ctx.pid() : ctx.pid; return v != null && v !== '' ? String(v) : null; };
    let delivered = 0;
    if (!sessionId || isDraftQueueKey(sessionId)) return { delivered, stop: 'no-session' };
    for (let round = 0; round < 256; round += 1) {
      const s = get();
      if (!(live(ctx.turnActive) || s.queuedTurnRunning[sessionId])) return { delivered, stop: 'no-turn' };
      if (live(ctx.rollbackBusy)) return { delivered, stop: 'rollback' };
      if (s.settingsChangedMidTurn[sessionId]) return { delivered, stop: 'settings' };
      const list = s.messageQueue[sessionId] || [];
      const index = firstDeliverableIndex(list);
      if (index < 0) return { delivered, stop: 'none' };
      if (list[index].fromReconcile) return { delivered, stop: 'recheck-wait' };
      // 第二批第 24 条:这个会话的进程回过 native-queue-unsupported → 对同一个进程不再交付(条目留本地待发,这一轮结束后由排空各发
      // 一轮);调用方给出的进程号换了才忘掉记录再试。不知道当前进程号时按没换处理,不在同一回合里对旧版命令行反复重投。
      const unsupportedPid = s.nativeQueueUnsupportedPid[sessionId];
      if (unsupportedPid) {
        const current = pidNow();
        if (!current || current === unsupportedPid) return { delivered, stop: 'unsupported' };
        set((state) => {
          const nativeQueueUnsupportedPid = { ...state.nativeQueueUnsupportedPid };
          delete nativeQueueUnsupportedPid[sessionId];
          return { nativeQueueUnsupportedPid };
        });
      }
      const claimed = claimDelivery(sessionId, list[index].queueId, 'later', (l, i) => firstDeliverableIndex(l) === i);
      if (!claimed) return { delivered, stop: 'busy' };
      const uuid = claimed.delivery.uuid;
      const effort = get().getEffortFor(sessionId);
      // r364: 排队交付发前同步标脏内存历史缓存，防止切走切回误命中 304
      get().markSessionHistoryDirty?.(sessionId);
      const res = await requestDeliver({ sessionId, uuid, content: claimed.text, ...(effort ? { effort } : {}) });
      const decision = decideAfterDeliver(res);
      const expect = { uuid, state: 'sending' };
      if (decision === 'queued') {
        get().setQueueDelivery(sessionId, claimed.queueId, expect, { delivery: { state: 'queued', pid: pidOf(res) }, pid: pidOf(res) });
        delivered += 1;
        try { ctx.onDelivered?.(claimed, { uuid, body: res.body }); } catch {}
        // 3.9.9:应答回来时已切过设置 → 立即按「切设置撤回」撤回它。
        if (get().settingsChangedMidTurn[sessionId]) {
          await get().withdrawDelivered(sessionId, claimed.queueId, { purpose: 'settings' });
          return { delivered, stop: 'settings' };
        }
        continue;
      }
      if (decision === 'local') {
        get().setQueueDelivery(sessionId, claimed.queueId, expect, { delivery: null });
        const code = res.body?.code;
        const refusedPid = code === 'native-queue-unsupported' ? (pidOf(res) || pidNow()) : null;
        if (refusedPid) set((state) => ({ nativeQueueUnsupportedPid: { ...state.nativeQueueUnsupportedPid, [sessionId]: refusedPid } }));
        return { delivered, stop: 'local', code };
      }
      if (decision === 'review') {
        const detail = String(res.body?.error || res.body?.code || `HTTP ${res.status}`);
        get().setQueueDelivery(sessionId, claimed.queueId, expect, { delivery: null, fields: { steerState: 'needs-review', holdReason: { code: 'delivery-rejected', detail } } });
        return { delivered, stop: 'review' };
      }
      await withdrawAndApply(sessionId, claimed.queueId, expect, verifyChange);
      return { delivered, stop: 'ambiguous' };
    }
    return { delivered, stop: 'limit' };
  },
  // Cmd/Ctrl+Enter 与本地待发队首的 ⚡(接口 3.9.1 / 3.9.4):写 delivery(mode:'now'、sending,移到已有 now 条目之后),以新编号调
  // /api/chat/steer;200 → steering;明确拒绝 → 本地待发(提示 QUEUE_NOTICE.steerNoTurn);结果不明 → 核对撤回。
  // 带 fromReconcile 的本地待发条目并入前先按 3.9.7 再核一次(第二批第 25 条;与排空、交付器共用 recheckFromReconcile,cwd = 会话的
  // 工作区路径):可发 → 照常并入(claimDelivery 去掉标记);已处理 → 移除条目;其余 → 不并入、条目留在原位(调用方提示)。
  // 返回 { outcome:'steering'|'local'|'ambiguous'|'stale'|'removed'|'recheck-wait', verify?, item, body }。
  steerNowQueued: async (sessionKey, queueId, { cwd } = {}) => {
    if (!sessionKey || isDraftQueueKey(sessionKey)) return { outcome: 'stale', item: null };
    const pending = findQueueItem(sessionKey, queueId);
    if (pending?.fromReconcile && !isDelivered(pending)) {
      const verdict = await get().recheckFromReconcile(sessionKey, queueId, { cwd });
      if (verdict === 'removed') return { outcome: 'removed', item: pending };
      if (verdict !== 'go') return { outcome: 'recheck-wait', item: pending };
    }
    const claimed = claimDelivery(sessionKey, queueId, 'now', (list, index) => {
      const it = list[index];
      return !!it.text && !it.hidden && !isSteerBarrier(it);
    });
    if (!claimed) return { outcome: 'stale', item: null };
    const uuid = claimed.delivery.uuid;
    const effort = get().getEffortFor(sessionKey);
    // r364: 排队栏并入写操作发前标脏该会话内存缓存，防后续切走切回命中过期 304
    get().markSessionHistoryDirty?.(sessionKey);
    const res = await requestSteer({ sessionId: sessionKey, uuid, content: claimed.text, ...(effort ? { effort } : {}) });
    const outcome = decideAfterSteer(res);
    const expect = { uuid, state: 'sending' };
    if (outcome === 'ambiguous') {
      const verify = await withdrawAndApply(sessionKey, queueId, expect, verifyChange);
      return { outcome, verify: verify.outcome, item: claimed, body: res.body };
    }
    get().setQueueDelivery(sessionKey, queueId, expect, outcome === 'steering'
      ? { delivery: { state: 'steering', pid: pidOf(res) }, pid: pidOf(res) } : { delivery: null });
    return { outcome, item: claimed, body: res.body };
  },
  // 已交付队首(queued)的 ⚡(接口 3.9.4 / 3.3):先写 { uuid:U2, prev:[U, …原 prev], state:'withdrawing' }、U 记进「本页面撤回在途」,
  // 再调 3.3;应答按 3.9.10 的 ⚡ 一行改写。返回 { outcome:'steering'|'started'|'reconcile'|'local'|'restore'|'ambiguous'|'stale', verify?, item, body }。
  promoteDelivered: async (sessionKey, queueId) => {
    let before = null;
    let newUuid = null;
    const ok = patchQueueItem(sessionKey, queueId, (item, list, index) => {
      if (!isDelivered(item) || item.delivery.state !== 'queued' || firstSteerableIndex(list) !== index) return undefined;
      before = item;
      newUuid = newDeliveryUuid();
      return { ...item, delivery: { ...item.delivery, uuid: newUuid, prev: [item.delivery.uuid, ...(item.delivery.prev || [])], mode: 'later', state: 'withdrawing' } };
    });
    if (!ok || !before) return { outcome: 'stale', item: null };
    const oldUuid = before.delivery.uuid;
    const oldPrev = Array.isArray(before.delivery.prev) ? before.delivery.prev : [];
    const expect = { uuid: newUuid, state: 'withdrawing' };
    pageWithdrawing.add(oldUuid);
    try {
      const effort = get().getEffortFor(sessionKey);
      // r364: 已交付排队条目提升为立即并入发前标脏该会话内存缓存
      get().markSessionHistoryDirty?.(sessionKey);
      const res = await requestPromote({ sessionId: sessionKey, uuid: oldUuid, newUuid, content: before.text, ...(effort ? { effort } : {}) });
      const outcome = decideAfterPromote(res);
      if (outcome === 'ambiguous') {
        const verify = await withdrawAndApply(sessionKey, queueId, expect, verifyChange); // 核对撤回 U2、U 与原 prev
        return { outcome, verify: verify.outcome, item: before, body: res.body };
      }
      const change = {
        steering: { delivery: { uuid: newUuid, prev: [], mode: 'now', state: 'steering', pid: pidOf(res) }, pid: pidOf(res) },
        started: { remove: true },
        reconcile: { delivery: { uuid: oldUuid, prev: oldPrev, state: 'reconcile' } },
        local: { delivery: null },
        restore: { delivery: { uuid: oldUuid, prev: oldPrev, mode: 'later', state: 'queued' } },
      }[outcome];
      // 第二批第 26 条:改写没写进本地存储 → 不停在 withdrawing,转待核对(新旧编号都留着)。
      if (get().setQueueDelivery(sessionKey, queueId, expect, change) === 'stale' && restoreStuckInFlight(sessionKey, queueId, newUuid, toReconcile)) {
        return { outcome: 'stale', item: null, body: res.body };
      }
      return { outcome, item: before, body: res.body };
    } finally {
      pageWithdrawing.delete(oldUuid);
    }
  },
  // 已交付条目的撤回(接口 3.9.4 / 3.9.9):purpose 'delete' | 'edit' | 'recall'(queued;撤回成功或已开始 → 移除,其余 → reconcile,
  // 编辑 / 召回由调用方按返回的 item 填回输入框)、'settings'(queued;撤回成功 → 本地待发)、'discard'(删除 reconcile 条目,
  // 调用方已弹确认框;结果只用于提示,条目一律移除)。返回 { outcome:'withdrawn'|'started'|'unknown'|'stale', item }。
  withdrawDelivered: (sessionKey, queueId, { purpose = 'delete' } = {}) => {
    const item = findQueueItem(sessionKey, queueId);
    const state = isDelivered(item) ? item.delivery.state : null;
    if (!state || (purpose === 'discard' ? state !== 'reconcile' : state !== 'queued')) return Promise.resolve({ outcome: 'stale', item: null });
    return withdrawAndApply(sessionKey, queueId, { uuid: item.delivery.uuid, state }, (outcome) => {
      if (purpose === 'discard' || outcome === 'started') return { remove: true };
      if (outcome === 'withdrawn') return purpose === 'settings' ? { delivery: null } : { remove: true };
      return { delivery: { state: 'reconcile' } };
    }, (delivery) => ({ ...delivery, state })); // 应答写不进本地存储 → 回到撤回前的 queued / reconcile(第二批第 26 条)
  },
  // 推送通道重连后、或轮询发现会话已空闲而还有 queued / steering 条目时(接口 3.9.7 末段):这些条目改为 reconcile。返回改了几条。
  markQueuedForReconcile: (sessionKey) => {
    let changed = 0;
    set((s) => {
      const list = s.messageQueue[sessionKey] || [];
      const next = list.map((it) => {
        if (!isDelivered(it) || (it.delivery.state !== 'queued' && it.delivery.state !== 'steering')) return it;
        changed += 1;
        return { ...it, delivery: { ...it.delivery, state: 'reconcile' } };
      });
      if (!changed) return s;
      const patch = commitQueueList(s, sessionKey, next);
      if (!patch) changed = 0;
      return patch || s;
    });
    return changed;
  },
  // 推送通道重连成功后(主会话裁定③):全部会话(不只窗格显示的)里 queued / steering 条目改为 reconcile,与重载时的做法一致;
  // 一次写入、一次落盘。窗格没显示的会话照 3.9.7 不核对、不发出,等显示时再核。草稿队列不会有已交付条目,跳过。返回改了几条。
  markAllQueuedForReconcile: () => {
    let changed = 0;
    set((s) => {
      const nextQueue = { ...s.messageQueue };
      for (const [key, list] of Object.entries(s.messageQueue || {})) {
        if (isDraftQueueKey(key) || !Array.isArray(list)) continue;
        let n = 0;
        const next = list.map((it) => {
          if (!isDelivered(it) || (it.delivery.state !== 'queued' && it.delivery.state !== 'steering')) return it;
          n += 1;
          return { ...it, delivery: { ...it.delivery, state: 'reconcile' } };
        });
        if (n) { nextQueue[key] = orderQueue(next); changed += n; }
      }
      if (!changed) return s;
      if (!persistQueueSnapshot(nextQueue, true)) { changed = 0; return s; }
      return { messageQueue: nextQueue };
    });
    return changed;
  },
  // 核对这个会话的 reconcile 条目(接口 3.9.7;窗格显示的会话,进入会话、重连、轮询时调用,cwd = 会话的工作区路径)。
  // 返回 { retryInMs }:还有保持的条目时 5000,否则 null。
  reconcileQueue: async (sessionKey, { cwd } = {}) => {
    const targets = (get().messageQueue[sessionKey] || []).filter((it) => isDelivered(it) && it.delivery.state === 'reconcile');
    if (!targets.length) return { retryInMs: null };
    const now = Date.now();
    const due = targets.filter((it) => !(reconcileHolds.get(it.queueId)?.nextAt > now));
    if (!due.length) return { retryInMs: RECONCILE_RETRY_MS };
    const uuids = [...new Set(due.flatMap((it) => deliveryUuids(it)))].slice(0, QUEUE_UUIDS_MAX);
    const since = Math.max(0, Math.floor(Math.min(...due.map((it) => Number(it.delivery.at) || 0))));
    const body = cwd ? statusBodyOf(await requestStatus({ sessionId: sessionKey, cwd, since, uuids })) : null;
    if (body) set((s) => ({ reconcileBusyBy: { ...s.reconcileBusyBy, [sessionKey]: body.busyBy ?? null } }));
    let waiting = due.length < targets.length;
    for (const it of due) {
      const mine = deliveryUuids(it);
      const decision = decideAfterStatus(body ? verdictItemsOf(body, mine) : null, body || {});
      const expect = { uuid: it.delivery.uuid, state: 'reconcile' };
      if (decision.action === 'wait') { if (noteHold(sessionKey, it, decision, expect)) waiting = true; continue; }
      reconcileHolds.delete(it.queueId);
      const change = decision.action === 'remove' ? { remove: true }
        : decision.action === 'queued' ? { delivery: { uuid: decision.uuid, prev: mine.filter((id) => id !== decision.uuid), state: it.delivery.mode === 'now' ? 'steering' : 'queued' } }
          // 全部已取消 → 本地待发;只有已取消与 absent、会话安静 → 本地待发并记 fromReconcile。两种都由 setQueueDelivery 记下交过的编号
          // (推送没收到、靠核对得出时,回退照样认得出这条)。
          : decision.action === 'local' ? { delivery: null }
            : { delivery: null, fields: { fromReconcile: { uuids: decision.recheckUuids, since } } };
      get().setQueueDelivery(sessionKey, it.queueId, expect, change);
    }
    return { retryInMs: waiting ? RECONCILE_RETRY_MS : null };
  },
  // 带 fromReconcile 的本地待发条目发出或交付之前再核一次(接口 3.9.7 末段;交付器与窗格排空共用)。返回 'go'(可发)、'removed'
  // (已处理,条目已移除)、'wait'(暂不发,5000 毫秒后再核)、'review'(连续 12 次,已转人工复核)。
  recheckFromReconcile: async (sessionKey, queueId, { cwd } = {}) => {
    const item = findQueueItem(sessionKey, queueId);
    if (!item) return 'removed';
    const fr = item.fromReconcile;
    if (!fr || isDelivered(item)) return 'go';
    if (reconcileHolds.get(queueId)?.nextAt > Date.now()) return 'wait';
    const uuids = (Array.isArray(fr.uuids) ? fr.uuids : []).slice(0, QUEUE_UUIDS_MAX);
    const since = Math.max(0, Math.floor(Number(fr.since) || 0));
    const body = cwd && uuids.length ? statusBodyOf(await requestStatus({ sessionId: sessionKey, cwd, since, uuids })) : null;
    if (body) set((s) => ({ reconcileBusyBy: { ...s.reconcileBusyBy, [sessionKey]: body.busyBy ?? null } }));
    const decision = decideRecheck(body ? verdictItemsOf(body, uuids) : null, body || {});
    if (decision.action === 'go') { reconcileHolds.delete(queueId); return 'go'; }
    if (decision.action === 'remove') {
      reconcileHolds.delete(queueId);
      return patchQueueItem(sessionKey, queueId, (it) => (isDelivered(it) || !it.fromReconcile ? undefined : null)) ? 'removed' : 'wait';
    }
    return noteHold(sessionKey, item, decision, null) ? 'wait' : 'review';
  },
  setLoading: (loading) => set({ loading }),
  setError: (error) => set({ error }),
  setSearchQuery: (query) => set({ searchQuery: query }),
  toggleSidebar: () => set((s) => {
    const collapsed = !s.sidebarCollapsed;
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('cgui-sidebar-collapsed', collapsed ? '1' : '0');
    } catch {}
    return { sidebarCollapsed: collapsed };
  }),

  // Fetch projects
  fetchProjects: async () => {
    set({ listLoading: true, error: null });
    try {
      // 启动时侧栏与 App 各拉一次 → 同刻共享同一次往返(服务端因此只走一遍 walk)。
      const { res, data } = await dedupeRequest('projects', async () => {
        const r = await fetch('/api/projects');
        return { res: r, data: await r.json().catch(() => null) };
      });
      if (handleUnauthorizedResponse(res, { source: 'fetchProjects' })) {
        set({ listLoading: false });
        return;
      }
      // r26-E3(契约 C-E3):顶层 projects 目录被系统拒访 → 403 + no-disk-access。
      // 与单项目会话列表(E2)同契约,但 projects 是顶层单列表,按 hash 存无意义
      // → 单值 projectsAccessError。侧栏项目空态(PKG-11)只读本字段渲染提示。
      if (res.status === 403 && data?.code === 'no-disk-access') {
        set({
          projects: [],
          projectsAccessError: { hint: data.hint || '', canOpenSettings: !!data.canOpenSettings },
          listLoading: false,
        });
        return;
      }
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      const projects = Array.isArray(data) ? data : [];
      set((st) => ({
        projects,
        listLoading: false,
        ...(st.projectsAccessError ? { projectsAccessError: null } : {}),
      }));
    } catch (err) {
      set((st) => ({ error: err.message, listLoading: false }));
    }
  },
  // r26-E3:顶层 projects 目录 403 的错误态;null = 正常。
  projectsAccessError: null,

  // r10-11:单层项目折叠面板的数据层。sessionsByProject 是懒加载的 per-project 会话
  // 缓存(钻入才拉取),**独立于 store.sessions 单值槽**——PermissionPrompt 权限卡门禁/
  // @面板/监控反查继续读旧槽,语义零改动。
  sessionsByProject: {},
  // r13-①:钻入式单值 drillProject 退役 → dsh 折叠树多展开 expandedProjects(数组,
  // Set 语义)。持久化回 'cgui-expanded-projects';旧钻入键 'cgui-drill-project' 一次性
  // 迁移(有值=该项目初始展开并删旧键,无值=全部折叠),此后不再读写旧键。
  expandedProjects: (() => {
    const { list, migrated } = initialExpandedProjects(readLs('cgui-expanded-projects', undefined), readLs('cgui-drill-project', undefined));
    if (migrated) {
      writeLs('cgui-expanded-projects', list);
      try { localStorage.removeItem('cgui-drill-project'); } catch {}
    }
    return list;
  })(),
  toggleProjectExpanded: (hash) => set((s) => {
    const next = toggleExpanded(s.expandedProjects, hash);
    if (next === s.expandedProjects) return s;
    writeLs('cgui-expanded-projects', next);
    return { expandedProjects: next };
  }),
  // r13-①:语义回归「确保该项目组展开」(r11-① 期间曾改为钻入)。调用点
  // (选中跟随/添加项目/搜索命中/进 worktree)诉求不变:让该项目的会话列表可见。
  ensureProjectExpanded: (hash) => set((s) => {
    if (!hash || s.expandedProjects.includes(hash)) return s;
    const next = [...s.expandedProjects, hash];
    writeLs('cgui-expanded-projects', next);
    return { expandedProjects: next };
  }),
  fetchSessionsForPanel: async (projectHash) => {
    if (!projectHash) return;
    try {
      // 同 hash 同刻的另一个消费者只共用这次往返(见 fetchSessionsResponse)
      const { res, data } = await fetchSessionsResponse(projectHash);
      if (handleUnauthorizedResponse(res, { source: 'fetchSessionsForPanel' })) return;
      // r17-4:磁盘访问被系统拒绝时,后端回 403 + code:'no-disk-access'。这里必须把它
      // 与"真的没有会话"分开 —— 静默的空列表会让用户以为数据被删了(实测的真实反应)。
      if (res.status === 403 && data?.code === 'no-disk-access') {
        // r22-①:必须**同时**把该组的列表落成空数组占位。侧栏首判是
        // `rawSessions === undefined ? 转圈 : 空 ? 提示`,而这里是全仓唯一写
        // sessionsByProject 的地方 —— 只置错误态就 return,该项目永远停在"加载会话…",
        // 下面那句提示一行都显示不出来(比 403 之前回 500 兜成 [] 还糟)。
        // 身份复用同下:已经是空数组就不换身份,免得 600ms watcher 反复触发整树重渲。
        set((st) => {
          const merged = mergeSessionList(st.sessionsByProject[projectHash], []);
          // r26-E2:错误态按 projectHash 隔离存 —— 旧全局单值会让 A 项目的拒访染红
          // B 项目的空态,且 B 任意一次成功又把 A 的错误清掉(随 watcher 抖动)。
          // 置:仅置本项目键;清:仅本项目成功时删本键(见下方成功分支)。
          const canOpen = !!data.canOpenSettings;
          const curMap = st.sessionsAccessErrorByProject || {};
          const curErr = curMap[projectHash];
          const sameErr = curErr?.hint === data.hint && !!curErr?.canOpenSettings === canOpen;
          const sameList = merged === st.sessionsByProject[projectHash];
          if (sameErr && sameList) return st;
          return {
            ...(sameErr ? null : { sessionsAccessErrorByProject: { ...curMap, [projectHash]: { hint: data.hint, canOpenSettings: canOpen } } }),
            ...(sameList ? null : { sessionsByProject: { ...st.sessionsByProject, [projectHash]: merged } }),
          };
        });
        return;
      }
      const list = Array.isArray(data) ? data : [];
      // 服务端在 CLI init 时持久记录 draftId→sessionId。列表水合即重放这份恢复索引，
      // 因此 App/后端一起重启也能绑定 init 前已落本地、但组件来不及处理的 outbox。
      void recoverDraftSidecarsFromSessions(list, projectHash).then(get().reportAttachmentRecovery);
      // r26-E2:本项目成功 → 只清本项目的错误键,不动他键。
      set((st) => {
        const curMap = st.sessionsAccessErrorByProject || {};
        if (!curMap[projectHash]) return st;
        const nextMap = { ...curMap };
        delete nextMap[projectHash];
        return { sessionsAccessErrorByProject: nextMap };
      });
      // r13-p2-1:内容不变则复用旧身份并跳过 set —— watcher 每 600ms 刷全部展开组,
      // 无条件换身份会让侧栏整树随流式持续重渲(按钮卡顿/点击丢失根因)。
      // r302: 同步校准项目 archivedCount 并向 pinnedSessionMeta 纯内存投影最新置顶会话元数据。
      set((s) => {
        const prev = s.sessionsByProject[projectHash];
        const merged = mergeSessionList(prev, list);
        const nextPinnedMeta = projectPinnedMetaFromList(s.pinnedSessionMeta, s.pinnedSessions, merged);
        const archivedCount = merged.filter((x) => x && x.archived === true).length;
        let nextProjects = s.projects;
        const projIdx = Array.isArray(s.projects) ? s.projects.findIndex((p) => p?.hash === projectHash) : -1;
        if (projIdx >= 0 && (s.projects[projIdx].archivedCount ?? 0) !== archivedCount) {
          nextProjects = s.projects.slice();
          nextProjects[projIdx] = { ...s.projects[projIdx], archivedCount };
        }
        if (merged === prev && nextPinnedMeta === s.pinnedSessionMeta && nextProjects === s.projects) return s;
        return {
          ...(merged !== prev ? { sessionsByProject: { ...s.sessionsByProject, [projectHash]: merged } } : null),
          ...(nextPinnedMeta !== s.pinnedSessionMeta ? { pinnedSessionMeta: nextPinnedMeta } : null),
          ...(nextProjects !== s.projects ? { projects: nextProjects } : null),
        };
      });
    } catch { /* 面板刷新失败保留旧缓存,下次去抖刷新兜底 */ }
  },

  // r302: 幂等校准某已加载项目的 archivedCount；以及未加载项目请求前单次乐观增减（钳位 >= 0）。
  syncProjectArchivedCount: (projectHash, list) => set((s) => {
    if (!projectHash || !Array.isArray(list) || !Array.isArray(s.projects)) return s;
    const idx = s.projects.findIndex((p) => p?.hash === projectHash);
    if (idx < 0) return s;
    const nextCount = list.filter((x) => x && x.archived === true).length;
    if ((s.projects[idx].archivedCount ?? 0) === nextCount) return s;
    const nextProjects = s.projects.slice();
    nextProjects[idx] = { ...s.projects[idx], archivedCount: nextCount };
    return { projects: nextProjects };
  }),
  adjustProjectArchivedCount: (projectHash, delta) => set((s) => {
    if (!projectHash || !Number.isFinite(delta) || delta === 0 || !Array.isArray(s.projects)) return s;
    const idx = s.projects.findIndex((p) => p?.hash === projectHash);
    if (idx < 0) return s;
    const cur = Number.isFinite(s.projects[idx].archivedCount) ? s.projects[idx].archivedCount : 0;
    const nextCount = Math.max(0, cur + delta);
    if (nextCount === cur) return s;
    const nextProjects = s.projects.slice();
    nextProjects[idx] = { ...s.projects[idx], archivedCount: nextCount };
    return { projects: nextProjects };
  }),

  // r302: 可取消的受控并发懒拉（单列表预裁与筛选补拉使用；内置代际号 + AbortSignal 中止过期队列）。
  fetchSessionsForPanelsLimited: async (hashes, { concurrency = 3, signal = null } = {}) => {
    const unique = [...new Set((Array.isArray(hashes) ? hashes : []).filter((h) => typeof h === 'string' && h))];
    if (unique.length === 0 || signal?.aborted) return;
    const gen = ++limitedPanelsGen;
    const limit = Math.max(1, Math.min(concurrency | 0 || 3, unique.length));
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        if (signal?.aborted || gen !== limitedPanelsGen) return;
        const i = cursor++;
        if (i >= unique.length) return;
        const hash = unique[i];
        await get().fetchSessionsForPanel(hash);
      }
    };
    await Promise.all(Array.from({ length: limit }, worker));
  },

  // 置顶(项目/会话,服务端共享):挂载 GET 与 WS 广播都经同一 reducer 入位。
  // r26-E2:会话目录不可读(403 no-disk-access)的错误态【按 projectHash 隔离】——
  // { [hash]: { hint, canOpenSettings } },缺省 undefined = 正常。侧栏按渲染组 hash 读。
  // (旧全局单值 sessionsAccessError 已删除:A 拒访染红 B 空态 / B 成功误清 A 的抖动。)
  sessionsAccessErrorByProject: {},
  pinnedProjects: [],
  pinnedSessions: [],
  pinnedSessionMeta: {},
  pinnedSectionCollapsed: readLs('cgui-pinned-section-collapsed', false) === true,
  pinnedExpandedProjects: readLsArr('cgui-pinned-expanded-projects', []).filter((x) => typeof x === 'string' && x),
  togglePinnedSectionCollapsed: () => set((s) => {
    const next = !s.pinnedSectionCollapsed;
    writeLs('cgui-pinned-section-collapsed', next);
    return { pinnedSectionCollapsed: next };
  }),
  togglePinnedProjectExpanded: (hash) => set((s) => {
    const next = toggleExpanded(s.pinnedExpandedProjects, hash);
    if (next === s.pinnedExpandedProjects) return s;
    writeLs('cgui-pinned-expanded-projects', next);
    return { pinnedExpandedProjects: next };
  }),
  ensurePinnedProjectExpanded: (hash) => set((s) => {
    if (!hash || s.pinnedExpandedProjects.includes(hash)) return s;
    const next = [...s.pinnedExpandedProjects, hash];
    writeLs('cgui-pinned-expanded-projects', next);
    return { pinnedExpandedProjects: next };
  }),
  applyPinned: (data) => set((s) => {
    const raw = reducePinned(data);
    const { pinnedProjects, pinnedSessions } = reconcilePinnedWithInFlight(raw.pinnedProjects, raw.pinnedSessions);
    const keepSessions = new Set(pinnedSessions);
    const prevMeta = s.pinnedSessionMeta || {};
    let nextMeta = prevMeta;
    for (const sid of Object.keys(prevMeta)) {
      if (!keepSessions.has(sid)) {
        if (nextMeta === prevMeta) nextMeta = { ...prevMeta };
        delete nextMeta[sid];
      }
    }
    const projSet = new Set(pinnedProjects);
    const nextPinnedExp = (s.pinnedExpandedProjects || []).filter((h) => projSet.has(h));
    const pinnedExpChanged = nextPinnedExp.length !== (s.pinnedExpandedProjects || []).length;
    if (pinnedExpChanged) writeLs('cgui-pinned-expanded-projects', nextPinnedExp);
    return {
      pinnedProjects,
      pinnedSessions,
      ...(nextMeta !== prevMeta ? { pinnedSessionMeta: nextMeta } : null),
      ...(pinnedExpChanged ? { pinnedExpandedProjects: nextPinnedExp } : null),
    };
  }),
  patchPinnedSessionMeta: (sid, patch) => set((s) => {
    if (!sid || !patch || typeof patch !== 'object') return s;
    const cur = s.pinnedSessionMeta?.[sid];
    if (!cur) return s;
    const next = { ...cur, ...patch };
    if (samePinnedMetaEntry(cur, next)) return s;
    return { pinnedSessionMeta: { ...s.pinnedSessionMeta, [sid]: next } };
  }),
  removePinnedSessionMeta: (sids) => set((s) => {
    const arr = Array.isArray(sids) ? sids : (sids instanceof Set ? [...sids] : []);
    if (arr.length === 0 || !s.pinnedSessionMeta) return s;
    let next = null;
    for (const sid of arr) {
      if (sid && Object.prototype.hasOwnProperty.call(s.pinnedSessionMeta, sid)) {
        if (!next) next = { ...s.pinnedSessionMeta };
        delete next[sid];
      }
    }
    return next ? { pinnedSessionMeta: next } : s;
  }),
  hydratePinned: async ({ includeMeta = true, projectHash = '' } = {}) => {
    if (get().remoteAccessProfile === 'readonly-approve') return;
    const targetHash = typeof projectHash === 'string' ? projectHash : '';
    const qs = includeMeta
      ? `?includeMeta=1${targetHash ? `&projectHash=${encodeURIComponent(targetHash)}` : ''}`
      : '';
    const startWriteGen = pinnedWriteGen;
    if (!targetHash) {
      const seq = ++pinnedFullSeq;
      try {
        const r = await fetch(`/api/prefs/pinned${qs}`);
        if (handleUnauthorizedResponse(r, { source: 'hydratePinned' })) return;
        if (!r.ok) return;
        const d = await r.json();
        if (seq !== pinnedFullSeq || pinnedWriteGen !== startWriteGen) return;
        const raw = reducePinned(d);
        set((s) => {
          const { pinnedProjects, pinnedSessions } = reconcilePinnedWithInFlight(raw.pinnedProjects, raw.pinnedSessions);
          const keepSet = new Set(pinnedSessions);
          let nextMeta = s.pinnedSessionMeta || {};
          if (includeMeta && Array.isArray(d?.sessionItems)) {
            const rebuilt = {};
            for (const item of d.sessionItems) {
              const entry = toPinnedMetaEntry(item);
              if (entry && keepSet.has(entry.sessionId)) rebuilt[entry.sessionId] = entry;
            }
            for (const [sid, op] of inFlightSessionPinOps.entries()) {
              if (op.desired && !rebuilt[sid] && s.pinnedSessionMeta?.[sid]) {
                rebuilt[sid] = s.pinnedSessionMeta[sid];
              }
            }
            nextMeta = rebuilt;
          } else {
            const trimmed = {};
            for (const [k, v] of Object.entries(nextMeta)) {
              if (keepSet.has(k)) trimmed[k] = v;
            }
            nextMeta = trimmed;
          }
          const projSet = new Set(pinnedProjects);
          const nextPinnedExp = (s.pinnedExpandedProjects || []).filter((h) => projSet.has(h));
          if (nextPinnedExp.length !== (s.pinnedExpandedProjects || []).length) {
            writeLs('cgui-pinned-expanded-projects', nextPinnedExp);
          }
          return {
            pinnedProjects,
            pinnedSessions,
            pinnedSessionMeta: nextMeta,
            pinnedExpandedProjects: nextPinnedExp,
          };
        });
      } catch {}
      return;
    }

    const startedFullSeq = pinnedFullSeq;
    const pSeq = (pinnedProjectSeq.get(targetHash) || 0) + 1;
    pinnedProjectSeq.set(targetHash, pSeq);
    try {
      const r = await fetch(`/api/prefs/pinned${qs}`);
      if (!r.ok) return;
      const d = await r.json();
      if (pSeq !== pinnedProjectSeq.get(targetHash) || pinnedFullSeq > startedFullSeq || pinnedWriteGen !== startWriteGen) return;
      const raw = reducePinned(d);
      set((s) => {
        const { pinnedProjects, pinnedSessions } = reconcilePinnedWithInFlight(raw.pinnedProjects, raw.pinnedSessions);
        const keepSet = new Set(pinnedSessions);
        const nextMeta = {};
        for (const [sid, entry] of Object.entries(s.pinnedSessionMeta || {})) {
          if (!keepSet.has(sid)) continue;
          const inFlightAdd = inFlightSessionPinOps.get(sid)?.desired === true;
          if (entry?.projectHash === targetHash && !inFlightAdd) continue;
          nextMeta[sid] = entry;
        }
        if (Array.isArray(d?.sessionItems)) {
          for (const item of d.sessionItems) {
            const entry = toPinnedMetaEntry(item);
            if (entry && keepSet.has(entry.sessionId)) nextMeta[entry.sessionId] = entry;
          }
        }
        const projSet = new Set(pinnedProjects);
        const nextPinnedExp = (s.pinnedExpandedProjects || []).filter((h) => projSet.has(h));
        if (nextPinnedExp.length !== (s.pinnedExpandedProjects || []).length) {
          writeLs('cgui-pinned-expanded-projects', nextPinnedExp);
        }
        return {
          pinnedProjects,
          pinnedSessions,
          pinnedSessionMeta: nextMeta,
          pinnedExpandedProjects: nextPinnedExp,
        };
      });
    } catch {}
  },
  togglePinProject: async (hash) => {
    if (!hash) return { ok: false, error: '无效的工作区标识' };
    const snap = get();
    const curPinned = (snap.pinnedProjects || []).includes(hash);
    const curExpanded = (snap.pinnedExpandedProjects || []).includes(hash);
    const existing = inFlightProjectPinOps.get(hash);
    const basePinned = existing ? existing.basePinned : curPinned;
    const baseExpanded = existing ? existing.baseExpanded : curExpanded;
    const willPin = !curPinned;
    const seq = ++pinOpSeq;
    pinnedWriteGen += 1;
    inFlightProjectPinOps.set(hash, { seq, desired: willPin, basePinned, baseExpanded });

    set((s) => {
      const curProjs = s.pinnedProjects || [];
      const nextProjs = willPin
        ? (curProjs.includes(hash) ? curProjs : [...curProjs, hash])
        : curProjs.filter((h) => h !== hash);
      const curExp = s.pinnedExpandedProjects || [];
      const nextExp = willPin ? curExp : curExp.filter((h) => h !== hash);
      if (!willPin && nextExp.length !== curExp.length) {
        writeLs('cgui-pinned-expanded-projects', nextExp);
      }
      return {
        pinnedProjects: nextProjs,
        pinnedExpandedProjects: nextExp,
      };
    });

    const rollbackProject = () => {
      const curOp = inFlightProjectPinOps.get(hash);
      if (curOp?.seq !== seq) return;
      inFlightProjectPinOps.delete(hash);
      const restorePinned = curOp.basePinned;
      const restoreExpanded = curOp.baseExpanded;
      set((s) => {
        const curProjs = s.pinnedProjects || [];
        const nextProjs = restorePinned
          ? (curProjs.includes(hash) ? curProjs : [...curProjs, hash])
          : curProjs.filter((h) => h !== hash);
        const curExp = s.pinnedExpandedProjects || [];
        const nextExp = restorePinned
          ? (restoreExpanded && !curExp.includes(hash) ? [...curExp, hash] : curExp)
          : curExp.filter((h) => h !== hash);
        if (nextExp !== curExp) writeLs('cgui-pinned-expanded-projects', nextExp);
        return {
          pinnedProjects: nextProjs,
          pinnedExpandedProjects: nextExp,
        };
      });
    };

    return enqueuePinnedWrite(async () => {
      try {
        const r = await fetch('/api/prefs/pinned', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'project', id: hash, pinned: willPin }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          rollbackProject();
          return { ok: false, error: d?.error || '置顶工作区失败，请重试', code: d?.code || null };
        }
        const curOp = inFlightProjectPinOps.get(hash);
        if (curOp?.seq === seq) {
          inFlightProjectPinOps.delete(hash);
        } else if (curOp) {
          curOp.basePinned = willPin;
          if (!willPin) curOp.baseExpanded = false;
        }
        get().applyPinned(d);
        return { ok: true };
      } catch {
        rollbackProject();
        return { ok: false, error: '置顶工作区失败，请重试', code: null };
      }
    });
  },
  togglePinSession: async (sessionOrSid) => {
    const snap = get();
    let sessionObj = typeof sessionOrSid === 'object' && sessionOrSid ? sessionOrSid : null;
    const sid = sessionObj ? sessionObj.sessionId : (typeof sessionOrSid === 'string' ? sessionOrSid : '');
    if (!sid) return { ok: false, error: '无效的会话标识' };
    if (!sessionObj) {
      sessionObj = (snap.pinnedSessionMeta && Object.prototype.hasOwnProperty.call(snap.pinnedSessionMeta, sid))
        ? snap.pinnedSessionMeta[sid]
        : null;
      if (!sessionObj) {
        for (const [h, list] of Object.entries(snap.sessionsByProject || {})) {
          const hit = Array.isArray(list) ? list.find((x) => x?.sessionId === sid) : null;
          if (hit) { sessionObj = hit.projectHash ? hit : { ...hit, projectHash: h }; break; }
        }
      }
      if (!sessionObj && Array.isArray(snap.sessions)) {
        sessionObj = snap.sessions.find((x) => x?.sessionId === sid) || null;
      }
    }
    const projectHash = sessionObj?.projectHash || '';
    const curPinned = (snap.pinnedSessions || []).includes(sid);
    const curMetaEntry = (snap.pinnedSessionMeta && Object.prototype.hasOwnProperty.call(snap.pinnedSessionMeta, sid))
      ? snap.pinnedSessionMeta[sid]
      : null;
    const existing = inFlightSessionPinOps.get(sid);
    const basePinned = existing ? existing.basePinned : curPinned;
    const baseMeta = existing ? existing.baseMeta : curMetaEntry;
    const willPin = !curPinned;
    const optimisticEntry = willPin ? toPinnedMetaEntry(sessionObj) : null;
    const seq = ++pinOpSeq;
    pinnedWriteGen += 1;
    inFlightSessionPinOps.set(sid, { seq, desired: willPin, basePinned, baseMeta });

    set((s) => {
      const curSessions = s.pinnedSessions || [];
      const nextSessions = willPin
        ? (curSessions.includes(sid) ? curSessions : [...curSessions, sid])
        : curSessions.filter((x) => x !== sid);
      const nextMeta = { ...(s.pinnedSessionMeta || {}) };
      if (willPin) {
        if (optimisticEntry) nextMeta[sid] = optimisticEntry;
      } else {
        delete nextMeta[sid];
      }
      return { pinnedSessions: nextSessions, pinnedSessionMeta: nextMeta };
    });

    const rollbackSession = () => {
      const curOp = inFlightSessionPinOps.get(sid);
      if (curOp?.seq !== seq) return;
      inFlightSessionPinOps.delete(sid);
      const restorePinned = curOp.basePinned;
      const restoreMeta = curOp.baseMeta;
      set((s) => {
        const curSessions = s.pinnedSessions || [];
        const nextSessions = restorePinned
          ? (curSessions.includes(sid) ? curSessions : [...curSessions, sid])
          : curSessions.filter((x) => x !== sid);
        const nextMeta = { ...(s.pinnedSessionMeta || {}) };
        if (restorePinned) {
          if (restoreMeta && !nextMeta[sid]) nextMeta[sid] = restoreMeta;
        } else {
          delete nextMeta[sid];
        }
        return { pinnedSessions: nextSessions, pinnedSessionMeta: nextMeta };
      });
      if (restorePinned && !get().pinnedSessionMeta?.[sid]) {
        void get().hydratePinned({ includeMeta: true, projectHash });
      }
    };

    return enqueuePinnedWrite(async () => {
      try {
        const payload = { kind: 'session', id: sid, pinned: willPin };
        if (willPin && projectHash) payload.projectHash = projectHash;
        const r = await fetch('/api/prefs/pinned', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          rollbackSession();
          return { ok: false, error: d?.error || '置顶会话失败，请重试', code: d?.code || null };
        }
        const curOp = inFlightSessionPinOps.get(sid);
        const isLatest = curOp?.seq === seq;
        if (isLatest) {
          inFlightSessionPinOps.delete(sid);
        } else if (curOp) {
          curOp.basePinned = willPin;
          curOp.baseMeta = willPin ? (optimisticEntry || curOp.baseMeta) : null;
        }
        get().applyPinned(d);
        if (isLatest && willPin && !get().pinnedSessionMeta?.[sid]) {
          void get().hydratePinned({ includeMeta: true, projectHash });
        }
        return { ok: true };
      } catch {
        rollbackSession();
        return { ok: false, error: '置顶会话失败，请重试', code: null };
      }
    });
  },

  // r26-I2(契约 C-I2):隐藏项目列表入 store —— 服务端 PUT hidden-projects 后
  // broadcast { type:'hidden-projects', hidden },WS reducer 经 applyHiddenProjects
  // 收敛,多端实时同步(此前只在 Home 挂载时拉一次,他端改了本端不刷新)。
  // Home 与侧栏(I7②,PKG-11)统一读这里,不自拉。
  // r27-review2:初始值 [] → null(水合前=「未知」,不是「已知空」)。store 只在
  // HomeState 挂载 GET 与 WS 广播两处水合,冷启动直进会话页(不挂 HomeState)时
  // 恒为 [] —— 侧栏 `st.hiddenProjects || hiddenRef.current` 因 [] truthy 永不走
  // 本地兜底,watcher 跳过 hidden 组(I7②)与启动补拉(r27)的 hidden 过滤整轮失效。
  // 消费端须用 `??`(null 才兜底)或容忍 null(App 的 new Set(null)=空集,安全)。
  hiddenProjects: null,
  hiddenProjectsLoading: false,
  hiddenProjectsError: null,
  applyHiddenProjects: (hidden) => {
    const clean = Array.isArray(hidden)
      ? hidden.filter((x) => typeof x === 'string' && x.trim().length > 0)
      : [];
    try { localStorage.setItem('cgui-hidden-projects-cache', JSON.stringify(clean)); } catch {}
    set({ hiddenProjects: clean, hiddenProjectsError: null, hiddenProjectsLoading: false });
  },
  hydrateHiddenProjects: async (force = false) => {
    if (get().remoteAccessProfile === 'readonly-approve') return null;
    const st = get();
    if (!force && st.hiddenProjects !== null) return st.hiddenProjects;
    if (!force && st.hiddenProjectsLoading && _hiddenProjectsInFlight) return _hiddenProjectsInFlight;
    set({ hiddenProjectsLoading: true, hiddenProjectsError: null });
    const req = (async () => {
      try {
        const res = await fetch('/api/prefs/hidden-projects');
        if (handleUnauthorizedResponse(res, { source: 'hydrateHiddenProjects' })) {
          set({ hiddenProjectsLoading: false });
          return null;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const list = Array.isArray(data?.hidden)
          ? data.hidden.filter((x) => typeof x === 'string' && x.trim().length > 0)
          : [];
        get().applyHiddenProjects(list);
        return list;
      } catch (err) {
        set({
          hiddenProjectsLoading: false,
          hiddenProjectsError: err?.message ? `隐藏列表加载失败（${err.message}）` : '隐藏列表加载失败',
        });
        return null;
      } finally {
        if (_hiddenProjectsInFlight === req) _hiddenProjectsInFlight = null;
      }
    })();
    _hiddenProjectsInFlight = req;
    return req;
  },

  // Fetch sessions for a project.
  // `silent` = true means a background refresh (e.g. after a chat just
  // finished) — don't flip the global `loading` flag, which causes
  // SessionDetail to swap to a breathing-dots screen mid-conversation and
  // makes the page feel like it's reloading.
  fetchSessions: async (projectHash, opts = {}) => {
    const silent = !!opts.silent;
    if (!silent) set({ listLoading: true, error: null });
    try {
      // 同 hash 同刻的另一个消费者只共用这次往返(见 fetchSessionsResponse)
      const { res, data } = await fetchSessionsResponse(projectHash);
      if (handleUnauthorizedResponse(res, { source: 'fetchSessions' })) {
        if (!silent) set({ listLoading: false });
        return;
      }
      // r22-①:同一个后端契约(403 + code:'no-disk-access')的第二个消费者。原来这里
      // 静默吞成 [] —— 与 fetchSessionsForPanel 口径不一致,权限被拒时旧槽照样显示成
      // "没有会话"。两个消费者必须同口径:置错误态 + 空列表。
      // r26-E2:错误态按 projectHash 隔离(与 fetchSessionsForPanel 同一张 map)。
      if (res.status === 403 && data?.code === 'no-disk-access') {
        const access = { sessionsAccessErrorByProject: { ...(get().sessionsAccessErrorByProject || {}), [projectHash]: { hint: data.hint, canOpenSettings: !!data.canOpenSettings } } };
        set(silent ? { sessions: [], ...access } : { sessions: [], ...access, listLoading: false });
        return;
      }
      // r26-E2:本项目成功 → 只删本 hash 键,不动他键。
      set((st) => {
        const curMap = st.sessionsAccessErrorByProject || {};
        if (!curMap[projectHash]) return st;
        const nextMap = { ...curMap };
        delete nextMap[projectHash];
        return { sessionsAccessErrorByProject: nextMap };
      });
      // Treat non-array response (e.g. {error:"..."} from a 500) as empty.
      // Without this, on 500 `data` would still be a non-array object — we
      // already coerce to [], but earlier bugs let stale `sessions` linger
      // because the spread didn't include the key. The explicit `sessions: []`
      // below guarantees the list is reset for every project switch.
      const sessions = Array.isArray(data) ? data : [];
      void recoverDraftSidecarsFromSessions(sessions, projectHash).then(get().reportAttachmentRecovery);
      set((s) => {
        const nextPinnedMeta = projectPinnedMetaFromList(s.pinnedSessionMeta, s.pinnedSessions, sessions);
        const archivedCount = sessions.filter((x) => x && x.archived === true).length;
        let nextProjects = s.projects;
        const projIdx = Array.isArray(s.projects) ? s.projects.findIndex((p) => p?.hash === projectHash) : -1;
        if (projIdx >= 0 && (s.projects[projIdx].archivedCount ?? 0) !== archivedCount) {
          nextProjects = s.projects.slice();
          nextProjects[projIdx] = { ...s.projects[projIdx], archivedCount };
        }
        return {
          sessions,
          ...(silent ? null : { listLoading: false }),
          ...(nextPinnedMeta !== s.pinnedSessionMeta ? { pinnedSessionMeta: nextPinnedMeta } : null),
          ...(nextProjects !== s.projects ? { projects: nextProjects } : null),
        };
      });
    } catch (err) {
      set(silent ? { sessions: [] } : { sessions: [], error: err.message, listLoading: false });
    }
  },

  // Fetch messages for a session.
  //   opts.silent  → don't toggle global loading (used by background refresh)
  //   opts.tab=N   → write into pane N (paneMessages[N]) instead of pane 0
  //                  (tab≠0 always forces silent so tab 0 doesn't flash loader)
  //
  // r151l:首屏只取 HISTORY_PAGE_SIZE 条;静默刷新按"已加载条数"取(上限 2000),
  // 并把服务端返回的后缀窗口与当前已加载的旧前缀合并 —— 文件追加不会把旧消息刷掉。
  fetchMessages: async (sessionId, projectHash, opts = {}) => {
    const tab = Number.isInteger(opts.tab) && opts.tab >= 0 && opts.tab <= 5 ? opts.tab : 0;
    const forceReload = opts.forceReload === true;
    const exitAnchor = opts.exitAnchor === true;
    if (!sessionId || get().paneSessions[tab]?.sessionId !== sessionId) return false;
    if (hasPendingDelete(get().pendingDeleteSessions, sessionId) || isRecentlyDeleted(sessionId)) return false;
    // r168:侧栏点击已拉一次、会话面板「切过来就加载」再拉一次 = 每次切换必有一条被作废的
    // 请求,后端工作量翻倍。opts.skipIfInFlight(只给切换那一刻用):本窗格本会话已有一条
    // 仍有效的刷新在路上就不再重复发。回合结束对账等刷新必须拿新数据,不传这个选项。
    // (上面已确认窗格停在本会话,窗格上仍有效的那条刷新必然就是本会话的。)
    if (opts.skipIfInFlight && hasLiveHistoryRefresh(get(), tab)) return false;

    const stInit = get();
    const pagingBefore = stInit.historyPagingByTab?.[tab] || null;
    const sameSession = !!pagingBefore && pagingBefore.sessionId === sessionId;

    // r364 三线互斥矩阵：anchorMode 下后台/WS 静默 refresh 不发请求，仅标缓存 dirty 并置 hasNewer: true，严禁覆写锚点窗
    if (!forceReload && !exitAnchor && opts.silent === true && sameSession && pagingBefore.anchorMode === true) {
      sessionHistoryCache.markDirty(sessionId, projectHash);
      if (pagingBefore.hasNewer !== true) {
        get().setHistoryPaging(tab, { ...pagingBefore, hasNewer: true });
      }
      return false;
    }

    // r364 三线互斥矩阵：同窗格存在在飞 jump 时，后台静默/WS refresh 让路仅标 dirty
    if (!forceReload && !exitAnchor && opts.silent === true && hasLiveHistoryJump(stInit, tab, sessionId)) {
      sessionHistoryCache.markDirty(sessionId, projectHash);
      return false;
    }

    // 显式重载 / 退尾：先中止本窗格三线
    if (forceReload || exitAnchor) {
      abortHistoryLaneInStore(get, set, tab, 'older');
      abortHistoryLaneInStore(get, set, tab, 'jump');
    }

    // 纯内存 LRU 命中：若窗格尚未水合则立即同步水合并降级本次对账为静默（零闪白、零加载屏）
    const cachedHit = (!forceReload && !exitAnchor) ? sessionHistoryCache.peek(projectHash, sessionId) : null;
    let hydratedFromCache = false;
    if (cachedHit) {
      const curNow = get();
      if (curNow.paneMessagesSid?.[tab] !== sessionId) {
        const hydPatch = buildCacheHydrationPatch(curNow, tab, { sessionId, projectHash });
        if (hydPatch) {
          set(hydPatch);
          hydratedFromCache = true;
        }
      } else if (curNow.paneMessages?.[tab]?.length >= 0) {
        hydratedFromCache = true;
      }
    }

    const silent = !!opts.silent || tab !== 0 || hydratedFromCache;
    const useConditionalEtag = Boolean(
      cachedHit
      && !cachedHit.dirty
      && typeof cachedHit.tailVersion === 'string'
      && cachedHit.tailVersion.length > 0
      && !forceReload
      && !exitAnchor,
    );

    const pagingAfterHydrate = get().historyPagingByTab?.[tab] || null;
    const sameAfterHydrate = !!pagingAfterHydrate && pagingAfterHydrate.sessionId === sessionId;
    const isCompactInitial = Boolean(
      (get().remoteAuth?.resolved && get().remoteAuth?.isLocal === false)
      || (typeof window !== 'undefined' && Number(window.innerWidth) > 0 && window.innerWidth < 768),
    );
    const requestLimit = useConditionalEtag
      ? (Number.isInteger(cachedHit.tailRequestLimit) && cachedHit.tailRequestLimit >= 1
        ? cachedHit.tailRequestLimit
        : historyFetchLimit(cachedHit.paging?.loaded || 0))
      : resolveSessionFetchLimit((!exitAnchor && sameAfterHydrate) ? pagingAfterHydrate.loaded : 0, { compactInitial: isCompactInitial });

    const reqScopeEpoch = sessionHistoryCache.getScopeEpoch();
    const req = nextHistoryRequestSeq(get().historyReqSeqByTab, tab, sessionId, 'refresh');
    const ctrl = beginHistoryRequest(tab, 'refresh', sessionId, req.seq);
    set({ historyReqSeqByTab: req.seqs });
    if (!silent) set({ loading: true, error: null });

    const stillCurrent = () => isHistoryRequestCurrent(get().historyReqSeqByTab, tab, sessionId, 'refresh', req.seq)
      && get().paneSessions[tab]?.sessionId === sessionId
      && sessionHistoryCache.getScopeEpoch() === reqScopeEpoch;

    const abandon = () => {
      if (tab === 0 && get().loading && !hasLiveHistoryRefresh(get(), 0)) set({ loading: false });
      return false;
    };

    try {
      // r364: 显式 cache:'no-store' 禁用浏览器私有 HTTP 缓存透明拦截，避免 WebKit/CFNetwork
      // 在收到 304 Not Modified 时将其静默合成为 200 并污染条件请求语义与零落盘内存约束。
      const fetchInit = { signal: ctrl.signal, cache: 'no-store' };
      if (useConditionalEtag) {
        fetchInit.headers = { 'If-None-Match': `W/"${cachedHit.tailVersion}"` };
      }
      const compactParam = (get().remoteAuth?.resolved === true && get().remoteAuth?.isLocal === false) ? '&compact=1' : '';
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/messages?projectHash=${encodeURIComponent(projectHash)}&limit=${requestLimit}&includeTurnIndex=1${compactParam}`,
        fetchInit,
      );
      if (!stillCurrent()) {
        discardHistoryResponse(res, ctrl);
        return abandon();
      }

      // 304 Not Modified：零重渲染、零滚动抖动
      if (res.status === 304) {
        set({ historyLoadByTab: withHistoryLoad(get(), tab, { sessionId, ok: true }) });
        if (!silent) set({ loading: false });
        else if (tab === 0 && get().loading) set({ loading: false });
        return true;
      }

      // r398 M2: 401 认证失效/被踢下线 → 统一派发 cgui:session-revoked 触发全量复位并回退登录页
      if (res.status === 401) {
        discardHistoryResponse(res, ctrl);
        handleUnauthorizedResponse(res, { source: 'fetchMessages' });
        if (!silent) set({ loading: false });
        else if (tab === 0 && get().loading) set({ loading: false });
        return false;
      }

      // 403 全局权限撤销（清空全部缓存、递增 scopeEpoch、中止全 6 窗格三线并触发 /api/auth-status 对账）
      if (res.status === 403) {
        discardHistoryResponse(res, ctrl);
        applyForbiddenRevocationInStore(get, set, tab, sessionId);
        return false;
      }

      // 404 外部删除：精准驱逐旧缓存与滚表并清空本窗格旧消息
      if (res.status === 404) {
        discardHistoryResponse(res, ctrl);
        applySessionNotFoundInStore(get, set, tab, sessionId, projectHash);
        return false;
      }

      if (!res.ok) {
        discardHistoryResponse(res, ctrl);
        if (res.status >= 500) noteHistoryLoadFailure(get, set, tab, sessionId, res.status === 504 ? 'timeout' : 'failed');
        if (!silent) set({ loading: false });
        else if (tab === 0 && get().loading) set({ loading: false });
        return false;
      }

      const data = await res.json();
      if (!stillCurrent()) return abandon();

      const messages = Array.isArray(data) ? data : (Array.isArray(data?.messages) ? data.messages : []);
      const now = get();
      const owned = now.paneMessagesSid[tab] === sessionId && Array.isArray(now.paneMessages[tab])
        ? now.paneMessages[tab] : [];
      const pagingNow = now.historyPagingByTab?.[tab] || null;
      const canPreserve = !forceReload && !exitAnchor && !!pagingNow && pagingNow.sessionId === sessionId && pagingNow.anchorMode !== true;
      const respStart = Number.isInteger(data?.beforeCursor)
        ? data.beforeCursor
        : (Number.isInteger(data?.total) ? Math.max(0, data.total - messages.length) : 0);

      let merged = messages;
      let baseStart = respStart;
      let replacedWholeWindow = false;
      if (canPreserve && owned.length) {
        const rec = reconcileRefreshedMessages(owned, messages, {
          existingBeforeCursor: Number.isInteger(pagingNow.beforeCursor) ? pagingNow.beforeCursor : null,
          incomingBeforeCursor: respStart,
          existingTotal: Number.isInteger(pagingNow.total) ? pagingNow.total : null,
          incomingTotal: Number.isInteger(data?.total) ? data.total : null,
          incomingTurnIndex: Array.isArray(data?.turnIndex) ? data.turnIndex : null,
        });
        merged = rec.messages;
        baseStart = rec.beforeCursor;
        if (rec.mode === 'replace') {
          replacedWholeWindow = true;
          // 白名单不满足引发整份替换：立即中止同窗格在飞 older 并推进其代次
          abortHistoryLaneInStore(get, set, tab, 'older');
        }
      }

      const trimmed = trimRecentMessages(merged, HISTORY_LOADED_MAX);
      const start = Math.max(0, baseStart + trimmed.dropped);
      const pagingFlags = replacedWholeWindow
        ? { loading: false, capped: trimmed.dropped > 0 || trimmed.messages.length >= HISTORY_LOADED_MAX }
        : resolveHistoryPagingFlags(pagingNow, sessionId, {
            capped: trimmed.dropped > 0 || trimmed.messages.length >= HISTORY_LOADED_MAX,
          });
      const nextPaging = {
        sessionId,
        hasMore: start > 0,
        beforeCursor: start,
        loaded: trimmed.messages.length,
        total: Number.isInteger(data?.total) ? data.total : (start + trimmed.messages.length),
        loading: pagingFlags.loading,
        capped: start > 0 && pagingFlags.capped,
        anchorMode: false,
        hasNewer: false,
      };

      const turnIndexData = (data && !Array.isArray(data) && Array.isArray(data.turnIndex))
        ? {
            sessionId,
            turnIndex: data.turnIndex,
            turnIndexTotal: Number.isInteger(data.turnIndexTotal) ? data.turnIndexTotal : data.turnIndex.length,
            turnIndexTruncated: data.turnIndexTruncated === true,
          }
        : null;

      get().setPaneMessages(tab, trimmed.messages, sessionId);
      set({
        historyLoadByTab: withHistoryLoad(get(), tab, { sessionId, ok: true }),
        ...(turnIndexData ? { paneTurnIndexByTab: withPaneTurnIndex(get(), tab, turnIndexData) } : {}),
      });
      get().setHistoryPaging(tab, nextPaging);

      if (data && !Array.isArray(data)) {
        if (data.usageTotals) {
          set((s) => ({ usageTotalsBySession: { ...s.usageTotalsBySession, [sessionId]: data.usageTotals } }));
        }
        if (data.historyStats) {
          set((s) => ({ historyStatsBySession: { ...s.historyStatsBySession, [sessionId]: data.historyStats } }));
        }
        if (data.inheritanceSummary && typeof data.inheritanceSummary === 'object') {
          set((s) => ({ inheritanceSummaryBySession: { ...s.inheritanceSummaryBySession, [sessionId]: data.inheritanceSummary } }));
        } else {
          set((s) => {
            if (!Object.prototype.hasOwnProperty.call(s.inheritanceSummaryBySession || {}, sessionId)) return s;
            const next = { ...s.inheritanceSummaryBySession };
            delete next[sessionId];
            return { inheritanceSummaryBySession: next };
          });
        }
      }

      // 常规尾页 200 成对原子更新缓存的 tailVersion 与 tailRequestLimit
      const latestSt = get();
      sessionHistoryCache.put(
        projectHash,
        sessionId,
        {
          messages: trimmed.messages,
          paging: nextPaging,
          turnIndex: turnIndexData?.turnIndex ?? latestSt.paneTurnIndexByTab?.[tab]?.turnIndex ?? null,
          turnIndexTotal: turnIndexData?.turnIndexTotal ?? latestSt.paneTurnIndexByTab?.[tab]?.turnIndexTotal ?? null,
          turnIndexTruncated: turnIndexData?.turnIndexTruncated ?? latestSt.paneTurnIndexByTab?.[tab]?.turnIndexTruncated ?? false,
          usageTotals: (data && !Array.isArray(data) && data.usageTotals) ? data.usageTotals : latestSt.usageTotalsBySession?.[sessionId] ?? null,
          historyStats: (data && !Array.isArray(data) && data.historyStats) ? data.historyStats : latestSt.historyStatsBySession?.[sessionId] ?? null,
          inheritanceSummary: (data && !Array.isArray(data) && data.inheritanceSummary && typeof data.inheritanceSummary === 'object')
            ? data.inheritanceSummary
            : null,
          tailVersion: (data && !Array.isArray(data) && typeof data.historyVersion === 'string') ? data.historyVersion : null,
          tailRequestLimit: requestLimit,
          dirty: false,
        },
        { reqScopeEpoch },
      );

      if (!silent) set({ loading: false });
      else if (tab === 0 && get().loading) set({ loading: false });
      return true;
    } catch (err) {
      if (ctrl.signal.aborted || !stillCurrent()) return abandon();
      noteHistoryLoadFailure(get, set, tab, sessionId, 'failed');
      if (!silent) set({ error: err.message, loading: false });
      else if (tab === 0 && get().loading) set({ loading: false });
      return false;
    } finally {
      endHistoryRequest(tab, 'refresh', ctrl);
    }
  },

  loadOlderMessages: async (sessionId, projectHash, opts = {}) => {
    const tab = Number.isInteger(opts.tab) && opts.tab >= 0 && opts.tab <= 5 ? opts.tab : 0;
    const st = get();
    // 三线互斥矩阵：若本窗格有在飞 jump 则直接让路
    if (hasLiveHistoryJump(st, tab, sessionId)) return false;
    const paging = st.historyPagingByTab?.[tab] || null;
    if (!paging || paging.sessionId !== sessionId || paging.loading || paging.capped || !paging.hasMore) return false;
    if (st.paneSessions[tab]?.sessionId !== sessionId) return false;
    if (hasPendingDelete(st.pendingDeleteSessions, sessionId) || isRecentlyDeleted(sessionId)) return false;
    const cursor = Number.isInteger(paging.beforeCursor) ? paging.beforeCursor : null;
    if (cursor === null || cursor <= 0) return false;

    const reqBefore = cursor;
    const reqTotal = Number.isInteger(paging.total) ? paging.total : null;
    const wasAnchorMode = paging.anchorMode === true;
    const reqScopeEpoch = sessionHistoryCache.getScopeEpoch();

    const req = nextHistoryRequestSeq(get().historyReqSeqByTab, tab, sessionId, 'older');
    const ctrl = beginHistoryRequest(tab, 'older', sessionId, req.seq);
    set({ historyReqSeqByTab: req.seqs });
    get().setHistoryPaging(tab, { ...paging, loading: true });

    const stillCurrent = () => isHistoryRequestCurrent(get().historyReqSeqByTab, tab, sessionId, 'older', req.seq)
      && get().paneSessions[tab]?.sessionId === sessionId
      && sessionHistoryCache.getScopeEpoch() === reqScopeEpoch;

    const fail = () => {
      const cur = get().historyPagingByTab?.[tab];
      if (!cur || cur.sessionId !== sessionId) return false;
      const curCursor = Number.isInteger(cur.beforeCursor) ? cur.beforeCursor : null;
      if (stillCurrent() || curCursor === reqBefore) {
        if (cur.loading) get().setHistoryPaging(tab, { ...cur, loading: false });
      }
      return false;
    };

    try {
      const compactParam = (get().remoteAuth?.resolved === true && get().remoteAuth?.isLocal === false) ? '&compact=1' : '';
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/messages?projectHash=${encodeURIComponent(projectHash)}&limit=${HISTORY_PAGE_SIZE}&before=${reqBefore}&includeTurnIndex=0${compactParam}`,
        { signal: ctrl.signal, cache: 'no-store' },
      );
      if (!stillCurrent()) {
        discardHistoryResponse(res, ctrl);
        return fail();
      }
      if (res.status === 401) {
        discardHistoryResponse(res, ctrl);
        handleUnauthorizedResponse(res, { source: 'loadOlderMessages' });
        return fail();
      }
      if (res.status === 403) {
        discardHistoryResponse(res, ctrl);
        applyForbiddenRevocationInStore(get, set, tab, sessionId);
        return false;
      }
      if (res.status === 404) {
        discardHistoryResponse(res, ctrl);
        applySessionNotFoundInStore(get, set, tab, sessionId, projectHash);
        return false;
      }
      if (!res.ok) {
        discardHistoryResponse(res, ctrl);
        return fail();
      }
      const data = await res.json();
      if (!stillCurrent()) return fail();

      const now = get();
      const curPaging = now.historyPagingByTab?.[tab];
      if (!curPaging || curPaging.sessionId !== sessionId) return false;

      // 落地前先验 reqBefore === curPaging.beforeCursor（防陈旧响应错拼）
      const curCursor = Number.isInteger(curPaging.beforeCursor) ? curPaging.beforeCursor : null;
      if (curCursor !== reqBefore) {
        if (curPaging.loading) get().setHistoryPaging(tab, { ...curPaging, loading: false });
        return false;
      }

      // 核验总消息数缩短（文件被外部裁剪/回滚）→ 放弃拼接并自动触发整页安全刷新
      if (Number.isInteger(data?.total) && reqTotal !== null && data.total < reqTotal) {
        get().setHistoryPaging(tab, { ...curPaging, loading: false });
        void get().fetchMessages(sessionId, projectHash, { tab, silent: true, forceReload: true });
        return false;
      }

      const page = Array.isArray(data) ? data : (Array.isArray(data?.messages) ? data.messages : []);
      if (!page.length) {
        get().setHistoryPaging(tab, { ...curPaging, loading: false, hasMore: false });
        return false;
      }

      const owned = now.paneMessagesSid[tab] === sessionId && Array.isArray(now.paneMessages[tab])
        ? now.paneMessages[tab] : [];
      const { messages: withOlder } = prependOlderMessages(owned, page);
      const pageStart = Number.isInteger(data?.beforeCursor)
        ? data.beforeCursor
        : Math.max(0, reqBefore - page.length);
      const trimmed = trimRecentMessages(withOlder, HISTORY_LOADED_MAX);
      const start = Math.max(0, pageStart + trimmed.dropped);
      const inAnchor = wasAnchorMode || curPaging.anchorMode === true;
      const mergedTotal = Number.isInteger(data?.total)
        ? Math.max(Number.isInteger(curPaging.total) ? curPaging.total : 0, data.total)
        : (Number.isInteger(curPaging.total) ? curPaging.total : (start + trimmed.messages.length));

      const nextPaging = {
        sessionId,
        hasMore: start > 0,
        beforeCursor: start,
        loaded: trimmed.messages.length,
        total: mergedTotal,
        loading: false,
        capped: start > 0 && (!!curPaging?.capped || trimmed.dropped > 0 || trimmed.messages.length >= HISTORY_LOADED_MAX),
        anchorMode: inAnchor,
        hasNewer: inAnchor ? (curPaging.hasNewer !== false) : false,
      };

      get().setPaneMessages(tab, trimmed.messages, sessionId);
      get().setHistoryPaging(tab, nextPaging);
      if (data && !Array.isArray(data)) {
        if (data.usageTotals) {
          set((s) => ({ usageTotalsBySession: { ...s.usageTotalsBySession, [sessionId]: data.usageTotals } }));
        }
        if (data.historyStats) {
          set((s) => ({ historyStatsBySession: { ...s.historyStatsBySession, [sessionId]: data.historyStats } }));
        }
        if (data.inheritanceSummary && typeof data.inheritanceSummary === 'object') {
          set((s) => ({ inheritanceSummaryBySession: { ...s.inheritanceSummaryBySession, [sessionId]: data.inheritanceSummary } }));
        }
      }

      // 非 anchorMode 写回缓存且绝对不动 tailVersion 与 tailRequestLimit；anchorMode 严禁写缓存
      if (!inAnchor) {
        sessionHistoryCache.put(
          projectHash,
          sessionId,
          {
            messages: trimmed.messages,
            paging: nextPaging,
            usageTotals: (data && !Array.isArray(data) && data.usageTotals) ? data.usageTotals : undefined,
            historyStats: (data && !Array.isArray(data) && data.historyStats) ? data.historyStats : undefined,
            inheritanceSummary: (data && !Array.isArray(data) && data.inheritanceSummary && typeof data.inheritanceSummary === 'object')
              ? data.inheritanceSummary
              : undefined,
          },
          { reqScopeEpoch, preserveTailMeta: true },
        );
      }
      return true;
    } catch {
      return fail();
    } finally {
      endHistoryRequest(tab, 'older', ctrl);
    }
  },

  // r364: 刻度条跨页跳转（三线独占：中止同窗格 refresh/older/旧 jump；优先连续 untilUuid <=16MiB/2000，超限一步切 anchorUuid；
  //       anchorMode 点末尾区退回常规尾页并遇 8MiB 截断时同代次接力 untilUuid -> anchorUuid）。
  jumpToHistoryTurn: async (sessionId, projectHash, targetTurn, opts = {}) => {
    const tab = Number.isInteger(opts.tab) && opts.tab >= 0 && opts.tab <= 5 ? opts.tab : 0;
    const targetUuid = typeof targetTurn === 'string' ? targetTurn : targetTurn?.uuid;
    if (!sessionId || !projectHash || !targetUuid) return { ok: false, reason: 'invalid' };
    if (get().paneSessions[tab]?.sessionId !== sessionId) return { ok: false, reason: 'stale' };

    const stNow = get();
    const curMsgs = stNow.paneMessagesSid?.[tab] === sessionId && Array.isArray(stNow.paneMessages?.[tab])
      ? stNow.paneMessages[tab] : [];
    if (curMsgs.some((m) => m?.uuid === targetUuid)) {
      abortHistoryLaneInStore(get, set, tab, 'jump');
      return { ok: true, mode: 'local', targetUuid };
    }

    // 独占窗格写权：立即中止同窗格在飞 refresh / older / 旧 jump 并推进三线代次
    abortHistoryLaneInStore(get, set, tab, 'refresh');
    abortHistoryLaneInStore(get, set, tab, 'older');

    const reqScopeEpoch = sessionHistoryCache.getScopeEpoch();
    const jumpReq = nextHistoryJumpSeq(get().historyJumpSeqByTab, tab, sessionId);
    const ctrl = beginHistoryRequest(tab, 'jump', sessionId, jumpReq.seq);
    set({
      historyJumpSeqByTab: jumpReq.seqs,
      historyJumpStateByTab: withHistoryJumpState(get(), tab, { sessionId, targetUuid }),
    });

    const stillJumpCurrent = () => isHistoryJumpCurrent(get().historyJumpSeqByTab, tab, sessionId, jumpReq.seq)
      && get().paneSessions[tab]?.sessionId === sessionId
      && sessionHistoryCache.getScopeEpoch() === reqScopeEpoch;

    const applyRegularTailResult = (data, reqLimit) => {
      const msgs = Array.isArray(data?.messages) ? data.messages : [];
      const start = Number.isInteger(data?.beforeCursor)
        ? data.beforeCursor
        : (Number.isInteger(data?.total) ? Math.max(0, data.total - msgs.length) : 0);
      const nextPaging = {
        sessionId,
        hasMore: data?.hasMore === true || start > 0,
        beforeCursor: data?.beforeCursor ?? (msgs.length ? start : null),
        loaded: msgs.length,
        total: Number.isInteger(data?.total) ? data.total : (start + msgs.length),
        loading: false,
        capped: start > 0 && msgs.length >= HISTORY_LOADED_MAX,
        anchorMode: false,
        hasNewer: false,
      };
      const turnIndexData = Array.isArray(data?.turnIndex)
        ? {
            sessionId,
            turnIndex: data.turnIndex,
            turnIndexTotal: Number.isInteger(data.turnIndexTotal) ? data.turnIndexTotal : data.turnIndex.length,
            turnIndexTruncated: data.turnIndexTruncated === true,
          }
        : null;
      get().setPaneMessages(tab, msgs, sessionId);
      set({
        historyLoadByTab: withHistoryLoad(get(), tab, { sessionId, ok: true }),
        ...(turnIndexData ? { paneTurnIndexByTab: withPaneTurnIndex(get(), tab, turnIndexData) } : {}),
      });
      get().setHistoryPaging(tab, nextPaging);
      if (data?.usageTotals) {
        set((s) => ({ usageTotalsBySession: { ...s.usageTotalsBySession, [sessionId]: data.usageTotals } }));
      }
      if (data?.historyStats) {
        set((s) => ({ historyStatsBySession: { ...s.historyStatsBySession, [sessionId]: data.historyStats } }));
      }
      if (data?.inheritanceSummary && typeof data.inheritanceSummary === 'object') {
        set((s) => ({ inheritanceSummaryBySession: { ...s.inheritanceSummaryBySession, [sessionId]: data.inheritanceSummary } }));
      } else {
        set((s) => {
          if (!Object.prototype.hasOwnProperty.call(s.inheritanceSummaryBySession || {}, sessionId)) return s;
          const next = { ...s.inheritanceSummaryBySession };
          delete next[sessionId];
          return { inheritanceSummaryBySession: next };
        });
      }
      sessionHistoryCache.put(
        projectHash,
        sessionId,
        {
          messages: msgs,
          paging: nextPaging,
          turnIndex: turnIndexData?.turnIndex ?? get().paneTurnIndexByTab?.[tab]?.turnIndex ?? null,
          turnIndexTotal: turnIndexData?.turnIndexTotal ?? get().paneTurnIndexByTab?.[tab]?.turnIndexTotal ?? null,
          turnIndexTruncated: turnIndexData?.turnIndexTruncated ?? get().paneTurnIndexByTab?.[tab]?.turnIndexTruncated ?? false,
          usageTotals: data?.usageTotals ?? get().usageTotalsBySession?.[sessionId] ?? null,
          historyStats: data?.historyStats ?? get().historyStatsBySession?.[sessionId] ?? null,
          inheritanceSummary: (data?.inheritanceSummary && typeof data.inheritanceSummary === 'object')
            ? data.inheritanceSummary
            : null,
          tailVersion: typeof data?.historyVersion === 'string' ? data.historyVersion : null,
          tailRequestLimit: reqLimit,
          dirty: false,
        },
        { reqScopeEpoch },
      );
      return { msgs, nextPaging };
    };

    const applyAnchorResult = (data) => {
      const msgs = Array.isArray(data?.messages) ? data.messages : [];
      const start = Number.isInteger(data?.beforeCursor)
        ? data.beforeCursor
        : (Number.isInteger(data?.total) ? Math.max(0, data.total - msgs.length) : 0);
      const isAnchor = data?.anchorMode === true;
      const hasNewer = isAnchor && data?.hasNewer === true;
      const nextPaging = {
        sessionId,
        hasMore: data?.hasMore === true || start > 0,
        beforeCursor: data?.beforeCursor ?? (msgs.length ? start : null),
        loaded: msgs.length,
        total: Number.isInteger(data?.total) ? data.total : (start + msgs.length),
        loading: false,
        capped: false,
        anchorMode: isAnchor,
        hasNewer,
      };
      get().setPaneMessages(tab, msgs, sessionId);
      set({ historyLoadByTab: withHistoryLoad(get(), tab, { sessionId, ok: true }) });
      get().setHistoryPaging(tab, nextPaging);
      if (data?.usageTotals) {
        set((s) => ({ usageTotalsBySession: { ...s.usageTotalsBySession, [sessionId]: data.usageTotals } }));
      }
      if (data?.historyStats) {
        set((s) => ({ historyStatsBySession: { ...s.historyStatsBySession, [sessionId]: data.historyStats } }));
      }
      // anchorMode === true 严禁写入常规缓存
      return {
        ok: data?.anchorFound !== false,
        mode: isAnchor ? 'anchor' : 'tail',
        targetUuid,
      };
    };

    const fetchJsonWithGuard = async (url) => {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      if (!stillJumpCurrent()) {
        discardHistoryResponse(res, ctrl);
        return null;
      }
      if (res.status === 401) {
        discardHistoryResponse(res, ctrl);
        handleUnauthorizedResponse(res, { source: 'jumpToMessage' });
        return null;
      }
      if (res.status === 403) {
        discardHistoryResponse(res, ctrl);
        applyForbiddenRevocationInStore(get, set, tab, sessionId);
        return null;
      }
      if (res.status === 404) {
        discardHistoryResponse(res, ctrl);
        applySessionNotFoundInStore(get, set, tab, sessionId, projectHash);
        return null;
      }
      if (!res.ok) {
        discardHistoryResponse(res, ctrl);
        return null;
      }
      const data = await res.json();
      if (!stillJumpCurrent()) return null;
      return data;
    };

    const runAnchorFetch = async () => {
      const compactParam = (get().remoteAuth?.resolved === true && get().remoteAuth?.isLocal === false) ? '&compact=1' : '';
      const data = await fetchJsonWithGuard(
        `/api/sessions/${encodeURIComponent(sessionId)}/messages?projectHash=${encodeURIComponent(projectHash)}&limit=${HISTORY_PAGE_SIZE}&anchorUuid=${encodeURIComponent(targetUuid)}&includeTurnIndex=0${compactParam}`,
      );
      if (!data) return { ok: false, reason: 'aborted' };
      return applyAnchorResult(data);
    };

    const runUntilFetch = async (beforeCursor, ownedBase, reqTotal = null) => {
      const reqBefore = beforeCursor;
      const compactParam = (get().remoteAuth?.resolved === true && get().remoteAuth?.isLocal === false) ? '&compact=1' : '';
      const data = await fetchJsonWithGuard(
        `/api/sessions/${encodeURIComponent(sessionId)}/messages?projectHash=${encodeURIComponent(projectHash)}&limit=${HISTORY_PAGE_SIZE}&before=${reqBefore}&untilUuid=${encodeURIComponent(targetUuid)}&includeTurnIndex=0${compactParam}`,
      );
      if (!data) return { ok: false, reason: 'aborted' };
      if (data.anchorFound === false) {
        return { ok: false, reason: 'not_found' };
      }
      if (data.untilReached === true) {
        // r364: 落地前与 loadOlderMessages 同口径复核游标与总条数缩短，防止并发裁剪/改写拼出断层双时间线并污染缓存
        const curPaging = get().historyPagingByTab?.[tab] || null;
        const curCursor = Number.isInteger(curPaging?.beforeCursor) ? curPaging.beforeCursor : null;
        const cursorDrifted = !curPaging || curPaging.sessionId !== sessionId || curCursor !== reqBefore;
        const totalShortened = Number.isInteger(data.total) && Number.isInteger(reqTotal) && data.total < reqTotal;
        if (cursorDrifted || totalShortened) {
          void get().fetchMessages(sessionId, projectHash, { tab, silent: true, forceReload: true });
          return { ok: false, reason: totalShortened ? 'shortened' : 'stale_cursor' };
        }

        const pageMsgs = Array.isArray(data.messages) ? data.messages : [];
        const { messages: combined } = prependOlderMessages(ownedBase, pageMsgs);
        const pageStart = Number.isInteger(data.beforeCursor) ? data.beforeCursor : Math.max(0, reqBefore - pageMsgs.length);
        const trimmed = trimRecentMessages(combined, HISTORY_LOADED_MAX);
        const start = Math.max(0, pageStart + trimmed.dropped);
        const mergedTotal = Number.isInteger(data.total)
          ? Math.max(Number.isInteger(reqTotal) ? reqTotal : 0, data.total)
          : (Number.isInteger(reqTotal) ? reqTotal : (start + trimmed.messages.length));
        const nextPaging = {
          sessionId,
          hasMore: start > 0,
          beforeCursor: trimmed.messages.length ? start : null,
          loaded: trimmed.messages.length,
          total: mergedTotal,
          loading: false,
          capped: start > 0 && (trimmed.dropped > 0 || trimmed.messages.length >= HISTORY_LOADED_MAX),
          anchorMode: false,
          hasNewer: false,
        };
        get().setPaneMessages(tab, trimmed.messages, sessionId);
        set({ historyLoadByTab: withHistoryLoad(get(), tab, { sessionId, ok: true }) });
        get().setHistoryPaging(tab, nextPaging);
        if (data.usageTotals) {
          set((s) => ({ usageTotalsBySession: { ...s.usageTotalsBySession, [sessionId]: data.usageTotals } }));
        }
        if (data.historyStats) {
          set((s) => ({ historyStatsBySession: { ...s.historyStatsBySession, [sessionId]: data.historyStats } }));
        }
        if (data.inheritanceSummary && typeof data.inheritanceSummary === 'object') {
          set((s) => ({ inheritanceSummaryBySession: { ...s.inheritanceSummaryBySession, [sessionId]: data.inheritanceSummary } }));
        }
        sessionHistoryCache.put(
          projectHash,
          sessionId,
          {
            messages: trimmed.messages,
            paging: nextPaging,
            inheritanceSummary: (data.inheritanceSummary && typeof data.inheritanceSummary === 'object')
              ? data.inheritanceSummary
              : undefined,
          },
          { reqScopeEpoch, preserveTailMeta: true },
        );
        return { ok: true, mode: 'until', targetUuid };
      }
      // 超过 16 MiB 或 2000 条单跳上限 → 自动一步降级为 anchorUuid
      return runAnchorFetch();
    };

    try {
      const pagingNow = get().historyPagingByTab?.[tab] || null;
      const inAnchorNow = Boolean(pagingNow && pagingNow.sessionId === sessionId && pagingNow.anchorMode === true);
      const totalMsgs = Number.isInteger(pagingNow?.total) ? pagingNow.total : 0;
      const targetMsgIdx = Number.isInteger(targetTurn?.msgIndex) ? targetTurn.msgIndex : null;
      const tabTurnData = get().paneTurnIndexByTab?.[tab] || null;
      const turnList = tabTurnData?.sessionId === sessionId && Array.isArray(tabTurnData.turnIndex)
        ? tabTurnData.turnIndex : [];
      const isNearTail = (totalMsgs > 0 && targetMsgIdx !== null && (totalMsgs - targetMsgIdx) <= HISTORY_PAGE_SIZE)
        || (turnList.length > 0 && turnList.slice(-3).some((t) => t?.uuid === targetUuid));

      // 场景 1：处于 anchorMode 且点击末尾区回合 → 退回常规尾页；若尾页因 8MiB 截断不含目标，同代次接力 untilUuid -> anchorUuid
      if (inAnchorNow && isNearTail) {
        const compactParam = (get().remoteAuth?.resolved === true && get().remoteAuth?.isLocal === false) ? '&compact=1' : '';
        const tailData = await fetchJsonWithGuard(
          `/api/sessions/${encodeURIComponent(sessionId)}/messages?projectHash=${encodeURIComponent(projectHash)}&limit=${HISTORY_PAGE_SIZE}&includeTurnIndex=1${compactParam}`,
        );
        if (!tailData) return { ok: false, reason: 'aborted' };
        const { msgs: tailMsgs, nextPaging: tailPaging } = applyRegularTailResult(tailData, HISTORY_PAGE_SIZE);
        if (tailMsgs.some((m) => m?.uuid === targetUuid)) {
          return { ok: true, mode: 'tail', targetUuid };
        }
        const tailBefore = Number.isInteger(tailPaging.beforeCursor) ? tailPaging.beforeCursor : null;
        if (tailBefore !== null && tailBefore > 0 && (targetMsgIdx === null || (tailBefore - targetMsgIdx) <= HISTORY_LOADED_MAX)) {
          return await runUntilFetch(tailBefore, tailMsgs, tailPaging.total);
        }
        return await runAnchorFetch();
      }

      // 场景 2：常规态且目标位于当前 beforeCursor 左侧 <= 2000 条内 → 单跳 untilUuid（超 16MiB 自动切 anchorUuid）
      const curBefore = Number.isInteger(pagingNow?.beforeCursor) ? pagingNow.beforeCursor : null;
      const curTotal = Number.isInteger(pagingNow?.total) ? pagingNow.total : null;
      if (
        !inAnchorNow
        && curBefore !== null
        && curBefore > 0
        && targetMsgIdx !== null
        && targetMsgIdx < curBefore
        && (curBefore - targetMsgIdx) <= HISTORY_LOADED_MAX
        && (curMsgs.length + (curBefore - targetMsgIdx)) <= HISTORY_LOADED_MAX
      ) {
        return await runUntilFetch(curBefore, curMsgs, curTotal);
      }

      // 场景 3：超远距离或 anchorMode 窗外早/中期回合 → 一步直达 anchorUuid
      return await runAnchorFetch();
    } catch {
      return { ok: false, reason: 'error' };
    } finally {
      endHistoryRequest(tab, 'jump', ctrl);
      if (isHistoryJumpCurrent(get().historyJumpSeqByTab, tab, sessionId, jumpReq.seq)) {
        set({ historyJumpStateByTab: withHistoryJumpState(get(), tab, null) });
      }
    }
  },

  // r364: 退出 anchorMode 返回常规最新尾页（三线独占：中止本窗格全部在飞 refresh/older/jump）。
  exitAnchorToTail: async (sessionId, projectHash, opts = {}) => {
    const tab = Number.isInteger(opts.tab) && opts.tab >= 0 && opts.tab <= 5 ? opts.tab : 0;
    if (!sessionId || !projectHash) return { ok: false, error: '缺少会话参数' };
    if (get().paneSessions[tab]?.sessionId !== sessionId) return { ok: false, error: '会话已切换' };

    abortHistoryLaneInStore(get, set, tab, 'refresh');
    abortHistoryLaneInStore(get, set, tab, 'older');

    const reqScopeEpoch = sessionHistoryCache.getScopeEpoch();
    const jumpReq = nextHistoryJumpSeq(get().historyJumpSeqByTab, tab, sessionId);
    const ctrl = beginHistoryRequest(tab, 'jump', sessionId, jumpReq.seq);
    set({
      historyJumpSeqByTab: jumpReq.seqs,
      historyJumpStateByTab: withHistoryJumpState(get(), tab, { sessionId, targetUuid: '__tail__' }),
    });

    const stillJumpCurrent = () => isHistoryJumpCurrent(get().historyJumpSeqByTab, tab, sessionId, jumpReq.seq)
      && get().paneSessions[tab]?.sessionId === sessionId
      && sessionHistoryCache.getScopeEpoch() === reqScopeEpoch;

    try {
      const compactParam = (get().remoteAuth?.resolved === true && get().remoteAuth?.isLocal === false) ? '&compact=1' : '';
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/messages?projectHash=${encodeURIComponent(projectHash)}&limit=${HISTORY_PAGE_SIZE}&includeTurnIndex=1${compactParam}`,
        { signal: ctrl.signal, cache: 'no-store' },
      );
      if (!stillJumpCurrent()) {
        discardHistoryResponse(res, ctrl);
        return { ok: false, error: '请求已取消' };
      }
      if (res.status === 401) {
        discardHistoryResponse(res, ctrl);
        handleUnauthorizedResponse(res, { source: 'returnToLatest' });
        return { ok: false, reason: 'unauthorized', error: '登录态已失效，请重新登录' };
      }
      if (res.status === 403) {
        discardHistoryResponse(res, ctrl);
        applyForbiddenRevocationInStore(get, set, tab, sessionId);
        return { ok: false, reason: 'forbidden', error: '当前访问权限受限，无法返回最新对话' };
      }
      if (res.status === 404) {
        discardHistoryResponse(res, ctrl);
        applySessionNotFoundInStore(get, set, tab, sessionId, projectHash);
        return { ok: false, reason: 'not_found', error: '目标会话已不存在' };
      }
      if (!res.ok) {
        discardHistoryResponse(res, ctrl);
        return { ok: false, error: `返回最新对话失败（HTTP ${res.status}）` };
      }
      const data = await res.json();
      if (!stillJumpCurrent()) return { ok: false, error: '请求已取消' };

      const msgs = Array.isArray(data?.messages) ? data.messages : [];
      const start = Number.isInteger(data?.beforeCursor)
        ? data.beforeCursor
        : (Number.isInteger(data?.total) ? Math.max(0, data.total - msgs.length) : 0);
      const nextPaging = {
        sessionId,
        hasMore: data?.hasMore === true || start > 0,
        beforeCursor: data?.beforeCursor ?? (msgs.length ? start : null),
        loaded: msgs.length,
        total: Number.isInteger(data?.total) ? data.total : (start + msgs.length),
        loading: false,
        capped: start > 0 && msgs.length >= HISTORY_LOADED_MAX,
        anchorMode: false,
        hasNewer: false,
      };
      const turnIndexData = Array.isArray(data?.turnIndex)
        ? {
            sessionId,
            turnIndex: data.turnIndex,
            turnIndexTotal: Number.isInteger(data.turnIndexTotal) ? data.turnIndexTotal : data.turnIndex.length,
            turnIndexTruncated: data.turnIndexTruncated === true,
          }
        : null;

      get().setPaneMessages(tab, msgs, sessionId);
      set({
        historyLoadByTab: withHistoryLoad(get(), tab, { sessionId, ok: true }),
        ...(turnIndexData ? { paneTurnIndexByTab: withPaneTurnIndex(get(), tab, turnIndexData) } : {}),
      });
      get().setHistoryPaging(tab, nextPaging);
      if (data?.usageTotals) {
        set((s) => ({ usageTotalsBySession: { ...s.usageTotalsBySession, [sessionId]: data.usageTotals } }));
      }
      if (data?.historyStats) {
        set((s) => ({ historyStatsBySession: { ...s.historyStatsBySession, [sessionId]: data.historyStats } }));
      }
      if (data?.inheritanceSummary && typeof data.inheritanceSummary === 'object') {
        set((s) => ({ inheritanceSummaryBySession: { ...s.inheritanceSummaryBySession, [sessionId]: data.inheritanceSummary } }));
      } else {
        set((s) => {
          if (!Object.prototype.hasOwnProperty.call(s.inheritanceSummaryBySession || {}, sessionId)) return s;
          const next = { ...s.inheritanceSummaryBySession };
          delete next[sessionId];
          return { inheritanceSummaryBySession: next };
        });
      }
      sessionHistoryCache.put(
        projectHash,
        sessionId,
        {
          messages: msgs,
          paging: nextPaging,
          turnIndex: turnIndexData?.turnIndex ?? get().paneTurnIndexByTab?.[tab]?.turnIndex ?? null,
          turnIndexTotal: turnIndexData?.turnIndexTotal ?? get().paneTurnIndexByTab?.[tab]?.turnIndexTotal ?? null,
          turnIndexTruncated: turnIndexData?.turnIndexTruncated ?? get().paneTurnIndexByTab?.[tab]?.turnIndexTruncated ?? false,
          usageTotals: data?.usageTotals ?? get().usageTotalsBySession?.[sessionId] ?? null,
          historyStats: data?.historyStats ?? get().historyStatsBySession?.[sessionId] ?? null,
          inheritanceSummary: (data?.inheritanceSummary && typeof data.inheritanceSummary === 'object')
            ? data.inheritanceSummary
            : null,
          tailVersion: typeof data?.historyVersion === 'string' ? data.historyVersion : null,
          tailRequestLimit: HISTORY_PAGE_SIZE,
          dirty: false,
        },
        { reqScopeEpoch },
      );
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || '返回最新对话失败' };
    } finally {
      endHistoryRequest(tab, 'jump', ctrl);
      if (isHistoryJumpCurrent(get().historyJumpSeqByTab, tab, sessionId, jumpReq.seq)) {
        set({ historyJumpStateByTab: withHistoryJumpState(get(), tab, null) });
      }
    }
  },

  // Fetch current model
  fetchModel: async () => {
    try {
      const res = await fetch('/api/model');
      if (handleUnauthorizedResponse(res, { source: 'fetchModel' })) return;
      if (!res.ok) return;
      const data = await res.json();
      // 判官4:异常响应(无 model 字段)不把 currentModel 打成 undefined ——
      // 顶栏 ModelSelector 以 !currentModel 早退,会整个消失。
      if (data.model) set({ currentModel: data.model });
      set({ availableModels: Array.isArray(data.available) ? data.available : [] });
      // r10-9:当前 provider 的每模型思考能力声明(EffortSelector 按当前模型自适应)。
      set({ modelEffortMeta: (data.modelMeta && typeof data.modelMeta === 'object' && !Array.isArray(data.modelMeta)) ? data.modelMeta : null });
      // 手机批#3:providerName 一并写入(桌面由 ModelSelector 的 load 写;手机端不挂
      // ModelSelector,菜单里"当前 Provider"的显示靠这里)。
      if (data.provider != null) set({ providerName: data.provider });
      // effort 显示:用户没在 GUI 显式选过(localStorage 空)时,用 settings.json 的默认
      // 思考强度(CLAUDE_CODE_EFFORT_LEVEL)显示,免得"settings 设了 high 却显示默认"。
      // 用户在 GUI 选过则尊重其选择(localStorage 有值,不覆盖)。
      try {
        const defEffort = sanitizeGlobalEffort(data.defaultEffort);
        if (!readGlobalEffort() && defEffort) set({ effort: defEffort });
        set({ defaultEffort: defEffort }); // 判官建议:三个 /api/model 消费点同步此字段,防文案短暂陈旧
      } catch {}
    } catch {}
  },

  // Detect active provider (anthropic / deepseek / mimo / ...) from
  // ~/.claude/settings.json env. Used by pricing.js so cost is computed
  // against the real upstream, not the Claude-shaped display name.
  fetchProvider: async () => {
    if (get().remoteAccessProfile === 'readonly-approve') return;
    try {
      const res = await fetch('/api/provider');
      if (handleUnauthorizedResponse(res, { source: 'fetchProvider' })) return;
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.providerHint) {
        set({ currentProvider: data });
      }
    } catch {}
    // r76:顺带把已配置 provider 行(名字 + 模型清单)拉进 store,供助手气泡头解析
    // 该署哪个名字。搭在 fetchProvider 上是为了不新增调用点 —— 它的四个触发口
    // (挂载 / cgui:provider-change / ws 重连 / 回前台)正好就是 provider 可能变的全部时机。
    // r125:经 fetchProviderList 走(在途复用 + 最近一次成功结果缓存),与三处列表加载同一入口。
    try {
      const d = await fetchProviderList();
      set({ providerRows: mergeProviderLists(d || {}) });
    } catch {}
    // r151a:同一批触发口(挂载 / provider 变化 / 重连 / 回前台)顺带刷新审核状态。
    get().fetchAutoAuditStatus();
  },

  fetchAutoAuditStatus: async () => {
    const seq = ++autoAuditSeq;
    try {
      const res = await fetch('/api/auto-audit/status');
      if (!res.ok) return;
      const data = await res.json();
      if (seq === autoAuditSeq && data && typeof data === 'object' && typeof data.official === 'boolean') set({ autoAuditStatus: data });
    } catch {}
  },
  setAutoAuditStatus: (status) => {
    if (!status || typeof status !== 'object' || typeof status.official !== 'boolean') return;
    autoAuditSeq += 1;
    set({ autoAuditStatus: status });
  },
  // 总开关变化(WS third-party-auto):有状态就就地改 enabled;还没状态就去拉一次。
  setThirdPartyAutoEnabled: (enabled) => {
    const cur = get().autoAuditStatus;
    if (!cur) { get().fetchAutoAuditStatus(); return; }
    autoAuditSeq += 1;
    set({ autoAuditStatus: { ...cur, enabled: enabled === true } });
  },

  // Set model (just updates local state, API call happens via ModelSelector)
  setModel: (modelId) => {
    set({ currentModel: modelId });
    // Persist to server
    fetch('/api/model', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId }),
    }).catch(() => {});
  },

  // ── r345: 支线会话（Side Branch Sessions）状态管理、统一分屏与带回核验 ────────
  showSideBranchNotice: (notice) => {
    if (!notice || !notice.text) return;
    set({
      sideBranchNotice: {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        tone: notice.tone || 'warn',
        text: String(notice.text),
        copyText: typeof notice.copyText === 'string' ? notice.copyText : null,
        actions: Array.isArray(notice.actions) ? notice.actions : [],
      },
    });
  },
  dismissSideBranchNotice: () => set({ sideBranchNotice: null }),

  hydrateSideBranches: async () => {
    try {
      const res = await fetch('/api/side-branches', { cache: 'no-store' });
      if (handleUnauthorizedResponse(res, { source: 'hydrateSideBranches' })) return null;
      if (!res.ok) return null;
      const data = await res.json();
      if (!data?.ok || !data.branches || typeof data.branches !== 'object') return null;
      const map = {};
      const poisonKeys = new Set(['__proto__', 'constructor', 'prototype']);
      for (const [k, v] of Object.entries(data.branches)) {
        if (poisonKeys.has(k) || !v || typeof v !== 'object') continue;
        const sid = String(v.sessionId || k || '').toLowerCase();
        if (!sid || poisonKeys.has(sid)) continue;
        const pid = String(v.parentSessionId || '').toLowerCase();
        map[sid] = { ...v, sessionId: sid, parentSessionId: poisonKeys.has(pid) ? '' : pid };
      }
      set({ sideBranchesById: map });
      return map;
    } catch {
      return null;
    }
  },

  applySideBranchDelta: (ev) => {
    if (!ev || typeof ev !== 'object') return;
    const poisonKeys = new Set(['__proto__', 'constructor', 'prototype']);
    if (ev.op === 'upsert' && ev.branch?.sessionId) {
      const sid = String(ev.branch.sessionId).toLowerCase();
      if (!sid || poisonKeys.has(sid)) return;
      const pid = String(ev.branch.parentSessionId || '').toLowerCase();
      const norm = {
        ...ev.branch,
        sessionId: sid,
        parentSessionId: poisonKeys.has(pid) ? '' : pid,
      };
      set((s) => ({
        sideBranchesById: { ...s.sideBranchesById, [sid]: norm },
      }));
      return;
    }
    if (ev.op === 'remove' && ev.sessionId) {
      const rawSid = String(ev.sessionId);
      const sid = rawSid.toLowerCase();
      if (!sid || poisonKeys.has(sid)) return;
      const prevSt = get();
      const prevBranch = prevSt.sideBranchesById?.[sid] || null;
      sessionHistoryCache.invalidateSession(rawSid);
      if (sid !== rawSid) sessionHistoryCache.invalidateSession(sid);
      set((s) => {
        const hasBranch = Object.prototype.hasOwnProperty.call(s.sideBranchesById, sid);
        const inhMap = s.inheritanceSummaryBySession || {};
        const matchedInhKeys = Object.keys(inhMap).filter((k) => k.toLowerCase() === sid);
        if (!hasBranch && matchedInhKeys.length === 0) return s;
        const patch = {};
        if (hasBranch) {
          const next = { ...s.sideBranchesById };
          delete next[sid];
          patch.sideBranchesById = next;
        }
        if (matchedInhKeys.length > 0) {
          const nextInh = { ...inhMap };
          for (const k of matchedInhKeys) delete nextInh[k];
          patch.inheritanceSummaryBySession = nextInh;
        }
        return patch;
      });
      // r365: 收到 side-branches:delta { op: 'remove' }（如另一标签页升格）时，若顶层列表缺该 sessionId 则补一次轻量刷新
      const targetPh = prevBranch?.projectHash || prevSt.selectedProject?.hash || null;
      if (targetPh) {
        const list = prevSt.sessionsByProject?.[targetPh];
        const hasInList = Array.isArray(list) && list.some((s) => s?.sessionId?.toLowerCase() === sid);
        if (!hasInList) {
          void get().fetchSessionsForPanel?.(targetPh).catch(() => {});
        }
      }
      return;
    }
    if (ev.op === 'detach') {
      const ids = Array.isArray(ev.detachedIds)
        ? ev.detachedIds.map((x) => String(x).toLowerCase()).filter((id) => id && !poisonKeys.has(id))
        : [];
      const rawPid = typeof ev.parentSessionId === 'string' ? ev.parentSessionId.toLowerCase() : '';
      const pid = rawPid && !poisonKeys.has(rawPid) ? rawPid : '';
      set((s) => {
        let changed = false;
        const next = { ...s.sideBranchesById };
        for (const id of ids) {
          if (Object.prototype.hasOwnProperty.call(next, id)) {
            delete next[id];
            changed = true;
          }
        }
        if (pid) {
          for (const [k, v] of Object.entries(next)) {
            if (poisonKeys.has(k)) continue;
            if (v?.parentSessionId === pid) {
              delete next[k];
              changed = true;
            }
          }
        }
        return changed ? { sideBranchesById: next } : s;
      });
    }
  },

  createSideBranch: async ({
    parentSessionId,
    projectHash,
    upToUuid,
    title,
    notifyParent,
    noTools,
  } = {}) => {
    const srcKey = String(parentSessionId || '').toLowerCase();
    if (!srcKey || !projectHash) {
      return { ok: false, code: 'SIDE_BRANCH_INVALID_INPUT', error: '缺少来源会话或工作区标识' };
    }
    if (get().creatingBranchByParent?.[srcKey]) {
      return { ok: false, busy: true, code: 'SIDE_BRANCH_CREATING', error: '正在创建支线会话，请稍候' };
    }
    set((s) => ({
      creatingBranchByParent: { ...s.creatingBranchByParent, [srcKey]: true },
    }));
    try {
      const payload = { parentSessionId: srcKey, projectHash };
      if (upToUuid !== undefined && upToUuid !== null && upToUuid !== '') payload.upToUuid = upToUuid;
      if (typeof title === 'string' && title.trim()) payload.title = title.trim();
      if (typeof notifyParent === 'boolean') payload.notifyParent = notifyParent;
      if (typeof noTools === 'boolean') payload.noTools = noTools;

      const res = await fetch('/api/side-branches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        return {
          ok: false,
          status: res.status,
          code: data?.code || 'SIDE_BRANCH_CREATE_FAILED',
          error: data?.error || '创建支线会话失败，请稍后重试',
        };
      }
      if (data.branch) {
        get().applySideBranchDelta({ op: 'upsert', branch: data.branch });
      }
      // 预热同步权限与标题缓存，并异步刷新侧栏列表以确保新支线对象立即可见
      const newSid = String(data.sessionId).toLowerCase();
      if (data.title) {
        set((s) => ({
          autoTitles: s.autoTitles[newSid] ? s.autoTitles : { ...s.autoTitles, [newSid]: data.title },
        }));
      }
      void get().fetchSessionsForPanel(projectHash).catch(() => {});
      return { ok: true, ...data, sessionId: newSid };
    } catch {
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: '创建支线请求失败，请检查本地服务连接' };
    } finally {
      set((s) => {
        if (!s.creatingBranchByParent?.[srcKey]) return s;
        const next = { ...s.creatingBranchByParent };
        delete next[srcKey];
        return { creatingBranchByParent: next };
      });
    }
  },

  updateSideBranchPrefs: async (sessionId, patch) => {
    const sid = String(sessionId || '').toLowerCase();
    if (!sid || !patch || typeof patch !== 'object') {
      return { ok: false, code: 'SIDE_BRANCH_INVALID_INPUT', error: '参数无效' };
    }
    try {
      const res = await fetch(`/api/side-branches/${encodeURIComponent(sid)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        return {
          ok: false,
          status: res.status,
          code: data?.code || 'SIDE_BRANCH_UPDATE_FAILED',
          error: data?.error || '更新支线设置失败',
        };
      }
      if (data.branch) {
        get().applySideBranchDelta({ op: 'upsert', branch: data.branch });
      }
      return { ok: true, ...data };
    } catch {
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: '更新支线设置请求失败' };
    }
  },

  isSessionLiveRunning: (sessionId) => {
    if (!sessionId) return false;
    const st = get();
    const sidLow = String(sessionId).toLowerCase();
    if (st.runningSessionIds instanceof Set) {
      if (st.runningSessionIds.has(sessionId) || st.runningSessionIds.has(sidLow)) return true;
      for (const id of st.runningSessionIds) {
        if (typeof id === 'string' && id.toLowerCase() === sidLow) return true;
      }
    }
    for (const [k, v] of Object.entries(st.backgroundSessions || {})) {
      if (v && k.toLowerCase() === sidLow) return true;
    }
    const TERMINAL = new Set(['done', 'stopped', 'error']);
    for (const a of Object.values(st.activeAgents || {})) {
      if (a && typeof a.sessionId === 'string' && a.sessionId.toLowerCase() === sidLow && !TERMINAL.has(a.status)) {
        return true;
      }
    }
    return false;
  },

  findSessionObject: (sessionId, projectHash = null) => {
    if (!sessionId) return null;
    const sidLow = String(sessionId).toLowerCase();
    const st = get();
    if (projectHash && Array.isArray(st.sessionsByProject?.[projectHash])) {
      const hit = st.sessionsByProject[projectHash].find((s) => s?.sessionId?.toLowerCase() === sidLow);
      if (hit) return hit;
    }
    for (const list of Object.values(st.sessionsByProject || {})) {
      if (!Array.isArray(list)) continue;
      const hit = list.find((s) => s?.sessionId?.toLowerCase() === sidLow);
      if (hit) return hit;
    }
    if (Array.isArray(st.sessions)) {
      const hit = st.sessions.find((s) => s?.sessionId?.toLowerCase() === sidLow);
      if (hit) return hit;
    }
    for (const ps of (st.paneSessions || [])) {
      if (ps?.sessionId?.toLowerCase() === sidLow) return ps;
    }
    return null;
  },

  findPaneIndexByDraftId: (draftId) => {
    if (!draftId) return -1;
    const st = get();
    const curCount = Math.max(1, Math.min(6, st.paneCount | 0));
    const panes = st.paneSessions || [];
    for (let i = 0; i < curCount; i += 1) {
      if (isSideBranchDraftSession(panes[i]) && panes[i].draftId === draftId) return i;
    }
    return -1;
  },

  clearSideBranchDraftMemory: (draftId) => {
    if (!draftId) return;
    // 无在途创建请求时顺带清理中止标记；若请求仍在途，交由 commitSideBranchDraft 的 finally 清理，避免误放行晚到响应。
    if (!hasSideBranchDraftAbort(draftId)) {
      clearSideBranchDraftAborted(draftId);
    }
    const key = `sb-draft:${draftId}`;
    set((s) => {
      let changed = false;
      const patch = {};
      if (s.draftAttachments && Object.prototype.hasOwnProperty.call(s.draftAttachments, key)) {
        const nextAtt = { ...s.draftAttachments };
        delete nextAtt[key];
        patch.draftAttachments = nextAtt;
        changed = true;
      }
      if (s.draftContextChips && Object.prototype.hasOwnProperty.call(s.draftContextChips, key)) {
        const nextChips = { ...s.draftContextChips };
        delete nextChips[key];
        patch.draftContextChips = nextChips;
        changed = true;
      }
      if (s.draftCanvasSnapshots && Object.prototype.hasOwnProperty.call(s.draftCanvasSnapshots, key)) {
        const nextSnaps = { ...s.draftCanvasSnapshots };
        delete nextSnaps[key];
        patch.draftCanvasSnapshots = nextSnaps;
        changed = true;
      }
      return changed ? patch : s;
    });
  },

  updateSideBranchDraftPrefs: (draftId, patchObj) => {
    if (!draftId || !patchObj || typeof patchObj !== 'object') return false;
    const idx = get().findPaneIndexByDraftId(draftId);
    if (idx < 0) return false;
    set((s) => {
      const cur = s.paneSessions?.[idx];
      if (!isSideBranchDraftSession(cur) || cur.draftId !== draftId) return s;
      const nextDraft = { ...cur };
      let changed = false;
      if (typeof patchObj.noTools === 'boolean' && nextDraft.noTools !== patchObj.noTools) {
        nextDraft.noTools = patchObj.noTools;
        changed = true;
      }
      if (typeof patchObj.notifyParent === 'boolean' && nextDraft.notifyParent !== patchObj.notifyParent) {
        nextDraft.notifyParent = patchObj.notifyParent;
        changed = true;
      }
      if (typeof patchObj.creating === 'boolean' && nextDraft.creating !== patchObj.creating) {
        nextDraft.creating = patchObj.creating;
        changed = true;
      }
      if (typeof patchObj.dirty === 'boolean' && nextDraft.dirty !== patchObj.dirty) {
        nextDraft.dirty = patchObj.dirty;
        changed = true;
      }
      if ('initialPrompt' in patchObj && nextDraft.initialPrompt !== patchObj.initialPrompt) {
        nextDraft.initialPrompt = patchObj.initialPrompt;
        changed = true;
      }
      if (!changed) return s;
      const nextPanes = [...s.paneSessions];
      nextPanes[idx] = nextDraft;
      return {
        paneSessions: nextPanes,
        ...(idx === 0 ? { selectedSession: nextDraft } : {}),
      };
    });
    return true;
  },

  updateSideBranchDraftDirty: (draftId, hasContent) => {
    return get().updateSideBranchDraftPrefs(draftId, { dirty: Boolean(hasContent) });
  },

  commitSideBranchDraftToPane: (draftId, realSession) => {
    if (!draftId || !realSession?.sessionId) return { ok: false, paneIndex: -1 };
    const idx = get().findPaneIndexByDraftId(draftId);
    if (idx < 0) return { ok: false, paneIndex: -1 };
    const sid = realSession.sessionId;
    const fromKey = `sb-draft:${draftId}`;
    const cur = get();
    const sessions = [...cur.paneSessions];
    sessions[idx] = realSession;
    const msgSids = [...cur.paneMessagesSid];
    msgSids[idx] = sid;
    const msgs = [...cur.paneMessages];
    msgs[idx] = [];
    const paging = [...(cur.historyPagingByTab || [null, null, null, null, null, null])];
    paging[idx] = null;
    const patch = {
      paneSessions: sessions,
      paneMessagesSid: msgSids,
      paneMessages: msgs,
      historyPagingByTab: paging,
      paneTurnIndexByTab: withPaneTurnIndex(cur, idx, null),
      historyLoadByTab: withHistoryLoad(cur, idx, { sessionId: sid, ok: true }),
      ...(idx === 0 ? { selectedSession: realSession, messages: [] } : {}),
    };
    set(patch);
    get().migrateDraftAttachments(fromKey, sid);
    get().migrateDraftContextChips(fromKey, sid);
    get().clearSideBranchDraftMemory(draftId);
    persistPaneLayoutProjected(get());
    return { ok: true, paneIndex: idx };
  },

  openSideBranchDraft: ({
    parentSessionId,
    projectHash,
    projectPath = '',
    parentTitle = '',
    upToUuid = null,
    title = '',
    sourcePaneIndex = null,
    forceNew = false,
    initialPrompt = null,
  } = {}) => {
    const st = get();
    if (!canCreateSideBranchByAuth(st.remoteAuth)) {
      st.showSideBranchNotice({ tone: 'warn', text: '当前公网访问模式不允许新建支线会话' });
      return { ok: false, code: 'FORBIDDEN' };
    }
    const parentSid = String(parentSessionId || '').trim();
    if (!parentSid || !projectHash) {
      return { ok: false, code: 'INVALID_PARENT' };
    }
    const parentLow = parentSid.toLowerCase();
    const normUpTo = (typeof upToUuid === 'string' && upToUuid.trim()) ? upToUuid.trim() : null;
    const curCount = Math.max(1, Math.min(6, st.paneCount | 0));
    const visible = (st.paneSessions || []).slice(0, curCount);

    // 同 (parent, upToUuid) 去重（跳过 creating 中草稿；/side <问题> 传 forceNew: true 不复用已有草稿）
    if (!forceNew) {
      const dupIdx = visible.findIndex((p) => (
        isSideBranchDraftSession(p)
        && p.creating !== true
        && String(p.parentSessionId || '').toLowerCase() === parentLow
        && (p.upToUuid || null) === normUpTo
      ));
      if (dupIdx >= 0) {
        st.setViewingAgent(dupIdx, null);
        st.setActiveTabIndex(dupIdx);
        return { ok: true, paneIndex: dupIdx, draftId: visible[dupIdx].draftId, reused: true };
      }
    }

    const proj = (st.projects || []).find((p) => p?.hash === projectHash) || null;
    const resolvedPath = projectPath || proj?.path || '';
    const resolvedParentTitle = parentTitle
      || st.customTitles?.[parentSid]
      || st.autoTitles?.[parentSid]
      || st.findSessionObject(parentSid, projectHash)?.firstPrompt
      || `主会话 ${parentSid.slice(0, 8)}`;
    const draftId = `sb-draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const forcedNoTools = mustForceNoToolsByAuth(st.remoteAuth);
    const draftSession = {
      draft: true,
      sideBranchDraft: true,
      draftId,
      sessionId: null,
      parentSessionId: parentSid,
      parentTitle: resolvedParentTitle,
      projectHash,
      projectPath: resolvedPath,
      upToUuid: normUpTo,
      title: typeof title === 'string' ? title.trim() : '',
      firstPrompt: (typeof title === 'string' && title.trim()) ? title.trim() : `${resolvedParentTitle.slice(0, 40)} · 新支线`,
      noTools: forcedNoTools,
      notifyParent: false,
      creating: false,
      dirty: false,
      initialPrompt: typeof initialPrompt === 'string' && initialPrompt.trim() ? initialPrompt.trim() : null,
    };

    const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;
    if (isMobile) {
      st.setPaneSession(0, draftSession);
      st.setViewingAgent(0, null);
      st.setActiveTabIndex(0);
      return { ok: true, paneIndex: 0, draftId, mobile: true };
    }

    const srcIdx = Number.isInteger(sourcePaneIndex) ? sourcePaneIndex : st.activeTabIndex;
    const isPaneBusyOrProtected = (p) => {
      if (!p) return false;
      if (isSideBranchDraftSession(p)) {
        return p.creating === true || isSideBranchDraftDirty(st, p);
      }
      if (p.sessionId && st.isSessionLiveRunning(p.sessionId)) return true;
      const pSidLow = p.sessionId ? String(p.sessionId).toLowerCase() : '';
      if (pSidLow && (st.pendingPermissions || []).some((perm) => perm?.sessionId && String(perm.sessionId).toLowerCase() === pSidLow)) {
        return true;
      }
      return false;
    };
    const isExistingBranchPane = (p) => Boolean(
      p && (isSideBranchDraftSession(p) || (p.sessionId && st.sideBranchesById?.[String(p.sessionId).toLowerCase()])),
    );

    if (curCount === 1) {
      const weights = buildSideBranchPairWeights(1);
      st.setPaneCount(2, { customWeights: weights, ephemeralOnly: true });
      st.setPaneSession(1, draftSession);
      st.setViewingAgent(1, null);
      st.setActiveTabIndex(1);
      return { ok: true, paneIndex: 1, draftId };
    }

    if (curCount < 6) {
      const emptyIdx = visible.findIndex((p, i) => i !== srcIdx && !p);
      if (emptyIdx >= 0) {
        st.setPaneSession(emptyIdx, draftSession);
        st.setViewingAgent(emptyIdx, null);
        if (curCount === 2) {
          const otherIdx = emptyIdx === 0 ? 1 : 0;
          if (!isExistingBranchPane(visible[otherIdx])) {
            set((s) => ({
              ephemeralPaneWeights: { count: 2, weights: buildSideBranchPairWeights(emptyIdx) },
              paneWeightsEpoch: (s.paneWeightsEpoch || 0) + 1,
            }));
          }
        }
        st.setActiveTabIndex(emptyIdx);
        return { ok: true, paneIndex: emptyIdx, draftId };
      }
      const nextIdx = curCount;
      st.setPaneCount(curCount + 1, { equalWeights: true, ephemeralOnly: true });
      st.setPaneSession(nextIdx, draftSession);
      st.setViewingAgent(nextIdx, null);
      st.setActiveTabIndex(nextIdx);
      return { ok: true, paneIndex: nextIdx, draftId };
    }

    // 满 6 窗格：优先非源空格，其次非源可淘汰格（草稿仅全空非 creating 可淘汰），6 格全忙拒覆盖
    const emptyIdx = visible.findIndex((p, i) => i !== srcIdx && !p);
    if (emptyIdx >= 0) {
      st.setPaneSession(emptyIdx, draftSession);
      st.setViewingAgent(emptyIdx, null);
      st.setActiveTabIndex(emptyIdx);
      return { ok: true, paneIndex: emptyIdx, draftId };
    }
    const evictIdx = visible.findIndex((p, i) => i !== srcIdx && p && !isPaneBusyOrProtected(p));
    if (evictIdx >= 0) {
      st.setPaneSession(evictIdx, draftSession);
      st.setViewingAgent(evictIdx, null);
      st.setActiveTabIndex(evictIdx);
      return { ok: true, paneIndex: evictIdx, draftId };
    }
    const fallbackEvict = visible.findIndex((p) => p && !isPaneBusyOrProtected(p));
    if (fallbackEvict >= 0) {
      st.setPaneSession(fallbackEvict, draftSession);
      st.setViewingAgent(fallbackEvict, null);
      st.setActiveTabIndex(fallbackEvict);
      return { ok: true, paneIndex: fallbackEvict, draftId };
    }

    st.showSideBranchNotice({
      tone: 'warn',
      text: '全部 6 个分屏窗格均在运行或包含未发内容，已达分屏上限，请先关闭一个空余窗格后再新建支线',
    });
    return { ok: false, code: 'ALL_PANES_BUSY' };
  },

  promoteSideBranch: async (sessionId, projectHash) => {
    const sid = String(sessionId || '').toLowerCase();
    if (!sid || !projectHash) {
      return { ok: false, code: 'SIDE_BRANCH_INVALID_INPUT', error: '缺少支线会话或工作区标识' };
    }
    if (!canPromoteSideBranchByAuth(get().remoteAuth)) {
      return { ok: false, status: 403, code: 'TUNNEL_SCOPE_RESTRICTED', error: '当前公网访问模式不允许升格支线会话' };
    }
    try {
      const res = await fetch(`/api/side-branches/${encodeURIComponent(sid)}/promote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectHash }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        return {
          ok: false,
          status: res.status,
          code: data?.code || 'PROMOTE_FAILED',
          error: data?.error || '升格为独立主会话失败，请稍后重试',
        };
      }
      get().applySideBranchDelta({ op: 'remove', sessionId: sid });
      void get().fetchSessionsForPanel(projectHash).catch(() => {});
      return { ok: true, ...data };
    } catch {
      return { ok: false, status: 0, code: 'NETWORK_ERROR', error: '升格请求失败，请检查本地服务连接' };
    }
  },

  openSessionInSplit: (sessionOrId, { sourcePaneIndex = null, projectHash = null, projectPath = null, title = null, role = null } = {}) => {
    const st = get();
    const sid = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId?.sessionId;
    if (!sid) return { ok: false, code: 'INVALID_SESSION' };
    const sidLow = String(sid).toLowerCase();
    const isSideBranchRole = role === 'side-branch' || Boolean(st.sideBranchesById?.[sidLow]);
    const loaded = st.findSessionObject(sid, projectHash || (typeof sessionOrId === 'object' ? sessionOrId?.projectHash : null));
    const projHash = loaded?.projectHash || (typeof sessionOrId === 'object' ? sessionOrId?.projectHash : null) || projectHash || '';
    const proj = projHash ? (st.projects || []).find((p) => p?.hash === projHash) : null;
    const targetSession = loaded || {
      ...(typeof sessionOrId === 'object' && sessionOrId ? sessionOrId : {}),
      sessionId: sid,
      projectHash: projHash,
      projectPath: (typeof sessionOrId === 'object' ? sessionOrId?.projectPath : null) || projectPath || proj?.path || '',
      firstPrompt: (typeof sessionOrId === 'object' ? sessionOrId?.firstPrompt : null) || title || '',
    };

    const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;
    if (isMobile) {
      // 移动端窄屏：直接单窗格切换，绝不写入隐藏分屏槽，绝不中止原主会话后台流
      st.setPaneSession(0, targetSession);
      st.setViewingAgent(0, null);
      st.setActiveTabIndex(0);
      return { ok: true, paneIndex: 0, mobile: true };
    }

    const curCount = Math.max(1, Math.min(6, st.paneCount | 0));
    const visible = st.paneSessions.slice(0, curCount);

    // 1) 已在可见非子代理窗格打开 -> 直接聚焦且清除子代理遮罩，不重复开格（跳过专开子代理分屏）
    const existingIdx = visible.findIndex((p, idx) => {
      if (p?.sessionId?.toLowerCase() !== sidLow) return false;
      if (st.viewingAgentByTab?.[idx]) return false;
      const pid = st.paneIds?.[idx];
      if (pid && st.subagentSplitPaneIds?.[pid]) return false;
      return true;
    });
    if (existingIdx >= 0) {
      st.setViewingAgent(existingIdx, null);
      st.setActiveTabIndex(existingIdx);
      return { ok: true, paneIndex: existingIdx, reused: true };
    }

    const srcIdx = Number.isInteger(sourcePaneIndex) ? sourcePaneIndex : st.activeTabIndex;
    const isExistingBranchPane = (p) => Boolean(
      p && (isSideBranchDraftSession(p) || (p.sessionId && st.sideBranchesById?.[String(p.sessionId).toLowerCase()])),
    );
    const isPaneBusyOrProtected = (p) => {
      if (!p) return false;
      if (isSideBranchDraftSession(p)) {
        return p.creating === true || isSideBranchDraftDirty(st, p);
      }
      if (p.sessionId && st.isSessionLiveRunning(p.sessionId)) return true;
      const pSidLow = p.sessionId ? String(p.sessionId).toLowerCase() : '';
      if (pSidLow && (st.pendingPermissions || []).some((perm) => perm?.sessionId && String(perm.sessionId).toLowerCase() === pSidLow)) {
        return true;
      }
      return false;
    };

    // 2) 单窗格 -> 扩至双分屏：支线按 62/38（或记忆比例），常规保持 r355-09 50/50
    if (curCount === 1) {
      if (isSideBranchRole && !isExistingBranchPane(visible[0])) {
        st.setPaneCount(2, { customWeights: buildSideBranchPairWeights(1) });
      } else {
        st.setPaneCount(2, { equalWeights: true });
      }
      st.setPaneSession(1, targetSession);
      st.setViewingAgent(1, null);
      st.setActiveTabIndex(1);
      return { ok: true, paneIndex: 1 };
    }

    // 3) 2..5 窗格 -> 优先找非源空窗格（草稿恒视已占用），无空格则新增 1 窗格均分
    if (curCount < 6) {
      const emptyIdx = visible.findIndex((p, i) => i !== srcIdx && !p);
      if (emptyIdx >= 0) {
        st.setPaneSession(emptyIdx, targetSession);
        st.setViewingAgent(emptyIdx, null);
        if (curCount === 2) {
          const otherIdx = emptyIdx === 0 ? 1 : 0;
          if (isSideBranchRole && !isExistingBranchPane(visible[otherIdx])) {
            set((s) => ({
              ephemeralPaneWeights: { count: 2, weights: buildSideBranchPairWeights(emptyIdx) },
              paneWeightsEpoch: (s.paneWeightsEpoch || 0) + 1,
            }));
          } else if (!isSideBranchRole && isExistingBranchPane(visible[otherIdx])) {
            set((s) => ({
              ephemeralPaneWeights: { count: 2, weights: buildSideBranchPairWeights(otherIdx) },
              paneWeightsEpoch: (s.paneWeightsEpoch || 0) + 1,
            }));
          }
        }
        st.setActiveTabIndex(emptyIdx);
        return { ok: true, paneIndex: emptyIdx };
      }
      const nextIdx = curCount;
      st.setPaneCount(curCount + 1, { equalWeights: true });
      st.setPaneSession(nextIdx, targetSession);
      st.setViewingAgent(nextIdx, null);
      st.setActiveTabIndex(nextIdx);
      return { ok: true, paneIndex: nextIdx };
    }

    // 4) 已满 6 窗格 -> 优先非源空窗格；其次非源且未运行中/未受保护窗格；全忙拒绝覆盖
    const emptyIdx = visible.findIndex((p, i) => i !== srcIdx && !p);
    if (emptyIdx >= 0) {
      st.setPaneSession(emptyIdx, targetSession);
      st.setViewingAgent(emptyIdx, null);
      st.setActiveTabIndex(emptyIdx);
      return { ok: true, paneIndex: emptyIdx };
    }
    const idleIdx = visible.findIndex((p, i) => i !== srcIdx && p && !isPaneBusyOrProtected(p));
    if (idleIdx >= 0) {
      st.setPaneSession(idleIdx, targetSession);
      st.setViewingAgent(idleIdx, null);
      st.setActiveTabIndex(idleIdx);
      return { ok: true, paneIndex: idleIdx };
    }
    const fallbackIdle = visible.findIndex((p) => p && !isPaneBusyOrProtected(p));
    if (fallbackIdle >= 0) {
      st.setPaneSession(fallbackIdle, targetSession);
      st.setViewingAgent(fallbackIdle, null);
      st.setActiveTabIndex(fallbackIdle);
      return { ok: true, paneIndex: fallbackIdle };
    }

    st.showSideBranchNotice({
      tone: 'warn',
      text: '全部 6 个分屏窗格均在运行或包含未发内容，已达分屏上限，请先关闭一个空余窗格后再试',
    });
    return { ok: false, code: 'ALL_PANES_BUSY' };
  },

  openSubagentInSplit: (parentSession, agentOrSub, { sourcePaneIndex = null } = {}) => {
    const st = get();
    if (!parentSession?.sessionId || !agentOrSub) return { ok: false, code: 'INVALID_SUBAGENT' };
    const agentId = agentOrSub.id || agentOrSub.toolUseId || agentOrSub.sessionId;
    if (!agentId) return { ok: false, code: 'INVALID_SUBAGENT' };

    if (!st.activeAgents?.[agentId]) {
      const subSid = agentOrSub.agentSessionId || agentOrSub.sessionId || null;
      st.upsertAgent(agentId, {
        sessionId: parentSession.sessionId,
        agentSessionId: subSid,
        agentProjectHash: agentOrSub.agentProjectHash || parentSession.projectHash || null,
        agentTaskId: agentOrSub.agentTaskId || (typeof subSid === 'string' && subSid.startsWith('agent-') ? subSid.slice('agent-'.length) : null),
        name: agentOrSub.name || agentOrSub.agentType || '子代理',
        description: agentOrSub.description || agentOrSub.firstPrompt || '',
        model: agentOrSub.model || null,
        status: agentOrSub.status || 'done',
        hydrated: false,
      });
    }

    const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;
    if (isMobile) {
      if (st.paneSessions?.[0]?.sessionId !== parentSession.sessionId) {
        st.setPaneSession(0, parentSession);
      }
      st.setViewingAgent(0, agentId);
      st.setActiveTabIndex(0);
      return { ok: true, paneIndex: 0, mobile: true };
    }

    const curCount = Math.max(1, Math.min(6, st.paneCount | 0));
    // 1) 该子智能体已在某可见窗格展开 -> 直接聚焦，绝不重复新开
    for (let i = 0; i < curCount; i += 1) {
      if (st.viewingAgentByTab?.[i] === agentId) {
        st.setActiveTabIndex(i);
        return { ok: true, paneIndex: i, reused: true };
      }
    }

    const srcIdx = Number.isInteger(sourcePaneIndex) ? sourcePaneIndex : st.activeTabIndex;
    const visible = st.paneSessions.slice(0, curCount);
    let targetIdx = -1;

    if (curCount === 1) {
      st.setPaneCount(2, { equalWeights: true });
      targetIdx = 1;
    } else if (curCount < 6) {
      const emptyIdx = visible.findIndex((p, i) => i !== srcIdx && !p);
      if (emptyIdx >= 0) {
        targetIdx = emptyIdx;
      } else {
        targetIdx = curCount;
        st.setPaneCount(curCount + 1, { equalWeights: true });
      }
    } else {
      const emptyIdx = visible.findIndex((p, i) => i !== srcIdx && !p);
      if (emptyIdx >= 0) targetIdx = emptyIdx;
      else {
        const idleIdx = visible.findIndex((p, i) => i !== srcIdx && p && !st.isSessionLiveRunning(p.sessionId));
        if (idleIdx >= 0) targetIdx = idleIdx;
      }
    }

    if (targetIdx < 0) {
      st.showSideBranchNotice({
        tone: 'warn',
        text: '全部 6 个分屏窗格均在运行中，已达分屏上限，无法覆盖运行中窗格',
      });
      return { ok: false, code: 'ALL_PANES_BUSY' };
    }

    st.setPaneSession(targetIdx, parentSession);
    st.setViewingAgent(targetIdx, agentId);
    const afterSt = get();
    const targetPaneId = afterSt.paneIds?.[targetIdx];
    if ((afterSt.paneCount || 1) > 1 && targetPaneId) {
      set((s) => ({
        subagentSplitPaneIds: { ...s.subagentSplitPaneIds, [targetPaneId]: true },
      }));
    }
    st.setActiveTabIndex(targetIdx);
    return { ok: true, paneIndex: targetIdx };
  },

  fillSessionComposer: async (targetSessionId, { text, append = true, projectHash = null, focusSession = true, fallbackSession = null } = {}) => {
    const sid = String(targetSessionId || '');
    const content = String(text || '');
    if (!sid || !content) return { ok: false };
    const st = get();
    const sidLow = sid.toLowerCase();
    const curCount = Math.max(1, Math.min(6, st.paneCount | 0));
    const existingIdx = st.paneSessions.slice(0, curCount).findIndex((p, idx) => {
      if (p?.sessionId?.toLowerCase() !== sidLow) return false;
      const pid = st.paneIds?.[idx];
      if (pid && st.subagentSplitPaneIds?.[pid]) return false;
      return true;
    });

    if (existingIdx >= 0) {
      st.setViewingAgent(existingIdx, null);
      st.setActiveTabIndex(existingIdx);
    } else if (focusSession) {
      const loaded = st.findSessionObject(sid, projectHash) || fallbackSession || {
        sessionId: sid,
        projectHash: projectHash || '',
        projectPath: (projectHash ? (st.projects || []).find((p) => p?.hash === projectHash)?.path : '') || '',
      };
      const idx = Math.max(0, Math.min(curCount - 1, st.activeTabIndex | 0));
      st.setPaneSession(idx, loaded);
      st.setViewingAgent(idx, null);
      st.setActiveTabIndex(idx);
    }

    const dispatchOnce = () => new Promise((resolve) => {
      let handled = null;
      window.dispatchEvent(new CustomEvent('cgui:composer-fill', {
        detail: {
          targetKey: sid,
          expectedSessionId: sid,
          text: content,
          append,
          requireEditable: true,
          onHandled: (r) => { handled = r; },
        },
      }));
      resolve(handled);
    });

    for (let attempt = 0; attempt < 30; attempt += 1) {
      const res = await dispatchOnce();
      if (res?.ok) return { ok: true };
      await new Promise((r) => setTimeout(r, 50));
    }

    // 极端兜底：目标输入框暂未就绪时写入 localStorage 草稿，避免内容丢失
    try {
      const key = `cgui-draft:${sid}`;
      const prev = append ? (localStorage.getItem(key) || '') : '';
      const next = prev ? `${prev}${/\s$/.test(prev) ? '' : '\n\n'}${content}` : content;
      localStorage.setItem(key, next);
    } catch {}
    return { ok: true, persistedOnly: true };
  },

  verifyParentTargetBeforeBringBack: async (branch) => {
    const parentProjectHash = resolveParentProjectHash(branch);
    if (!branch?.parentSessionId || !parentProjectHash) {
      return { ok: false, reason: 'deleted' };
    }
    const parentLow = String(branch.parentSessionId).toLowerCase();
    try {
      const [sessRes, brRes] = await Promise.all([
        fetch(`/api/projects/${encodeURIComponent(parentProjectHash)}/sessions`, { cache: 'no-store' }),
        fetch(`/api/side-branches?parentSessionId=${encodeURIComponent(branch.parentSessionId)}&projectHash=${encodeURIComponent(parentProjectHash)}`, { cache: 'no-store' }),
      ]);
      if (!sessRes.ok) {
        return { ok: false, reason: 'error' };
      }
      const sessData = await sessRes.json().catch(() => null);
      const list = Array.isArray(sessData) ? sessData : (Array.isArray(sessData?.sessions) ? sessData.sessions : null);
      if (!list) {
        return { ok: false, reason: 'error' };
      }
      const parentRow = list.find((s) => s?.sessionId?.toLowerCase() === parentLow) || null;

      if (!parentRow) {
        // 原主会话已从磁盘删除：立即同步收敛本地解绑态（服务端 GET /api/side-branches 保持纯只读），不再发起无意义摘要请求
        get().applySideBranchDelta({
          op: 'detach',
          parentSessionId: branch.parentSessionId,
          detachedIds: [branch.sessionId],
        });
        void get().fetchSessionsForPanel(parentProjectHash).catch(() => {});
        return { ok: false, reason: 'deleted' };
      }

      // 若服务端已经把该支线映射解绑，同样立即收敛本地态
      if (brRes.ok) {
        const brData = await brRes.json().catch(() => null);
        if (
          brData?.ok
          && brData.branches
          && typeof brData.branches === 'object'
          && !Array.isArray(brData.branches)
          && !Object.prototype.hasOwnProperty.call(brData.branches, branch.sessionId.toLowerCase())
        ) {
          get().applySideBranchDelta({ op: 'remove', sessionId: branch.sessionId });
          return { ok: false, reason: 'deleted' };
        }
      }

      if (parentRow.archived) {
        return { ok: false, reason: 'archived', parent: parentRow };
      }
      return { ok: true, parent: parentRow };
    } catch {
      return { ok: false, reason: 'error' };
    }
  },

  // ── r366: AI 建议子会话提案状态与 API 操作 ─────────────────────────────────
  fetchSubsessionProposals: async (parentSessionId, { silent = true } = {}) => {
    const pid = normSidKey(parentSessionId);
    if (!pid) return { ok: false, proposals: [] };
    if (isTauriWindow() && !getCuGrantToken()) {
      await loadCuGrantTokenFromTauri().catch(() => null);
    }
    try {
      const url = `/api/subsession-proposals?parentSessionId=${encodeURIComponent(parentSessionId)}`;
      const res = await fetch(url, buildProposalFetchOptions({ method: 'GET' }));
      if (handleUnauthorizedResponse(res, { source: 'fetchSubsessionProposals' })) {
        return { ok: false, status: 401, proposals: [] };
      }
      const data = await res.json().catch(() => null);
      if (
        res.status === 403
        && (
          data?.code === 'CU_WINDOW_FORBIDDEN'
          || (data?.code === 'PROPOSAL_ORIGIN_DENIED' && data?.desktopHostRequired === true)
        )
      ) {
        set((s) => ({
          subsessionProposalsAuthBlockedByParent: {
            ...s.subsessionProposalsAuthBlockedByParent,
            [pid]: true,
          },
        }));
        return { ok: false, status: 403, code: data?.code, authBlocked: true, proposals: [] };
      }
      if (!res.ok || !data?.ok || !Array.isArray(data.proposals)) {
        if (!silent) {
          return { ok: false, status: res.status, code: data?.code, error: data?.error || '读取子会话建议失败', proposals: [] };
        }
        return { ok: false, status: res.status, code: data?.code, proposals: [] };
      }
      const list = data.proposals;
      set((s) => {
        const nextBlocked = { ...s.subsessionProposalsAuthBlockedByParent };
        delete nextBlocked[pid];
        return {
          subsessionProposalsByParent: {
            ...s.subsessionProposalsByParent,
            [pid]: list,
          },
          subsessionProposalsAuthBlockedByParent: nextBlocked,
        };
      });
      return { ok: true, proposals: list };
    } catch (err) {
      return { ok: false, error: err?.message || '网络异常', proposals: [] };
    }
  },

  applySubsessionProposalDelta: (ev) => {
    if (!ev || typeof ev !== 'object') return;
    const op = ev.op;
    if (op === 'clear-parent') {
      const pid = normSidKey(ev.parentSessionId);
      if (!pid) return;
      set((s) => {
        const hasP = Object.prototype.hasOwnProperty.call(s.subsessionProposalsByParent || {}, pid);
        const hasB = Object.prototype.hasOwnProperty.call(s.subsessionProposalsAuthBlockedByParent || {}, pid);
        if (!hasP && !hasB) return s;
        const nextMap = { ...s.subsessionProposalsByParent };
        delete nextMap[pid];
        const nextBlocked = { ...s.subsessionProposalsAuthBlockedByParent };
        delete nextBlocked[pid];
        return {
          subsessionProposalsByParent: nextMap,
          subsessionProposalsAuthBlockedByParent: nextBlocked,
        };
      });
      return;
    }
    if (op === 'remove') {
      const targetId = typeof (ev.proposalId || ev.id) === 'string' ? (ev.proposalId || ev.id) : '';
      if (!targetId) return;
      const pid = normSidKey(ev.parentSessionId);
      set((s) => {
        const map = s.subsessionProposalsByParent || {};
        if (pid) {
          const list = map[pid];
          if (!Array.isArray(list)) return s;
          const filtered = list.filter((x) => x?.id !== targetId);
          if (filtered.length === list.length) return s;
          return {
            subsessionProposalsByParent: { ...map, [pid]: filtered },
          };
        }
        let changed = false;
        const nextMap = { ...map };
        for (const [k, list] of Object.entries(map)) {
          if (!Array.isArray(list)) continue;
          const filtered = list.filter((x) => x?.id !== targetId);
          if (filtered.length !== list.length) {
            nextMap[k] = filtered;
            changed = true;
          }
        }
        return changed ? { subsessionProposalsByParent: nextMap } : s;
      });
      return;
    }
    if (op === 'upsert' && ev.proposal && typeof ev.proposal === 'object' && ev.proposal.id) {
      const incoming = ev.proposal;
      const pid = normSidKey(incoming.parentSessionId || ev.parentSessionId);
      if (!pid) return;
      set((s) => {
        const map = s.subsessionProposalsByParent || {};
        const prevList = Array.isArray(map[pid]) ? map[pid] : [];
        const idx = prevList.findIndex((x) => x?.id === incoming.id);
        const prevItem = idx >= 0 ? prevList[idx] : null;
        // WS 永不下发 nonce；收到 status 或 updatedAt 变更时必须立即清掉本地旧 nonce，防止双页签旧快照误用。
        const keepOldNonce = Boolean(
          prevItem?.nonce
          && prevItem.status === incoming.status
          && prevItem.updatedAt === incoming.updatedAt
          && (incoming.status === 'proposed' || incoming.status === 'start_failed'),
        );
        const merged = { ...incoming };
        if (keepOldNonce) {
          merged.nonce = prevItem.nonce;
        } else if (!Object.prototype.hasOwnProperty.call(incoming, 'nonce')) {
          delete merged.nonce;
        }
        const nextList = idx >= 0
          ? prevList.map((x, i) => (i === idx ? merged : x))
          : [...prevList, merged];
        nextList.sort((a, b) => (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0));
        return {
          subsessionProposalsByParent: {
            ...map,
            [pid]: nextList,
          },
        };
      });
    }
  },

  clearSubsessionProposalNonce: (parentSessionId, proposalId) => {
    const pid = normSidKey(parentSessionId);
    if (!pid || !proposalId) return;
    set((s) => {
      const list = s.subsessionProposalsByParent?.[pid];
      if (!Array.isArray(list)) return s;
      let changed = false;
      const nextList = list.map((x) => {
        if (x?.id === proposalId && x.nonce) {
          changed = true;
          const clone = { ...x };
          delete clone.nonce;
          return clone;
        }
        return x;
      });
      if (!changed) return s;
      return {
        subsessionProposalsByParent: {
          ...s.subsessionProposalsByParent,
          [pid]: nextList,
        },
      };
    });
  },

  patchSubsessionProposal: async (proposalId, patch) => {
    if (!proposalId || !patch || typeof patch !== 'object') {
      return { ok: false, error: '无效参数' };
    }
    if (isTauriWindow() && !getCuGrantToken()) {
      await loadCuGrantTokenFromTauri().catch(() => null);
    }
    try {
      const res = await fetch(
        `/api/subsession-proposals/${encodeURIComponent(proposalId)}`,
        buildProposalFetchOptions({ method: 'PATCH', body: JSON.stringify(patch) }),
      );
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok || !data.proposal) {
        return {
          ok: false,
          status: res.status,
          code: data?.code || null,
          error: data?.error || `保存失败 (HTTP ${res.status})`,
        };
      }
      const p = data.proposal;
      const pid = normSidKey(p.parentSessionId);
      if (pid) {
        set((s) => {
          const prevList = Array.isArray(s.subsessionProposalsByParent?.[pid]) ? s.subsessionProposalsByParent[pid] : [];
          const idx = prevList.findIndex((x) => x?.id === p.id);
          const nextList = idx >= 0 ? prevList.map((x, i) => (i === idx ? p : x)) : [...prevList, p];
          return {
            subsessionProposalsByParent: {
              ...s.subsessionProposalsByParent,
              [pid]: nextList,
            },
          };
        });
      }
      return { ok: true, proposal: p };
    } catch (err) {
      return { ok: false, error: err?.message || '网络异常，保存失败' };
    }
  },

  startSubsessionProposal: async (proposalId, { userConfirmed = true, nonce, expectedUpdatedAt } = {}) => {
    if (!proposalId) return { ok: false, error: '缺少提案 ID' };
    if (isTauriWindow() && !getCuGrantToken()) {
      await loadCuGrantTokenFromTauri().catch(() => null);
    }
    try {
      const res = await fetch(
        `/api/subsession-proposals/${encodeURIComponent(proposalId)}/start`,
        buildProposalFetchOptions({
          method: 'POST',
          body: JSON.stringify({ userConfirmed, nonce, expectedUpdatedAt }),
        }),
      );
      const data = await res.json().catch(() => null);
      if (data?.proposal && data.proposal.parentSessionId) {
        const p = data.proposal;
        const pid = normSidKey(p.parentSessionId);
        if (pid) {
          set((s) => {
            const prevList = Array.isArray(s.subsessionProposalsByParent?.[pid]) ? s.subsessionProposalsByParent[pid] : [];
            const idx = prevList.findIndex((x) => x?.id === p.id);
            const nextList = idx >= 0 ? prevList.map((x, i) => (i === idx ? p : x)) : [...prevList, p];
            return {
              subsessionProposalsByParent: {
                ...s.subsessionProposalsByParent,
                [pid]: nextList,
              },
            };
          });
        }
      }
      if (!res.ok || !data?.ok) {
        // 409 或 403 PROPOSAL_CONFIRMATION_REQUIRED 时清掉本地陈旧 nonce，绝不自动拉新 nonce 重试
        if (res.status === 409 || (res.status === 403 && data?.code === 'PROPOSAL_CONFIRMATION_REQUIRED')) {
          const map = get().subsessionProposalsByParent || {};
          for (const [k, list] of Object.entries(map)) {
            if (Array.isArray(list) && list.some((x) => x?.id === proposalId)) {
              get().clearSubsessionProposalNonce(k, proposalId);
              break;
            }
          }
        }
        return {
          ok: false,
          status: res.status,
          code: data?.code || null,
          error: data?.error || `启动失败 (HTTP ${res.status})`,
          proposal: data?.proposal || null,
        };
      }
      // 同步刷新支线与目标工作区会话列表，便于侧栏即时呈现
      if (typeof get().fetchSideBranches === 'function') {
        void get().fetchSideBranches().catch(() => {});
      }
      const childPh = data.projectHash || data.childProjectHash || data.proposal?.childProjectHash || null;
      if (childPh && typeof get().fetchSessionsForPanel === 'function') {
        void get().fetchSessionsForPanel(childPh).catch(() => {});
      }
      return {
        ok: true,
        proposal: data.proposal,
        childSessionId: data.sessionId || data.childSessionId || data.proposal?.childSessionId || null,
        childProjectHash: childPh,
      };
    } catch (err) {
      return { ok: false, error: err?.message || '网络异常，启动失败' };
    }
  },

  handleSubsessionProposalHere: async (proposalId) => {
    if (!proposalId) return { ok: false, error: '缺少提案 ID' };
    if (isTauriWindow() && !getCuGrantToken()) {
      await loadCuGrantTokenFromTauri().catch(() => null);
    }
    try {
      const res = await fetch(
        `/api/subsession-proposals/${encodeURIComponent(proposalId)}/handle-here`,
        buildProposalFetchOptions({ method: 'POST', body: JSON.stringify({}) }),
      );
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok || !data.proposal) {
        return {
          ok: false,
          status: res.status,
          code: data?.code || null,
          error: data?.error || `操作失败 (HTTP ${res.status})`,
        };
      }
      const p = data.proposal;
      const pid = normSidKey(p.parentSessionId);
      if (pid) {
        set((s) => {
          const prevList = Array.isArray(s.subsessionProposalsByParent?.[pid]) ? s.subsessionProposalsByParent[pid] : [];
          const idx = prevList.findIndex((x) => x?.id === p.id);
          const nextList = idx >= 0 ? prevList.map((x, i) => (i === idx ? p : x)) : [...prevList, p];
          return {
            subsessionProposalsByParent: {
              ...s.subsessionProposalsByParent,
              [pid]: nextList,
            },
          };
        });
      }
      return { ok: true, proposal: p, prompt: typeof data.prompt === 'string' ? data.prompt : (p.prompt || '') };
    } catch (err) {
      return { ok: false, error: err?.message || '网络异常' };
    }
  },

  dismissSubsessionProposal: async (proposalId) => {
    if (!proposalId) return { ok: false, error: '缺少提案 ID' };
    if (isTauriWindow() && !getCuGrantToken()) {
      await loadCuGrantTokenFromTauri().catch(() => null);
    }
    try {
      const res = await fetch(
        `/api/subsession-proposals/${encodeURIComponent(proposalId)}/dismiss`,
        buildProposalFetchOptions({ method: 'POST', body: JSON.stringify({}) }),
      );
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok || !data.proposal) {
        return {
          ok: false,
          status: res.status,
          code: data?.code || null,
          error: data?.error || `忽略失败 (HTTP ${res.status})`,
        };
      }
      const p = data.proposal;
      const pid = normSidKey(p.parentSessionId);
      if (pid) {
        set((s) => {
          const prevList = Array.isArray(s.subsessionProposalsByParent?.[pid]) ? s.subsessionProposalsByParent[pid] : [];
          const idx = prevList.findIndex((x) => x?.id === p.id);
          const nextList = idx >= 0 ? prevList.map((x, i) => (i === idx ? p : x)) : [...prevList, p];
          return {
            subsessionProposalsByParent: {
              ...s.subsessionProposalsByParent,
              [pid]: nextList,
            },
          };
        });
      }
      return { ok: true, proposal: p };
    } catch (err) {
      return { ok: false, error: err?.message || '网络异常' };
    }
  },

  /**
   * r398 M2: 消费 GET /api/bootstrap 已授权聚合载荷，一次性水合核心首屏状态，避免首帧扇出重复 GET。
   * 仅在 payload?.ok === true && payload.authed === true 时生效；严格尊重分档省略字段（如 readonly-approve）。
   */
  applyBootstrapSnapshot: (payload) => {
    if (!payload || typeof payload !== 'object' || payload.ok !== true || payload.authed !== true) {
      return false;
    }

    resetUnauthorizedDispatchCooldown();

    const authRaw = payload.auth && typeof payload.auth === 'object' ? payload.auth : {};
    const remoteAuthInfo = {
      resolved: true,
      authed: true,
      isLocal: authRaw.isLocal === true,
      viaTunnel: Boolean(authRaw.viaTunnel),
      required: Boolean(authRaw.required),
      accessProfile: typeof authRaw.accessProfile === 'string' && authRaw.accessProfile ? authRaw.accessProfile : null,
    };
    get().setRemoteAuth(remoteAuthInfo);

    const patch = {};

    // 1. projects / projectsError
    if (Array.isArray(payload.projects)) {
      patch.projects = payload.projects;
      patch.projectsAccessError = null;
      patch.listLoading = false;
    } else if (payload.projects === null && payload.projectsError?.code === 'no-disk-access') {
      patch.projects = [];
      patch.projectsAccessError = {
        hint: payload.projectsError.hint || '',
        canOpenSettings: Boolean(payload.projectsError.canOpenSettings),
      };
      patch.listLoading = false;
    }

    // 2. model
    const model = payload.model;
    if (model && typeof model === 'object' && !Array.isArray(model)) {
      if (model.model) patch.currentModel = model.model;
      if (Array.isArray(model.available)) patch.availableModels = model.available;
      patch.modelEffortMeta = (model.modelMeta && typeof model.modelMeta === 'object' && !Array.isArray(model.modelMeta))
        ? model.modelMeta
        : null;
      if (model.provider != null) patch.providerName = model.provider;
      try {
        const defEffort = sanitizeGlobalEffort(model.defaultEffort);
        if (!readGlobalEffort() && defEffort) patch.effort = defEffort;
        patch.defaultEffort = defEffort;
      } catch {}
    }

    // 3. provider（readonly-approve 下合法返回 null，不覆写为坏结构）
    const provider = payload.provider;
    if (provider && typeof provider === 'object' && !Array.isArray(provider) && provider.providerHint) {
      patch.currentProvider = provider;
    }

    // 4. sideBranches（兼容数组契约与对象字典）
    if (Array.isArray(payload.sideBranches) || (payload.sideBranches && typeof payload.sideBranches === 'object')) {
      const poisonKeys = new Set(['__proto__', 'constructor', 'prototype']);
      const map = {};
      const entries = Array.isArray(payload.sideBranches)
        ? payload.sideBranches
        : Object.values(payload.sideBranches);
      for (const item of entries) {
        if (!item || typeof item !== 'object') continue;
        const sid = String(item.sessionId || '').toLowerCase();
        if (!sid || poisonKeys.has(sid)) continue;
        const pid = String(item.parentSessionId || '').toLowerCase();
        map[sid] = {
          ...item,
          sessionId: sid,
          parentSessionId: poisonKeys.has(pid) ? '' : pid,
        };
      }
      patch.sideBranchesById = map;
    }

    // 5. permissionsPending
    if (Array.isArray(payload.permissionsPending)) {
      const now = Date.now();
      const seen = new Set();
      const nextPerms = [];
      for (const item of payload.permissionsPending) {
        if (!item || typeof item !== 'object' || !item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        nextPerms.push({ ...item, receivedAt: item.receivedAt || now });
      }
      patch.pendingPermissions = nextPerms;
    }

    if (Object.keys(patch).length > 0) {
      set(patch);
    }

    // 6. prefs（按实际存在键逐项水合，不触碰 readonly-approve 合法省略项）
    const prefs = payload.prefs && typeof payload.prefs === 'object' && !Array.isArray(payload.prefs)
      ? payload.prefs
      : null;
    if (prefs) {
      if (Array.isArray(prefs.hiddenProjects)) {
        get().applyHiddenProjects(prefs.hiddenProjects);
      }
      if (prefs.customTitles && typeof prefs.customTitles === 'object' && !Array.isArray(prefs.customTitles)) {
        get().applyRemoteTitles(prefs.customTitles);
      }
      if (prefs.autoTitles && typeof prefs.autoTitles === 'object' && !Array.isArray(prefs.autoTitles)) {
        get().applyRemoteAutoTitles(prefs.autoTitles);
      }
      if (prefs.context1m && typeof prefs.context1m === 'object' && !Array.isArray(prefs.context1m)) {
        get().applyRemoteContext1m(prefs.context1m);
      }
      if (prefs.sessionSync && typeof prefs.sessionSync === 'object' && !Array.isArray(prefs.sessionSync)) {
        get().applyRemoteSessionSync(prefs.sessionSync, { pushLocalOnly: false });
      }
      if (typeof prefs.displayName === 'string') {
        get().applyRemoteDisplayName(prefs.displayName);
      }
      if (prefs.sidebarView && typeof prefs.sidebarView === 'object' && !Array.isArray(prefs.sidebarView)) {
        get().applyRemoteSidebarView(prefs.sidebarView);
      }
      if (prefs.pinned && typeof prefs.pinned === 'object' && !Array.isArray(prefs.pinned)) {
        get().applyPinned(prefs.pinned);
      }
      if (typeof prefs.busySendMode === 'string') {
        get().applyRemoteBusySendMode(prefs.busySendMode);
      }
    }

    // 7. agentsActive
    if (payload.agentsActive && Array.isArray(payload.agentsActive.agents)) {
      const agents = payload.agentsActive.agents;
      const reqSeq = get().wsSeq || 0;
      get().reconcileSdkSessionStates?.(agents, reqSeq);
      const stAfter = get();
      const running = agents.filter((a) => (
        a
        && a.kind === 'chat-process'
        && a.stoppable === true
        && a.status !== 'idle'
        && a.status !== 'done'
        && a.status !== 'error'
        && a.sdkSessionState !== 'idle'
      ));
      stAfter.setRunningStatus?.(
        new Set(running.map((a) => a.sessionId).filter(Boolean)),
        new Set(running.map((a) => a.cwd).filter(Boolean)),
      );
      stAfter.reconcileLiveTurns?.(agents);
    }

    return true;
  },

  /**
   * r398 M2: 认证态全量复位（登出、401、WS 4001/session_revoked、无刷新登录切域共用）。
   * 原子清空历史缓存、在途请求、lastWsSeqBySid、全部业务/流式/草稿/权限/支线/Provider 内存态。
   */
  resetAuthSessionState: ({ keepRemoteAuth = false } = {}) => {
    sessionHistoryCache.revokeAll();
    lastWsSeqBySid.clear();
    inflightReqs.clear();
    _hiddenProjectsInFlight = null;
    inFlightSessionPinOps.clear();
    inFlightProjectPinOps.clear();
    inFlightSidebarViewFields.clear();
    pendingCanvasRecomposes.clear();
    reconcileHolds.clear();

    const st = get();
    let reqSeqs = st.historyReqSeqByTab;
    let jumpSeqs = st.historyJumpSeqByTab;
    for (let i = 0; i < HISTORY_PANE_SLOTS; i += 1) {
      reqSeqs = invalidateHistoryRequests(reqSeqs, i);
      jumpSeqs = resetHistoryJumpSeq(jumpSeqs, i);
    }

    const nextResetPatch = {
      projects: [],
      projectsAccessError: null,
      sessions: [],
      sessionsByProject: {},
      sessionsAccessErrorByProject: {},
      messages: [],
      selectedProject: null,
      selectedSession: null,
      paneSessions: [null, null, null, null, null, null],
      paneMessages: [[], [], [], [], [], []],
      paneMessagesSid: [null, null, null, null, null, null],
      historyPagingByTab: [null, null, null, null, null, null],
      historyLoadByTab: [null, null, null, null, null, null],
      historyReqSeqByTab: reqSeqs,
      paneTurnIndexByTab: [null, null, null, null, null, null],
      historyJumpSeqByTab: jumpSeqs,
      historyJumpStateByTab: [null, null, null, null, null, null],
      paneGenerations: Array.from({ length: 6 }, freshGeneration),
      usageTotalsBySession: {},
      historyStatsBySession: {},
      inheritanceSummaryBySession: {},
      ephemeralPaneWeights: null,
      pendingPermissions: [],
      activeAgents: {},
      viewingAgentByTab: {},
      subagentSplitPaneIds: {},
      resumingWorkflowRuns: {},
      stoppingWfAgents: {},
      subagentDrafts: {},
      liveSubUsage: {},
      bgTasks: {},
      backgroundSessions: {},
      runningSessionIds: new Set(),
      runningCwds: new Set(),
      sdkSessionStateBySid: {},
      sdkIdleExplicitBySid: {},
      completionToasts: [],
      attachmentRecoveryNotice: null,
      worktreeNotice: null,
      sideBranchesById: {},
      creatingBranchByParent: {},
      sideBranchNotice: null,
      subsessionProposalsByParent: {},
      subsessionProposalsAuthBlockedByParent: {},
      sessionProviderByKey: {},
      providerCatalogRaw: null,
      providerModelSelections: {},
      sessionProviderAlert: null,
      providerRows: [],
      currentProvider: { providerHint: 'anthropic', baseUrl: '', model: null },
      currentModel: null,
      availableModels: [],
      modelEffortMeta: null,
      autoAuditStatus: null,
      ctxMeasuredBySession: {},
      ctxBreakdownBySession: {},
      remoteControlled: {},
      draftAttachments: {},
      draftContextChips: {},
      draftCanvasSnapshots: {},
      contextChipNotice: null,
      messageQueue: {},
      hiddenProjects: null,
      hiddenProjectsLoading: false,
      hiddenProjectsError: null,
      pinnedProjects: [],
      pinnedSessions: [],
      pinnedSessionMeta: {},
      customTitles: {},
      autoTitles: {},
      context1mBySession: {},
      displayName: '',
      sidebarView: { groupMode: 'project', sortMode: 'recent', projectOrder: [], showAutomationSessions: true },
      sidebarFilters: { ...DEFAULT_SIDEBAR_FILTERS },
      artifactDock: null,
      loading: false,
      listLoading: false,
      error: null,
    };

    if (!keepRemoteAuth) {
      const resetAuth = { resolved: false, authed: false, isLocal: false, viaTunnel: false, accessProfile: null };
      if (typeof window !== 'undefined') window.__cguiRemoteAuth = resetAuth;
      nextResetPatch.remoteAuth = resetAuth;
      nextResetPatch.remoteAccessProfile = null;
    }

    set(nextResetPatch);
  },
}));

// claim draft 作为 hidden、空 text 的队列槽，与普通队列项留在同一旧格式快照中。
useStore.subscribe((s, prev) => {
  if (!prev) return; // 首次触发无 prev,无意义回写
  if (s.messageQueue !== prev.messageQueue) persistQueueSnapshot(s.messageQueue);
});

// r223 代码质量审查第 7 条:条目被任何路径移出队列(推送、核对、删除、排空弹出、清空、迁移……)时,一并清掉它在核对计次里的
// 记录(reconcileHolds 按 queueId,只在本次页面运行内计),免得只增不减。
useStore.subscribe((s, prev) => {
  if (!prev || s.messageQueue === prev.messageQueue || !reconcileHolds.size) return;
  const alive = new Set();
  for (const list of Object.values(s.messageQueue || {})) {
    if (Array.isArray(list)) for (const it of list) if (it?.queueId) alive.add(it.queueId);
  }
  for (const queueId of [...reconcileHolds.keys()]) if (!alive.has(queueId)) reconcileHolds.delete(queueId);
});

// When following the system, a preset family's fixed palette must flip with the
// OS — re-resolve the variant id on every prefers-color-scheme change so React
// state, localStorage and the DOM stay consistent. (data-theme-system mirroring
// for the default family lives in main.jsx.)
if (typeof window !== 'undefined' && window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const s = useStore.getState();
    if (s.themeTone === 'auto') s.setTheme(s.themeFamily, 'auto');
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('cgui:provider-change', () => {
    useStore.getState().clearContextExactCache();
  });
}

// r364: 统一监听全量 remoteAuth 作用域变化，联动 sessionHistoryCache 与全部 6 窗格三线中止/清空。
// pending -> local 首次初始化不递增 scopeEpoch、仅解封缓存读写，避免误杀冷启本机首屏在飞请求；
// 其余跨安全域或切入受限域瞬间清空全部 6 窗格全状态与双内存表并中止全部三线在途请求。
lastDispatchedAuthScope = deriveAuthScopeFromState(useStore.getState());
sessionHistoryCache.handleScopeChange(lastDispatchedAuthScope, 'pending');

subscribeAuthScopeChange((nextScope, prevScope) => {
  const res = sessionHistoryCache.handleScopeChange(nextScope, prevScope);
  if (!res.cleared) return;
  const st = useStore.getState();
  let reqSeqs = st.historyReqSeqByTab;
  let jumpSeqs = st.historyJumpSeqByTab;
  for (let i = 0; i < HISTORY_PANE_SLOTS; i += 1) {
    reqSeqs = invalidateHistoryRequests(reqSeqs, i);
    jumpSeqs = resetHistoryJumpSeq(jumpSeqs, i);
  }
  useStore.setState({
    paneMessages: [[], [], [], [], [], []],
    messages: [],
    paneMessagesSid: [null, null, null, null, null, null],
    paneTurnIndexByTab: [null, null, null, null, null, null],
    historyPagingByTab: [null, null, null, null, null, null],
    historyLoadByTab: [null, null, null, null, null, null],
    historyJumpStateByTab: [null, null, null, null, null, null],
    historyReqSeqByTab: reqSeqs,
    historyJumpSeqByTab: jumpSeqs,
    usageTotalsBySession: {},
    historyStatsBySession: {},
    inheritanceSummaryBySession: {},
    subsessionProposalsByParent: {},
    subsessionProposalsAuthBlockedByParent: {},
    loading: false,
  });
});

useStore.subscribe((state) => {
  const nextScope = deriveAuthScopeFromState(state);
  if (nextScope !== lastDispatchedAuthScope) {
    dispatchAuthScopeChange(nextScope);
  }
});
