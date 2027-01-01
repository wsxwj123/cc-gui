import { Router } from 'express';
import { spawn, execFileSync } from 'child_process';
import { dirname, join as pathJoin, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, statSync, writeFileSync, unlinkSync, readdirSync, watch, existsSync, createReadStream } from 'node:fs';
import { readFile, readdir, access, lstat, realpath } from 'node:fs/promises';
import { forEachLineNL } from '../utils/jsonl-parser.js';
import { markGuiManagedSessionWrite } from '../utils/gui-session-writes.js';
import { homedir, tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { query as sdkQuery, AbortError } from '@anthropic-ai/claude-agent-sdk';
import { cliQuery, cliSpawnOptions } from '../services/launch-gate.js';
import { mcpjsonLaunch } from '../services/mcpjson-approval.js'; // r249b
// r249a:开发包会话经 cliQuery 把关(未信任工作区不起进程);保留本文件对开发包的导入,单测的开发包替身照常生效。
const query = (p) => cliQuery(p, sdkQuery);
import { workspaceTrustGate, isWorkspaceTrusted, isManagedWorktreeTrustedForInternal } from '../services/workspace-trust.js';
import { resolveWorktreeTrustPrecheck } from '../services/worktree-ops.js';
import { getDefaultModel, isOfficialAnthropic } from '../services/model-resolver.js';
import { findSessionFile, readSessionTitles, readFirstRealUserText, findAgentRunEvidence, isSessionIdShape, AGENT_TERMINAL_STATUSES, readSubagentUsageForToolUse, isMovedToBackgroundResult, wellFormedRewindPoint, liveRewindPointOf, rewindPointIsStale, rewindPointSessionFile, scanQueueEvidence, readSessionRecordedCwdAndMode, verifySubagentOwnership, findWorkflowRunForToolUse } from '../services/session-reader.js';
import { dropAutoDenialsForSession, dropPendingForProc, dropPendingForSession, pendingUserCardCount, registerPermissionSettledHook, requestAutoDenialCard, requestElicitation, requestPermission, requestUserDialog, resolvePendingForSession } from './permissions.js';
import { cancelCuAccessForTurn, cleanupCuAccessForSession, pendingCuAccessCount, registerCuAccessSettledHook } from '../computer-use/cu-access.js';
import { appendUserAllowRules } from './settings.js';
import {
  checkContinuationCircuitBreaker,
  consumeContinuationTicket,
  consumeOneTimeAutoAllow,
  evaluateNoAlwaysGuards,
  grantOneTimeAutoAllow,
  issueContinuationTicket,
  normalizeSessionKey,
  peekContinuationTicket,
  resetContinuationChain,
  revokeAutoAllowByDenialId,
  revokeAutoAllowForSession,
  revokeContinuationTicketsForSession,
  toolCallFingerprint,
} from '../services/auto-denial.js';
import { buildAlwaysAllowUpdates, formatPermissionRule, isPathInsideDirs, resolveDirAuthTarget } from '../utils/permission-rules.js';
import { stripInheritedProviderEnv } from '../utils/provider-env.js';
import { resolveClaude, resolveSdkClaude, logSdkClaudeOnce, getSdkCliVersion, resolveDeliveryModes, parseCliVersion, versionAtLeast } from '../utils/claude-resolver.js';
import { winCmdSpawnSpec, spawnViaCmdExe } from '../utils/win-cmd.js';
import { repairOfficialCompat } from '../utils/session-repair.js';
import { contextTimeoutBudget, latestCountTokensOutcome, resolveModelWindowInfo, resolveModelWindow } from '../utils/context-tokens.js';
import { canonicalCwd, canonicalCwdWithin, statWithin, resolveProjectDirName, sameProjectDirName, isWindowsNetworkPath, PATH_GATE_MESSAGES, checkWorkspacePath } from '../utils/safe-path.js';
import { GENUI_SECTION_TEXT } from '../utils/genui-section.js';
import {
  WF_SAFE_ID, WF_RUN_ID, WF_AGENT_ID, WF_TOOL_USE_ID, WF_MAX_SNAPSHOT_BYTES,
  projectWorkflowProgress, workflowSnapshotPath, parseWorkflowTranscriptDir, parseWorkflowLaunchText,
} from '../utils/workflow-progress.js';
import {
  CONTROLLED_PROMPT_MAX_CHARS, sanitizeUserFollowupText, buildSubagentFollowupPrompt, evaluateInternalTurnGuard,
} from '../utils/controlled-prompts.js';
export { evaluateInternalTurnGuard };
import { broadcast, clients, broadcastSessionFileChange } from '../broadcast.js';
import { watchNewSessionFile } from '../utils/new-session-file-watch.js';
import {
  clearSessionPendingToolUses,
  recordSessionMediaFromMessage,
  rememberSessionFilePath,
} from '../services/session-media-registry.js';
import { isLocalReq } from '../services/auth.js';
import {
  checkActiveSlotStandardScope,
  checkChatScopeBody,
  clampStandardPermissionMode,
  isActiveSlotAllowedUnderScope,
  isStandardManagedTunnelReq,
  resolveExitPlanApprovedMode,
  resolveStandardSafePermissionMode,
} from '../services/local-only-gate.js';
import { SERVER_EPOCH } from '../utils/server-epoch.js';
import { recordDraftSessionBinding } from '../services/draft-session-bindings.js';
import { cliSupportsSnapshotFlag, snapshotFlagOn, primeHelpCache } from '../utils/prompt-cache-env.js';
import {
  gateAutoPermissionMode, thirdPartyAutoPreToolUse, thirdPartyAutoAskOutput, thirdPartyAutoMustPrompt,
} from '../services/auto-audit.js';
import {
  readKeepAliveIdleSync,
  readStallTimeoutSync,
  readThirdPartyAutoSync,
  readImageInlineSync,
  readSubagentSpawnApprovalSync,
  registerSubagentApprovalChangedHook,
} from './prefs.js';
import { inlineImageAttachments, imageInlineAllowed, promptHasImageCandidates, IMAGE_INLINE_ERROR } from '../utils/image-attach-inline.js';
import { upstreamNoVision } from '../services/openai-proxy.js';
import {
  ensureProxyStarted,
  registerIsolatedRoute,
  revokeRouteById,
  getProviderRevision,
  registerRouteRevokeListener,
  registerRouteInUseChecker,
  ROUTE_REVOKED_ERROR_MESSAGE,
} from '../services/proxy-route-registry.js';
import {
  resolveSessionRuntimeContext,
  buildSessionProviderEnvOverlay,
  migrateDraftBindingToSession,
  validateSessionBindingId,
  markDraftInFlight,
  clearDraftInFlight,
  beginSideTask,
  registerSessionSlotBridge,
  markSessionProviderInvalidated,
  markSessionSlotStarted,
  withSessionBindingLock,
  isSessionProviderError,
  writePrivateTmpSettingsFile,
  removeTmpSettingsFileWithRetry,
} from '../services/session-providers.js';
import { killTreeByPidAsync } from '../utils/process-tree.js';
import { isGiven, isMessageUuid, isMessageWithdrawn, isRefId, markMessageWithdrawn, messageWithdrawnBody, userTurnMessage, MESSAGE_UUID_FORMAT_ERROR } from '../utils/message-anchor.js';
// r217 S0:cleanChildEnv / stripHostClaudeEnv 搬到 utils/child-env.js;这里照旧导出,原有的导入方不用改。
import { cleanChildEnv, stripHostClaudeEnv } from '../utils/child-env.js';
export { cleanChildEnv, stripHostClaudeEnv };
import { beginHandoff, abortHandoff, noteLifecycle, noteSlotEnded, markLaterWithoutLifecycle, registerSlot, unregisterSlot, withdrawUuidsOfSlot, withdrawPendingOfSlot, pendingHandoffs, interruptCancelQueuedOfSlot, handoffVerdictOf, handoffStateOf, sessionHandoffs, withdrawUuids as withdrawSessionUuids } from '../services/handoff-ledger.js';
import { liveRegistration } from '../services/cli-session-registry.js';
import { setLiveQueryLookup, pickLiveQueries, cliConfigDir as resolveCliConfigDir } from '../services/native-catalog.js';
import { setPluginReloader } from '../services/plugin-reload.js';
import { sanitizePluginErrorText } from '../utils/plugin-git-url.js';
import { createQueueHandlers, queueErrorBody } from './chat-queue.js';
import {
  NATIVE_GUI_MODES,
  SUBAGENT_EFFORT_SET,
  SUBAGENT_ISOLATION_SET,
  SUBAGENT_MODEL_TIERS,
  SUBAGENT_MODEL_TIER_SET,
  HOOK_REASON_SUBAGENT_DONT_ASK,
  HOOK_REASON_SUBAGENT_SPAWN,
  isCliModeWider,
  isConfirmCommand,
  isDangerousCommand,
  isNarrowConfirmCommand,
  isSubagentSpawnTool,
  matchesSubagentAskRule,
  modeBreadth,
  nativeModeHookDecision,
  sanitizeSubagentDisplayText,
  strictestPermissionMode,
} from '../utils/perm-shared.js';
import { DONT_ASK_DENY_TEXT, denialKind } from '../utils/cli-strings.js';
import {
  cancelSessionPredict,
  configureInputPredictBridge,
  decideTurnPromptSuggest,
  triggerInputPredict,
} from '../services/input-predict.js';
import { isValidDialogueText, PRE_TRUNCATE_CHARS } from '../utils/input-predict-sanitize.js';

const RECENT_DIALOGUE_MAX = 6;
function preTruncateDialogue(str, maxUnits = PRE_TRUNCATE_CHARS) {
  if (typeof str !== 'string' || str.length <= maxUnits) return str;
  const last = str.charCodeAt(maxUnits - 1);
  return str.slice(0, last >= 0xd800 && last <= 0xdbff ? maxUnits - 1 : maxUnits);
}
function pushSlotRecentDialogue(slot, role, rawText, { uuid = null, messageId = null } = {}) {
  if (!slot || (role !== 'user' && role !== 'assistant')) return;
  const text = typeof rawText === 'string' ? preTruncateDialogue(rawText.trim(), PRE_TRUNCATE_CHARS) : '';
  if (!isValidDialogueText(role, text)) return;
  if (!Array.isArray(slot.recentDialogue)) slot.recentDialogue = [];
  const arr = slot.recentDialogue;
  if (role === 'assistant' && messageId && arr.length > 0 && arr[arr.length - 1].messageId === messageId) {
    arr[arr.length - 1] = { role, text, uuid, messageId };
  } else {
    arr.push({ role, text, uuid, messageId });
  }
  if (arr.length > RECENT_DIALOGUE_MAX) {
    arr.splice(0, arr.length - RECENT_DIALOGUE_MAX);
  }
}

/**
 * r372 F1: 在保持 chatCompatKey 精确键序不变的前提下，核对空闲热槽的 suggestOn 与本回合决策是否一致。
 * 不一致时：若有新鲜活后台任务则返回 'defer' 暂不强拆，否则返回 'close' 强制冷启重建。
 */
export function resolveSlotSuggestReuseMode(baseMode, { slotSuggestOn, wantSuggestOn, hasFreshTasks = false } = {}) {
  if (baseMode === 'close') return 'close';
  if (Boolean(slotSuggestOn) !== Boolean(wantSuggestOn)) {
    return hasFreshTasks ? 'defer' : 'close';
  }
  return baseMode;
}

configureInputPredictBridge({
  isSessionBusy: (sid) => {
    if (!sid) return false;
    const hit = findBusySlot(activeProcesses, sid);
    return Boolean(hit && !hit.slot.normalFinishClose);
  },
  getPendingUserCardCount: (sid) => pendingUserCardCount(sid),
});
import { deleteRewindPoint, rewindPointPath } from '../services/rewind-points.js';
import { normalizeRewindResult, outcomeOfRejection, rewindFailure } from '../services/native-file-rewind.js';
import { setSessionOpChecks, withSessionOp } from '../services/session-op-lock.js';
import { TurnMetricsTracker } from '../services/turn-metrics.js';
import { appendTurnMetrics } from '../services/turn-metrics-store.js';
import {
  checkBranchPermissionCeiling,
  ensureEmptyMcpConfigFile,
  getSideBranchAsync,
  getSideBranchSync,
  isSideBranchesLoadedSync,
} from '../services/side-branches.js';
import { permissionClass } from '../services/xsession-policy.js';

const MANUAL_COMPACT_PROMPT_RE = /^\/compact(?:\s|$)/i;
function isManualCompactPrompt(prompt) {
  return typeof prompt === 'string' && MANUAL_COMPACT_PROMPT_RE.test(prompt.trim());
}

// T2: 回合完成 WS 通知。前端切走会话时 SSE fetch 已被 abort(I4 渲染隔离的
// 切会话 effect),完成信号唯一可靠的来源是服务端。每次收尾(给流发 done、会话转空闲)
// 只广播一次:completeNotified 在复用常驻进程开新回合、已收尾的槽被续跑复活(r151t)时清零;
// 三条 stdout 路径(spawn 早期缓冲 / attached 实时 / detached 缓冲)都喂到这里。
// 客户端(useWebSocket)收到后:非当前聚焦会话 → 顶部悬浮提醒。
// (export 仅为可单测。)
export function maybeBroadcastTurnComplete(slot, line) {
  if (slot.completeNotified) return;
  // r300 (A22): 无人值守自动化回合由 automation:run-updated 经全量脱敏统一广播，不发未脱敏的 turn-complete 聊天气泡提醒
  if (slot.headless === true || slot.runtimeTurn?.tag?.automationRunId) {
    slot.completeNotified = true;
    return;
  }
  let obj;
  try { obj = JSON.parse(line); } catch { return; }
  if (obj.type !== 'result') return;
  slot.completeNotified = true;
  // SDK 引擎自管子进程,slot.proc 恒为 null —— 真正关 stdin 由消息泵的 input.close() 完成。
  // (旧裸 spawn 模型遗留的 slot.proc.stdin.end() 已删,它在 SDK 路径恒为 no-op。)
  const text = typeof obj.result === 'string' ? obj.result : '';
  const turnSid = obj.session_id || slot.sessionId || null;
  if (turnSid) markGuiManagedSessionWrite(turnSid);
  try {
    broadcast({
      type: 'turn-complete',
      sessionId: turnSid,
      // r219:命令行的会话目录名,只读建 slot 时存下的那份(见 turnCompleteProjectHash)
      projectHash: turnCompleteProjectHash(slot),
      isError: !!obj.is_error,
      summary: text.replace(/[#*`>\s]+/g, ' ').trim().slice(0, 160),
    });
  } catch {}
}

// r219:slot 工作目录对应的会话目录名,按命令行的换算(safe-path.js 的 resolveProjectDirName:真实路径、macOS 上 NFC、超长截断、
// projects 下已有只差大小写的目录时用磁盘拼写)。建 slot 时(登记之后、启动命令行之前)取一次,存在 slot.projectDirName 上,
// slot.projectDirNameFor 记它对应的 cwd;取真实路径超时不缓存(slot 上保持 null),之后用到时(子代理用量、/context 归属)重算。
// win32 照改前:按 canonicalCwd(cwd) 只做替换(Windows 上没实测过命令行的换算,本轮不改),不读也不写 slot 上的这份。
// 不抛错:取值出错按超时处理、返回 null(建 slot 后这一步若抛错,槽已登记却起不了命令行)。
// opts:platform 与透传给 resolveProjectDirName 的 realpathOf / timeoutMs / projectsDir,仅供单测注入。(export 仅为可单测。)
export async function slotProjectDirName(slot, { platform = process.platform, ...resolveOpts } = {}) {
  const cwd = slot.cwd;
  if (platform === 'win32') {
    if (!cwd) return '';
    // r320:win32 统一走异步限时 canonicalCwdWithin(不透传 resolveOpts.realpathOf,不读写 slot 缓存),
    // 防止 Windows 慢盘/离线共享阻塞事件循环;超时返回 null。
    let resolved = null;
    try {
      resolved = await canonicalCwdWithin(cwd, {
        platform: 'win32',
        ...(resolveOpts.timeoutMs !== undefined ? { timeoutMs: resolveOpts.timeoutMs } : {}),
      });
    } catch { resolved = null; }
    if (!resolved || resolved.timedOut) return null;
    return (resolved.canonical || '').replace(/[^A-Za-z0-9]/g, '-');
  }
  if (typeof slot.projectDirName === 'string' && slot.projectDirNameFor === cwd) return slot.projectDirName;
  let resolved = null;
  try { resolved = await resolveProjectDirName(cwd, { platform, ...resolveOpts }); } catch { resolved = null; }
  // 超时(或出错)不动 slot 上已有的值:与另一次成功的取值交错时,不把它冲掉。
  if (!resolved || resolved.timedOut) return null;
  slot.projectDirName = resolved.name;
  slot.projectDirNameFor = cwd;
  return resolved.name;
}

// r219:回合结束广播(同步)的 projectHash:只读 slot 上存的目录名,没有(建 slot 时取真实路径超时、cwd 为空)就是 null,页面按
// 「不知道是哪一栏」处理(同 cwd 为空时)。不退回只做替换:四类路径(符号链接、超长、分解字符、大小写不同)上那样算出的名字
// 不是命令行存会话的目录,会刷新错一栏。win32 照改前按原 cwd 只做替换。platform 仅供单测注入。(export 仅为可单测。)
export function turnCompleteProjectHash(slot, platform = process.platform) {
  const cwd = String(slot.cwd || '');
  if (!cwd) return null;
  if (platform === 'win32') return cwd.replace(/[^A-Za-z0-9]/g, '-');
  const name = slot.projectDirName;
  return typeof name === 'string' && name && slot.projectDirNameFor === slot.cwd ? name : null;
}

// r151t:这条消息是否说明"主 agent 正在跑回合"(白名单)。消息泵三处共用:已收尾的槽复活、跨会话回合收尾后的标记写回、
// 收尾等待窗(子代理去抖 / 输入预测)内取消并重新计时。为什么用白名单:命令行在回合 result 之后还会吐信息事件 ——
// 带 uuid 的用户消息(引导、跨会话投递)在它所在回合的 result 之后吐 command_lifecycle completed,另有 tool_use_summary、
// auth_status 等,旧黑名单把它们当成续跑,槽被假复活、再也等不到 result,流永不收到 done。
// 只认主 agent 顶层消息(parent_tool_use_id 为空;后台子代理自己的消息不算)。算:assistant、user(工具结果 / 消息回放)、
// stream_event、tool_progress、state 为 started 的 command_lifecycle(排队的消息轮到了,命令行开始处理它)。
// 其余一律不算:result、system 全部子类型、rate_limit_event、prompt_suggestion、command_lifecycle 的 queued / completed、
// tool_use_summary、auth_status、conversation_reset、keep_alive,以及任何未列出的类型。(export 仅为可单测。)
export function isMainAgentTurnActivity(m) {
  if (!m || m.parent_tool_use_id) return false;
  switch (m.type) {
    case 'assistant':
    case 'user':
    case 'stream_event':
      return true;
    case 'tool_progress':
      return m.heartbeat !== true;
    case 'command_lifecycle':
      return m.state === 'started';
    default:
      return false;
  }
}

// r223(接口 3.6):每个进程一个标记 mark,判命令行开始处理一条排队消息(command_lifecycle started)时是另起了新一轮('turn')
// 还是并入当前这一轮('absorbed')。进程启动时与每次 result 后为 'idle';主 agent 顶层的 assistant / user / stream_event /
// 非心跳 tool_progress 置 'activity';其余消息不改。started:idle → turn 且置 'turnStarted'(同时出队合成一轮的几条都是 turn);
// turnStarted → turn;activity → absorbed(工具边界并入)、mark 不变。纯函数,返回 { mark, kind },不是 started 时 kind 为 null。
export function queueStartKind(mark, event) {
  const current = mark === 'turnStarted' || mark === 'activity' ? mark : 'idle';
  if (!event || typeof event !== 'object') return { mark: current, kind: null };
  // r391:只有顶层 result 代表主回合结束;带 parent_tool_use_id 的子代理/内部 result 不改队列状态。
  if (event.type === 'result' && !event.parent_tool_use_id) return { mark: 'idle', kind: null };
  if (event.type === 'command_lifecycle') {
    if (event.state !== 'started') return { mark: current, kind: null };
    return current === 'activity' ? { mark: current, kind: 'absorbed' } : { mark: 'turnStarted', kind: 'turn' };
  }
  if (!event.parent_tool_use_id && (
    ['assistant', 'user', 'stream_event'].includes(event.type)
    || (event.type === 'tool_progress' && event.heartbeat !== true)
  )) return { mark: 'activity', kind: null };
  return { mark: current, kind: null };
}

// r223(接口 3.5、3.6):退出流程第 ① 步(chat-queue.js 的 releaseQueuedForShutdown)正在撤回的编号。消息泵给它们的 cancelled 推送带
// closing:true,页面据此把条目转核对、不直接重发(后端正在退出,孤儿命令行可能还在跑)。只在退出时写入,进程随即结束,不用回收。
const releasingForShutdown = new Set();

// r223(接口 3.6、3.7):消息泵每条消息调一次。按 queueStartKind 更新 slot.queueMark;later 编号开了新一轮 → slot.queuedTurn
// (「排队回合在跑」,POST /api/chat 据此回 409),这一轮的 result 到了清掉。lifecycle = 这条生命周期在账本里的记录
// (noteLifecycle 的返回,没登记过为 null):有记录且知道会话时返回要经全局推送通道发的 queue-lifecycle,否则 null。
export function trackQueueLifecycle(slot, procId, m, lifecycle) {
  const { mark, kind } = queueStartKind(slot.queueMark, m);
  slot.queueMark = mark;
  if (m?.type === 'result' && !m.parent_tool_use_id) slot.queuedTurn = false;
  if (!lifecycle) return null;
  // 第二批第 22 条:回合中途不带优先级推入(⚡ 并入、steer)、没赶上工具边界而在这一轮之后单独成轮的(pushToBusySlot 记在
  // slot.midTurnPushes),开始后同样算「排队回合在跑」。不按优先级一律记:POST /api/chat 自己的提问同样登记在账本里、同样有
  // started(判为 turn),一律记会把用户自己的回合也当成排队回合,同会话新消息就不能再按改动前的规则接管卡住的回合。
  const midTurn = slot.midTurnPushes instanceof Set && slot.midTurnPushes.has(lifecycle.uuid);
  if (m.state === 'started' && kind === 'turn' && (lifecycle.priority === 'later' || midTurn)) slot.queuedTurn = true;
  if (midTurn && m.state !== 'queued') slot.midTurnPushes.delete(lifecycle.uuid); // 已开始(并入或成轮)或有终态:不再需要
  if (!lifecycle.sessionId) return null;
  return {
    type: 'queue-lifecycle', sessionId: lifecycle.sessionId, pid: String(procId), uuid: lifecycle.uuid, state: m.state,
    ...(m.state === 'started' ? { kind } : {}),
  };
}

const __dirname = dirname(fileURLToPath(import.meta.url));

const router = Router();

// 客户端断连后 detachedStdout 会持续把 stdout 推进 earlyLines。给它上限防止长
// 会话+长时间断连下无界增长 OOM。超限停止缓冲 —— 重连时 fetchMessages 从 jsonl
// 读完整历史兜底,不丢数据。
const MAX_EARLY_LINES = 5000;

// Windows(cmd.exe /c 分支)专用:把内联 JSON 参数落成临时文件、改传路径。cmd.exe 会重
// 解析参数里的双引号(它不认 MSVCRT 的 \" 转义),内联 JSON 必被打碎。--settings 与
// --mcp-config 都接受"文件路径或 JSON 字符串",落盘即绕开。文件由调用方在进程退出后删。
// r249b(安全审计建议 4):落盘失败不再退回内联传参(内联时名字里的 %VAR% 会被 cmd.exe 展开,拦截名单对不上实际名字),
// 改为删掉这次已写出的文件、抛 CLI_SETTINGS_WRITE_FAILED,命令行不起;文件独占创建、0600。opts.dir、opts.write 只供单测注入。
export function jsonArgsToTempFiles(args, { dir = tmpdir(), write } = {}) {
  let next = args;
  const tempFiles = [];
  for (const flag of ['--settings', '--mcp-config']) {
    const idx = next.indexOf(flag);
    if (idx === -1 || idx + 1 >= next.length) continue;
    const val = next[idx + 1];
    if (typeof val !== 'string' || !val.trim().startsWith('{')) continue; // 已是路径
    let f;
    try { f = writePrivateFileSync(pathJoin(dir, tempSettingsName(flag.slice(2))), val, write); } catch (e) {
      for (const t of tempFiles) { try { unlinkSync(t); } catch {} }
      throw settingsWriteError(e, '命令行参数的临时文件');
    }
    if (next === args) next = args.slice();
    next[idx + 1] = f;
    tempFiles.push(f);
  }
  return { args: next, tempFiles };
}
// r249b(接口 3.3,安全审计建议 1):起命令行用的临时设置文件。独占创建(wx:同名已存在即失败,不跟随别人在共享临时目录里
// 预先放好的链接)、权限 0600;写不出抛错,写了一半的文件删掉(EEXIST 时那份文件不是这次建的,不删)。write 可注入只为单测模拟写失败。
function writePrivateFileSync(file, text, write = writeFileSync) {
  try { write(file, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 }); } catch (e) {
    if (e?.code !== 'EEXIST') { try { unlinkSync(file); } catch { /* 没建出来 */ } }
    throw e;
  }
  return file;
}
const tempSettingsName = (tag) => `cgui-${tag}-${process.pid}-${randomUUID()}.json`;
const settingsWriteError = (e, what = '带 MCP 拦截名单的临时设置文件') => Object.assign(
  new Error(`${what}写入失败(${e?.code || 'Error'}),未启动命令行`), { code: 'CLI_SETTINGS_WRITE_FAILED' });

/**
 * r313/r376:合并会话设置层(压缩联动 + .mcp.json 拦截名单 + 权限策略层 + 可选单会话服务商 env 覆写),
 * 安全合并 permissions 与 env 字段;全部均无时返回 null。mode==='global' 时不传 providerEnvOverlay，行为逐字不变。
 */
export function composeSessionSettingsLayer({ acw = null, mcpjsonLayer = null, permissionsLayer = null, providerEnvOverlay = null } = {}) {
  const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const hasAcw = isObj(acw);
  const hasMcp = isObj(mcpjsonLayer);
  const hasPerm = isObj(permissionsLayer);
  const hasProvEnv = isObj(providerEnvOverlay);
  if (!hasAcw && !hasMcp && !hasPerm && !hasProvEnv) return null;
  const cliLayer = {
    ...(hasAcw ? acw : null),
    ...(hasMcp ? mcpjsonLayer : null),
    ...(hasPerm ? permissionsLayer : null),
  };
  const hasAnyPerms = (hasAcw && isObj(acw.permissions))
    || (hasMcp && isObj(mcpjsonLayer.permissions))
    || (hasPerm && isObj(permissionsLayer.permissions));
  if (hasAnyPerms) {
    cliLayer.permissions = {
      ...(hasAcw && isObj(acw.permissions) ? acw.permissions : null),
      ...(hasMcp && isObj(mcpjsonLayer.permissions) ? mcpjsonLayer.permissions : null),
      ...(hasPerm && isObj(permissionsLayer.permissions) ? permissionsLayer.permissions : null),
    };
  }
  if (hasProvEnv) {
    // 先铺单会话 29 键隔离层，再叠加 acw.env（例如 CLAUDE_CODE_MAX_CONTEXT_TOKENS）确保物理窗校正不被擦除
    cliLayer.env = {
      ...providerEnvOverlay,
      ...(hasAcw && isObj(acw.env) ? acw.env : null),
    };
  }
  return cliLayer;
}

/**
 * r249b(接口 3.3) / r312 / r313:冷启动的命令行层设置(压缩联动 + .mcp.json 拦截名单 + 权限策略层,合成一个 --settings)落成临时文件 → { file, error }。
 * 达标 CLI(>=2.1.327)走 settingsDelivery:'initialize' 不落盘;低版本外置 CLI 回退此处保持 0600+wx 与失败闭合。
 */
export function writeSessionSettingsLayer({ acw = null, mcpjsonLayer = null, permissionsLayer = null } = {}, { dir = tmpdir(), write } = {}) {
  const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const hasMcp = isObj(mcpjsonLayer);
  const hasPerm = isObj(permissionsLayer);
  const cliLayer = composeSessionSettingsLayer({ acw, mcpjsonLayer, permissionsLayer });
  if (!cliLayer) return { file: null, error: null };
  try {
    return { file: writePrivateFileSync(pathJoin(dir, tempSettingsName('acw')), JSON.stringify(cliLayer), write), error: null };
  } catch (e) {
    if (!hasMcp && !hasPerm) return { file: null, error: null };
    const what = hasMcp && hasPerm
      ? '带 MCP 拦截名单与权限策略的临时设置文件'
      : (hasPerm ? '带权限策略的临时设置文件' : '带 MCP 拦截名单的临时设置文件');
    return { file: null, error: settingsWriteError(e, what) };
  }
}

// 模型名白名单:一次性 spawn(title/context/compact)把 model 当 `--model <v>` 参数传,
// Windows 走 cmd.exe /c。r110 后每个 token 各自带引号(winCmdSpawnSpec),`x&calc` 里的 `&`
// 已落在引号内不被 cmd 解释,本白名单降级为纵深防御:合法模型名只含 [\w.:\-\[\]/],不匹配
// 就不传该参数(回落默认模型)—— 拒绝注入而非放行。主 /chat 走 SDK 不经 cmd,无此面。
export const MODEL_ARG_RE = /^[\w.:\-\[\]/]{1,128}$/;
export function safeModelArg(m) {
  const s = String(m || '').trim();
  return MODEL_ARG_RE.test(s) ? s : '';
}

// 自动压缩窗口联动:第三方 provider 下按【本回合实际模型 + 当前激活 provider】实时决定
// 窗口,经 --settings 临时文件 per-spawn 覆盖(不写全局 settings.json,多会话互不影响;
// 模型/provider 变化会重开进程,下一回合自动用新值)。
// 优先级:用户显式设置(settings.json 顶层 autoCompactWindow,或 env 的
// CLAUDE_CODE_AUTO_COMPACT_WINDOW / CLAUDE_CODE_MAX_CONTEXT_TOKENS)> 本联动 > CLI 默认。
// 窗口来源见 resolveModelWindow:[1m] 后缀 > provider 实抓 > provider 手填 > 规则表。
// 官方 OAuth(无 ANTHROPIC_BASE_URL)恒 null:CLI 认识官方模型,自动窗口本就准确。
//
// CLI 2.1.221 二进制 + headless /context 实测确认的语义(别再按旧注释的 ×0.85 理解):
//   有效窗口 = min(CLI 自己认的模型窗口, settings.autoCompactWindow)
//   压缩线   = 有效窗口 − min(模型最大输出, 20000) − 13000   ← 固定预留,不是乘百分比
//   硬阻断线 = CLI 自己认的模型窗口 − min(模型最大输出, 20000) − 3000
// 关键:CLI「自己认的模型窗口」对任何它不认识的第三方模型名恒为 200,000,只有两条路能抬高
// ——模型名里带 [1m],或 env.CLAUDE_CODE_MAX_CONTEXT_TOKENS(仅对非 claude- 前缀的模型名生效)。
// 因此单写 autoCompactWindow 抬不动窗口(会被 min 钳回 200K),等于把 1M 的第三方模型压到
// 17% 还顺带武装 ~180K 的硬阻断线。两个键必须一起写:MAX_CONTEXT_TOKENS 校正 CLI 的窗口
// 认知,autoCompactWindow 负责武装主动压缩 —— 不写它时 CLI 只做被动压缩(等上游报错才压,
// 且靠匹配 Anthropic 格式的错误文案,第三方中转的文案不一定匹配,兜不住)。
// autoCompactWindow 的 CLI schema 是 int [100000, 1000000],且越界值被 zod .catch(void 0)
// 静默丢弃(不报错),所以钳位是必须的不是可选的。
//
// 模型窗口规则表与 resolveModelWindowInfo / resolveModelWindow 已下沉至 utils/context-tokens.js（r328 共用）。

// 当前激活 provider 条目(active-provider.json → custom-providers.json)。读不到返 null
// (→ 窗口解析只剩 [1m]/规则表两档)。
function readActiveProviderEntry() {
  try {
    const activeId = JSON.parse(readFileSync(pathJoin(homedir(), '.claude-gui', 'active-provider.json'), 'utf8'))?.id;
    if (!activeId) return null;
    const cp = JSON.parse(readFileSync(pathJoin(homedir(), '.claude-gui', 'custom-providers.json'), 'utf8'));
    const list = Array.isArray(cp) ? cp : (cp?.providers || []);
    return list.find((p) => p?.id === activeId) || null;
  } catch { return null; }
}

// 供显示层(上下文徽章分母/压缩预警/明细底数)与压缩联动同源取窗口:第三方按
// resolveModelWindow 解析;若用户手写 CLAUDE_CODE_MAX_CONTEXT_TOKENS、填了非法显式值
// (如 0/负数/非数字),或显式压缩窗下模型不允许注入物理窗口/无解析窗口,均返回 null 与
// init/联动让位口径对齐,避免首帧拿被让位的 provider 窗口造成发消息后跳变;
// 若用户显式设置了正数压缩窗口且模型允许注入物理窗口,则按 min(显式压缩窗, 模型真实物理窗)
// 对齐;官方(无 BASE_URL)返回 null —— 前端本地表对官方是准的,且避免显示层与 CLI 自身口径打架。
export function resolveUserClaudeConfigDir() {
  const resolved = resolveCliConfigDir(process.env, homedir());
  if (resolved.unsafe) return pathJoin(homedir(), '.claude');
  return resolved.dir;
}

function readUserSettingsJsonSync() {
  return JSON.parse(readFileSync(pathJoin(resolveUserClaudeConfigDir(), 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
}

// r344: 三层 settings 的 permissions.ask 独立容错双保险检查（不复用吞错 helper）：
// 仅 ENOENT 跳过；非绝对 CLAUDE_CONFIG_DIR、非绝对 cwd、非 ENOENT 读错、损坏 JSON 或非法 permissions/ask 结构（含非字符串元素）均 Fail-Closed 返回 true。
export function hasExplicitSubagentAskRuleSync(cwd, toolName, subagentType) {
  if (!isSubagentSpawnTool(toolName)) return false;
  const cfgDir = resolveCliConfigDir(process.env, homedir());
  if (cfgDir.unsafe) return true;
  const files = [cfgDir.settingsFile];
  if (cwd !== undefined && cwd !== null) {
    if (typeof cwd !== 'string') return true;
    const cleanCwd = cwd.trim();
    if (cleanCwd) {
      if (!isAbsolute(cleanCwd)) return true;
      files.push(
        pathJoin(cleanCwd, '.claude', 'settings.json'),
        pathJoin(cleanCwd, '.claude', 'settings.local.json'),
      );
    }
  }
  for (const file of files) {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (e) {
      if (e?.code === 'ENOENT') continue;
      return true;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      return true;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    if (parsed.permissions !== undefined) {
      if (!parsed.permissions || typeof parsed.permissions !== 'object' || Array.isArray(parsed.permissions)) {
        return true;
      }
      if (parsed.permissions.ask !== undefined) {
        if (!Array.isArray(parsed.permissions.ask) || parsed.permissions.ask.some((item) => typeof item !== 'string')) {
          return true;
        }
        if (matchesSubagentAskRule(parsed.permissions.ask, toolName, subagentType)) {
          return true;
        }
      }
    }
  }
  return false;
}

// r344: 实时解析四档子代理模型映射（优先级：用户级 settings.json env > 激活自定义 provider tierModels > null）。
export function readTierModelsSync() {
  const out = { sonnet: null, opus: null, haiku: null, fable: null };
  let settingsEnv = null;
  try {
    const raw = readFileSync(pathJoin(resolveUserClaudeConfigDir(), 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.env && typeof parsed.env === 'object') {
      settingsEnv = parsed.env;
    }
  } catch {}
  const activeEntry = readActiveProviderEntry();
  const providerTiers = (activeEntry?.tierModels && typeof activeEntry.tierModels === 'object')
    ? activeEntry.tierModels
    : null;
  const envKeyMap = {
    sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
  };
  for (const tier of SUBAGENT_MODEL_TIERS) {
    const fromEnv = settingsEnv?.[envKeyMap[tier]];
    if (typeof fromEnv === 'string' && fromEnv.trim()) {
      const clean = sanitizeSubagentDisplayText(fromEnv, { maxChars: 128 }).text;
      if (clean) {
        out[tier] = clean;
        continue;
      }
    }
    const fromProvider = providerTiers?.[tier];
    if (typeof fromProvider === 'string' && fromProvider.trim()) {
      const clean = sanitizeSubagentDisplayText(fromProvider, { maxChars: 128 }).text;
      if (clean) out[tier] = clean;
    }
  }
  return out;
}

// r344: 纯内存代数隔离「本会话不再询问」豁免表（绝不落盘，开关翻转清表并推进代数，彻底根除跨翻转残留）。
const SUBAGENT_BYPASS_MAX = 512;
const subagentSessionBypass = new Map();
let subagentBypassEpoch = 0;

function setSubagentBypassKey(sidKey) {
  if (!sidKey) return;
  if (subagentSessionBypass.has(sidKey)) subagentSessionBypass.delete(sidKey);
  subagentSessionBypass.set(sidKey, true);
  while (subagentSessionBypass.size > SUBAGENT_BYPASS_MAX) {
    const oldest = subagentSessionBypass.keys().next().value;
    if (oldest === undefined) break;
    subagentSessionBypass.delete(oldest);
  }
}

export function getSubagentBypassEpoch() {
  return subagentBypassEpoch;
}

export function clearAllSubagentSessionBypass() {
  subagentSessionBypass.clear();
  subagentBypassEpoch += 1;
}

export function clearSubagentSessionBypass(sessionId) {
  const key = normalizeSessionKey(sessionId);
  if (key) subagentSessionBypass.delete(key);
}

export function grantSubagentSessionBypass(slot) {
  if (!slot) return;
  const key = normalizeSessionKey(slot.sessionId);
  if (key) {
    setSubagentBypassKey(key);
    delete slot.subagentSpawnBypassEpoch;
  } else {
    slot.subagentSpawnBypassEpoch = subagentBypassEpoch;
  }
}

export function migrateDraftSubagentBypass(slot, boundSessionId) {
  if (!slot) return;
  const key = normalizeSessionKey(boundSessionId);
  if (key && slot.subagentSpawnBypassEpoch === subagentBypassEpoch) {
    setSubagentBypassKey(key);
  }
  delete slot.subagentSpawnBypassEpoch;
}

export function isSubagentBypassed(slot) {
  if (!slot) return false;
  const key = normalizeSessionKey(slot.sessionId);
  if (key) {
    if (!subagentSessionBypass.has(key)) return false;
    setSubagentBypassKey(key);
    return true;
  }
  return slot.subagentSpawnBypassEpoch === subagentBypassEpoch;
}

registerSubagentApprovalChangedHook(() => {
  clearAllSubagentSessionBypass();
});

export function resolveDisplayWindowInfo(model, runtimeCtx = null) {
  try {
    const st = readUserSettingsJsonSync();
    const isBound = runtimeCtx && runtimeCtx.mode === 'session';
    const isThirdParty = isBound ? !runtimeCtx.isOfficial : Boolean(st?.env?.ANTHROPIC_BASE_URL);
    if (!isThirdParty) return { window: null, origin: null };
    if (hasExplicitMaxContextTokens(st)) return { window: null, origin: null };
    const providerEntry = isBound ? runtimeCtx.descriptor : readActiveProviderEntry();
    const explicit = explicitCompactWindow(st);
    if (explicit !== undefined) {
      if (!explicit || !canInjectMaxContextTokens(model)) return { window: null, origin: null };
      const info = resolveModelWindowInfo(model, providerEntry);
      if (!(info.window > 0)) return { window: null, origin: null };
      return {
        window: Math.min(explicit, info.window),
        origin: explicit <= info.window ? 'explicit' : info.origin,
      };
    }
    return resolveModelWindowInfo(model, providerEntry);
  } catch { return { window: null, origin: null }; }
}
export function resolveDisplayWindow(model, runtimeCtx = null) {
  return resolveDisplayWindowInfo(model, runtimeCtx).window;
}

// r103/r282:本回合【GUI 侧认定的窗口】,随 init 下发给前端当徽章分母。
// 为什么需要它:CLI 对它不认识的第三方模型名自报窗口恒 200,000
// (result.modelUsage[*].contextWindow),而 GUI 已经用 CLAUDE_CODE_MAX_CONTEXT_TOKENS
// 把它的真实窗口认知与压缩线抬到了这里返回的值 —— 分母不跟着这个走,显示就与 CLI 的
// 实际压缩行为相反(用户实报:手填 1M,第一轮后徽章变回 200k)。
// source:'explicit'=用户显式设置且无法/不注入物理窗口(官方 / claude-* / 手写 MCT / 无解析),
// 前端按 min(显式值, CLI 自认窗口) 钳位;'linked'=本联动算出的有效窗口(含第三方显式
// autoCompactWindow 与注入物理窗口取小的情形);null=不干预(官方 OAuth / 无解析)→ 前端落 CLI 自报。
// 让位判据与 resolveCompactWindowSettings、resolveDisplayWindowInfo 共用 explicitCompactWindow,
// 不是各写一份。
export function resolveLinkedWindowInfo(model, runtimeCtx = null) {
  try {
    const st = readUserSettingsJsonSync();
    const isBound = runtimeCtx && runtimeCtx.mode === 'session';
    const isThirdParty = isBound ? !runtimeCtx.isOfficial : Boolean(st?.env?.ANTHROPIC_BASE_URL);
    const providerEntry = isBound ? runtimeCtx.descriptor : readActiveProviderEntry();
    const explicit = explicitCompactWindow(st);
    if (explicit !== undefined) {
      // 设了但解析不出正数(如 autoCompactWindow:0 / env 写了非数字)→ 联动仍让位,但也没有
      // 可上报的分母,回落 CLI 自报。
      if (!explicit) return { window: null, source: null, origin: null };
      if (isThirdParty && !hasExplicitMaxContextTokens(st) && canInjectMaxContextTokens(model)) {
        const { window: win, origin: modelOrigin } = resolveModelWindowInfo(model, providerEntry);
        if (win > 0) {
          return {
            window: Math.min(explicit, win),
            source: 'linked',
            origin: explicit <= win ? 'explicit' : (modelOrigin || 'explicit'),
          };
        }
      }
      return { window: explicit, source: 'explicit', origin: 'explicit' };
    }
    if (!isThirdParty) return { window: null, source: null, origin: null };
    const { window: win, origin } = resolveModelWindowInfo(model, providerEntry);
    return win ? { window: win, source: 'linked', origin } : { window: null, source: null, origin: null };
  } catch { return { window: null, source: null, origin: null }; }
}

// 本回合要 per-spawn 合并进 --settings 的压缩相关配置。返回 null = 不干预,交 CLI 默认。
// 返回值就是写进临时 settings 文件的整个对象(见下方 spawn 处),两个键的分工见上方注释。
// 「用户显式设置了压缩窗口吗」的唯一判据 —— 压缩联动(resolveCompactWindowSettings)、
// 徽章分母(resolveLinkedWindowInfo)与 /api/model-window(resolveDisplayWindowInfo)共用,
// 避免多份判据漂移。
// 三个键都算显式:设置页写的顶层 autoCompactWindow、env 的 CLAUDE_CODE_AUTO_COMPACT_WINDOW,
// 以及 CLAUDE_CODE_MAX_CONTEXT_TOKENS(改用两键联动后真正决定物理窗口的就是它;GUI 没有对应
// UI,用户手写在 settings.json 里就是刻意的,绝不覆盖)。
// 返回 undefined = 用户没设;否则返回该显式窗口值,设了但解析不出正数则返回 null。
function explicitCompactWindow(st) {
  const raw = typeof st?.autoCompactWindow === 'number'
    ? st.autoCompactWindow
    : (st?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW || st?.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// 用户是否在 settings.json 中显式配置了物理窗口覆盖 CLAUDE_CODE_MAX_CONTEXT_TOKENS。
function hasExplicitMaxContextTokens(st) {
  const raw = st?.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  return raw !== undefined && raw !== null && raw !== '';
}

// 模型名是否允许通过 CLAUDE_CODE_MAX_CONTEXT_TOKENS 校正物理窗口:
// CLI 对 claude-* 前缀与裸别名(opus/sonnet/haiku,会被 CLI 展开为 claude-*)忽略该环境变量;
// 带 [1m] 后缀已有最高优先级 1M,空串无模型可注入,均不额外注入。
function canInjectMaxContextTokens(model) {
  const m = String(model || '').trim();
  if (!m) return false;
  return !/^(claude-|opus$|sonnet$|haiku$)/i.test(m) && !/\[1m\]/i.test(m);
}

// compatKey 用的压缩窗口指纹(纯函数,由同一次 acwSettings 与 linkedWin 派生,不增加 IO):
// 同时覆盖注入物理窗(CLAUDE_CODE_MAX_CONTEXT_TOKENS)与实际生效压缩窗(autoCompactWindow / linkedWin.window),
// 确保同一物理窗模型在默认/显式压缩窗间切换或官方显式压缩窗变更时 acw 变化,含活后台任务也不命中 defer。
export function compatKeyAcwFingerprint(acwSettings, linkedWin) {
  const mct = acwSettings?.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS ?? null;
  const eff = acwSettings?.autoCompactWindow ?? linkedWin?.window ?? null;
  if (mct === null && eff === null) return null;
  return `${mct ?? ''}:${eff ?? ''}`;
}

export function resolveCompactWindowSettings(model, runtimeCtx = null) {
  try {
    const st = readUserSettingsJsonSync();
    const isBound = runtimeCtx && runtimeCtx.mode === 'session';
    const isThirdParty = isBound ? !runtimeCtx.isOfficial : Boolean(st?.env?.ANTHROPIC_BASE_URL);
    if (!isThirdParty) return null;                   // 官方,CLI 自动已准确
    if (hasExplicitMaxContextTokens(st)) return null;                // 用户手写物理窗口,绝不覆盖
    const providerEntry = isBound ? runtimeCtx.descriptor : readActiveProviderEntry();
    const explicit = explicitCompactWindow(st);
    if (explicit !== undefined) {
      // r282:用户显式设置了 autoCompactWindow / CLAUDE_CODE_AUTO_COMPACT_WINDOW 时,不写
      // autoCompactWindow 覆盖用户选择,但对第三方非 claude- 且无 [1m] 的已知窗口模型仍注入
      // CLAUDE_CODE_MAX_CONTEXT_TOKENS 校正物理窗口,避免老版 CLI 跌回 200K 或新版 CLI
      // 对 128K 小窗误用大值撞上游上限。
      if (!explicit || !canInjectMaxContextTokens(model)) return null;
      const win = resolveModelWindow(model, providerEntry);
      return win > 0 ? { env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(win) } } : null;
    }
    const win = resolveModelWindow(model, providerEntry);
    if (!win) return null;
    return {
      // 主动压缩的触发窗口。CLI 拿到后自己扣掉输出与摘要预留(约 33K)才触发,所以这里
      // 给真实窗口即可 —— GUI 再乘一遍百分比 = 折上折,已删。
      // schema 是 int [100000, 1000000] 且越界值静默丢弃(zod .catch(void 0)),所以钳位
      // 是必须的。<100K 的小窗(如 kimi 不开 1M 的默认档)抬到下限 100K 不会谎报窗口 ——
      // 有效窗口 = min(MAX_CONTEXT_TOKENS, 本值),下面那行已把真值告诉 CLI,min 会拉回来
      // (实测:MCT=64000 + acw=100000 → /context 报 64k 窗口、压缩线 35K,正确)。
      // 例外:模型名以 claude- 开头时 CLI 忽略 MAX_CONTEXT_TOKENS(见下方注释),此时抬到
      // 100K 下限的小窗保护落空 —— 但实测结局与改前的"直接不干预"完全相同(压缩线永远
      // 够不着,会话在真窗口处被上游打死;硬阻断线两版都是 CLI 自认窗口算的,不受影响),
      // 不是新引入的伤害。要踩中须同时满足"模型名 claude-*"+"真实窗口<100K"。
      autoCompactWindow: Math.min(Math.max(win, 100_000), 1_000_000),
      // 校正 CLI 对第三方模型窗口的认知:它不认识的模型名一律按 200K 算,只写
      // autoCompactWindow 会被 min(200K, 值) 钳回去抬不动。CLI 只对非 claude- 前缀的
      // 模型名读这个 env,claude-* 走它自己的表,写了不生效也无害。
      // --settings 的 env 与 settings.json 是【按键深合并】,只加这一个键,
      // ANTHROPIC_BASE_URL / AUTH_TOKEN 等原样保留,第三方不会断线。
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(win) },
    };
  } catch { return null; }
}

// spawn claude 的统一入口:路径解析交给 claude-resolver(PATH → login shell →
// npm prefix → 固定候选),此处只处理平台执行形态。
// Windows:npm 装的 claude 是 claude.cmd,Node spawn 无法直接执行(.cmd 必须经
// cmd.exe;Node 出于安全也拒绝直接跑 .cmd)→ cmd.exe /c 包一层,并把超长的
// --settings inline JSON 落临时文件传路径(避开 cmd.exe 对 JSON 引号的破坏)。
export function claudeSpawn(args, opts) {
  opts = cliSpawnOptions(opts); // r249a:工作目录须已信任或属 CC-GUI 自有目录;没给工作目录的放到 CC-GUI 自有空目录
  // 0.2.509 W-A8: 所有经 claudeSpawn 拉起的后台 CLI 子进程在 Windows 无控制台装机版默认隐藏黑窗（调用方显式指定时尊重）。
  if (opts.windowsHide === undefined) opts.windowsHide = true;
  const resolved = resolveClaude()?.path || null;
  if (process.platform === 'win32') {
    if (spawnViaCmdExe(resolved)) {
      const { args: finalArgs, tempFiles } = jsonArgsToTempFiles(args);
      // r110:引号规则统一走 winCmdSpawnSpec(每 token 独立引号 + verbatim),旧写法会让参数里的
      // `< > | & ^` 被 cmd 当元字符解释掉。
      const s = winCmdSpawnSpec(resolved, finalArgs, opts);
      const proc = spawn(s.file, s.args, s.opts);
      // C5:CLI 启动即读取 --settings 文件,进程退出后删掉,避免每回合一个 cgui-settings-*.json
      // 在 Windows tmp 里持续堆积(用户报告)。
      if (tempFiles.length) proc.on('close', () => {
        for (const f of tempFiles) { try { unlinkSync(f); } catch {} }
      });
      return proc;
    }
    // 解析到 .exe(或其他可直接执行路径)→ 直接 spawn 该路径,比裸 'claude' 更可靠
    // (裸名在只有 .cmd/无 .exe 的 PATH 下会 ENOENT)。
    if (resolved) return spawn(resolved, args, opts);
  }
  // 非 Windows:解析到绝对路径就用它(PATH 外安装位也能 spawn);落空回落裸 'claude'。
  return spawn(resolved || 'claude', args, opts);
}

// Windows 残留 NUL 文件清扫。模型跑 shell 命令时常加 cmd 风格 `>NUL`/`2>NUL`,而
// GUI 在 Windows 上经 Git Bash 执行 —— `NUL` 不是空设备而是普通文件名,会在 cwd 留下
// 一个名为 NUL 的垃圾文件(用户报告:跑 teacher-paper/fetch-everything 等技能后出现)。
// 回合结束扫 cwd 顶层删之。仅匹配保留名 NUL(任何大小写),零误删风险。删除保留名文件
// 必须用 \\?\ 扩展长度前缀,否则 fs 会把 NUL 当设备而非文件。仅 Windows 生效。
function sweepWinNulFiles(dir) {
  if (process.platform !== 'win32' || !dir) return;
  try {
    for (const name of readdirSync(dir)) {
      if (/^nul$/i.test(name)) {
        try { unlinkSync('\\\\?\\' + pathJoin(dir, name)); } catch {}
      }
    }
  } catch {}
}

// Windows:回合期间实时监听整棵 cwd,NUL 文件一出现立刻删 —— 比"回合结束才扫顶层"更稳:
// ① 覆盖子目录(技能可能在子目录建 NUL);② 抢在 OneDrive 检测到非法名(NUL 是保留名)
// 弹"重命名"前删掉。递归 watch 仅 Windows 原生支持且高效;回调只对 basename=NUL 动手。
// 返回 watcher(调用方在回合结束 close 它);非 Windows / 失败返回 null。
function startWinNulWatcher(dir) {
  if (process.platform !== 'win32' || !dir) return null;
  try {
    const w = watch(dir, { recursive: true }, (_evt, name) => {
      if (!name) return;
      const base = String(name).split(/[\\/]/).pop();
      if (/^nul$/i.test(base)) {
        try { unlinkSync('\\\\?\\' + pathJoin(dir, name)); } catch {}
      }
    });
    // r29:watch 句柄出错(cwd 被删/句柄耗尽)不设 error 监听会 throw 成
    // uncaughtException → crash.log 被这类噪音淹没,真正的事故反而看不见。
    // 静默关闭即可:删 NUL 是尽力而为的辅助,回合结束本来就会 close。
    w.on('error', () => { try { w.close(); } catch {} });
    return w;
  } catch { return null; }
}

// 跨平台杀进程树。Windows 不支持 POSIX signal,proc.kill('SIGTERM') 只杀直接子
// (claude CLI 本身),它派生的 node/MCP 子进程留在系统里继续吃 CPU。Windows 必
// 须用 `taskkill /F /T /PID` (/T = 杀整树,/F = 强制) 才能彻底清理。Bug #1。
function killProcessTree(proc) {
  if (!proc || proc.killed) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { stdio: 'ignore' }); } catch {}
  } else {
    proc.kill('SIGTERM');
    setTimeout(() => { if (!proc.killed) proc.kill('SIGKILL'); }, 5000).unref();
  }
}

// procId → {
//   proc, earlyLines, earlyTail, earlyErrors, exitCode, attached,
//   sessionId, cwd, model, promptPreview, permissionMode, startedAt
// }
// Exported via getActiveChatProcesses() so the agents/processes routes can
// surface the live list to the GUI's Subagent monitor panel.
const activeProcesses = new Map();

/** r343: 纯只读无副作用返回当前进程活跃对话槽的合法工作区 cwd 列表（覆盖新会话首轮尚未落盘到 ~/.claude/projects 的极短窗口）。 */
export function getActiveSessionWorkspaces() {
  const cwds = new Set();
  for (const slot of activeProcesses.values()) {
    if (typeof slot?.cwd === 'string' && slot.cwd.trim()) {
      cwds.add(slot.cwd.trim());
    }
  }
  return [...cwds];
}

// r229(方案 1.4 第 1 步、1.6):把「按会话号或工作区找活会话进程的查询对象」注入取数层(取数层不导入本文件,避免循环导入)。
// 能用 = slotUsable(存活、不在关闭中、输入没关),空闲或回合中都行(实测回合中调只读控制请求毫秒返回、回合照常结束,E13)。
// 判断在 pickLiveQueries(安全审计修复四):只取工作区与请求的规范化后相同、能用的进程,会话号匹配的排第一;请求不带工作区不取。
// 读工具清单取第一个(同一工作区的会话读同一组 MCP 配置);读命令清单只借会话号自己的进程(取数层判断)。
// r230(方案 1.2、1.9):list 的每一项另给 idle 与 markSynced。idle = 空闲、没被预订、仍能接新回合(回合间还有后台任务的也算空闲);
// markSynced(epoch) 在这个进程里按工作区停用 / 启用成功后,把它的兼容键改成新的 MCP 代数,下一条消息照常复用。
// bumpMcpEpoch(cwd) 把这个工作区的 MCP 代数加一并返回新值(见 bumpMcpWorkspaceEpoch)。
export function liveQueryEntries(slots, args = {}) { // export 仅为可单测
  return pickLiveQueries(slots, args, {
    usable: (slot) => !!slot?.query && slotUsable(slot),
    canonical: canonicalCwd,
  }).map((slot) => ({
    sessionId: slot.sessionId,
    query: slot.query,
    idle: !!slot.idle && !slot.reservedBy && slotUsable(slot),
    markSynced: (epoch) => { slot.compatKey = withMcpWsEpoch(slot.compatKey, epoch); },
  }));
}
setLiveQueryLookup({
  list: (args = {}) => liveQueryEntries(activeProcesses.values(), args),
  bumpMcpEpoch: (cwd) => bumpMcpWorkspaceEpoch(cwd),
});

// A1(D1)/A2(D2) 停止范围判定 —— 抽成纯函数供 tests/unit/check-stop-epoch-scope.mjs 单测。
// 背景:liveTasks 跨回合保留(条目带 epoch),但此前只用于优雅窗计数,没用来决定"给谁发
// stopTask" → 打断当前回合会连带杀掉上一回合派出、仍在后台跑的子代理(原生 Esc 不杀,GUI
// 自己另有「停止后台 N」总闸,设计意图本就分开)。
//   shellTasks     Bash run_in_background:选择性停止刻意保留(误杀不可恢复)
//   stoppableTasks 本回合的非 shell 任务(allTasks 时=全部非 shell):发 stopTask
//   keptTasks      跨回合仍活着的后台子代理:本次不停,并抑制 closing / abort(否则进程一死连坐)
// allTasks=true 由「停止后台 N」总闸传入 → keptTasks 恒空,分组与改动前逐字等价。
// ⚠️ 口径差异(真机实测的 bug):shellTasks / stoppableTasks 收 map key(=task_id),后续
// stopTask(tid) 扇出靠它;keptTasks 却是回给客户端当 keptToolUseIds 用的,前端 visited 以
// tool_use_id(toolu_xxx)为键 → 推 task_id 永不命中、排除机制静默失效。故 keptTasks 收
// 条目的 toolUseId(缺失时回落 tid:前端 visited 不会命中,该条目维持改动前"不被排除"的旧行为)。
// 两种口径不可互换。
// now:陈旧判据的时基(默认取当前时刻,单测可注入)。终态通知丢失的残留条目会永远留在
// liveTasks 里,若照样归入 keptTasks,idle 分支会认为"没有可停对象"直接 no-op、活跃分支的
// abort 兜底被 shouldSuppressAbort 永久抑制 → 停止彻底失效。故年龄 ≥ LIVE_TASK_FRESH_MS
// 的跨回合【非 shell】条目按陈旧处理归入可停(与本函数"宁可多停,不让停止静默失效"的原则
// 一致;窗口与看门狗非 shell 支同款 LIVE_TASK_FRESH_MS)。
// shell 不看年龄也不看 epoch,一律先归 shellTasks(选择性停止刻意保留,误杀不可恢复)——
// 这就是下面 keptTasks 里"跨回合条目只可能是非 shell"的原因;它与看门狗 2h 新鲜度窗口是
// 两套口径,后者只管看门狗/idleReclaim,不影响停止路径的保留决策。
export function partitionStopTasks(liveTasks, turnEpoch, allTasks, now = Date.now()) {
  const shellTasks = [];
  const stoppableTasks = [];
  const keptTasks = [];
  const epoch = turnEpoch | 0;
  for (const [tid, t] of (liveTasks || [])) {
    // shell 先分流:停止链路一律保留(不辨年龄/epoch),故不会进入下面的跨回合 keptTasks。
    if (t && t.kind === 'shell') { shellTasks.push(tid); continue; }
    // 只有【明确带 epoch 且不等于本回合 且条目仍新鲜】才保留;空条目/缺 epoch/陈旧条目保持
    // 旧行为归入可停,宁可多停一个来路不明的条目,也不让停止对第三方 provider 静默失效。
    if (!allTasks && t && typeof t.epoch === 'number' && (t.epoch | 0) !== epoch
      && now - (t.createdAt || 0) < LIVE_TASK_FRESH_MS) { keptTasks.push(t.toolUseId || tid); continue; }
    stoppableTasks.push(tid);
  }
  return { shellTasks, stoppableTasks, keptTasks };
}

// A2(D2):优雅窗超时后是否抑制 abort。abort 杀的是整个 CLI 进程,进程内所有后台任务连坐死,
// 所以除了原有的"有活 shell",跨回合仍活着的后台子代理同样抑制(A1 刚把它们从 stopTask 里
// 摘出来保留,不抑制 abort 等于绕个弯还是杀了它)。本回合自己的任务不抑制:优雅窗内已发过
// stopTask,超窗仍没停净就该 abort,否则挂死的进程无人收。总闸(allTasks)也不抑制——用户
// 点名"停掉所有后台",杀干净正是意图,语义与改动前一致。
// 纯函数,tests/unit/check-stop-epoch-scope.mjs 单测。
export function shouldSuppressAbort({ liveShell = 0, liveCrossEpoch = 0, allTasks = false } = {}) {
  if (liveShell > 0) return true;
  return !allTasks && liveCrossEpoch > 0;
}

// ── level 信号对账(CLI 2.1.220+ system/background_tasks_changed)──────────────
// 边沿事件(task_started/task_notification/task_updated)任一条丢失,liveTasks 就永久
// 残留一条"在飞"条目 → 看门狗被解除、卡片永久转圈。官方给的 level 信号是【当前全部
// 存活后台任务的全量快照】,语义是 "replace their set with each payload",正为此而设。
// 纯函数(tests/unit/check-level-reconcile.mjs 真 import):就地改 liveTasks,返回本次
// 变化。A0 真机实样(2026-08-03,CLI 2.1.220,headless -p):
//   {"type":"system","subtype":"background_tasks_changed",
//    "tasks":[{"task_id":"bqmaziuib","task_type":"local_bash","description":"…"}],
//    "uuid":"…","session_id":"…"}   ← 无顶层 task_id,故走独立分支
// 实测 local_bash(Bash run_in_background)与 local_agent(前台 Task 子代理)都在集内,
// 空集恒对应任务真结束(sleep 300 直到被 kill 才出集),不随回合边界抖动。
// epoch:补建条目的回合世代,调用点必须传 slot.turnEpoch(审查 R2)。写死 0 会让复用回合
// (turnEpoch≥1)补建出来的条目被 partitionStopTasks 当成"跨回合任务"归进 keptTasks ——
// 选择性停止不对它发 stopTask,liveCrossEpoch>0 还会经 shouldSuppressAbort 抑制 abort 兜底,
// CLI 挂死时停止就失去硬兜底。参数排在最后是为了不动既有调用点的位置语义。
export function reconcileLiveTasks(liveTasks, tasksPayload, now = Date.now(), graceMs = LEVEL_GRACE_MS, epoch = 0) {
  if (!liveTasks) liveTasks = new Map(); // 未起过任务的 slot(实际恒非空,防御)
  const live = new Map();
  for (const t of (Array.isArray(tasksPayload) ? tasksPayload : [])) {
    if (t && t.task_id) live.set(t.task_id, t);
  }
  const settled = [];
  for (const [tid, t] of (liveTasks || new Map())) {
    if (live.has(tid)) { if (t) t.createdAt = now; continue; } // 权威确认仍活 → 刷新新鲜度
    if (now - (t?.createdAt || 0) < graceMs) continue;         // 刚登记,防乱序误剪
    settled.push({ taskId: tid, toolUseId: t?.toolUseId || null });
    liveTasks.delete(tid);
  }
  const added = [];
  for (const [tid, t] of live) {
    if (liveTasks.has(tid)) continue; // 【只补不改】已有条目的 kind 绝不覆盖:一次错分类
    // 就能让选择性停止把用户的后台训练任务当子代理杀掉(不可恢复)。
    const kind = t.task_type === 'local_bash' ? 'shell'
      : (t.task_type === 'local_agent' ? 'subagent' : 'unknown');
    liveTasks.set(tid, { toolUseId: null, kind, epoch: epoch | 0, createdAt: now, fromLevel: true });
    added.push(tid);
  }
  return { settled, added, liveIds: [...live.keys()] };
}

// task_updated 终态:删除前把 toolUseId 取出来。task_updated 的类型里【没有 tool_use_id】
// (sdk.d.ts:4142-4159),客户端只能靠每条流的局部 map 反查,跨回合/reattach/刷新后为空
// → 服务端已删、客户端永不收尾(僵尸"工作中"卡的结构性成因)。服务端知道映射,由它翻译。
// 纯函数,单测同上。
export const TASK_TERMINAL_STATUSES = ['completed', 'failed', 'killed'];
export function taskUpdatedTerminal(liveTasks, msg) {
  const status = msg?.patch?.status;
  if (!TASK_TERMINAL_STATUSES.includes(status)) return { deleted: false, notify: null };
  const t = (liveTasks || new Map()).get(msg.task_id);
  liveTasks?.delete(msg.task_id);
  if (!t?.toolUseId) return { deleted: true, notify: null };
  return {
    deleted: true,
    notify: { tool_use_id: t.toolUseId, task_id: msg.task_id, status: status === 'killed' ? 'stopped' : status },
  };
}

// R12:记下已收尾任务的真实终态(task_notification / task_updated 终态两条边沿事件都走它)。
// 只写这个旁路 Map,不改 liveTasks 的删改时序。上限 64 条,满了丢最旧的 —— 它服务的是
// "刚结束的子代理再被点一次停止"这种近时查询,不是历史归档。
export const FINISHED_TASKS_MAX = 64;
export function rememberFinishedTask(slot, toolUseId, status) {
  if (!slot?.finishedTasks || typeof toolUseId !== 'string' || !toolUseId) return;
  slot.finishedTasks.set(toolUseId, AGENT_TERMINAL_STATUSES.includes(status) ? status : null);
  while (slot.finishedTasks.size > FINISHED_TASKS_MAX) {
    slot.finishedTasks.delete(slot.finishedTasks.keys().next().value);
  }
}

// 静默看门狗的"还有非 shell 任务在跑"判据。纯函数,单测同上。
// 原判据是 `t.epoch === turnEpoch || 年龄 < freshMs`,epoch 支【没有年龄上限】——本回合
// 派出的子代理只要丢一条终态通知,liveTasks 就永久留一条本 epoch 活条目 → 恒 true →
// 5 分钟兜底永不触发 → done 永不发 → 输入框永久卡"停止"(用户实报 65 分钟)。两支合并
// 成一支后本 epoch 条目不再无限期豁免;真活任务由 ① task_updated 非终态进度 ② level
// 信号确认(reconcileLiveTasks 刷新 createdAt)两条路持续续命。
export function hasFreshNonShellTask(liveTasks, now = Date.now(), freshMs = LIVE_TASK_FRESH_MS) {
  return [...(liveTasks?.values() ?? [])]
    .some((t) => t && t.kind !== 'shell' && now - (t.createdAt || 0) < freshMs);
}

// 静默看门狗的"还有新鲜后台 shell 任务在跑"判据(纯函数,单测同上)。
// 窗口用 SHELL_TASK_FRESH_MS(理由见该常量注释):CLI 新版后台工作 pending 时会话不空闲、
// 可长时间没有输出,看门狗到点强拆进程会连坐杀掉后台命令且不可恢复 → 新鲜 shell 一律豁免;
// 陈旧条目照旧不豁免,防止残留一条就永久解除看门狗。
export function hasFreshShellTask(liveTasks, now = Date.now(), freshMs = SHELL_TASK_FRESH_MS) {
  return [...(liveTasks?.values() ?? [])]
    .some((t) => t && t.kind === 'shell' && now - (t.createdAt || 0) < freshMs);
}

// idleReclaim 的"还有活任务"判据:按 kind 分窗 —— shell 用 SHELL_TASK_FRESH_MS,其它 kind
// 用 LIVE_TASK_FRESH_MS(窗口理由见常量注释)。纯函数,单测同上。
export function hasFreshLiveTask(liveTasks, now = Date.now(), freshMsByKind) {
  const shellMs = freshMsByKind?.shell ?? SHELL_TASK_FRESH_MS;
  const otherMs = freshMsByKind?.other ?? LIVE_TASK_FRESH_MS;
  return [...(liveTasks?.values() ?? [])]
    .some((t) => t && now - (t.createdAt || 0) < (t.kind === 'shell' ? shellMs : otherMs));
}

// r214:离 hasFreshLiveTask 变成 false 还有多少毫秒(窗口同上,按 kind 分):各条目到期时刻取最晚的那个减 now;
// 已经没有新鲜条目时返回 0(与 hasFreshLiveTask 互为判据:它为 true 当且仅当这里 > 0)。只算"不再有新事件时"的到期,
// 条目因进度事件刷新 createdAt 后由调用方到点再查一次。纯函数,单测 tests/unit/check-r214-bg-only-stopbtn.mjs。
export function msUntilNoFreshLiveTask(liveTasks, now = Date.now(), freshMsByKind) {
  const shellMs = freshMsByKind?.shell ?? SHELL_TASK_FRESH_MS;
  const otherMs = freshMsByKind?.other ?? LIVE_TASK_FRESH_MS;
  let latest = 0;
  for (const t of (liveTasks?.values() ?? [])) {
    if (!t) continue;
    const left = (t.createdAt || 0) + (t.kind === 'shell' ? shellMs : otherMs) - now;
    if (left > latest) latest = left;
  }
  return latest;
}

// r152b:复用块对"同会话一个空闲进程"的判定(纯函数,export 仅为可单测)。
//   'reuse' 兼容键一致且会话常驻开 → 照常复用;'close' → 关旧开新;
//   'defer' 它手上还有新鲜的活后台任务(判据同 idleReclaim 的 hasFreshLiveTask),且两个兼容键不同的字段全在
//   DEFERRABLE_KEY_FIELDS 里(或键相同、只是会话常驻关)→ 沿用它(模型、权限档照常热切),这些差异延后到它退出后生效。
//   r237:思考强度不在兼容键里(复用时经原生 applyFlagSettings 热切,见 tryReuseIdleSlot),也就不在这份白名单里。
// 为什么沿用:命令行有后台任务时输入关了也不退出,还会自己起回合;冷启前的等待又对带活后台命令的旧进程放行 →
// 关旧开新 = 同一会话两个进程同时写同一份记录(r152b 实报)。
// 白名单只放偏好类(滞后可以接受)。其余字段是护栏与正确性(cwd、acw、permEpoch、禁用工具 / 项目设置 / MCP 戳、
// 读取范围、花费上限、审核模型、xs,以及将来新增的任何字段),一律关旧开新:外部权限改动在常驻进程里滞后且无
// 上界(见 chatCompatKey 注释),压缩窗口不一致会让旧压缩线按错的模型窗口算。键解析不出 / 不是对象同样关旧开新。
const DEFERRABLE_KEY_FIELDS = new Set(['append', 'suggest', 'genui', 'settingsFp']);
export function decideIdleSlotReuse({ slotCompatKey, reuseKey, wantKeepAlive, liveTasks, now = Date.now() }) {
  if (wantKeepAlive && slotCompatKey === reuseKey) return 'reuse';
  if (!hasFreshLiveTask(liveTasks, now)) return 'close';
  let slotKey, wantKey;
  try { slotKey = JSON.parse(slotCompatKey); wantKey = JSON.parse(reuseKey); } catch { return 'close'; }
  const isKeyObject = (k) => !!k && typeof k === 'object' && !Array.isArray(k);
  if (!isKeyObject(slotKey) || !isKeyObject(wantKey)) return 'close';
  for (const field of new Set([...Object.keys(slotKey), ...Object.keys(wantKey)])) {
    // 缺失与有值算不同(JSON.stringify(undefined) 是 undefined,与任何有值的结果都不等)
    if (JSON.stringify(slotKey[field]) !== JSON.stringify(wantKey[field]) && !DEFERRABLE_KEY_FIELDS.has(field)) return 'close';
  }
  return 'defer';
}

// r214:复用块在 decideIdleSlotReuse 之后再过这一道(纯函数,export 仅为可单测)。兼容键相同、会话常驻开关也和这个进程上一回合一样
// = 这条消息没有任何要延后生效的改动 → 按照常复用('reuse',应答不带延后生效的提示)。两种情形:①会话常驻关、为手上的新鲜活后台
// 任务留着的进程(上面判定得 'defer');②会话常驻关、后台任务刚都结束、还在关输入前的收尾宽限里(判定得 'close',inCloseGrace
// 为真,见 inBgTaskCloseGrace)—— 与常驻开时一致,沿用这个进程,不关旧开新、不进冷启前等待段。常驻开关这次改了(例如常驻开时
// 起的进程收到常驻关的消息):"关常驻"要等后台任务结束才生效,'defer' 照旧带延后提示。其余原样返回。
export function reuseModeWithoutDeferral(reuseMode, { slotCompatKey, reuseKey, slotKeepAlive, wantKeepAlive, inCloseGrace }) {
  if (slotCompatKey !== reuseKey || slotKeepAlive !== wantKeepAlive) return reuseMode;
  if (reuseMode === 'defer' || (reuseMode === 'close' && inCloseGrace)) return 'reuse';
  return reuseMode;
}

// r214:会话常驻关、只为后台任务留着的空闲进程,手上的后台任务都结束以后先留这么久再关输入(见 handleChatPost 里的 armBgTaskCloseGrace):
// 命令行通常紧接着自己起一轮通知回合,宽限覆盖"任务结束 → 通知回合第一条内容到达"这一段。
export const BG_TASK_CLOSE_GRACE_MS = 30 * 1000;

// r223 修:会话常驻关的进程因交付账本里还有无终态的排队编号而保持空闲(finalize 的 holdForQueued)的上限。正常时命令行在上一轮
// 之后约 5 毫秒就开始它们(调研 R4),等这么久还没有生命周期事件 → 照改动前关输入(命令行先跑完排着的再退出),见 closeIdleWithoutBgTasks。
export const QUEUED_IDLE_HOLD_MAX_MS = 60 * 1000;

// r214:槽是否在上面那段收尾宽限里。宽限定时器挂在 idleTimer 上,同一个句柄另记进 bgGraceTimer;复用、复活、收尾转空闲、进程结束
// 都会清掉或换掉 idleTimer,宽限随之结束,不会残留。export 仅为可单测。
export function inBgTaskCloseGrace(slot) {
  return !!slot?.idleTimer && slot.idleTimer === slot.bgGraceTimer;
}

// level 信号不新鲜时的降级判据(审查 R1)= 修前那支"本回合条目无限期豁免"。
// 上面的年龄上限之所以敢做,前提是 level 信号会持续确认真活任务并刷新 createdAt。但该信号
// 是【成员变化才发】的边沿信号,不是心跳,前提在两种情况下不成立:
//   ① 旧版 CLI(<2.1.220)根本不发(slot.lastLevelAt 恒 0);
//   ② 单个子代理独自长跑,期间无任何任务起停 —— 起它那一刻发过一条,之后一条都不来。
// 此时若照严判据走,"真活超 30 分钟 + 父流 5 分钟零消息"的子代理会被看门狗 abort 连坐杀死
// (强拆进程,不可恢复),而修前的 epoch 无限豁免恰好保护这个场景。
// 故判据用【时效】而非"收到过没有":最近一个 LIVE_TASK_FRESH_MS 窗内有 level 信号确认过,
// 才启用严判据;否则回落宽判据。失败方向由此翻转为"终态事件与 level 信号双丢失(极罕见)时
// 看门狗被挡住",而僵尸条目的清理本来就由 A1 的 level 对账负责 —— 宁漏标,不误杀。
export function hasCurrentEpochNonShellTask(liveTasks, epoch) {
  return [...(liveTasks?.values() ?? [])]
    .some((t) => t && t.kind !== 'shell' && (t.epoch | 0) === (epoch | 0));
}

// 静默看门狗的忙判据(纯函数,export 仅为可单测;只读 slot 的 liveTasks / lastLevelAt / turnEpoch)。
// 降级守卫(审查 R1):level 信号是【成员变化才发】的边沿信号、不是心跳,旧版 CLI 恒 0,
// 单个子代理独自长跑期间也可能一条都不来。最近一个 LIVE_TASK_FRESH_MS 窗内没有任何
// 确认就回落宽判据:本回合的【非 shell】条目算忙。shell 刻意不在此支 —— 否则本回合
// shell 只要 epoch 匹配就无限期豁免,2h 窗口会被绕过、看门狗/回收彻底失效(见常量注释)。
// 方向是"宁漏标不误杀",但豁免必须有上限。
// 忙判据 = 非 shell(新鲜 + R1 降级支,该支只覆盖非 shell) || 新鲜 shell。shell 的豁免
// 只由 hasFreshShellTask 的 2h 窗口提供 → 2h 是 shell 的真总上限,R1 不能绕过。
export function stallWatchdogBusy(slot, now = Date.now()) {
  const busyNonShell = hasFreshNonShellTask(slot.liveTasks, now, LIVE_TASK_FRESH_MS)
    || (now - (slot.lastLevelAt || 0) >= LIVE_TASK_FRESH_MS
      && hasCurrentEpochNonShellTask(slot.liveTasks, slot.turnEpoch));
  return busyNonShell || hasFreshShellTask(slot.liveTasks, now);
}

// r313:api_retry 等待窗上限(6 小时)与双源合并纯函数(retry_delay_ms 与未来 usage_limit.resets_at 取最大值)。
export const MAX_API_RETRY_WAIT_MS = 6 * 60 * 60 * 1000;
export function computeRetryWaitMs(m, now = Date.now()) {
  if (!m || typeof m !== 'object') return 0;
  const rawDelay = Number(m.retry_delay_ms);
  const retryDelayMs = Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : 0;
  const resetsAtSec = Number(m.usage_limit?.resets_at);
  const resetsWaitMs = Number.isFinite(resetsAtSec) && resetsAtSec * 1000 > now
    ? resetsAtSec * 1000 - now
    : 0;
  return Math.min(Math.max(retryDelayMs, resetsWaitMs, 0), MAX_API_RETRY_WAIT_MS);
}

// 静默看门狗到点时该不该收尾(纯函数,export 仅为可单测):还没空闲 + 本回合起过子代理或经复活守卫
// 续跑 + 没有任何新鲜活任务 + 未处于 api_retry 等待保护窗内。判据含 revived:无子代理回合的续跑(auto-compact 后续写等)经复活守卫
// 翻回活跃,turnSubagentSeen 仍是 false,不设 revived 分支这类续跑卡死永无看门狗兜底(判官 S2)。
// "还有卡在等用户回答""已在 4s 去抖收尾"两种让路情况依赖模块状态,由调用方另判。
export function shouldStallWatchdogFire(slot, now = Date.now()) {
  if ((slot.retryWaitUntil || 0) > now) return false;
  return !slot.idle && !!(slot.turnSubagentSeen || slot.revived) && !stallWatchdogBusy(slot, now);
}

// r317:工作流内层子代理内存账本上限(按插入序 FIFO 淘汰,防止超长工作流内存累积)。
const WF_INNER_AGENTS_MAX = 2000;
const FINISHED_WF_AGENTS_MAX = 500;
function setCappedMap(map, key, val, max) {
  if (!map) return;
  if (map.has(key)) { map.set(key, val); return; }
  map.set(key, val);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function normalizeWfAgentTerminalStatus(entry, parentTerminal = 'stopped') {
  if (entry?.skipped === true) return 'skipped';
  if (entry?.cached === true || entry?.state === 'cached' || entry?.state === 'done') return 'done';
  if (entry?.state === 'error' || entry?.state === 'stopped') return entry.state;
  if (parentTerminal === 'completed') return 'done';
  if (parentTerminal === 'failed') return 'error';
  return 'stopped';
}

function retireWorkflowLiveTask(slot, taskId, toolUseId, terminalStatus = 'stopped') {
  if (!slot) return;
  const old = taskId ? slot.liveTasks?.get(taskId) : null;
  const resolvedToolUseId = toolUseId || old?.toolUseId || null;
  if (old?.wfRunId && slot.activeWorkflowRuns) {
    slot.activeWorkflowRuns.delete(old.wfRunId);
  }
  if (slot.activeWorkflowRuns) {
    for (const [rid, info] of slot.activeWorkflowRuns) {
      if ((taskId && info?.taskId === taskId) || (resolvedToolUseId && info?.toolUseId === resolvedToolUseId)) {
        slot.activeWorkflowRuns.delete(rid);
      }
    }
  }
  if (slot.wfInnerAgents && slot.wfInnerAgents.size > 0) {
    for (const [agId, info] of [...slot.wfInnerAgents.entries()]) {
      const matchTask = taskId && info?.wfTaskId === taskId;
      const matchTu = resolvedToolUseId && info?.wfToolUseId === resolvedToolUseId;
      if (!matchTask && !matchTu) continue;
      if (slot.finishedWfAgents) {
        setCappedMap(slot.finishedWfAgents, agId, {
          wfToolUseId: info.wfToolUseId || resolvedToolUseId,
          status: normalizeWfAgentTerminalStatus(info, terminalStatus),
        }, FINISHED_WF_AGENTS_MAX);
      }
      slot.wfInnerAgents.delete(agId);
    }
  }
}

function trackWorkflowLaunchResult(slot, m) {
  if (!slot || m?.type !== 'user') return;
  const content = m.message?.content;
  const tur = m.tool_use_result && typeof m.tool_use_result === 'object'
    ? m.tool_use_result
    : (m.toolUseResult && typeof m.toolUseResult === 'object' ? m.toolUseResult : null);
  const trItems = Array.isArray(content) ? content.filter((b) => b && b.type === 'tool_result') : [];
  if (!tur && trItems.length === 0) return;
  for (const item of (trItems.length ? trItems : [null])) {
    const bodyText = typeof item?.content === 'string'
      ? item.content
      : (Array.isArray(item?.content) ? item.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n') : '');
    const isWf = tur?.taskType === 'local_workflow';
    const fromText = (!isWf || !tur?.runId) && bodyText.includes('workflows')
      ? parseWorkflowLaunchText(bodyText)
      : null;
    if (!isWf && !fromText?.runId) continue;
    const dirLoc = parseWorkflowTranscriptDir(tur?.transcriptDir || fromText?.transcriptDir || null);
    const wfRunId = (typeof tur?.runId === 'string' && WF_RUN_ID.test(tur.runId))
      ? tur.runId
      : (dirLoc?.runId || (fromText?.runId && WF_RUN_ID.test(fromText.runId) ? fromText.runId : null));
    if (!wfRunId) continue;
    const trToolUseId = typeof item?.tool_use_id === 'string' ? item.tool_use_id : null;
    let wfTaskId = (typeof tur?.taskId === 'string' && tur.taskId) ? tur.taskId : (fromText?.taskId || null);
    if (!wfTaskId && trToolUseId && slot.liveTasks) {
      for (const [tid, t] of slot.liveTasks) {
        if (t && t.toolUseId === trToolUseId) { wfTaskId = tid; break; }
      }
    }
    const liveTask = wfTaskId ? slot.liveTasks?.get(wfTaskId) : null;
    if (liveTask) {
      liveTask.wfRunId = wfRunId;
      slot.activeWorkflowRuns?.set(wfRunId, {
        taskId: wfTaskId,
        toolUseId: liveTask.toolUseId || trToolUseId || null,
        startedAt: Date.now(),
      });
    }
  }
}

export function isWorkflowRunActive(sid, runId, snapTaskId = null) {
  if (!sid || !runId) return false;
  for (const s of activeProcesses.values()) {
    if (!s || s.sessionId !== sid || s.exitCode !== null || s.pumpEnded) continue;
    if (s.activeWorkflowRuns?.has(runId)) return true;
    if (snapTaskId && s.liveTasks?.has(snapTaskId)) return true;
  }
  return false;
}

export function isChatSessionBusy(sessionId) {
  if (!sessionId) return false;
  return !!findBusySlot(activeProcesses, sessionId);
}

export async function isChatSessionExternallyLocked(sessionId) {
  if (!sessionId) return false;
  const ownPids = [];
  for (const s of activeProcesses.values()) {
    if (s?.sessionId === sessionId && Number.isSafeInteger(s.cliPid) && s.cliPid > 0) ownPids.push(s.cliPid);
  }
  try {
    const verdict = await liveRegistration(sessionId, { configDir: cliConfigDir(), ownPids });
    return verdict !== 'none';
  } catch {
    return true;
  }
}

export function getLiveSessionPermissionMode(sessionId) {
  if (!sessionId) return null;
  let picked = null;
  for (const s of activeProcesses.values()) {
    if (!s || s.sessionId !== sessionId || s.exitCode !== null || s.pumpEnded) continue;
    picked = s.effectiveMode || s.guiMode || picked;
  }
  return picked;
}

export function getActiveChatProcesses() {
  const out = [];
  for (const [procId, slot] of activeProcesses) {
    out.push({
      pid: procId,
      sessionId: slot.sessionId || null,
      draftId: slot.draftId || null,
      cwd: slot.cwd || null,
      model: slot.model || null,
      promptPreview: slot.promptPreview || '',
      permissionMode: slot.permissionMode || 'default',
      startedAt: slot.startedAt || null,
      finishedAt: slot.finishedAt || null,
      exitCode: slot.exitCode,
      pumpEnded: !!slot.pumpEnded,
      attached: slot.attached,
      idle: !!slot.idle, // #26:回合间保活(非"正在跑"),agents/active 据此报 status idle
      // R25:本 slot 绑定的 canonical turn(clientTurnId 起的那一回合)是否仍在跑。
      // idle 只说明"回合间保活",说明不了"这一 slot 现在没在干活"—— 冷启动/上游重试期间
      // slot 会长时间停在非 idle 上;而"回合"在合同里的身份是 canonical turn。
      turnRunning: !!(slot.turnRecord && !slot.turnRecord.settledAt),
      // F2:本会话建过 cron,进程正被豁免于 15 分钟闲置回收 —— 让"这个进程为什么不退"可见。
      cronHold: slot.cronHoldUntil > Date.now(),
      // r151c:回合正在跑(判据同 findBusySlot)、界面档位、回合代数、在飞后台任务数(跨会话自动处理的调度与判定用)
      busy: !slot.idle && !slot.closing && !slot.pumpEnded && slot.exitCode === null && !!slot.input,
      // r151c:回合结果已出、只差输入预测(此时 busy 仍为 true;跨会话判定按空闲算,投递等它收尾再起)
      awaitingSuggestion: !!slot.suggestWaitSince,
      suggestWaitSince: slot.suggestWaitSince || null, // 结果时刻(回合结束通知里按它算转空闲的时刻)
      guiMode: slot.guiMode || null,
      // r151f:能接新回合(存活、不在关闭中、输入没关;判据同切档只发给的那类进程)。跨会话判定的"存活进程档位"只看 usable 的进程:
      // 关闭中 / 输入已关的进程不跟随切档,它的 guiMode 可能是旧档位
      usable: slotUsable(slot),
      turnEpoch: slot.turnEpoch | 0,
      liveTasks: slot.liveTasks instanceof Map ? slot.liveTasks.size : 0,
      ...(slot.exitCode === null && !slot.pumpEnded && slot.liveTasks instanceof Map
        ? (() => {
            const subs = [];
            const bgs = [];
            for (const [taskId, t] of slot.liveTasks.entries()) {
              if (!t) continue;
              if (t.kind === 'subagent') {
                subs.push({
                  taskId,
                  toolUseId: t.toolUseId || null,
                  ...(t.description ? { description: t.description } : {}),
                  ...(t.subagentType ? { subagentType: t.subagentType } : {}),
                });
              } else if (t.kind === 'shell' && typeof t.toolUseId === 'string' && t.toolUseId) {
                bgs.push({
                  toolUseId: t.toolUseId,
                  taskId,
                  outputPath: t.outputPath || null,
                  description: t.description || '',
                });
              }
            }
            return {
              ...(subs.length ? { liveSubagents: subs } : {}),
              ...(bgs.length ? { liveBgTasks: bgs } : {}),
            };
          })()
        : {}),
      // r198:fgTasks / xsTurn / movedTasks,只在有值时出现(见 liveTurnSnapshot)
      ...liveTurnSnapshot(slot),
      // r198:活动段编号与被用户停止的那一段(见 activitySegment)。页面停止闩锁:编号越过被停的那一段才重新接流。
      segment: activitySegment(slot),
      ...(slot.stoppedSegment ? { stoppedSegment: slot.stoppedSegment } : {}),
      projectHash: turnCompleteProjectHash(slot),
      sdkSessionState: slot.sdkSessionState ?? null,
    });
  }
  return out;
}

// r198:常驻进程上的"一段活动"编号 = 回合代数.复活次数。复用进程开新回合时回合代数加一(复用块),命令行自己续跑
// (空闲槽被消息泵的复活守卫翻回活跃,如后台命令跑完的通知回合)时复活次数加一 —— 同一个进程号上,被用户停止的
// 那一段与之后命令行自己起的一段编号不同。纯函数(单测 check-r198-background-tasks)。
export function activitySegment(slot) {
  return `${slot?.turnEpoch | 0}.${slot?.reviveSeq | 0}`;
}

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
// P2.2:加 'auto'(SDK 原生自动档,后台分类器逐动作审查)。spawn(:642)与热切
// (/chat/permission-mode)共用本 Set,一处改两处生效。
// 批O:加 'dontAsk'(不打扰)。**GUI 自己模拟,绝不透传给 SDK** —— 透传原生 dontAsk 会让
// CLI 直接按 settings.json 的 permissions.allow 预授权判定,canUseTool 一次都不调:危险
// Bash 强拦、MCP 自动执行名单、越界卡、AskUserQuestion 特判全部失效,而用户的 allow 名单
// 通常是空的({}),结果就是"全拒且没有任何防线"。sdkMode 映射(:1000/:1578)保持落 'default'。
const VALID_PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);

// ── SDK 引擎(@anthropic-ai/claude-agent-sdk)进程内辅助 ──────────────────────
// canUseTool 回调能拿到 ExitPlanMode / AskUserQuestion(裸 CLI -p 不注册这俩工具),
// 从而恢复"规划确认卡片"和"问题选择弹窗"。query() 吐的消息与裸 stream-json 同构
// (assistant/user/result/system/stream_event),逐条 JSON.stringify 即可按原契约喂 SSE。

// 读类工具:GUI acceptEdits/plan 档位下自动放行(不弹窗),写/Bash 等仍弹窗。
const READ_CLASS = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList',
  'TaskGet', 'TaskOutput', 'TaskStop', 'NotebookRead', 'Skill', 'WebFetch', 'WebSearch',
]);
// 写类工具:acceptEdits(接受编辑)下自动放行 —— 名副其实"改文件不弹窗"(对齐官方 acceptEdits);
// plan 下永远拦(只读探索)。Bash/执行类与 MCP 不在此列,接受编辑下仍弹窗。
const WRITE_CLASS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

// 危险 Bash 命令服务端权威判定(原只在 client/useWebSocket.js 一份,注释指向的
// server/hooks/permission-bridge.js 早已删除 → G3 完全单端化:客户端离线/多设备
// 状态异常时危险命令无人拦。挪到服务端 canUseTool = 权威兜底,客户端那份只做红卡渲染)。
// r225:正则挪进 server/utils/perm-shared.js(前后端共用一份,拆成文件破坏项与其余项,合起来与原正则逐项相同)。
// r241:只认 Bash 的 isDangerousBash 换成 perm-shared.js 的 isDangerousCommand(Bash 与 PowerShell,按用户卡点 1 选项 3 删除命令都算;
// 第三方服务商「自动」档的执行前检查对原文判,其余对 confirmText 判,见其注释)。

let sdkCounter = 0;

// #26 会话常驻:回合结束后进程保活等待下一条消息的空闲上限。到点关闭回收 ——
// 常驻收益(免冷启/免 MCP 重启/前缀稳定)集中在活跃对话内,挂太久只是白占内存。
// r151k 起时长由设置 keepAliveIdle 决定(15m/30m/1h/2h/4h/never,默认 1h),不再写死 15 分钟。
// 这个常量只作为历史兜底值保留(避免别处引用炸);实际计时一律走 resolveKeepAliveIdleMs。
export const KEEPALIVE_IDLE_MS = 15 * 60 * 1000;
// 设置值 → 毫秒。与 routes/prefs.js 的 KEEP_ALIVE_IDLE_VALUES 一一对应;'never' 在解析函数里单独处理。
const KEEP_ALIVE_IDLE_MS_BY_SETTING = Object.freeze({
  '15m': 15 * 60 * 1000,
  '30m': 30 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '2h': 2 * 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
});
/**
 * 毫秒类环境变量(CGUI_STALL_MS、CGUI_KEEPALIVE_IDLE_MS)共用的解析。纯函数,export 仅为可单测。
 * 整数且 1000 ≤ ms ≤ 2147483647 才算设了,返回该值;否则返回 null = 当没设,调用方按默认 / 用户设置。
 * 上限 2147483647 = 2^31-1,即 Node setTimeout 的 delay 上限:超过它 Node 会按 1ms 处理、定时器立刻
 * 触发 —— 看门狗会在回合刚起时就拆进程,常驻进程会在回合一结束就被回收。
 */
export function parseEnvMs(raw) {
  const ms = Number(raw);
  return Number.isInteger(ms) && ms >= 1000 && ms <= 2_147_483_647 ? ms : null;
}

/**
 * r151k:把设置值解析成 idleTimer 的毫秒数。纯函数,供单测(chat.js 真 import)。
 * · 'never' → null:不武装 idleTimer,进程保持到 app 退出 / 显式停止 / 删除等既有清理;
 * · 否则 CGUI_KEEPALIVE_IDLE_MS 合法(见 parseEnvMs:整数且 1000..2147483647)时优先用它 —— 与
 *   CGUI_STALL_MS 同类的通用可调窗口(联调/验收把小时级回收缩到秒级),不是测试专用分支;
 *   'never' 必须压过它;超出上限等非法值当没设,按用户设置走;
 * · 其余按枚举映射;设置缺省/非法时回 1h(调用方 readKeepAliveIdleSync 已归一,这里再兜一层)。
 */
export function resolveKeepAliveIdleMs(setting, envRaw) {
  if (setting === 'never') return null;
  const envMs = parseEnvMs(envRaw);
  if (envMs !== null) return envMs;
  return KEEP_ALIVE_IDLE_MS_BY_SETTING[setting] ?? KEEP_ALIVE_IDLE_MS_BY_SETTING['1h'];
}

// liveTasks 条目的"新鲜度"窗口(权威说明;helper/看门狗/idleReclaim/task_started 处只引用)。
// 超过窗长的条目视为陈旧(终态通知丢失的残留),不再阻塞看门狗/回收;窗内的跨回合活任务
// (teammate 等)仍算活,避免看门狗 abort 宿主进程连坐杀 teammate。
// 非 shell 仍 30 分钟:真活超窗的子代理可能被误判陈旧(丢完成通知),可接受的折中 ——
// 陈旧残留会让 5 分钟兜底永不触发/常驻进程永不回收,危害更大。
const LIVE_TASK_FRESH_MS = 30 * 60 * 1000;
// shell 单独 2 小时:后台命令的实际寿命常超过 30 分钟(实测 Bash timeout 见过 3600000ms),
// 30 分钟窗口 = 40 分钟后台任务的实际寿命上限,会被看门狗/idle 回收误拆。2 小时覆盖
// 40–60 分钟的后台全量回归。这是 shell 唯一的豁免窗口,看门狗 R1 降级支刻意不含 shell →
// 超过 2 小时的 shell 条目在看门狗与 idleReclaim 两条线上都不再算活,2h 是真正的总上限,
// 不是无限豁免(R1 不得绕过)。
export const SHELL_TASK_FRESH_MS = 2 * 60 * 60 * 1000;

// 静默看门狗的等待时长(毫秒)。r151s 起由设置 stallTimeout 决定(routes/prefs.js 的 STALL_TIMEOUT_VALUES,默认 5m),
// 每次开始计时现算(纯函数,export 仅为可单测):
// · CGUI_STALL_MS 合法(见 parseEnvMs:整数且 1000 ≤ ms ≤ 2147483647,上限理由同)时用它 —— 联调/验收按需调小的通用窗口,
//   不是测试专用分支;服务启动时读取一次(同改动前);
// · 否则按设置映射;'never'(到点只提示、不结束回合)仍按 5 分钟计时;设置缺省/非法回 5 分钟(readStallTimeoutSync 已归一,这里再兜一层)。
// 返回值就是定时器时长本身,不要换算:旧验收套件的夹具按"定时器时长恰为 300000"识别默认阈值。
const STALL_MS_BY_SETTING = new Map([['5m', 300_000], ['10m', 600_000], ['20m', 1_200_000], ['never', 300_000]]);
const STALL_MS_DEFAULT = 300_000;
export function resolveStallMs(setting, envRaw) {
  return parseEnvMs(envRaw) ?? STALL_MS_BY_SETTING.get(setting) ?? STALL_MS_DEFAULT;
}
const STALL_MS_ENV_RAW = process.env.CGUI_STALL_MS;

// stall_notice 文案(纯函数,export 仅为可单测)。时长按这次实际等待的毫秒数如实写:≥1 分钟写四舍五入的分钟数
// (默认 300000 → "5 分钟"),不到 1 分钟写四舍五入的秒数(CGUI_STALL_MS=2000 → "2 秒")。秒数至少 1,不出现"0 秒"。
// endTurn 为假(设置「只提示，不结束」)时写只提示版:不说已结束本回合,提示需要时可点停止。两版末尾都指向设置入口。
const STALL_NOTICE_SETTING_TAIL = '时长可在 设置 → 会话 → 静默超时 中修改。';
export function buildStallNoticeText(stallMs, subagentSeen, { endTurn = true } = {}) {
  const duration = stallMs >= 60_000
    ? `${Math.round(stallMs / 60_000)} 分钟`
    : `${Math.max(1, Math.round(stallMs / 1000))} 秒`;
  const head = subagentSeen
    ? `子代理已全部结束,但上游超过 ${duration}无后续输出`
    : `上游超过 ${duration}无后续输出`;
  return endTurn
    ? `${head},已结束本回合并重置连接(部分第三方 provider 偶发)。已有内容完好,直接重发或继续即可。${STALL_NOTICE_SETTING_TAIL}`
    : `${head}(部分第三方 provider 偶发)。按设置不自动结束本回合,需要时可点停止。${STALL_NOTICE_SETTING_TAIL}`;
}

// ── F2:cron(/loop)保活 ──────────────────────────────────────────────────────
// cron 调度器活在 CLI 子进程内部(print.ts 的 createCronScheduler,1s tick),CronCreate
// 默认 session-only 不落盘 —— 进程一关,内存里的 job 连调度器一起消失。上面的 15 分钟
// idleReclaim 正是杀它的那把刀:实测全机 21+ 次定时任务、横跨 10 天、0 次触发记录。
// 上限 2 小时的理由:① CronCreate 自己 7 天过期,照它挂 7 天 = 进程泄漏;② 一个 idle CLI
// 进程连带它的全部 MCP server 常驻数百 MB,1s tick 也有 CPU 开销;③ 真实 /loop 场景(盯
// 构建、轮询 PR)是分钟到小时级,2h 足够覆盖,又比 15min 的常规回收高一个数量级、语义上
// 明确是"刻意豁免"而非"顺手延长"。到点后回落常规回收 —— /loop 的命令描述已写明"进程被
// 回收后停止",不算静默失约。
const CRON_HOLD_MS = 2 * 60 * 60 * 1000;
// 同时最多 3 个会话享受 cron 保活,防止用户在 10 个会话各建一个 cron 把 10 个 CLI 进程钉住。
// 超限时让【保活到期最早】的那些不再豁免(PLAN 原文写"先到先得",改成保新的:老 slot 本就
// 快到期、白占名额,而用户刚建的循环最该活着;也避免"数量一超全体不豁免"的悬崖)。
const CRON_HOLD_MAX_SLOTS = 3;

// CronCreate/CronDelete 信号 → slot.cronHoldUntil。就地改 slot,纯函数(时基/窗长可注入),
// tests/unit/check-cron-hold.mjs 真 import。形态取自真实会话 jsonl(95a66306,CLI 2.1.220,
// `/loop 1m 告诉我后台任务的进度`):
//   assistant: content[{type:'tool_use', id:'call_…', name:'CronCreate', input:{cron,prompt,recurring,durable}}]
//   user:      content[{tool_use_id:'call_…', type:'tool_result',
//                       content:'Scheduled recurring job 3fa91055 (Every minute). Session-only …'}]
// 成功的 tool_result 【不带】 is_error 字段(失败/拒绝才带 is_error:true),故判 !b.is_error。
// CronDelete 宽松处理:tool_result 里看不出删的是哪个 job、也不知道还剩没剩,删过就清零豁免,
// 下一次 CronCreate 成功会重新挂上 —— 宁可少保活,不做进程泄漏。
export function applyCronSignals(slot, m, now = Date.now(), holdMs = CRON_HOLD_MS) {
  const content = m?.message?.content;
  if (!slot || !Array.isArray(content)) return;
  if (m.type === 'assistant') {
    for (const b of content) {
      if (b?.type !== 'tool_use') continue;
      if (b.name === 'CronCreate') slot.cronToolIds?.add(b.id);
      else if (b.name === 'CronDelete') slot.cronPendingDelete = true;
    }
    return;
  }
  if (m.type !== 'user') return;
  // 【必须在下面的循环之前清】:模型并行"删旧建新"(改循环间隔)时,同一条 user 消息里
  // CronDelete 与 CronCreate 的 tool_result 一起到 —— 放在循环之后会把刚挂上的新保活抹掉。
  // 先清后挂,净效果才对。
  if (slot.cronPendingDelete) { slot.cronPendingDelete = false; slot.cronHoldUntil = 0; }
  for (const b of content) {
    if (b?.type !== 'tool_result' || !slot.cronToolIds?.has(b.tool_use_id)) continue;
    slot.cronToolIds.delete(b.tool_use_id);
    if (!b.is_error) slot.cronHoldUntil = now + holdMs;
  }
}

// idleReclaim 的 cron 豁免判据。纯函数,单测同上。
// 上限用"比我晚到期的 slot 有几个"表达:≥ maxSlots 说明我在最旧的那批之外 → 不豁免。
export function shouldHoldForCron(slot, allSlots, now = Date.now(), maxSlots = CRON_HOLD_MAX_SLOTS) {
  if (!(slot?.cronHoldUntil > now)) return false;
  let newer = 0;
  for (const s of (allSlots || [])) {
    if (s !== slot && s?.cronHoldUntil > slot.cronHoldUntil) newer++;
  }
  return newer < maxSlots;
}

// background_tasks_changed(level 信号)对账的年龄豁免窗。A0 真机实测:该信号恒在对应
// 边沿事件【之前】不到 1ms 发出(起任务时先于 task_started、结束时先于 task_updated),
// 所以刚登记的条目理论上不会撞上"不在集内"。1.5s 是防事件乱序/重连回放的安全余量:
// 年龄不足此窗的条目一律不剪,宁可晚一轮收尾也不误剪真在跑的任务。
const LEVEL_GRACE_MS = 1500;

// 动态解析用户已装 claude(路径绝不写死,便于公开版在别人机器上跑)。解析到则让 SDK
// 指向它(避免其自带 ~237M 二进制);解析不到返回 null,SDK 回落自带二进制。
// 实现搬到 claude-resolver.js 的 resolveSdkClaude(settings.js 的显示口径要用同一判据)。
const resolveUserClaude = resolveSdkClaude;

// r217(接口 3.0.5):回退校验进程用与这个会话发送时相同的环境与命令行路径(发送见 chatRoute 里的 childEnv 与 claudePath)。
export function rewindProbeLaunch(workspaceCwd = null) {
  return { env: cleanChildEnv({ workspaceCwd }), claudePath: resolveUserClaude() };
}

// 可控异步输入流:首条用户消息推进去后保持打开作 control 通道(setPermissionMode /
// interrupt 仅 streaming-input 模式可用),回合 result 到达再 close,session 干净收尾。
function makeInputQueue() {
  const q = [];
  let waiting = null;
  let closed = false;
  return {
    // 返回值 = 这条消息有没有真的进队。close 之后 push 是 no-op —— 引导注入(/chat/steer)
    // 必须据此回 409,否则会出现"200 却没送达"的静默吞消息(判官致命-1:keepAlive=false 时
    // finalize 走 else 分支只 close 不置 closing/idle,到 finishSlot 置 pumpEnded 之间有个
    // 真实窗口,slot 各旗看起来全"忙",push 却掉进已关的队列)。现有两个调用点(复用块
    // :1149 与冷启首条 :1262)都不读返回值,行为零变化。
    push(msg) {
      if (closed) return false;
      if (waiting) { const w = waiting; waiting = null; w({ value: msg, done: false }); }
      else q.push(msg);
      return true;
    },
    close() {
      closed = true;
      if (waiting) { const w = waiting; waiting = null; w({ value: undefined, done: true }); }
    },
    // r151d:关过没有(只读)。关了之后 SDK 那边的 stdin 随之关闭,控制请求(热切档位等)再也送不到 CLI。
    isClosed() { return closed; },
    iterable: {
      [Symbol.asyncIterator]() { return this; },
      next() {
        if (q.length) return Promise.resolve({ value: q.shift(), done: false });
        if (closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { waiting = resolve; });
      },
      return() { closed = true; return Promise.resolve({ value: undefined, done: true }); },
    },
  };
}

// r114:工作流进度消息(system/task_progress 带 workflow_progress)的整表投影。
// 命中 → 返回投影后的【新消息对象】(原对象一个字不动);不是这类消息 → null。
// 两个消费者:①消息泵投递前改写(SSE 拿到的是投影后的表);②deliverLine 的无监听 WS 兜底。
// 投影 = 白名单,砍掉 promptPreview(写给助手的整段提示词原文)等,见 utils/workflow-progress.js。
// (export 仅为可单测,同 matchOfficialEmptyBlockError。)
export function projectWorkflowProgressMessage(m) {
  if (!m || m.type !== 'system' || m.subtype !== 'task_progress') return null;
  const progress = projectWorkflowProgress(m.workflow_progress);
  // 缺 workflow_progress 的纯心跳(实证 6 条里 4 条不带)→ null → 原样透传。
  // 绝不把缺失的表补成 []:缺表 ≠ 空表,补了会把前端已有的进度整表清空。
  return progress ? { ...m, workflow_progress: progress } : null;
}

// R13:给一条待投递的事件盖 runId + 单调 seq,并按需进"最近 5000 个事件"的环形窗。
// 盖章用尾部注入(不重新 JSON 序列化):行首前缀判据(如 `{"type":"done"`)不受影响。
// 非 JSON 行原样透传但仍占一个 seq —— 序号只许单调,不许因某类行跳号。
export function stampRunEvent(slot, line, keep) {
  const seq = (slot.seq | 0) + 1;
  slot.seq = seq;
  const out = (line.startsWith('{') && line.endsWith('}'))
    ? `${line.slice(0, -1)},"runId":${JSON.stringify(slot.runId || null)},"seq":${seq}}`
    : line;
  if (keep) {
    if (!Array.isArray(slot.eventLog)) slot.eventLog = [];
    slot.eventLog.push({ seq, line: out });
    if (slot.eventLog.length > EVENT_LOG_MAX) slot.eventLog.shift();
  }
  return out;
}

// 把一行消息送给 SSE:有活跃监听(已 attach)→ 实时写;否则回落 earlyLines 缓冲,
// 供下次 /stream 重连回放(detach-don't-abort)。
// r313:长 Hook 心跳(opts.isHeartbeat)仅实时直通在线 SSE 监听器,注入 runId 但省略 seq 与 SSE id: 行,
// 不递增 slot.seq、不进 eventLog/earlyLines,无监听器时直接丢弃。
function deliverLine(slot, line, opts = {}) {
  if (opts && opts.isHeartbeat === true) {
    if (!slot.listeners.size) return null;
    const out = (line.startsWith('{') && line.endsWith('}'))
      ? `${line.slice(0, -1)},"runId":${JSON.stringify(slot.runId || null)}}`
      : line;
    for (const fn of slot.listeners) {
      try { if (typeof fn.ephemeral === 'function') fn.ephemeral(out); } catch {}
    }
    return out;
  }
  // r114:工作流进度行(system/task_progress 带 workflow_progress)在【投递前】整表投影,
  // 砍掉 promptPreview(写给助手的整段提示词原文)等白名单外的键。放在这里而不是调用处:
  // 所有投递路径都从这一个口子出去,写在口子上才没有漏网的分支。只换 workflow_progress
  // 一个键,其余字段原样;调用方传来的 `line` 本身一个字不动(落盘/回放/detach 全走原文)。
  let wfProgressMsg = null;
  if (line.includes('workflow_progress')) {
    try { wfProgressMsg = projectWorkflowProgressMessage(JSON.parse(line)); } catch {}
  }
  // R13:同一口子再统一盖章 runId + 单调 seq(见 stampRunEvent)。盖章后的行交给下面真正
  // 的投递:实时写出、earlyLines 缓冲、环形窗三处拿到的是同一条已编号的行,重连回放不会
  // 掉出裸事件。进度行不进环形窗(只盖章),与它不进 earlyLines 同一口径。
  // r317:顶层 result 事件补充本回合 1-based turnEpoch（仅作尾部注入，不触碰原消息泵 line 变量）。
  let payloadText = wfProgressMsg ? JSON.stringify(wfProgressMsg) : line;
  if (
    !wfProgressMsg
    && payloadText.startsWith('{"type":"result"')
    && payloadText.endsWith('}')
    && !payloadText.includes('"parent_tool_use_id":"')
    && !payloadText.includes('"turnEpoch":')
  ) {
    payloadText = `${payloadText.slice(0, -1)},"turnEpoch":${(slot.turnEpoch | 0) + 1}}`;
  }
  const out = writeStampedLine(
    slot,
    stampRunEvent(slot, payloadText, !wfProgressMsg),
    wfProgressMsg,
  );
  // 直播补齐(2026-09-13):子代理完成即补发一条伴随事件,把【它那一条】转写的金额带给
  // 客户端(直播回合是本地副本,'subUsage' 只有读 jsonl 历史时才产出 → 此前卡片上一个
  // 元素都不画,要等回合结束刷新才有金额:用户实报"子代理不显示花费")。
  // 【不改这条通知本身】:完成通知先原样发出去,金额另发一条 —— 消息泵那段是 r114 源码锁
  // 锁死的逐字节区间(check-r114-locks E1-5/E1-8),且投递口本就是全仓唯一的出口。
  // 异步副作用,读盘失败/读不到用量就什么都不发(宁缺勿假),不影响这条通知的时序。
  if (line.includes('task_notification')) queueLiveSubagentUsage(slot, line);
  return out;
}

// 直播补齐(2026-09-13):子代理完成事件的随行金额。按事件自带的 tool_use_id / task_id
// 定向读它那一条转写(见 session-reader.readSubagentUsageForToolUse),读不到返回 null ——
// 就不发这条伴随事件(宁缺勿假:绝不发一条 0 元让它显示 $0.00)。
async function liveSubagentUsage(slot, m) {
  try {
    if (!slot.sessionId || !slot.cwd) return null;
    if (!m.tool_use_id && !m.task_id) return null;
    // r219:目录名按命令行的换算(slot 上存的那份,建 slot 时超时则在这里重算);取不到(取真实路径超时)就不发这条伴随事件。
    // win32 照改前(canonicalCwd 编码,r26-B4)。
    const projectHash = await slotProjectDirName(slot);
    if (!projectHash) return null;
    return await readSubagentUsageForToolUse(projectHash, slot.sessionId, {
      toolUseId: m.tool_use_id || null,
      taskId: m.task_id || null,
    });
  } catch { return null; } // 读失败只是不发这条,绝不牵连完成通知本身
}

/** 完成通知 → (异步)一条只带金额的伴随事件。定向读一条转写,实测 ≤19 ms;失败静默。 */
function queueLiveSubagentUsage(slot, line) {
  let ev = null;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev?.type !== 'system' || ev.subtype !== 'task_notification') return;
  const toolUseId = ev.tool_use_id || null;
  const taskId = ev.task_id || null;
  if (!toolUseId && !taskId) return;
  Promise.resolve()
    .then(() => liveSubagentUsage(slot, { tool_use_id: toolUseId, task_id: taskId }))
    .then((su) => {
      if (!su) return;
      // 走同一个投递口 = 同一套盖章(seq)/缓冲/WS 兜底,不新开通道。
      deliverLine(slot, JSON.stringify({
        type: 'subagent_usage',
        sessionId: slot.sessionId || null,
        tool_use_id: toolUseId || su.toolUseId || null,
        subagentUsage: su,
      }));
    })
    .catch(() => {});
}

// r361a: 离线 earlyLines 缓冲写入（严格互斥滑窗，溢出后按 512 批量摊销裁剪至 MAX_EARLY_LINES，绝不双写）。
export function pushEarlyLine(slot, line) {
  if (!slot || !Array.isArray(slot.earlyLines)) return;
  if (!slot.earlyOverflowed && slot.earlyLines.length < MAX_EARLY_LINES) {
    slot.earlyLines.push(line);
  } else {
    slot.earlyOverflowed = true;
    slot.earlyLines.push(line);
    if (slot.earlyLines.length >= MAX_EARLY_LINES + 512) {
      slot.earlyLines.splice(0, slot.earlyLines.length - MAX_EARLY_LINES);
    }
  }
}

// 实际投递(投影已在 deliverLine 做完,这里的 line 就是最终要发出去的那条已盖章行)。
function writeStampedLine(slot, line, wfProgressMsg) {
  if (slot.listeners.size) { for (const fn of slot.listeners) { try { fn(line); } catch {} } }
  else {
    // 工作流进度行是每 ~10s 一份的全量快照(73 助手档 45–125KB/条)。重放旧快照没有价值
    // (下一份马上就到),却能把 5000 行的 earlyLines 撑到几百 MB 常驻 —— 故这类行
    // 【不进缓冲】,只走下面的 WS 兜底。
    if (!wfProgressMsg) pushEarlyLine(slot, line);
    // 停止链路 #3 兜底:后台化子代理跨回合才完成时,权威终态 task_notification 到达的
    // 时刻往往没有活跃 SSE(per-turn 流已关)——只落 earlyLines 会被下条消息的
    // `s.earlyLines = []` 清掉(或无人再读),前端卡片永远"工作中"。此处额外走全局 WS
    // 广播(新类型 task-notification-bg;SSE 在线时走上面 if 分支不进这里,不会双发),
    // 前端按 tool_use_id 幂等收尾。
    if (line.includes('task_notification')) {
      try {
        const ev = JSON.parse(line);
        if (ev?.type === 'system' && ev.subtype === 'task_notification') {
          broadcast({
            type: 'task-notification-bg',
            sessionId: slot.sessionId || null,
            tool_use_id: ev.tool_use_id || null,
            task_id: ev.task_id || null,
            status: ev.status || 'completed',
          });
        }
      } catch {}
    }
    // 直播补齐(2026-09-13):子代理金额伴随事件(type:'subagent_usage',见
    // queueLiveSubagentUsage)。与下面那条同款兜底 —— 跨回合跑完的后台子代理往往早已
    // 关流,只落 earlyLines 会被下条消息清掉 → 顺带走一次全局 WS,监控面板才有金额。
    // 单开一个 WS 类型(不复用 task-notification-bg):后者在客户端会调 finalizeAgent,
    // 迟到的"已完成"会把用户刚按出来的"已停止"覆盖掉。
    if (line.includes('subagent_usage')) {
      try {
        const ev = JSON.parse(line);
        if (ev?.type === 'subagent_usage' && ev.subagentUsage) {
          broadcast({
            type: 'subagent-usage-bg',
            sessionId: ev.sessionId || slot.sessionId || null,
            tool_use_id: ev.tool_use_id || null,
            subagentUsage: ev.subagentUsage,
          });
        }
      } catch {}
    }
    // 输入预测同款兜底(批K K2):建议在 result 之后由 SDK 另起一次模型调用生成,
    // 慢于关流等待窗时(第三方中转/大上下文)SSE 早已 res.end() —— 只落 earlyLines
    // 会被下条消息的 `s.earlyLines = []` 清掉,用户看到的就是"输入预测时有时无"。
    // 走全局 WS 送达(前端按 sessionId 入位,与 SSE 路径同一存储、内容相等去重)。
    if (line.includes('prompt_suggestion')) {
      try {
        const ev = JSON.parse(line);
        if (ev?.type === 'prompt_suggestion' && ev.suggestion) {
          broadcast({
            type: 'prompt-suggestion-bg',
            sessionId: slot.sessionId || null,
            suggestion: ev.suggestion,
          });
          // WS 兜底也送不出去(没有任何在线客户端)= 这条建议真的丢了,如实记一行。
          // 正常路径(SSE 在线或 WS 有客户端)不打日志。
          if (![...clients].some((c) => c.readyState === 1)) {
            console.warn(`[chat] prompt_suggestion 丢弃(无 SSE 监听且无 WS 客户端) session=${slot.sessionId || '-'}`);
          }
        }
      } catch {}
    }
    // r114 同款兜底:工作流跨回合在后台跑时(用户已发下一条/关了流),per-turn SSE 早已
    // 关闭,进度只能经全局 WS 送达 —— 否则回合一结束界面就再也不更新(实证:主回合
    // result 之后 task_progress 仍持续到达父流)。SSE 在线时走上面的 if 分支不进这里,
    // 不会双发;客户端按 tool_use_id 命中条目,缺条目时按本广播自带的 sessionId 补建一条
    // (刷新/重开后内存条目没了)并写自己的归属会话 → 不会串会话。
    if (wfProgressMsg) {
      try {
        broadcast({
          type: 'workflow-progress-bg',
          sessionId: slot.sessionId || null,
          tool_use_id: wfProgressMsg.tool_use_id || null,
          task_id: wfProgressMsg.task_id || null,
          workflow_progress: wfProgressMsg.workflow_progress,
          ts: Date.now(),
        });
      } catch {}
    }
  }
}

// r10-12 仪表化:官方 400 拒收历史空内容块的检测(export 仅为可单测)。两种文案:
// 空 text 块 "text content blocks must be non-empty";空/纯空白 thinking 块(r151r)
// "each thinking block must contain non-whitespace thinking"。
// 与前端 client/src/App.jsx 的 isOfficialEmptyBlock 同判据,改一处必须同步另一处。
export function matchOfficialEmptyBlockError(text) {
  return /must be non-empty|non-whitespace thinking/i.test(String(text || ''));
}
// 命中时对该会话 jsonl 跑 repairOfficialCompat 的只读体检(dry-run:纯函数不写盘),
// 日志记一行结构化摘要(只数字无内容),并把 repairHint 发给前端:deliverLine(SSE 在线
// 直达)+ 全局 WS 兜底(result 后 0ms finalize 会关流,同 task-notification-bg 模式)。
async function emitRepairHint(slot, m) {
  try {
    const sessionId = m.session_id || slot.sessionId;
    if (!sessionId) return;
    const file = await findSessionFile(sessionId);
    if (!file) return;
    const raw = await readFile(file, 'utf-8');
    const { report } = repairOfficialCompat(raw.split('\n'));
    console.warn(`[chat] official-compat 体检 session=${sessionId} emptyText=${report.emptyText} emptyThinking=${report.emptyThinking} dropCandidates=${report.droppedLines}`);
    deliverLine(slot, JSON.stringify({ type: 'repair-hint', sessionId, report }));
    broadcast({ type: 'repair-hint', sessionId, report });
  } catch {}
}

// level 信号广播:把服务端刚对完账的存活集喂给所有客户端,让它们剪掉自己那份僵尸卡。
// 走全局 WS 而非 SSE —— 卡片可能属于已切走/已关窗格的会话,那些窗格没有 SSE 通道。
// 载荷只带 id 数组(不含描述/正文),体积恒定。
// 去重:存活集签名与上次相同【且本次无增删】才跳过,防任务多时成员抖动刷屏;
// 只比签名会漏掉"集合没变但有条目过了 grace 被剪"的那一拍(settled 被吞 = 卡片继续转)。
function broadcastLiveTasks(slot, liveIds, settled, added) {
  const sig = liveIds.join(',');
  if (sig === slot.lastLevelSig && !settled.length && !added.length) return;
  slot.lastLevelSig = sig;
  try {
    broadcast({
      type: 'background-tasks',
      sessionId: slot.sessionId || null,
      taskIds: liveIds,
      // 客户端卡片按 tool_use_id 索引,故把服务端才知道的映射一并翻译过去。
      // 这里不按 kind 过滤,shell(local_bash)条目也在内:客户端只拿它做"存活 = 别剪"的
      // 白名单,而 shell 从不建子代理卡片,多带无害。若将来给 shell 也建卡,这里必须按
      // kind 拆开,否则两类卡会共用同一份存活集互相干扰。
      toolUseIds: [...(slot.liveTasks?.values() ?? [])].map((t) => t?.toolUseId).filter(Boolean),
      // r317:向后兼容附带逐任务 kind，供前端仅对 kind==='subagent' 做复开归位（不误归位 shell/workflow）。
      tasks: [...(slot.liveTasks?.entries() ?? [])].map(([taskId, t]) => ({
        taskId,
        toolUseId: t?.toolUseId || null,
        kind: t?.kind || 'unknown',
      })),
      settled: settled.map((s) => s.toolUseId).filter(Boolean),
      ts: Date.now(),
    });
  } catch {}
}

// r217(接口 3.0.2):向交付账本登记这个进程的原生撤回。冷启时查询对象还没建(首条消息先进输入队列),
// 所以调用时才取 slot.query;cancelAsyncMessage 与 request 只在运行时存在、类型声明里没有,缺了就抛错(账本按「未确认」处理)。
// 新会话在 system/init 拿到会话编号后再登记一次(合并),账本据此认「属于本会话」。
// export 仅为可单测(check-r223-stop-queued.mjs)。
export function registerLedgerSlot(procId, slot) {
  registerSlot(procId, {
    sessionId: slot.sessionId || null,
    cancel: (uuid) => {
      const q = slot.query;
      if (!q || typeof q.cancelAsyncMessage !== 'function') throw new Error('cancelAsyncMessage 不可用');
      return q.cancelAsyncMessage(uuid);
    },
    interruptCancelQueued: () => {
      const q = slot.query;
      if (!q || typeof q.request !== 'function') throw new Error('查询对象没有 request 方法');
      const receipt = Promise.resolve(q.request({ subtype: 'interrupt', cancel_queued: true })).then((r) => r?.response ?? r);
      // r223 修:请求发出后在槽上换一份记号(被拒时标 failed);hard 停回合撤回时据此判那一下中断发没发出,发出了就不再补发普通中断。
      const sent = { failed: false };
      slot.cancelQueuedInterrupt = sent;
      receipt.catch(() => { sent.failed = true; });
      return receipt;
    },
  });
}

// r316: Auto Mode 事后拦截操作卡、热更新与状态清场辅助。
const MAX_TURN_TOOL_USES = 256;

function slotWorkspaceDirs(slot) {
  const dirs = [];
  if (typeof slot?.cwd === 'string' && slot.cwd) dirs.push(slot.cwd);
  if (Array.isArray(slot?.workspaceDirs)) {
    for (const d of slot.workspaceDirs) {
      if (typeof d === 'string' && d && !dirs.includes(d)) dirs.push(d);
    }
  }
  return dirs;
}

function enqueueSlotFlagSettings(slot, fn) {
  const prev = slot.flagSettingsChain || Promise.resolve();
  const run = prev.then(fn, fn);
  slot.flagSettingsChain = run.catch(() => {});
  return run;
}

async function applySlotAllowRules(sessionId, newRuleStrings) {
  const sidKey = normalizeSessionKey(sessionId);
  const rules = Array.isArray(newRuleStrings)
    ? newRuleStrings.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim())
    : [];
  if (!sidKey || !rules.length) return { hotApplied: false };
  const targets = [];
  for (const s of activeProcesses.values()) {
    if (!s || normalizeSessionKey(s.sessionId) !== sidKey) continue;
    if (!slotUsable(s) || typeof s.query?.applyFlagSettings !== 'function') continue;
    targets.push(s);
  }
  if (!targets.length) return { hotApplied: false };
  let allOk = true;
  await Promise.all(targets.map((s) => {
    if (!Array.isArray(s.flagAllowRules)) s.flagAllowRules = [];
    for (const r of rules) {
      if (!s.flagAllowRules.includes(r)) s.flagAllowRules.push(r);
    }
    return enqueueSlotFlagSettings(s, async () => {
      const snapshot = [...s.flagAllowRules];
      try {
        await withControlTimeout(
          s.query.applyFlagSettings({ permissions: { allow: snapshot } }),
          3000,
          '热更新权限规则',
        );
      } catch {
        allOk = false;
      }
    });
  }));
  return { hotApplied: allOk };
}

function effectiveSlotMode(s) {
  return (typeof s?.effectiveMode === 'string' && s.effectiveMode) ? s.effectiveMode : s?.guiMode;
}

function sessionIsStillAutoMode(sessionId) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return false;
  let lastMode = null;
  for (const s of activeProcesses.values()) {
    if (!s || normalizeSessionKey(s.sessionId) !== sidKey) continue;
    if (!slotUsable(s)) continue;
    const eff = effectiveSlotMode(s);
    if (!eff) continue;
    lastMode = eff;
  }
  return lastMode === null || lastMode === 'auto';
}

export function cleanupSessionAutoDenialState(sessionId, { resetChain = false, reason = '已取消' } = {}) {
  if (!normalizeSessionKey(sessionId)) return;
  try { revokeAutoAllowForSession(sessionId); } catch {}
  try { revokeContinuationTicketsForSession(sessionId); } catch {}
  if (resetChain) {
    try { resetContinuationChain(sessionId); } catch {}
  }
  try { dropAutoDenialsForSession(sessionId, reason); } catch {}
}

function releaseActiveContinuationToken(slot) {
  if (!slot?.activeContinuation) return;
  const { denialId } = slot.activeContinuation;
  slot.activeContinuation = null;
  if (slot.sessionId && denialId) {
    try { revokeAutoAllowByDenialId(slot.sessionId, denialId); } catch {}
  }
}

function resetTurnAutoDenialTracking(slot) {
  slot.turnToolUses = new Map();
  slot.turnStepSeq = 0;
  slot.turnLastAssistantMsgId = null;
  slot.turnSucceededStepSeq = -1;
  slot.turnClassifierHandledStep = -1;
  slot.turnBlockedDenials = new Map();
}

function recordMainTurnToolUse(slot, id, toolName, toolInput, stepIndex) {
  if (!id) return;
  if (!(slot.turnToolUses instanceof Map)) slot.turnToolUses = new Map();
  if (!slot.turnToolUses.has(id) && slot.turnToolUses.size >= MAX_TURN_TOOL_USES) {
    const oldest = slot.turnToolUses.keys().next().value;
    if (oldest !== undefined) slot.turnToolUses.delete(oldest);
  }
  slot.turnToolUses.set(id, {
    toolName: toolName || 'unknown',
    toolInput: (toolInput && typeof toolInput === 'object') ? toolInput : {},
    stepIndex,
  });
}

/** r358: 人工结算阻塞权限卡/电脑操控授权卡或切档重裁时，立即为该会话活跃槽位刷新一整轮完整静默超时窗口。 */
export function touchStallWatchdogForSession(sessionId) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return 0;
  let touched = 0;
  for (const slot of activeProcesses.values()) {
    if (!slot || typeof slot.touchStallWatchdog !== 'function') continue;
    if (normalizeSessionKey(slot.sessionId) !== sidKey) continue;
    try {
      if (slot.touchStallWatchdog() !== false) touched += 1;
    } catch {}
  }
  return touched;
}

registerPermissionSettledHook(({ sessionId } = {}) => {
  if (sessionId) touchStallWatchdogForSession(sessionId);
});
registerCuAccessSettledHook(({ sessionId } = {}) => {
  if (sessionId) touchStallWatchdogForSession(sessionId);
});

// r313:单槽位退出/停止时精准清理本槽挂起权限卡;同一 sessionId 下仍有其他存活槽位时,
// 只清本槽 procId 与无主卡(procId 缺失),绝不误杀其他存活槽位仍在等待用户的挂起卡。
export function dropPendingForSlot(slot, procId, { procs = activeProcesses, reason = 'CLI 进程已退出', skipAutoDenial = false } = {}) {
  const pid = procId || slot?.runId || null;
  let dropped = 0;
  if (pid) {
    try { dropped += dropPendingForProc(pid, reason, { skipAutoDenial }); } catch {}
  }
  const sessionId = slot?.sessionId;
  if (!sessionId) return dropped;
  const sidKey = normalizeSessionKey(sessionId);
  let hasOtherLive = false;
  if (procs && typeof procs[Symbol.iterator] === 'function') {
    for (const [otherPid, other] of procs) {
      if (!other || other === slot || (pid && otherPid === pid)) continue;
      const sameSid = sidKey ? normalizeSessionKey(other.sessionId) === sidKey : other.sessionId === sessionId;
      if (sameSid && !other.pumpEnded && other.exitCode === null) {
        hasOtherLive = true;
        break;
      }
    }
  }
  try {
    dropPendingForSession(sessionId, { onlyUnowned: hasOtherLive, skipAutoDenial, reason });
  } catch {}
  return dropped;
}

// r363 M2: SDK 会话状态合法枚举与退出路径排他复位（防崩溃/强停后残留运行/待审批幽灵态）。
const VALID_SDK_SESSION_STATES = new Set(['idle', 'running', 'requires_action']);

// r363 R2: 常驻保活槽复用开启新一轮或主 agent 续跑复活时复位 SDK 状态，防止残留上一轮 'idle' 压制新回合运行态。
export function resetSlotSdkSessionStateForNewTurn(slot) {
  if (!slot || typeof slot !== 'object') return;
  slot.sdkSessionState = null;
  slot.lastBroadcastStateSid = null;
}

export function emitSessionIdleIfNeeded(slot, { procs = activeProcesses, emit = broadcast } = {}) {
  if (!slot || typeof slot !== 'object') return false;
  const prevState = slot.sdkSessionState;
  const sid = (typeof slot.lastBroadcastStateSid === 'string' && slot.lastBroadcastStateSid)
    ? slot.lastBroadcastStateSid
    : ((prevState && prevState !== 'idle' && typeof slot.sessionId === 'string' && slot.sessionId)
      ? slot.sessionId
      : null);
  slot.sdkSessionState = 'idle';
  slot.lastBroadcastStateSid = null;
  if (!sid) return false;
  markGuiManagedSessionWrite(sid);
  const sidKey = normalizeSessionKey(sid);
  let hasOtherLive = false;
  const list = procs instanceof Map ? procs.values() : (Array.isArray(procs) ? procs : []);
  for (const other of list) {
    if (!other || other === slot) continue;
    if (other.pumpEnded || other.exitCode !== null) continue;
    const otherSid = other.sessionId || other.lastBroadcastStateSid || null;
    const sameSid = sidKey
      ? normalizeSessionKey(otherSid) === sidKey
      : otherSid === sid;
    if (sameSid) {
      hasOtherLive = true;
      break;
    }
  }
  if (hasOtherLive) return false;
  try {
    emit({
      type: 'session-state',
      sessionId: sid,
      state: 'idle',
      projectHash: turnCompleteProjectHash(slot),
    });
    return true;
  } catch {
    return false;
  }
}

export function hasLiveSessionSlot(sessionId, procs = activeProcesses) {
  const targetSidKey = normalizeSessionKey(sessionId);
  if (!targetSidKey) return false;
  const list = procs instanceof Map ? procs.values() : (Array.isArray(procs) ? procs : []);
  for (const s of list) {
    if (!s || s.pumpEnded || s.exitCode !== null) continue;
    if (normalizeSessionKey(s.sessionId) === targetSidKey) return true;
  }
  return false;
}

/** r366: 实时判目标会话是否存在正在运行回合中的活跃槽（排除 idle 常驻保活态，单源派生 childRunning）。 */
export function isSessionTurnRunning(sessionId, procs = activeProcesses) {
  const targetSidKey = normalizeSessionKey(sessionId);
  if (!targetSidKey) return false;
  const list = procs instanceof Map ? procs.values() : (Array.isArray(procs) ? procs : []);
  for (const s of list) {
    if (!s || s.pumpEnded || s.exitCode !== null || s.idle === true) continue;
    if (normalizeSessionKey(s.sessionId) === targetSidKey) return true;
  }
  return false;
}

// 消息泵结束(result 后 generator 自然结束 / 出错 / 中断)收尾一次。
function finishSlot(slot, procId) {
  if (slot.pumpEnded) return;
  slot.pumpEnded = true;
  slot.idle = false;
  slot.retryWaitUntil = 0;
  releaseActiveContinuationToken(slot);
  if (typeof slot.internalOnExit === 'function') {
    const fn = slot.internalOnExit;
    slot.internalOnExit = null;
    try { fn({ procId, sessionId: slot.sessionId || null, reason: 'exit' }); } catch {}
  }
  if (hasRuntimeHook('processEnded')) {
    callRuntimeHook('processEnded', { procId, sessionId: slot.sessionId || null, query: slot.query || null, reason: 'exit', prepared: slot.preparedSession || null });
  }
  if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
  if (slot.stopTimer) { clearTimeout(slot.stopTimer); slot.stopTimer = null; }
  // r185:进程收尾(退出 / 出错 / 被停)= 不会再写这个会话文件了,停掉对新会话文件的检查,不留定时器。
  slot.newSessionFileWatch?.stop();
  slot.newSessionFileWatch = null;
  clearSessionPendingToolUses(slot);
  // R13:进程收尾 = 初始化窗口也结束了。还没开口就死掉的进程,让等着的 POST 立刻拿到
  // 504(而不是干等满 15 秒);已开口的回合不受影响。
  if (slot.startupTimer) { clearTimeout(slot.startupTimer); slot.startupTimer = null; }
  if (!slot.turnSawLine) wakeTurnStarters(slot, false);
  if (slot.exitCode === null) slot.exitCode = 0;
  slot.finishedAt = Date.now();
  emitSessionIdleIfNeeded(slot);
  try { slot.nulWatcher?.close(); } catch {}
  sweepWinNulFiles(slot.cwd);
  const preserveAutoDenial = (slot.normalFinishClose === true || slot.replacingForRebuild === true)
    && !slot.abort?.signal?.aborted
    && !slot.pumpFailed;
  try { dropPendingForSlot(slot, procId, { reason: 'CLI 进程已退出', skipAutoDenial: preserveAutoDenial }); } catch {}
  if (!preserveAutoDenial && slot.sessionId) {
    const sidKey = normalizeSessionKey(slot.sessionId);
    let hasOtherLive = false;
    for (const [otherPid, other] of activeProcesses) {
      if (!other || other === slot || otherPid === procId) continue;
      const sameSid = sidKey ? normalizeSessionKey(other.sessionId) === sidKey : other.sessionId === slot.sessionId;
      if (sameSid && !other.pumpEnded && other.exitCode === null) {
        hasOtherLive = true;
        break;
      }
    }
    if (!hasOtherLive) cleanupSessionAutoDenialState(slot.sessionId, { reason: 'CLI 进程已退出' });
  }
  // closePersistentForSession 的等待方:进程收尾完成,可以安全读写 jsonl 了。
  if (slot.closeWaiters?.length) {
    const ws = slot.closeWaiters;
    slot.closeWaiters = null;
    for (const w of ws) { try { w(); } catch {} }
  }
  // done:client 据此结束 SSE 读取。attach 中直接发;否则缓冲,等 attach 回放后收尾。
  deliverLine(slot, JSON.stringify({ type: 'done', exitCode: slot.exitCode, procExited: true, turnEpoch: (slot.turnEpoch | 0) + 1 }));
  // R13:进程收尾 = 这一回合彻底结束(不等 60s 删除窗口)。finalize 通常已结算;这里兜
  // 异常路径(直接 abort / 进程崩),让等停的调用方拿到终态而不是等到 15s 超时。
  settleSlotTurn(slot, slot.lastResultError ? 'failed' : 'completed');
  slot.headless = false;
  slot.headlessDenyCount = 0;
  slot.internalGuard = null;
  slot.activeWorkflowRuns?.clear();
  slot.wfInnerAgents?.clear();
  slot.finishedWfAgents?.clear();
  // r376: 槽位收尾同步回收该槽位持有的隔离路由与草稿发送中标记
  if (slot.providerRouteId) {
    try { revokeRouteById(slot.providerRouteId, { abortInFlight: true }); } catch {}
    slot.providerRouteId = null;
  }
  if (slot.draftInFlightHeld) {
    try { clearDraftInFlight(slot.draftInFlightHeld); } catch {}
    slot.draftInFlightHeld = null;
  }
  setTimeout(() => activeProcesses.delete(procId), 60_000).unref();
}

// r376: 依赖反转注册至 proxy-route-registry 与 session-providers，零 ESM 循环导入
registerRouteInUseChecker((routeId) => {
  for (const s of activeProcesses.values()) {
    if (!s || s.pumpEnded || s.exitCode !== null) continue;
    if (s.providerRouteId === routeId) return true;
  }
  return false;
});

registerRouteRevokeListener(({ revokedRouteIdSet }) => {
  if (!revokedRouteIdSet || revokedRouteIdSet.size === 0) return;
  for (const slot of activeProcesses.values()) {
    if (!slot || slot.pumpEnded || slot.exitCode !== null) continue;
    if (!slot.providerRouteId || !revokedRouteIdSet.has(slot.providerRouteId)) continue;
    if (slot.sessionId) markSessionProviderInvalidated(slot.sessionId);
    slot.closing = true;
    if (slot.idle) {
      try { slot.input?.close(); } catch {}
      try { slot.query?.close?.(); } catch {}
    } else {
      slot.terminateReason = 'route_revoked';
      if (slot.runtimeTurn) slot.runtimeTurn.stopRequested = true;
      if (slot.turnRecord) slot.turnRecord.stopRequested = true;
      try { slot.abort?.abort(); } catch {}
      try { slot.query?.close?.(); } catch {}
      try { slot.input?.close(); } catch {}
    }
  }
});

// r376 (M2): 正式会话冷启期间短临界区占位集合（isSessionBusy 实时感知，阻断并发 PUT /provider 竞态，finally 释放）
const pendingColdStartBindings = new Map();
let coldStartBindingSeq = 0;

function acquireColdStartBinding(sessionId) {
  const key = normalizeSessionKey(sessionId);
  if (!key) return null;
  const token = `cs-${++coldStartBindingSeq}`;
  let set = pendingColdStartBindings.get(key);
  if (!set) {
    set = new Set();
    pendingColdStartBindings.set(key, set);
  }
  set.add(token);
  return { key, token };
}

function releaseColdStartBinding(handle) {
  if (!handle?.key || !handle?.token) return;
  const set = pendingColdStartBindings.get(handle.key);
  if (!set) return;
  set.delete(handle.token);
  if (set.size === 0) pendingColdStartBindings.delete(handle.key);
}

/**
 * r376 (M3): 按会话运行时上下文派生独立的 noVision 判定函数，严禁独立绑定会话读取全局 openai-proxy upstream。
 */
function sessionNoVisionChecker(runtimeCtx) {
  if (!runtimeCtx || runtimeCtx.mode !== 'session') return upstreamNoVision;
  if (runtimeCtx.isOfficial) return () => false;
  if (runtimeCtx.descriptor?.protocol === 'openai' && runtimeCtx.descriptor?.normalizedBaseURL) {
    const snap = {
      baseURL: runtimeCtx.descriptor.normalizedBaseURL,
      model: runtimeCtx.model || runtimeCtx.descriptor.defaultModel || '',
    };
    return (m) => upstreamNoVision(m, snap);
  }
  return () => false;
}

/**
 * r376 (M1): 为权限切档与挂起卡重裁解析目标会话的 isOfficial 归属。
 * 优先检查该会话存活槽位（若 slot.providerMode === 'session' 直接取 !slot.thirdPartyProvider），
 * 否则结合 resolveSessionRuntimeContext({ sessionId })；绑定失效或存储/密钥损坏时原样返 409，绝不静默回退全局。
 */
export async function resolveSessionIsOfficialForPermissionMode(sessionId, procs = activeProcesses) {
  const targetKey = normalizeSessionKey(sessionId);
  if (targetKey && procs) {
    for (const s of procs.values()) {
      if (!s || s.pumpEnded || s.exitCode !== null || s.closing) continue;
      if (normalizeSessionKey(s.sessionId) !== targetKey) continue;
      if (s.providerMode === 'session') {
        return { ok: true, isOfficial: !(s.thirdPartyProvider === true) };
      }
    }
  }
  try {
    const ctx = await resolveSessionRuntimeContext({ sessionId });
    if (ctx.mode === 'session') {
      return { ok: true, isOfficial: Boolean(ctx.isOfficial) };
    }
    return { ok: true, isOfficial: settingsProviderIsOfficial() };
  } catch (err) {
    if (isSessionProviderError(err)) {
      return { ok: false, status: err.status, code: err.code, error: err.message };
    }
    return { ok: false, status: 500, code: 'SESSION_PROVIDER_RESOLVE_FAILED', error: '解析会话服务商配置失败' };
  }
}

/**
 * r376 (M5): 旁路快路径（btw / context / title）复用存活槽位前核验存储/密钥完好与绑定匹配。
 * 存储/密钥损坏或绑定失效直接抛出 SessionProviderError(409)；仅槽位陈旧不匹配时立即关闭旧槽并返 matched:false。
 */
async function verifyLiveSlotProviderBinding(sessionId, slot) {
  const runtimeCtx = await resolveSessionRuntimeContext({ sessionId });
  if (!slot) return { matched: false, runtimeCtx };
  const mismatch = (
    (slot.providerMode || 'global') !== runtimeCtx.mode
    || (slot.providerId || null) !== (runtimeCtx.providerId || null)
    || (slot.providerFp || '') !== (runtimeCtx.providerFp || '')
    || (slot.providerSnapshotHash || null) !== (runtimeCtx.configSnapshotHash || null)
    || (runtimeCtx.mode === 'session' && !runtimeCtx.isOfficial && (
      !slot.providerRouteId
      || getProviderRevision(runtimeCtx.providerId) !== slot.providerRevision
    ))
  );
  if (mismatch) {
    if (slot.idle && !slot.closing && !slot.pumpEnded) {
      slot.replacingForRebuild = true;
      slot.closing = true;
      if (slot.providerRouteId) {
        try { revokeRouteById(slot.providerRouteId, { abortInFlight: true }); } catch {}
        slot.providerRouteId = null;
      }
      try { slot.input?.close(); } catch {}
      try { slot.query?.close?.(); } catch {}
    }
    return { matched: false, runtimeCtx };
  }
  return { matched: true, runtimeCtx };
}

registerSessionSlotBridge({
  isSessionBusy(sessionId) {
    const targetSidKey = normalizeSessionKey(sessionId);
    if (!targetSidKey) return false;
    if (pendingColdStartBindings.has(targetSidKey)) return true;
    if (sessionSlotReserved(sessionId)) return true;
    for (const s of activeProcesses.values()) {
      if (!s || s.pumpEnded || s.exitCode !== null || s.closing) continue;
      if (normalizeSessionKey(s.sessionId) !== targetSidKey) continue;
      if (!s.idle) return true;
    }
    return false;
  },
  hasLiveOrIdleSlot(sessionId) {
    const targetSidKey = normalizeSessionKey(sessionId);
    if (!targetSidKey) return false;
    for (const s of activeProcesses.values()) {
      if (!s || s.pumpEnded || s.exitCode !== null || s.closing) continue;
      if (normalizeSessionKey(s.sessionId) === targetSidKey) return true;
    }
    return false;
  },
  closeIdleSlotsForSession(sessionId) {
    const targetSidKey = normalizeSessionKey(sessionId);
    if (!targetSidKey) return;
    for (const s of activeProcesses.values()) {
      if (!s || s.pumpEnded || s.exitCode !== null || s.closing || !s.idle) continue;
      if (normalizeSessionKey(s.sessionId) !== targetSidKey) continue;
      s.replacingForRebuild = true;
      s.closing = true;
      if (s.providerRouteId) {
        try { revokeRouteById(s.providerRouteId, { abortInFlight: true }); } catch {}
        s.providerRouteId = null;
      }
      try { s.input?.close(); } catch {}
      try { s.query?.close?.(); } catch {}
    }
  },
});

/**
 * r376: 统一关停任务第 ② 步——中止全部活跃与空闲槽位子进程（由 server/index.js 传入 shutdownAllProxiesAndRoutes）。
 */
export async function abortAllChatSlotsForShutdown() {
  for (const slot of activeProcesses.values()) {
    if (!slot || slot.pumpEnded || slot.exitCode !== null) continue;
    slot.closing = true;
    try { slot.input?.close(); } catch {}
    try { slot.abort?.abort(); } catch {}
    try { slot.query?.close?.(); } catch {}
  }
}

function killSideChildAsync(proc) {
  if (!proc || proc.killed) return;
  if (Number.isSafeInteger(proc.pid) && proc.pid > 0) {
    void killTreeByPidAsync(proc.pid).catch(() => {});
  } else {
    try { proc.kill('SIGTERM'); } catch {}
  }
}

/**
 * r376: 为不可中断旁路一次性子进程（btw 回落 / context 慢路径 / compact-segment）准备单会话隔离路由与旁路忙碌锁。
 * R2-重要3: 将「解析 resolveSessionRuntimeContext + 登记 beginSideTask 占位」包入 withSessionBindingLock 短临界区，
 * 绝不跨耗时代理启动/子进程长运行持锁，且任意失败路径立即释放占位并回滚路由与临时文件。
 */
export async function prepareIsolatedSideTaskEnv({ sessionId = null, model = null, kind = 'side', onRevoked = null } = {}) {
  const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
  if (!sid) {
    return {
      mode: 'global',
      runtimeCtx: null,
      extraArgs: [],
      envOverlay: null,
      routeId: null,
      tmpFile: null,
      taskHandle: null,
      isRevoked: () => false,
      cleanup: async () => {},
    };
  }
  let runtimeCtx = null;
  let aborted = false;
  let taskHandle = null;

  await withSessionBindingLock(`session:${sid}`, async () => {
    runtimeCtx = await resolveSessionRuntimeContext({ sessionId: sid, requestedModel: model || null });
    taskHandle = beginSideTask(sid, {
      kind,
      routeId: null,
      abort: (reason) => {
        aborted = true;
        try { onRevoked?.(reason || ROUTE_REVOKED_ERROR_MESSAGE); } catch {}
      },
    });
  });

  let routeId = null;
  let tmpFile = null;
  let envOverlay = null;
  const extraArgs = [];

  const rollback = async () => {
    if (routeId) {
      try { revokeRouteById(routeId, { abortInFlight: true }); } catch {}
      routeId = null;
    }
    if (tmpFile) {
      const f = tmpFile;
      tmpFile = null;
      await removeTmpSettingsFileWithRetry(f);
    }
  };

  const failAndRelease = async (err) => {
    try { taskHandle?.end(); } catch {}
    await rollback();
    throw err;
  };

  if (runtimeCtx.mode === 'session') {
    try {
      if (!runtimeCtx.isOfficial) {
        const started = await ensureProxyStarted(runtimeCtx.descriptor.protocol);
        if (!started.ok) {
          throw Object.assign(new Error(started.error), { status: started.status, code: started.code, name: 'SessionProviderError' });
        }
        if (getProviderRevision(runtimeCtx.providerId) !== runtimeCtx.expectedRevision) {
          throw Object.assign(new Error('服务商配置已变更，请重新确认绑定'), { status: 409, code: 'SESSION_PROVIDER_UNAVAILABLE', name: 'SessionProviderError' });
        }
        const reg = registerIsolatedRoute({
          protocol: runtimeCtx.descriptor.protocol,
          boundPort: started.port,
          providerId: runtimeCtx.providerId,
          providerFp: runtimeCtx.providerFp,
          upstream: runtimeCtx.upstreamForProxy,
          customHeaders: runtimeCtx.customHeaders,
          kind: 'oneshot',
          sessionId: sid,
        });
        if (!reg.ok) {
          throw Object.assign(new Error(reg.error), { status: reg.status, code: reg.code, name: 'SessionProviderError' });
        }
        routeId = reg.routeId;
        taskHandle?.setRouteId(routeId);
        envOverlay = buildSessionProviderEnvOverlay({
          runtimeCtx,
          proxyBaseUrl: reg.proxyBaseUrl,
          reqSecret: reg.reqSecret,
          model: model || runtimeCtx.model,
          promptCacheOn: false,
        });
      } else {
        envOverlay = buildSessionProviderEnvOverlay({
          runtimeCtx,
          model: model || runtimeCtx.model,
          promptCacheOn: false,
        });
      }
      tmpFile = await writePrivateTmpSettingsFile({ env: envOverlay });
      extraArgs.push('--settings', tmpFile);
      if (
        aborted
        || taskHandle?.isRevoked?.()
        || (!runtimeCtx.isOfficial && getProviderRevision(runtimeCtx.providerId) !== runtimeCtx.expectedRevision)
      ) {
        throw Object.assign(new Error('服务商配置已变更，请重新确认绑定'), { status: 409, code: 'SESSION_PROVIDER_UNAVAILABLE', name: 'SessionProviderError' });
      }
    } catch (err) {
      await failAndRelease(err);
    }
  }

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try { taskHandle?.end(); } catch {}
    await rollback();
  };

  const replaceTmpFile = (nextFile) => {
    const prev = tmpFile;
    tmpFile = nextFile || null;
    if (prev && prev !== tmpFile) {
      void removeTmpSettingsFileWithRetry(prev);
    }
  };

  return {
    mode: runtimeCtx.mode,
    runtimeCtx,
    extraArgs,
    envOverlay,
    routeId,
    get tmpFile() { return tmpFile; },
    replaceTmpFile,
    taskHandle,
    isRevoked: () => aborted || taskHandle.isRevoked(),
    cleanup,
  };
}

// 统一权限回调:复刻旧 hook 的集中分级。AskUserQuestion / ExitPlanMode 必弹卡;普通工具
// 按 slot.guiMode(可被 /chat/permission-mode 中途改)放行或弹窗。
// MCP 自动放行:GUI 里勾了"自动执行"的 server,其工具(mcp__<server>__*)直接放行不弹窗。
// 列表 ~/.claude/gui/mcp-autoapprove.json(GUI 写)。旧版在 permission-bridge hook 里读,
// 迁 SDK 后那个 hook 不再被调,必须在 canUseTool 里补回(否则勾了自动执行仍每次弹窗)。
function mcpAutoApproved(toolName) {
  if (!/^mcp__/.test(toolName)) return false;
  try {
    const list = JSON.parse(readFileSync(pathJoin(homedir(), '.claude', 'gui', 'mcp-autoapprove.json'), 'utf8'));
    if (!Array.isArray(list) || !list.length) return false;
    const seg = toolName.replace(/^mcp__/, '').split('__')[0];
    const norm = (s) => String(s).replace(/[^a-z0-9]/gi, '_').toLowerCase();
    return list.some((n) => n === seg || norm(n) === norm(seg));
  } catch { return false; }
}

// A1 裁决单点化:mode 相关的自动裁决唯一实现。canUseTool(新请求广播前)与
// POST /chat/permission-mode 的切档重裁(resolvePendingForSession)共用这一个函数,
// 杜绝两份判定漂移。客户端不再按本地 mode 抢答(多端 localStorage 缓存过期互抢的根因)。
// 返回:{ decision:'allow', authorizeDir? } 自动放行 / { decision:'deny', reason } 自动拒绝 /
// null = 需要用户决定(弹卡/留卡)。
// 「不打扰」档拒绝的中文原因:canUseTool 时代的自动拒绝、切档重裁、界面拒绝行(App.jsx 对命令行原生拒绝显示同一句)共用。
export const DONT_ASK_DENY_REASON = DONT_ASK_DENY_TEXT; // 文案与界面拒绝行共用 server/utils/cli-strings.js
const EXIT_PLAN_DENY_REASON = '用户已切出规划模式。请勿继续规划或再次调用 ExitPlanMode，直接简要总结并结束本回合；用户将以新模式重新发起请求。';
const HEADLESS_DENY_REASON = '当前处于无人值守自动化模式，无法弹窗等待人工确认；请勿重复尝试该受限操作，直接改用只读方式或总结已完成内容并立即结束本回合。';
const HEADLESS_DENY_STOP_PREFIX = '本回合受限操作已多次被自动拒绝，请立即停止工具调用并输出最终总结。';
const HEADLESS_DENY_LIMIT = 8;
export function autoDecide(mode, toolName, input, boundary, { thirdParty = false } = {}) {
  // 提问卡永远等人;计划确认卡只在 plan 档等人 —— 已切出 plan 直接 deny(U5 上收服务端)。
  if (toolName === 'AskUserQuestion') return null;
  if (toolName === 'ExitPlanMode') {
    return mode === 'plan' ? null : { decision: 'deny', reason: EXIT_PLAN_DENY_REASON };
  }
  // plan = 只读规划:源文件写类直接拒绝;计划类文档(.md/.txt/plan/todo 等)弹卡由用户批准;
  // Bash 与 PowerShell 一律弹卡(危险黑名单枚举不全;r241 起 PowerShell 同 Bash,原来落到下面的放行);读类探索工具自动放行;MCP/越界落到下方处理。
  if (mode === 'plan') {
    if (WRITE_CLASS.has(toolName)) {
      const fp = String(input?.file_path || input?.path || input?.notebook_path || '').toLowerCase();
      const base = fp.split(/[\\/]/).pop() || '';
      const planClass = /\.(md|markdown|txt|rst|mdx)$/.test(fp) || /(plan|todo|notes?|draft|计划|待办)/.test(base);
      if (!planClass) {
        return { decision: 'deny', reason: '规划模式禁止修改源文件。可写计划类文档(.md/.txt 或名含 plan/todo),或用 ExitPlanMode 提交计划等待用户批准,获批后再改源码。' };
      }
      return null;
    }
    if (toolName === 'Bash' || toolName === 'PowerShell') return null;
    if (!/^mcp__/.test(toolName) && !boundary) return { decision: 'allow' };
    // MCP 工具可能有写副作用 / 越界不静默扩权 → 落到下方按 autoapprove/弹卡处理。
  }
  // auto 档(P2.2):放行/拦截由 SDK 内部分类器完成,能到达 canUseTool 的都是分类器
  // 上交/ask 规则强制的 → 走与 default 相同的分支(下方危险命令/MCP 自动放行/弹卡),
  // GUI 不做二次裁决。无需显式分支:'auto' 不命中 plan/bypass/acceptEdits 任何一支。
  // r151a T-Y10 ①:第三方 provider 的 auto 档 —— 能到这里的都是审核上交(含连拦多次后交给宿主)或 ask 规则强制的,
  // 一律弹卡,不走下面的"MCP 自动执行"名单(官方 auto 不变,仍按下方分支)。
  if (mode === 'auto' && thirdParty === true) return null;
  // 放任模式:一切放行(AskUserQuestion 上面已排除);越界附 session 级目录授权。
  if (mode === 'bypassPermissions') {
    return { decision: 'allow', ...(boundary ? { authorizeDir: 'session' } : {}) };
  }
  // 不打扰:只读工具与已勾选"自动执行"的 MCP 直接放行,其余一律拒绝且不弹卡。
  // 放在危险 Bash 强拦(下一句)之前 —— 那句返回 null 是"弹卡等人",本档的承诺是永不弹卡,
  // 而这里对 Bash 的裁决是 deny,比弹卡更严,不构成放宽。越界(boundary)不放行:沙箱外的
  // 读同样要人点头,不打扰不等于自动扩权。
  if (mode === 'dontAsk') {
    if ((READ_CLASS.has(toolName) || mcpAutoApproved(toolName)) && !boundary) return { decision: 'allow' };
    return { decision: 'deny', reason: DONT_ASK_DENY_REASON };
  }
  // 危险 Bash 强制弹卡,放在 acceptEdits 自动放行【之前】(bypass 除外,上面已放行)。
  if (isDangerousCommand(toolName, input)) return null;
  // 接受编辑:读类 + 文件写入/编辑类自动放行;越界例外,一律弹越界卡。
  if (mode === 'acceptEdits' && (READ_CLASS.has(toolName) || WRITE_CLASS.has(toolName)) && !boundary) {
    return { decision: 'allow' };
  }
  if (mcpAutoApproved(toolName) && !boundary) return { decision: 'allow' };
  return null;
}

// ── r151b X.1.9:会话运行时的钩子位 ──────────────────────────────────────────────────────────
// 依赖只朝一个方向:本文件不认识跨会话功能,跨会话模块在启动时经 registerSessionRuntimeHooks 挂进来。
// 四个位置:/chat 路由入口改写(chatEntry)、回合开始(turnStart)、回合结束(turnEnd)、PreToolUse 守卫
// (preToolUse);外加补事件的出口 deliverRunEvent。每处都是"有挂接就调、没挂接就跳过";没挂接时
// 不多 await 一次、不往 slot 上写钩子用的字段 —— 行为与改动前相同(check-r151b-baseline*)。例外:r151c 的
// slot.suggestWaitSince(结果已出、只差输入预测时的结果时刻)不论挂没挂接都会写,只供运行快照的 awaitingSuggestion /
// suggestWaitSince 读,不改变既有行为。
// r250:每个钩子位按注册顺序存多个注册点(每处注册一个独立对象,同名多次注册互不影响;注销只撤本次).
const RUNTIME_HOOK_SITES = Object.freeze([
  'chatEntry', 'turnStart', 'turnEnd', 'preToolUse', 'sessionOptions', 'modeChange', 'sessionBound',
  'prepareProcess', 'processStarted', 'processEnded', 'compatKey',
]);
const runtimeHooks = Object.fromEntries(RUNTIME_HOOK_SITES.map((name) => [name, []]));
const hasRuntimeHook = (name) => (runtimeHooks[name]?.length || 0) > 0;

/**
 * 挂接钩子(启动时调用)。只认 RUNTIME_HOOK_SITES 里的钩子位,值必须是函数;返回注销函数(只撤本次挂上的注册点)。
 * · chatEntry(ctx) → null | { reject: { status, body } } | { prompt, tag, recheck? }(可异步)。
 *   ctx = { body, sessionId, clientTurnId, principal, internal }(internal:经 startInternalTurn 起的回合是调用方给的对象,
 *   HTTP 请求恒为 null)。调用时机:输入闸门、工作目录检查、同 clientTurnId 命中
 *   之后,起进程 / 推消息之前。reject:回这个应答、不起进程、撤掉本回合的 clientTurnId 记录(同 id 可重试);
 *   prompt:本回合推给模型的内容换成它,tag 随本回合带到 turnStart / turnEnd。抛错或返回值不合规 →
 *   500 CHAT_ENTRY_HOOK_FAILED、不起进程(宁可不发,不发错)。
 *   recheck(r151d,可选,必须同步)→ null | { reject }:入口钩子之后到真正起回合之间还会让出事件循环(复用路径热切档位 /
 *   模型、冷启路径等同会话的旧进程退出,最长约 5 秒),给了它就在复用路径置档之前、冷启路径建进程之前再调一次;
 *   reject 同上(复用路径另把那个常驻进程关掉,下一回合冷启),抛错或返回值不合规同上。
 * · turnStart(info) / turnEnd(info):同步通知,返回值忽略,抛错只记日志。
 *   turnStart 在本回合的用户消息推进输入流之前调用(此时用 deliverRunEvent 补的事件排在本回合任何 CLI 输出之前);
 *   info = { pid, runId, sessionId, draftId, cwd, turnEpoch, reused, tag, params }。params(r151c)= { body, guiMode }:
 *   body 是本回合请求体里的会话级参数(TURN_PARAM_KEYS,请求原值,没带为 null;model 换成解析后的值),guiMode 是本回合
 *   解析后的界面档位(与槽的 guiMode 同一口径)。只在挂接了回合钩子时构造,不写 slot。
 *   turnEnd 每个回合至多一次(起过子代理的回合去抖收尾后又被续跑复活时,只算第一次),info 同上(无 reused)另带
 *   outcome:'completed' | 'failed'(结果为错误、没等到结果进程就退出、或进程起不来) | 'stopped'(本回合收到过停止请求),
 *   errorSummary:入口钩子改写过(带 tag)的回合 failed 时,本回合最后一条错误的一行摘要(脱敏、截短);
 *   取不到、不是 failed、或回合没带 tag 为 null。
 * · preToolUse(input, ctx) → null | PreToolUse 的 deny 输出(可异步);ctx = { toolUseID, sessionId, cwd, runId }。
 *   守卫只能拒绝:只认 hookSpecificOutput.permissionDecision === 'deny'(输出只保留拒绝与原因);其它返回值、null、
 *   抛错都按没挂接处理(既有判定照常);2 秒没给结果按"检查失效"处理(既有判定照常,记下时刻,见 preToolUseGuardTimeoutAt)。
 * · sessionOptions(view) → null | { mcpServers?, autoAllow?, allowedTools?, disallowedTools? }(r151c,必须同步返回):冷启建 options 时调用。
 *   view 是本槽的只读窄视图(sessionId、runId、turnEpoch、guiMode、cwd、model、thirdPartyProvider、prepared 的 getter,
 *   取的是调用那一刻的值)。mcpServers(对象)并进 options.mcpServers;allowedTools/disallowedTools 并集去重进 options 同名项;
 *   并入的 mcpServers 里有非 stdio(进程内 SDK MCP)时本进程 env 另置 ENABLE_TOOL_SEARCH=false / MCP_CONNECTION_NONBLOCKING=false(见 applySessionOptions);
 *   autoAllow(完整工具名的字符串数组)记在本槽:canUseTool 在既有判定之前,只在"名单含此名且挂上它的那个挂接点仍在位"时放行
 *   (本文件不认识任何工具名;撤掉挂接点即不再放行;没经它挂上工具的槽一概不放行)。抛错、返回 Promise 或形状不对 → 什么都不挂,
 *   记一行日志。挂着它时复用兼容键多一项 xs:1(开关翻转后该会话下一条消息换新进程)。
 * · modeChange({ sessionId, mode })(r151c):POST /chat/permission-mode 回 200 时通知(生效或会话没有进程);409 不调。
 *   同步调用,抛错只记日志。r151e:返回 Promise 时(跨会话:新档位写进发送档案),接口等它兑现再回 200,最多等
 *   MODE_CHANGE_PERSIST_WAIT_MS;超时照常回 200,它在后台继续;拒绝只记日志。其它返回值忽略。
 * · sessionBound(info)(r151c):新会话的回合拿到会话 id(收到 CLI 的 init)时通知,只认本槽当前那一回合、且它还没报结束;
 *   info 同 turnEnd 的公共部分(带 sessionId,无 outcome)。同步通知,返回值忽略,抛错只记日志;没挂接 = 不调。
 * · r250 多注册:同一钩子位可多次注册,按注册先后依次调用;注销函数只撤本次挂上的注册点(同名多次注册互不影响)。
 *   chatEntry 依次调用,命中 reject 立即停;preToolUse 依次调用,任一明确 deny 即拒绝(总时限仍 2 秒);
 *   modeChange 依次调用,返回的 Promise 一起等;turnStart/turnEnd/sessionBound 逐个通知。
 *   sessionOptions 各方独立校验后合并 mcpServers(后者覆盖同名)、autoAllow(并集,放行按注册点身份校验)、
 *   allowedTools/disallowedTools(并集去重)。
 * · prepareProcess(view)(r250,可异步):冷启建槽/建 options/起进程之前按注册顺序 await,view 是只读普通对象
 *   { sessionId, draftId, cwd, model, thirdPartyProvider, guiMode };返回值须为普通对象或空,按注册顺序浅合并成
 *   sessionOptions view.prepared(没有注册点时不多 await 一次,行为与改动前相同);抛错只记日志、不挡会话启动。
 * · processStarted(info) / processEnded(info)(r250,同步通知,返回值忽略,抛错只记日志):命令行 query 对象创建后
 *   (info={procId, query, sessionId, prepared};onFailure 重起会再通知一次)与进程收尾(exit)/起进程失败(start_failed)/
 *   prepare 后冷启被放弃(aborted,procId 为 null)时通知。
 */
export function registerSessionRuntimeHooks(hooks) {
  if (!hooks || typeof hooks !== 'object') throw new TypeError('registerSessionRuntimeHooks:参数必须是对象');
  const entries = Object.entries(hooks);
  const regs = [];
  for (const [k, fn] of entries) {
    if (!Object.hasOwn(runtimeHooks, k)) throw new TypeError(`registerSessionRuntimeHooks:没有这个钩子位 ${k}`);
    if (typeof fn !== 'function') throw new TypeError(`registerSessionRuntimeHooks:${k} 必须是函数`);
  }
  for (const [k, fn] of entries) {
    const reg = { name: k, fn, active: true };
    regs.push(reg);
    runtimeHooks[k].push(reg);
  }
  return () => {
    for (const reg of regs) {
      if (!reg.active) continue;
      reg.active = false;
      const list = runtimeHooks[reg.name];
      const i = list.indexOf(reg);
      if (i >= 0) list.splice(i, 1);
    }
  };
}

/** 往某个运行(pid)的事件流补一条事件:走与 CLI 事件同一个投递口(盖 runId + seq、没人连着时进缓冲)。找不到运行或事件不合规返回 false。 */
export function deliverRunEvent(pid, event) {
  const slot = activeProcesses.get(pid);
  if (!slot || !event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string' || !event.type) return false;
  let text; // 不叫 line:check-r114-locks E1-5b 按名字锁"line 不许被重新赋值"
  try { text = JSON.stringify(event); } catch { return false; }
  deliverLine(slot, text);
  return true;
}

// r250:依次调用该钩子位全部注册点。同步抛错只记日志、继续后面的;返回的 Promise 拒绝只记日志。
// 全部同步返回时返回 undefined;有 Promise 时返回一个等全部兑现(永不拒绝)的 Promise,供 modeChange 等调用方等。
function callRuntimeHook(name, arg) {
  const list = runtimeHooks[name];
  if (!list || !list.length) return undefined;
  const warn = (e) => console.warn(`[r151b] 钩子 ${name} 出错:${e?.message || e}`);
  const pending = [];
  for (const reg of list.slice()) {
    try {
      const r = reg.fn(arg);
      if (r && typeof r.then === 'function') pending.push(Promise.resolve(r).then(() => undefined, warn));
    } catch (e) {
      warn(e);
    }
  }
  if (!pending.length) return undefined;
  return Promise.all(pending).then(() => undefined);
}
const runtimeTurnInfo = (slot, pid) => ({
  pid, runId: slot.runId || pid, sessionId: slot.sessionId || null, draftId: slot.draftId || null,
  cwd: slot.cwd || null, turnEpoch: slot.turnEpoch | 0, tag: slot.runtimeTurn?.tag,
  startedAt: slot.startedAt ?? null,
});
// 冷启路径里开始过的回合 → 发起它的那次请求(进程没起来时由 /chat 路由层补报结束,见 settleTurnStartedByRequest)。
const turnStartedByRequest = new WeakMap();
// 回合开始:两个回合钩子都没挂接时什么都不做(slot 上不出现 runtimeTurn)。
// 上一回合的记录还没报过结束就要被覆盖时,先给它补报一次(判官建议 3;否则绑在它上面的跨会话消息停在 processing
// 直到重启)。走到这里说明上一回合没经过回合收尾(收尾会先报结束),一律按"被中断"报 stopped(结算成 pending /
// interrupted;主会话裁定:没等到结果不等于回合出错,不报 failed);此时事件窗已随新回合清空,摘要为 null。(export 仅为可单测。)
// r151c:makeParams(可选)= 构造本回合 params 的函数,只在挂接了回合钩子时才调(没挂接 = 不构造)。
export function notifyTurnStart(slot, pid, reused, tag, req, makeParams) {
  if (!hasRuntimeHook('turnStart') && !hasRuntimeHook('turnEnd')) return;
  const prev = slot.runtimeTurn;
  if (prev && !prev.ended) {
    prev.ended = true;
    callRuntimeHook('turnEnd', {
      ...runtimeTurnInfo(slot, pid), turnEpoch: prev.epoch, tag: prev.tag,
      outcome: 'stopped', errorSummary: null,
    });
  }
  // startSeq:本回合开始前最后一个事件序号(序号跨回合单调),回合结束时只从它之后的事件里找错误摘要
  slot.runtimeTurn = { epoch: slot.turnEpoch | 0, tag, ended: false, stopRequested: false, startSeq: slot.seq | 0 };
  if (req) turnStartedByRequest.set(req, slot);
  callRuntimeHook('turnStart', { ...runtimeTurnInfo(slot, pid), reused, params: typeof makeParams === 'function' ? makeParams() : null });
}

// r151c:turnStart 的 params.body 收的会话级参数 = handleChatPost 从请求体解构的键去掉 prompt / sessionId / agent。
export const TURN_PARAM_KEYS = Object.freeze(['cwd', 'model', 'effort', 'addDirs', 'permissionMode', 'globalRead', 'appendSystemPrompt', 'promptSuggestions', 'keepAlive', 'maxBudgetUsd', 'genui']);

// sessionOptions 返回的工具名数组校验:缺省/null 返回 null;其它必须是只含非空字符串的数组。
function normalizeSessionToolList(value, field) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || !value.every((n) => typeof n === 'string' && n)) throw new Error(`${field} 必须是工具名数组`);
  return value;
}
// 合并工具名名单(保留已有顺序,去重追加)。
function mergeToolLists(existing, extra) {
  const prev = Array.isArray(existing) ? existing : [];
  return [...new Set([...prev, ...extra])];
}
// 进程内 SDK MCP 服务(对象形态 / type 不是 'stdio')才需要关工具搜索;外部 stdio 服务不碰。
function requiresToolSearchDisabled(servers) {
  if (!servers || typeof servers !== 'object') return false;
  return Object.values(servers).some((srv) => !srv || typeof srv !== 'object' || srv.type !== 'stdio');
}
// 注册点是否仍在位(按注册点对象身份;兼容手工构造的槽直接放旧测试函数引用:该函数仍有任一注册点在位即算)。
function sessionOptionsRegistrationLive(hook) {
  if (!hook) return false;
  const list = runtimeHooks.sessionOptions;
  if (typeof hook === 'function') return list.some((reg) => reg.fn === hook);
  if (typeof hook === 'object') return list.includes(hook);
  return false;
}
// 槽级 autoAllow:每个注册点各自一份名单,只在该注册点仍在位时放行;未注册的槽不放行。
function isSessionAutoAllowed(pa, toolName) {
  if (!pa || typeof pa !== 'object' || typeof toolName !== 'string') return false;
  if (Array.isArray(pa.entries)) {
    return pa.entries.some((e) => e && sessionOptionsRegistrationLive(e.hook) && e.names instanceof Set && e.names.has(toolName));
  }
  return !!pa.hook && sessionOptionsRegistrationLive(pa.hook) && pa.names instanceof Set && pa.names.has(toolName);
}

// r151c:冷启建 options 时调 sessionOptions 挂接点(没挂接 = 跳过)。见 registerSessionRuntimeHooks 的说明;整体兜住,出错只是不挂。
// r250:多个注册点各自校验、依次合并:任何一个出错或形状不合规只丢它自己的输出,其它注册点照常。
export function applySessionOptions(slot, options) { // export 仅为可单测
  const list = runtimeHooks.sessionOptions;
  if (!list.length) return;
  const view = Object.freeze({
    get sessionId() { return slot.sessionId || null; },
    get presetSessionId() { return slot.presetSessionId || null; },
    get runId() { return slot.runId; },
    get turnEpoch() { return slot.turnEpoch | 0; },
    get guiMode() { return slot.guiMode; },
    get cwd() { return slot.cwd || null; },
    get model() { return slot.model || null; },
    get thirdPartyProvider() { return slot.thirdPartyProvider === true; },
    get prepared() { return slot.preparedSession || null; },
    get headless() { return slot.headless === true; },
    get noTools() { return slot.noTools === true; },
  });
  let mergedMcp = null;
  let mergedAuto = null;
  let mergedAllowed = null;
  let mergedDisallowed = null;
  const autoEntries = [];
  for (const reg of list.slice()) {
    let out;
    try {
      out = reg.fn(view);
      if (out == null) continue;
      if (typeof out !== 'object' || typeof out.then === 'function') throw new Error('返回值必须是同步的对象或 null');
      const { mcpServers, autoAllow, allowedTools, disallowedTools } = out;
      if (mcpServers !== undefined && (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers))) throw new Error('mcpServers 必须是对象');
      if (autoAllow !== undefined && autoAllow !== null && (!Array.isArray(autoAllow) || !autoAllow.every((n) => typeof n === 'string' && n))) throw new Error('autoAllow 必须是工具名数组');
      const extraAllowed = normalizeSessionToolList(allowedTools, 'allowedTools');
      const extraDisallowed = normalizeSessionToolList(disallowedTools, 'disallowedTools');
      // 本注册点校验都通过后才提交
      if (mcpServers) mergedMcp = { ...(mergedMcp || {}), ...mcpServers };
      if (autoAllow?.length) {
        autoEntries.push({ hook: reg, names: new Set(autoAllow) });
        mergedAuto = [...new Set([...(mergedAuto || []), ...autoAllow])];
      }
      if (extraAllowed?.length) mergedAllowed = [...(mergedAllowed || []), ...extraAllowed];
      if (extraDisallowed?.length) mergedDisallowed = [...(mergedDisallowed || []), ...extraDisallowed];
    } catch (e) {
      console.warn(`[r151c] sessionOptions 挂接点出错,本进程不挂会话工具:${e?.message || e}`);
    }
  }
  if (mergedMcp) {
    options.mcpServers = { ...(options.mcpServers || {}), ...mergedMcp };
    // CLI 2.1.x 默认开启工具搜索,把 MCP 工具推迟到 ToolSearch 后面(首屏工具表只剩 DeferredToolPlaceholder);
    // 进程内会话工具必须在第一条请求的工具表里,模型才能直接调用。只有并入的服务里有非 stdio(进程内 SDK MCP)
    // 才关工具搜索;只有外部 stdio 服务(如内置电脑操控的两个 MCP)时不碰,保持工具搜索现状。
    //   · ENABLE_TOOL_SEARCH=false:本进程关掉工具搜索,不做 deferred loading;
    //   · MCP_CONNECTION_NONBLOCKING=false:CLI 等 MCP server 连上再发首个请求,避免第一条消息先带占位/缺工具、
    //     连上后工具表再变形(进程内 server 连接是瞬时的,代价可忽略)。
    // 第三方 provider 的全局策略原本就把这两个键写成 false(utils/prompt-cache-env.js);这里只是把同一结论限定到
    // 挂着进程内工具的这一次 spawn,其余 env 原样保留。代价:该进程所有 MCP 工具的说明都进上下文,提示变长。
    // options.env 缺失时以 cleanChildEnv() 为底(与正常起进程同一个构造函数):SDK 的 env 是"整体替换",
    // 只写这两个键会让子进程丢掉 PATH / HOME 等;也不能用 process.env,那会带上宿主的 ANTHROPIC_* 等应剥掉的键。
    if (requiresToolSearchDisabled(options.mcpServers)) {
      options.env = { ...(options.env || cleanChildEnv({ workspaceCwd: slot?.cwd || null })), ENABLE_TOOL_SEARCH: 'false', MCP_CONNECTION_NONBLOCKING: 'false' };
    }
  }
  if (mergedAllowed?.length) options.allowedTools = mergeToolLists(options.allowedTools, mergedAllowed);
  if (mergedDisallowed?.length) options.disallowedTools = mergeToolLists(options.disallowedTools, mergedDisallowed);
  if (autoEntries.length) slot.sessionAutoAllow = { names: new Set(mergedAuto), entries: autoEntries, hook: autoEntries.length === 1 ? autoEntries[0].hook : null };
}

// r250:冷启前异步准备挂接点。没有注册点时调用方不调本函数(零 await、零开销)。
// 按注册顺序 await 每个注册点;返回普通对象时浅合并(后注册覆盖同键);抛错/返回非对象只记日志、继续,不挡会话启动。
export async function runPrepareSessionHooks(view) { // export 仅为可单测
  const list = runtimeHooks.prepareProcess;
  if (!list.length) return null;
  let merged = null;
  for (const reg of list.slice()) {
    try {
      const out = await reg.fn(view);
      if (out == null) continue;
      if (typeof out !== 'object' || Array.isArray(out)) {
        console.warn('[r151b] prepareProcess 钩子返回值必须是对象或空,已忽略');
        continue;
      }
      merged = { ...(merged || {}), ...out };
    } catch (e) {
      console.warn(`[r151b] prepareProcess 钩子出错,继续会话启动:${e?.message || e}`);
    }
  }
  return merged;
}
// 请求结束时:它开始过的回合所在的槽已被撤下(只有"进程没起来"会在请求期间撤槽),该回合不会再有收尾 → 补报结束。
function settleTurnStartedByRequest(req) {
  const slot = turnStartedByRequest.get(req);
  if (!slot) return;
  turnStartedByRequest.delete(req);
  if (activeProcesses.get(slot.runId) !== slot) notifyTurnEnd(slot, slot.runId);
}
// r151c:新会话的回合拿到会话 id(init)—— 通知一次(没挂接 = 跳过;回合钩子没挂接时本槽没有 runtimeTurn,照常通知)。
function notifyTurnSessionBound(slot, pid) {
  if (!hasRuntimeHook('sessionBound')) return;
  const rt = slot.runtimeTurn;
  if (rt && (rt.ended || rt.epoch !== (slot.turnEpoch | 0))) return;
  callRuntimeHook('sessionBound', runtimeTurnInfo(slot, pid));
}
// 回合结束:只认本 slot 当前那一回合,且只报一次。
function notifyTurnEnd(slot, pid) {
  const rt = slot.runtimeTurn;
  if (!rt || rt.ended || rt.epoch !== (slot.turnEpoch | 0)) return;
  rt.ended = true;
  const outcome = rt.stopRequested ? 'stopped' : (slot.lastResultAt == null || slot.lastResultError) ? 'failed' : 'completed';
  // 摘要只给入口钩子改写过的回合(带 tag = 跨会话兑换 / 自动化回合)算:其它回合没人用它,不必对外部错误文本跑脱敏(审计 I2)
  const summaryMax = rt.tag?.automationRunId ? 400 : TURN_ERROR_SUMMARY_MAX;
  const errorSummary = outcome === 'failed' && rt.tag !== undefined ? runtimeTurnErrorSummary(slot, rt.startSeq | 0, summaryMax) : null;
  const resultSummary = rt.tag !== undefined ? runtimeTurnResultSummary(slot, rt.startSeq | 0, 400) : null;
  const headlessDenyCount = slot.headlessDenyCount | 0;
  callRuntimeHook('turnEnd', { ...runtimeTurnInfo(slot, pid), outcome, resultAt: slot.lastResultAt ?? null, errorSummary, resultSummary, headlessDenyCount });
}

// turnEnd 的 errorSummary:本回合投递过的事件里最后一条错误(错误终态的 result、或 error 行),脱敏、压成一行、截短;
// 找不到为 null。从已盖章的事件环形窗里倒着找(只看本回合的序号),不碰消息泵;只在挂接了回合钩子、回合带 tag 且失败时才算。
function runtimeTurnErrorSummary(slot, startSeq, maxLen = TURN_ERROR_SUMMARY_MAX) {
  const log = Array.isArray(slot.eventLog) ? slot.eventLog : [];
  for (let i = log.length - 1; i >= 0 && log[i].seq > startSeq; i--) {
    const text = log[i].line;
    if (!text.startsWith('{"type":"error"') && !(text.startsWith('{"type":"result"') && text.includes('"is_error":true'))) continue;
    let ev;
    try { ev = JSON.parse(text); } catch { continue; }
    const errors = Array.isArray(ev.errors) ? ev.errors.filter((e) => typeof e === 'string' && e.trim()).join('; ') : '';
    const raw = ev.type === 'error' ? ev.error : (errors || ev.result || ev.subtype);
    const summary = summarizeTurnError(raw, maxLen);
    if (summary) return summary;
  }
  return null;
}

// r300: 提取带 tag 回合的最后结果文本（优先最后一条 result.result，否则最后一条 assistant 文本），经 summarizeTurnError 先脱敏再截断。
function runtimeTurnResultSummary(slot, startSeq, maxLen = 400) {
  const log = Array.isArray(slot.eventLog) ? slot.eventLog : [];
  for (let i = log.length - 1; i >= 0 && log[i].seq > startSeq; i--) {
    const text = log[i].line;
    if (!text.startsWith('{"type":"result"')) continue;
    let ev;
    try { ev = JSON.parse(text); } catch { continue; }
    if (typeof ev.result === 'string' && ev.result.trim()) {
      const summary = summarizeTurnError(ev.result, maxLen);
      if (summary) return summary;
    }
  }
  for (let i = log.length - 1; i >= 0 && log[i].seq > startSeq; i--) {
    const text = log[i].line;
    if (!text.startsWith('{"type":"assistant"')) continue;
    let ev;
    try { ev = JSON.parse(text); } catch { continue; }
    const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
    const joined = blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim())
      .map((b) => b.text)
      .join('\n');
    if (joined) {
      const summary = summarizeTurnError(joined, maxLen);
      if (summary) return summary;
    }
  }
  return null;
}

/**
 * r345: 只读提取指定运行槽本回合（seq > startSeq）的末条助手有效文字输出。
 * 槽仍存在且回合匹配时返回 { foundSlot: true, text }（若本回合无有效文本则 text 为空串，调用方绝不回退读 .jsonl 防捞旧回复）；
 * 槽已回收或回合已推进时返回 { foundSlot: false, text: '' }。
 */
export function readLastTurnAssistantText({ pid, runId, turnEpoch, maxBytes = 16384 } = {}) {
  const slot = (runId != null ? activeProcesses.get(runId) : null)
    || (pid != null ? activeProcesses.get(pid) : null)
    || null;
  if (!slot) return { foundSlot: false, text: '' };
  if (turnEpoch != null && (slot.turnEpoch | 0) !== (turnEpoch | 0)) {
    return { foundSlot: false, text: '' };
  }
  const startSeq = slot.runtimeTurn && (slot.runtimeTurn.epoch | 0) === (slot.turnEpoch | 0)
    ? (slot.runtimeTurn.startSeq | 0)
    : 0;
  const log = Array.isArray(slot.eventLog) ? slot.eventLog : [];
  let text = '';
  for (let i = log.length - 1; i >= 0 && log[i].seq > startSeq; i -= 1) {
    const line = log[i].line;
    if (typeof line !== 'string' || !line.startsWith('{"type":"assistant"')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const blocks = Array.isArray(ev?.message?.content) ? ev.message.content : [];
    const joined = blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim())
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (joined) {
      text = joined;
      break;
    }
  }
  if (!text) {
    for (let i = log.length - 1; i >= 0 && log[i].seq > startSeq; i -= 1) {
      const line = log[i].line;
      if (typeof line !== 'string' || !line.startsWith('{"type":"result"')) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev?.is_error !== true && typeof ev?.result === 'string' && ev.result.trim()) {
        text = ev.result.trim();
        break;
      }
    }
  }
  if (text && Buffer.byteLength(text, 'utf8') > maxBytes) {
    let out = '';
    let used = 0;
    for (const ch of text) {
      const b = Buffer.byteLength(ch, 'utf8');
      if (used + b > maxBytes) break;
      out += ch;
      used += b;
    }
    text = out;
  }
  return { foundSlot: true, text };
}

const TURN_ERROR_SUMMARY_MAX = 200;
// 错误文本来自 CLI 或第三方端点(可能很长、可能是恶意构造的),进任何正则之前先截到这个长度;下面的正则量词也都有上限
// (审计 I2 / 判官建议 2:原先先跑正则后截断,不限长的 [\w-]* 前缀遇到几十 KB 的长串是平方级,会卡住事件循环)。
const TURN_ERROR_INPUT_MAX = 2000;
const cutBeforeSurrogateSplit = (s, max) => s.slice(0, /[\uD800-\uDBFF]/.test(s[max - 1]) ? max - 1 : max);
/**
 * 错误/结果文本 → 给人看的一行摘要:强制先全量执行正则脱敏再截断至 maxLen（默认 200 保持兼容，自动化摘要传 400）。
 * 超过 maxLen 时截短加"…"(不切开代理对，总长度不超过 maxLen)。
 * 不是字符串或抹完为空 → null。
 */
export function summarizeTurnError(text, maxLen = TURN_ERROR_SUMMARY_MAX) {
  if (typeof text !== 'string') return null;
  const limit = Number.isInteger(maxLen) && maxLen >= 1 ? maxLen : TURN_ERROR_SUMMARY_MAX;
  const inputCap = Math.max(TURN_ERROR_INPUT_MAX, limit * 8);
  let s = text;
  if (s.length > inputCap) {
    s = cutBeforeSurrogateSplit(s, inputCap);
    let end = s.length;
    while (end > 0 && !/\s/.test(s[end - 1])) end -= 1;
    if (end > 0) s = s.slice(0, end);
  }
  s = s
    // URL 里的"用户名:密码@"(scheme://user:pass@host)，不要求前导词边界以防紧贴前文时绕过脱敏
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s:/?#@]{1,256}:[^\s/?#@]{1,256}@/gi, '$1***@')
    .replace(/\bsk-[A-Za-z0-9_-]{8,2000}/g, '***') // sk- 开头的 API key
    .replace(/\b(Bearer|Basic)\s{1,16}[A-Za-z0-9._~+/=-]{1,2000}/gi, '$1 ***') // Authorization 头的值
    // key=value、"key": "value" 这类写法里名字像凭据的值
    .replace(/([\w-]{0,64}(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)[\w-]{0,64})(["']?\s{0,16}[:=]\s{0,16}["']?)[^\s"',;&}]{1,2000}/gi, '$1$2***')
    // 其余长串:JWT(带点)、十六进制 / base64 / base64url 密钥(带 / + = - _)
    .replace(/[A-Za-z0-9_+/=.-]{32,2000}/g, '***')
    .replace(/\s{1,4000}/g, ' ')
    .trim();
  if (!s) return null;
  if (s.length > limit) {
    const cutCap = limit > 1 ? limit - 1 : 1;
    s = `${cutBeforeSurrogateSplit(s, cutCap).trimEnd()}…`;
  }
  return s;
}
// 入口钩子改写过的回合(现只有跨会话兑换)在进程预览(promptPreview,进程列表等处显示)里用这句固定文字:
// 改写后的内容是信封 + 另一个会话的正文,不往预览里带(审计 S8 / 判官建议 7)。
const REWRITTEN_TURN_PREVIEW = '（跨会话消息）';
const ENTRY_HOOK_FAILED = { reject: { status: 500, body: { ok: false, code: 'CHAT_ENTRY_HOOK_FAILED', error: '服务端内部错误，本条消息没有发出，请重试' } } };
async function runChatEntryHook(ctx) {
  const list = runtimeHooks.chatEntry;
  if (!list.length) return null;
  for (const reg of list.slice()) {
    let out;
    try { out = await reg.fn(ctx); } catch (e) {
      console.warn(`[r151b] /chat 入口钩子出错,不起进程:${e?.message || e}`);
      return ENTRY_HOOK_FAILED;
    }
    if (out == null) continue;
    if (out.reject) {
      const { status, body } = out.reject;
      if (Number.isInteger(status) && status >= 400 && status <= 599 && body && typeof body === 'object') return { reject: { status, body } };
    } else if (typeof out.prompt === 'string' && out.prompt) {
      return { prompt: out.prompt, tag: out.tag, recheck: typeof out.recheck === 'function' ? out.recheck : null };
    }
    console.warn('[r151b] /chat 入口钩子的返回值不合规,不起进程');
    return ENTRY_HOOK_FAILED;
  }
  return null;
}
// r151d:入口钩子给的 recheck(见 registerSessionRuntimeHooks 的说明)。没给 → null(不多做任何事);只认同步返回值。
function runEntryRecheck(entry) {
  if (!entry?.recheck) return null;
  let out;
  try { out = entry.recheck(); } catch (e) {
    console.warn(`[r151d] /chat 入口钩子的起回合前核对出错,不起回合:${e?.message || e}`);
    return ENTRY_HOOK_FAILED;
  }
  if (out == null) return null;
  const r = out.reject;
  if (r && Number.isInteger(r.status) && r.status >= 400 && r.status <= 599 && r.body && typeof r.body === 'object') return { reject: { status: r.status, body: r.body } };
  console.warn('[r151d] /chat 入口钩子的起回合前核对返回值不合规,不起回合');
  return ENTRY_HOOK_FAILED;
}
// PreToolUse 守卫(审计 S1):只能拒绝,不能借返回值跳过下面第三方 auto 的审核;卡住也不能拖住工具调用。
const PRE_TOOL_USE_GUARD_TIMEOUT_MS = 2000;
const GUARD_TIMED_OUT = Symbol('guard-timed-out');
// r225:守卫抛错或 2 秒没结果。原生三档下按拒绝处理(命令行不再调 canUseTool),其余档沿用「按没挂接」。
const GUARD_FAILED = Symbol('guard-failed');
let preToolUseGuardLastTimeoutAt = null;
/** 最近一次 PreToolUse 守卫超时(2 秒没给结果)的时刻,ISO 字符串或 null(跨会话模块并入 nativeGuard.lastFailureAt)。 */
export const preToolUseGuardTimeoutAt = () => preToolUseGuardLastTimeoutAt;

// 守卫的返回值 → 规范化的 deny 输出;不是明确的 deny 一律 null(按没挂接处理)。
function guardDenyOutput(out) {
  const h = out && typeof out === 'object' ? out.hookSpecificOutput : null;
  if (!h || typeof h !== 'object' || h.permissionDecision !== 'deny') return null;
  const reason = typeof h.permissionDecisionReason === 'string' ? h.permissionDecisionReason : '';
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

async function runPreToolUseGuard(slot, input, toolUseID) {
  const list = runtimeHooks.preToolUse;
  if (!list.length) return null;
  const deadline = Date.now() + PRE_TOOL_USE_GUARD_TIMEOUT_MS;
  try {
    // r227:取守卫函数、构造上下文也在 try 内,出错同样按守卫失效处理
    const ctx = { toolUseID: toolUseID ?? null, sessionId: slot.sessionId || null, cwd: slot.cwd || null, runId: slot.runId || null };
    for (const reg of list.slice()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        preToolUseGuardLastTimeoutAt = new Date().toISOString();
        safeWarn(() => `[r151b] PreToolUse 守卫 ${PRE_TOOL_USE_GUARD_TIMEOUT_MS}ms 没给结果,按检查失效处理(既有判定照常)`);
        return GUARD_FAILED;
      }
      const fn = reg.fn;
      const call = (async () => fn(input, ctx))(); // 同步抛错也变成 rejection
      call.catch(() => {}); // 超时后迟到的错误丢弃
      let timer = null;
      try {
        const timeout = new Promise((resolve) => { timer = setTimeout(resolve, remaining, GUARD_TIMED_OUT); });
        const out = await Promise.race([call, timeout]);
        if (out === GUARD_TIMED_OUT) {
          preToolUseGuardLastTimeoutAt = new Date().toISOString();
          safeWarn(() => `[r151b] PreToolUse 守卫 ${PRE_TOOL_USE_GUARD_TIMEOUT_MS}ms 没给结果,按检查失效处理(既有判定照常)`);
          return GUARD_FAILED;
        }
        const denied = guardDenyOutput(out);
        if (denied) return denied; // 任一注册点明确 deny 即拒绝
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  } catch (e) {
    safeWarn(() => `[r151b] PreToolUse 守卫出错:${e?.message || e}`);
    return GUARD_FAILED;
  }
}

// r225:执行前检查(PreToolUse 进程内回调,方案 9.1)。原生三档(接受编辑 / 不打扰 / 放任)下命令行在自己的规则里放行时不再调 canUseTool,
// CC-GUI 要保住的都在这里:依次 ①跨会话守卫(挂接位,没挂接 = 跳过)②提权守卫 ③第三方自动档规则(services/auto-audit.js)
// ④原生三档规则(utils/perm-shared.js 的 nativeModeHookDecision)。档位读 slot.guiMode(可被中途切档改)。
// 回调里任何位置意外抛错都由 makePreToolUseHook 外层统一答复(r227):不打扰档拒绝;接受编辑档与读不出档位时询问;第三方服务商其余档询问;
// 官方服务其余档交给命令行。守卫内部出错(含取守卫函数、构造上下文)按守卫失效处理。得出拒绝的路径先算出拒绝再写日志,
// 日志与合成拒绝行出错都不改判。每个返回形态由 check-r225-native-hook 逐字钉住:形态写错会被命令行当成空答复而放行。
export const PRE_TOOL_USE_MATCHER_TIMEOUT_S = 30;
// r225 安全:全局可读的只读允许规则。「//」开头是绝对路径写法,「//**」= 本机任意绝对路径;只放行读取工具,写入照常按工作区边界询问。
export const GLOBAL_READ_ALLOW_RULE = 'Read(//**)';
export const HOOK_REASON_XS_GUARD_FAILED = '跨会话检查没有完成,本次调用未执行';
export const HOOK_REASON_RULES_ERROR = '执行前检查出错,需要确认';
export const HOOK_REASON_ELEVATION = '命令行报告的权限档位比界面宽';
export const HOOK_REASON_TIMEOUT = '执行前检查超时,本次调用未执行';
// r227 Q2:不打扰档执行前检查意外出错时的拒绝原因。
export const HOOK_REASON_CHECK_FAILED = '执行前检查出错,本次调用未执行';
const hookOutput = (decision, reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } });
// r227:执行前检查里的日志一律经这里:插值或写日志出错都不能改变已得出的结果。
function safeWarn(make) { try { console.warn(make()); } catch {} }

// 执行前检查拒绝时命令行不发 permission_denied(实测),工具结果只有英文前缀加原因。合成一条拒绝事件,对话里才有中文拒绝行;
// 形状与 canUseTool 自动拒绝那条相同,客户端按 tool_use_id 去重。拒绝行不落盘:重开会话后消失,工具结果里的原因仍在。
// 合成失败绝不能让回调抛错:回调抛错在没开 onFailure 的命令行上等于放行。
function deliverHookDenial(slot, toolName, toolUseID, reason) {
  try { // r227:最外层再包一层,本函数任何一步都不抛(守卫明确拒绝分支直接调它)
    try {
      deliverLine(slot, JSON.stringify({
        type: 'system', subtype: 'permission_denied', tool_name: toolName || '', tool_use_id: toolUseID || '',
        decision_reason_type: 'hook', message: reason, session_id: slot.sessionId || '', uuid: randomUUID(),
      }));
    } catch (e) {
      safeWarn(() => `[r225] 合成拒绝行失败:${e?.message || e}`);
    }
  } catch {}
}
// 先算出拒绝,再写日志与合成拒绝行(r227):后两步出错都不改判。
function hookDeny(slot, mode, toolName, toolUseID, reason) {
  const out = hookOutput('deny', reason);
  safeWarn(() => `[r225] 执行前检查拒绝 ${toolName || '?'}(档位 ${mode}):${reason}`);
  deliverHookDenial(slot, toolName, toolUseID, reason); // 任何一步都不抛
  return out;
}
// 回调的 signal 中止有两种来源:超过 matcher 时限(命令行不执行这次调用),或停止 / 打断 / 进程退出。只有前者补拒绝行。
function slotStopping(slot) {
  return !!(slot.runtimeTurn?.stopRequested || slot.turnRecord?.stopRequested || slot.abort?.signal?.aborted || slot.closing || slot.exitCode != null);
}
// r227:挂接与 onAbort 都不抛。挂接出错返回空的 unwatch,这次调用照常判定(超时后不补拒绝行,命令行超时后仍不执行);
// onAbort 由事件异步触发时抛错不进回调,会成为后端未捕获异常,所以整体包 try。
function watchHookTimeout(slot, signal, toolName, toolUseID) {
  try {
    if (!signal || typeof signal.addEventListener !== 'function') return () => {};
    const onAbort = () => {
      try {
        if (slotStopping(slot)) return;
        deliverHookDenial(slot, toolName, toolUseID, HOOK_REASON_TIMEOUT);
        safeWarn(() => `[r225] 执行前检查超过 ${PRE_TOOL_USE_MATCHER_TIMEOUT_S} 秒,本次调用未执行(${toolName || '?'})`);
      } catch {}
    };
    if (signal.aborted) { onAbort(); return () => {}; }
    signal.addEventListener('abort', onAbort, { once: true });
    return () => { try { signal.removeEventListener('abort', onAbort); } catch {} };
  } catch (e) {
    safeWarn(() => `[r227] 执行前检查的超时监听没挂上:${String(e?.message || e)}`);
    return () => {};
  }
}

// 调用里的绝对文件路径(Write / Edit / MultiEdit / Read 用 file_path,NotebookEdit 用 notebook_path);遍历非空路径避免 file_path: "" 短路。
function inputFilePath(input) {
  if (!input || typeof input !== 'object') return null;
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const p = input[key];
    if (typeof p === 'string' && p.trim()) {
      const trimmed = p.trim();
      if (isAbsolute(trimmed)) return trimmed;
    }
  }
  return null;
}
// 档位读出错(取值器抛错)按「认不出档位」处理:不算原生档,由 makePreToolUseHook 外层兜底按读不出档位答复(r227)。
function readGuiMode(slot) {
  try { return { mode: slot.guiMode, error: null }; } catch (e) { return { mode: null, error: e }; }
}

async function preToolUseDecision(slot, input, toolUseID) {
  const toolName = input?.tool_name;
  if (hasRuntimeHook('preToolUse')) {
    const guarded = await runPreToolUseGuard(slot, input, toolUseID);
    const { mode } = readGuiMode(slot); // 守卫等过 2 秒,档位读等它之后的
    if (guarded === GUARD_FAILED) {
      if (NATIVE_GUI_MODES.has(mode)) return hookDeny(slot, mode, toolName, toolUseID, HOOK_REASON_XS_GUARD_FAILED);
    } else if (guarded) {
      deliverHookDenial(slot, toolName, toolUseID, guarded.hookSpecificOutput.permissionDecisionReason);
      return guarded;
    }
  }
  // 规则阶段出错(含读档位出错)不在这里接,统一冒到 makePreToolUseHook 外层兜底(r227)。
  const { mode, error: modeError } = readGuiMode(slot);
  if (modeError) throw modeError;
  // 提权守卫:命令行报告的档位比界面宽(子代理调用时报父档)。界面为不打扰档拒绝,其余询问。
  if (isCliModeWider(input?.permission_mode, mode)) {
    safeWarn(() => `[r225] 提权守卫:命令行报告档位 ${input.permission_mode},界面 ${mode}(${toolName || '?'})`);
    if (mode === 'dontAsk') return hookDeny(slot, mode, toolName, toolUseID, HOOK_REASON_ELEVATION);
    return hookOutput('ask', HOOK_REASON_ELEVATION);
  }
  // r316: Auto Mode 事后拦截一次性精准放行令牌（严格排在跨会话守卫与提权守卫之后，且须生效模式仍为 auto，绝不绕过 CLI 的 permissions.deny）。
  if (mode === 'auto' && effectiveSlotMode(slot) === 'auto' && slot.headless !== true && typeof slot.sessionId === 'string' && slot.sessionId) {
    const granted = consumeOneTimeAutoAllow(slot.sessionId, toolName, input?.tool_input);
    if (granted.matched) {
      return hookOutput('allow', '用户已批准仅本次放行此前被自动模式拦截的操作');
    }
  }
  // r344:「派子代理前先询问我」执行前门控：仅拦截非定时自动化、非受控内部回合主线程的原生 Agent / Task 调用；
  // 受控内部回合（subagents/followup / workflows/resume）中被唤醒子代理（带 agent_id）嵌套派生仍受门控与 dontAsk 约束；
  // dontAsk 绝不返回 ask（直接 deny 保持只收紧不放宽）；命中显式 permissions.ask 时免询问失效（传入未截断 subagent_type）；
  // 命中免询问且无显式 ask 规则时不提前 return，自然落入后续 thirdPartyAutoPreToolUse 与 nativeModeHookDecision。
  if (
    isSubagentSpawnTool(toolName)
    && slot.headless !== true
    && !(slot.internalGuard && !input?.agent_id)
    && readSubagentSpawnApprovalSync() === true
  ) {
    if (mode === 'dontAsk') {
      return hookDeny(slot, mode, toolName, toolUseID, HOOK_REASON_SUBAGENT_DONT_ASK);
    }
    const rawSubagentType = sanitizeSubagentDisplayText(
      input?.tool_input?.subagent_type || 'general-purpose',
      { maxChars: 0 },
    ).text || 'general-purpose';
    const mustAskByRule = hasExplicitSubagentAskRuleSync(slot.cwd, toolName, rawSubagentType);
    if (!isSubagentBypassed(slot) || mustAskByRule) {
      return hookOutput('ask', HOOK_REASON_SUBAGENT_SPAWN);
    }
  }
  const thirdParty = thirdPartyAutoPreToolUse({
    thirdParty: slot.thirdPartyProvider === true,
    mode,
    dangerous: isDangerousCommand(toolName, input?.tool_input, { original: true }), // r241:对原文判(标准提交写法正文写了 rm -rf 仍弹卡)
  });
  if (thirdParty) return thirdParty;
  if (!NATIVE_GUI_MODES.has(mode)) return { continue: true };
  const pa = slot.sessionAutoAllow;
  const rule = nativeModeHookDecision({
    mode, toolName, toolInput: input?.tool_input,
    mcpAutoApproved: mcpAutoApproved(String(toolName || '')),
    preAllowed: isSessionAutoAllowed(pa, toolName),
  });
  return rule ? hookOutput(rule.decision, rule.reason) : { continue: true };
}

export function makePreToolUseHook(slot) {
  return async (input, toolUseID, hookOpts) => {
    let unwatch = null;
    try {
      // r317:系统受控代发回合主线程硬性工具白名单守卫(仅拦截主线程 !input?.agent_id,不误杀子代理内部工具)。
      // 独立 try/catch 保障任意异常一律 fail-closed 拒绝，绝不落入外层放行兜底。
      if (slot?.internalGuard && !input?.agent_id) {
        let guardVerdict;
        try {
          guardVerdict = evaluateInternalTurnGuard(
            slot.internalGuard,
            input?.tool_name,
            input?.tool_input,
            input?.tool_use_id || toolUseID,
          );
        } catch (guardErr) {
          const denyReason = '系统代发回合工具白名单校验异常，已按安全策略拒绝';
          safeWarn(() => `[r317] internalGuard PreToolUse threw: ${String(guardErr?.message || guardErr).slice(0, 200)}`);
          try { deliverHookDenial(slot, input?.tool_name, input?.tool_use_id || toolUseID, denyReason); } catch {}
          return hookOutput('deny', denyReason);
        }
        if (!guardVerdict?.allow) {
          const denyReason = guardVerdict?.reason || '系统代发回合拒绝执行非白名单工具';
          deliverHookDenial(slot, input?.tool_name, input?.tool_use_id || toolUseID, denyReason);
          return hookOutput('deny', denyReason);
        }
        return { continue: true };
      }
      // r345: 支线「仅对话（零工具）」模式兜底硬拒绝，防止任何模型/子代理调用工具。
      if (slot?.noTools === true) {
        const denyReason = '当前支线处于「仅对话（零工具）」模式，禁止调用任何工具';
        deliverHookDenial(slot, input?.tool_name, input?.tool_use_id || toolUseID, denyReason);
        return hookOutput('deny', denyReason);
      }
      // 提问工具一律不表态(9.10 第 2 条):不打扰档由原生拒绝,另两档原生照常调 canUseTool 弹提问卡。
      if (input?.tool_name === 'AskUserQuestion') return { continue: true };
      unwatch = watchHookTimeout(slot, hookOpts?.signal, input?.tool_name, toolUseID);
      return await preToolUseDecision(slot, input, toolUseID);
    } catch (e) {
      // r227 外层兜底(方案 8.5.3):只在检查没给出任何结果时走到这里,已得出的拒绝不会经过。抛给命令行在没开 onFailure 的进程上
      // 等于没表态、按原生档位继续,所以一律给合规答复:不打扰档拒绝;接受编辑档与读不出档位询问;第三方服务商其余档询问;官方其余档不表态。
      const { mode } = readGuiMode(slot); // 自带 try,出错时 mode 为 null
      safeWarn(() => `[r227] 执行前检查出错(档位 ${String(mode)}):${String(e?.message || e)}`);
      if (mode === 'dontAsk') {
        let toolName = '';
        try { toolName = typeof input?.tool_name === 'string' ? input.tool_name : ''; } catch {}
        return hookDeny(slot, mode, toolName, toolUseID, HOOK_REASON_CHECK_FAILED);
      }
      if (mode === 'acceptEdits' || modeBreadth(mode) === null) return hookOutput('ask', HOOK_REASON_RULES_ERROR);
      let thirdParty = true; // 读不到服务商按第三方处理(询问,偏严)
      try { thirdParty = slot.thirdPartyProvider === true; } catch {}
      return thirdParty ? thirdPartyAutoAskOutput() : { continue: true };
    } finally {
      // finally 里不 return、unwatch 包 try:finally 里抛错会顶掉 catch 的返回值
      if (unwatch) { try { unwatch(); } catch {} }
    }
  };
}

// r225:onFailure:'block' 按能力开(方案 9.1「兜底与能力探测」)。命令行不支持时开发包拒绝起会话,所以不能先开后探:
// 起进程后读 initializationResult().hook_on_failure_supported,按命令行身份记下(路径 + 文件大小与修改时间,换版本即变),
// 之后用同一个命令行新起的进程才加。
const hookOnFailureSupport = new Map();
function cliIdentityKey(claudePath) {
  if (!claudePath) return '(bundled)';
  try { const st = statSync(claudePath); return `${claudePath}|${st.size}|${st.mtimeMs}`; } catch { return null; }
}
export function hookOnFailureKnownSupported(claudePath) {
  const key = cliIdentityKey(claudePath);
  return key != null && hookOnFailureSupport.get(key) === true;
}
// r225 第 21 条:开发包在命令行的启动握手没确认支持 onFailure 时拒绝起会话的报错(开发包 0.3.318 原文)。
export const HOOK_ON_FAILURE_REJECTED_RE = /does not honor onFailure on hook matchers/;
// 带 onFailure 起进程时,第一条消息等启动握手成功之后才交给命令行:握手失败(开发包拒绝起会话)时消息还留在输入队列里,
// 去掉 onFailure 重起时原样交给新进程,不会丢、也不会被旧进程先读走。setInit 收握手结果(没有这个接口时直接放行)。
// 作废的视图不再取消息,它收尾时也不关输入队列。
export function makeInitGatedInput(source) {
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  let dead = false;
  return {
    setInit(p) { Promise.resolve(p).then(() => resolveReady(true), () => { dead = true; resolveReady(false); }); },
    iterable: {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        if (!(await ready) || dead) return { value: undefined, done: true };
        return source.next();
      },
      return() { return dead ? Promise.resolve({ value: undefined, done: true }) : source.return(); },
    },
  };
}
export function noteHookOnFailureSupport(claudePath, initResult) {
  const key = cliIdentityKey(claudePath);
  if (key == null) return;
  hookOnFailureSupport.set(key, initResult?.hook_on_failure_supported === true);
}

// r241(R225-1):命令行报的 blockedPath 是否落在命令行当前的工作目录集合内。集合在询问时经开发包 listPermissionRules() 现取
// (originalCwd + workspaceDirectories:启动时的额外目录、各设置文件里的目录、本会话授权过的目录),不在本地另存一份。
// 限时 2 秒;会话进程不支持这个控制请求、出错、超时一律返回 false(按越界处理,即改动前的工作区外路径卡)。
const LIST_RULES_TIMEOUT_MS = 2000;
async function blockedPathInsideWorkspace(slot, blockedPath) {
  const q = slot?.query;
  if (!q || typeof q.listPermissionRules !== 'function') return false;
  try {
    const res = await withControlTimeout(Promise.resolve().then(() => q.listPermissionRules()), LIST_RULES_TIMEOUT_MS, '读取工作目录集合');
    const state = res?.state ?? res;
    const dirs = [state?.originalCwd, ...(Array.isArray(state?.workspaceDirectories) ? state.workspaceDirectories.map((d) => d?.path) : [])];
    return isPathInsideDirs(blockedPath, dirs, { cwd: slot.cwd });
  } catch (e) {
    safeWarn(() => `[r241] 读取工作目录集合失败,按工作区外路径处理:${e?.message || e}`);
    return false;
  }
}

// 导出仅为可单测(r151a 审查 M1:第三方 auto 上交的请求带 mustPrompt)。
export function makeCanUseTool(slot) {
  // 第三参 opts(sdk.d.ts CanUseTool):blockedPath=触发本次请求的沙箱越界路径;
  // suggestions=CLI 生成的"始终允许"规则建议(整组返回即官方 always-allow 语义);
  // decisionReason/toolUseID 透传给前端展示/去重。
  return async (toolName, input, opts = {}) => {
    // r317 / r321 设计豁免边界：系统代发受控回合（subagent-followup / workflow-resume，由 slot.internalGuard 严格限定于白名单内部工具且非子代理调用 !opts?.agentID），
    // 不执行用户任意外部工具，先于常规 canUseTool / permissions.ask 分流独立做 fail-closed 白名单裁决。
    // 与 PreToolUse 共享 allowedToolUseId 幂等放行；独立 try/catch 保障任意异常一律 fail-closed 拒绝。
    if (slot?.internalGuard && !opts?.agentID) {
      let guardVerdict;
      try {
        guardVerdict = evaluateInternalTurnGuard(slot.internalGuard, toolName, input, opts?.toolUseID);
      } catch (guardErr) {
        const denyReason = '系统代发回合工具白名单校验异常，已按安全策略拒绝';
        safeWarn(() => `[r317] internalGuard canUseTool threw: ${String(guardErr?.message || guardErr).slice(0, 200)}`);
        try {
          deliverLine(slot, JSON.stringify({
            type: 'system',
            subtype: 'permission_denied',
            tool_name: toolName,
            tool_use_id: opts?.toolUseID || '',
            decision_reason_type: 'hook',
            message: denyReason,
            session_id: slot.sessionId || '',
            uuid: randomUUID(),
          }));
        } catch {}
        return { behavior: 'deny', message: denyReason };
      }
      if (!guardVerdict?.allow) {
        const denyReason = guardVerdict?.reason || '系统代发回合拒绝执行非白名单工具';
        try {
          deliverLine(slot, JSON.stringify({
            type: 'system',
            subtype: 'permission_denied',
            tool_name: toolName,
            tool_use_id: opts?.toolUseID || '',
            decision_reason_type: 'hook',
            message: denyReason,
            session_id: slot.sessionId || '',
            uuid: randomUUID(),
          }));
        } catch {}
        return { behavior: 'deny', message: denyReason };
      }
      return { behavior: 'allow', updatedInput: input };
    }
    // r321: 首行提取 decisionReasonType / decisionReasonText / isRuleAsk（全量可选链，置于顶层 isSessionAutoAllowed 之前，确保 permissions.ask 绝不被任何早于分流的捷径自动放行）。
    const decisionReasonType = (typeof opts?.decisionReasonType === 'string' && opts.decisionReasonType)
      ? opts.decisionReasonType
      : (typeof opts?.decisionReason?.type === 'string' && opts.decisionReason.type ? opts.decisionReason.type : null);
    const decisionReasonText = typeof opts?.decisionReason === 'string'
      ? opts.decisionReason
      : (typeof opts?.decisionReason?.message === 'string' && opts.decisionReason.message ? opts.decisionReason.message : null);
    const isRuleAsk = decisionReasonType === 'rule';
    // r151c 槽级放行:本槽冷启时经 sessionOptions 挂上的工具里声明免确认的那几个,且挂上它们的挂接点仍在位(见 applySessionOptions)。
    // 先于下面一切判定;不按名字认(没经它挂上工具的槽、挂接点撤了之后,同名工具照既有规则走)。命中 permissions.ask(isRuleAsk)时绝不放行。
    if (!isRuleAsk && !isSubagentSpawnTool(toolName) && isSessionAutoAllowed(slot.sessionAutoAllow, toolName)) {
      return { behavior: 'allow', updatedInput: input };
    }
    // r316: 消费 SDK 0.3.358 Auto Mode 新增字段（suppressAlwaysAllowRule / autoModeUnchecked / defaultToNo / requiresUserInteraction / nonBlocking / protectedFile / decisionReasonCode）。
    const suppressAlwaysAllowRule = opts?.suppressAlwaysAllowRule === true;
    const autoModeUnchecked = opts?.autoModeUnchecked === true;
    const requiresUserInteraction = opts?.requiresUserInteraction === true;
    const nonBlocking = opts?.nonBlocking === true;
    const protectedFile = typeof opts?.protectedFile === 'string' && opts.protectedFile
      ? opts.protectedFile
      : (opts?.protectedFile === true ? true : null);
    const decisionReasonCode = typeof opts?.decisionReasonCode === 'string' && opts.decisionReasonCode ? opts.decisionReasonCode : null;
    const defaultToNo = opts?.defaultToNo === true || decisionReasonType === 'classifier';
    const requireUserConfirmed = autoModeUnchecked || requiresUserInteraction || decisionReasonType === 'classifier';
    if (decisionReasonType === 'classifier') {
      const rec = opts?.toolUseID && slot.turnToolUses instanceof Map ? slot.turnToolUses.get(opts.toolUseID) : null;
      const stepIdx = rec ? rec.stepIndex : (slot.turnStepSeq || 0);
      slot.turnClassifierHandledStep = Math.max(
        typeof slot.turnClassifierHandledStep === 'number' ? slot.turnClassifierHandledStep : -1,
        stepIdx,
      );
    }
    // r225:命令行对工作区外的写文件、读文件不给 blockedPath,只给 decisionReasonType='workingDir'(2.1.334 / 2.1.341 实测),据此取调用里的
    // 绝对路径(file_path / notebook_path / path)当越界路径,弹工作区外路径卡;「授权此目录」回 addDirectories@session。
    // r241(R225-1):所有档位都这样认(原来只在「接受编辑」档:其余档位写文件越界弹普通卡,「规划」档读工作区外文件被当成不越界的读放行)。
    const blockedPath = typeof opts?.blockedPath === 'string' && opts.blockedPath ? opts.blockedPath : null;
    const boundary = blockedPath || (decisionReasonType === 'workingDir' ? inputFilePath(input) : null);
    // r241(R225-1):命令行对 Bash 带路径的询问一律带 blockedPath,工作区内也带。只有 blockedPath(不是 workingDir)时与命令行当前的工作目录集合比较,
    // 落在集合内的打样式标记,前端画普通确认卡样式;仍带 blockedPath,照旧不吃会话白名单、没有「始终允许」(本轮只改样式,用户卡点 1 第 6 件)。
    const insideWorkspace = !!blockedPath && decisionReasonType !== 'workingDir' && await blockedPathInsideWorkspace(slot, blockedPath);
    // r225 安全修复三:「授权此目录」实际授权的目录(命令行建议优先,否则规范化推出);根目录、家目录及其上级不允许整体授权。放进挂起记录给卡片显示。
    // r241:只有工作区外路径卡有「授权此目录」,工作区内的路径询问不算。
    const dirAuth = boundary && !insideWorkspace ? resolveDirAuthTarget({ blockedPath: boundary, toolName, cwd: slot.cwd, suggestions: opts?.suggestions, home: homedir() }) : null;
    // r316: 接入统一禁持久化安全守卫（7 级优先级），统一采用 effectiveSlotMode(slot) 判定当前生效模式。
    const activeMode = effectiveSlotMode(slot);
    const guardWorkspaceDirs = (activeMode === 'auto' || decisionReasonType === 'classifier')
      ? slotWorkspaceDirs(slot)
      : null;
    const guards = evaluateNoAlwaysGuards({
      toolName,
      toolInput: input,
      cwd: slot.cwd,
      home: homedir(),
      workspaceDirs: guardWorkspaceDirs,
      blockedPath: boundary,
      protectedFile,
      suppressAlwaysAllowRule,
      autoModeUnchecked,
      mode: activeMode,
      suggestions: opts?.suggestions,
    });
    const alwaysUpdates = guards.alwaysUpdates;
    const alwaysRules = guards.alwaysRules;
    const withAlways = (noAlways, extraReason = null) => {
      const blocked = noAlways || guards.noAlways || !alwaysRules.length;
      if (!blocked) return { alwaysRules };
      const reason = guards.noAlwaysReason || extraReason || null;
      return { noAlways: true, ...(reason ? { noAlwaysReason: reason } : {}) };
    };
    const headlessDeny = (baseMessage) => {
      slot.headlessDenyCount = (slot.headlessDenyCount | 0) + 1;
      const reason = slot.headlessDenyCount >= HEADLESS_DENY_LIMIT
        ? `${HEADLESS_DENY_STOP_PREFIX}${baseMessage}`
        : baseMessage;
      deliverLine(slot, JSON.stringify({
        type: 'system',
        subtype: 'permission_denied',
        tool_name: toolName,
        tool_use_id: opts?.toolUseID || '',
        decision_reason_type: 'headless',
        message: reason,
        session_id: slot.sessionId || '',
        uuid: randomUUID(),
      }));
      return { decision: 'deny', reason };
    };
    const ask = (extra = {}) => {
      // r300: 无人值守自动化模式绝不弹人工确认卡，立即确定性拒绝并引导停止重试
      if (slot.headless === true) return Promise.resolve(headlessDeny(HEADLESS_DENY_REASON));
      const mustPrompt = thirdPartyAutoMustPrompt({ thirdParty: slot.thirdPartyProvider === true, mode: slot.guiMode })
        || autoModeUnchecked
        || requiresUserInteraction
        || decisionReasonType === 'classifier'
        || isRuleAsk;
      return requestPermission({
        toolName, toolInput: input, sessionId: slot.sessionId, cwd: slot.cwd,
        blockedPath: boundary, insideWorkspace, decisionReason: decisionReasonText, toolUseID: opts?.toolUseID || null,
        procId: slot.runId || null,
        decisionReasonType,
        ...(suppressAlwaysAllowRule ? { suppressAlwaysAllowRule: true } : {}),
        ...(autoModeUnchecked ? { autoModeUnchecked: true } : {}),
        ...(defaultToNo ? { defaultToNo: true } : {}),
        ...(nonBlocking ? { nonBlocking: true } : {}),
        ...(decisionReasonCode ? { decisionReasonCode } : {}),
        ...(requireUserConfirmed ? { requireUserConfirmed: true } : {}),
        ...(dirAuth ? { authDirs: dirAuth.dirs, authDirRefused: dirAuth.refused } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...extra,
        ...(isRuleAsk || extra.noSession === true ? { noSession: true } : {}),
        // r151a 审查 M1 / r316 / r321: 第三方 auto 档、未检查回退、连拦上交、requiresUserInteraction 与 permissions.ask 均不吃会话白名单。
        mustPrompt,
      });
    };
    // 统一 allow 构造:updatedInput 沿用旧语义;r.always=用户点"始终允许"→ 经
    // updatedPermissions 写 settings.json 的 permissions.allow(CLI 落盘,终端同享);
    // r.authorizeDir=越界卡"授权此目录"→ addDirectories(session 或永久)。
    // allowAlways=false 的调用点(危险 Bash)忽略 always —— 若给 rm -rf 之类写下
    // allow 规则,后续 CLI 在规则层直接放行、canUseTool 不再被调,G3 强拦即失效。
    const allowResult = (r, { allowAlways = true } = {}) => {
      const out = { behavior: 'allow', updatedInput: (r.updatedInput && typeof r.updatedInput === 'object') ? r.updatedInput : input };
      const updates = [];
      if (allowAlways && !guards.noAlways && r.always && alwaysUpdates.length) {
        updates.push(...alwaysUpdates);
        out.decisionClassification = 'user_permanent';
      }
      if (boundary && r.authorizeDir) {
        if (!dirAuth || dirAuth.refused) {
          console.warn(`[r225] 「授权此目录」的目录是根目录、家目录或其上级(或推不出),不回传目录授权,按仅本次允许处理:${toolName} ${(dirAuth?.dirs || []).join(', ') || boundary}`);
        } else {
          updates.push({ type: 'addDirectories', directories: [...dirAuth.dirs], destination: r.authorizeDir === 'permanent' ? 'userSettings' : 'session' });
          if (Array.isArray(slot.workspaceDirs)) {
            for (const d of dirAuth.dirs) if (d && !slot.workspaceDirs.includes(d)) slot.workspaceDirs.push(d);
          }
        }
      }
      if (updates.length) {
        out.updatedPermissions = updates;
        // r96 #8:只有落 userSettings 的更新才会写 ~/.claude/settings.json(session 级不写文件)。
        if (updates.some((u) => u?.destination === 'userSettings')) noteSelfPermissionWrite();
      }
      return out;
    };
    if (toolName === 'AskUserQuestion') {
      const r = await ask();
      if (r.decision === 'allow') {
        const ui = (r.updatedInput && typeof r.updatedInput === 'object')
          ? r.updatedInput : { questions: input.questions || [], answers: {} };
        return { behavior: 'allow', updatedInput: ui };
      }
      return { behavior: 'deny', message: r.reason || '用户取消了提问' };
    }
    if (toolName === 'ExitPlanMode') {
      // U5 上收服务端:已切出 plan 收到 ExitPlanMode → 直接 deny,不再弹卡等人
      // (原客户端按本地 mode 抢答的分支已删,这里是唯一裁决点)。
      const preVerdict = autoDecide(slot.guiMode, toolName, input, boundary);
      if (preVerdict) {
        if (slot.headless === true) {
          const denied = headlessDeny(preVerdict.reason || HEADLESS_DENY_REASON);
          return { behavior: 'deny', message: denied.reason };
        }
        return { behavior: 'deny', message: preVerdict.reason };
      }
      const r = await ask();
      if (r.decision === 'allow') {
        // 批准计划 → 默认切到执行档(写仍弹窗)；若经公网动态托管 standard / readonly-approve 审批，
        // 强制钳制为 'default' 并核验 SDK setPermissionMode('default') 回执：仅确认成功才更新 sdkMode 并放行，
        // 回执失败/超时/非 default 一律 fail-closed 拒绝，杜绝隐式升权至 acceptEdits。
        const nextMode = resolveExitPlanApprovedMode(r.clampPlanExitToDefault === true);
        if (nextMode === 'default') {
          if (typeof slot.query?.setPermissionMode !== 'function') {
            console.warn('[chat] ExitPlanMode 钳制 default 但当前会话不支持 setPermissionMode，fail-closed 拒绝放行');
            return {
              behavior: 'deny',
              message: '当前公网访问模式禁止退出规划后提升权限档位，且无法确认会话保持默认确认档，请在本机继续操作。',
            };
          }
          try {
            const rawReceipt = await withControlTimeout(
              slot.query.setPermissionMode('default'),
              REUSE_HOT_SWITCH_TIMEOUT_MS,
              '计划批准保持默认档',
            );
            const receipt = parsePermissionModeReceipt('default', rawReceipt, {
              expectReceipt: slotExpectsPermissionReceipt(slot),
            });
            if (receipt.status === 'invalid' || receipt.mode !== 'default') {
              console.warn(`[chat] ExitPlanMode 钳制 default 回执未通过(${receipt.reason || receipt.mode || 'unknown'})，拒绝放行`);
              return {
                behavior: 'deny',
                message: '当前公网访问模式禁止退出规划后提升权限档位，且未能确认会话保持默认确认档，请在本机继续操作。',
              };
            }
            slot.sdkMode = 'default';
          } catch (err) {
            console.warn('[chat] ExitPlanMode 钳制 default 切档失败，拒绝放行:', err?.message || err);
            return {
              behavior: 'deny',
              message: '当前公网访问模式禁止退出规划后提升权限档位，切回默认确认档失败，请在本机继续操作。',
            };
          }
          slot.guiMode = 'default';
          slot.permissionMode = 'default';
          slot.effectiveMode = 'default';
          return {
            behavior: 'allow',
            updatedInput: input,
            updatedPermissions: [{ type: 'setMode', mode: 'default', destination: 'session' }],
          };
        }
        slot.guiMode = nextMode;
        slot.permissionMode = nextMode;
        slot.effectiveMode = nextMode;
        slot.sdkMode = nextMode;
        return { behavior: 'allow', updatedInput: input };
      }
      // 切档重裁(resolvePendingForSession)送来的 U5 deny 及非人工系统撤卡（停止/退出/停服/上游取消）:
      // 不能再附"修订后重新提交 ExitPlanMode"指引(自相矛盾),原样返回。无人值守自动化同样原样返回引导停步文案。
      if (
        slot.headless === true
        || r.reason === EXIT_PLAN_DENY_REASON
        || (r.byUser !== true && typeof r.reason === 'string' && r.reason)
      ) {
        return { behavior: 'deny', message: r.reason };
      }
      // CQ-6:用户点"修改"= deny。强化回写文案,明确要求模型【修订后再次调用 ExitPlanMode
      // 重新提交计划】,不要直接开始执行——否则模型常把 deny 当"放行去做"而在规划模式下直接动手。
      const refineReason = r.reason || '用户要求修改计划';
      return { behavior: 'deny', message: `${refineReason}\n\n请根据以上反馈修订计划,然后再次调用 ExitPlanMode 重新提交修订后的计划等待用户确认。在计划获批前不要开始执行实际改动。` };
    }
    // r344: 原生子代理派出专属审批分流（早于 NATIVE_GUI_MODES 与 autoDecide，确保 plan/bypassPermissions/auto 等全档均走专属审批卡）。
    // 仅豁免受控内部回合主线程（slot.internalGuard && !opts?.agentID）；被唤醒子代理嵌套派生（带 agentID）照常受 r344 门控与 dontAsk 约束。
    if (
      isSubagentSpawnTool(toolName)
      && !(slot.internalGuard && !opts?.agentID)
      && !autoModeUnchecked
      && decisionReasonType !== 'classifier'
      && (readSubagentSpawnApprovalSync() === true || decisionReasonType === 'hook' || isRuleAsk === true)
    ) {
      if (slot.headless === true) {
        const denied = headlessDeny(HEADLESS_DENY_REASON);
        return { behavior: 'deny', message: denied.reason };
      }
      if (slot.guiMode === 'dontAsk') {
        deliverLine(slot, JSON.stringify({
          type: 'system',
          subtype: 'permission_denied',
          tool_name: toolName,
          tool_use_id: opts?.toolUseID || '',
          decision_reason_type: isRuleAsk ? 'rule' : 'hook',
          message: DONT_ASK_DENY_REASON,
          session_id: slot.sessionId || '',
          uuid: randomUUID(),
        }));
        return { behavior: 'deny', message: DONT_ASK_DENY_REASON };
      }
      const rawSubagentType = sanitizeSubagentDisplayText(
        input?.subagent_type || 'general-purpose',
        { maxChars: 0 },
      ).text || 'general-purpose';
      const subagentType = sanitizeSubagentDisplayText(
        rawSubagentType,
        { maxChars: 100 },
      ).text || 'general-purpose';
      const description = sanitizeSubagentDisplayText(input?.description || '', { maxChars: 500 }).text;
      const promptInfo = sanitizeSubagentDisplayText(input?.prompt || '', { preserveNewlines: true, maxChars: 32768 });
      const requestedModel = (typeof input?.model === 'string' && SUBAGENT_MODEL_TIER_SET.has(input.model))
        ? input.model
        : null;
      const parentModel = sanitizeSubagentDisplayText(slot.currentModel || slot.model || '', { maxChars: 128 }).text;
      const tierModels = readTierModelsSync();
      const modelEditable = rawSubagentType.toLowerCase() !== 'fork';
      const runInBackground = typeof input?.run_in_background === 'boolean' ? input.run_in_background : null;
      const isolation = (typeof input?.isolation === 'string' && SUBAGENT_ISOLATION_SET.has(input.isolation))
        ? input.isolation
        : null;
      const effort = (typeof input?.effort === 'string' && SUBAGENT_EFFORT_SET.has(input.effort))
        ? input.effort
        : null;
      const nestedParentAgentId = (typeof opts?.agentID === 'string' && opts.agentID.trim())
        ? opts.agentID.trim().slice(0, 128)
        : null;
      const subagentMeta = {
        subagentType,
        description,
        prompt: promptInfo.text,
        promptTruncated: promptInfo.truncated,
        promptTotalChars: promptInfo.totalChars,
        requestedModel,
        parentModel,
        tierModels,
        modelEditable,
        runInBackground,
        isolation,
        effort,
        nestedParentAgentId,
      };
      const allowSessionBypass = !isRuleAsk
        && !hasExplicitSubagentAskRuleSync(slot.cwd, toolName, rawSubagentType)
        && slot.guiMode !== 'dontAsk';
      const displayToolInput = (input && typeof input === 'object' && !Array.isArray(input)) ? { ...input } : {};
      delete displayToolInput.prompt;
      const r = await requestPermission({
        kind: 'subagent_spawn',
        toolName,
        toolInput: displayToolInput,
        sessionId: slot.sessionId,
        cwd: slot.cwd,
        procId: slot.runId || null,
        toolUseID: opts?.toolUseID || null,
        decisionReason: decisionReasonText,
        decisionReasonType,
        mustPrompt: true,
        requireUserConfirmed: true,
        noAlways: true,
        noAlwaysReason: '子代理派出不支持写入永久放行规则，可使用「本会话不再询问」',
        noSession: true,
        allowSessionBypass,
        subagentMeta,
        signal: opts?.signal,
      });
      if (r.decision === 'allow') {
        if (r.sessionBypassSubagent === true && allowSessionBypass) {
          grantSubagentSessionBypass(slot);
        }
        const nextInput = (input && typeof input === 'object' && !Array.isArray(input)) ? { ...input } : {};
        if (modelEditable && r.subagentModelChoice && r.subagentModelChoice.mode !== 'keep') {
          if (r.subagentModelChoice.mode === 'inherit') {
            delete nextInput.model;
          } else if (r.subagentModelChoice.mode === 'tier') {
            nextInput.model = r.subagentModelChoice.tier;
          }
        }
        return { behavior: 'allow', updatedInput: nextInput };
      }
      if (r.byUser === true && typeof r.reason === 'string' && r.reason.trim()) {
        return { behavior: 'deny', message: `用户拒绝派出该子代理。修改意见：${r.reason.trim()}` };
      }
      if (r.byUser !== true && typeof r.reason === 'string' && r.reason.trim()) {
        return { behavior: 'deny', message: r.reason.trim() };
      }
      return {
        behavior: 'deny',
        message: '用户拒绝派出该子代理。请勿重复自动派出相同子代理，可根据需要调整方案或在主会话继续处理。',
      };
    }
    const mode = slot.guiMode;
    // r225:原生三档(接受编辑 / 不打扰 / 放任)的放行与拒绝由命令行和执行前检查裁决;能走到这里的都要问人(命令行询问,
    // 或执行前检查返回 ask),不经 autoDecide。「接受编辑」档的删除 / 危险命令强制确认:卡上没有「始终允许」,会话白名单不能代答
    // (应答接口只认带用户点击标记的应答)。执行前检查的卡没有命令行建议时也不给「始终允许」。
    if (NATIVE_GUI_MODES.has(mode)) {
      if (mode === 'dontAsk' && isRuleAsk) {
        if (slot.headless === true) {
          const denied = headlessDeny(DONT_ASK_DENY_REASON);
          return { behavior: 'deny', message: denied.reason };
        }
        deliverLine(slot, JSON.stringify({
          type: 'system',
          subtype: 'permission_denied',
          tool_name: toolName,
          tool_use_id: opts?.toolUseID || '',
          decision_reason_type: 'rule',
          message: DONT_ASK_DENY_REASON,
          session_id: slot.sessionId || '',
          uuid: randomUUID(),
        }));
        return { behavior: 'deny', message: DONT_ASK_DENY_REASON };
      }
      const dangerous = isDangerousCommand(toolName, input);
      const forcedConfirm = mode === 'acceptEdits' && isConfirmCommand(toolName, input);
      const hasSuggestions = Array.isArray(opts?.suggestions) && opts.suggestions.length > 0;
      // r241 / r316 / r321:带越界路径、统一安全守卫命中或 permissions.ask 规则触发时均不给「始终允许」,服务端同样忽略 always。
      const nativeNoAlways = forcedConfirm || dangerous || !!boundary || (decisionReasonType === 'hook' && !hasSuggestions) || guards.noAlways || isRuleAsk;
      const hookNoSugReason = isRuleAsk
        ? '命中 permissions.ask 权限规则，仅支持本次放行'
        : ((decisionReasonType === 'hook' && !hasSuggestions) ? '执行前检查未提供安全规则建议，仅支持本次放行' : null);
      const r = await ask({ forcedConfirm, ...(isRuleAsk ? { noSession: true } : {}), ...withAlways(nativeNoAlways, hookNoSugReason) });
      if (r.decision === 'allow') return allowResult(r, { allowAlways: !nativeNoAlways });
      return { behavior: 'deny', message: r.reason || (forcedConfirm || dangerous ? '用户拒绝执行该命令' : '用户拒绝执行该工具') };
    }
    // 其余档位(逐步确认 / 规划 / 自动)的自动裁决统一走 autoDecide(与切档重裁共用一份判定,详见其注释)。
    // r316: autoModeUnchecked === true 时短路跳过 autoDecide，直接弹未检查人工回退卡。
    // r321: 命中 permissions.ask(isRuleAsk) 时仍先执行 autoDecide 保留原有硬拒绝(如 plan 档写源码)，仅对 allow/null 降级强制弹卡。
    const verdict = autoModeUnchecked
      ? null
      : autoDecide(mode, toolName, input, boundary, { thirdParty: slot.thirdPartyProvider === true });
    if (verdict) {
      if (verdict.decision === 'allow') {
        if (!isRuleAsk) {
          return allowResult(verdict.authorizeDir ? { authorizeDir: verdict.authorizeDir } : {}, { allowAlways: false });
        }
        // isRuleAsk 命中时绝不自动放行，继续落入下方强制弹卡分支
      } else {
        // 自动拒绝要让用户看见原因。实测 CLI 2.1.220 只为【它自己】短路的拒绝(deny 规则、
        // 分类器)发 system/permission_denied;canUseTool 返回的 deny 它不发 —— 不补这一条,
        // GUI 模拟的档位拒绝(不打扰档、规划模式写拦)在界面上就只剩一条 is_error 的
        // tool_result,拒绝原因等于没有。形状与 SDK 那条事件一致,客户端按 tool_use_id 去重
        // (将来 CLI 补发同一次调用也不会出现两行)。
        if (slot.headless === true) {
          const denied = headlessDeny(verdict.reason || HEADLESS_DENY_REASON);
          return { behavior: 'deny', message: denied.reason };
        }
        deliverLine(slot, JSON.stringify({
          type: 'system',
          subtype: 'permission_denied',
          tool_name: toolName,
          tool_use_id: opts?.toolUseID || '',
          decision_reason_type: 'mode',
          message: verdict.reason || '',
          session_id: slot.sessionId || '',
          uuid: randomUUID(),
        }));
        return { behavior: 'deny', message: verdict.reason };
      }
    }
    // null = 弹卡等用户。plan 档的写类/Bash 与危险命令忽略 always(不写持久规则:
    // 规划期不留跨会话授权;危险命令写下 allow 规则会让 CLI 规则层直接放行绕过 G3 强拦)。
    // r241:窄判据命中的 Bash / PowerShell(删除、文件破坏、命令名认不出)强制确认:卡上没有「始终允许」,会话白名单不代答,应答须界面点击
    // (不报路径的删除如 cd sub && rm f 原来可被「本会话内允许 Bash」代答)。带越界路径的询问(工作区内外都算)同样没有「始终允许」。
    const forcedConfirm = isNarrowConfirmCommand(toolName, input);
    const dangerous = isDangerousCommand(toolName, input);
    const planCommand = mode === 'plan' && (toolName === 'Bash' || toolName === 'PowerShell');
    const noAlways = forcedConfirm || dangerous || !!boundary || planCommand || (mode === 'plan' && WRITE_CLASS.has(toolName)) || guards.noAlways || isRuleAsk;
    const planNoAlwaysReason = isRuleAsk
      ? '命中 permissions.ask 权限规则，仅支持本次放行'
      : ((planCommand || (mode === 'plan' && WRITE_CLASS.has(toolName)))
        ? '规划模式下该操作禁止写入永久放行规则，仅支持本次放行'
        : null);
    const r = await ask({ ...(forcedConfirm ? { forcedConfirm: true } : {}), ...(isRuleAsk ? { noSession: true } : {}), ...withAlways(noAlways, planNoAlwaysReason) });
    if (r.decision === 'allow') return allowResult(r, { allowAlways: !noAlways });
    const fallbackReason = (mode === 'plan' && WRITE_CLASS.has(toolName)) ? '规划模式下该写入被拒绝'
      : planCommand ? '规划模式下该命令被拒绝'
        : (forcedConfirm || dangerous) ? '用户拒绝执行该命令'
          : '用户拒绝执行该工具';
    return { behavior: 'deny', message: r.reason || fallbackReason };
  };
}

// settings.json 当前 provider 是不是官方端点。判据必须与 settings.js 的五条 provider
// 切换路径同源 —— 用 isOfficialAnthropic 而不是「有没有 ANTHROPIC_BASE_URL」:
// baseURL 显式写成 https://api.anthropic.com 的自定义 provider(官方直连 relay)仍是
// 官方端点,按「有 BASE_URL 就是第三方」判会给出与切换侧相反的类别,进而让下面两个
// 默认值走反。读不到 settings = 按官方(CLI 默认端点)。导出仅为可单测。
export function settingsProviderIsOfficial() {
  try {
    return isOfficialAnthropic(readUserSettingsJsonSync()?.env?.ANTHROPIC_BASE_URL || '');
  } catch { return true; }
}

// 输入预测三态解析(r90/r376):true/false=用户显式;'auto'/未传=按会话级 isOfficial 决定 ——
// 第三方默认**关**:它每回合额外打一次主模型(命中价读整段上下文 + ~450 token 未命中
// + 输出);官方渠道默认开(与原行为一致)。缺省回落 settingsProviderIsOfficial。导出仅为可单测。
export function resolvePromptSuggestions(v, isOfficial = settingsProviderIsOfficial()) {
  if (v === true || v === false) return v;
  return Boolean(isOfficial);
}

// r89 静态系统提示快照:CLI 侧要两个条件同时成立才生效 ——
//  ① CLAUDE_CODE_CARVED_SLATE=1 打开灰度开关(settings.json env,由 provider 切换/设置面板写);
//  ② --system-prompt-snapshot on 绕过"有 --append-system-prompt 就关快照"的门控,
//     而 GUI 的 composeAppendSystemPrompt 无条件带 append,所以必须显式传。
// 这里只判 ①(唯一真源就是 settings.json 那个键),判成立就补 ②。SDK 0.3.191 没有顶层
// systemPromptSnapshot 字段,只能经 extraArgs 透传成 CLI flag(已实测生效)。
// settings.json 的 mtime 已计入 chatCompatKey → 翻开关会重开常驻进程,新 flag 随即生效。
// export 仅为可单测。
export function resolveSnapshotOn(runtimeCtx = null) {
  try {
    if (runtimeCtx && runtimeCtx.mode === 'session') {
      return !runtimeCtx.isOfficial;
    }
    return readUserSettingsJsonSync()?.env?.CLAUDE_CODE_CARVED_SLATE === '1';
  } catch { return false; }
}

// #26 会话常驻:同会话回合间保活的复用兼容键。**完全一致才复用**,任何差异都关旧开新
// (回落到与逐回合冷启相同的行为,零语义变化)。settings.json 的 mtime 计入键 ——
// 切 provider / 改任何全局配置(无论经 GUI 还是终端 cc-switch)都会使旧进程不再被
// 复用,规避"常驻进程拿着旧 provider/旧配置继续跑"的整类失败模式。
// R8-4:model 不再计入键 —— SDK query.setModel 已实测可回合间热切(spike-a,2.1.227),
// 仅换模型不必整进程重建(冷启丢温 MCP,实测 ~5s)。复用命中路径在推消息前对账
// slot.currentModel,不一致就 setModel;失败仍走关旧开新,行为兜回改动前。
// 但压缩联动产物(per-spawn --settings 的 CLAUDE_CODE_MAX_CONTEXT_TOKENS)是 spawn 时
// 按当时 model 一次性写死的,进程活着改不了 —— 第三方下切"窗口不同"的模型(含同名
// 模型加/去 [1m])若热切复用,CLI 会拿旧压缩线跑新模型,小窗认大窗、主动压缩失灵、
// 撞上游 context overflow(正是该联动当初根治的事故形态)。故把产物指纹(acw:MCT
// 数值或 null)计入键:官方(恒 null)与第三方同窗模型间照旧热切,异窗切换 key 变 →
// 走既有 teardown+冷启,压缩线随新 spawn 重算。指纹由调用点用与 spawn 完全相同的
// resolveCompactWindowSettings(model) 的同一次结果取出,恒一致、不重复 IO。
// r96 #8:settings.json 的 permissions 由 CLI 在「始终允许」时落盘(GUI 只经 canUseTool 的
// updatedPermissions 请求写入,见 permission-rules.js)。规则在同一常驻进程内已热生效
// (r89 实测:第 2/3 回合不再弹卡),为它重建进程 = 纯浪费一次全量前缀失配。
// 拆法:非 permissions 部分取内容指纹进键(env/hooks/model 等是 spawn 时定死的,必须冷启);
// permissions 只有【外部】改动才推进代数进键。
let settingsSplitCache = { path: '', mtime: -1, size: -1, nonPerm: '', perm: '', pluginsFp: '' };
let lastPermFp = null;      // 上次观测到的 permissions 指纹(null = 尚未建立基线)
let permEpoch = 0;          // 外部权限改动代数
let pendingSelfPermWrite = false;

// r230(方案 1.2):按工作区的 MCP 代数,键 canonicalCwd(工作区),只在内存里,起始 0。在某个工作区按工作区停用 / 启用
// MCP 服务器(命令行原生,写进命令行配置)成功后加一:这个工作区所有现存进程的兼容键随即过期(mcpWs 不在
// DEFERRABLE_KEY_FIELDS 里),下一条消息关旧开新、从配置读到新状态;已在进程里调用成功的由 withMcpWsEpoch 改成新代数。
// 不 touch 全局换代戳,别的工作区的键不变。
// r320:mcpWorkspaceEpochs 读写两侧(canonicalCwd / canonicalCwdWithin)与 liveQueryEntries 统一走底层 binding.realpath
// (realpathSync.native 与 fs/promises.realpath 在 Windows 上均展开 8.3 短名),三方键名口径一致。
const mcpWorkspaceEpochs = new Map();
function mcpWorkspaceEpoch(cwd) {
  if (!mcpWorkspaceEpochs.size) return 0; // 从没停用 / 启用过:不取真实路径
  const key = canonicalCwd(cwd || '');
  return (key && mcpWorkspaceEpochs.get(key)) || 0;
}
async function mcpWorkspaceEpochAsync(cwd, opts = {}) {
  if (!mcpWorkspaceEpochs.size) return 0; // 从没停用 / 启用过:不取真实路径
  const r = await canonicalCwdWithin(cwd || '', opts);
  if (r.timedOut || !r.canonical) return 0;
  return mcpWorkspaceEpochs.get(r.canonical) || 0;
}
export function bumpMcpWorkspaceEpoch(cwd) { // export 仅为可单测;运行时经注入给取数层的 bumpMcpEpoch 调用
  const key = canonicalCwd(cwd || '');
  if (!key) return null;
  const next = (mcpWorkspaceEpochs.get(key) || 0) + 1;
  mcpWorkspaceEpochs.set(key, next);
  return next;
}
// 兼容键里的 mcpWs 改成 epoch,其余字段原样(纯函数,export 仅为可单测)。chatCompatKey 把 mcpWs 放在最后、代数为 0 时不出现
// (同 ams / amm / xs:没停用 / 启用过时键与改动前逐字相同),这里先删再按同样规则补回,改写后与新算的键逐字相等。
// 键解析不出、不是对象、epoch 不是非负整数 → 原样返回(进程保持过期,下一条消息关旧开新)。
export function withMcpWsEpoch(compatKey, epoch) {
  if (typeof compatKey !== 'string' || !Number.isSafeInteger(epoch) || epoch < 0) return compatKey;
  let key;
  try { key = JSON.parse(compatKey); } catch { return compatKey; }
  if (!key || typeof key !== 'object' || Array.isArray(key)) return compatKey;
  delete key.mcpWs;
  if (epoch) key.mcpWs = epoch;
  return JSON.stringify(key);
}

// r318: 仅同步兼容键中的 pluginsFp 与 pluginStamp，严禁触碰 settingsFp / permEpoch / mcpStampMtime / mcpWs，
// 并保持 mcpWs 仍在最后一位（与 chatCompatKey 输出顺序逐字一致）。
export function withPluginStateSynced(compatKey, { pluginsFp = '', pluginStamp = '' } = {}) {
  if (typeof compatKey !== 'string') return compatKey;
  let key;
  try { key = JSON.parse(compatKey); } catch { return compatKey; }
  if (!key || typeof key !== 'object' || Array.isArray(key)) return compatKey;
  const hadMcpWs = Object.hasOwn(key, 'mcpWs');
  const mcpWsVal = key.mcpWs;
  delete key.pluginsFp;
  delete key.pluginStamp;
  delete key.mcpWs;
  if (typeof pluginsFp === 'string' && pluginsFp) key.pluginsFp = pluginsFp;
  if (typeof pluginStamp === 'string' && pluginStamp) key.pluginStamp = pluginStamp;
  if (hadMcpWs) key.mcpWs = mcpWsVal;
  return JSON.stringify(key);
}

export function noteSelfPermissionWrite() { pendingSelfPermWrite = true; } // export 仅为可单测

function readSettingsSplit() {
  const cfg = resolveCliConfigDir(process.env, homedir());
  const settingsPath = !cfg.unsafe ? cfg.settingsFile : pathJoin(homedir(), '.claude', 'settings.json');
  let mtime = 0;
  let size = -1;
  try {
    const st = statSync(settingsPath);
    mtime = st.mtimeMs;
    size = st.size;
  } catch {}
  if (settingsSplitCache.path === settingsPath && mtime === settingsSplitCache.mtime && size === settingsSplitCache.size) return settingsSplitCache;   // 快路:IO 与旧版等价
  let nonPerm = '', perm = '', pluginsFp = '';
  try {
    const s = JSON.parse(readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')) || {};
    perm = JSON.stringify(s.permissions ?? null);
    delete s.permissions;
    // r318: 拆分插件相关配置指纹，使热重载成功时可仅同步 pluginsFp 而不掩盖 Provider/MCP/权限改动。
    if (Object.hasOwn(s, 'enabledPlugins') || Object.hasOwn(s, 'extraKnownMarketplaces')) {
      pluginsFp = createHash('sha1').update(JSON.stringify({
        enabledPlugins: s.enabledPlugins ?? null,
        extraKnownMarketplaces: s.extraKnownMarketplaces ?? null,
      })).digest('hex');
    }
    delete s.enabledPlugins;
    delete s.extraKnownMarketplaces;
    // 取 sha1 摘要而不是原文:这一串会进常驻进程复用键(chatCompatKey 的返回值会被日志/
    // 诊断输出携带),settings.json 的 env 里有明文 API key,原文进键 = 凭证外泄面。
    // 摘要满足键的全部需求(同内容同值、任何改动即变),不需要可逆。
    nonPerm = createHash('sha1').update(JSON.stringify(s)).digest('hex');
  } catch (err) {
    nonPerm = 'unreadable:' + mtime;
    perm = 'unreadable:' + mtime;
    // 文件不存在(ENOENT)时 pluginsFp 保持空串(零插件配置时兼容键与基线逐字一致);坏 JSON 则保守冷启。
    pluginsFp = err?.code === 'ENOENT' ? '' : ('unreadable:' + mtime);
  }  // 读不出/坏 JSON → 恒变 → 保守冷启
  settingsSplitCache = { path: settingsPath, mtime, size, nonPerm, perm, pluginsFp };
  return settingsSplitCache;
}

function readPluginStamp() {
  const file = pathJoin(homedir(), '.claude', 'gui', 'plugin-config.stamp');
  try {
    const st = statSync(file);
    const content = readFileSync(file, 'utf8').trim();
    return `${st.mtimeMs}:${content}`;
  } catch {
    return '';
  }
}

function readCurrentPluginCompatSnapshot() {
  const { pluginsFp } = readSettingsSplit();
  const pluginStamp = readPluginStamp();
  return { pluginsFp, pluginStamp };
}

let cuGrantsCompatCache = { file: '', ino: -1, mtimeMs: -1, size: -1, disableBrowserTools: false };
function readCuDisableBrowserToolsFromDisk() {
  const file = pathJoin(homedir(), '.claude-gui', 'cu-runtime', 'grants.json');
  let st;
  try { st = statSync(file); } catch {
    cuGrantsCompatCache = { file, ino: -1, mtimeMs: -1, size: -1, disableBrowserTools: false };
    return false;
  }
  if (
    cuGrantsCompatCache.file === file
    && cuGrantsCompatCache.ino === st.ino
    && cuGrantsCompatCache.mtimeMs === st.mtimeMs
    && cuGrantsCompatCache.size === st.size
  ) {
    return cuGrantsCompatCache.disableBrowserTools;
  }
  let disabled = false;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    disabled = Boolean(parsed && typeof parsed === 'object' && parsed.version === 2
      && parsed.disableBrowserTools && parsed.disableBrowserTools.granted === true);
  } catch { disabled = false; }
  cuGrantsCompatCache = { file, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, disableBrowserTools: disabled };
  return disabled;
}

function resolveCuDisableBrowserTools(explicit) {
  if (typeof explicit === 'boolean') return explicit;
  const list = runtimeHooks.compatKey;
  if (list && list.length) {
    let sawValue = false;
    let disabled = false;
    for (const reg of list.slice()) {
      try {
        const out = reg.fn();
        if (out && typeof out === 'object' && typeof out.cuDisableBrowserTools === 'boolean') {
          sawValue = true;
          if (out.cuDisableBrowserTools) disabled = true;
        }
      } catch { /* 只读指纹出错按未命中处理 */ }
    }
    if (sawValue) return disabled;
  }
  return readCuDisableBrowserToolsFromDisk();
}

// r320 (R217-3): 私有 Symbol 透传异步限时预计算的工作区 FS 结果，绝不序列化进 JSON 键，
// 保证 chatCompatKeyAsync 与同步 chatCompatKey 共用同一套序列化体且逐字一致。
const COMPAT_WS_PRE = Symbol('compat-ws-precomputed');

async function precomputeCompatWorkspaceFs(workingDir, { timeoutMs, statOf, realpathOf, platform } = {}) {
  if (typeof workingDir !== 'string' || !workingDir) {
    return { projSettingsMtime: 0, mcpWs: 0 };
  }
  const statOpts = {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(statOf !== undefined ? { statOf } : {}),
    ...(platform !== undefined ? { platform } : {}),
  };
  const cwdOpts = {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(realpathOf !== undefined ? { realpathOf } : {}),
    ...(platform !== undefined ? { platform } : {}),
  };
  const [stMain, stLocal, mcpWs] = await Promise.all([
    statWithin(pathJoin(workingDir, '.claude', 'settings.json'), statOpts),
    statWithin(pathJoin(workingDir, '.claude', 'settings.local.json'), statOpts),
    mcpWorkspaceEpochAsync(workingDir, cwdOpts),
  ]);
  let projSettingsMtime = 0;
  if (!stMain.timedOut && Number.isFinite(stMain.stat?.mtimeMs)) projSettingsMtime += stMain.stat.mtimeMs;
  if (!stLocal.timedOut && Number.isFinite(stLocal.stat?.mtimeMs)) projSettingsMtime += stLocal.stat.mtimeMs;
  return { projSettingsMtime, mcpWs };
}

export async function chatCompatKeyAsync(params, { timeoutMs, statOf, realpathOf, platform } = {}) {
  const wsPre = await precomputeCompatWorkspaceFs(params?.workingDir, { timeoutMs, statOf, realpathOf, platform });
  return chatCompatKey({ ...params, [COMPAT_WS_PRE]: wsPre });
}

export function chatCompatKey({ workingDir, appendSystemPrompt, promptSuggestions, isOfficial, globalRead, dirs, maxBudgetUsd, acw, genui, ams, amm, mjOff, mjNone, cuDisableBrowserTools, headless, denyInsteadOfPrompting, disableResponseCompression, noTools, [COMPAT_WS_PRE]: pre }) { // export 仅为可单测
  const { nonPerm, perm, pluginsFp } = readSettingsSplit();
  const pluginStamp = readPluginStamp();
  if (lastPermFp === null) lastPermFp = perm;              // 首次调用建基线,不推进代数
  else if (perm !== lastPermFp) {
    lastPermFp = perm;
    // ponytail: 天花板 —— 「点了始终允许」与「下一条消息之前用户在终端手加 deny 规则」
    // 双重巧合时,这次外部改动会被吞掉一次(只此一次,标记随即清零)。升级路径:把
    // buildAlwaysAllowUpdates 返回的规则一并记下,要求新旧 permissions 之差恰好等于它。
    if (pendingSelfPermWrite) pendingSelfPermWrite = false; // GUI 自写 → 代数不动 → 键不变
    else permEpoch += 1;                                    // 外部改动 → 冷启
  }
  const settingsFp = nonPerm;
  // 禁用工具清单变更也不能复用旧进程(disallowedTools 是 query 级选项,起时定死)→ 计入 mtime。
  let disToolsMtime = 0;
  try { disToolsMtime = statSync(pathJoin(homedir(), '.claude', 'gui', 'disabled-mcp-tools.json')).mtimeMs; } catch {}
  // MCP 配置增删改(存 ~/.claude.json)后旧进程不能复用,否则新 MCP 同会话不生效。不能直接
  // stat ~/.claude.json(CLI 每次会话都写它=永远不复用),mcp.js 的写路径会 touch 这个戳文件。
  let mcpStampMtime = 0;
  try { mcpStampMtime = statSync(pathJoin(homedir(), '.claude', 'gui', 'mcp-config.stamp')).mtimeMs; } catch {}
  // 项目级 settings(.claude/settings{,.local}.json,hook/权限也可写在这)同理:终端改完
  // 项目 hook,若该项目常驻进程还活着会拿旧 hook 继续跑 → mtime 计入键让下一轮换新进程。
  // r89:**settingsMtime / projSettingsMtime 保留是刻意的,别再摘。**曾按"权限规则经
  // SDK updatedPermissions 热更新、重建多余"提议摘掉,假上游实测(见 RESEARCH-r89 §3.2
  // 与 .devflow/test-red-r89.txt 的 A3 段)推翻了前提:①规则确实热生效,但②GUI 的
  // 「始终允许」写的是 ~/.claude/settings.json(permission-rules.js 把 CLI 建议的
  // localSettings 改写成 userSettings),不是项目 settings.local.json —— 摘掉
  // projSettingsMtime 根本躲不开那次冷启。改用"排除 permissions 的内容指纹"则会让终端
  // 新加的 deny 规则在活着的常驻进程里滞后生效(无上界),判官已判定不做。
  // r96 #8 修订口径:**projSettingsMtime 仍一字不动**(上面这条结论继续成立);只有用户级
  // 那一个 settingsMtime 被拆成 settingsFp(排除 permissions 的内容指纹)+ permEpoch。
  // 不是"摘掉不管":外部权限改动照旧推进 permEpoch → 照旧冷启,滞后只发生在"GUI 自写"
  // 这一次,且有上界(标记消费即清零),与被否决的那版无上界滞后不是一回事。
  let projSettingsMtime = 0;
  if (pre) {
    projSettingsMtime = pre.projSettingsMtime;
  } else {
    try { projSettingsMtime += statSync(pathJoin(workingDir, '.claude', 'settings.json')).mtimeMs; } catch {}
    try { projSettingsMtime += statSync(pathJoin(workingDir, '.claude', 'settings.local.json')).mtimeMs; } catch {}
  }
  const mcpWs = pre ? pre.mcpWs : mcpWorkspaceEpoch(workingDir);
  const cuNoBrowser = resolveCuDisableBrowserTools(cuDisableBrowserTools);
  return JSON.stringify({
    // r237:思考强度不进键 —— 复用常驻进程时与 slot.currentEffort 对账,不同就经原生 applyFlagSettings 热切(见 tryReuseIdleSlot)。
    cwd: workingDir,
    append: (typeof appendSystemPrompt === 'string' ? appendSystemPrompt.trim() : ''),
    // 三态解析后的**实际值**进键:'auto' 在第三方/官方下结论不同,存原值会让切 provider
    // 后复用到一个 promptSuggestions 与本次不符的常驻进程(query 级选项,起时定死)。
    suggest: resolvePromptSuggestions(promptSuggestions, typeof isOfficial === 'boolean' ? isOfficial : settingsProviderIsOfficial()),
    // 不带 / null 按关算:必须与冷启放开读取目录的 if (globalRead) 保持同一真值规则,否则 false 与省略互不复用、白白重启。
    gr: !!globalRead, dirs, settingsFp, permEpoch, disToolsMtime, projSettingsMtime, mcpStampMtime,
    budget: maxBudgetUsd || null, // 花费上限变化不能复用旧进程(query 级选项,起时定死)
    acw: acw ?? null, // 压缩窗口指纹(MCT 数值或 null):异窗模型切换必须冷启重算压缩线
    // r66:genui 教学段进没进系统提示。系统提示 spawn 时定死,不计入键则用户翻完
    // 渲染开关会复用旧进程、旧系统提示照常生效 = 开关是摆设。
    genui: genui !== false,
    // r151a:进程环境里注入的 CLAUDE_CODE_AUTO_MODE_SERVER(spawn 时定死)。只在注入时出现 ——
    // 官方 / 第三方 auto 总开关关时键与改动前逐字相同;开关翻转后该会话下一条消息换新进程。
    ...(ams ? { ams } : {}),
    // r151j:进程环境里注入的分类器(审核)模型(spawn 时定死)。只在注入时出现 —— 没注入时键与
    // 改动前逐字相同;审核模型改了,下一条消息换新进程,否则旧进程会继续用旧审核模型。
    ...(amm ? { amm } : {}),
    // r151c:挂着 sessionOptions(跨会话总开关开)时冷启的进程带会话工具 —— 只在挂着时出现,关时键与改动前逐字相同;
    // 开关翻转后该会话下一条消息换新进程(带不带工具在 spawn 时定死)。
    ...(hasRuntimeHook('sessionOptions') ? { xs: 1 } : {}),
    // r297:电脑操控「禁用内置浏览器工具」决定冷启 query 的 allowedTools/disallowedTools(起时定死)。
    // 为 false 时不出现(键与改动前逐字相同);切换开关后下一条消息换新进程,不复用旧空闲常驻进程。
    ...(cuNoBrowser ? { cuDisableBrowserTools: 1 } : {}),
    // r249b:工作区 .mcp.json 里未批准、已拒绝的服务器名(排序后),冷启时放进命令行层 disabledMcpjsonServers(进程起时定死)。
    // 批准状态变了,下一条消息算出的键不同:空闲的常驻进程关掉、按新名单另起。名单为空时不出现(键与改动前逐字相同)。
    ...(Array.isArray(mjOff) && mjOff.length ? { mjOff } : {}),
    // r249b:名单读不全时整个工作区不起任何 MCP 服务器;这个状态变了也要另起进程。为 false 时不出现。
    ...(mjNone ? { mjNone: 1 } : {}),
    // r300: 无人值守自动化回合不与用户普通常驻进程互串（仅 headless=true 时出现，普通回合键逐字不变）。
    ...(headless ? { headless: 1 } : {}),
    // r312: 自动化静默拒绝权限策略（--settings 临时层，起时定死）；仅开启时出现，关闭时键与改动前逐字相同。
    ...(denyInsteadOfPrompting ? { denyInsteadOfPrompting: 1 } : {}),
    // r312: 禁用响应压缩环境变量（spawn 时定死）；仅开启时出现，关闭时键与改动前逐字相同。
    ...(disableResponseCompression ? { disableResponseCompression: 1 } : {}),
    // r318: 插件配置指纹与插件换代戳；默认为空时省略(与基线逐字一致)，热重载成功仅同步这两键(见 withPluginStateSynced)。
    ...(pluginsFp ? { pluginsFp } : {}),
    ...(pluginStamp ? { pluginStamp } : {}),
    // r345: 支线「仅对话（零工具）」模式隔离键；false/未设时省略，保持与 r151b 基线逐字一致。
    ...(noTools ? { noTools: 1 } : {}),
    // r230:这个工作区的 MCP 代数(按工作区停用 / 启用 MCP 服务器后加一);必须排在最后,为 0 时不出现(见 withMcpWsEpoch)。
    ...(mcpWs ? { mcpWs } : {}),
  });
}

// 关掉某会话的常驻/在跑进程(回滚截断、删除会话前必须调:常驻进程的内存上下文与
// 改写后的 jsonl 已分叉,复用会答非所问;删除后残余进程可能复活刚删的文件)。
// 停止语义:closing+abort 直接杀进程,天然 hard(后台 shell 任务一并停,符合删除/回滚语义)。
// 返回 Promise:进程退出/泵收尾(finishSlot 经 closeWaiters 通知)后 resolve —— 调用方
// (trim/compact 等)await 后再读写 jsonl,不会读到进程退出前的旧写入;slot 本就不在或
// 已结束则立即 resolve,5s 超时兜底防进程赖死永久等待。
export function closePersistentForSession(sessionId, { timeoutMs = 5000, forceFinishOnTimeout = true } = {}) {
  if (!sessionId) return Promise.resolve({ timedOut: false });
  // r316: 删除/关闭/回滚会话时同步吊销本会话一次性授权、续跑票据、重置熔断计数并撤除挂起拦截卡。
  cleanupSessionAutoDenialState(sessionId, { resetChain: true, reason: '会话已关闭' });
  // 先清该会话挂起的权限卡与电脑操控授权卡:否则卡片残留到进程退出才被 finishSlot 清(删/裁剪会话后
  // 前端仍看到旧卡)。幂等,与 finishSlot 里的清理重复调用无害。
  try { dropPendingForSession(sessionId); } catch {}
  try { cleanupCuAccessForSession(sessionId); } catch {}
  const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 5000;
  const targetSidKey = normalizeSessionKey(sessionId);
  const waits = [];
  let anyTimedOut = false;
  for (const [procId, slot] of activeProcesses) {
    const sameSid = targetSidKey
      ? (normalizeSessionKey(slot.sessionId) === targetSidKey || normalizeSessionKey(slot.presetSessionId) === targetSidKey)
      : (slot.sessionId === sessionId || slot.presetSessionId === sessionId);
    if (!sameSid || slot.exitCode !== null) continue;
    slot.closing = true;
    try { slot.input?.close(); } catch {}
    if (!slot.idle) { try { slot.abort?.abort(); } catch {} }
    waits.push(new Promise((resolve) => {
      const timer = setTimeout(() => {
        anyTimedOut = true;
        // 5s 超时兜底不能resolve了之:赖死 slot 残留 activeProcesses,后续再 trim/delete
        // 同会话会重等 5s,残余进程还可能继续写 jsonl。补一次 abort 并强制 finishSlot
        // 收尾(清 waiters/删定时器/60s 后移出表);pumpEnded 幂等,真泵随后自然结束时
        // 对 finishSlot 的二次调用自动 no-op,不双发 done。
        try { slot.abort?.abort(); } catch {}
        if (forceFinishOnTimeout) {
          finishSlot(slot, procId);
        }
        resolve();
      }, waitMs);
      timer.unref?.();
      (slot.closeWaiters ??= []).push(() => { clearTimeout(timer); resolve(); });
    }));
  }
  return Promise.all(waits).then(() => ({ timedOut: anyTimedOut }));
}

// r228(方案 1.7、接口 3.2.5):本会话各进程起的命令行进程号。删会话时在关进程之前记下:closePersistentForSession 只等到消息泵收尾,
// 命令行进程随后还会再活一会儿、进程登记也还在,删原生备份之前要等它们真正退出。
export function sessionCliPids(sessionId, procs = activeProcesses) {
  const targetSidKey = normalizeSessionKey(sessionId);
  if (!targetSidKey) return [];
  const pids = [];
  for (const s of procs.values()) {
    const matchesSid = normalizeSessionKey(s?.sessionId) === targetSidKey
      || normalizeSessionKey(s?.presetSessionId) === targetSidKey;
    if (matchesSid && Number.isSafeInteger(s.cliPid) && s.cliPid > 0) {
      pids.push(s.cliPid);
    }
  }
  return pids;
}

/** r366 R2-重要 2: 按内部 procId 查询对应活跃槽的真实 OS cliPid，供冷启超时回滚精确强杀进程树。 */
export function procCliPid(procId, procs = activeProcesses) {
  if (!procId) return null;
  const s = procs.get(procId);
  return s && Number.isSafeInteger(s.cliPid) && s.cliPid > 0 ? s.cliPid : null;
}

// r228(方案 1.2):经本会话常驻进程的控制通道调用开发包 rewindFiles(整轮文件还原)。结果形态见 services/native-file-rewind.js。
// - 本会话没有存活、可用(输入没关、不在关闭)且带 rewindFiles 的进程 → null:调用方改起续接进程。
// - 预演只读,回合在跑也可以经控制通道做。真还原:本会话有任何存活进程不空闲 → { ok:false, kind:'running' },不发请求(命令行不拦
//   回合中途的真还原、会当场改文件,E6run;也不能改起续接进程,那样同样是在回合中途改文件)。
// - 限时 timeoutMs(10 秒;实测 1–5 ms,E11b)。超时或调用方中止:控制请求可能仍在命令行里执行,先 closePersistentForSession 关掉
//   本会话进程并等它退出,再返回失败(调用方随后才放会话锁)。procs / closeSession 只供单测注入。
export const LIVE_REWIND_TIMEOUT_MS = 10 * 1000;
export async function rewindFilesOnLiveSlot(sessionId, messageUuid, { dryRun, signal = null, timeoutMs = LIVE_REWIND_TIMEOUT_MS, procs = activeProcesses, closeSession = closePersistentForSession } = {}) {
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) throw new TypeError('rewindFilesOnLiveSlot:sessionId 不合格');
  if (!isRefId(messageUuid)) throw new TypeError('rewindFilesOnLiveSlot:messageUuid 不合格');
  if (typeof dryRun !== 'boolean') throw new TypeError('rewindFilesOnLiveSlot:dryRun 必须是布尔值');
  const alive = [...procs.values()].filter((s) => s && s.sessionId === sessionId && s.exitCode === null);
  if (!dryRun && alive.some((s) => !s.idle)) return { ok: false, kind: 'running' };
  const usable = (s) => slotUsable(s) && typeof s.query?.rewindFiles === 'function';
  const slot = alive.find((s) => s.idle && usable(s)) || (dryRun ? alive.find(usable) : undefined);
  if (!slot) return null;
  if (signal?.aborted) return rewindFailure('aborted');
  let timer = null;
  let onAbort = null;
  const stop = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    onAbort = () => resolve('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  let request;
  try { request = Promise.resolve(slot.query.rewindFiles(messageUuid, { dryRun })); } catch (err) { request = Promise.reject(err); }
  request.catch(() => {}); // 被超时 / 中止抢先时,之后的拒绝不成为未处理的拒绝
  const v = await Promise.race([request.then((value) => ({ value }), (err) => ({ err })), stop.then((why) => ({ why }))]);
  clearTimeout(timer);
  signal?.removeEventListener('abort', onAbort);
  if ('value' in v) return { ok: true, result: normalizeRewindResult(v.value) };
  if (v.why) {
    await closeSession(sessionId);
    return rewindFailure(v.why, { partial: !dryRun, timeoutMs });
  }
  return outcomeOfRejection(v.err, dryRun);
}

// 关掉所有常驻/在跑的 claude 进程,返回关掉的数量。用途:Windows 上更新 claude 前必须先释放
// claude.exe —— 运行中的 claude 会锁住该文件,npm/claude upgrade 覆盖时报 "could not write ...claude.exe"
// (用户实报)。SDK 进程靠 close input + abort 退出(几百 ms 内),之后 npm 才能覆盖。
// 停止语义:同上,直接 abort 天然 hard(更新 claude 必须释放 claude.exe,全杀是刻意的)。
export function closeAllPersistentProcesses() {
  let n = 0;
  for (const slot of activeProcesses.values()) {
    if (slot.exitCode !== null) continue;
    slot.closing = true;
    try { slot.input?.close(); } catch {}
    try { slot.abort?.abort(); } catch {}
    n++;
  }
  return n;
}

// 用户在 MCP 面板手动禁用的单个工具 → SDK disallowedTools(`mcp__<server>__<tool>`),模型
// 【根本看不到】被禁工具(不是权限拦截)。解决 paper-search 这类 server 暴露十几个工具、模型
// 乱选 crossref 的噪音。同步读小 JSON(同 mcp-autoapprove 读法);不 import mcp.js 避免循环依赖
// (mcp→agents→chat)。存储由 GET/PUT /api/mcp/:name/tools 维护。
function buildDisallowedMcpTools() {
  try {
    const map = JSON.parse(readFileSync(pathJoin(homedir(), '.claude', 'gui', 'disabled-mcp-tools.json'), 'utf8'));
    const out = [];
    for (const [server, tools] of Object.entries(map || {})) {
      for (const t of (Array.isArray(tools) ? tools : [])) if (t) out.push(`mcp__${server}__${t}`);
    }
    return out;
  } catch { return []; }
}

// CQ:追加(而非替换)规划模式行为引导——修第 10/11 项并强化第 6 项。不用 SDK 的
// planModeInstructions(它会整段替换默认计划工作流 body,丢失原生规划逻辑),改成 append
// 叠加在 claude_code preset 上,additive、低风险:① 提问走 AskUserQuestion 工具而非写进
// 计划正文(第10);② 计划批准后用 TaskCreate 拆任务清单跟踪(第11);③ 被要求"修改"时
// 修订后再次 ExitPlanMode 重新提交、不要直接开始执行(第6,与 deny 文案双保险)。
const PLAN_GUIDE = '【规划模式补充指引 —— 仅与规划(plan)工作流及其后续执行回合相关,无关回合忽略本段】1) 若需要向用户提问以澄清需求,必须调用 AskUserQuestion 工具,不要把问题直接写进 ExitPlanMode 的计划正文里。2) 计划被用户批准、进入执行后,请用 TaskCreate 把计划拆成任务清单并逐项更新状态,让用户能看到进度。3) 若用户对计划反馈"需要修改",请据此修订计划后【再次调用 ExitPlanMode】重新提交、等待确认,不要直接开始执行。';

// 引导【无条件】进系统提示,不再按 permissionMode 分支——两点收益,一点代价:
//  ① 前缀缓存:系统提示是整个前缀的最前段,按模式分两种写法 = 账号级前缀缓存劈成两桶
//     (DeepSeek pro 未命中价是命中的 120 倍)。恒定写法让所有会话共享同一前缀。
//  ② 顺带修一个真 bug:引导只在 spawn 时定型,POST /chat/permission-mode 中途热切进
//     plan 的回合此前【根本没有】引导。恒定注入后热切回合也有。
// 代价:非规划回合的系统提示也带这段。故文案首句写死适用条件让模型自行门控;三条正文
// 逐字未动,规划模式下的语义与改动前完全一致。首句门控条件写的是「规划工作流及其后续
// 执行回合」而非「plan 模式」:第2条(批准后用 TaskCreate 拆清单)本就发生在计划批准、
// 退出 plan 模式【之后】的执行回合,写成"仅 plan 模式适用"会让模型把它一并忽略。
// (曾评估"改注入用户消息"以避免这点代价:与 CLI 的斜杠命令解析冲突——前置会让 `/xxx`
//  不再以 `/` 开头认不出命令,后置会被卷进 <command-args> 传给 skill 当参数,故放弃。)
export function composeAppendSystemPrompt(appendSystemPrompt) {
  const userAppend = (typeof appendSystemPrompt === 'string') ? appendSystemPrompt.trim() : '';
  return userAppend ? `${userAppend}\n\n${PLAN_GUIDE}` : PLAN_GUIDE;
}

// r66:genui 教学段拼进系统提示 append。**只服务 GUI 会话** —— 唯一调用点是
// POST /chat 的 spawn 块;bots 自己起 worker(bots.local.js/spawn-worker.sh)不经这里,
// Telegram/微信渲染不了围栏,天然拿不到这段。
//
// 门控:genui===false(前端渲染开关关掉)才不注入;缺省/未传一律注入(开关默认开,
// 老客户端不传该字段时行为 = 开)。开关同时进 chatCompatKey,否则翻完开关会复用
// 挂着旧系统提示的常驻进程,开关成摆设。
//
// 拼在 8000 截断【之后】是刻意的:那道截断防的是用户写的超长 appendSystemPrompt,
// 而这段是我们自己的定长常量(~2.9KB)。被超长用户 append 挤成半句 = 教了一半语法,
// 比完全不教更糟。
export function composeGenuiAppend(appendText, genui) { // export 仅为可单测
  const base = (typeof appendText === 'string' ? appendText : '').slice(0, 8000);
  if (genui === false) return base;
  return base ? `${base}\n\n${GENUI_SECTION_TEXT}` : GENUI_SECTION_TEXT;
}

// ── R13 turn 身份、幂等与运行账本(INTERFACE「会话流与子代理」)────────────────────
// canonical turn = (鉴权主体, serverEpoch, clientTurnId)。本服务只有两档主体:本机
// (回环免密)与持令牌的外部客户端 —— 没有多账号体系,主体键就取这两档。
// 记录只在内存:serverEpoch 随进程重启变化,新实例对旧 epoch 一律 409 TURN_SERVER_CHANGED,
// 不存在"跨重启继承记录"的语义(界面先恢复历史再让用户决定新发送)。
const CLIENT_TURN_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CHAT_CREATED_AT_WINDOW_MS = 24 * 60 * 60 * 1000; // createdAt 必须落在当前 24h 窗口内
const TURN_RECORD_TTL_MS = 24 * 60 * 60 * 1000;        // 已结束 turn 的记录保留 24h
const TURN_RECORD_MAX = 512;                           // 总记录上限(绝不驱逐活跃 turn)
const TURN_SETTLE_WAIT_MS = 15000;                     // 等停止落地的上限(超时 504)
const CHAT_START_TIMEOUT_MS = 15000;                   // 等 CLI 初始化的上限(超时 504 CHAT_START_TIMEOUT)
const EVENT_LOG_MAX = MAX_EARLY_LINES;                 // 事件环形窗,与既有缓冲同口径(5000)
const TURN_TERMINAL = new Set(['completed', 'failed', 'stopped']);

// 鉴权主体键:同 id 的幂等域按它隔离(别的主体撞不进我的回合)。
export function turnPrincipal(req) { return isLocalReq(req) ? 'local' : 'token'; }

const turnRecords = new Map(); // `${principal}\0${clientTurnId}` → record
const turnByPid = new Map();   // pid → 该 pid 上最近一回合的 record(停止按 pid 定位)
const turnLocks = new Map();   // 同 key → { tail, depth }:同 id 并发请求串行化

// 输入闸门(纯函数:只判定,零副作用)。任一不通过都不许启动 CLI、不许回 pid。
// code 取 INTERFACE 的稳定短码;error 是可读短句、≤300 字符、不含堆栈与请求正文。
export function validateChatTurnInput(body) {
  const b = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
  const hasAutoContinueTicket = typeof b.autoContinueDenialId === 'string' && b.autoContinueDenialId.trim().length > 0;
  if (!hasAutoContinueTicket && (typeof b.prompt !== 'string' || !b.prompt.trim())) {
    return { ok: false, status: 400, code: 'CHAT_INVALID_INPUT', error: 'prompt 必须是非空字符串' };
  }
  if (b.clientTurnId !== undefined && b.clientTurnId !== null && !CLIENT_TURN_RE.test(String(b.clientTurnId))) {
    return { ok: false, status: 400, code: 'CHAT_INVALID_INPUT', error: 'clientTurnId 必须是 1–64 位字母/数字/_/-' };
  }
  // r216:页面给这条消息起的编号(命令行用它作提问行编号,回滚按它定位)。给了(含空字符串、非字符串)就必须是小写第 4 版 UUID。
  if (isGiven(b.messageUuid) && !isMessageUuid(b.messageUuid)) {
    return { ok: false, status: 400, code: 'CHAT_INVALID_INPUT', error: MESSAGE_UUID_FORMAT_ERROR };
  }
  if (typeof b.cwd !== 'string' || !b.cwd) {
    return { ok: false, status: 400, code: 'CHAT_INVALID_CWD', error: 'cwd 缺失或不是字符串' };
  }
  if (b.serverEpoch !== undefined && b.serverEpoch !== null && b.serverEpoch !== SERVER_EPOCH) {
    return { ok: false, status: 409, code: 'TURN_SERVER_CHANGED', error: '该请求属于上一个服务实例，未自动重发' };
  }
  if (b.createdAt !== undefined && b.createdAt !== null) {
    const t = typeof b.createdAt === 'number' ? b.createdAt : Date.parse(String(b.createdAt));
    if (!Number.isFinite(t)) {
      return { ok: false, status: 400, code: 'CHAT_INVALID_INPUT', error: 'createdAt 不是可解析的时刻' };
    }
    if (t > Date.now()) {
      return { ok: false, status: 400, code: 'CHAT_INVALID_INPUT', error: 'createdAt 是未来时刻' };
    }
    if (Date.now() - t > CHAT_CREATED_AT_WINDOW_MS) {
      return { ok: false, status: 409, code: 'TURN_EXPIRED', error: '该回合已超出 24 小时有效期，未当作新回合发送' };
    }
  }
  return { ok: true };
}

// 规范化载荷指纹:有效 prompt/cwd/model 及全部发送设置。刻意【不含】sessionId/draftId ——
// draft 绑定真实 sid 前后是同一个 canonical turn(INTERFACE 明写),把迁移算进指纹会把
// 正常绑定判成 TURN_CONFLICT。键值先归一(undefined/null 折成 null、addDirs 排序),
// 否则同一组设置换个写法就被当成异参。
export function chatTurnFingerprint(body, { prompt, cwd, model }) {
  const b = body || {};
  const dirs = Array.isArray(b.addDirs)
    ? b.addDirs.filter((d) => typeof d === 'string' && isAbsolute(d)).sort()
    : [];
  const budget = Number(b.maxBudgetUsd);
  const hasAutoContinue = typeof b.autoContinueDenialId === 'string' && b.autoContinueDenialId.trim().length > 0;
  return JSON.stringify([
    prompt, cwd, model,
    b.effort ?? null,
    dirs,
    (b.permissionMode && VALID_PERMISSION_MODES.has(b.permissionMode)) ? b.permissionMode : 'default',
    !!b.globalRead,
    hasAutoContinue ? null : (b.appendSystemPrompt ?? null),
    b.agent ?? null,
    b.promptSuggestions ?? null,
    b.keepAlive !== false,
    Number.isFinite(budget) && budget > 0 ? budget : null,
    b.genui ?? null,
  ]);
}

export function pruneTurnRecords(now = Date.now()) {
  for (const [key, rec] of turnRecords) {
    if (rec.settledAt && now - rec.settledAt > TURN_RECORD_TTL_MS) {
      turnRecords.delete(key);
      if (rec.pid && turnByPid.get(rec.pid) === rec) turnByPid.delete(rec.pid);
    }
  }
}

// 满额:先驱逐结束最早的已结束记录 —— 它们只为幂等重放保留,驱逐代价是极端情况下同 id 重发会
// 重跑一次;不驱逐就是 24h 内发满 512 条后每次发送都 503,锁死到最老记录满 24h。
// 活跃记录一条都不驱逐(驱逐活跃 = 幂等失效 + 停止找不到身份)。仍是存活进程【当前回合】的已结束
// 记录也按活跃算:主 agent 续跑时 reviveSlotTurn 会把它翻回 running,带身份的停止要靠 turnByPid 找到它。
// ponytail: 满额时 O(512) 线性扫;全部记录都活跃(含 512 个存活进程各占一条)才拒绝。
function evictOldestSettledTurn() {
  let victim = null;
  for (const rec of turnRecords.values()) {
    if (!rec.settledAt) continue;
    if (rec.pid && turnByPid.get(rec.pid) === rec && activeProcesses.has(rec.pid)) continue;
    if (!victim || rec.settledAt < victim.settledAt) victim = rec;
  }
  if (!victim) return false;
  turnRecords.delete(victim.key);
  if (victim.pid && turnByPid.get(victim.pid) === victim) turnByPid.delete(victim.pid);
  return true;
}

export function openTurnRecord({ key, principal, clientTurnId, fingerprint }) {
  pruneTurnRecords();
  if (turnRecords.size >= TURN_RECORD_MAX && !evictOldestSettledTurn()) return null;
  const record = {
    key, principal, clientTurnId, fingerprint,
    serverEpoch: SERVER_EPOCH,
    createdAt: Date.now(),
    pid: null, runId: null, model: null,
    owner: null, sessionId: null, draftId: null, turnEpoch: null,
    status: 'pending', stopRequested: false, settledAt: null, waiters: [],
  };
  turnRecords.set(key, record);
  return record;
}

export function findTurnRecord(principal, clientTurnId) {
  if (!clientTurnId) return null;
  return turnRecords.get(`${principal}|${clientTurnId}`) || null;
}

// 起 run 失败(进程没起来):把记录整个撤掉 —— 该 turn 从未送达,允许同 id 重试重新开始。
function dropTurnRecord(record) {
  if (!record) return;
  turnRecords.delete(record.key);
  if (record.pid && turnByPid.get(record.pid) === record) turnByPid.delete(record.pid);
  record.pid = null;
  settleTurnRecord(record, 'failed');
}

// 记录与 slot 绑定:自此 record 就是"这个 pid 上这一回合"的权威身份。
function bindTurnRecord(record, pid, slot) {
  record.pid = pid;
  record.runId = pid;
  record.model = slot.model;
  record.turnEpoch = slot.turnEpoch | 0;
  record.status = 'running';
  record.owner = slot.sessionId || slot.draftId || null;
  record.sessionId = slot.sessionId || null;
  record.draftId = slot.draftId || null;
  slot.turnRecord = record;
  turnByPid.set(pid, record);
}

// draft 起头、init 才拿到真实 sid:同一 canonical turn 只是换了 owner 写法,幂等域不动
// (record.key 只看 clientTurnId),但此后带真实 sid 的停止要能对上号。
function adoptTurnSession(slot, sessionId) {
  const rec = slot?.turnRecord;
  if (!rec || rec.sessionId || !sessionId) return;
  rec.sessionId = sessionId;
  rec.owner = sessionId;
}

// 终态只写一次;唤醒所有等停的调用方(等停 = 停止入口在等运行落地后报真实终态)。
export function settleTurnRecord(record, status) {
  if (!record || record.settledAt) return record;
  record.status = TURN_TERMINAL.has(status) ? status : 'completed';
  record.settledAt = Date.now();
  for (const w of record.waiters.splice(0)) { try { w(); } catch {} }
  return record;
}

// 回合收尾/进程收尾的统一入口:只对"本 slot 当前那一回合"生效。已请求停止的回合,无论
// 因 interrupt 结束还是自然结束,对调用方的语义都是"被停掉的"。
function settleSlotTurn(slot, fallback = 'completed') {
  if (slot) {
    // r151q 第 9 项 (a):回合收尾就清"本回合是跨会话自动处理"(先清再报结束通知)。不放进 notifyTurnEnd:回合结束通知每回合
    // 只报一次,主 agent 复活续跑(标记按 turnSource 写回)那段的收尾不再报,放在那里就清不掉了。
    // (c):跨会话回合里有用户消息被 409 过(userWaitedDuringTurn,含"用户在等"已在长回合里过期的)→ 从此刻重新计 60 秒。
    // 赶在回合结束通知之前(跨会话调度据此投下一条),下一条跨会话消息才不会抢在那条用户消息前面。
    const renewUserWaiting = !!slot.internalTurn && !!slot.userWaitedDuringTurn;
    slot.internalTurn = false;
    slot.userWaitedDuringTurn = false;
    // 本回合已收尾(开回合时清):此后主 agent 再出顶层内容 = 续跑的还是这一回合,消息泵据此按 turnSource 写回上面两项。
    // 不看是否空闲 —— 不保活(keepAlive=false)时收尾只关输入、槽不转空闲,续跑走不到复活分支。
    slot.turnSettled = true;
    if (renewUserWaiting) noteUserWaiting(slot.sessionId);
    try {
      notifyTurnEnd(slot, slot.runId); // r151b:回合结束通知(没挂接 = 跳过;回合收尾与进程收尾都经过这里)
    } finally {
      // r300: 无论正常收尾还是异常路径，回合结束后立即复位 headless，防止人工接管同一会话时被污染
      slot.headless = false;
      slot.headlessDenyCount = 0;
      slot.internalGuard = null;
    }
  }
  const rec = slot?.turnRecord;
  if (!rec || rec.settledAt) return;
  settleTurnRecord(rec, rec.stopRequested ? 'stopped' : fallback);
}

// 主 agent 续跑(4s 去抖把回合提前转 idle,随后又被复活)期间回合没结束:把已结算的记录
// 翻回活跃,否则停止入口会拿"completed"打发掉一个正在跑的回合。
// 只认槽上当前这一回合的记录(世代对得上):跨会话回合复用进程时没有自己的记录,turnRecord 还是上一条用户回合的,那一回合早已结束。
function reviveSlotTurn(slot) {
  const rec = slot?.turnRecord;
  if (!rec || !rec.settledAt || rec.stopRequested || (rec.turnEpoch | 0) !== (slot.turnEpoch | 0)) return;
  rec.settledAt = null;
  rec.status = 'running';
}

// 对外可见的运行状态:已结算 = 真实终态;否则看这一回合是否还是该 slot 的当前回合
// (pid 被下一回合复用 = 这一回合已经过去了)。
export function turnLiveStatus(record, slot) {
  if (!record) return null;
  if (record.settledAt) return record.status;
  if (!slot || (slot.turnEpoch | 0) !== (record.turnEpoch | 0)) return record.status;
  return record.stopRequested ? 'stopping' : 'running';
}

// ── R13:POST /api/chat 的初始化超时(合同「初始化15秒超时504 CHAT_START_TIMEOUT」)──────
// 落点判断:合同把这一条写成 POST 的响应(504 + "响应包含 runId/是否已送达状态"),而本服务
// 是"先回 pid 再走 SSE"的形态 —— SSE 没有 HTTP 状态可回,所以在【回响应之前】等进程开口
// (第一条事件,通常就是 system/init),而不是把判据搬到流上:
//   · 等到了 = 正常 200(delivered:true);
//   · 15 秒没等到 = 504 + delivered:'unknown' + pid/runId。进程未必死,客户端据此【查询/稍后
//     重连】,不许据超时重发(同 clientTurnId 重发会命中同一条 canonical turn)。
// 同一判据对 SSE 观察者同样可见:到点给在线客户发一条带 code 的错误事件(走 deliverLine,
// 因此同样盖章、同样进缓冲/环形窗,重连也看得到),但【不关流】—— 进程可能随后才活过来,
// 后续正文照常到达,不假称已结束。
// 复用已有进程的回合不走这套:那个进程早就初始化过,消息是推进活进程的。
export function armTurnStartup(slot, timeoutMs = CHAT_START_TIMEOUT_MS) {
  if (slot.startupTimer) { clearTimeout(slot.startupTimer); slot.startupTimer = null; }
  slot.turnSawLine = false;
  slot.startTimedOut = false;
  slot.startupTimer = setTimeout(() => {
    slot.startupTimer = null;
    if (slot.turnSawLine) return; // 已经开口:迟到的定时器 no-op
    slot.startTimedOut = true;
    if (slot.turnRecord) slot.turnRecord.startTimedOut = true;
    deliverLine(slot, JSON.stringify({
      type: 'error', code: 'CHAT_START_TIMEOUT', delivered: 'unknown',
      error: '会话进程 15 秒内未完成初始化；内容可能稍后到达，请勿据此重发',
    }));
    wakeTurnStarters(slot, false);
  }, timeoutMs);
  slot.startupTimer.unref?.();
}

// 进程开口(本回合第一条事件)= 初始化完成:撤掉超时表并放行等着的 POST。
export function noteTurnFirstLine(slot) {
  if (slot.turnSawLine) return;
  slot.turnSawLine = true;
  if (slot.startupTimer) { clearTimeout(slot.startupTimer); slot.startupTimer = null; }
  wakeTurnStarters(slot, true);
}

function wakeTurnStarters(slot, ok) {
  for (const w of (slot.startWaiters || []).splice(0)) { try { w(ok); } catch {} }
}

// POST 侧等初始化:已开口 → true;已超时 → false;否则挂起(由上面两条路径唤醒)。多挂一个
// 兜底定时器:万一超时表没被武装(调用点改动),也不让响应永远悬着。
export function waitTurnStartup(slot, timeoutMs = CHAT_START_TIMEOUT_MS) {
  if (slot.turnSawLine) return Promise.resolve(true);
  if (slot.startTimedOut) return Promise.resolve(false);
  const effectiveMs = typeof slot.startupRemainingMs === 'number'
    ? slot.startupRemainingMs
    : (typeof slot.startupDeadline === 'number' ? Math.max(100, slot.startupDeadline - Date.now()) : timeoutMs);
  return new Promise((resolve) => {
    const waiter = (ok) => { clearTimeout(timer); resolve(ok !== false); };
    const timer = setTimeout(() => {
      const i = slot.startWaiters.indexOf(waiter);
      if (i >= 0) slot.startWaiters.splice(i, 1);
      resolve(false);
    }, effectiveMs + 1000);
    slot.startWaiters.push(waiter);
  });
}

// 批次8-项13:进程在首条事件前就退出时的真实原因 = 泵 catch 投递的 error 行(SDK 报的退出码)
// + 最后几行 stderr。取 earlyLines:POST 回响应前客户端还拿不到 pid、无人 attach,这些行都在缓冲里;
// 若已有观察者 attach,它在流上已看到原文,这里退回通用说明。
function startFailureReason(slot) {
  const errors = [];
  const stderr = [];
  for (const line of slot.earlyLines || []) {
    if (!line.includes('"type":"error"') && !line.includes('"type":"stderr"')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'error' && ev.error) errors.push(String(ev.error));
      else if (ev.type === 'stderr' && ev.text) stderr.push(String(ev.text));
    } catch { /* 非 JSON 行不算 */ }
  }
  const err = errors.slice(-1);
  // SDK 的退出报错常已内嵌 stderr 原文("… stderr: <原文>"),同一段别再拼一遍
  const parts = [...err, ...stderr.slice(-3).filter((t) => !err.some((e) => e.includes(t)))];
  return parts.length ? parts.join(' | ').slice(0, 400) : '进程在初始化完成前已退出(没有留下错误输出)';
}

// 命中既有 canonical turn 的回执:同一个 pid、不重复投递,附送达状态供响应丢失后对账。
function turnHitResponse(record) {
  const slot = record.pid ? activeProcesses.get(record.pid) : null;
  return {
    ok: true,
    pid: record.pid,
    runId: record.runId || record.pid,
    model: record.model,
    clientTurnId: record.clientTurnId,
    duplicated: true,
    // 首次已把 prompt 交给该运行;但若那次初始化超时过(504),送达仍是未确认的,照实回。
    delivered: record.startTimedOut ? 'unknown' : true,
    status: turnLiveStatus(record, slot),
    ...(record.permissionModeDowngraded ? { permissionModeDowngraded: record.permissionModeDowngraded } : {}),
  };
}

// 等该回合落地(停止入口用):settled 立即返回 true,超时返回 false(调用方据此报
// stopping + 504,而不是假称已停)。
function waitTurnSettled(record, timeoutMs) {
  if (!record || record.settledAt) return Promise.resolve(true);
  return new Promise((resolve) => {
    const waiter = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => {
      const i = record.waiters.indexOf(waiter);
      if (i >= 0) record.waiters.splice(i, 1);
      resolve(false);
    }, timeoutMs);
    record.waiters.push(waiter);
  });
}

// 同 (主体, clientTurnId) 的并发请求串行化:两根同参请求必须落成同一个 run(合并),
// 不能各自跑一遍复用/冷启扫描、各起一个进程。
export async function withTurnLock(key, fn) {
  const entry = turnLocks.get(key) || { tail: Promise.resolve(), depth: 0 };
  entry.depth += 1;
  turnLocks.set(key, entry);
  const prev = entry.tail;
  let release = null;
  entry.tail = prev.then(() => new Promise((r) => { release = r; }));
  await prev.catch(() => {});
  try { return await fn(); } finally {
    if (release) release();
    entry.depth -= 1;
    if (entry.depth <= 0 && turnLocks.get(key) === entry) turnLocks.delete(key);
  }
}

// r228(方案 1.2a、R15):发送只锁「把消息交给命令行」这一步。持锁的放锁函数按请求对象记在这张表里:不往请求对象上加属性
// (内部回合的请求是白名单 Proxy,名单外的属性一读写就抛错)。
const sendOpReleases = new WeakMap();
/**
 * 按会话记录路径进会话锁(种类 send:只排队、不复查),拿到后一直持有,直到 releaseSendOpLock(req)。
 * → null(拿到锁;算不出会话记录路径时不加锁、记一行)| 锁给的 { ok:false, status:503, code:'SESSION_OP_BUSY', error }(排队超时)。
 */
async function holdSendOpLock(req, sessionId, cwd) {
  let file;
  try {
    file = await cliSessionFileOf(sessionId, cwd);
  } catch (e) {
    console.warn(`[session-op] 发送没有进会话锁:会话记录路径算不出 err=${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
    return null;
  }
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  return new Promise((resolve) => {
    withSessionOp(file, 'send', () => { sendOpReleases.set(req, release); resolve(null); return released; })
      .then((out) => { if (out && out.ok === false) resolve(out); }, (e) => {
        console.warn(`[session-op] 发送没有进会话锁 err=${String(e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
        resolve(null);
      });
  });
}
/** 放掉本请求持有的发送锁;没持有时什么都不做(可重复调用)。 */
function releaseSendOpLock(req) {
  const release = req ? sendOpReleases.get(req) : undefined;
  if (!release) return;
  sendOpReleases.delete(req);
  release();
}

// POST /api/chat 的路由包装(r151c 起抽成命名函数:HTTP 与 startInternalTurn 共用同一个包装)。
async function chatRoute(req, res) {
  if (!req?.[INTERNAL_TURN] && !checkChatScopeBody(req, res)) return;
  // 带 clientTurnId 的请求先过锁再进主流程(见 withTurnLock);不带 clientTurnId 的老请求
  // (GUI 现状 / bot)直接进,不吃任何新语义。
  const turnId = typeof req.body?.clientTurnId === 'string' && CLIENT_TURN_RE.test(req.body.clientTurnId)
    ? req.body.clientTurnId : null;
  try {
    // r151b:挂接了回合结束钩子时,本请求开始过、却在请求期间就被撤下的回合(进程没起来)补报一次结束。没挂接走下面原路。
    if (runtimeHooks.turnEnd) {
      try {
        return await (turnId ? withTurnLock(`${turnPrincipal(req)}|${turnId}`, () => handleChatPost(req, res)) : handleChatPost(req, res));
      } finally { settleTurnStartedByRequest(req); }
    }
    if (!turnId) return await handleChatPost(req, res);
    return await withTurnLock(`${turnPrincipal(req)}|${turnId}`, () => handleChatPost(req, res));
  } finally {
    // r151q 第 9 项:内部回合的冷启占位正常在槽登记时 / 各个拒绝出口撤掉;主流程中途抛错时在这里兜底,
    // 不让一条泄漏的占位把该会话的用户消息一直挡在 409 上。
    releaseInternalColdStart(req);
    // r228:发送锁在消息交出去时就放(冷启在起进程之后显式放);拒绝、复用成功、抛错等其余出口在这里放。
    releaseSendOpLock(req);
  }
}
router.post('/chat', chatRoute);

// ── r151c:服务端自己起回合的内部入口(跨会话自动处理用)─────────────────────────────────────────────
// 不经 HTTP:造一对适配对象,调与 POST /api/chat 同一个路由包装(输入闸门、工作目录检查、入口钩子、复用 / 冷启、回合通知
// 全部同一条路)。internal 挂在 req 的模块私有 Symbol 上 —— HTTP 请求在结构上带不了它(入口钩子 ctx.internal 恒为 null)。
// 适配对象是白名单 Proxy:主流程将来若读了名单外的属性,这里立即抛错(而不是静默拿到 undefined 走错分支)。
const INTERNAL_TURN = Symbol('cgui-internal-turn');
const INTERNAL_REQ_KEYS = new Set(['body', 'headers', 'socket', 'query', INTERNAL_TURN]);
const INTERNAL_RES_KEYS = new Set(['statusCode', 'status', 'json']);
function strictAdapter(target, allowed, label) {
  const check = (prop) => {
    if (!allowed.has(prop)) throw new TypeError(`内部回合的 ${label} 适配对象不提供 ${String(prop)}`);
  };
  return new Proxy(target, {
    get(t, prop, receiver) {
      // async 函数 return res 时 Promise 解析会探测 then:按"没有"答,不算越界
      if (prop === 'then') return undefined;
      check(prop);
      return Reflect.get(t, prop, receiver);
    },
    set(t, prop, value, receiver) { check(prop); return Reflect.set(t, prop, value, receiver); },
    has(t, prop) { check(prop); return Reflect.has(t, prop); },
    deleteProperty(t, prop) { check(prop); return Reflect.deleteProperty(t, prop); },
    defineProperty(t, prop, desc) { check(prop); return Reflect.defineProperty(t, prop, desc); },
  });
}
/** 造一对内部回合的适配对象(export 仅为可单测)。sent() → 第一次应答 { status, body },还没应答为 null。 */
export function makeInternalTurnAdapters(body, internal) {
  let sent = null;
  const req = strictAdapter({ body, headers: {}, socket: { remoteAddress: '127.0.0.1' }, query: {}, [INTERNAL_TURN]: internal }, INTERNAL_REQ_KEYS, 'req');
  const res = strictAdapter({
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(payload) { if (!sent) sent = { status: this.statusCode, body: payload }; return this; },
  }, INTERNAL_RES_KEYS, 'res');
  return { req, res, sent: () => sent };
}
/**
 * 服务端内部起一个回合 → Promise<{ status, body }>(与同一请求体经 HTTP POST /api/chat 得到的应答相同)。
 * internal:非 null 的对象,原样交给入口钩子(ctx.internal)。与 HTTP 的唯一行为差别:同会话有正在跑的回合时立即回
 * 409 CHAT_SESSION_BUSY,不等待、不中止它(自动处理永远不打断用户的回合)。主流程抛错 → 本 Promise 拒绝;主流程没应答 → 抛错。
 */
export async function startInternalTurn(body, internal) {
  if (!internal || typeof internal !== 'object') throw new TypeError('startInternalTurn:internal 必须是对象');
  const { req, res, sent } = makeInternalTurnAdapters(body, internal);
  await chatRoute(req, res);
  const out = sent();
  if (!out) throw new Error('内部回合没有应答');
  return out;
}

// r145 F4:SDK 泵的 catch 用它判"本 slot 是不是被主动中止的"(停止 / 关闭 / 看门狗拆进程都走 slot.abort.abort())。
// 是 → 不发 error 行,否则流里多一条 "Claude Code process aborted by user",前端当成报错。
// SDK 0.3.273 的 AbortError 实例 name === 'Error'(类名被压缩,已实测),只按 name 判必漏:以本 slot 自己的
// abort 信号为准,再认 SDK 导出的 AbortError 类;name === 'AbortError' 留给标准 DOM / fetch 的中止异常。
export function isSelfAbortError(err, signal) {
  if (signal?.aborted) return true;
  if (err instanceof AbortError) return true;
  return err?.name === 'AbortError';
}

// r225:GUI 六档原样传给命令行(接受编辑 / 不打扰 / 放任改用原生档位,放行、询问、拒绝由命令行按自己的规则判;CC-GUI 要保住的
// 删除确认、MCP 自动执行名单、提权守卫放进执行前检查 makePreToolUseHook)。认不出的值落 default(VALID_PERMISSION_MODES 之外的不会到这里)。
// 单一定义:spawn、切档热切、r151g 消息档位覆盖三处共用,别各写一套。
const sdkModeForGuiMode = (guiMode) => (VALID_PERMISSION_MODES.has(guiMode) ? guiMode : 'default');

// r193:交给命令行之前,把附件段里上传目录内的图片读成图片块(server/utils/image-attach-inline.js)。
// 分两步,让不读图的消息不多出任何等待(调用处只在 plan.read 为真时才 await 读图,否则直接用 plan):
//   planTurnContent —— 同步判断要不要读图。顺序:不是斜杠命令且附件段里有图片候选(都不成立时连偏好文件都不读)
//     → CGUI_IMAGE_INLINE=0 / 设置开关 / 模型能不能看图(imageInlineAllowed)。不读图 → 原字符串、没有 imageAttach;
//   readTurnImages —— 真正读图组装;出错退回原字符串。
// 结果 { content, imageAttachFields }:content 只用于写进命令行标准输入;imageAttachFields 展开进成功应答
// (没有 imageAttach 时是 {},应答与改动前相同)。日志只记错误标记,不带路径与图片数据。
// getModel 是函数:只有前面几层都通过、要查能不能看图时才求值。
export function planTurnContent(prompt, getModel, { envValue = process.env.CGUI_IMAGE_INLINE, readPref = readImageInlineSync, noVision = upstreamNoVision } = {}) {
  const text = String(prompt);
  const passthrough = { read: false, text, content: text, imageAttachFields: {} };
  try {
    if (!promptHasImageCandidates(text)) return passthrough;
    const allowed = imageInlineAllowed({ envValue, readPref, noVision: () => noVision(getModel()) });
    return allowed ? { read: true, text } : passthrough;
  } catch {
    console.warn(`[image-inline] 读图判断失败,按原文发送(${IMAGE_INLINE_ERROR})`);
    return passthrough;
  }
}

async function readTurnImages(text) {
  try {
    const out = await inlineImageAttachments(text);
    if (out.error) {
      console.warn(`[image-inline] 读图失败,按原文发送(${out.error})`);
      return { content: text, imageAttachFields: {} };
    }
    return {
      content: Array.isArray(out.content) ? out.content : text,
      imageAttachFields: out.imageAttach ? { imageAttach: out.imageAttach } : {},
    };
  } catch {
    console.warn(`[image-inline] 读图失败,按原文发送(${IMAGE_INLINE_ERROR})`);
    return { content: text, imageAttachFields: {} };
  }
}

// POST /api/chat 主流程(原 handler 原样下移;所有锁定行为的时序不变)。
async function handleChatPost(req, res) {
  const contCtx = { sessionId: null, state: null };
  try {
    return await handleChatPostInner(req, res, contCtx);
  } finally {
    if (contCtx.state && !contCtx.state.bound && contCtx.sessionId) {
      try { revokeAutoAllowByDenialId(contCtx.sessionId, contCtx.state.denialId); } catch {}
    }
  }
}

async function handleChatPostInner(req, res, contCtx) {
  // R13 输入闸门:非法输入一律 {ok:false,code,error} 且【不起任何 CLI、不回 pid】。
  const gate = validateChatTurnInput(req.body);
  if (!gate.ok) return res.status(gate.status).json({ ok: false, code: gate.code, error: gate.error });
  // r376: draftId 格式校验（同时带 sessionId 与 draftId 时忽略 draftId 的绑定逻辑，但非法 draftId 一律 400 INVALID_PROVIDER_BINDING）
  if (req.body?.draftId !== undefined && req.body?.draftId !== null) {
    if (!validateSessionBindingId(req.body.draftId)) {
      return res.status(400).json({ ok: false, code: 'INVALID_PROVIDER_BINDING', error: 'draftId 格式不合法' });
    }
  }
  const {
    prompt: rawPrompt, sessionId, cwd,
    model: requestedModel,
    effort, addDirs,
    permissionMode: requestedPermissionMode,
    globalRead,
    appendSystemPrompt,
    agent,
    promptSuggestions,
    keepAlive,
    maxBudgetUsd,
    genui,
  } = req.body;
  const effectiveDraftId = (!sessionId && typeof req.body?.draftId === 'string' && req.body.draftId)
    ? req.body.draftId
    : null;
  const bindingLockKey = sessionId
    ? `session:${sessionId}`
    : (effectiveDraftId ? `draft:${effectiveDraftId}` : null);
  let draftInFlightOwned = false;
  let coldStartHandle = null;
  let sessionRuntimeCtx = null;

  const releaseOwnedColdStart = () => {
    if (coldStartHandle) {
      const h = coldStartHandle;
      coldStartHandle = null;
      releaseColdStartBinding(h);
    }
  };
  const releaseOwnedDraftInFlight = () => {
    if (draftInFlightOwned && effectiveDraftId) {
      draftInFlightOwned = false;
      clearDraftInFlight(effectiveDraftId);
    }
  };

  // r376 (M2): 短临界区锁——仅包「解析会话绑定上下文 + 登记冷启/草稿占位」，绝不跨 prepareProcess 或子进程长运行持锁。
  const resolveAndReserveBinding = async () => {
    sessionRuntimeCtx = await resolveSessionRuntimeContext({
      sessionId: sessionId || null,
      draftId: effectiveDraftId,
      requestedModel: requestedModel || null,
    });
    if (sessionId) {
      coldStartHandle = acquireColdStartBinding(sessionId);
    } else if (effectiveDraftId) {
      markDraftInFlight(effectiveDraftId);
      draftInFlightOwned = true;
    }
  };
  try {
    if (bindingLockKey) {
      await withSessionBindingLock(bindingLockKey, resolveAndReserveBinding);
    } else {
      await resolveAndReserveBinding();
    }
  } catch (err) {
    releaseOwnedColdStart();
    releaseOwnedDraftInFlight();
    if (isSessionProviderError(err)) {
      return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
    }
    return res.status(500).json({ ok: false, code: 'SESSION_PROVIDER_RESOLVE_FAILED', error: '解析会话服务商配置失败' });
  }

  try {
    return await handleChatPostWithDraftGuard(req, res, contCtx, {
      rawPrompt, sessionId, cwd, requestedModel, effort, addDirs,
      requestedPermissionMode, globalRead, appendSystemPrompt, agent,
      promptSuggestions, keepAlive, maxBudgetUsd, genui, effectiveDraftId,
      sessionRuntimeCtx,
      releaseColdStartEarly: releaseOwnedColdStart,
      takeDraftInFlightOwnership: () => {
        if (!draftInFlightOwned || !effectiveDraftId) return null;
        draftInFlightOwned = false;
        return effectiveDraftId;
      },
    });
  } finally {
    releaseOwnedColdStart();
    releaseOwnedDraftInFlight();
  }
}

async function handleChatPostWithDraftGuard(req, res, contCtx, {
  rawPrompt, sessionId, cwd, requestedModel, effort, addDirs,
  requestedPermissionMode, globalRead, appendSystemPrompt, agent,
  promptSuggestions, keepAlive, maxBudgetUsd, genui, effectiveDraftId,
  sessionRuntimeCtx,
  releaseColdStartEarly,
  takeDraftInFlightOwnership,
}) {
  const prompt = typeof rawPrompt === 'string' ? rawPrompt : '';
  if (sessionId) {
    try { cancelSessionPredict(sessionId); } catch {}
  }
  const sessionIsOfficial = sessionRuntimeCtx.mode === 'session'
    ? sessionRuntimeCtx.isOfficial
    : settingsProviderIsOfficial();
  const sessionNoVision = sessionNoVisionChecker(sessionRuntimeCtx);
  const autoContinueDenialId = typeof req.body?.autoContinueDenialId === 'string' && req.body.autoContinueDenialId.trim()
    ? req.body.autoContinueDenialId.trim()
    : null;
  // r316: 受控续跑严格剥离客户端传入的 appendSystemPrompt（防经 human origin 注入任意系统提示词或破坏复用键）。
  const effectiveAppendSystemPrompt = autoContinueDenialId ? '' : appendSystemPrompt;
  // r216:上面的闸门已保证「给了就是合法编号」;不给为 null,交给命令行的消息对象与改动前相同。
  const messageUuid = isMessageUuid(req.body.messageUuid) ? req.body.messageUuid : null;
  // r151g 项2:记下这条请求进入时的"切档代数"(拿到 sessionId 之后、任何 await 之前)。入口钩子 / 换默认模型
  // 都要 await,这期间同一会话的切档可能完成 —— 之后的复用 / 冷启两处拿它比对,决定要不要改用那次切档
  // 之后界面所示的档位(见 applyModeGeneration)。
  const modeGenAtEntry = sessionModeGeneration(sessionId);
  // 花费上限(美元):>0 才生效。SDK 透传 CLI --max-budget-usd,进程累计花费达到
  // 上限时本轮停止并返回 result subtype=error_max_budget_usd(前端有专门提示)。
  const budgetUsd = Number(maxBudgetUsd);
  const budget = Number.isFinite(budgetUsd) && budgetUsd > 0 ? budgetUsd : null;
  // r151a/r376:服务端对 auto 的门控使用单包 sessionIsOfficial 判定
  const autoGate = requestedPermissionMode === 'auto'
    ? gateAutoPermissionMode('auto', { official: sessionIsOfficial, enabled: readThirdPartyAutoSync() })
    : { mode: requestedPermissionMode, downgraded: null };
  const permissionMode = autoGate.mode;
  let downgradeFields = autoGate.downgraded ? { permissionModeDowngraded: autoGate.downgraded } : {};

  // r345: 支线会话服务端权威查询：遇存储不可读立即 Fail-Closed 500，绝不放行绕过 noTools 与权限上限。
  let sideBranch = null;
  if (sessionId) {
    try {
      sideBranch = await getSideBranchAsync(sessionId);
    } catch {
      return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '支线元数据读取失败' });
    }
  }
  let effectiveNoTools = Boolean(sideBranch?.noTools === true || req.body?.noTools === true);
  if (sideBranch) {
    const initialMode = (permissionMode && VALID_PERMISSION_MODES.has(permissionMode)) ? permissionMode : 'default';
    const permCeiling = checkBranchPermissionCeiling(sideBranch, initialMode);
    if (!permCeiling.ok) {
      return res.status(permCeiling.status).json({ ok: false, code: permCeiling.code, error: permCeiling.error });
    }
  }

  const model = requestedModel
    || (sessionRuntimeCtx.mode === 'session' && sessionRuntimeCtx.model ? sessionRuntimeCtx.model : null)
    || await getDefaultModel();
  // DO NOT normalize cwd here. Claude CLI hashes the EXACT cwd string to
  // locate the session jsonl under ~/.claude/projects/<hash>/. Sessions
  // created with a malformed cwd (e.g. `/Users/foo/bar////`) live in
  // `-Users-foo-bar----` dirs. If we normalize cwd before spawning,
  // CLI computes a different hash and resume fails with "No conversation
  // found with session ID". The client sends the cwd that matches each
  // session's original storage; we trust it as-is for CLI spawn.
  // R13:cwd 由上面的闸门保证是非空字符串;缺 cwd 一律 400,不再默默回落到家目录
  // (服务器进程的 homedir() 会把会话写进一个用户没选过的项目)。
  const workingDir = cwd;

  // Validate the working dir exists and is a directory. A session whose project
  // folder was deleted or moved (e.g. a stale cwd like /Desktop/gui) otherwise
  // makes the CLI sit ~3min in an invalid dir before exiting 1 — surfacing in
  // the UI as a stuck "connecting" with no reply. Fail fast with a clear message.
  // 错误体按 R13 统一信封回,error 不夹带请求里的路径(≤300 字符、无主机路径细节)。
  // r243(用户 2026-12-16 定):Windows 上工作目录是网络共享形态(两个分隔符开头)的会话,发消息一律拒绝,在任何文件系统调用之前:
  // statSync、取真实路径与命令行都会连到路径里的主机并交出当前用户的网络凭据(会话可能是从别处拷来的);请改用映射盘符。
  if (isWindowsNetworkPath(workingDir)) {
    return res.status(400).json({ ok: false, code: 'CHAT_INVALID_CWD', error: PATH_GATE_MESSAGES.network });
  }
  const cwdStat = await statWithin(workingDir);
  if (cwdStat.timedOut || !cwdStat.stat?.isDirectory()) {
    return res.status(400).json({
      ok: false,
      code: 'CHAT_INVALID_CWD',
      error: '工作目录不存在或无法访问，请在左侧选择一个有效的工作区后重试。',
    });
  }

  // r249a:工作区未信任 → 403(在回合登记、建会话、写 .cgui-meta.json、起进程之前;被拒的 clientTurnId 没有登记,信任后可原样重发)。
  // r300 (F5): 仅当私有 Symbol INTERNAL_TURN 且 kind==='automation' && managedWorktree 时，若直接门禁未命中，再走 4 条件托管 Worktree 核验。
  // r333: 统一受管 Worktree 信任语义——位于已信任主仓旁受管容器直接子目录且纯 FS 双向互指（非软链、非伪造）的受管 Worktree 继承主仓信任。
  {
    let deny = await workspaceTrustGate(workingDir);
    if (
      deny
      && (req[INTERNAL_TURN]?.kind === 'automation' || req[INTERNAL_TURN]?.kind === 'subsession-proposal')
      && req[INTERNAL_TURN]?.managedWorktree
    ) {
      const ok = await isManagedWorktreeTrustedForInternal({
        mainCwd: req[INTERNAL_TURN].managedWorktree.mainCwd,
        wtPath: workingDir,
      });
      if (ok?.trusted === true) deny = null;
    }
    if (deny) {
      const pre = await resolveWorktreeTrustPrecheck(workingDir);
      if (pre.kind === 'linked_worktree' && pre.bidirectionalVerified && pre.inManagedContainer && pre.trusted === true) {
        deny = null;
      }
    }
    if (deny) return res.status(deny.status).json(deny.body);
  }

  // r196:页面的后台排空(不在任何窗格里的会话,这一轮结束后自动发出排队消息)才带 queuedDrain:true;不带时下面两处行为不变。
  // 带它时:①会话文件不在 → 404,不起进程、不留回合记录(放在回合记录之前),免得命令行对不存在的会话另起一个新会话。
  // 查法用 session-reader.findSessionFile(唯一的路径拼接闸门:先校验会话编号格式,再逐个项目目录找 <sid>.jsonl),
  // 不按工作目录自己拼编码 —— 软链接路径、命令行截短的长目录名都不会误判;sessionId 缺失或格式不对 → 找不到 → 404。
  // ②冷启前等满约 4 秒仍在跑的那一轮不中止,交给建进程前的硬闸回新形态 409(见 settleSessionSlots)。内部回合不认这个字段。
  // 只在带这个字段时多这一次 await,不带时执行顺序与改前相同。
  const queuedDrain = req.body?.queuedDrain === true && !req[INTERNAL_TURN];
  if (queuedDrain && !(await findSessionFile(sessionId))) {
    return res.status(404).json({ ok: false, code: 'CHAT_SESSION_GONE', error: '会话记录不存在' });
  }

  // ── R13 canonical turn:同 (鉴权主体, serverEpoch, clientTurnId) 只准有一个 run ──
  // 命中 → 回同一个 pid(不重复送 prompt、不新起 run);异参 → 409;并发同参由上面的
  // withTurnLock 串行化,后者在这里命中前者刚登记的记录。
  const principal = turnPrincipal(req);
  const clientTurnId = typeof req.body?.clientTurnId === 'string' ? req.body.clientTurnId : null;
  let turnRecord = null;
  if (clientTurnId) {
    const fingerprint = chatTurnFingerprint(req.body, { prompt: String(prompt), cwd: workingDir, model });
    turnRecord = findTurnRecord(principal, clientTurnId);
    if (turnRecord && turnRecord.fingerprint !== fingerprint) {
      return res.status(409).json({
        ok: false, code: 'TURN_CONFLICT', error: '同一 clientTurnId 的参数与本回合首次请求不一致',
      });
    }
    // r151b:入口钩子改写过的回合(跨会话兑换)重发时钩子不再被调,原样回放第一次的应答(接口 X.3.1「与第一次相同」);
    // 其余回合照旧(没改写过的记录上没有 firstResponse)。
    if (turnRecord) return turnRecord.firstResponse
      ? res.status(turnRecord.firstResponse.status).json(turnRecord.firstResponse.body)
      : res.json(turnHitResponse(turnRecord));
    turnRecord = openTurnRecord({ key: `${principal}|${clientTurnId}`, principal, clientTurnId, fingerprint });
    if (!turnRecord) {
      return res.status(503).json({ ok: false, code: 'TURN_CAPACITY', error: '服务端回合记录已满，请稍后重试' });
    }
  }

  // r151g 安全复审(建议 4):占位 409 前移到入口钩子之前。点跨会话卡片的消息会先经入口钩子 redeemClaim
  // 消耗一次性凭据;若 409 还在钩子之后,凭据已被消耗而本应答又不会 requeue,卡片只能等 60 秒兜底结算。
  // 这里先判一次(此时 turnRecord 可能为 null,dropTurnRecord 已能处理);下面入口钩子之后与冷启前原有
  // 两道检查保留作竞态兜底 —— 钩子 await、等旧进程退出的这几秒里都可能才出现占位。
  // r151c:经 startInternalTurn 起的回合 = 调用方给的对象;HTTP 请求恒为 null(Symbol 键,请求里带不进来)。
  const internal = req[INTERNAL_TURN] ?? null;
  // r151q 第 9 项:本请求所有 409 CHAT_SESSION_BUSY 的统一出口。用户请求(非内部回合)被拒时给该会话记"用户在等",
  // 期间跨会话调度不在它上面起新的自动回合(见 noteUserWaiting);内部回合的冷启占位(若已登记)一并撤掉。
  // r199:turnRunning 只由建进程前的硬闸传({ reason, pid }:同会话能接消息的进程这一轮还在运行)→ 应答多带 reason 与
  // 字符串 pid,页面据 reason 选提示;不传 = 原来的应答体逐字不变。发完应答返回 'handled'(复用 / 等待两个闭包据此判
  // "已回过应答";handleChatPost 自己的返回值没人用)。
  // r216:这条消息的编号已被一次回退判定为「本来就不在会话记录里」并登记撤回 → 409 CHAT_MESSAGE_WITHDRAWN:不起进程、不推入、
  // 撤掉回合记录(内部回合的冷启占位若已登记也撤掉)。不记「用户在等」:被撤回的消息没人在等它的回复。
  const rejectWithdrawn = () => {
    releaseInternalColdStart(req);
    dropTurnRecord(turnRecord);
    res.status(409).json(messageWithdrawnBody());
    return 'handled';
  };
  const rejectSessionBusy = (turnRunning = null) => {
    // r216:用已撤回的编号发来的消息,任何一处判成会话正忙时都改回撤回:页面收到忙碌 409 会把这条退回重排再发,
    // 等于把用户回退掉的消息又发出去。入口处已先查过一次,这里兜住之后各段等待期间才登记的撤回。
    if (messageUuid && isMessageWithdrawn(messageUuid)) return rejectWithdrawn();
    releaseInternalColdStart(req);
    if (!internal && sessionId) noteUserWaiting(sessionId);
    dropTurnRecord(turnRecord);
    res.status(409).json(turnRunning
      ? { ok: false, code: 'CHAT_SESSION_BUSY', reason: turnRunning.reason, pid: String(turnRunning.pid), error: '会话这一轮还在运行' }
      : { ok: false, code: 'CHAT_SESSION_BUSY', error: '会话正在运行' });
    return 'handled';
  };
  // r223(接口 3.7):同会话有进程「排队回合在跑」或持有无终态 later 编号 → 409 queued-turn-running,不等待、不中止(那一轮是
  // 命令行自己开始的,中止了不能重发;页面把这条消息排进队列)。内部回合(跨会话自动处理)照它的约定回 409 CHAT_SESSION_BUSY,
  // 由调度退回排队、之后重判(别的 409 代码会被结算成没开始、不再自动重试)。
  const rejectQueuedWork = () => {
    if (internal) return rejectSessionBusy();
    if (messageUuid && isMessageWithdrawn(messageUuid)) return rejectWithdrawn();
    // r223 小修:与 rejectSessionBusy 一样给该会话记「用户在等」—— 这条消息排进页面队列、等这一轮结束后发出;这期间跨会话调度
    // 不在这个会话上起新的自动回合,免得排队那一轮一结束就被自动处理抢在用户的消息前面。
    if (sessionId) noteUserWaiting(sessionId);
    dropTurnRecord(turnRecord);
    res.status(409).json(queueErrorBody('queued-turn-running'));
    return 'handled';
  };
  // r216:判断会话是否正忙之前先查撤回登记(会话正忙时用撤回的编号发送,同样回撤回);也免得入口钩子为一条不会发出的消息
  // 认领一次性凭据。之后复用与冷启两处推入前还各查一次(与推入在同一段同步代码里)。
  if (messageUuid && isMessageWithdrawn(messageUuid)) return rejectWithdrawn();
  if (sessionId && sessionSlotReserved(sessionId)) {
    return rejectSessionBusy();
  }
  // r151q 第 9 项 (b):用户消息遇到同会话正被跨会话内部回合占着(在跑,或冷启时还在等旧进程退出)→ 立即 409,
  // 不等待、不中止它。用户自己的回合不在此列(用户新消息照旧可以打断用户自己卡住的回合,见冷启前的等待循环)。
  if (sessionId && !internal && sessionHeldByInternalTurn(sessionId)) return rejectSessionBusy();
  // r151q 第 9 项 (c):用户在等的这段时间,内部回合退回排队(跨会话调度本身已按"目标忙"不投,这里兜住竞态)。
  if (sessionId && internal && userWaitingOnSession(sessionId)) return rejectSessionBusy();
  // r223(接口 3.7):排队回合在跑或持有无终态 later 编号 → 409,放在入口钩子之前(不为一条不发出的消息认领跨会话凭据)。
  if (sessionId && sessionHasQueuedWork(activeProcesses, sessionId)) return rejectQueuedWork();

  // r316: 自动模式事后拦截续跑 —— 入口处仅做只读预检（不核销、不推进 chainDepth），强制锁定 auto 模式并剥离客户端 prompt/多模态附件；
  // 真正核销延后至全部 409 busy/withdrawn 检查通过后的同步提交点（防止会话忙碌退回前端队列时误焚票据与令牌）。
  // 常规非续跑用户消息则同步清场本会话未消费令牌、未核销票据、挂起拦截卡并重置熔断计数。
  let entry = null;
  let turnPrompt;
  let turnTag;
  let turnPreview;
  let turnContent;
  let imageAttachFields = {};
  if (autoContinueDenialId) {
    if (!normalizeSessionKey(sessionId) || internal?.headless === true || permissionMode !== 'auto') {
      if (permissionMode !== 'auto' && normalizeSessionKey(sessionId) && internal?.headless !== true) {
        cleanupSessionAutoDenialState(sessionId, { reason: '生效模式非自动模式' });
      }
      dropTurnRecord(turnRecord);
      return res.status(409).json({ ok: false, code: 'INVALID_CONTINUATION_TICKET', error: '自动续跑票据无效、已过期或当前非自动模式' });
    }
    const peeked = peekContinuationTicket(sessionId, autoContinueDenialId);
    if (!peeked.ok) {
      dropTurnRecord(turnRecord);
      return res.status(409).json({ ok: false, code: 'INVALID_CONTINUATION_TICKET', error: '自动续跑票据无效或已过期' });
    }
    turnPrompt = peeked.prompt;
    turnContent = peeked.prompt;
    turnPreview = '已放行并继续执行';
  } else {
    if (sessionId && internal?.headless !== true) {
      cleanupSessionAutoDenialState(sessionId, { resetChain: true, reason: '用户已发送新消息' });
    }
    // r151b X.1.9:/chat 路由入口改写位(没挂接 = 跳过,不多 await)。拒绝 → 撤掉本回合记录、回它给的应答、不起进程;
    // 改写 → 本回合推给模型的内容换成它给的(R13 指纹仍按请求原文算,同 clientTurnId 重发照旧命中上面的记录)。
    entry = hasRuntimeHook('chatEntry')
      ? await runChatEntryHook({ body: req.body, sessionId: sessionId || null, clientTurnId, principal, internal })
      : null;
    if (entry?.reject) {
      dropTurnRecord(turnRecord);
      return res.status(entry.reject.status).json(entry.reject.body);
    }
    turnPrompt = entry ? entry.prompt : prompt;
    turnTag = entry ? entry.tag : undefined;
    turnPreview = entry ? (entry.tag?.automationRunId ? String(prompt).slice(0, 80) : REWRITTEN_TURN_PREVIEW) : String(prompt).slice(0, 80);
    // r193:改写只影响写进命令行标准输入的内容;校验、指纹、预览、日志仍用原字符串。读文件是异步的,
    // 放在入口钩子之后、下面那道占位复查之前(复查兜住这段 await 期间新出现的占位),之后的复用 / 冷启同步段不再等它。
    // 不读图(绝大多数消息)时不 await:执行顺序与改动前相同,不多一个让出点。
    const turnPlan = planTurnContent(turnPrompt, () => model, { noVision: sessionNoVision });
    const resolvedTurn = turnPlan.read ? await readTurnImages(turnPlan.text) : turnPlan;
    turnContent = resolvedTurn.content;
    imageAttachFields = resolvedTurn.imageAttachFields;
  }
  if (entry && turnRecord) {
    // 记下本请求的应答(只有改写过的回合才记;见上方命中处)
    const sendJson = res.json.bind(res);
    res.json = (payload) => { turnRecord.firstResponse = { status: res.statusCode, body: payload }; return sendJson(payload); };
  }

  // r151g 项3:同一会话有槽正被别的请求占着(选中到消息推进进程之间)→ 新的 /chat 直接 409 CHAT_SESSION_BUSY,
  // 不推进那个进程、不另起进程。用户消息与跨会话内部回合都算(内部回合由既有调度退回排队、之后重判);
  // 放在入口钩子之后、复用扫描之前(冷启路径建 slot 之前还会再查一次)。入口处已先判过同一道(建议 4,
  // 避免钩子先消耗卡片凭据);这里兜住钩子 await 期间新出现的占位(r151q:含跨会话内部回合新占住会话)。
  if (sessionId && (sessionSlotReserved(sessionId) || (!internal && sessionHeldByInternalTurn(sessionId)))) {
    return rejectSessionBusy();
  }

  let chosenMode = (permissionMode && VALID_PERMISSION_MODES.has(permissionMode))
    ? permissionMode : 'default';
  // SDK permissionMode:plan 用 'plan'(让模型产出计划并经 canUseTool 弹 ExitPlanMode);
  // auto 用 'auto'(P2.2:分类器在 CLI/SDK 内部,GUI 模拟不了,必须原样透传让原生分类器接管);
  // GUI 的 default/acceptEdits/bypassPermissions 一律用 SDK 'default',放行/弹窗由 canUseTool
  // 按 slot.guiMode 决定(集中分级,复刻旧 hook 的语义)。
  // r151g 项2:本条请求最终生效的两层档位。切档代数比对命中时会被改成"那次切档之后界面所示的档位"
  // (见 applyModeGeneration);请求里带进来的档位只当作"进来那一刻的界面档位"。
  let sdkPermMode = sdkModeForGuiMode(chosenMode);
  // r151c:回合开始通知的 params(只在挂接了回合钩子时由 notifyTurnStart 调用构造)。请求原值,没带为 null;model 是解析后的。
  const turnParams = () => ({
    body: {
      cwd, model, effort: effort ?? null, addDirs: addDirs ?? null, permissionMode: requestedPermissionMode ?? null,
      globalRead: globalRead ?? null, appendSystemPrompt: effectiveAppendSystemPrompt ?? null, promptSuggestions: promptSuggestions ?? null,
      keepAlive: keepAlive ?? null, maxBudgetUsd: maxBudgetUsd ?? null, genui: genui ?? null,
    },
    guiMode: chosenMode,
  });

  // r316: 续跑票据同步提交闸门 —— 严格在所有 409 busy/withdrawn 检查通过之后、紧邻 push 之前原子核销，
  // 同时强锁定 chosenMode === 'auto'（防切档/热切降级/传非 auto 模式绕过）。返回 false 表示已写入 409 响应。
  const commitContinuationTicketOrReject = () => {
    if (!autoContinueDenialId) return true;
    if (chosenMode !== 'auto') {
      cleanupSessionAutoDenialState(sessionId, { reason: '生效模式非自动模式' });
      dropTurnRecord(turnRecord);
      res.status(409).json({ ok: false, code: 'INVALID_CONTINUATION_TICKET', error: '当前会话已不在自动模式，已取消自动续跑' });
      return false;
    }
    const consumed = consumeContinuationTicket(sessionId, autoContinueDenialId);
    if (!consumed.ok) {
      dropTurnRecord(turnRecord);
      res.status(409).json({ ok: false, code: 'INVALID_CONTINUATION_TICKET', error: '自动续跑票据无效或已过期' });
      return false;
    }
    contCtx.sessionId = sessionId;
    contCtx.state = { denialId: consumed.denialId, fp: consumed.fp, prompt: consumed.prompt, bound: false };
    turnPrompt = consumed.prompt;
    turnContent = consumed.prompt;
    return true;
  };

  // r151g 项2:这条消息进来之后、它的进程拿到档位之前,同一会话只要有切档完成(回 200 或 409 都算),
  // 这一回合就改按"那次切档之后界面所示的档位"跑,不按这条消息带进来的乐观档位。
  //   · 只在拿到确认档位时覆盖;没拿到(切档时没有能接新消息的进程,例如冷启等旧进程退出的这段)
  //     保持请求档位 —— 那种情况切档接口本身回 attempted 0,界面档位就是请求档位。
  //   · 覆盖后本条请求的 auto 降级不再适用:界面档位已经由那次切档决定,别把旧降级再报给客户端。
  // 复用路径在锁内、热切之前调;冷启路径在建 slot 之前调(两处之后都有一段同步区,见各自注释)。
  // r335: 统一计算当前请求（含经 standardScopeClamp 透传的 subagents/followup 内部回合）的 standard 档权限钳制函数
  const isStandardScopeClamped = req?.[INTERNAL_TURN]?.standardScopeClamp === true
    || (!req?.[INTERNAL_TURN] && isStandardManagedTunnelReq(req));
  const clampModeForRequest = (mode) => (
    isStandardScopeClamped ? resolveStandardSafePermissionMode('standard', mode) : mode
  );

  const applyModeGeneration = () => {
    if (!sessionId) return;
    const st = sessionModeGenerations.get(sessionModeStateKey(sessionId));
    if (!st || st.gen === modeGenAtEntry || !st.confirmedMode) return;
    if (!VALID_PERMISSION_MODES.has(st.confirmedMode)) return;
    chosenMode = clampModeForRequest(st.confirmedMode);
    sdkPermMode = sdkModeForGuiMode(chosenMode);
    autoGate.downgraded = null;
    downgradeFields = {};
  };

  // additionalDirectories = SDK 的文件访问沙箱边界。越界访问现经 canUseTool 第三参的
  // blockedPath 透出 → makeCanUseTool 弹"越界访问"卡,用户可仅本次放行或授权目录
  // (addDirectories 经 updatedPermissions 回传,session 级或永久写 settings.json)。
  // CO-1:① 用 homedir() 而非 process.env.HOME——Windows 上 HOME 为空(它用 USERPROFILE),
  //   原写法导致 Windows 家目录都没加进可读范围,读任何本地文件都被挡。
  //   ② r225 安全:全局可读不再把盘根、家目录放进 additionalDirectories。原生「接受编辑」档对可访问目录里的编辑
  //   (写文件、重定向、cp、mv、mkdir)一律直接放行,放进根目录等于整盘可写;进程又跨回合切档复用,任何档位起进程都不能放。
  //   改用只读允许规则 GLOBAL_READ_ALLOW_RULE(见下方 options.allowedTools),写入照常按工作区边界询问。
  //   用户自己加的目录(addDirs)、本会话「授权此目录」照旧按目录传。
  const dirSet = new Set();
  if (Array.isArray(addDirs)) {
    for (const d of addDirs) if (typeof d === 'string' && isAbsolute(d)) dirSet.add(d);
  }

  // env:剥掉继承的 ANTHROPIC_* 路由/鉴权 + 宿主 CLAUDE_CODE_* 标识,provider 由
  // settings.json(或 OAuth 钥匙串)决定。SDK 的 env 选项是"整体替换",传剥好的全量。
  const childEnv = cleanChildEnv({ workspaceCwd: workingDir });

  // ── #26 会话常驻复用:同会话上一回合的进程还挂着(idle)且配置键完全一致 → 新消息
  // 直接推进它的 input,免掉整套冷启动(bun 二进制 + settings + 全部 MCP server,实测
  // ~5s)且上游看到稳定连接/前缀(第三方缓存友好)。plan 档位差异经 setPermissionMode
  // 热切(与 /chat/permission-mode 同机制);其余任何差异 → 关旧进程走全新冷启,行为
  // 与逐回合冷启完全一致。keepAlive===false(GUI 开关关掉)时同样只关不复用。
  // r152b 例外:手上有新鲜活后台任务、且差异只在偏好类字段的空闲进程不关、沿用,应答带 configDeferred(见 decideIdleSlotReuse)。
  const wantKeepAlive = keepAlive !== false;
  // 压缩联动产物在此算一次:指纹进 compatKey、spawn 块复用同一对象写临时 --settings 文件
  // (同一次计算 = 指纹与实际写入值恒一致,也不为每请求多做一遍文件 IO)。
  const acwSettings = resolveCompactWindowSettings(model, sessionRuntimeCtx);
  // r103:与压缩联动同一次解析口径的"GUI 侧窗口",随 init 下发给前端当徽章分母
  // (CLI 自报对第三方恒 200K,会把手填/联动值顶掉)。只读,不参与任何时序。
  const linkedWin = resolveLinkedWindowInfo(model, sessionRuntimeCtx);
  // r237:这条消息要的思考强度;null = 「默认」(不传强度,由命令行按设置文件定)。冷启传不传 options.effort、复用时热切对账都用它。
  const wantEffort = (effort && VALID_EFFORTS.has(effort)) ? effort : null;
  // r249b:这个工作区 .mcp.json 里未批准、已拒绝的服务器名(排序;只读文件)。进兼容键;冷启时放进命令行层设置
  // disabledMcpjsonServers(列入的服务器不起),与压缩联动合成同一个 --settings 文件(一个进程只带一个),两样都没有时不写文件。
  // 名单读不全(某份 .mcp.json 超过上限或读取出错)时 mcpjsonNoMcp:不起任何 MCP 服务器,写法同第一段读清单进程
  // (strictMcpConfig 加空 mcpServers,即 --strict-mcp-config 加空配置,展开在 options 字面量里),也进兼容键。
  const { off: mcpjsonOff, noMcp: mcpjsonNoMcp } = await mcpjsonLaunch(workingDir);
  const mcpjsonLayer = mcpjsonOff.length ? { disabledMcpjsonServers: mcpjsonOff } : null;
  const mcpjsonStrict = mcpjsonNoMcp ? { mcpServers: {}, strictMcpConfig: true } : null;
  // r312: 仅定时自动化内部回合且显式开启时经 --settings 临时层注入 permissions.denyInsteadOfPrompting=true；普通会话恒 null。
  const denyInsteadOfPrompting = internal?.kind === 'automation' && internal?.denyInsteadOfPrompting === true;
  const permissionsLayer = denyInsteadOfPrompting ? { permissions: { denyInsteadOfPrompting: true } } : null;
  const disableResponseCompression = childEnv.CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION === '1';
  // r320:预计算工作区异步 FS 后经私有 Symbol 交给 chatCompatKey(保留 `const reuseKey = chatCompatKey({... genui, ...})` 形态以兼容既有单测源码锁)。
  const wsPre = await precomputeCompatWorkspaceFs(workingDir);
  const initialReuseNoTools = effectiveNoTools;
  const thirdPartyAutoEnabledNow = readThirdPartyAutoSync();
  const sessionCompatAms = sessionRuntimeCtx.mode === 'session'
    ? (!sessionRuntimeCtx.isOfficial && thirdPartyAutoEnabledNow ? '0' : null)
    : (childEnv.CLAUDE_CODE_AUTO_MODE_SERVER ?? null);
  const sessionCompatAmm = sessionRuntimeCtx.mode === 'session'
    ? (!sessionRuntimeCtx.isOfficial && thirdPartyAutoEnabledNow
      ? (sessionRuntimeCtx.descriptor?.tierModels?.sonnet || model || sessionRuntimeCtx.descriptor?.defaultModel || null)
      : null)
    : (childEnv.CLAUDE_CODE_AUTO_MODE_MODEL ?? null);
  const reuseKey = chatCompatKey({
    workingDir, appendSystemPrompt: effectiveAppendSystemPrompt, promptSuggestions,
    isOfficial: sessionIsOfficial,
    mjOff: mcpjsonOff, mjNone: mcpjsonNoMcp,
    globalRead, dirs: [...dirSet].sort(),
    maxBudgetUsd: budget,
    acw: compatKeyAcwFingerprint(acwSettings, linkedWin),
    ams: sessionCompatAms,
    amm: sessionCompatAmm,
    genui,
    headless: internal?.headless === true,
    denyInsteadOfPrompting,
    disableResponseCompression,
    noTools: effectiveNoTools,
    [COMPAT_WS_PRE]: wsPre,
  });
  // r199:复用块包成闭包(块体原样不动,只此一份),由冷启前等待段之后的主流程调用,最多调两遍。返回 'handled' = 已回过应答
  // (复用成功回 200,或入口复核拒绝回了钩子给的应答);'stale' = 选中的进程这次用不成(已放锁、清占位);'none' = 没有可复用的空闲进程。
  const tryReuseIdleSlot = async () => {
    for (const [alivePid, s] of activeProcesses) {
      if (s.reservedBy) continue; // r151g 项3:已被别的请求选中、正在派发 —— 占位期间既不算空闲,也不许再选
      if (!s.idle || s.closing || s.pumpEnded || s.exitCode !== null || s.sessionId !== sessionId) continue;
      if (s.retireAfterTurn === true) {
        s.replacingForRebuild = true;
        s.closing = true;
        try { s.input.close(); } catch {}
        continue;
      }
      // r365: noTools 必须严格一致，穿透 defer 直接淘汰旧槽重建（防止升格或切换工具模式后误复用零工具/工具槽）
      if (Boolean(s.noTools) !== Boolean(effectiveNoTools)) {
        s.replacingForRebuild = true;
        s.closing = true;
        try { s.input.close(); } catch {}
        continue;
      }
      // r376: 单会话服务商绑定态 / 指纹 / 快照 / revision 必须严格一致，穿透 defer 直接淘汰旧槽冷启
      const providerMismatchOnSlot = (
        (s.providerMode || 'global') !== sessionRuntimeCtx.mode
        || (s.providerId || null) !== (sessionRuntimeCtx.providerId || null)
        || (s.providerFp || '') !== (sessionRuntimeCtx.providerFp || '')
        || (s.providerSnapshotHash || null) !== (sessionRuntimeCtx.configSnapshotHash || null)
        || (sessionRuntimeCtx.mode === 'session' && !sessionRuntimeCtx.isOfficial && (
          !s.providerRouteId
          || getProviderRevision(sessionRuntimeCtx.providerId) !== s.providerRevision
        ))
      );
      if (providerMismatchOnSlot) {
        s.replacingForRebuild = true;
        s.closing = true;
        if (s.providerRouteId) {
          try { revokeRouteById(s.providerRouteId, { abortInFlight: true }); } catch {}
          s.providerRouteId = null;
        }
        try { s.input.close(); } catch {}
        continue;
      }
      // r214:键与常驻开关都没变的 'defer'(常驻关、为后台任务留着)和收尾宽限里的 'close' 按照常复用,见 reuseModeWithoutDeferral。
      // r372 F1: 保持 chatCompatKey 键序不变，在此额外核对槽位 spawn 时的 suggestOn 与本回合真值表决策是否一致，
      // 不一致则按有活后台任务 'defer' / 无活后台任务 'close' 冷启重建，杜绝第三方双倍扣费与 4s 窗复活。
      const baseReuseMode = reuseModeWithoutDeferral(
        decideIdleSlotReuse({ slotCompatKey: s.compatKey, reuseKey, wantKeepAlive, liveTasks: s.liveTasks }),
        { slotCompatKey: s.compatKey, reuseKey, slotKeepAlive: s.keepAlive, wantKeepAlive, inCloseGrace: inBgTaskCloseGrace(s) });
      const wantSuggestOn = decideTurnPromptSuggest(promptSuggestions, { isOfficialOverride: sessionIsOfficial }).suggestOn;
      const reuseMode = resolveSlotSuggestReuseMode(baseReuseMode, {
        slotSuggestOn: s.suggestOn,
        wantSuggestOn,
        hasFreshTasks: hasFreshLiveTask(s.liveTasks, Date.now()),
      });
      if (reuseMode === 'close') {
        s.replacingForRebuild = true;
        s.closing = true;
        try { s.input.close(); } catch {}
        continue;
      }
      // r152b:'defer' = 配置不一致但沿用这个进程(兼容键不改写:后台任务结束后的下一条照旧关旧开新)。
      let configDeferred = reuseMode === 'defer'; // r237:思考强度热切不成、进程为后台任务留着时也置真(见下)
      if (s.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = null; }
      // epoch 门控前移到任何 await 之前:await setPermissionMode 让出事件循环期间,上一回合
      // 停止链路武装但没 clear 掉的旧 stopTimer 兜底回调可能溜进来,以旧 epoch 匹配成功 →
      // abort 这个正被复用的 slot。先 clear 旧 stopTimer 并推进 turnEpoch,让门控不依赖
      // "idle slot 无 pending stopTimer"这条隐性不变式。
      if (s.stopTimer) { clearTimeout(s.stopTimer); s.stopTimer = null; }
      s.turnEpoch = (s.turnEpoch | 0) + 1;
      // r151g 项3:选中即占位 —— 同步打上本请求唯一的令牌(在任何 await 之前)。占位覆盖"选中槽到
      // 消息推进进程"这一段:别的请求不选它(上面那行),同会话的新请求直接 409(见入口处与冷启前)。
      // 复用路径的所有出口都在下面 finally 里按令牌比对清掉,不会清掉别人的占位。
      const reserveToken = `chat-${++chatReserveSeq}`;
      s.reservedBy = reserveToken;
      // r151g 项3:用户消息复用派发(选中到消息推进进程)期间也算"切档进行中",让跨会话内部回合的入口
      // 核对退回排队,不会在这期间在这个进程上起回合(与切档请求共用同一个计数)。跨会话内部回合自己的
      // 派发不加(不然它自己的入口核对会被自己挡住)。
      const switchKey = String(sessionId).toLowerCase();
      const markSwitching = !internal;
      if (markSwitching) beginSessionModeSwitch(switchKey);
      let reuseOutcome = 'stale';
      try {
        // r151g 项1:锁范围扩到"选中槽之后的整段派发" —— 热切档位 → 入口核对 → 重置回合状态 →
        // 写两层档位 → 回合开始通知 → 推消息 → 绑回合记录(换模型本身放在取锁之前,理由见下)。此前锁只包
        // 热切,换模型最长 5 秒在锁外、写档位也在锁外:这期间完成的一次切档会被随后写回的本地档位覆盖成
        // 消息里的旧档位,命令行一侧却停在新档位 → 这一回合两层对不上(放任方向 = 少弹确认卡)。
        // 现在"写档位 → 推消息"整段在锁内,且换模型完成后先经过锁内的切档代数比对(item 2),不会再把
        // 切档结果覆盖掉。锁内不等需要同一把锁的东西(入口核对是同步的);res.json 在锁内发,放锁时回合
        // 已经开始,排队在后的切档请求作用到"正在跑的这一回合"上,两层一起变。复用失败要冷启的,先放锁。
        // 换模型为什么在取锁之前:它最长 5 秒。若包进锁,换模型期间到达的切档请求要等这条消息推进进程
        // 之后才生效,这一回合的首张确认卡在切档生效前就已裁决(实测只差 2–3ms)→ 与接口"这一回合按切档
        // 后的档位运行"不符。放在锁外,切档请求能先拿到锁把两层档位切好;随后锁内的代数比对(item 2)采用
        // 那次切档的确认档位,不会再写回消息里的旧档位。
        // R8-4:模型不一致 → setModel 热切(spike-a 实测 2.1.227:回合间调用生效,切换后
        // CLI 补发新 init,同 session_id,SSE 照常透传、客户端 init 幂等)。compatKey 已
        // 不含 model,仅换模型不再整进程重建(保住温 MCP)。守卫与 setPermissionMode 同款:
        // 失败/超时(5s)/await 期间 epoch 被推进或 slot 被置 closing → 放弃复用关旧开新,
        // 绝不悬空、绝不带错模型继续(冷启路径 options.model 恒正确)。
        let reuseGo = true;
        if (model !== s.currentModel) {
          const epochAtSwitch = s.turnEpoch | 0;
          let switchTimer = null;
          try {
            await Promise.race([
              s.query.setModel(model),
              new Promise((_, reject) => {
                switchTimer = setTimeout(() => reject(new Error('setModel 超时')), 5000);
                switchTimer.unref?.();
              }),
            ]);
            if ((s.turnEpoch | 0) !== epochAtSwitch || s.closing) throw new Error('setModel 期间回合已被推进');
            s.currentModel = model;
            s.model = model; // 进程面板/复用响应展示的模型同步对齐
          } catch {
            s.replacingForRebuild = true;
            s.closing = true;
            try { s.input.close(); } catch {}
            reuseGo = false;
          } finally {
            if (switchTimer) clearTimeout(switchTimer);
          }
        }
        // r237:这条消息的思考强度与进程当前强度不同 → 原生 applyFlagSettings 热切(命令行 2.1.341 实测 1–3 毫秒回、进程号不变、
        // 不写盘,下一次发给上游的请求就带新强度)。与上面换模型同在取锁之前、同一个 5 秒限时、同一个回合代数守卫。
        // 目标是「默认」(wantEffort 为 null)不热切:原生传 null 回到的是模型默认档,不是设置文件里的 effortLevel,在应用里重做
        // 命令行多层设置的合并容易错 → 按改动前的做法换进程,由新进程自己读设置文件。
        // 热切不成(被拒、超时、等待期间回合被推进或进程被置关闭中)也按改动前的做法:手上有新鲜活后台任务 → 沿用这个进程,
        // 新强度延后到它换掉(应答带 configDeferred,判据同 decideIdleSlotReuse 的 'defer');否则关旧开新(冷启时 options.effort 恒正确)。
        if (reuseGo && wantEffort !== s.currentEffort) {
          let stateChanged = false;
          if (wantEffort !== null) {
            const epochAtSwitch = s.turnEpoch | 0;
            try {
              await enqueueSlotFlagSettings(s, () => withControlTimeout(
                s.query.applyFlagSettings({ effortLevel: wantEffort }),
                REUSE_HOT_SWITCH_TIMEOUT_MS,
                '切换思考强度',
              ));
              s.currentEffort = wantEffort; // 按时兑现 = 进程里已是新强度(下面即使判定期间状态变了,这一点也成立)
            } catch (e) {
              // 超时:晚到的结果仍可能在进程里生效 → 当前强度记成未知(与任何目标都不等),下一条消息重新对账
              if (e?.controlTimeout) s.currentEffort = undefined;
            }
            stateChanged = (s.turnEpoch | 0) !== epochAtSwitch || s.closing;
          }
          if (s.currentEffort !== wantEffort || stateChanged) {
            if (hasFreshLiveTask(s.liveTasks)) {
              if (s.currentEffort !== wantEffort) configDeferred = true;
            } else {
              s.replacingForRebuild = true;
              s.closing = true;
              try { s.input.close(); } catch {}
              reuseGo = false;
            }
          }
        }
        // r151d 入口复核(锁外先行):换模型期间切档请求可能正在飞(它持着会话锁),排在锁后再核对会让
        // 跨会话内部回合一直挂在"处理中"等它完成。这里先同步核对一次:正在切档 / 档位已变 → 立即退回
        // 排队、关掉这个常驻进程,不必等锁。锁内还有一次最终核对(万一核对之后、拿到锁之前又来了切档)。
        if (reuseGo) {
          const earlyRecheck = runEntryRecheck(entry);
          if (earlyRecheck) {
            s.closing = true;
            try { s.input.close(); } catch {}
            dropTurnRecord(turnRecord);
            res.status(earlyRecheck.reject.status).json(earlyRecheck.reject.body);
            reuseOutcome = 'handled';
            reuseGo = false;
          }
        }
        if (reuseGo) reuseOutcome = await withSessionModeLock(sessionId, async () => {
          // r151g 项2:锁内、热切之前比对切档代数 —— 排队 / 换模型期间完成的那次切档在这里生效
          // (用它的确认档位重算两层档位,并跳过本条请求的 auto 降级)。
          applyModeGeneration();
          // r345: 锁内重读最新支线内存记录，消除排队等锁期间父会话刚触发收紧联动或 PATCH noTools 的 TOCTOU 窗口。
          let latestBranchInLock = null;
          if (sessionId) {
            try {
              latestBranchInLock = getSideBranchSync(sessionId);
            } catch {
              s.closing = true;
              try { s.input.close(); } catch {}
              dropTurnRecord(turnRecord);
              res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '支线元数据读取失败' });
              return 'handled';
            }
          }
          if (latestBranchInLock) {
            const ceilAfterGen = checkBranchPermissionCeiling(latestBranchInLock, chosenMode);
            if (!ceilAfterGen.ok) {
              s.closing = true;
              try { s.input.close(); } catch {}
              dropTurnRecord(turnRecord);
              res.status(ceilAfterGen.status).json({ ok: false, code: ceilAfterGen.code, error: ceilAfterGen.error });
              return 'handled';
            }
            if (latestBranchInLock.noTools === true) {
              effectiveNoTools = true;
              if (s.noTools !== true) {
                s.replacingForRebuild = true;
                s.closing = true;
                try { s.input.close(); } catch {}
                return 'stale';
              }
            }
          }
          const lockEffectiveNoTools = Boolean(latestBranchInLock?.noTools === true || req.body?.noTools === true);
          if (Boolean(s.noTools) !== lockEffectiveNoTools) {
            effectiveNoTools = lockEffectiveNoTools;
            s.replacingForRebuild = true;
            s.closing = true;
            try { s.input.close(); } catch {}
            return 'stale';
          }
          if (s.retireAfterTurn === true) {
            s.replacingForRebuild = true;
            s.closing = true;
            try { s.input.close(); } catch {}
            return 'stale';
          }
          // 排队期间被切档请求中止 / 置关闭中:不复用(下面冷启前会等它退出)。原先这条判据只在要
          // 热切时看;现在整段都在锁内,档位已经一致时也必须看 —— 否则会复用刚被切档超时中止的进程。
          if (!slotUsable(s)) return 'stale';
          // r151q 安全复审(建议 A):选中空闲槽之后,换模型、等锁都让出过事件循环,这期间主 agent 可能复活续跑(跨会话回合复活时
          // 写回 internalTurn)。槽已不空闲 = 它手上又有回合了:不复用 —— 不把用户消息推进别人的回合,也不把它的标记改成这条请求的;
          // 转冷启路径按那里的判据处理(对方是跨会话回合 → 409 不中止;是用户自己的回合 → 照旧走原有的打断逻辑)。
          if (!s.idle) return 'stale';
          // SDK 层档位不一致(plan/auto/default 三种可能)→ 热切;失败、或 REUSE_HOT_SWITCH_TIMEOUT_MS(与下面 setModel 同为 5 秒)内
          // 没回应(r151e ④:之前没有超时,进程活着却不回应时用户发的这条消息一直挂着)→ 放弃复用关旧开新。
          // r151f 修法 3/5:与 POST /chat/permission-mode 共用按会话的锁(按发起顺序逐个执行);5 秒没回应 → 中止旧进程(它被后台命令
          // 保活时不再带着旧档位一直留着);明确失败照旧置关闭中、关输入(回合间空闲,手上没有回合)。中止 / 关闭在锁内做完才放下一个。
          // 公网 standard 档（含 subagents/followup 透传 standardScopeClamp）下：高权限空闲槽一律无条件中止转冷启，不走热切分支
          if (isStandardScopeClamped && !isActiveSlotAllowedUnderScope('standard', s)) {
            abortUnswitchedSlot(s);
            return 'stale';
          }
          let reuseModeMismatch = null;
          if (sdkPermMode !== s.sdkMode) {
            try {
              const rawReceipt = await withControlTimeout(s.query.setPermissionMode(sdkPermMode), REUSE_HOT_SWITCH_TIMEOUT_MS, '切档请求');
              const receipt = parsePermissionModeReceipt(sdkPermMode, rawReceipt, { expectReceipt: slotExpectsPermissionReceipt(s) });
              if (receipt.status === 'invalid') {
                console.warn(`[chat] 复用热切收到非法或缺失权限模式回执(${receipt.reason || receipt.rawMode})，中止空闲进程转冷启`);
                abortUnswitchedSlot(s);
                return 'stale';
              }
              if (receipt.mode !== sdkPermMode) {
                const requestedForMismatch = chosenMode;
                // 公网 standard 档（含 subagents/followup 内部回合）下若热切回执拒绝降档并停留在高权限模式，绝不复用该空闲槽，强制中止转冷启
                if (clampModeForRequest(receipt.mode) !== receipt.mode) {
                  abortUnswitchedSlot(s);
                  return 'stale';
                }
                chosenMode = receipt.mode;
                sdkPermMode = receipt.mode;
                reuseModeMismatch = { requested: requestedForMismatch, effective: chosenMode };
              }
              // r345 R6: 无论回执是否等于请求值，热切等待返回后均对称重读最新支线记录（含实时父收紧屏障）复核权限与 noTools
              if (sessionId) {
                let latestBranchAfterSwitch = null;
                try {
                  latestBranchAfterSwitch = isSideBranchesLoadedSync()
                    ? getSideBranchSync(sessionId)
                    : await getSideBranchAsync(sessionId);
                } catch {
                  abortUnswitchedSlot(s);
                  return 'stale';
                }
                if (shouldRejectReuseAfterHotSwitch(latestBranchAfterSwitch, {
                  chosenMode,
                  receiptMode: receipt.mode,
                  slotNoTools: s.noTools,
                })) {
                  if (latestBranchAfterSwitch?.noTools === true) effectiveNoTools = true;
                  abortUnswitchedSlot(s);
                  return 'stale';
                }
              }
              s.sdkMode = sdkPermMode;
            } catch (e) {
              // 放弃复用,关旧开新(超时后晚到的结果不改 sdkMode:赋值只在按时兑现时才跑)
              if (e?.controlTimeout) {
                abortUnswitchedSlot(s);
              } else {
                s.replacingForRebuild = true;
                s.closing = true;
                try { s.input.close(); } catch {}
              }
              return 'stale';
            }
          }
          if (!s.idle) return 'stale'; // 热切档同样让出过事件循环,期间复活续跑的照上处理(同上)
          // r151d:上面的热切让出过事件循环,入口钩子要求的话在置档之前再核对一次(跨会话自动处理:这期间切了档就不起回合、
          // 退回排队重判)。不通过 → 不复用、把这个常驻进程关掉(热切已动过它的档位 / 模型,下一回合冷启),回入口钩子给的应答。
          const reuseRecheck = runEntryRecheck(entry);
          if (reuseRecheck) {
            s.closing = true;
            try { s.input.close(); } catch {}
            dropTurnRecord(turnRecord);
            res.status(reuseRecheck.reject.status).json(reuseRecheck.reject.body);
            return 'handled';
          }
          // r216:推入前最后查一次撤回登记(从这里到推入没有 await,与回退判定在同一个事件循环里互斥)。命中 → 不复用、不推入;
          // 这个常驻进程的空闲回收定时器在选中时已清掉,照入口复核的做法关掉它(下一条冷启),免得它没人回收一直留着。
          // 实际能走到这里的,只有回退判定发生在本请求上面那几次等待期间 —— 判定提交时已关过本会话的常驻进程,这里通常已在关闭中。
          if (messageUuid && isMessageWithdrawn(messageUuid)) {
            s.closing = true;
            try { s.input.close(); } catch {}
            return rejectWithdrawn();
          }
          // r316: 复用提交点核销续跑票据并强锁定 chosenMode === 'auto'（拒绝时无条件关闭已清 idleTimer 的空闲进程防泄漏，并返 409）。
          if (!commitContinuationTicketOrReject()) {
            s.closing = true;
            try { s.input.close(); } catch {}
            return 'handled';
          }
          // 重置回合级状态(新回合从干净缓冲开始;上一回合内容客户端已消费或以 jsonl 为准)
          s.idle = false;
          resetSlotSdkSessionStateForNewTurn(s);
          s.earlyLines = [];
          // R13:事件环形窗随回合清空(seq 计数不重置) —— 同一个 pid 复用开新回合时,旧回合的
          // 事件(含它的终态)对这次运行已经作废:留着会让带游标的重连重放上一回合的 done,
          // 连接立刻被自己的旧终态关掉,新回合的正文再也进不来。seq 继续单调,老游标不会跳号。
          s.eventLog = [];
          s.earlyOverflowed = false;   // r68:溢出标记随缓冲一起归零,别让上一回合的旧账压死新回合
          s.completeNotified = false;
          s.turnSubagentSeen = false;
          s.revived = false;
          s.startedAt = Date.now();
          s.turnUnread = true; // r177:新回合从干净缓冲开始,还没有连接读过(见 replayCompleteNotice)
          s.finishedAt = null;
          // H2:上一回合停止链路的残留不得毒化本回合(stopTimer clear + turnEpoch 推进已前移到
          // await 之前)。① 清 lastResultAt(否则新回合 stop 的 settled 判据读到旧 result 时间);
          // ② liveTasks 跨回合保留:条目由 task_started/notification 自维护增删,跨回合仍存活的后台
          // 子代理也在其中——若按"非 shell 即陈旧"清掉,本回合选择性 /stop 与 stop-task 就停不到
          // 上个回合遗留的活任务(调研 R2)。漏网条目(通知丢失)留着无害:stopTask 幂等 no-op。
          s.lastResultAt = null;
          s.lastResultError = false; // R13:同上,上一回合的终态标记不能毒化本回合的结算
          // R13:复用已有进程 = 它早就初始化过(消息是推进活进程),不算"等初始化";顺手回收
          // 上一回合可能还挂着的超时表,别让它迟到时把新回合误判成超时。
          if (s.startupTimer) { clearTimeout(s.startupTimer); s.startupTimer = null; }
          s.turnSawLine = true;
          s.startTimedOut = false;
          s.retryWaitUntil = 0;
          s.promptPreview = turnPreview;
          s.guiMode = chosenMode;
          s.permissionMode = chosenMode;
          s.sdkMode = sdkPermMode;
          s.effectiveMode = chosenMode;
          if (chosenMode !== 'auto' && sessionId) {
            cleanupSessionAutoDenialState(sessionId, { reason: '生效模式非自动模式' });
          }
          resetTurnAutoDenialTracking(s);
          s.normalFinishClose = false;
          s.replacingForRebuild = false;
          s.pumpFailed = false;
          s.activeContinuation = contCtx.state ? { denialId: contCtx.state.denialId, fp: contCtx.state.fp } : null;
          // r214:会话常驻开关按这条消息走(它是页面本地设置、每条消息带上来;不进兼容键)。这一回合收尾时 finalize 据它决定去留:
          // 常驻开 → 按空闲回收时长留着;常驻关 → 只在手上还有新鲜活后台任务时留着,都结束、收尾宽限过后就关。不同步的话,常驻开时起的进程被
          // 常驻关的消息沿用('defer')后,后台任务结束了仍会按空闲回收时长(可能是几小时或"从不")留着。
          // 选进程时的判定(reuseModeWithoutDeferral)读的是这里同步之前的值,即上一回合的常驻开关。
          // r300: 无人值守自动化沿用（如 defer 有活后台任务）时保护原 keepAlive 不被自动化 keepAlive:false 覆写
          if (internal?.headless !== true) {
            s.keepAlive = wantKeepAlive;
          }
          s.headless = internal?.headless === true;
          s.headlessDenyCount = 0;
          s.internalGuard = internal?.guard
            ? { ...internal.guard, allowedToolUseId: internal.guard.allowedToolUseId ?? null }
            : null;
          // r151a / r313:服务端门控降级或复用热切偏移 —— 复用的进程不会再发 init,在本回合开头补发 mode_mismatch。
          if (reuseModeMismatch) deliverModeMismatch(s, reuseModeMismatch);
          if (autoGate.downgraded) deliverModeMismatch(s, autoGate.downgraded);
          // r151q 第 9 项 (a)/(c):本回合是不是内部回合(跨会话自动处理)记在槽上;起的是用户回合就清掉"用户在等"。
          s.internalTurn = !!internal;
          s.turnSource = internal ? 'internal' : 'user';
          s.turnSettled = false; // 新回合开始:上一回合的"已收尾"作废(否则本回合第一条内容会被当成续跑再写一遍标记)
          s.turnStopRequested = false; // 上一回合收到的停止请求不算到这一回合头上
          // 跨会话回合开始时"用户在等"还没到期(钩子 await 等让出期间用户被 409)= 这一回合里用户等过,收尾时要续期
          s.userWaitedDuringTurn = !!internal && userWaitingOnSession(sessionId);
          if (!internal) clearUserWaiting(sessionId);
          notifyTurnStart(s, alivePid, true, turnTag, undefined, turnParams); // r151b:回合开始(没挂接 = 跳过)
          // r217(接口 3.0.2):①撤回登记上面已查 → ②记交付账本 → ③推入,三步之间没有 await;推入抛错撤销账本记录。
          if (messageUuid) beginHandoff(messageUuid, { sessionId, procId: alivePid });
          try {
            s.input.push(userTurnMessage(turnContent, messageUuid, { humanOrigin: Boolean(contCtx.state) }));
          } catch (err) {
            s.activeContinuation = null;
            s.headless = false;
            s.headlessDenyCount = 0;
            s.internalGuard = null;
            if (messageUuid) abortHandoff(messageUuid);
            throw err;
          }
          if (contCtx.state) contCtx.state.bound = true;
          if (!s.metricsTracker) s.metricsTracker = new TurnMetricsTracker();
          s.metricsTracker.startTurn(Date.now(), { isCompact: isManualCompactPrompt(turnPrompt) });
          s.lastPromptSuggestionsPref = promptSuggestions;
          s.isManualCompactTurn = isManualCompactPrompt(turnPrompt);
          s.pendingPredictSnapshot = null;
          pushSlotRecentDialogue(s, 'user', turnPrompt, { uuid: messageUuid });
          // R13:复用同一进程开新回合 —— 记录绑到本回合的 turnEpoch 上(旧回合的记录早已
          // 在它自己的收尾点结算,pid→record 的映射换成这一回合,停止才不会停错回合)。
          if (turnRecord) bindTurnRecord(turnRecord, alivePid, s);
          if (turnRecord && autoGate.downgraded) turnRecord.permissionModeDowngraded = autoGate.downgraded;
          res.json({
            ok: true, pid: alivePid, model: s.model, reused: true, runId: alivePid, delivered: true, status: 'running',
            ...(internal ? { turnEpoch: (s.turnEpoch | 0) + 1 } : {}),
            ...downgradeFields,
            ...(reuseModeMismatch ? { effectivePermissionMode: reuseModeMismatch.effective } : {}),
            ...(configDeferred ? { configDeferred: true } : {}),
            ...imageAttachFields,
          });
          return 'handled';
        });
      } finally {
        // 占位按令牌比对清掉:只清自己的,不清别人的。复用失败要冷启时,这里先放锁/清位,
        // 下面的冷启路径再按自己的判据做事。
        if (markSwitching) {
          const left = (permissionModeSwitching.get(switchKey) || 1) - 1;
          if (left > 0) permissionModeSwitching.set(switchKey, left);
          else permissionModeSwitching.delete(switchKey);
        }
        if (s.reservedBy === reserveToken) s.reservedBy = null;
      }
      if (reuseOutcome === 'handled') return 'handled';
      return 'stale'; // 复用失败(热切失败 / 排队期间被切档中止):放锁后走等待段 / 冷启
    }
    return 'none';
  };

  // #26 一会话一进程(H1 双 resume 根治):走到这里=没复用到 idle 进程,要冷启新
  // `claude --resume <sid>`。但同一 sid 的上一回合进程可能正在收尾——用户点"停止"后
  // interrupt 已发、abort 兜底还没到点(closing=true / idle=false / pumpEnded=false),
  // 或配置变更刚把一个 idle slot 置 closing 关流。此刻并起第二个 --resume 会与它抢同一
  // jsonl / 会话锁 → 新回合读到半写状态、拿不到干净 init/result → 几秒空产出。先等它
  // pumpEnded 或被 delete 再冷启;非阻塞短轮询到上限,超时才强制 abort 兜底(interrupt
  // 已在飞,极少走到)。idle 可复用 slot 不在此列(上面复用块已 return),不误伤 shell 保活。
  // r199:等待段包成闭包(块体缩进不变),由下面的主流程调用;回过应答(409)返回 'handled',正常走完返回 undefined。
  const settleSessionSlots = async (waitBusy) => {
    // r151c 旁路 (a):内部起的回合(跨会话自动处理)遇到同会话正在跑的回合 → 立即 409,不等待、不中止它(自动处理永远不打断用户的回合)。
    // 带了 clientTurnId 的话撤掉本回合记录(同 id 可重试,与入口钩子拒绝同一处理)。
    // r151q 第 9 项:反过来,用户请求遇到同会话正被内部回合占着 → 同样立即 409(不进下面的等待、更不中止它)。
    // 等待期间对方才占住会话的情形,循环里与强制中止之前各再判一次(heldByOther)。
    const heldByOther = () => (internal ? !!findBusySlot(activeProcesses, sessionId) : sessionHeldByInternalTurn(sessionId));
    if (heldByOther()) return rejectSessionBusy();
    // r151q 第 9 项:内部回合从这里起算占住会话 —— 等旧进程退出的这几秒还没有自己的槽,用冷启占位顶上
    // (槽登记之后由槽上的 internalTurn 接替,见下方 activeProcesses.set 之后)。
    if (internal) holdInternalColdStart(req, sessionId);
    // 后台 shell 保活的 slot:配置变更(改 settings.json/换 model/effort)会把它置 closing 关流,
    // 但 CLI 为后台任务保活、generator 不结束 → pumpEnded 永假。若等它会稳定白等满 4s,超时后 abort() 又会
    // 杀掉整个 CLI = 连坐杀后台训练 shell(不可恢复)。铁律:误杀不可恢复 > 双 resume 竞争。判据与选择性
    // 停止路径一致:t.kind === 'shell'。
    // r199:只放行"不再接消息(关闭中或输入已关)、带活后台命令、没被中止"的旧进程(sparedLiveShell):tearingDown 直接
    // 跳过它 —— 不等、不杀,也不再因为碰到它就整段跳出、不看同会话别的进程(改配置关旧开新后、新进程在忙时再发一条,
    // 原先会另起第三个)。还能接消息、在忙、带活后台命令的进程照常等满 4 秒:4 秒内收尾 → 主流程第二遍复用它;到点仍在忙
    // → 不中止(下面"活 shell 且未发起中止 → 不杀"那行),交给建进程前的硬闸回 409,不另起第二个能接消息的进程。
    // waitBusy 为假(第二遍)时能接消息的进程一律不等,只等这一遍里被关掉的进程退出。
    // r151g 项5 例外:槽已经发起中止(复用热切超时 / 切档超时 → abort 信号已拉响)时,上面的前提
    // 不成立 —— 它本来就要死了,不应该再把它当"一直活着、误杀不可恢复"。这时照常等它退出,新进程
    // 才不会在它约 2 秒的收尾期里对同一会话 --resume(双 resume 抢同一 jsonl)。仍受下面原有 4 秒
    // deadline 与之后的强制兜底约束。
    const slotHasLiveShell = (s) => [...(s?.liveTasks?.values() ?? [])].some(t => t && t.kind === 'shell');
    const sparedLiveShell = (s) => !slotUsable(s) && slotHasLiveShell(s) && !s?.abort?.signal?.aborted;
    const tearingDown = () => {
      for (const s of activeProcesses.values()) {
        if (s.sessionId !== sessionId) continue;
        if (sparedLiveShell(s)) continue;
        if (!waitBusy && slotUsable(s)) continue;
        if (!s.pumpEnded && s.exitCode === null && (s.closing || !s.idle)) return s;
      }
      return null;
    };
    const deadline = Date.now() + 4000;
    let lingering;
    // r151g 项5:已发起中止、带着活后台命令的槽,进程可能比流晚退 —— SDK 中止后先结束生成器(pumpEnded),
    // CLI 进程还被后台命令吊着(实测 SIGTERM 后再拖 2 秒)。这种槽要等它退出(仍受原有 4 秒上限),别在
    // 它还没退出时就起新进程抢同一 jsonl;到点仍有它就照旧走下面的强制兜底(再 abort / 关输入都是幂等的)。
    let abortedLiveShell = null;
    while ((lingering = tearingDown()) && Date.now() < deadline) {
      if (heldByOther()) return rejectSessionBusy(); // r151q 第 9 项:等待期间对方占住了会话 → 让出,不中止它
      if (slotHasLiveShell(lingering) && lingering.abort?.signal?.aborted) abortedLiveShell = lingering;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (abortedLiveShell) {
      // r151g 安全复审(建议 5):不再无条件等满 4 秒,但必须区分"泵收尾"与"进程真退"。
      // finishSlot 在生成器结束时就置 pumpEnded 并把 exitCode 补成 0 —— 对带活后台命令的槽,这两个
      // 信号都早于 CLI 进程真正退出(实测 SIGTERM 后再拖 1–2 秒),拿它们当退出判据会在旧进程还活着
      // 时起新 --resume(E10 验收锁这条)。这类槽没有可观察的进程退出句柄,只能按原有 4 秒上限兜;
      // 没有活后台命令的槽:泵一收尾/exitCode 一落就立即退出,不再白等满 4 秒。
      if (slotHasLiveShell(abortedLiveShell)) {
        while (Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
        if (!lingering) lingering = abortedLiveShell;
      } else {
        const settled = () => abortedLiveShell.pumpEnded || abortedLiveShell.exitCode !== null;
        while (!settled() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
        if (!settled() && !lingering) lingering = abortedLiveShell;
      }
    }
    // r151g 安全复审(建议 5):deadline 边界上 lingering 仍可能"带活 shell 且未发起中止"。铁律不变:误杀不可恢复 >
    // 双 resume 竞争 —— 不杀它。r199:走到这里的只会是还能接消息、到点仍在忙的进程(不再接消息的已被 tearingDown 跳过),
    // 不中止它,由建进程前的硬闸回 409(这一轮还在运行),不另起第二个进程与它并存。
    if (lingering && slotHasLiveShell(lingering) && !lingering.abort?.signal?.aborted) lingering = null;
    // r196:后台排空(queuedDrain)同样不中止还能接消息、到点仍在忙的进程 —— 页面依据的是轮询结果,判断不了请求到达那一刻
    // 这一轮是不是刚开始(命令行自己续跑、别的页面刚发);交给硬闸回新形态 409,页面留队稍后再发。
    if (lingering && queuedDrain && slotUsable(lingering)) lingering = null;
    // r151q 第 9 项:强制中止之前最后核对一次 —— 绝不中止对方(用户请求不中止内部回合,含它只差输入预测的收尾窗;
    // 内部回合不中止用户回合)。要中止的正是内部回合自己的槽、又还没进入关闭 → 让出(409),不中止。
    const abortForbiddenNow = () => heldByOther() || (!internal && !!lingering?.internalTurn && !lingering.closing);
    let abortForbidden = abortForbiddenNow();
    // r223(接口 3.7):强制中止之前先撤回它交给命令行、还没有终态的编号:逐条 cancelAsyncMessage(并行,整体最多 1.5 秒),不发带
    // cancel_queued 的中断 —— 这里要先知道排队那一轮有没有开始(见 started 就不中止、回 409),带 cancel_queued 的中断在得知之前就会
    // 把命令行刚开始的那一轮打断(hard 停回合照旧用它)。中止只留 enqueue、命令行不再处理它们(调研 R5);先撤回,它们有 cancelled
    // 终态,页面转回本地待发(调研 R19)。撤回让出过事件循环,回来按同一条件再核对一次。
    const lingeringQueued = lingering && !abortForbidden ? pendingHandoffs({ procId: lingering.runId }) : [];
    if (lingeringQueued.length) {
      const withdrawn = await withdrawUuidsOfSlot(lingering.runId, lingeringQueued);
      // r223 修:撤回期间命令行已开始其中的消息(started),或撤回后会话又有排队回合在跑 / 无终态 later 编号(撤回让出过事件循环)
      // → 不中止旧进程:那一轮已经开始,中止了不能重发。用户请求回 409 queued-turn-running(记「用户在等」),内部回合回 CHAT_SESSION_BUSY。
      if (withdrawn.started.length || sessionHasQueuedWork(activeProcesses, sessionId)) return rejectQueuedWork();
      abortForbidden = abortForbiddenNow();
    }
    if (lingering && abortForbidden) return rejectSessionBusy();
    if (lingering) {
      // 走到这里 lingering 已经过活 shell 保护:要么没有活 shell,要么活 shell 但已发起中止、等满 4 秒
      // 仍未退出(未中止的活 shell 已在上面置 null 跳过);都是正在停止/被弃用的进程,强制 abort 是正确
      // 兜底,避免同 sid 双 --resume 抢会话锁。
      lingering.closing = true;
      // r151c 旁路 (b):被后到的请求中止的回合按"收到停止请求"结束(回合结束通知报 stopped,而不是 failed)
      if (lingering.runtimeTurn) lingering.runtimeTurn.stopRequested = true;
      // r151g 项6:回合记录同样记成已停止(两套记录都要置,终态才一致)
      if (lingering.turnRecord) lingering.turnRecord.stopRequested = true;
      try { lingering.abort?.abort(); } catch {}
      try { lingering.input?.close(); } catch {}
      const hardDeadline = Date.now() + 1000;
      while (tearingDown() && Date.now() < hardDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  };
  // r228(方案 1.2a、R15):把消息交给命令行这一步(下面的读回退点 → 复用 / 等旧进程收尾 → 冷启起进程)进会话锁,与同一会话的
  // 文件还原、对话回退排同一队;不锁整个回合:消息推进常驻进程、或冷启的命令行进程起来之后就放锁。新会话(还没有编号)没有记录可锁。
  // 排队超过 30 秒:用户消息回锁给的 503;内部回合与已撤回的消息按会话正忙的既有出口处理(内部回合由调度退回排队)。
  if (sessionId && isSessionIdShape(sessionId)) {
    const lockBusy = await holdSendOpLock(req, sessionId, workingDir);
    if (lockBusy) {
      if (internal || (messageUuid && isMessageWithdrawn(messageUuid))) return rejectSessionBusy();
      dropTurnRecord(turnRecord);
      return res.status(lockBusy.status).json({ ok: false, code: lockBusy.code, error: lockBusy.error });
    }
  }
  // r217(接口 3.3):会话有有效回退点(3.0.6)→ 这次冷启动从回退点续接、不复用常驻进程。没有回退点文件(或格式不合格)时
  // 不读会话记录、不多 await,执行顺序与改动前相同。
  const rewindPoint = sessionId && wellFormedRewindPoint(sessionId) ? await liveRewindPointForSend(sessionId) : null;
  // r223(接口 3.7):入口钩子、读图、读回退点这几处让出过事件循环,进复用与等待段之前再判一次(从这里到复用块选中进程没有 await)。
  if (sessionId && sessionHasQueuedWork(activeProcesses, sessionId)) return rejectQueuedWork();
  if (sessionId && rewindPoint) {
    // 先关掉本会话的常驻空闲进程(做法同复用块里的 'close'),由等待段等它退出;等待期间在忙的进程转成空闲的,同样关掉再等一遍
    // (两遍的结构同下面 r199 的主流程,只是把复用换成关闭)。之后照常过建进程前的硬闸、冷启动。
    closeIdleSessionSlots(sessionId);
    if (await settleSessionSlots(true) === 'handled') return;
    const idleKeeper = findUsableSessionSlot(sessionId);
    if (idleKeeper && idleKeeper.slot.idle && !idleKeeper.slot.reservedBy) {
      closeIdleSessionSlots(sessionId);
      if (await settleSessionSlots(false) === 'handled') return;
    }
  } else if (sessionId) {
    // r199:先试复用空闲进程;不成就等同会话的旧进程收尾(在忙的最多 4 秒)。等到它空闲、还能接消息(没被别的请求选中)
    // → 再走一遍复用,把这条交给它(不另起进程);第二遍只等这一遍里被关掉的进程退出,在忙的不再等,交给下面的硬闸。
    if (await tryReuseIdleSlot() === 'handled') return;
    if (await settleSessionSlots(true) === 'handled') return;
    const keeperNow = findUsableSessionSlot(sessionId);
    if (keeperNow && keeperNow.slot.idle && !keeperNow.slot.reservedBy) {
      if (await tryReuseIdleSlot() === 'handled') return;
      if (await settleSessionSlots(false) === 'handled') return;
    }
  }
  // r250:冷启前异步准备(电脑操控运行时等)。没有注册点时零开销、不 await;view 是这次冷启的只读会话视图。
  // 放在入口复核与起进程之前的同步段之前:准备期间若同会话被别的请求占住,后面几道「会话正忙」闸照常回 409。
  const thirdPartyProvider = !sessionIsOfficial;
  // r376: 单会话独立绑定时先按需启动对应协议本地代理、校验 providerRevision、注册隔离路由与构造 29 键覆写层
  let isolatedRouteReg = null;
  let providerEnvOverlay = null;
  const cleanupIsolatedRouteOnAbort = () => {
    if (isolatedRouteReg?.routeId) {
      try { revokeRouteById(isolatedRouteReg.routeId, { abortInFlight: true }); } catch {}
      isolatedRouteReg = null;
    }
  };
  if (sessionRuntimeCtx.mode === 'session') {
    if (!sessionRuntimeCtx.isOfficial) {
      const started = await ensureProxyStarted(sessionRuntimeCtx.descriptor.protocol);
      if (!started.ok) {
        releaseInternalColdStart(req);
        dropTurnRecord(turnRecord);
        return res.status(started.status).json({ ok: false, code: started.code, error: started.error });
      }
      if (getProviderRevision(sessionRuntimeCtx.providerId) !== sessionRuntimeCtx.expectedRevision) {
        releaseInternalColdStart(req);
        dropTurnRecord(turnRecord);
        return res.status(409).json({ ok: false, code: 'SESSION_PROVIDER_UNAVAILABLE', error: '服务商配置已变更，请重新确认绑定' });
      }
      const reg = registerIsolatedRoute({
        protocol: sessionRuntimeCtx.descriptor.protocol,
        boundPort: started.port,
        providerId: sessionRuntimeCtx.providerId,
        providerFp: sessionRuntimeCtx.providerFp,
        upstream: sessionRuntimeCtx.upstreamForProxy,
        customHeaders: sessionRuntimeCtx.customHeaders,
        kind: 'session',
        sessionId: sessionId || effectiveDraftId,
      });
      if (!reg.ok) {
        releaseInternalColdStart(req);
        dropTurnRecord(turnRecord);
        return res.status(reg.status).json({ ok: false, code: reg.code, error: reg.error });
      }
      isolatedRouteReg = reg;
      // r376 安全铁律：单会话隔离路由（/p/<capToken> 与 reqSecret）严格经由 options.settings(initialize) 或 0o600 私有 --settings 文件传递，严禁写入 childEnv 或 argv
      // r376 (M4): 单会话第三方独立按 readThirdPartyAutoSync() 与本会话 descriptor 派生自动审核变量与归因头，绝不透传全局 childEnv.CLAUDE_CODE_AUTO_MODE_*
      providerEnvOverlay = buildSessionProviderEnvOverlay({
        runtimeCtx: sessionRuntimeCtx,
        proxyBaseUrl: reg.proxyBaseUrl,
        reqSecret: reg.reqSecret,
        model,
        promptCacheOn: resolveSnapshotOn(sessionRuntimeCtx),
        thirdPartyAutoEnabled: readThirdPartyAutoSync(),
      });
    } else {
      providerEnvOverlay = buildSessionProviderEnvOverlay({
        runtimeCtx: sessionRuntimeCtx,
        model,
        promptCacheOn: false,
      });
    }
  }
  let preparedSession = null;
  if (hasRuntimeHook('prepareProcess')) {
    const draftId = effectiveDraftId;
    preparedSession = await runPrepareSessionHooks(Object.freeze({
      sessionId: sessionId || null, draftId, cwd: workingDir, model, thirdPartyProvider, guiMode: chosenMode,
      headless: internal?.headless === true,
    }));
  }
  // prepare 之后被放弃的冷启:通知钩子撤掉它准备的资源(没走到建槽/起进程),并回滚已注册路由。
  const abortPreparedSession = () => {
    cleanupIsolatedRouteOnAbort();
    if (!preparedSession || !hasRuntimeHook('processEnded')) return;
    callRuntimeHook('processEnded', { procId: null, sessionId: sessionId || null, query: null, reason: 'aborted', prepared: preparedSession });
  };
  // r376 (M2): 经过多个 await（含 prepareProcess）后、进入同步挂载槽位前复核最新绑定一致性与存储/密钥完好；
  // 期间若发生损坏或绑定漂移/配置变更，立即回滚已建隔离路由并返 409，严禁静默按旧快照挂槽启动。
  if (sessionId || effectiveDraftId) {
    let recheckedCtx;
    try {
      recheckedCtx = await resolveSessionRuntimeContext({
        sessionId: sessionId || null,
        draftId: effectiveDraftId,
        requestedModel: requestedModel || null,
      });
    } catch (err) {
      abortPreparedSession();
      releaseInternalColdStart(req);
      dropTurnRecord(turnRecord);
      if (isSessionProviderError(err)) {
        return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
      }
      return res.status(500).json({ ok: false, code: 'SESSION_PROVIDER_RESOLVE_FAILED', error: '复核会话服务商配置失败' });
    }
    const bindingDrifted = (
      recheckedCtx.mode !== sessionRuntimeCtx.mode
      || (recheckedCtx.providerId || null) !== (sessionRuntimeCtx.providerId || null)
      || (recheckedCtx.providerFp || '') !== (sessionRuntimeCtx.providerFp || '')
      || (recheckedCtx.configSnapshotHash || null) !== (sessionRuntimeCtx.configSnapshotHash || null)
      || Boolean(recheckedCtx.isOfficial) !== Boolean(sessionRuntimeCtx.isOfficial)
      || (sessionRuntimeCtx.mode === 'session'
        && !sessionRuntimeCtx.isOfficial
        && getProviderRevision(sessionRuntimeCtx.providerId) !== sessionRuntimeCtx.expectedRevision)
    );
    if (bindingDrifted) {
      abortPreparedSession();
      releaseInternalColdStart(req);
      dropTurnRecord(turnRecord);
      return res.status(409).json({ ok: false, code: 'SESSION_PROVIDER_UNAVAILABLE', error: '服务商绑定或配置在启动期间已变更，请重新发送' });
    }
  }
  // r151d:入口钩子要求的话在建进程之前再核对一次(跨会话自动处理:等旧进程退出 / 冷启准备期间切了档就不起回合、退回排队重判)。
  // 从这里到下面回合开始通知之间没有 await:通过了,回合就按此刻的档位开始。
  const recheckOut = runEntryRecheck(entry);
  if (recheckOut) {
    abortPreparedSession();
    releaseInternalColdStart(req);
    dropTurnRecord(turnRecord);
    return res.status(recheckOut.reject.status).json(recheckOut.reject.body);
  }
  // r216:起进程之前最后查一次撤回登记,放在下面几道「会话正忙」判断之前(撤回优先于忙碌)。从这里到推入没有 await,
  // 与回退判定在同一个事件循环里互斥:判定在先 → 这里拒;推入在先 → 判定时看到回合在跑。
  if (preparedSession && messageUuid && isMessageWithdrawn(messageUuid)) abortPreparedSession();
  if (messageUuid && isMessageWithdrawn(messageUuid)) return rejectWithdrawn();
  // r151g 项3:等旧进程退出的这几秒里,同一会话可能有别的请求选中了槽(占位)→ 同样 409,不另起进程。
  // r151q 第 9 项:强制中止之后那 1 秒里对方才占住会话的,同样让出(用户请求让内部回合,内部回合让用户回合)。
  if (sessionId && (sessionSlotReserved(sessionId)
    || (internal ? findBusySlot(activeProcesses, sessionId) : sessionHeldByInternalTurn(sessionId)))) {
    abortPreparedSession();
    return rejectSessionBusy();
  }
  // r199 硬闸:同会话还有能接新消息的进程 → 不另起第二个(一个会话同一时间只有一个能接新消息的进程,否则后面的消息
  // 落到哪个进程,模型就只看到那个进程自己的那份上下文)。它在忙(前面已等过约 4 秒,手上的 Bash 命令不能中止)→ 用户
  // 请求回新形态 409(reason + pid;页面排队,这一轮结束后自动发给同一个进程);它空闲(被别的请求先选中,或第二遍
  // 之后才空闲)→ 旧形态 409。内部回合一律旧形态。从这里到 activeProcesses.set 之间没有 await。
  const keeper = sessionId ? findUsableSessionSlot(sessionId) : null;
  if (keeper) {
    abortPreparedSession();
    const running = !keeper.slot.idle;
    return rejectSessionBusy(!internal && running ? { reason: 'session-turn-running', pid: keeper.pid } : null);
  }
  // r151g 项2:等旧进程退出的这几秒让出过事件循环 —— 建 slot 之前按会话的切档代数再比对一次(从这里到
  // activeProcesses.set 之间没有 await)。代数变了且拿到确认档位 → 用"那次切档之后界面所示的档位"起
  // 回合(并跳过本条请求的 auto 降级);拿不到确认档位就保持请求档位,不覆盖。
  applyModeGeneration();
  // r345: 冷启提交点重读最新支线内存记录，锁定最新 noTools 与最终生效权限档位上限（不可读 Fail-Closed 500）。
  if (sessionId) {
    let latestBranchCold = null;
    try {
      latestBranchCold = getSideBranchSync(sessionId);
    } catch {
      abortPreparedSession();
      releaseInternalColdStart(req);
      dropTurnRecord(turnRecord);
      return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '支线元数据读取失败' });
    }
    // r365: 冷启提交点无条件重算 effectiveNoTools——若原 noTools:true 支线在等待冷启期间已并发升格解绑，立即恢复完整工具并重算 coldCompatKey。
    effectiveNoTools = Boolean(latestBranchCold?.noTools === true || req.body?.noTools === true);
    if (latestBranchCold) {
      const ceilCold = checkBranchPermissionCeiling(latestBranchCold, chosenMode);
      if (!ceilCold.ok) {
        abortPreparedSession();
        releaseInternalColdStart(req);
        dropTurnRecord(turnRecord);
        return res.status(ceilCold.status).json({ ok: false, code: ceilCold.code, error: ceilCold.error });
      }
    }
  }
  // r345: 若冷启等待阶段并发收紧为 noTools:true（含热复用转冷启路径），同步重算 compatKey，避免槽键缺失 noTools:1 导致后续切回 false 时误复用零工具槽。
  const coldCompatKey = effectiveNoTools !== initialReuseNoTools
    ? chatCompatKey({
      workingDir, appendSystemPrompt: effectiveAppendSystemPrompt, promptSuggestions,
      isOfficial: sessionIsOfficial,
      mjOff: mcpjsonOff, mjNone: mcpjsonNoMcp,
      globalRead, dirs: [...dirSet].sort(),
      maxBudgetUsd: budget,
      acw: compatKeyAcwFingerprint(acwSettings, linkedWin),
      ams: sessionCompatAms,
      amm: sessionCompatAmm,
      genui,
      headless: internal?.headless === true,
      denyInsteadOfPrompting,
      disableResponseCompression,
      noTools: effectiveNoTools,
      [COMPAT_WS_PRE]: wsPre,
    })
    : reuseKey;
  // r316: 冷启提交点核销续跑票据并强锁定 chosenMode === 'auto'（此前所有 409 busy 均不会焚票）。
  if (!commitContinuationTicketOrReject()) {
    abortPreparedSession();
    releaseInternalColdStart(req);
    return;
  }

  const procId = 'sdk-' + (++sdkCounter);
  const abort = new AbortController();
  const input = makeInputQueue();
  const slot = {
    proc: null,           // SDK 自管子进程,无直接 proc 句柄(stop 走 interrupt/abort)
    query: null,
    input,
    abort,
    earlyLines: [],
    earlyOverflowed: false, // r68:earlyLines 触顶丢过尾部(回放不完整),attach 时告知客户端
    earlyErrors: [],
    listeners: new Set(), // 活跃 SSE 写函数(attach 加,断连删)
    // 活跃 SSE 连接句柄 { onLine, end }。listeners 只有写函数、没法主动关掉老响应,
    // 新连接接管时需要它逐个 end(见 claimAttach)。
    attachments: new Set(),
    exitCode: null,
    pumpEnded: false,
    attached: false,
    attachToken: 0,     // 当前 attach 持有者的序号,close 回调据此判断该不该让位
    sessionId: sessionId || null,
    presetSessionId: (!sessionId && typeof internal?.newSessionId === 'string' && internal.newSessionId) ? internal.newSessionId : null,
    internalOnInit: typeof internal?.onInit === 'function' ? internal.onInit : null,
    internalOnExit: typeof internal?.onExit === 'function' ? internal.onExit : null,
    // draft 发起的流带客户端 draftId:init 前用户切走再切回时,轮询按它找回本进程
    // reattach(僵尸 draft 修复,fable 审计第5项)。init 后 sessionId 就位,它只是冗余。
    draftId: (!sessionId && typeof req.body?.draftId === 'string' && req.body.draftId) ? req.body.draftId : null,
    cwd: workingDir,
    // r219:cwd 对应的会话目录名(命令行的换算)与它对应的 cwd,由下面推入首条消息之后、启动命令行之前取一次;超时保持 null,
    // 之后用到时重算(见 slotProjectDirName)。
    projectDirName: null,
    projectDirNameFor: null,
    model,
    // R13:运行身份与事件序号。runId 恒等于 pid(本服务的"运行实例"就是它);seq 在该 pid
    // 的整个生命期内单调递增(跨回合不重置,客户端游标因此不会倒退);eventLog 是最近
    // EVENT_LOG_MAX 个已盖章事件的环形窗,带游标的重连按 seq 从这里重放。
    runId: procId,
    seq: 0,
    eventLog: [],
    turnRecord: null,   // 本 slot 当前那一回合的 R13 记录(bindTurnRecord 写入)
    lastResultError: false, // 本回合最后一个 result 是不是错误终态(结算 completed/failed 用)
    // R13 初始化超时(冷启路径):turnSawLine=本回合进程开口过;startupTimer=15s 超时表;
    // startWaiters=等在 POST 响应上的唤醒器(见 armTurnStartup/waitTurnStartup)。
    turnSawLine: false,
    startTimedOut: false,
    startupTimer: null,
    startWaiters: [],
    // R8-4:进程内当前生效模型(spawn 时=options.model 实际值;复用路径 setModel 成功后
    // 更新)。compatKey 已不含 model,复用对账全靠它。
    currentModel: model,
    // r237:进程内当前思考强度(spawn 时 = options.effort,不传为 null 即「默认」;复用路径 applyFlagSettings 成功后更新,
    // 超时记成 undefined = 未知)。兼容键不含强度,复用对账全靠它。
    currentEffort: wantEffort,
    promptPreview: turnPreview,
    // r151g 项2:用生效后的界面档位(chosenMode 可能已被切档代数比对改过),与 guiMode 同一口径。
    permissionMode: chosenMode,
    guiMode: chosenMode,
    autoDowngrade: autoGate.downgraded,   // r151a:服务端门控降级,init 到达时补发一条带 reason 的 mode_mismatch
    // r151a:本进程连的是不是第三方端点(T-Y10 两条收紧的前置条件)。provider 一变 settings 指纹就变,不会复用到这个槽。
    thirdPartyProvider,
    // r376: 单会话服务商隔离元数据（供热复用守卫、孤儿 TTL、路由吊销中止与 /context 复合键使用）
    providerMode: sessionRuntimeCtx.mode,
    providerId: sessionRuntimeCtx.providerId || null,
    providerFp: sessionRuntimeCtx.providerFp || '',
    providerSnapshotHash: sessionRuntimeCtx.configSnapshotHash || null,
    providerRouteId: isolatedRouteReg?.routeId || null,
    providerRevision: sessionRuntimeCtx.expectedRevision || 0,
    noVisionFn: sessionNoVision,
    terminateReason: null,
    draftInFlightHeld: takeDraftInFlightOwnership(),
    // r250:冷启前 prepareProcess 钩子合并出的准备结果(sessionOptions 经 view.prepared 读它)。
    preparedSession,
    startedAt: Date.now(),
    turnUnread: true, // r177:本回合开始以来还没有连接读过事件(见 replayCompleteNotice)
    // #26 会话常驻状态
    idle: false,             // 回合间保活等待下一条消息
    closing: false,          // 收尾中(stop/删除/配置变化),finalize 不得转 idle
    sdkMode: sdkPermMode,    // SDK 层权限模式(plan 热切时同步)
    compatKey: coldCompatKey, // 复用兼容键(含 settings.json mtime 及冷启提交点最新 noTools)
    keepAlive: wantKeepAlive,
    turnSubagentSeen: false, // 本回合是否起过子代理(关流去抖判据,回合级重置)
    revived: false,          // 本回合是否经复活守卫从 idle 翻回活跃(看门狗判据,回合级重置)
    retryWaitUntil: 0,       // r313:api_retry 限流等待保护窗截止时间戳(毫秒)
    cliVersion: null,        // r313:本进程实际 CLI 版本三元组(用于区分 >=2.1.358 必回执与旧 CLI 缺省)
    idleTimer: null,
    bgGraceTimer: null,      // r214:常驻关的空闲进程处在关输入前的收尾宽限里时,与 idleTimer 是同一个句柄(见 inBgTaskCloseGrace)
    // 停止兜底定时器(/stop 的 abort 兜底 setTimeout 句柄)+ 回合世代计数。回合级:复用一个
    // idle slot 时 turnEpoch 自增,上一回合武装的 stopTimer 回调进门先比对 capturedEpoch,
    // 不等即 no-op —— 即便 clear 没赶上也绝不误伤已被复用成新回合的 slot(H2 根治)。
    stopTimer: null,
    turnEpoch: 0,
    // 停止链路 #1:在飞子代理/后台任务薄记 { task_id → { toolUseId, kind } }。task_started 加、
    // task_notification / task_updated(终态) 删。kind 三分:'shell'(Bash run_in_background,
    // 选择性停止时保留)/'subagent'(带 subagent_type,停)/'unknown'(缺字段,防漏一并停)。
    // stop 时按 kind 决定 stopTask 目标与 abort 抑制;空→行为与改动前逐字节一致(零回归底座)。
    // 跨回合存活,不随回合级状态重置。
    liveTasks: new Map(),
    // r317:按 runId 追踪活工作流、工作流内层子代理及已收尾内层子代理(均设 FIFO 上限并在 finishSlot 清空)。
    activeWorkflowRuns: new Map(),
    wfInnerAgents: new Map(),
    finishedWfAgents: new Map(),
    // R12:本运行内已收尾任务的终态簿记 { tool_use_id → 'completed'|'failed'|'stopped' }。
    // liveTasks 只在任务在飞时记得住它,task_notification 一到就删 —— 用户按下"停止"时若任务
    // 恰好刚收尾,就没有任何地方能回答"它到底怎么结束的"。纯查询旁路,绝不参与停止时序。
    finishedTasks: new Map(),
    // Bash run_in_background 的 tool_use_id 集合:task_started 的 task_type==='local_bash' 是
    // shell 直接判据,此集合是双保险(第三方/旧版 CLI 缺 task_type 时按 tool_use_id 反查)。
    bgBashToolIds: new Set(),
    // 批A level 信号(background_tasks_changed)。lastLevelAt:最近一次收到该信号的时刻 ——
    // 看门狗 R1 降级支据此切换(仅非 shell,见 hasCurrentEpochNonShellTask);0 = 从没收到过
    // (旧版 CLI 不发)。lastLevelSig:上次广播的存活集签名,用于去重。都随进程重建而重置,
    // 这就是"进程重启重置空集"的落点。
    lastLevelAt: 0,
    lastLevelSig: null,
    // F2 cron 保活:在飞的 CronCreate tool_use id(等 tool_result 判成败)、
    // 保活截止时刻(0=无)、本回合见过 CronDelete 待其 tool_result 落地。见 applyCronSignals。
    cronToolIds: new Set(),
    cronHoldUntil: 0,
    cronPendingDelete: false,
    // 同一 slot 内的 steer 本地接纳回执。随 slot 完整 dispose 释放；不做 TTL/跨进程复用。
    steerReceipts: new Map(),
    // r223(接口 3.6、3.7):判 started 是新一轮还是并入的标记(见 queueStartKind);排队回合在跑(later 编号开的这一轮,到它的 result 为止)。
    queueMark: 'idle',
    queuedTurn: false,
    cliPid: null,            // r223 第二批第 18 条:开发包起的命令行进程号(onProcessSpawned),核对接口排除自己的登记用
    cliInitSeen: false,      // r223 第三批第 27 条:进程是否已输出过 system/init(之前不按能力表判旧版,见 pushToBusySlot)
    cliInitPending: false,   // r318:SDK initialize 控制握手是否仍在进行中
    reloadingPlugins: false, // r318:是否正在执行安全热重载(防重复并发热重载)
    pluginReloadTimedOut: false, // r318:单槽热重载超时退池标志(晚到结果绝不回写 compatKey)
    cancelQueuedInterrupt: null, // r223 修:最近一次带 cancel_queued 的中断的记号(registerLedgerSlot 发出时置,hard 停回合读)
    // r151q 第 9 项 (a):本回合是不是内部回合(跨会话自动处理)且还在跑。复用开新回合时重写,回合收尾时清掉。
    internalTurn: !!internal,
    // 本回合来源('internal' = 跨会话自动处理 / 'user'),只在开回合时写:回合收尾后主 agent 复活续跑,据此把 internalTurn 写回。
    turnSource: internal ? 'internal' : 'user',
    // 本回合已收尾、主 agent 随后可能续跑(settleSlotTurn 置上,开回合时清;消息泵见到续跑内容时据此写回 internalTurn)
    turnSettled: false,
    // 本回合收到过停止请求(applyStop 置上,开回合时清;回合钩子没挂接、没有 runtimeTurn 时也有):续跑时据此不写回 internalTurn
    turnStopRequested: false,
    // 跨会话回合里有没有用户消息被 409 过(收尾时据此给"用户在等"续期,见 settleSlotTurn);冷启占位期被拒的,开回合时标记还没到期。
    userWaitedDuringTurn: !!internal && userWaitingOnSession(sessionId),
    headless: internal?.headless === true,
    noTools: effectiveNoTools,
    retireAfterTurn: false,
    headlessDenyCount: 0,
    internalGuard: internal?.guard
      ? { ...internal.guard, allowedToolUseId: internal.guard.allowedToolUseId ?? null }
      : null,
    workspaceDirs: [workingDir, ...dirSet],
    flagAllowRules: [],
    flagSettingsChain: Promise.resolve(),
    turnToolUses: new Map(),
    turnStepSeq: 0,
    turnLastAssistantMsgId: null,
    turnSucceededStepSeq: -1,
    turnClassifierHandledStep: -1,
    turnBlockedDenials: new Map(),
    activeContinuation: contCtx.state ? { denialId: contCtx.state.denialId, fp: contCtx.state.fp } : null,
    normalFinishClose: false,
    replacingForRebuild: false,
    pumpFailed: false,
    sdkSessionState: null,
    lastBroadcastStateSid: null,
    metricsTracker: new TurnMetricsTracker(),
    recentDialogue: [],
    lastPromptSuggestionsPref: promptSuggestions,
    isManualCompactTurn: isManualCompactPrompt(turnPrompt),
    suggestOn: false,
    pendingPredictSnapshot: null,
  };
  pushSlotRecentDialogue(slot, 'user', turnPrompt, { uuid: messageUuid });
  slot.metricsTracker.startTurn(Date.now(), { isCompact: isManualCompactPrompt(turnPrompt) });
  activeProcesses.set(procId, slot);
  // r376 (M2/M5): 槽位已挂入 activeProcesses（idle:false 接管忙碌态），同步释放冷启短占位并清除待重建标记
  releaseColdStartEarly?.();
  if (sessionId) markSessionSlotStarted(sessionId);
  registerLedgerSlot(procId, slot); // r217:向交付账本登记本进程的原生撤回
  // r151q 第 9 项:槽已登记(上面到这里没有 await),内部回合的占住由槽接替,撤掉冷启占位;起的是用户回合就清掉"用户在等"。
  releaseInternalColdStart(req);
  if (!internal) clearUserWaiting(sessionId);
  slot.nulWatcher = startWinNulWatcher(workingDir);
  if (turnRecord) bindTurnRecord(turnRecord, procId, slot); // R13:本回合的权威身份就此落位
  notifyTurnStart(slot, procId, false, turnTag, req, turnParams); // r151b:回合开始(没挂接 = 跳过)

  // 首条用户消息(streaming-input);保持 input 打开作 control 通道。
  // r217(接口 3.0.2):①撤回登记在起进程之前已查 → ②记交付账本 → ③推入,从那次检查到这里没有 await;推入抛错撤销账本记录。
  if (messageUuid) beginHandoff(messageUuid, { sessionId: sessionId || null, procId });
  try {
    input.push(userTurnMessage(turnContent, messageUuid, { humanOrigin: Boolean(contCtx.state) }));
  } catch (err) {
    slot.activeContinuation = null;
    if (messageUuid) abortHandoff(messageUuid);
    throw err;
  }
  // r219:会话目录名在这里取一次存到 slot 上(回合结束的广播是同步的,读不到异步结果)。放在槽登记(activeProcesses.set)与首条
  // 消息推入之后、启动命令行之前:同一会话的并发请求在这期间已经看得到这个槽(在忙),不会另起进程(R3);查撤回登记到推入之间
  // 仍没有 await(r217)。平时是一次微秒级的 realpath,盘卡住时最多等 500 ms;超时 slot 上保持 null、之后用到时重算。
  // win32 不取(照改前:广播按原 cwd、其余按 canonicalCwd 只做替换),这里不让出事件循环。
  if (process.platform !== 'win32') await slotProjectDirName(slot);

  const appendText = composeAppendSystemPrompt(effectiveAppendSystemPrompt);
  const fullAppend = composeGenuiAppend(appendText, genui);
  const systemPrompt = fullAppend
    ? { type: 'preset', preset: 'claude_code', append: fullAppend }
    : { type: 'preset', preset: 'claude_code' };
  // r104:原「缓存优化」开关(把动态段移出系统提示的那个 CLI flag)已移除 —— 真机 A/B
  // (DeepSeek,冷启动 + git 状态变化)测得单独开第 2 轮命中 0.0%,与静态系统提示快照
  // 同开也不加分,能力并入快照。老客户端仍可能带对应请求字段,静默忽略。

  // r250:query 对象就绪 / 进程收尾通知(电脑操控等经钩子按 procId 登记重连接口与吊销令牌)。
  const notifyProcessStarted = (qq) => {
    if (!hasRuntimeHook('processStarted')) return;
    callRuntimeHook('processStarted', { procId, query: qq, sessionId: slot.sessionId || null, prepared: slot.preparedSession || null });
  };
  const claudePath = resolveUserClaude();
  const cliVer = await getSdkCliVersion(claudePath);
  slot.cliVersion = Array.isArray(cliVer) ? cliVer : null;
  const delivery = resolveDeliveryModes(cliVer);
  // R13 / r313:前置路径/版本探测完成后、临近起子进程前统一武装 15s 启动超时，与 initTimer 共用同一截止时刻。
  const startupDeadline = Date.now() + CHAT_START_TIMEOUT_MS;
  slot.startupDeadline = startupDeadline;
  armTurnStartup(slot, Math.max(100, startupDeadline - Date.now()));
  const options = {
    model,
    ...mcpjsonStrict,
    // 新模型(Fable5/Opus4.8·4.7/Sonnet5)默认 adaptive 思考的 display 是 omitted(不回摘要),
    // GUI 就看不到思考内容。显式设 display:'summarized' 让其返回思考摘要;老模型本就 summarized,
    // 设了无副作用。摘要由旁路模型生成、不计入用户 token 计费,恒定常量对所有请求一致(不进 compatKey)。
    thinking: { type: 'adaptive', display: 'summarized' },
    // 默认 SDK 不带 Claude Code 系统提示 → 必须显式 preset 才复刻 CLI 行为(工具集/CLAUDE.md 等)。
    systemPrompt,
    // 必须含 user/project/local 才加载 settings.json(=第三方 provider 配置)与 CLAUDE.md。
    settingSources: ['user', 'project', 'local'],
    includePartialMessages: true,
    // 子代理的 text/thinking 整条转发(带 parent_tool_use_id)。默认只发 tool_use/tool_result,
    // 够做心跳计数但监控面板里的子代理没有正文,只能看到工具名。非逐 token:每条 assistant
    // 消息一次(1-3KB),客户端按 parent_tool_use_id 分流进 activeAgents 后 continue,
    // 不进主消息流、不打穿 MessageList 的 memo(见 App.jsx 的 assistant 快照分支)。
    forwardSubagentText: true,
    // 运行中的子代理每 ~30s 由其自身模型+缓存分叉出一句现在时进度描述,经 task_progress
    // 的 summary 字段发回(跑不满 30s 的子代理不出摘要,属正常)。
    agentProgressSummaries: true,
    // r114:停止只停本回合派出的任务,跨回合还活着的后台子代理/工作流不被连带杀。
    // 必须写在 options 字面量里(不是条件分支):CLI 只认 true、没有"取消声明"的路径,
    // 重初始化时该键被归为 lost —— 每次新建 query() 都得重新带上;某条路径漏带就静默
    // 回到 fail-closed 的"interrupt 杀光后台"。恒定常量,不进 chatCompatKey。
    // 老 CLI(2.1.191)收到这个未知键实测不报错,故不设版本门。
    perTaskStopAffordance: true,
    // r316: 非无人值守人工交互会话冷启统一声明 askWhenAutoModeCannotCheck: true（经 initialize 帧传递，不增 CLI 标志，旧 CLI 忽略）；无人值守绝不声明。
    ...(slot.headless === true ? {} : { askWhenAutoModeCannotCheck: true }),
    // r228(方案 1.1):开启命令行原生文件快照(rewindFiles 靠它,不依赖 git)。写法同上一项,不进 chatCompatKey。
    enableFileCheckpointing: true,
    permissionMode: sdkPermMode,
    // r225:每个会话起进程都带全部放行能力,回合中切到「放任」立即生效(不带时命令行拒绝切档)。工作区设置与子代理设置抬不高档位
    // (方案 9.6 G1–G3 实测);剩下的途径「始终允许」回传切档建议已由 buildAlwaysAllowUpdates 白名单关掉,另有执行前检查的提权守卫。
    allowDangerouslySkipPermissions: true,
    canUseTool: makeCanUseTool(slot),
    // MCP 服务器要用户填表(elicitation)。走与授权卡同一张挂起表 → 停止/进程退出的清卡
    // 对它天然生效。不自设超时:撤单权在 MCP 服务器(默认 60s),到点经 opts.signal 撤卡。
    // 只有外部 stdio/http server 会发,SDK 进程内 server 不支持该能力。
    onElicitation: (request, opts = {}) => (
      slot.headless === true
        ? Promise.resolve({ action: 'cancel' })
        : requestElicitation({
          ...request, sessionId: slot.sessionId, cwd: slot.cwd, procId: slot.runId, signal: opts.signal,
        })
    ),
    // CLI 要宿主渲染阻塞对话框。onUserDialog 与 supportedDialogKinds 必须成对给:
    // 只给 kinds 不给回调 SDK 在选项入口就抛;只给回调不声明 kind 则 CLI 一条都不发
    // (失败闭合:未声明的 kind 退回无对话框行为,拒答就是经典报错结束回合)。
    onUserDialog: (request, opts = {}) => (
      slot.headless === true
        ? Promise.resolve({ behavior: 'cancelled' })
        : request?.dialogKind === 'refusal_fallback_prompt'
          ? requestUserDialog({ ...request, sessionId: slot.sessionId, cwd: slot.cwd, procId: slot.runId, signal: opts.signal })
          // 协议要求:认不出的 kind 必须回 cancelled,CLI 据此走该对话框的默认行为。
          : Promise.resolve({ behavior: 'cancelled' })
    ),
    supportedDialogKinds: ['refusal_fallback_prompt'],
    // 返回 {continue:true} 的 no-op PreToolUse hook。注:曾以为它修 "Stream closed",经 opus
    // 实证那是误判(真因是子代理打穿 canUseTool 通道,见 disallowedTools 那段);此 hook 对
    // TS 无实质作用(官方那条"需 dummy hook"只针对 Python)。保留作无害保险(保持流活性)。
    hooks: {
      // r151a T-Y10 ②:第三方 auto 档下命中危险命令规则的 Bash → ask(交给 canUseTool 弹卡);其余照旧 continue。
      // r225:原生三档的执行前检查也在这个回调里(见 makePreToolUseHook);时限 30 秒,超时命令行不执行这次调用。
      PreToolUse: [{ hooks: [makePreToolUseHook(slot)], timeout: PRE_TOOL_USE_MATCHER_TIMEOUT_S }],
      // 曾在此注册 TeammateIdle hook 广播「待命」态。实测(SDK 0.3.191 / claude 2.1.220,
      // 含命名 agent + SendMessage 排队 + 长任务三组 probe)全程零触发:二进制里该 hook 被
      // in-process teammate 的 AsyncLocalStorage 上下文门控,SDK 起的 local_agent 走的是
      // SubagentStart/SubagentStop 分支,永不进 teammate 分支 → 整条待命链路是死代码,已删。
    },
    cwd: workingDir,
    env: childEnv,
    // .sort():Set 的插入序让同一组目录在不同会话里顺序不同 → 系统提示里的目录列表不同 →
    // 跨会话前缀缓存不共享(缓存是账号级前缀匹配,不是会话级)。上面 chatCompatKey 的 dirs
    // 本就是 [...dirSet].sort(),改完两边口径才一致(改前是"键排序、实参不排序")。
    additionalDirectories: [...dirSet].sort(),
    abortController: abort,
    stderr: (d) => { const t = String(d).trim(); if (t) deliverLine(slot, JSON.stringify({ type: 'stderr', text: t })); },
    // r223 第二批第 18 条:记下这个进程起的命令行的进程号。核对接口据此认出命令行登记(<配置目录>/sessions/<pid>.json)里哪一份
    // 是本后端自己起的空闲常驻进程,不当作别处在跑的命令行。开发包 0.3.318 在起进程后同步调用这个选项(类型声明里没有它,
    // 由单测 check-r223-sdk-exit-hook 钉住);开发包不再调用时 cliPid 留空,登记照常算(核对偏保守,不会误放行)。
    onProcessSpawned: (pid) => { if (Number.isSafeInteger(pid) && pid > 0) slot.cliPid = pid; },
  };
  if (wantEffort) options.effort = wantEffort;
  if (budget) options.maxBudgetUsd = budget;
  // r249b(接口 3.3) / r312 / r313 / r376:达标 CLI(>=2.1.327)走 settingsDelivery:'initialize' 免写临时文件;
  // 低版本外置 CLI 回退私有 tmp-settings(含 process.pid、0600+wx，零真实上游密钥)或既有 writeSessionSettingsLayer。
  const acw = acwSettings;
  const cliLayer = composeSessionSettingsLayer({ acw, mcpjsonLayer, permissionsLayer, providerEnvOverlay });
  let sessionSettings = { file: null, error: null };
  let requireSettingsApplied = false;
  let isPrivateProviderTmpFile = false;
  if (cliLayer !== null) {
    if (delivery.settingsDelivery === 'initialize') {
      options.settings = cliLayer;
      options.settingsDelivery = 'initialize';
      requireSettingsApplied = Boolean(mcpjsonLayer || permissionsLayer || providerEnvOverlay !== null);
    } else if (providerEnvOverlay !== null) {
      try {
        sessionSettings.file = await writePrivateTmpSettingsFile(cliLayer);
        isPrivateProviderTmpFile = true;
        options.extraArgs = { ...(options.extraArgs || {}), settings: sessionSettings.file };
      } catch (e) {
        sessionSettings.error = settingsWriteError(e, '单会话服务商隔离临时设置文件');
      }
    } else {
      sessionSettings = writeSessionSettingsLayer({ acw, mcpjsonLayer, permissionsLayer });
      if (sessionSettings.file) options.extraArgs = { ...(options.extraArgs || {}), settings: sessionSettings.file };
    }
  }
  const acwTmpFile = sessionSettings.file;
  const cleanupAcwTmpFile = () => {
    if (!acwTmpFile) return;
    if (isPrivateProviderTmpFile) {
      void removeTmpSettingsFileWithRetry(acwTmpFile);
    } else {
      try { unlinkSync(acwTmpFile); } catch {}
    }
  };
  // 手动禁用的 MCP 工具:模型这一回合看不到它们(解决 paper-search crossref 噪音等)。
  const disallowedMcpTools = buildDisallowedMcpTools();
  if (disallowedMcpTools.length) options.disallowedTools = disallowedMcpTools;
  // r225 安全:全局可读 = 只读允许规则(会话级,命令行参数来源),不放宽写。复用键里的 gr 照旧区分开关两种进程。
  if (globalRead) options.allowedTools = [GLOBAL_READ_ALLOW_RULE];
  // 输入预测:统一真值表决定是否走原生 SDK promptSuggestions（旁路增强接管或第三方熔断时 suggestOn=false，零双倍计费与 4s 窗；r376 S4 按单会话 sessionIsOfficial 隔离）。
  const suggestOn = decideTurnPromptSuggest(promptSuggestions, { isOfficialOverride: sessionIsOfficial }).suggestOn;
  slot.suggestOn = suggestOn;
  if (suggestOn) options.promptSuggestions = true;
  // --agent 仅新会话首轮(会话级设定,resume 时传会被拒)。
  if (typeof agent === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(agent) && !sessionId) options.agent = agent;
  if (sessionId) options.resume = sessionId;
  else if (typeof internal?.newSessionId === 'string' && internal.newSessionId) options.sessionId = internal.newSessionId;
  // r217(接口 3.3):冷启动且会话有有效回退点 → 从回退点续接;dropsTurnUuid 不为空(单轮回退)时另带它,由命令行核对丢弃的只有这一轮。
  if (sessionId && rewindPoint) {
    options.resumeSessionAt = rewindPoint.forkAtUuid;
    if (rewindPoint.dropsTurnUuid) options.resumeDropsTurn = rewindPoint.dropsTurnUuid;
  }
  if (claudePath) options.pathToClaudeCodeExecutable = claudePath;
  // r225:同一个命令行此前报过支持 onFailure 才加(见 hookOnFailureKnownSupported);回调出错或返回形态不合规时拦下这次调用。
  if (hookOnFailureKnownSupported(claudePath)) options.hooks.PreToolUse[0].onFailure = 'block';
  // r106:一行日志钉死"这次到底由哪个 claude 在跑"(空 = SDK 自带的旧 CLI)。缓存命中率
  // 忽高忽低、快照 flag 加不加,全取决于它。每个路径只打一次,--version 异步探测。
  logSdkClaudeOnce(claudePath);
  // r89:静态系统提示快照的另一半(见 resolveSnapshotOn)。**必须过版本门**——
  // --system-prompt-snapshot 只有 2.1.25x+ 认,老 CLI 收到直接 `error: unknown option`
  // 退进程(实测 2.1.252),而 settings.json 里的 CARVED_SLATE 对老版本无害,
  // 于是"env 写了但 flag 不能加"是常态,不是异常。extraArgs 用展开合并(上面的 acw
  // settings 键同样是展开写入),两者不互相覆盖。
  if (snapshotFlagOn(claudePath, resolveSnapshotOn(sessionRuntimeCtx))) {
    options.extraArgs = { ...(options.extraArgs || {}), 'system-prompt-snapshot': 'on' };
  }
  // r113 恢复通道:上面这一问若因冷启动争抢探测失败过(Windows 上 Defender 首扫 +
  // resolveClaudeAsync 并发的数秒窗口),失败结论在 HELP_MISS_TTL_MS 后可重探。
  // fire-and-forget:有正文时立即返回零开销,过期时在后台重探,**下一条**消息就能拿到
  // 正确结论,期间不冻 UI。绝不 await —— 它只是优化,不该挡住发送。
  try { primeHelpCache(claudePath).catch(() => {}); } catch {}

  // 每条消息都打完整结构体(含 cwd/提示词片段)——默认噪声且日志转发时算轻微信息泄漏。
  // 仅 DEBUG 下打印。
  if (process.env.DEBUG || process.env.CGUI_DEBUG) {
    console.log('[chat] sdk', JSON.stringify({
      procId, cwd: workingDir, sessionId: sessionId || null, model,
      permissionMode: chosenMode, claudePath: claudePath || '(bundled)',
      promptPreview: String(prompt).slice(0, 60),
    }));
  }

  let emptyMcpError = null;
  if (effectiveNoTools) {
    // r345: 支线「仅对话（零工具）」服务端权威隔离：清空内置工具、严格空 MCP 配置、禁用技能与跳过进程内 MCP 挂接。
    // 若 empty-mcp.json 写盘失败，交由下方启动 try/catch 统一清理槽位、账本与定时器。
    try {
      const emptyMcpPath = await ensureEmptyMcpConfigFile();
      options.tools = [];
      options.strictMcpConfig = true;
      options.mcpServers = {};
      options.extraArgs = {
        ...(options.extraArgs || {}),
        'mcp-config': emptyMcpPath,
        'disable-slash-commands': null,
      };
      delete options.allowedTools;
    } catch {
      emptyMcpError = new Error('支线零工具配置文件初始化失败');
    }
  } else {
    applySessionOptions(slot, options); // r151c:按会话挂工具(没挂接 = 跳过)
  }
  const hasExternalMcp = Boolean(
    options.mcpServers && Object.values(options.mcpServers).some((s) => s && s.type !== 'sdk'),
  );
  let requireMcpApplied = false;
  if (hasExternalMcp) {
    options.mcpServersDelivery = delivery.mcpServersDelivery;
    if (delivery.mcpServersDelivery === 'initialize') requireMcpApplied = true;
    else logMcpArgvFallbackOnce(claudePath);
  }
  // r317:携带受控工具白名单(internalGuard)的内部回合必须强校验 initialize 握手成功(确保 PreToolUse 守卫钩子已注册)才交付首条指令。
  const requireInitVerify = requireSettingsApplied || requireMcpApplied || Boolean(slot.internalGuard);
  let resolveInitVerify = null;
  let rejectInitVerify = null;
  let initVerifySettled = false;
  const initVerifyPromise = requireInitVerify
    ? new Promise((resolve, reject) => { resolveInitVerify = resolve; rejectInitVerify = reject; })
    : null;
  if (initVerifyPromise) initVerifyPromise.catch(() => {});
  const settleInitOk = () => { if (!initVerifySettled) { initVerifySettled = true; resolveInitVerify?.(true); } };
  const settleInitErr = (e) => { if (!initVerifySettled) { initVerifySettled = true; rejectInitVerify?.(e); } };

  let q;
  // r225 第 21 条 / r313:带 onFailure 或需强校验安全设置/受控 MCP 时,首条消息等握手确认通过后才交付。
  const hookBlockOn = () => (options.hooks?.PreToolUse || []).some((mm) => mm?.onFailure === 'block');
  const startQuery = () => {
    if (options.settings !== undefined && options.extraArgs?.settings !== undefined) {
      throw new Error('invariant: options.settings and extraArgs.settings are mutually exclusive');
    }
    const gate = hookBlockOn() ? makeInitGatedInput(input.iterable) : null;
    const activeGate = gate || (requireInitVerify ? makeInitGatedInput(input.iterable) : null);
    const qq = query({ prompt: activeGate ? activeGate.iterable : input.iterable, options });
    let init = null;
    try { init = qq.initializationResult?.() ?? null; } catch {}
    if (init && typeof init.then === 'function') {
      slot.cliInitPending = true;
      const trackedInit = init;
      slot._trackedInit = trackedInit;
      trackedInit.then(
        () => { if (slot._trackedInit === trackedInit) slot.cliInitPending = false; },
        () => { if (slot._trackedInit === trackedInit) slot.cliInitPending = false; },
      );
    } else {
      slot.cliInitPending = false;
    }
    // r225:能力探测(不 await,不挡发送);探到的结果只影响之后新起的进程。
    if (init) init.then((r) => noteHookOnFailureSupport(claudePath, r), () => {});
    if (init) init.then((r) => { const v = parseCliVersion(r?.claude_code_version); if (v) slot.cliVersion = v; }, () => {});
    if (requireInitVerify) {
      const verified = verifyInitHandshake(init, {
        requireSettingsApplied,
        requireMcpApplied,
        shouldIgnoreError: (e) => cliStartPhase && hookBlockOn() && HOOK_ON_FAILURE_REJECTED_RE.test(String(e?.message || '')),
        onOk: settleInitOk,
        onErr: settleInitErr,
      });
      if (activeGate) activeGate.setInit(verified);
    } else {
      if (activeGate) activeGate.setInit(init);
      if (init && cliLayer !== null && delivery.settingsDelivery === 'initialize') {
        init.then((r) => {
          if (r?.settings_applied !== true) {
            console.warn('[chat] initialize 握手未确认应用会话设置层(settings_applied !== true)');
          }
        }, () => {});
      }
    }
    notifyProcessStarted(qq);
    return qq;
  };
  try {
    if (emptyMcpError) throw emptyMcpError; // r345 R7: 零工具空 MCP 配置写盘失败，统一清理槽位与计时器
    if (sessionSettings.error) throw sessionSettings.error; // r249b:带拦截名单的设置文件没写出,不起命令行
    // r376: 建子进程前与挂载槽位前双点同步复核 providerRevision，防止异步写临时文件期间服务商已变更
    if (
      sessionRuntimeCtx.mode === 'session'
      && !sessionRuntimeCtx.isOfficial
      && getProviderRevision(sessionRuntimeCtx.providerId) !== sessionRuntimeCtx.expectedRevision
    ) {
      throw Object.assign(new Error('服务商配置已变更，请重新确认绑定'), { code: 'SESSION_PROVIDER_UNAVAILABLE', status: 409, isProviderRevoked: true });
    }
    q = startQuery();
    if (
      sessionRuntimeCtx.mode === 'session'
      && !sessionRuntimeCtx.isOfficial
      && getProviderRevision(sessionRuntimeCtx.providerId) !== sessionRuntimeCtx.expectedRevision
    ) {
      try { abort.abort(); } catch {}
      try { q?.close?.(); } catch {}
      throw Object.assign(new Error('服务商配置已变更，请重新确认绑定'), { code: 'SESSION_PROVIDER_UNAVAILABLE', status: 409, isProviderRevoked: true });
    }
    slot.query = q;
    if (contCtx.state) contCtx.state.bound = true;
  } catch (err) {
    releaseActiveContinuationToken(slot);
    slot.headless = false;
    slot.headlessDenyCount = 0;
    slot.internalGuard = null;
    slot.pumpEnded = true;
    if (slot.exitCode === null) slot.exitCode = 1;
    emitSessionIdleIfNeeded(slot);
    activeProcesses.delete(procId);
    if (slot.providerRouteId) {
      try { revokeRouteById(slot.providerRouteId, { abortInFlight: true }); } catch {}
      slot.providerRouteId = null;
    }
    if (slot.draftInFlightHeld) {
      try { clearDraftInFlight(slot.draftInFlightHeld); } catch {}
      slot.draftInFlightHeld = null;
    }
    if (typeof slot.internalOnExit === 'function') {
      const fn = slot.internalOnExit;
      slot.internalOnExit = null;
      try { fn({ procId, sessionId: slot.sessionId || null, reason: 'start_failed' }); } catch {}
    }
    if (hasRuntimeHook('processEnded')) {
      callRuntimeHook('processEnded', { procId, sessionId: slot.sessionId || null, query: slot.query || null, reason: 'start_failed', prepared: slot.preparedSession || null });
    }
    // r217:进程没起来 = 首条消息没交给命令行,撤销账本记录、注销撤回函数
    if (messageUuid) abortHandoff(messageUuid);
    unregisterSlot(procId);
    try { slot.nulWatcher?.close(); } catch {}
    if (slot.startupTimer) { clearTimeout(slot.startupTimer); slot.startupTimer = null; } // R13:泵没起,超时表也不留
    dropTurnRecord(turnRecord); // R13:进程没起来 = 该 turn 从未送达,撤记录让同 id 重试能重新开始
    cleanupAcwTmpFile();
    if (err?.isProviderRevoked) {
      return res.status(409).json({ ok: false, code: 'SESSION_PROVIDER_UNAVAILABLE', error: err.message });
    }
    return res.status(500).json({
      ok: false,
      code: 'CHAT_START_FAILED',
      error: `会话进程启动失败：${String(err?.message || '').slice(0, 200)}`,
    });
  }
  // r228(方案 1.2a):首条消息已推进输入、命令行进程已起,槽在进程表里是在忙 —— 消息交出去了,放发送锁(不等初始化与整个回合)。
  releaseSendOpLock(req);

  // 消息泵:迭代 SDK 生成器,逐条转 stream-json 行喂 SSE。
  //
  // 关闭 input(=stdin)的时机是关键 —— stdin 同时是 control 通道,canUseTool 的响应经它回写。
  // 过早关(在"中间 result"上关)会让后续回合的 control 请求写不进去 → CLI 等不到响应 →
  // "Stream closed"、计划/提问卡片弹不出。这是规划模式起子代理后卡片弹不出的真根因(实证:
  // 子代理跑完先吐一个 result、父进程随后再开一回合调 ExitPlanMode/AskUserQuestion;旧代码在
  // 那个中间 result 上就 input.close() 关了 stdin)。而 result 事件没有任何字段能区分"中间/最终"
  // (session_id/subtype/num_turns 实测全一样),唯一可靠信号是时序:最终 result 之后再无事件。
  // 解法:只有"本回合起过子代理"时才对 result 去抖关闭(随后任何事件即取消=还有回合,最终
  // result 后 4s 静默到点才真正关);没起子代理的普通回合只有一个 result,立即关——零延迟、零回归。
  // 同时修好 CG-2(非规划模式"子代理后再要授权"也是同一根因)。
  let closeTimer = null;
  let closeDelayMs = 0; // 本回合 result 分支算出的关流延迟,收摊重武装时复用同一窗口
  // r151u:"取消并重新计时"挂上的那个收尾计时器。closeTimer 仍是它 = 收尾窗已被续跑重新计时过,这时到的输入建议属于更早那个
  // result(续跑还在进行),不触发收尾;result 分支挂上新计时器后两者自然不相等,建议到达照常立即收尾。
  let rearmedCloseTimer = null;
  let lastResultLine = null;
  // r151c:slot.suggestWaitSince = 本回合结果已出、收尾窗只为等输入预测时的结果时刻(result 分支置上);续跑或收尾报完回合结束即清
  const cancelClose = () => { if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } };
  // r214:会话常驻关、收尾时手上还有新鲜活后台任务而转空闲的进程(见 finalize)。手上不再有新鲜活后台任务(判据同 hasFreshLiveTask)
  // 就关输入、让进程自然结束,不等用户设置的空闲回收时长(那是常驻开的规矩)。两处触发:后台任务都结束后挂上的收尾宽限到点
  // (armBgTaskCloseGrace);收尾转空闲时武装的定时器,在手上最晚过新鲜窗的那条过窗时再查(终态通知丢了、一直没有事件的情形)。
  // 已在关闭中(停止、关旧开新、删除)的不碰:关闭方自己掌握关输入的时机(停止要先经输入发 stopTask / interrupt)。返回是否关了。
  const closeIdleWithoutBgTasks = () => {
    if (!slot.idle || slot.keepAlive || slot.closing || slot.pumpEnded) return false;
    if (slot.reloadingPlugins || slot.reservedBy) return false;
    if (hasFreshLiveTask(slot.liveTasks, Date.now())) return false;
    // r223(接口 3.7 ③):还有交给命令行、没有终态的排队消息(finalize 的 holdForQueued)→ 不关:关了输入命令行会先把它们跑完再退,
    // 那一轮的输出没有接流的空闲段可接。调用方照旧再挂一次检查,编号都有终态(开始了 / 撤回了)后照常关。
    // r223 修:为它们保持空闲(从 finalize 转空闲时记的 finishedAt 算)超过 QUEUED_IDLE_HOLD_MAX_MS 仍没有终态 → 照改动前关输入,
    // 记一行日志(进程号与编号个数,不含消息内容)。
    const queuedCount = pendingHandoffs({ procId }).length;
    if (queuedCount) {
      if (Date.now() - (slot.finishedAt || 0) < QUEUED_IDLE_HOLD_MAX_MS) return false;
      console.warn(`[chat] proc ${procId}: ${queuedCount} queued message(s) still pending after ${QUEUED_IDLE_HOLD_MAX_MS / 1000}s idle, closing input`);
    }
    if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
    slot.closing = true;
    try { input.close(); } catch {}
    return true;
  };
  const armBgTaskExpiryCheck = () => {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null;
      // 条目被进度事件续过新鲜度 → 还没过窗,按新的到期时刻再等;复用、复活、收尾都会先清掉这个定时器
      if (!closeIdleWithoutBgTasks() && slot.idle && !slot.keepAlive && !slot.closing && !slot.pumpEnded) armBgTaskExpiryCheck();
    }, Math.max(1000, msUntilNoFreshLiveTask(slot.liveTasks, Date.now())));
  };
  // r214:消息泵在每条后台任务簿记消息之后调。常驻关、只为后台任务留着的空闲进程手上不再有新鲜活后台任务时,不立即关输入,先留
  // BG_TASK_CLOSE_GRACE_MS 的宽限:命令行通常紧接着自己起一轮通知回合,这一轮里弹的确认卡要经输入回写;这段时间里用户也可能正好
  // 发来新消息。宽限内通知回合开始 → 复活守卫清掉这个定时器,那一轮收尾时 finalize 走关输入那一支;来了新消息 → 复用块沿用这个
  // 进程(inBgTaskCloseGrace,与常驻开时一致)并清掉定时器。宽限到点仍空闲、没有新鲜活后台任务才关;到点又有了新鲜活后台任务,
  // 改等它们过新鲜窗。已挂着宽限的不重新计时(一次任务结束会接连来好几条簿记消息)。常驻开、不空闲、已在关闭中的一律不碰。
  const armBgTaskCloseGrace = () => {
    if (!slot.idle || slot.keepAlive || slot.closing || slot.pumpEnded) return;
    if (hasFreshLiveTask(slot.liveTasks, Date.now()) || inBgTaskCloseGrace(slot)) return;
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    const graceTimer = setTimeout(() => {
      slot.idleTimer = null;
      slot.bgGraceTimer = null;
      if (!closeIdleWithoutBgTasks() && slot.idle && !slot.keepAlive && !slot.closing && !slot.pumpEnded) armBgTaskExpiryCheck();
    }, BG_TASK_CLOSE_GRACE_MS);
    slot.idleTimer = graceTimer;
    slot.bgGraceTimer = graceTimer;
  };
  const flushPendingPredict = () => {
    const snap = slot.pendingPredictSnapshot;
    slot.pendingPredictSnapshot = null;
    if (snap && snap.sessionId) {
      void triggerInputPredict(snap).catch(() => {});
    }
  };
  const finalize = (opts) => {
    cancelClose();
    slot.retryWaitUntil = 0;
    // r185:这一轮结束了,回合结束广播(下面 maybeBroadcastTurnComplete)接手刷新侧栏,不再盯新会话文件。
    slot.newSessionFileWatch?.stop();
    slot.newSessionFileWatch = null;
    clearSessionPendingToolUses(slot);
    // R13:本回合到此结束 —— 让等待该回合落地的停止入口拿到真实终态(被停 → stopped,
    // 正常收尾 → completed/failed)。主 agent 随后续跑会经 reviveSlotTurn 翻回活跃。
    settleSlotTurn(slot, slot.lastResultError ? 'failed' : 'completed');
    resetBackgroundTurnState(slot); // r198:这一轮结束 = 没有挡在前台的调用了:清未出结果的调用、待移,前台标记归零
    slot.suggestWaitSince = 0; // r151c:回合结束通知已带着它报出(结束时刻按结果时刻算),此后不再是"只差输入预测"
    // 回合优雅收尾:上一个 stop 武装的 abort 兜底不再需要,清掉防其误伤后续复用回合。
    // r199-1:被停那一段的结果到了立即收尾(result 分支传 keepStopTimer)时不清。改前这类结果要等 4 秒收尾窗,2–3 秒的兜底先到点:
    // 停止后已有结果、本回合可停任务清零就直接返回,本回合子代理不听停止才强杀(hard 停止同理)。立即收尾若顺手清掉它,不听停止的
    // 子代理就没人管了。兜底自带回合代数守卫,复用开新回合时也先清它,不会误伤下一个回合。其余调用 finalize 的地方照旧清。
    if (slot.stopTimer && opts?.keepStopTimer !== true) { clearTimeout(slot.stopTimer); slot.stopTimer = null; }
    if (lastResultLine) { maybeBroadcastTurnComplete(slot, lastResultLine); lastResultLine = null; } // 回合完成 WS 只在最终 result 播
    // #26 会话常驻:回合收尾但进程不关。客户端照常收 done 结束本回合 SSE;slot 转 idle
    // 等同会话下一条消息复用(POST /chat 的复用块)。空闲超时回收防进程堆积。
    // 不保活的情形照旧关 input 让 generator 收尾:关关开关/draft 没拿到 sessionId/
    // 正在 closing(stop、删除、配置变化)。
    // r214:常驻关、但命令行里还有新鲜的活后台任务(模型用后台方式起的命令、后台子代理等)时同样转空闲:关了输入命令行也不会
    // 退出(后台任务吊着它),进程既不空闲也不结束,/api/agents/active 一直报 streaming,页面把会话当成回复进行中(停止键常亮、
    // 新消息进排队)。转空闲后新消息经复用块沿用这个进程(键与常驻开关都没变时按照常复用,见 reuseModeWithoutDeferral);后台任务
    // 都结束、收尾宽限过后关(armBgTaskCloseGrace)。
    const holdForBgTasks = !slot.keepAlive && hasFreshLiveTask(slot.liveTasks, Date.now());
    // r223(接口 3.7 ③):常驻关、但交付账本里还有交给这个进程、没有终态的排队消息时同样转空闲、不关输入:命令行在这一轮之后
    // 会自己开始它们(经复活守卫记新的一段、另起接流);关了输入它会先跑完再退,那一轮的输出接不上流。编号都有终态后,
    // 那一轮自己的收尾(或下面挂上的检查,见 closeIdleWithoutBgTasks)照常关。
    const holdForQueued = !slot.keepAlive && pendingHandoffs({ procId }).length > 0;
    if ((slot.keepAlive || holdForBgTasks || holdForQueued) && slot.sessionId && !slot.closing && !slot.pumpEnded && !slot.retireAfterTurn) {
      slot.idle = true;
      slot.finishedAt = Date.now();
      if (slot.sdkSessionState && slot.sdkSessionState !== 'idle') {
        emitSessionIdleIfNeeded(slot);
      }
      // r391:这条 done 不是进程终态 —— 只是主回合 result 后转空闲、进程仍在,可被主回合续跑活动复活(见下方复活守卫)。
      // idlePaused 明确标出「可续跑的空闲收尾」:客户端据此不得在收到它的瞬间判定空回复(r391 T02 误弹),
      // 既有字段(procExited/keepAlive/exitCode/turnEpoch)语义与 done 断流行为一律不变。
      deliverLine(slot, JSON.stringify({ type: 'done', exitCode: 0, keepAlive: true, procExited: false, idlePaused: true, turnEpoch: (slot.turnEpoch | 0) + 1 }));
      // r372 M3: 真正收尾、会话转空闲并发完 done 后再触发异步旁路预测，避免 4s 子代理去抖窗误杀。
      flushPendingPredict();
      if (slot.idleTimer) clearTimeout(slot.idleTimer);
      // r214:常驻关时不按空闲回收时长回收,只等手上的后台任务结束(或过新鲜窗)
      if (!slot.keepAlive) {
        armBgTaskExpiryCheck();
        return;
      }
      // r151k:每次武装/重武装都现读设置 —— 用户改了 keepAliveIdle,下一次重武装就按新时长;
      // 'never' 解析成 null:不武装定时器(已武装的到点也不再重排,直接停)。
      // CGUI_KEEPALIVE_IDLE_MS 是通用可调窗口(同 CGUI_STALL_MS),验收把小时级回收缩到秒级。
      const idleMsNow = () => resolveKeepAliveIdleMs(readKeepAliveIdleSync(), process.env.CGUI_KEEPALIVE_IDLE_MS);
      // idle 回收豁免:带【新鲜】活任务(shell 2h / 其它 30min,按 kind 分窗)的进程到点不关,
      // 重新武装同时长再等;任务完成/过期(liveTasks 清空或无新鲜条目)后下一轮到点正常回收。
      // 后台化子代理同样适用 —— 分的是窗口,不是豁免对象。
      const idleReclaim = () => {
        // 判据与窗口见 hasFreshLiveTask / 常量注释。
        const now = Date.now();
        const idleMs = idleMsNow();
        if (idleMs === null) { slot.idleTimer = null; return; } // 用户中途改成 never:不再自动关
        if (slot.reloadingPlugins || slot.reservedBy) {
          slot.idleTimer = setTimeout(idleReclaim, idleMs);
          return;
        }
        if (hasFreshLiveTask(slot.liveTasks, now)) {
          slot.idleTimer = setTimeout(idleReclaim, idleMs);
          return;
        }
        // F2 cron 豁免:本会话建过 cron 且保活未到期 → 再等一轮(上限 2h / 最多 3 个 slot,
        // 见 CRON_HOLD_MS)。回收这个进程 = 连带杀死进程内的 cron 调度器,循环静默停。
        if (shouldHoldForCron(slot, activeProcesses.values(), now, CRON_HOLD_MAX_SLOTS)) {
          slot.idleTimer = setTimeout(idleReclaim, idleMs);
          return;
        }
        slot.closing = true;
        try { input.close(); } catch {}
      };
      const idleMs = idleMsNow();
      if (idleMs !== null) slot.idleTimer = setTimeout(idleReclaim, idleMs);
      else slot.idleTimer = null;
    } else {
      if (!slot.closing && !slot.pumpEnded && !slot.abort?.signal?.aborted) {
        slot.normalFinishClose = true;
      }
      if (slot.retireAfterTurn === true) {
        slot.closing = true;
      }
      try { input.close(); } catch {}
      // r372 M3: 不保活回合正常收尾置 normalFinishClose 后再触发异步旁路预测。
      flushPendingPredict();
      // r363 M2: SDK 0.3.358 在 sessionState === 'requires_action' 时收到 interrupted result 后，
      // streamInput() 会因 hasBidirectionalNeeds 阻塞在 waitForRunEnd() 不关子进程 stdin；
      // 若此时 slot.closing 为真（强停/关闭/退休），显式关闭 query 释放子进程并触发 finishSlot -> emitSessionIdleIfNeeded。
      if (slot.closing && !slot.pumpEnded && (slot.retireAfterTurn === true || (slot.sdkSessionState && slot.sdkSessionState !== 'idle'))) {
        try { slot.query?.close?.(); } catch {}
      }
    }
  };
  // r199-1:收尾入口,给停止入口(applyStop 选择性路径)用:这一轮结果已出、收尾窗只在等输入预测时点停止,进程手上又有被保留的
  // 后台任务 → 立即收尾,不武装停止兜底(兜底到点见「停止后没有结果、后台命令已结束」会强杀进程,截断命令行随后的续跑)。
  // 进来再核一次:窗还挂着、还只在等预测(结果分支挂上、没被续跑重新计时过)才收尾;迟到的调用什么都不做。返回是否收了尾。
  slot.finalizeSuggestionWait = () => {
    if (!closeTimer || !slot.suggestWaitSince) return false;
    finalize();
    return true;
  };
  // #13 静默看门狗:部分第三方主控模型拿到子代理 tool_result 后,上游既不续写也不发
  // 终态 result → 生成器永久阻塞、回合永不收尾、输入框恒灰(官方无此病)。条件极窄:
  // 静默超过设定时长且【本回合起过子代理/续跑 + 当前没有任何新鲜活任务 + 尚未收尾】才
  // 主动 finalize 解锁;任何消息到达即重置。正常流(消息间隔远小于阈值)与真在跑的
  // 任务(liveTasks 门)都不会触发。
  // 旧注释称"shell 后台任务不阻塞主控,不计入等待",该前提在 CLI 新版已不成立:后台工作
  // pending 时会话不空闲、可以长时间无输出(模型在等后台任务)。看门狗到点是强拆进程,
  // 会连带杀掉后台命令且不可恢复 —— 故新鲜 shell 任务也一律豁免(见 busyLive)。
  // r151s:时长按设置 stallTimeout 每次开始计时现算(见 resolveStallMs;CGUI_STALL_MS 合法时优先),正在计时的那一段不按新设置
  // 补算。到点时再读一次设置:是 'never' → 只发提示、不结束回合、不动进程,也不再重新计时(同一段静默只提示一次;上游再来消息由
  // 下面的消息循环重新计时);其余照旧结束回合。触发条件与让路(等卡、收尾去抖)两种动作完全相同。
  let stallTimer = null;
  const armStall = () => {
    clearTimeout(stallTimer);
    const stallMs = resolveStallMs(readStallTimeoutSync(), STALL_MS_ENV_RAW);
    const retryRem = Math.max(0, (slot.retryWaitUntil || 0) - Date.now());
    const onStallTimeout = () => {
      const now = Date.now();
      // 判据(忙判据 + R1 降级守卫 + revived + retryWaitUntil)见 shouldStallWatchdogFire / stallWatchdogBusy 的注释。
      if (shouldStallWatchdogFire(slot, now)) {
        // r151k:本会话还有卡在等用户回答(权限卡 / AskUserQuestion / ExitPlanMode /
        // elicitation / dialog 共用 pending 表)→ 这是「等用户」不是「上游卡死」:
        // 不 abort、不发 stall_notice,重新武装等下一窗。用户答复后卡从表里删掉,
        // 下一轮看门狗恢复原判定;阈值与文案均不变(K2 相邻回归)。
        // closeTimer 在挂 = 已经收到 result、正在等 4s 去抖收尾(子代理回合):回合逻辑上
        // 已经结束,abort 只会拆掉一个马上要 finalize 的进程;默认 5 分钟阈值下永远碰不到,
        // 但验收把阈值缩到 1.5s 时会先于 4s 去抖触发,必须让路。
        if (pendingUserCardCount(slot.sessionId) > 0 || pendingCuAccessCount(slot.sessionId) > 0 || closeTimer) {
          armStall();
          return;
        }
        // stall_notice:客户端专用渲染分支(中性系统提示 turn,非红色错误)。原用 type:stderr
        // 但客户端 SSE 分发根本不渲染 stderr = 提示白发(判官缺陷3)。文案见 buildStallNoticeText。
        if (readStallTimeoutSync() === 'never') {
          const hintText = buildStallNoticeText(stallMs, slot.turnSubagentSeen, { endTurn: false });
          deliverLine(slot, JSON.stringify({ type: 'stall_notice', text: hintText }));
          return;
        }
        const stallText = buildStallNoticeText(stallMs, slot.turnSubagentSeen);
        // r178c:结束版带 ended:true,客户端据此把这条提示标成本地提示、回合收尾后保留
        // (只提示版不带:回合继续,结束后提示即过期,照旧被清)。
        deliverLine(slot, JSON.stringify({ type: 'stall_notice', text: stallText, ended: true }));
        // 【必须强制拆进程,不能走 idle 复用】(判官缺陷1):卡死场景下 CLI 子进程正阻塞在
        // 死掉的上游请求上,不是健康空闲。若只 finalize 转 idle,同会话 15 分钟内下一条消息
        // 会复用这个僵尸(input.push 进挂住的进程、stdin 不被读、armStall 因 for await 不进
        // 循环体而永不重挂)→ 二次卡死且无看门狗兜底。closing=true 让 finalize 走 input.close
        // 分支、复用块的 !s.closing 门拒绝复用;abort 是本文件既有的标准拆除手段。
        slot.closing = true;
        try { slot.abort?.abort(); } catch {}
        finalize();
      } else if (!slot.pumpEnded && (!slot.idle || (slot.retryWaitUntil || 0) > now)) {
        armStall(); // 等待窗未到期或子代理仍在跑等条件不满足:继续观察下一窗,绝不静默失活
      }
    };
    if (retryRem > 0) {
      stallTimer = setTimeout(onStallTimeout, Math.min(retryRem + stallMs, 2_147_483_647));
    } else {
      stallTimer = setTimeout(() => {
        onStallTimeout();
      }, stallMs);
    }
  };
  slot.touchStallWatchdog = () => {
    if (slot.pumpEnded || slot.idle || slot.closing || slot.abort?.signal?.aborted || closeTimer) return false;
    armStall();
    return true;
  };
  // r217(接口 3.3):这个进程带回退点冷启动时,吐出 system/init 之前出现错误结果或报错退出(不看文字)→ 删回退点,发送流里先发一行
  // cgui_rewind_cleared,再照现有方式发错误结果与结束(只做一次;删不掉时不发这一行,记一行日志)。
  // 删成功后记下 { sessionId, detail }:进程在吐出任何事件之前就退出、POST 直接回 500 时,应答体带上它(页面接不上发送流)。
  let rewindStartPending = !!rewindPoint;
  let rewindClearedInfo = null;
  // r225 第 20e 条:吐出 system/init 之前算起进程阶段(命令行拒收执行前检查设置、开发包拒绝起会话都在这一段)。
  let cliStartPhase = true;
  const clearRewindOnStartFailure = async (detail, { deliver = true } = {}) => {
    if (!rewindStartPending) return;
    rewindStartPending = false;
    try {
      await deleteRewindPoint(sessionId);
    } catch (e) {
      console.warn(`[chat] rewind-point delete failed sid=${String(sessionId).slice(0, 8)}: ${e?.code || e?.message || e}`);
      return;
    }
    rewindClearedInfo = { sessionId, detail: String(detail ?? '').slice(0, 300) };
    if (deliver) deliverLine(slot, JSON.stringify({ type: 'cgui_rewind_cleared', ...rewindClearedInfo }));
  };
  (async () => {
    try {
      armStall();
      // r225 第 21 条:开发包因 onFailure 拒绝起会话(这次的命令行没确认支持)→ 记下不支持、去掉 onFailure,用同一个输入队列重起一次。
      // 只认起进程阶段的这一种报错;重起后的其余报错照旧走下面的 catch。
      const queryWithOnFailureRetry = async function* () {
        try {
          yield* q;
        } catch (e) {
          if (!cliStartPhase || !hookBlockOn() || !HOOK_ON_FAILURE_REJECTED_RE.test(String(e?.message || ''))) throw e;
          noteHookOnFailureSupport(claudePath, { hook_on_failure_supported: false });
          for (const mm of options.hooks.PreToolUse) delete mm.onFailure;
          console.warn(`[r225] 命令行没有确认支持执行前检查的 onFailure,已去掉后重起一次:${claudePath || '(bundled)'}`);
          q = startQuery();
          slot.query = q;
          yield* q;
        }
      };
      for await (const m of queryWithOnFailureRetry()) {
        // r313:长 Hook 30s 心跳零二次解析直判;非活跃/收尾期直接丢弃,活跃期喂狗并仅实时推在线 SSE(不增 seq)。
        const isHeartbeat = m?.type === 'tool_progress' && m?.heartbeat === true;
        if (isHeartbeat) {
          if (slot.idle || closeTimer) continue;
          armStall();
          noteTurnFirstLine(slot);
          deliverLine(slot, JSON.stringify(m), { isHeartbeat: true });
          continue;
        }
        // r313:api_retry 等待保护窗双源合并与 4 个流内清零点(均先清零再调 armStall)。
        if (
          m.type === 'assistant'
          || m.type === 'stream_event'
          // r391:只有顶层 result 才代表主回合结束;带 parent_tool_use_id 的子代理/内部 result
          // 不得提前清零 api_retry 等待保护窗(与本次顶层 result 判据 !parent_tool_use_id 对齐)。
          || (m.type === 'result' && !m.parent_tool_use_id)
          || (m.type === 'tool_progress' && m.heartbeat !== true)
        ) {
          slot.retryWaitUntil = 0;
        } else if (m.type === 'system' && m.subtype === 'api_retry') {
          const retryNow = Date.now();
          const waitMs = computeRetryWaitMs(m, retryNow);
          if (waitMs > 0) slot.retryWaitUntil = retryNow + waitMs;
        }
        armStall(); // 任何入站消息=上游还活着,重置静默计时
        // r361a: command_lifecycle 仅为队列簿记信号，不代表 CLI 已完成 system/init 初始化，避免在 init 前提前放行 POST /api/chat 与 canSteer。
        if (m.type !== 'command_lifecycle') noteTurnFirstLine(slot); // R13:进程开口了 = 初始化完成,撤掉 15s 超时表(每回合只认第一条)
        const line = JSON.stringify(m);
        // r217:生命周期状态记进交付账本(接口 3.0.2)。r223(接口 3.6、3.7):登记过的编号推 queue-lifecycle;later 编号开了新一轮
        // 记「排队回合在跑」。进程空闲时 started 照下面的复活守卫立即转忙(isMainAgentTurnActivity 认 started),不等模型输出。
        const lifecycle = m.type === 'command_lifecycle' ? noteLifecycle(m) : null;
        const prevQueueMark = slot.queueMark;
        const queuePush = trackQueueLifecycle(slot, procId, m, lifecycle);
        if (queuePush) broadcast(queuePush.state === 'cancelled' && releasingForShutdown.has(queuePush.uuid) ? { ...queuePush, closing: true } : queuePush);
        if (m.type === 'command_lifecycle' && m.state === 'started' && slot.sessionId) {
          try { cancelSessionPredict(slot.sessionId); } catch {}
        }
        if (slot.metricsTracker) {
          const metricsNow = Date.now();
          const queueKind = m.type === 'command_lifecycle' ? queueStartKind(prevQueueMark, m).kind : null;
          if (slot.idle && isMainAgentTurnActivity(m)) {
            const isToolResultOnlyUser = m.type === 'user'
              && Array.isArray(m.message?.content)
              && m.message.content.length > 0
              && m.message.content.every((b) => b && b.type === 'tool_result');
            // 仅在真正开启新回合（command_lifecycle 或新用户/任务通知输入）时清空；
            // 无新输入的续跑（例如无 4s 收尾窗时立刻续跑下一段 stream_event）在磁盘上与上一段合并为同一回合，保留累计指标。
            if (m.type === 'command_lifecycle' || (m.type === 'user' && !isToolResultOnlyUser)) {
              slot.metricsTracker.startTurn(metricsNow, { isCompact: false });
            }
          }
          slot.metricsTracker.onMessage(m, { now: metricsNow, queueKind });
        }
        // r217:停回合据此判能不能发 cancel_queued(接口 3.4)。r223 第三批第 27 条:init 到了就记下、并记能力表(init 里没有能力表记为
        // 空表);能力表不含 msg_lifecycle_v1(旧版命令行)→ 这个进程在 init 之前收下的 later 编号不会有终态,账本里标出来
        // (判「会话忙」与挡新回合时不算,核对按会话文件判)。冷启动时命令行先输出钩子事件、这条消息的生命周期,init 要晚几秒。
        if (m.type === 'system' && m.subtype === 'init') {
          slot.cliInitSeen = true;
          slot.cliCapabilities = Array.isArray(m.capabilities) ? m.capabilities : [];
          const initCliVer = parseCliVersion(m.claude_code_version);
          if (initCliVer) slot.cliVersion = initCliVer;
          if (!slot.cliCapabilities.includes('msg_lifecycle_v1')) markLaterWithoutLifecycle(procId);
          if (typeof slot.internalOnInit === 'function') {
            const fn = slot.internalOnInit;
            slot.internalOnInit = null;
            try { fn(m); } catch {}
          }
        }
        if (m.type === 'system' && m.subtype === 'init') rewindStartPending = false; // r217(接口 3.3):吐出 init 即过了启动阶段
        if (m.type === 'system' && m.subtype === 'init') cliStartPhase = false; // r225 第 20e 条
        // r217(接口 3.3):这一轮收到 result 后复查回退点,无效即删(没有回退点文件时只做一次存在检查;启动阶段的错误结果由下面删回退点)
        // r391:带 parent_tool_use_id 的 result 是子代理/内部 result,与客户端顶层判据(!event.parent_tool_use_id)对齐,不参与顶层收尾链路。
        if (m.type === 'result' && !m.parent_tool_use_id && !rewindStartPending && slot.sessionId) void recheckRewindPointAfterResult(slot.sessionId);
        if (!slot.sessionId && m.type === 'system' && m.subtype === 'init' && m.session_id) {
          slot.sessionId = m.session_id;
          markGuiManagedSessionWrite(m.session_id);
          migrateDraftSubagentBypass(slot, m.session_id);
          registerLedgerSlot(procId, slot); // r217:新会话拿到编号,账本里本进程的记录据此归到这个会话
          adoptTurnSession(slot, m.session_id); // R13:draft 回合的 owner 换成真实 sid(同一回合)
          notifyTurnSessionBound(slot, procId); // r151c:拿到会话 id 即通知(跨会话的发送档案不等回合结束)
          // r185:进这个分支 = 槽原本没有会话号 = 这一轮新建的会话。不监听会话目录时(装机版)命令行写出的
          // 新会话文件没人通知,侧栏要等回合结束才刷出它 —— 盯着会话文件,够列会话门槛(≥3 行)就补发一次
          // 与文件监听同型的广播。最多 30 秒;回合结束(finalize)、进程收尾(finishSlot)时停掉。
          slot.newSessionFileWatch?.stop();
          slot.newSessionFileWatch = watchNewSessionFile({
            sessionId: m.session_id,
            locate: findSessionFile,
            onReady: (file) => {
              rememberSessionFilePath(m.session_id, file);
              broadcastSessionFileChange(file, 'add');
            },
          });
          // draftId 由发起客户端生成，session_id 由 CLI init 权威给出。在 init 透传给
          // 客户端之前持久记录映射；这样 pane 已切走或整个 App 重启后，已有 sessions
          // 列表仍能把本地未绑定附件 outbox 迁到真实会话，不依赖 server slot 内存寿命。
          if (slot.draftId) {
            try {
              const draftProjectHash = await slotProjectDirName(slot);
              if (draftProjectHash !== null) {
                await recordDraftSessionBinding({
                  draftId: slot.draftId,
                  sessionId: slot.sessionId,
                  projectHash: draftProjectHash,
                });
              }
            } catch (error) {
              // 不因旁路恢复索引写失败中断真实模型回合；当前 SSE 客户端仍可直接绑定。
              // 明确记录失败而非静默吞掉，重启恢复缺失时可从日志定位根因。
              console.error('[chat] draft-session binding persist failed:', error?.message || error);
            }
          }
        }
        if (m.type === 'assistant' && Array.isArray(m.message?.content)) {
          if (m.parent_tool_use_id == null) {
            const assistantTextParts = [];
            for (const b of m.message.content) {
              if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
                assistantTextParts.push(b.text.trim());
              }
            }
            if (assistantTextParts.length > 0) {
              pushSlotRecentDialogue(slot, 'assistant', assistantTextParts.join('\n'), {
                uuid: typeof m.uuid === 'string' ? m.uuid : null,
                messageId: typeof m.message?.id === 'string' ? m.message.id : null,
              });
            }
          }
          const mainToolBlocks = m.parent_tool_use_id == null
            ? m.message.content.filter((b) => b?.type === 'tool_use' && b.id)
            : [];
          if (mainToolBlocks.length) {
            const msgId = m.message?.id || null;
            if (msgId ? msgId !== slot.turnLastAssistantMsgId : mainToolBlocks.some((b) => !slot.turnToolUses?.has(b.id))) {
              slot.turnStepSeq = (slot.turnStepSeq | 0) + 1;
              if (msgId) slot.turnLastAssistantMsgId = msgId;
            }
            for (const b of mainToolBlocks) {
              recordMainTurnToolUse(slot, b.id, b.name, b.input, slot.turnStepSeq);
            }
          }
          for (const b of m.message.content) {
            if (b?.type === 'tool_use' && (b.name === 'Task' || b.name === 'Agent')) slot.turnSubagentSeen = true;
            // 选择性停止:记下 Bash run_in_background 的 tool_use_id,task_started 时反查判 shell
            if (b?.type === 'tool_use' && b.name === 'Bash' && b.input?.run_in_background === true) slot.bgBashToolIds.add(b.id);
          }
        }
        // r316: 主代理 tool_result 成功时记录最近成功步骤序号（用于回合末步骤对账，不误杀同一步并行被拦工具）。
        if (m.type === 'user' && m.parent_tool_use_id == null && Array.isArray(m.message?.content)) {
          for (const b of m.message.content) {
            if (b?.type === 'tool_result' && b.is_error !== true && b.tool_use_id && slot.turnToolUses?.has(b.tool_use_id)) {
              const info = slot.turnToolUses.get(b.tool_use_id);
              slot.turnSucceededStepSeq = Math.max(typeof slot.turnSucceededStepSeq === 'number' ? slot.turnSucceededStepSeq : -1, info.stepIndex);
            }
          }
        }
        // r316: 记录主代理在 auto 档下的分类器显式 blocked 拦截（过滤无结论 unavailable 与子代理 agent_id，且要求生效模式仍为 auto）。
        if (
          m.type === 'system'
          && m.subtype === 'permission_denied'
          && slot.headless !== true
          && slot.guiMode === 'auto'
          && effectiveSlotMode(slot) === 'auto'
          && !m.agent_id
          && m.decision_reason_type === 'classifier'
          && denialKind(m.decision_reason_type, m.decision_reason, m.message) === 'blocked'
          && m.tool_use_id
        ) {
          const tracked = slot.turnToolUses?.get(m.tool_use_id);
          if (!(slot.turnBlockedDenials instanceof Map)) slot.turnBlockedDenials = new Map();
          slot.turnBlockedDenials.set(m.tool_use_id, {
            toolName: m.tool_name || tracked?.toolName || 'unknown',
            toolUseId: m.tool_use_id,
            decisionReason: m.decision_reason || m.message || '',
            message: m.message || '',
            stepIndex: tracked ? tracked.stepIndex : (slot.turnStepSeq || 0),
          });
        }
        // F2:CronCreate 成功 = 本会话有内存 cron(/loop 的正解),调度器就跑在这个 CLI 进程里,
        // 15 分钟 idle 回收 = 循环静默死。只改 slot 上的簿记,不碰任何时序。
        applyCronSignals(slot, m, Date.now(), CRON_HOLD_MS);
        recordSessionMediaFromMessage(slot, m);
        if (m.type === 'user') {
          trackWorkflowLaunchResult(slot, m);
        }
        // 停止链路 #1:薄记在飞任务(task_started 加,终态事件删)。task_notification 权威终态,
        // task_updated 的 completed/failed/killed 亦算结束。SDK 事件都带 task_id(sdk.d.ts 4078-4159)。
        if (m.type === 'system' && m.task_id) {
          if (m.subtype === 'task_started') {
            // kind 分类(A0 真机实测):Bash run_in_background 的 task_started 带
            // task_type:'local_bash'(无 subagent_type);Task 子代理带 subagent_type
            // (sdk.d.ts 4118-4140);都缺则 'unknown'(选择性停止时按可停处理,防第三方
            // provider 缺字段时停止失效)。bgBashToolIds 是 task_type 缺失时的双保险。
            const kind = (m.task_type === 'local_bash' || slot.bgBashToolIds.has(m.tool_use_id)) ? 'shell'
              : (m.task_type === 'local_workflow' ? 'workflow'
                : ((m.task_type === 'local_agent' || m.subagent_type) ? 'subagent' : 'unknown'));
            // epoch=创建时回合世代:优雅判据只数本回合任务,跨回合保留的活条目由 stopTask
            // 全量扇出+notification 收尾负责,陈旧(通知丢失)条目不致毒化 abort 判据(判官 R)。
            // createdAt:看门狗 busyLive(非 shell 新鲜度 + shell 2h 窗口)与 idleReclaim
            // 的新鲜度判据(窗口见 LIVE_TASK_FRESH_MS / SHELL_TASK_FRESH_MS 常量注释)。
            slot.liveTasks.set(m.task_id, {
              toolUseId: m.tool_use_id || null,
              kind,
              epoch: slot.turnEpoch | 0,
              createdAt: Date.now(),
              ...(typeof m.description === 'string' && m.description ? { description: m.description } : {}),
              ...(typeof m.output_file === 'string' && m.output_file ? { outputPath: m.output_file } : {}),
              ...(typeof m.subagent_type === 'string' && m.subagent_type ? { subagentType: m.subagent_type } : {}),
              ...(kind === 'workflow' ? { wfRunId: null } : {}),
            });
          }
          else if (m.subtype === 'task_notification') {
            rememberFinishedTask(slot, m.tool_use_id, m.status);
            retireWorkflowLiveTask(slot, m.task_id, m.tool_use_id, m.status);
            slot.liveTasks.delete(m.task_id);
          }
          else if (m.subtype === 'task_updated') {
            const { deleted, notify } = taskUpdatedTerminal(slot.liveTasks, m);
            if (deleted) {
              retireWorkflowLiveTask(slot, m.task_id, notify?.tool_use_id || m.tool_use_id, m.patch?.status);
            }
            if (notify) rememberFinishedTask(slot, notify.tool_use_id, notify.status);
            // 无条件广播(不像 deliverLine 只在无监听时兜底):本 bug 的核心正是"SSE 在线
            // 但客户端解不出 tool_use_id"。安全性靠客户端 finalizeAgent 的终态幂等守卫,
            // 与 SSE 路径重复到达无害;tool_use_id 全局唯一,串不到别的会话。
            if (notify) {
              try { broadcast({ type: 'task-notification-bg', sessionId: slot.sessionId || null, ...notify }); } catch {}
            }
            if (!deleted) {
              // 非终态进度汇报 = 任务确实还活着:刷新新鲜度。否则 LIVE_TASK_FRESH_MS(30min)
              // 会把真活超 30 分钟、持续汇报状态的 teammate/长任务误判陈旧;只有长时间
              // 无任何事件的条目才该被判陈旧。
              const t = slot.liveTasks.get(m.task_id);
              if (t) t.createdAt = Date.now();
            }
          }
          else if (m.subtype === 'task_progress' && (Array.isArray(m.workflow_progress) || (typeof m.summary === 'string' && m.summary.trim()))) {
            // G8 / r363 M1:带进度表或实时 summary 的 task_progress = 该任务确实还活着,刷新新鲜度(与上面 task_updated
            // 非终态分支同款做法)。单独跑的工作流实测不再发 task_updated,
            // background_tasks_changed 也只在起、止各一次 → 条目的 createdAt 永远停在起跑时刻,
            // 超过 LIVE_TASK_FRESH_MS(30min)就被 idleReclaim 判陈旧、连对话进程一起关掉,
            // 长工作流被连带杀死(卡片永远"运行中",停止只得到"回合已结束")。
            // 只碰这一处簿记:不 finalize、不 abort、不关流、不改 kind/epoch、不新建条目。
            const t = slot.liveTasks.get(m.task_id);
            if (t) t.createdAt = Date.now();
            // r317:同步更新工作流内层子代理内存账本(保留 prev?.wfToolUseId 防被 null 覆写)。
            if (Array.isArray(m.workflow_progress)) {
              for (const entry of m.workflow_progress) {
                if (!entry || entry.type !== 'workflow_agent' || typeof entry.agentId !== 'string' || !WF_AGENT_ID.test(entry.agentId)) {
                  continue;
                }
                const prev = slot.wfInnerAgents.get(entry.agentId);
                const wfToolUseId = m.tool_use_id || t?.toolUseId || prev?.wfToolUseId || null;
                setCappedMap(slot.wfInnerAgents, entry.agentId, {
                  wfToolUseId,
                  wfTaskId: m.task_id || prev?.wfTaskId || null,
                  state: typeof entry.state === 'string' ? entry.state : (prev?.state || 'running'),
                  skipped: entry.skipped === true,
                  cached: entry.cached === true,
                  error: entry.error ?? null,
                  updatedAt: Date.now(),
                }, WF_INNER_AGENTS_MAX);
              }
            }
          }
        }
        // r363 M2: SDK 会话状态变更旁路推送（running / requires_action / idle），供侧栏「待处理」收拢条与 /api/agents/active 消费。
        if (m.type === 'system' && m.subtype === 'session_state_changed' && VALID_SDK_SESSION_STATES.has(m.state)) {
          slot.sdkSessionState = m.state;
          const stateSid = (typeof m.session_id === 'string' && m.session_id) || slot.sessionId || null;
          if (stateSid) {
            slot.lastBroadcastStateSid = m.state === 'idle' ? null : stateSid;
            try {
              broadcast({
                type: 'session-state',
                sessionId: stateSid,
                state: m.state,
                projectHash: turnCompleteProjectHash(slot),
              });
            } catch {}
          }
        }
        // 停止链路 #4(level 信号,CLI 2.1.220+):无顶层 task_id,故走独立分支。tasks 是
        // 【当前全部存活后台任务】的全量快照,官方语义 "replace their set with each payload"
        // —— 丢失的 bookend 不再能把卡片钉死在"工作中"。
        // 【只喂簿记与 UI】:绝不用它驱动 finalize()/abort()/input.close()/stopTimer,
        // 停止链路的既有时序一个字不动。
        else if (m.type === 'system' && m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks)) {
          slot.lastLevelAt = Date.now(); // 看门狗 R1 降级支据此切换(仅非 shell,见 hasCurrentEpochNonShellTask)
          const { settled, added, liveIds } = reconcileLiveTasks(
            slot.liveTasks, m.tasks, Date.now(), LEVEL_GRACE_MS, slot.turnEpoch | 0);
          if (slot.activeWorkflowRuns && slot.activeWorkflowRuns.size > 0) {
            for (const [rid, info] of [...slot.activeWorkflowRuns.entries()]) {
              if (info?.taskId && !slot.liveTasks.has(info.taskId)) {
                retireWorkflowLiveTask(slot, info.taskId, info.toolUseId, 'completed');
                slot.activeWorkflowRuns.delete(rid);
              }
            }
          }
          broadcastLiveTasks(slot, liveIds, settled, added);
        }
        // r198:转到后台的簿记(前台标记、本回合未出结果的调用、待移、被转走命令的输出路径)。放在上面的任务簿记之后:
        // task_started 的条目已由上面建好,这里只往条目上补字段。只写簿记 + 不等待的转后台请求;异常吞掉只记日志,不打断消息泵。
        try { applyBackgroundSignals(slot, m); } catch (e) { console.warn('[bg] 转到后台簿记异常:', e?.message || e); }
        // r217(接口 3.3):带回退点启动的进程在 system/init 之前给出错误结果 → 删回退点,先发 cgui_rewind_cleared,再照常发这条结果。
        if (rewindStartPending && m.type === 'result' && !m.parent_tool_use_id && m.is_error) await clearRewindOnStartFailure(m.errors?.[0] ?? m.result);
        // r372 F1 / r376 S4: 本回合或槽位未启用原生建议时（总闸关/增强旁路接管/第三方熔断/defer 复用），忽略非预期的原生 prompt_suggestion。
        const slotIsOfficial = slot.providerMode === 'session'
          ? !(slot.thirdPartyProvider === true)
          : settingsProviderIsOfficial();
        if (m.type === 'prompt_suggestion' && !(slot.suggestOn && decideTurnPromptSuggest(slot.lastPromptSuggestionsPref, { isOfficialOverride: slotIsOfficial }).suggestOn)) {
          continue;
        }
        // r376: 草稿首条消息成功产出 result（非错误、未被路由吊销中止）时，先完成原子迁移再推送 SSE result，
        // 确保客户端读到 result/done 后立即查到正式会话继承的服务商绑定；首条失败/中断则不迁移、保留草稿。
        if (m.type === 'result' && !m.parent_tool_use_id && slot.draftId && slot.sessionId && !slot.draftBindingMigrated && !m.is_error && slot.terminateReason !== 'route_revoked') {
          slot.draftBindingMigrated = true;
          try {
            await migrateDraftBindingToSession(slot.draftId, slot.sessionId);
          } catch (error) {
            console.error('[chat] session provider draft migration failed:', error?.message || error);
          }
          if (slot.draftInFlightHeld) {
            try { clearDraftInFlight(slot.draftInFlightHeld); } catch {}
            slot.draftInFlightHeld = null;
          }
        }
        deliverLine(slot, line);
        // r214:后台任务簿记消息(task_* / background_tasks_changed)之后查一次:常驻关、只为后台任务留着的空闲进程,手上不再有
        // 新鲜活后台任务就挂上关输入前的收尾宽限(见 armBgTaskCloseGrace;常驻开、不空闲、已在关闭中的一律不碰)。
        if (m.type === 'system' && (m.task_id || m.subtype === 'background_tasks_changed')) armBgTaskCloseGrace();
        // r49b②:CLI 在 init 里自报本进程的生效档位。与本 slot 的 GUI 请求档对账,不一致
        // (guard 拒了 auto/plan)就补发一条系统行让界面当场现形——此前这种降级悄无声息,
        // 用户以为在跑自动档、实际是逐步确认。只读 + 发一行,不碰任何时序与 slot 生命周期。
        if (m.type === 'system' && m.subtype === 'init') {
          slot.effectiveMode = m.permissionMode;
          if (typeof m.permissionMode === 'string' && VALID_PERMISSION_MODES.has(m.permissionMode) && m.permissionMode !== slot.sdkMode) {
            slot.sdkMode = m.permissionMode;
          }
          // r103:GUI 侧认定的窗口随 init 下发(徽章分母据此不被 CLI 自报值顶掉)。
          // 只发一行系统消息,不碰任何时序;无解析(官方 OAuth / 规则未命中)不发,
          // 前端保持"采 CLI 自报"的旧行为。
          if (linkedWin.window) {
            deliverLine(slot, JSON.stringify({
              type: 'system', subtype: 'context_window', model,
              // 字段名带 linkedContextWindow 前缀:init 载荷字段多,裸 source/origin 有撞名风险
              linkedContextWindow: linkedWin.window,
              linkedContextWindowSource: linkedWin.source,
              linkedContextWindowOrigin: linkedWin.origin,
            }));
          }
          const mismatch = permissionModeMismatch(slot.guiMode, m.permissionMode);
          if (mismatch) deliverModeMismatch(slot, mismatch);
          if (typeof m.permissionMode === 'string' && m.permissionMode && m.permissionMode !== 'auto' && slot.sessionId) {
            cleanupSessionAutoDenialState(slot.sessionId, { reason: '生效模式非自动模式' });
          }
          if (slot.autoDowngrade) {
            deliverModeMismatch(slot, slot.autoDowngrade);
            slot.autoDowngrade = null;
          }
        }
        // Bug 修复(子代理后主 agent 续跑「看起来停了」):中间 result 已被 4s 去抖 finalize 转 idle,
        // 但主 agent 又续跑了新回合(子代理完 → 续开回合去弹计划/权限卡,期间第三方 provider TTFT
        // 可达 60-90s 远超 4s 窗)。把 idle 的 slot 标回活跃 → /agents/active 不再报 idle → 前端
        // backgroundPid 轮询重新发现 → auto-reattach 重开 SSE 回放 earlyLines,续跑正文重现。
        // 只认主 agent 顶层内容(parent_tool_use_id 空);后台子代理自身消息(带该字段)不触发,保住
        // keepalive 语义与 deep-research(backgroundify 子代理)不回归;result 之后的终态/纯信息事件不触发。
        // 续跑回合自己的 result 到来照常 finalize→done→再 idle,每轮自愈。
        // r151t:判据改为白名单 isMainAgentTurnActivity(见其注释),这里与下面的标记写回、收尾等待窗的
        // 取消并重新计时共用这一个结果 —— 原黑名单把 result 之后的 command_lifecycle completed 等信息事件当成续跑。
        const mainAgentTurnActivity = isMainAgentTurnActivity(m);
        // r151q 第 9 项:续跑的还是收尾前那一回合 —— 它是跨会话回合,就把收尾时清掉的标记写回(用户消息照旧 409、不中止它);
        // 用户自己的回合续跑仍按用户回合算(用户新消息照旧可以打断它)。按"本回合已收尾"判、不看是否空闲:不保活时收尾只关输入、
        // 不转空闲,下面的复活分支不触发,续跑照样要写回。只在真有续跑内容时写回 ——"关输入到进程退出"那段不算在跑。
        // 写回一次就清掉 turnSettled:续跑期间用户被 409 时置上的 userWaitedDuringTurn 不能被后续消息重算覆盖。
        // 本回合收到过停止请求(turnStopRequested)就不写回:interrupt 不杀 shell 后台任务,任务完成通知会唤醒命令行接着跑,
        // 这段不再按跨会话回合挡住用户(用户回合续跑本来就不写成跨会话回合,不受影响)。
        if (slot.turnSettled && mainAgentTurnActivity && !slot.turnStopRequested) {
          slot.turnSettled = false;
          slot.internalTurn = slot.turnSource === 'internal';
          slot.userWaitedDuringTurn = slot.internalTurn && userWaitingOnSession(slot.sessionId); // 收尾时续过期的,续跑这段同样算
        }
        if (slot.idle && mainAgentTurnActivity) {
          slot.idle = false;
          resetSlotSdkSessionStateForNewTurn(slot);
          slot.revived = true; // 看门狗判据(无子代理续跑也纳入 5 分钟静默兜底)
          slot.turnUnread = false; // r177:续跑段的缓冲是否从回合起点起完整说不准,保守按"不声明"处理
          // r198:命令行自己续跑 = 新的一段活动(回合代数不变,复活次数加一,见 activitySegment)。被用户停止过的
          // 那一段已经收尾,页面据此解除对这个进程号的停止闩锁、照常接流(后台命令跑完的通知回合)。
          slot.reviveSeq = (slot.reviveSeq | 0) + 1;
          reviveSlotTurn(slot); // R13:回合还在跑,别让停止入口拿早前那次 finalize 的"completed"打发
          // r151t:回合完成广播按"每次收尾(给流发 done、会话转空闲)一次"。上一段收尾已广播过,复活的这一段(引导排成的回合、
          // 命令行自己续跑、子代理去抖后的续跑)收尾时照常再广播一次,前端据它作废切走时存的直播快照、发完成提醒、刷新侧栏。
          // 还在收尾等待窗里就续上的走不到这里(没转空闲),与前一段合并成一次收尾、一次广播。
          // 运行时钩子 turnEnd"每回合至多一次"由 runtimeTurn.ended 管,不受这里影响。
          slot.completeNotified = false;
          if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
          // 复活=主 agent 续跑,则之前被 4s 去抖过早缓冲进 earlyLines 的 done 是错的:若 SSE 在
          // finalize 前已断(WebView 空闲掐断/切窗格),done 落 earlyLines,reattach 回放到它会
          // 立即收尾 SSE、丢弃其后续跑正文(判官指出的「陈旧 done 致 reattach 自杀」)。清掉它们,
          // 续跑回合自己的真 result→done 会照常在末尾补上。
          if (slot.earlyLines && slot.earlyLines.length) {
            // 只剔行首就是 {"type":"done" 的控制行:assistant 正文若讨论 JSON 含同名字段,
            // 子串匹配会把整条正文行误删(判官 S1)。done 行由本进程生成,恒为行首前缀。
            slot.earlyLines = slot.earlyLines.filter((l) => !l.startsWith('{"type":"done"'));
          }
        }
        // r391:顶层 result 判据与客户端一致 —— 带 parent_tool_use_id 的子代理/内部 result 已在上面照常 deliverLine,
        // 绝不进本分支:不设 lastResultLine(turn-complete 通知只认顶层 result)、不算用量/回合指标、不挂收尾计时器、不 finalize。
        // 否则空转的中间 result 会在主回合继续输出前先发 done(空闲收尾),客户端据此把本流当终态空回复误弹提示。
        if (m.type === 'result' && !m.parent_tool_use_id) {
          lastResultLine = line;
          slot.lastResultAt = Date.now(); // stop 端点优雅窗判据(见 /stop 注释)
          slot.lastResultError = !!m.is_error; // R13:本回合真实终态用(completed / failed)
          // r316: 续跑回合结算立即回收未消费的一次性精准令牌。
          releaseActiveContinuationToken(slot);
          // r316: 按步骤序号末段对账 —— 仅在 finalize() 关流之前推送熔断事件（result → auto_denial_circuit_open → done）并建事后操作卡。
          if (
            slot.headless !== true
            && slot.guiMode === 'auto'
            && effectiveSlotMode(slot) === 'auto'
            && !slot.closing
            && typeof slot.sessionId === 'string'
            && slot.sessionId
            && Array.isArray(m.permission_denials)
            && m.permission_denials.length > 0
            && slot.turnBlockedDenials instanceof Map
            && slot.turnBlockedDenials.size > 0
          ) {
            const seenIds = new Set();
            const candidates = [];
            const minSuccessStep = typeof slot.turnSucceededStepSeq === 'number' ? slot.turnSucceededStepSeq : -1;
            const handledStep = typeof slot.turnClassifierHandledStep === 'number' ? slot.turnClassifierHandledStep : -1;
            for (let idx = 0; idx < m.permission_denials.length; idx += 1) {
              const denial = m.permission_denials[idx];
              if (!denial || typeof denial !== 'object') continue;
              if (denial.auto_mode_unchecked != null) continue;
              const toolUseId = typeof denial.tool_use_id === 'string' ? denial.tool_use_id : '';
              if (!toolUseId || seenIds.has(toolUseId)) continue;
              const blocked = slot.turnBlockedDenials.get(toolUseId);
              if (!blocked) continue;
              if (blocked.stepIndex < minSuccessStep || blocked.stepIndex <= handledStep) continue;
              seenIds.add(toolUseId);
              const tracked = slot.turnToolUses?.get(toolUseId);
              candidates.push({
                order: idx,
                stepIndex: blocked.stepIndex,
                toolName: denial.tool_name || blocked.toolName || tracked?.toolName || 'unknown',
                toolInput: (denial.tool_input && typeof denial.tool_input === 'object') ? denial.tool_input : (tracked?.toolInput || {}),
                toolUseId,
                decisionReason: blocked.decisionReason || blocked.message || '',
              });
            }
            candidates.sort((a, b) => (a.stepIndex - b.stepIndex) || (a.order - b.order));
            let circuitSent = false;
            const targetSid = slot.sessionId;
            for (const item of candidates) {
              const fp = toolCallFingerprint(item.toolName, item.toolInput);
              const cb = checkContinuationCircuitBreaker(targetSid, fp);
              if (cb.blocked) {
                if (!circuitSent) {
                  circuitSent = true;
                  deliverLine(slot, JSON.stringify({
                    type: 'system',
                    subtype: 'auto_denial_circuit_open',
                    tool_name: item.toolName,
                    tool_use_id: item.toolUseId,
                    reason: cb.reason,
                    message: cb.message,
                    session_id: targetSid,
                    uuid: randomUUID(),
                  }));
                }
                continue;
              }
              const guards = evaluateNoAlwaysGuards({
                toolName: item.toolName,
                toolInput: item.toolInput,
                cwd: slot.cwd,
                home: homedir(),
                workspaceDirs: slotWorkspaceDirs(slot),
                mode: 'auto',
              });
              const targetRules = guards.alwaysRules;
              requestAutoDenialCard({
                sessionId: targetSid,
                cwd: slot.cwd,
                toolName: item.toolName,
                toolInput: item.toolInput,
                toolUseID: item.toolUseId,
                decisionReason: item.decisionReason,
                noAlways: guards.noAlways,
                noAlwaysReason: guards.noAlwaysReason,
                alwaysRules: targetRules,
                procId: slot.runId || null,
              }, {
                onRespond: async ({ decision, always, isStillActive }) => {
                  if (decision !== 'allow') return { autoContinue: false };
                  if (!isStillActive() || !sessionIsStillAutoMode(targetSid)) return { stale: true };
                  const cbNow = checkContinuationCircuitBreaker(targetSid, fp);
                  if (cbNow.blocked) {
                    const err = new Error(cbNow.message);
                    err.status = 409;
                    err.code = 'AUTO_CONTINUE_CIRCUIT_OPEN';
                    throw err;
                  }
                  const denialId = randomUUID();
                  if (always) {
                    await appendUserAllowRules(targetRules, { onSelfPermWrite: noteSelfPermissionWrite, cwd: slot.cwd });
                    if (!isStillActive() || !sessionIsStillAutoMode(targetSid)) return { stale: true };
                    let hotApplied = false;
                    try {
                      const hotRes = await applySlotAllowRules(targetSid, targetRules);
                      hotApplied = hotRes.hotApplied === true;
                    } catch {
                      hotApplied = false;
                    }
                    if (!isStillActive() || !sessionIsStillAutoMode(targetSid)) return { stale: true };
                    const issued = issueContinuationTicket(targetSid, {
                      denialId,
                      fp,
                      toolName: item.toolName,
                      toolUseId: item.toolUseId,
                      mode: 'auto',
                    });
                    if (!issued.ok) {
                      const err = new Error(issued.error);
                      err.status = 409;
                      err.code = issued.code || 'AUTO_CONTINUE_CIRCUIT_OPEN';
                      throw err;
                    }
                    if (!hotApplied) {
                      grantOneTimeAutoAllow(targetSid, item.toolName, item.toolInput, { denialId });
                    }
                    return {
                      autoContinue: true,
                      rules: targetRules,
                      hotApplied,
                      continuation: { sessionId: targetSid, denialId },
                    };
                  }
                  const issued = issueContinuationTicket(targetSid, {
                    denialId,
                    fp,
                    toolName: item.toolName,
                    toolUseId: item.toolUseId,
                    mode: 'auto',
                  });
                  if (!issued.ok) {
                    const err = new Error(issued.error);
                    err.status = 409;
                    err.code = issued.code || 'AUTO_CONTINUE_CIRCUIT_OPEN';
                    throw err;
                  }
                  grantOneTimeAutoAllow(targetSid, item.toolName, item.toolInput, { denialId });
                  return {
                    autoContinue: true,
                    continuation: { sessionId: targetSid, denialId },
                  };
                },
              });
            }
          }
          resetTurnAutoDenialTracking(slot);
          if (slot.metricsTracker && !slot.closing) {
            const settledMetrics = slot.metricsTracker.onResult(m, Date.now());
            if (settledMetrics && !slot.closing) {
              const resolvedSid = (typeof m.session_id === 'string' && m.session_id)
                ? m.session_id
                : (slot.sessionId || null);
              if (resolvedSid && settledMetrics.steps.length > 0 && !slot.closing) {
                await appendTurnMetrics(resolvedSid, settledMetrics.steps).catch((err) => {
                  console.warn(`[turn-metrics] 落盘失败 code=${String(err?.code || err?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
                });
              }
              if (!slot.closing) {
                deliverLine(slot, JSON.stringify({
                  type: 'turn_metrics',
                  sessionId: resolvedSid,
                  turnMetrics: settledMetrics.turnMetrics,
                  assistantUuids: settledMetrics.assistantUuids,
                }));
              }
            }
          }
          // r10-12 仪表化:官方拒收空内容块的 400(文案在 result,cli-stream-json-error-shape)
          // → 旁路 fire-and-forget 跑 jsonl 只读体检并发 repair-hint,不碰收尾时序。
          if (m.is_error && matchOfficialEmptyBlockError(m.result)) void emitRepairHint(slot, m);
          // 关流延迟:子代理回合沿用 4s 去抖;开了输入预测时 suggestion 在 result 之后
          // 才到,必须给等待窗(SDK 不发时到点正常收尾)。都没有则立即关,零延迟。
          // 建议窗原来是 3s,与子代理窗两套时限:建议由 SDK 在 result 后另起一次模型调用
          // 生成,官方缓存命中约 1-2s,第三方中转/大上下文经常超 3s → 到点关流后建议才到,
          // 无监听落 earlyLines 再被下条消息清掉 = 用户报的"时有时无"。统一 4s 消除两套时限
          // (窗内没等到的仍有 deliverLine 的 WS 兜底)。
          // r199-1:被停的那一段(停止请求之后、活动段号仍是停止时那一段)出的结果已被打断,就是这一轮的最终结果 → 延迟 0、立即收尾。
          // 收尾窗只为子代理去抖与等输入预测,对它没用,却会让命令行随后自己的续跑(后台命令跑完的通知回合)落进窗里、被当成这一轮
          // 的尾巴,续跑静默满 4 秒就提前收尾(流收到 done、会话报空闲,续跑其实还在跑)。立即收尾后续跑走上面的复活守卫:记新段、
          // 等它自己的结果才收尾。要比段号、不能只看停止请求:停止标记到下一个用户回合才清,只看它会让续跑自己的结果也不等输入预测。
          const wasClosingBeforeFinalize = Boolean(slot.closing);
          const resultOfStoppedSegment = slot.turnStopRequested && slot.stoppedSegment === activitySegment(slot);
          // r372 M3: 先记录本回合旁路预测快照，由 finalize() 在真正转空闲/normalFinishClose 并发完 done 后触发，
          // 彻底避免子代理 4s 去抖窗内被 isSessionBusy / 前端 runningSessionIds 误杀。
          slot.pendingPredictSnapshot = slot.sessionId
            ? {
              sessionId: slot.sessionId,
              recentDialogue: Array.isArray(slot.recentDialogue) ? [...slot.recentDialogue] : [],
              promptSuggestions: slot.lastPromptSuggestionsPref,
              headless: slot.headless === true,
              turnSource: slot.turnSource,
              isCompact: slot.isManualCompactTurn === true,
              isError: Boolean(m.is_error),
              turnStopRequested: Boolean(slot.turnStopRequested || resultOfStoppedSegment),
              slotClosing: wasClosingBeforeFinalize,
            }
            : null;
          const delay = resultOfStoppedSegment ? 0 : (slot.turnSubagentSeen || suggestOn) ? 4000 : 0;
          closeDelayMs = delay;
          if (delay) { cancelClose(); closeTimer = setTimeout(() => finalize(), delay); }
          else finalize({ keepStopTimer: resultOfStoppedSegment }); // r199-1:被停那一段立即收尾时保留停止兜底(见 finalize 清兜底处)
          // r151c:收尾窗只为等输入预测(不是子代理去抖窗)→ 跨会话判定把本会话当空闲(只读标记,不改收尾时序)
          slot.suggestWaitSince = delay && suggestOn && !slot.turnSubagentSeen ? Date.now() : 0;
        } else if (m.type === 'prompt_suggestion') {
          // 建议是本回合最后一条消息:result 已到(closeTimer 在挂)就立即收尾,
          // 不能走下面的 cancelClose 分支——那会把关闭取消掉、进程挂死等不到下一条。
          // r151u:只认 result 分支挂上的计时器。已被续跑重新计时过(仍是 rearmedCloseTimer)的,这条建议属于更早那个 result,
          // 照常转发(上面 deliverLine 已发)、不收尾,由续跑静默满窗或续跑自己的 result 收尾。不能用 suggestWaitSince 判:
          // 子代理回合开着预测时它是 0,但建议到达仍应立即收尾。
          if (closeTimer && closeTimer !== rearmedCloseTimer) finalize();
        } else if (closeTimer && mainAgentTurnActivity) {
          // result 之后又来主回合活动 → 那个 result 不是最终的,等主回合续跑静默满 4s 才收摊。
          // r151t:判据与上方复活守卫共用 isMainAgentTurnActivity(白名单),下面两段豁免都包含在内;
          // command_lifecycle queued / completed、tool_use_summary、auth_status、未知类型等信息事件同样不再推迟收尾。
          // parent_tool_use_id 守卫(与上方复活守卫对称):主回合派出的 run_in_background
          // 后台子代理自己的事件(带该字段)不碰收摊计时器——否则子代理在 4s 窗内一吐字就把
          // 收摊取消,而主回合已结束、唯一重武装点(下一个 result)永不到来 → done 永不发、
          // slot 恒非 idle、前端发送按钮卡停止、新消息卡队列(实测:后台子代理窗内 2 条
          // assistant 事件即触发)。原生 SDK 语义:result 后回合结束、后台任务继续跑、用户
          // 可随时发新消息开新回合,外壳不挡路。
          // rate_limit_event / system(status、api_retry)例外:纯信息事件、任何时刻都可能到,
          // 不代表还有回合;尤其 suggestOn 的建议等待窗内 SDK 生成建议那次调用若限流/重试会发
          // system/api_retry,让它 cancel 会把 finalize 永久取消掉(无重武装)→ slot 挂死等不到
          // 下一条、前端"正在预测下一步输入…"卡死(fable 审计)。真续跑只会是 assistant/tool 事件。
          // 取消后尾部去抖重武装(非永久取消):经守卫过滤后进得来这里的只剩主回合顶层续跑
          // 事件,续跑输出静默满原窗口即收摊(复用 result 分支算好的 closeDelayMs,窗口值
          // 由 result 分支单点决定);closeDelayMs 为 0(无子代理无 suggest 本不挂窗)
          // 防御性兜底 4s。未列入白名单的事件类型不再推迟收摊。
          cancelClose();
          slot.pendingPredictSnapshot = null; // 续跑说明上一 result 非终态，待真正终态 result 重新落快照
          // r199-1:这里原有 r198 给停止过的回合记新段的一行(停止请求在、段号仍是被停那一段 → 复活次数加一),已删。
          // 现在停止之后不再留收尾窗:被停那一段的结果到了就立即收尾(上面 result 分支),等输入预测时点停止也立即收尾(applyStop),
          // 命令行之后的续跑一律从空闲经上面的复活守卫记段。那一行还能命中的只剩「停止之后、中断结果之前」命令行吐的残片(被打断时
          // 总会先吐 assistant 残片与 user:[Request interrupted by user]):记了段,页面就解除停止闩锁、把正在停止的这一段当成后台
          // 在跑重新接流,半截正文再显示一遍(R198-1)。
          slot.suggestWaitSince = 0; // r151c:续跑了,那个结果不是最终的
          // r151u:command_lifecycle started = 命令行开始处理排队的消息(引导排成的回合),是一个新回合,必以它自己的 result
          // 结束,由 result 分支照常决定收尾(立即 / 4 秒窗)。所以只取消、不重新计时:按"静默满窗即收摊"计时的话,新回合等首字、
          // 跑耗时工具都会静默超过 4 秒,被提前收尾(流收到 done、会话报空闲),而回合还在跑。
          // 其余主回合活动(assistant / user / stream_event / tool_progress)照旧取消并重新计时。
          const queuedTurnStarted = m.type === 'command_lifecycle' && m.state === 'started';
          if (!queuedTurnStarted) {
            closeTimer = setTimeout(() => finalize(), closeDelayMs || 4000);
            rearmedCloseTimer = closeTimer;
          }
        }
      }
    } catch (e) {
      slot.pumpFailed = true;
      slot.normalFinishClose = false;
      slot.replacingForRebuild = false;
      if (slot.terminateReason === 'route_revoked') {
        slot.lastResultError = true;
        deliverLine(slot, JSON.stringify({
          type: 'error',
          code: 'SESSION_PROVIDER_UNAVAILABLE',
          error: ROUTE_REVOKED_ERROR_MESSAGE,
        }));
      } else if (!isSelfAbortError(e, abort.signal)) {
        await clearRewindOnStartFailure(e?.message || String(e)); // r217(接口 3.3):启动阶段报错退出 → 删回退点、先发 cgui_rewind_cleared
        // r225:命令行拒收执行前检查的设置时会话起不来,日志带上这份配置便于对照。第 20e 条:只在起进程阶段(吐出 init 之前)写;
        // 会话中途出错不写这一行(报错正文可能是服务商返回的内容,不进 server.log)。
        if (cliStartPhase) console.warn(`[r225] 会话进程出错,执行前检查配置 ${JSON.stringify({ timeout: options.hooks?.PreToolUse?.[0]?.timeout ?? null, onFailure: options.hooks?.PreToolUse?.[0]?.onFailure ?? null })}:${String(e?.message || e).slice(0, 200)}`);
        deliverLine(slot, JSON.stringify({ type: 'error', error: e?.message || String(e) }));
      }
    } finally {
      clearTimeout(stallTimer); // 看门狗随流关闭,不留孤儿定时器
      slot.touchStallWatchdog = null;
      cleanupAcwTmpFile();
      if (slot.terminateReason === 'route_revoked' && !slot.pumpFailed) {
        slot.lastResultError = true;
        deliverLine(slot, JSON.stringify({
          type: 'error',
          code: 'SESSION_PROVIDER_UNAVAILABLE',
          error: ROUTE_REVOKED_ERROR_MESSAGE,
        }));
      }
      cancelClose();
      if (lastResultLine) maybeBroadcastTurnComplete(slot, lastResultLine);
      if (slot.retireAfterTurn === true) {
        slot.closing = true;
        try { slot.query?.close?.(); } catch {}
      }
      input.close();
      // r217(接口 3.0.2):消息泵结束,记下时刻与是否经过中止;本进程的撤回函数随之作废
      noteSlotEnded(procId, { aborted: abort.signal.aborted, at: Date.now() });
      unregisterSlot(procId);
      finishSlot(slot, procId);
      if (requireInitVerify && !initVerifySettled) settleInitErr(new Error(startFailureReason(slot)));
    }
  })();

  // R13 / r313:等本回合的进程开口(及必要的 initialize 安全设置/受控 MCP 强校验),共享同一 15s 启动超时。
  const abortInitVerifyFailure = (reasonMsg) => {
    releaseActiveContinuationToken(slot);
    slot.closing = true;
    slot.headless = false;
    slot.headlessDenyCount = 0;
    slot.internalGuard = null;
    slot.retryWaitUntil = 0;
    if (slot.startupTimer) { clearTimeout(slot.startupTimer); slot.startupTimer = null; }
    if (turnRecord && !turnRecord.stopRequested) dropTurnRecord(turnRecord);
    slot.turnRecord = null;
    if (messageUuid) abortHandoff(messageUuid);
    try { abort.abort(); } catch {}
    try { slot.query?.close?.(); } catch {}
    try { input.close(); } catch {}
    slot.pumpEnded = true;
    if (slot.exitCode === null) slot.exitCode = 1;
    emitSessionIdleIfNeeded(slot);
    activeProcesses.delete(procId);
    return res.status(500).json({
      ok: false,
      code: 'CHAT_START_FAILED',
      error: `会话进程启动失败：${String(reasonMsg || '命令行未确认安全初始化').slice(0, 200)}`,
      pid: procId, runId: procId, model, delivered: false, status: 'failed',
      ...(rewindClearedInfo ? { rewindCleared: rewindClearedInfo } : {}),
    });
  };
  if (requireInitVerify) {
    const startDeadline = typeof slot.startupDeadline === 'number'
      ? slot.startupDeadline
      : (Date.now() + CHAT_START_TIMEOUT_MS);
    const initWaitMs = Math.max(100, startDeadline - Date.now());
    let initTimer = null;
    const initOutcome = await Promise.race([
      initVerifyPromise.then(() => ({ ok: true }), (e) => ({ ok: false, err: e })),
      new Promise((resolve) => {
        initTimer = setTimeout(() => resolve({ ok: false, err: new Error('命令行 15 秒内未确认加载会话安全设置层/受控 MCP 服务，已中止启动') }), initWaitMs);
        initTimer.unref?.();
      }),
    ]);
    if (initTimer) clearTimeout(initTimer);
    if (!initOutcome.ok) return abortInitVerifyFailure(initOutcome.err?.message || String(initOutcome.err));
    slot.startupRemainingMs = Math.max(100, startDeadline - Date.now());
  }
  if (!(await waitTurnStartup(slot))) {
    // 批次8-项13:唤醒时泵已收尾(finishSlot 先置 pumpEnded 再唤醒;15 秒超时表不置它)= 进程在吐出
    // 首条事件前就退出了。这是"启动失败"不是"还在初始化",两者对用户的正确动作相反(前者要看错误、
    // 修配置后重发,后者别重发),所以不能共用 504。回 CHAT_START_FAILED + 真实原因,并照 query()
    // 抛错那条同码路径撤掉 turn 记录(该 turn 从未送达,同 id 重试可重新开始;不撤的话记录已被
    // finishSlot 结成 completed,同 id 重试会拿到一张"已完成"的假回执)。带身份停止过的回合保留记录。
    if (slot.pumpEnded) {
      if (!turnRecord?.stopRequested) dropTurnRecord(turnRecord);
      // r217(接口 3.3):带回退点启动的进程在吐出任何事件之前就退出 → 回退点同样删除,应答另带 rewindCleared(流里那一行到不了页面)。
      // 泵按报错退出时已删过(这里直接用那次的结果);泵没报错就结束的在这里删,不往已收尾的流里补行。没带回退点、删不掉时不带。
      const reason = startFailureReason(slot);
      await clearRewindOnStartFailure(reason, { deliver: false });
      return res.status(500).json({
        ok: false,
        code: 'CHAT_START_FAILED',
        error: `会话进程启动失败：${reason}`,
        pid: procId, runId: procId, model, delivered: false, status: 'failed',
        ...(rewindClearedInfo ? { rewindCleared: rewindClearedInfo } : {}),
      });
    }
    return res.status(504).json({
      ok: false,
      code: 'CHAT_START_TIMEOUT',
      error: '会话进程 15 秒内未完成初始化；内容可能稍后到达，请勿据此重发',
      pid: procId, runId: procId, model, delivered: 'unknown', status: 'running',
    });
  }
  // R13:连同运行身份与送达状态一起回 —— 客户端据此对账"这次 prompt 到底送出去了没有",
  // 响应丢失时用同一 clientTurnId 重发即可拿回同一个 pid(命中分支),不必新造 id 再发。
  if (turnRecord && autoGate.downgraded) turnRecord.permissionModeDowngraded = autoGate.downgraded;
  res.json({
    ok: true, pid: procId, model, runId: procId, delivered: true, status: 'running',
    ...(slot.sessionId ? { sessionId: slot.sessionId } : {}),
    ...(internal ? { turnEpoch: (slot.turnEpoch | 0) + 1 } : {}),
    ...downgradeFields, ...imageAttachFields,
  });
}


// 回合进行中切权限模式 —— SDK setPermissionMode(streaming-input 模式即时生效)。
// GUI 档位映射:plan→SDK 'plan';其余→SDK 'default'(放行/弹窗由 canUseTool 按 guiMode 判)。
// 批准计划后"执行"也走这里(前端把档位切到 acceptEdits)。已结束/无 query 的 slot 跳过。
// 上下文徽章分母/压缩预警查询:按模型解析真实窗口(与压缩联动同一套 resolveModelWindow,
// 显示与行为同源)。官方或无解析返回 window:null,前端走本地兜底表。
router.get('/model-window', async (req, res) => {
  // r103/r376: 带上命中的来源级别(1m/fetched/manual/rules|null), 支持按 sessionId/draftId 解析会话独立绑定窗口
  const model = String(req.query.model || '');
  const sid = typeof req.query.sessionId === 'string' && validateSessionBindingId(req.query.sessionId)
    ? req.query.sessionId
    : null;
  const draftId = !sid && typeof req.query.draftId === 'string' && validateSessionBindingId(req.query.draftId)
    ? req.query.draftId
    : null;
  let runtimeCtx = null;
  if (sid || draftId) {
    try {
      runtimeCtx = await resolveSessionRuntimeContext({ sessionId: sid, draftId, requestedModel: model || null });
    } catch {
      // r376 (Judge S1): 绑定失效或存储/密钥损坏时显式标 unavailable，绝不静默回退全局窗口
      return res.json({ window: null, source: null, unavailable: true });
    }
  }
  const info = resolveDisplayWindowInfo(model, runtimeCtx);
  res.json({ window: info.window, source: info.origin });
});

// r151e(主会话裁定):切档接口回 200 之前等 modeChange 钩子(新档位写进跨会话发送档案)的最长时间。
export const MODE_CHANGE_PERSIST_WAIT_MS = 2000;
// r151e ④:切档控制请求(setPermissionMode)的超时。进程活着却一直不回应时,切档接口不再一直挂着(这期间"切档进行中"标记不清,
// 该会话的跨会话自动处理一直排着);复用块里的热切档位与同处 setModel 统一为 5 秒(用户发的消息不再一直挂着)。
export const PERMISSION_MODE_SWITCH_TIMEOUT_MS = 10_000;
const REUSE_HOT_SWITCH_TIMEOUT_MS = 5000;
// 控制请求限时:ms 内没回应 → 抛带 controlTimeout 的错误。晚到的结果被丢掉(调用方只在按时兑现后才改字段);晚到的拒绝已被
// race 接住,不会成为未处理的拒绝。
async function withControlTimeout(promise, ms, what) {
  let timer = null;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${what}超时(${ms / 1000} 秒内没有回应)`), { controlTimeout: true })), ms);
      timer.unref?.();
    })]);
  } finally {
    clearTimeout(timer);
  }
}
// r151f 修法 5:同一会话的切档请求(POST /chat/permission-mode)与复用常驻进程时的热切档位共用一把按会话的锁,按发起顺序逐个执行
// (会话 id 小写 → 队尾)。否则先发的请求晚完成时,会把进程档位与最近一次切档改回旧请求的档位。不跳过被后来请求取代的请求:
// 每个都如实执行、如实应答;没回应的进程会被中止,排在后面的不会再等它。fn 在锁内跑完(含它的中止)才轮到下一个。
const modeSwitchQueues = new Map();
export async function withSessionModeLock(sessionId, fn) {
  const key = String(sessionId).toLowerCase();
  const prev = modeSwitchQueues.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; }); // 只会兑现、不会拒绝:前一个出错也不卡住后面的
  modeSwitchQueues.set(key, mine);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (modeSwitchQueues.get(key) === mine) modeSwitchQueues.delete(key);
  }
}
// r151d 判官 S2:正在进行的切档请求(会话 id 小写 → 个数),见 POST /chat/permission-mode。
const permissionModeSwitching = new Map();
/** 该会话有没有还没完成的切档请求(控制请求还没返回、新档位还没记下)。跨会话自动处理据此不起回合、退回排队。 */
export function permissionModeSwitchPending(sessionId) {
  return typeof sessionId === 'string' && permissionModeSwitching.has(sessionId.toLowerCase());
}
/** 记一次"切档进行中"(键 = 会话 id 小写,个数 +1);减一见 finishSessionModeSwitch 与复用派发的 finally。export 仅为可单测。 */
export function beginSessionModeSwitch(switchKey) {
  permissionModeSwitching.set(switchKey, (permissionModeSwitching.get(switchKey) || 0) + 1);
}

// r151f:能接新回合的进程 = 存活、不在关闭中、输入没关。切档只发给它们、只按它们计 attempted / delivered;进程视图的 usable 与
// 跨会话判定的"存活进程档位"用同一判据。关闭中、输入已关的进程不收切档请求、不计数、档位字段不动:它们不再接新回合,手上通常
// 也没有回合;输入关了控制请求本就送不到(取代 r151d 的"输入已关只改本地档位、算收下"—— 那会造出本地档位与命令行档位对不上的进程)。
function slotUsable(slot) {
  return slot.exitCode === null && !slot.pumpEnded && !slot.closing && !slot.pluginReloadTimedOut && !slot.input?.isClosed?.();
}

// ── r318: 常驻会话安全热重载（reloadPlugins({ refuseIfBusy: true })） ─────────────────────────
export const PLUGIN_RELOAD_CAPABILITY = 'reload_plugins_refuse_if_busy_v1';
export const LIVE_PLUGIN_RELOAD_TIMEOUT_MS = 10 * 1000;
let pluginReloadSeq = 0;

export function sanitizeReloadReasonText(raw, limit = 200) {
  return sanitizePluginErrorText(raw, limit)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

/**
 * 对当前存活且可用的常驻会话并行执行安全热重载（单槽隔离，不中断忙碌/初始化/旧版会话）。
 * procs / readSnap 仅用于白盒单测注入。
 */
export async function reloadPluginsInActiveProcesses({
  sessionId = null,
  timeoutMs = LIVE_PLUGIN_RELOAD_TIMEOUT_MS,
  procs = activeProcesses,
  readSnap = readCurrentPluginCompatSnapshot,
} = {}) {
  const candidates = [];
  for (const slot of procs.values()) {
    if (!slot || !slotUsable(slot) || slot.pluginReloadTimedOut) continue;
    if (sessionId && slot.sessionId !== sessionId) continue;
    candidates.push(slot);
  }

  const sessions = await Promise.all(candidates.map(async (slot) => {
    const sid = slot.sessionId || null;
    if (!slot.cliInitSeen || slot.cliInitPending) {
      return {
        sessionId: sid,
        status: 'busy',
        code: 'reload_plugins_initializing',
        reason: '会话正在初始化中，已跳过热重载，请稍后重试或下一回合自动生效',
      };
    }
    if (slot.reloadingPlugins) {
      return {
        sessionId: sid,
        status: 'busy',
        code: 'reload_plugins_busy',
        reason: '该会话正在执行热重载，已跳过重复请求',
      };
    }

    const isBusyNow = () => !slot.idle || Boolean(slot.reservedBy) || hasFreshNonShellTask(slot.liveTasks);
    const supportsSafeReload = typeof slot.query?.reloadPlugins === 'function'
      && Array.isArray(slot.cliCapabilities)
      && slot.cliCapabilities.includes(PLUGIN_RELOAD_CAPABILITY);

    if (!supportsSafeReload) {
      if (isBusyNow()) {
        return {
          sessionId: sid,
          status: 'busy',
          code: 'reload_plugins_busy',
          reason: '会话正在运行中，已跳过热重载，待空闲后重试或下一条消息自动生效',
        };
      }
      return {
        sessionId: sid,
        status: 'unsupported',
        code: 'reload_plugins_unsupported',
        reason: '当前会话 CLI 不支持安全热重载，新插件将在下一条消息自动生效',
      };
    }

    if (isBusyNow()) {
      return {
        sessionId: sid,
        status: 'busy',
        code: 'reload_plugins_busy',
        reason: '会话正在运行中，已跳过热重载，待空闲后重试或下一条消息自动生效',
      };
    }

    // 独占占位 + 发起前磁盘快照（防热重载期间外部并发改动产生 TOCTOU）
    const token = `plugin-reload-${++pluginReloadSeq}`;
    slot.reservedBy = token;
    slot.reloadingPlugins = true;
    const beforeSnap = readSnap();

    const TIMEOUT_SENTINEL = Symbol('plugin-reload-timeout');
    const reloadPromise = Promise.resolve().then(() => slot.query.reloadPlugins({ refuseIfBusy: true }));
    // 独立挂载 catch 包装，彻底消除超时后晚到 reject 引发的 UnhandledPromiseRejection
    const settledPromise = reloadPromise.then(
      (value) => ({ ok: true, value }),
      (err) => ({ ok: false, err }),
    );

    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
      timer.unref?.();
    });

    const raceResult = await Promise.race([settledPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);

    // 全部状态变更收敛至唯一 if / else 分支
    if (raceResult === TIMEOUT_SENTINEL) {
      slot.pluginReloadTimedOut = true;
      slot.closing = true;
      if (slot.reservedBy === token) slot.reservedBy = null;
      try { slot.input?.close?.(); } catch {}
      settledPromise.finally(() => {
        slot.reloadingPlugins = false;
      });
      return {
        sessionId: sid,
        status: 'failed',
        code: 'reload_plugins_failed',
        reason: '热重载超时，该会话将在下一条消息自动重启生效',
      };
    }

    slot.reloadingPlugins = false;
    if (slot.reservedBy === token) slot.reservedBy = null;

    if (raceResult.ok) {
      if (slot.pluginReloadTimedOut || !slotUsable(slot)) {
        return {
          sessionId: sid,
          status: 'failed',
          code: 'reload_plugins_failed',
          reason: '热重载期间会话已关闭或退出，新插件将在下一条消息生效',
        };
      }
      const val = (raceResult.value && typeof raceResult.value === 'object') ? raceResult.value : {};
      const pluginCount = Array.isArray(val.plugins) ? val.plugins.length : (Number.isFinite(val.pluginCount) ? val.pluginCount : 0);
      const commandCount = Array.isArray(val.commands) ? val.commands.length : (Number.isFinite(val.commandCount) ? val.commandCount : 0);
      const agentCount = Array.isArray(val.agents) ? val.agents.length : (Number.isFinite(val.agentCount) ? val.agentCount : 0);
      const mcpServerCount = Array.isArray(val.mcpServers) ? val.mcpServers.length : (Number.isFinite(val.mcpServerCount) ? val.mcpServerCount : 0);
      const rawErrCount = Number.isFinite(val.error_count) ? val.error_count : (Number.isFinite(val.errorCount) ? val.errorCount : 0);
      const errorCount = Math.max(0, Math.trunc(rawErrCount));
      if (errorCount === 0) {
        slot.compatKey = withPluginStateSynced(slot.compatKey, beforeSnap);
      }
      return {
        sessionId: sid,
        status: 'reloaded',
        pluginCount,
        commandCount,
        agentCount,
        mcpServerCount,
        errorCount,
      };
    }

    const err = raceResult.err;
    const errCode = typeof err?.errorCode === 'string' ? err.errorCode : '';
    const errMsg = typeof err?.message === 'string' ? err.message : String(err || '');
    if (errCode === 'reload_plugins_busy' || /session is busy/i.test(errMsg)) {
      return {
        sessionId: sid,
        status: 'busy',
        code: 'reload_plugins_busy',
        reason: '会话正忙，已跳过热重载，待空闲后重试或下一条消息自动生效',
      };
    }
    if (/unsupported|unknown control request/i.test(errMsg)) {
      return {
        sessionId: sid,
        status: 'unsupported',
        code: 'reload_plugins_unsupported',
        reason: '当前会话 CLI 不支持安全热重载，新插件将在下一条消息自动生效',
      };
    }
    return {
      sessionId: sid,
      status: 'failed',
      code: 'reload_plugins_failed',
      reason: sanitizeReloadReasonText(errMsg) || '热重载失败，新插件将在下一条消息自动生效',
    };
  }));

  const summary = { total: sessions.length, reloaded: 0, busy: 0, unsupported: 0, failed: 0, sessions };
  for (const s of sessions) {
    if (s.status === 'reloaded') summary.reloaded += 1;
    else if (s.status === 'busy') summary.busy += 1;
    else if (s.status === 'unsupported') summary.unsupported += 1;
    else summary.failed += 1;
  }
  return summary;
}

setPluginReloader(reloadPluginsInActiveProcesses);

// ── r151g 项2:按会话记"切档代数 + 确认档位" ─────────────────────────────────────────────
// 一条消息进来时记下当时的代数(handleChatPost 的 modeGenAtEntry);切档请求完成时(200 或 409 都算)
// 代数 +1 并记下"确认档位":200 → 新档位;409 → 进锁时快照的旧档位(界面回滚后仍是它);快照为 null
// (切档时没有能接新消息的进程)时不覆盖已有确认档位。消息在复用 / 冷启两处比对:代数变了、且拿到了
// 确认档位,就改用它重算两层档位 —— 消息已发出,直接按界面所示档位跑,不让客户端重发(守住 clientTurnId
// 幂等)。状态只放在 chat.js(不依赖 xsession 模块,避免成环);不依赖跨会话总开关。
// r151g 判官建议:这张表按会话累积、没有别的清理时机,长跑会一直涨 → 加与项目既有表(xsession 的 LATEST_MODES_MAX /
// TURN_CHAINS_MAX)同口径的 1024 上限。写入时"重新排到最后 + 满了先删最久没动的"(LRU)。
// 窄复审(如实记):条目被淘汰后该会话代数回到 0,正好在派发窗口内的消息看不到"进入之后完成的切档",退回按消息自带
// 的档位跑。在"界面先乐观切到宽档 + 切档 409 回滚"这条路径上,消息带的恰是那个乐观宽档 —— 所以它极端情况下可能比
// 界面宽,不是"只会更窄、不覆盖"。本轮保留这个低风险残余,不做 sessionLiveGuiMode 回退:要触发它,攻击者得先写入
// 1024 条形状合法的假会话 id,且正好撞上目标会话的派发窗口;而本地回环客户端本来就能直接请求宽档,拿不到额外权限。
const SESSION_MODE_GEN_MAX = 1024;
const sessionModeGenerations = new Map(); // 会话 id(小写)→ { gen, confirmedMode }
const sessionModeStateKey = (sessionId) => String(sessionId).toLowerCase();

/** 该会话此刻的切档代数(没有记录 = 0)。 */
export function sessionModeGeneration(sessionId) { // export 仅为可单测
  if (typeof sessionId !== 'string' || !sessionId) return 0;
  const st = sessionModeGenerations.get(sessionModeStateKey(sessionId));
  return st ? st.gen : 0;
}

/** 该会话"能接新消息的进程"此刻的界面档位(取最后一个,同 xsession 的 liveGuiMode 口径);没有就 null。 */
function sessionLiveGuiMode(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const key = sessionModeStateKey(sessionId);
  let mode = null;
  for (const s of activeProcesses.values()) {
    if (String(s.sessionId || '').toLowerCase() !== key) continue;
    if (!slotUsable(s) || !s.guiMode) continue;
    mode = s.guiMode;
  }
  return mode;
}

/** r345 R6: 复用空闲槽热切后对称复核（无论回执是否等于请求值，均拦截越权与 noTools 收紧）。 */
export function shouldRejectReuseAfterHotSwitch(latestBranch, { chosenMode, receiptMode, slotNoTools } = {}) {
  if (!latestBranch) return false;
  if (typeof chosenMode === 'string' && !checkBranchPermissionCeiling(latestBranch, chosenMode).ok) return true;
  if (typeof receiptMode === 'string' && !checkBranchPermissionCeiling(latestBranch, receiptMode).ok) return true;
  if (latestBranch.noTools === true && slotNoTools !== true) return true;
  return false;
}

/** r345 R6: 不依赖 xsEnabled 的常驻权威档位查询（存活可用槽 > 最近确认切档）。 */
export function getConfirmedSessionMode(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const live = sessionLiveGuiMode(sessionId);
  if (live) return live;
  const st = sessionModeGenerations.get(sessionModeStateKey(sessionId));
  return (st && typeof st.confirmedMode === 'string' && VALID_PERMISSION_MODES.has(st.confirmedMode))
    ? st.confirmedMode
    : null;
}

/** r345 R6: 供 prefs session-sync 等入口同步写入常驻确认档位（不触碰 permissionModeSwitching 计数）。 */
export function recordConfirmedSessionMode(sessionId, mode) {
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) return;
  if (typeof mode !== 'string' || !VALID_PERMISSION_MODES.has(mode)) return;
  const key = sessionModeStateKey(sessionId);
  const st = sessionModeGenerations.get(key) || { gen: 0, confirmedMode: null };
  st.confirmedMode = mode;
  sessionModeGenerations.delete(key);
  if (sessionModeGenerations.size >= SESSION_MODE_GEN_MAX) {
    sessionModeGenerations.delete(sessionModeGenerations.keys().next().value);
  }
  sessionModeGenerations.set(key, st);
}

/**
 * 一次切档请求完成:清"切档进行中"标记;形状合法的会话再代数 +1、记确认档位。之间没有 await(调用方保证
 * 同步调用),所以排在后面的消息不会读到"代数变了但确认档位还是旧的"这类中间态。
 */
export function finishSessionModeSwitch(sessionId, switchKey, confirmedMode) { // export 仅为可单测
  // r151g 安全复审(重要 1):代数表只收形状合法的会话 id。这张表按会话长期累积,而 `/chat/permission-mode`
  // 走全局 25MB 解析器、回环免密,原来把任意 sessionId 小写后直接当长期键 → 连发 1024 个不同的大字符串
  // 就能常驻放大内存(上限只限条数不限字节),还能把目标会话条目挤出 LRU。
  // 真实会话 id 恒为 uuid(isSessionIdShape 只放行 36 位 uuid 字符);形状不合法的 id 不是真实会话,不记代数。
  // 不改接口行为:这类请求照旧回 200(只是没有代数可记),既有"非 UUID 也会 200"的单测不变。LRU 淘汰保留。
  // 计数与写表无关:无论 id 形状是否合法都要清,不能漏(漏了该会话的"切档进行中"标记会永远非零)。
  // 先清计数,再决定写不写代数表。
  const left = (permissionModeSwitching.get(switchKey) || 1) - 1;
  if (left > 0) permissionModeSwitching.set(switchKey, left);
  else permissionModeSwitching.delete(switchKey);
  if (typeof sessionId === 'string' && isSessionIdShape(sessionId)) {
    const key = sessionModeStateKey(sessionId);
    const st = sessionModeGenerations.get(key) || { gen: 0, confirmedMode: null };
    st.gen += 1;
    if (typeof confirmedMode === 'string' && VALID_PERMISSION_MODES.has(confirmedMode)) st.confirmedMode = confirmedMode;
    sessionModeGenerations.delete(key); // 重新排到最后:满了先淘汰最久没动的(见 SESSION_MODE_GEN_MAX)
    if (sessionModeGenerations.size >= SESSION_MODE_GEN_MAX) sessionModeGenerations.delete(sessionModeGenerations.keys().next().value);
    sessionModeGenerations.set(key, st);
  }
}

// ── r151g 项3:复用槽占位 ────────────────────────────────────────────────────────────────
// 选中空闲槽到"消息推进进程"之间,别的请求不能选中它、也不能把它当空闲:选中时同步写 reservedBy
// (每请求唯一令牌),复用路径所有出口按令牌清掉;同会话的新 /chat 请求(用户消息与跨会话内部回合都算)
// 直接回 409 CHAT_SESSION_BUSY,不推进那个进程、不另起进程。占位是内部字段,不进 /api/processes。
let chatReserveSeq = 0;

/** 该会话有没有正被请求占着的槽(占位令牌)。同会话新的 /chat 请求据此直接 409。 */
function sessionSlotReserved(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  // r151g 判官建议:与代数表 / 锁键同口径,两侧都先小写再比(只统一大小写,命中占位仍直接 409,不放宽)。
  const key = sessionModeStateKey(sessionId);
  for (const s of activeProcesses.values()) {
    if (String(s.sessionId || '').toLowerCase() === key && s.reservedBy) return true;
  }
  return false;
}

/**
 * r199:该会话第一个能接新消息的进程(slotUsable:没退出、泵没结束、不在关闭中、输入没关)→ { pid, slot },没有回 null。
 * 按进程表登记顺序;会话 id 精确比较(与复用块、冷启前等待段同口径)。建进程前的硬闸据此守住"一个会话同一时间只有
 * 一个能接新消息的进程":有它就不另起第二个。
 */
function findUsableSessionSlot(sessionId) {
  if (!sessionId) return null;
  for (const [pid, s] of activeProcesses) {
    if (s && s.sessionId === sessionId && slotUsable(s)) return { pid, slot: s };
  }
  return null;
}

// r217(接口 3.3):会话有有效回退点时发送不复用常驻进程 —— 关掉本会话的常驻空闲进程。挑法同复用块(没被别的请求选中、空闲、
// 没在关闭、泵没结束、没退出),关法同复用块的 'close'(置 closing、关输入);随后由冷启前的等待段等它退出。
export function closeIdleSessionSlots(sessionId) {
  if (!sessionId) return;
  const target = String(sessionId).toLowerCase();
  for (const s of activeProcesses.values()) {
    if (s.reservedBy) continue;
    if (!s.idle || s.closing || s.pumpEnded || s.exitCode !== null) continue;
    if (String(s.sessionId || '').toLowerCase() !== target) continue;
    s.closing = true;
    try { s.input.close(); } catch {}
  }
}

function slotModesOf(slot) {
  return [slot?.guiMode, slot?.permissionMode, slot?.effectiveMode, slot?.sdkMode];
}

/** r345: 标记运行中的放任权限槽在当前回合自然结束后退休（绝不中断在跑回合，下回合冷启生效新上限）。 */
export function retireRunningPermissiveSlots(sessionId, procs = activeProcesses) {
  if (!sessionId) return;
  const target = String(sessionId).toLowerCase();
  for (const s of procs.values()) {
    if (!s || String(s.sessionId || '').toLowerCase() !== target) continue;
    if (s.closing || s.pumpEnded || s.exitCode !== null || s.idle) continue;
    if (slotModesOf(s).some((m) => permissionClass(m) === 'permissive')) {
      s.retireAfterTurn = true;
    }
  }
}

/** r345: PATCH { noTools: true } 时对运行中的非零工具槽标记 retireAfterTurn，阻止续用/队列/并入绕过。 */
export function retireRunningToolSlots(sessionId) {
  if (!sessionId) return;
  const target = String(sessionId).toLowerCase();
  for (const s of activeProcesses.values()) {
    if (!s || String(s.sessionId || '').toLowerCase() !== target) continue;
    if (s.closing || s.pumpEnded || s.exitCode !== null || s.idle) continue;
    if (s.noTools !== true) {
      s.retireAfterTurn = true;
    }
  }
}

/** r365: 升格原 noTools:true 支线或切回完整工具时，对运行中/占位中的零工具槽标记 retireAfterTurn，本轮结束后销毁。 */
export function retireRunningNoToolsSlots(sessionId, procs = activeProcesses) {
  if (!sessionId) return;
  const target = String(sessionId).toLowerCase();
  for (const s of procs.values()) {
    if (!s || String(s.sessionId || '').toLowerCase() !== target) continue;
    if (s.closing || s.pumpEnded || s.exitCode !== null) continue;
    if (s.idle && !s.reservedBy) continue;
    if (s.noTools === true) {
      s.retireAfterTurn = true;
    }
  }
}

/**
 * r345: 活跃槽支线兼容性校验（用于 /api/chat/steer 与 /api/chat/queue / promote）。
 * 拦截已打标 retireAfterTurn、与最新 noTools 或 maxPermissionClass 不兼容的活跃槽；存储不可读时 Fail-Closed 500。
 */
export async function checkActiveSlotSideBranchCompat(_req, res, slot) {
  if (!slot || !slot.sessionId) return true;
  if (slot.retireAfterTurn === true) {
    res.status(409).json({
      ok: false,
      code: 'SIDE_BRANCH_SLOT_RETIRED',
      error: '支线工具或权限设置已收紧，当前回合结束后将重建进程，请稍后重试',
    });
    return false;
  }
  let branch = null;
  try {
    branch = isSideBranchesLoadedSync()
      ? getSideBranchSync(slot.sessionId)
      : await getSideBranchAsync(slot.sessionId);
  } catch {
    res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '支线元数据读取失败' });
    return false;
  }
  if (!branch) return true;
  if (branch.noTools === true && slot.noTools !== true) {
    res.status(409).json({
      ok: false,
      code: 'SIDE_BRANCH_SLOT_RETIRED',
      error: '支线已切换为仅对话（零工具），请等待当前回合结束后重试',
    });
    return false;
  }
  for (const m of slotModesOf(slot)) {
    if (typeof m !== 'string' || !m) continue;
    const ceil = checkBranchPermissionCeiling(branch, m);
    if (!ceil.ok) {
      res.status(ceil.status).json({ ok: false, code: ceil.code, error: ceil.error });
      return false;
    }
  }
  return true;
}

// r217(接口 3.3 / 3.0.6):发送前判这个会话的回退点是否有效(文件级 + 记录级);找不到会话文件或判定出错按无效。
// 会话记录按回退点里记的 projectHash 定位(rewindPointSessionFile):同一编号在多个项目目录各有一份时,不按 readdir 的第一份判。
async function liveRewindPointForSend(sessionId) {
  try {
    const file = await rewindPointSessionFile(sessionId);
    return file ? await liveRewindPointOf(sessionId, file) : null;
  } catch {
    return null;
  }
}

// r217(接口 3.3):发送这一轮收到 result 后复查回退点,无效即删(判不出记录级时不删,同提交时的复查)。没有回退点文件时只做一次
// 存在检查。判定要读整份记录、让出事件循环,期间一次回退提交可能已写入新的回退点:删之前核对文件内容与判定前相同,变了就不删。
// 会话记录同发送前一样按回退点里记的 projectHash 定位。不挡消息泵;出错只记一行。
async function recheckRewindPointAfterResult(sessionId) {
  const file = rewindPointPath(sessionId);
  if (!file || !existsSync(file)) return;
  try {
    const before = readFileSync(file, 'utf8');
    if (!(await rewindPointIsStale(sessionId, await rewindPointSessionFile(sessionId)))) return;
    if (readFileSync(file, 'utf8') === before) await deleteRewindPoint(sessionId);
  } catch (e) {
    if (e?.code !== 'ENOENT') console.warn(`[chat] rewind-point recheck failed sid=${String(sessionId).slice(0, 8)}: ${e?.code || e?.message || e}`);
  }
}

// ── r151q 第 9 项:跨会话内部回合占住会话 / "用户在等" ─────────────────────────────────────────
// 用户消息绝不能中止正在跑的跨会话内部回合:内部回合占着会话时,用户的 /chat 立即 409 CHAT_SESSION_BUSY(客户端排队、
// 等会话空闲再发)。"占着" = 槽上的当前回合是内部回合且在跑(internalTurn,回合开始时写、回合收尾时清、复活续跑时按本回合来源写回),或内部回合
// 冷启时还在等旧进程退出、自己的槽还没登记(下面这张占位表;槽登记后立即撤掉,请求结束时兜底再撤一次)。
const internalColdStarts = new Map(); // 会话 id 小写 → 占位的请求对象(只撤自己登记的那条)
function holdInternalColdStart(req, sessionId) {
  if (typeof sessionId === 'string' && sessionId) internalColdStarts.set(sessionModeStateKey(sessionId), req);
}
function releaseInternalColdStart(req) {
  for (const [key, owner] of internalColdStarts) if (owner === req) internalColdStarts.delete(key);
}
/** 该会话此刻是不是被跨会话内部回合占着(在跑,或冷启占位中)。 */
function sessionHeldByInternalTurn(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const key = sessionModeStateKey(sessionId);
  if (internalColdStarts.has(key)) return true;
  for (const s of activeProcesses.values()) {
    if (String(s.sessionId || '').toLowerCase() !== key || !s.internalTurn) continue;
    // 结果已出、只差输入预测的收尾窗(suggestWaitSince)不算在跑 —— 与跨会话调度的"目标忙"同口径;用户请求照旧等它收尾
    // (冷启前的等待循环),但到点也不会强制中止它(见那里的 abortForbidden)。
    if (!s.idle && !s.closing && !s.pumpEnded && s.exitCode === null && s.input && !s.suggestWaitSince) return true;
  }
  return false;
}
// 用户消息被 409 CHAT_SESSION_BUSY 后,该会话"用户在等" 60 秒:期间跨会话调度不在它上面起新的自动回合(防止连续的跨会话
// 消息每次都先抢到空闲的会话、用户消息一直发不出去)。该会话起了用户回合,或到期,就清掉;跨会话回合收尾时,这一回合里用户等过的
// (含已过期的)从收尾时刻重新计 60 秒。只在内存(重启即无,不影响正确性)。
const USER_WAITING_MS = 60_000;
const userWaitingSessions = new Map(); // 会话 id 小写 → 到期时刻
function noteUserWaiting(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const now = Date.now();
  for (const [key, until] of userWaitingSessions) if (until <= now) userWaitingSessions.delete(key); // 顺手清过期的,表不累积
  const key = sessionModeStateKey(sessionId);
  userWaitingSessions.set(key, now + USER_WAITING_MS);
  // 正占着该会话的跨会话回合记下"这一回合里用户等过":回合跑过 60 秒、标记先过期了,收尾时也要重新计时(见 settleSlotTurn)
  for (const s of activeProcesses.values()) {
    if (s.internalTurn && String(s.sessionId || '').toLowerCase() === key) s.userWaitedDuringTurn = true;
  }
}
function clearUserWaiting(sessionId) {
  if (typeof sessionId === 'string' && sessionId) userWaitingSessions.delete(sessionModeStateKey(sessionId));
}
/** 该会话是不是有用户消息在等(被 409 后 60 秒内、还没起用户回合)。跨会话调度据此不投、退回排队。 */
export function userWaitingOnSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const key = sessionModeStateKey(sessionId);
  const until = userWaitingSessions.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  userWaitingSessions.delete(key);
  return false;
}

// r151f:中止没切成的可用进程(切档请求没回应,或接口回 200 时被命令行明确拒绝)—— 不让"界面档位与命令行档位对不上"的进程继续跑。
// 它不回应控制请求,停止请求也送不到,所以不发 interrupt 再等,直接走强制中止(同冷启前清理收尾中旧进程的那段):置关闭中、本回合按
// "收到停止请求"结束、中止 SDK(结束手上的回合、进程退出,连带它起的后台命令与子代理)、关输入。不能只关输入让它跑完手上的回合:
// 进程出过结果后关输入,控制通道当场断开,这一回合剩下的放行请求、PreToolUse 回调的答复都送不回去。
const _mcpArgvFallbackLogged = new Set();
function logMcpArgvFallbackOnce(claudePath) {
  const key = cliIdentityKey(claudePath) || String(claudePath || '(bundled)');
  if (_mcpArgvFallbackLogged.has(key)) return;
  _mcpArgvFallbackLogged.add(key);
  console.warn(`[chat] 外置 CLI 版本低于 2.1.326 或未知(${claudePath || '(bundled)'})，外部 MCP 投递回退 argv 模式，建议升级 Claude Code CLI`);
}

function abortUnswitchedSlot(slot) {
  slot.closing = true;
  slot.retryWaitUntil = 0;
  if (slot.runtimeTurn) slot.runtimeTurn.stopRequested = true;
  // r151g 项6:回合记录也要记成"已停止"(settleSlotTurn 按 rec.stopRequested 定终态)。只置 runtimeTurn
  // 会让被中止的回合被记成 completed,与停止接口不一致、同 clientTurnId 重发的回执也报 completed。
  if (slot.turnRecord) slot.turnRecord.stopRequested = true;
  try { slot.abort?.abort(); } catch {}
  try { slot.input?.close(); } catch {}
}

/**
 * r313:链式校验 initialize 握手确认结果(settings_applied / mcp_servers_applied)。
 * 任何校验抛错或 init reject(非 shouldIgnoreError 命中)均立即同步回调 onErr,
 * 避免 Promise.then(onFulfilled, onRejected) 吞掉 onFulfilled 抛错并挂死至 15s 超时。
 */
export function verifyInitHandshake(init, {
  requireSettingsApplied = false,
  requireMcpApplied = false,
  shouldIgnoreError = () => false,
  onOk = () => {},
  onErr = () => {},
} = {}) {
  const verified = init
    ? Promise.resolve(init).then((r) => {
      if (requireSettingsApplied && r?.settings_applied !== true) {
        throw new Error('命令行未确认加载会话安全设置层，已中止启动');
      }
      if (requireMcpApplied && r?.mcp_servers_applied !== true) {
        throw new Error('命令行未确认加载受控 MCP 服务，已中止启动');
      }
      onOk(r);
      return r;
    }).catch((e) => {
      if (!shouldIgnoreError(e)) onErr(e);
      throw e;
    })
    : Promise.reject(new Error('命令行未返回初始化握手确认，已中止启动')).catch((e) => {
      onErr(e);
      throw e;
    });
  verified.catch(() => {});
  return verified;
}

/** r313:仅明确观测到 CLI 版本 >= 2.1.358 的槽位强制要求有效权限回执(旧 CLI 或未设版本的单测 mock 槽保持兼容回落)。 */
function slotExpectsPermissionReceipt(slot) {
  return Boolean(slot && Array.isArray(slot.cliVersion) && versionAtLeast(slot.cliVersion, [2, 1, 358]));
}

/**
 * r313:解析 SDK 0.3.358 setPermissionMode() 的 { mode? } 回执(三态):
 * - ok:       mode 为合法六档之一
 * - fallback: 旧 CLI(<2.1.358)或版本未知时无回执对象/mode 为 null/undefined(向后兼容回落 requestedSdkMode)
 * - invalid:  空串/未知字符串/非法类型，或 >=2.1.358 槽位收到被 SDK 折叠的 null/undefined(绝不回落宽松请求档)
 */
export function parsePermissionModeReceipt(requestedSdkMode, rawResult, { expectReceipt = false } = {}) {
  if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult) && typeof rawResult.mode === 'string') {
    if (VALID_PERMISSION_MODES.has(rawResult.mode)) {
      return { status: 'ok', mode: rawResult.mode, sdkMode: rawResult.mode };
    }
    return {
      status: 'invalid',
      rawMode: rawResult.mode,
      reason: `命令行返回了无法识别的权限模式(${rawResult.mode})`,
    };
  }
  if (rawResult == null || (typeof rawResult === 'object' && !Array.isArray(rawResult) && rawResult.mode == null)) {
    if (expectReceipt === true) {
      return {
        status: 'invalid',
        rawMode: String(rawResult?.mode ?? ''),
        reason: 'CLI 未返回合法权限模式回执（缺失或非白名单模式）',
      };
    }
    return { status: 'fallback', mode: requestedSdkMode, sdkMode: requestedSdkMode };
  }
  const rawMode = (rawResult && typeof rawResult === 'object' && 'mode' in rawResult)
    ? rawResult.mode
    : rawResult;
  return {
    status: 'invalid',
    rawMode: String(rawMode),
    reason: `命令行返回了无法识别的权限模式(${String(rawMode)})`,
  };
}

// r49b① / r151f / r313:热切逐 slot 记结果,消费 setPermissionMode() 回执并在 SDK 域比对;
// 多槽位分歧时按 MODE_STRICTNESS 全序取最严格档、中止其余分歧/非法槽位;
// 返回对象保持 { attempted, delivered, failed } 可枚举形状兼容既有单测,同时附带
// effectiveMode / adjusted / abortedProcIds / survivingProcIds 属性供路由与单测读取。
export async function applyPermissionModeToSlots(procs, sessionId, mode, { timeoutMs = PERMISSION_MODE_SWITCH_TIMEOUT_MS } = {}) {
  const sdkMode = sdkModeForGuiMode(mode);
  const targets = [...procs.values()].filter((slot) => slot.sessionId === sessionId && slot.query && slotUsable(slot));
  const outcomes = await Promise.all(targets.map(async (slot) => {
    try {
      const rawResult = await withControlTimeout(slot.query.setPermissionMode(sdkMode), timeoutMs, '切档请求');
      const receipt = parsePermissionModeReceipt(sdkMode, rawResult, { expectReceipt: slotExpectsPermissionReceipt(slot) });
      if (receipt.status === 'invalid') {
        console.warn(`[chat] 切档收到非法或缺失权限模式回执(${receipt.reason || receipt.rawMode})，中止失步进程 sid=${slot.sessionId}`);
        return { kind: 'invalid', receipt };
      }
      const slotAdjusted = receipt.mode !== sdkMode;
      const slotGuiMode = slotAdjusted ? receipt.mode : mode;
      return { kind: 'ok', slotGuiMode, receipt };
    } catch (e) {
      return { kind: 'error', err: e || new Error('切档请求失败') };
    }
  }));

  const succeededEntries = [];
  outcomes.forEach((o, i) => {
    if (o.kind === 'ok') succeededEntries.push({ slot: targets[i], slotGuiMode: o.slotGuiMode });
  });
  const effectiveMode = succeededEntries.length > 0
    ? (strictestPermissionMode(succeededEntries.map((x) => x.slotGuiMode)) || mode)
    : (targets.length === 0 ? mode : null);

  const failed = [];
  const abortedProcIds = new Set();
  const survivingProcIds = new Set();
  const survivingSlots = [];
  const hasSuccess = succeededEntries.length > 0;

  targets.forEach((slot, i) => {
    const o = outcomes[i];
    if (o.kind === 'ok') {
      if (o.slotGuiMode !== effectiveMode) {
        abortUnswitchedSlot(slot);
        if (slot.runId) abortedProcIds.add(slot.runId);
        failed.push({
          sessionId: slot.sessionId,
          error: '权限档位与本会话最严格生效档不一致，已中止进程',
          aborted: true,
        });
      } else {
        survivingSlots.push(slot);
      }
      return;
    }
    if (o.kind === 'invalid') {
      abortUnswitchedSlot(slot);
      if (slot.runId) abortedProcIds.add(slot.runId);
      failed.push({
        sessionId: slot.sessionId,
        error: o.receipt.reason || `命令行返回了无法识别的权限模式(${o.receipt.rawMode})`,
        aborted: true,
      });
      return;
    }
    const e = o.err;
    const item = { sessionId: slot.sessionId, error: e?.message || String(e) };
    failed.push(item);
    if (e?.controlTimeout || hasSuccess) {
      abortUnswitchedSlot(slot);
      item.aborted = true;
      if (slot.runId) abortedProcIds.add(slot.runId);
    }
  });

  const effectiveSdkMode = effectiveMode === mode ? sdkMode : effectiveMode;
  for (const slot of survivingSlots) {
    slot.guiMode = effectiveMode;
    slot.permissionMode = effectiveMode;
    slot.sdkMode = effectiveSdkMode;
    slot.effectiveMode = effectiveMode;
    if (slot.runId) survivingProcIds.add(slot.runId);
    if (effectiveMode !== mode) {
      deliverModeMismatch(slot, { requested: mode, effective: effectiveMode });
    }
  }

  const delivered = survivingSlots.length;
  const adjusted = delivered > 0 && effectiveMode !== mode;
  const result = { attempted: targets.length, delivered, failed };
  Object.defineProperties(result, {
    effectiveMode: { value: effectiveMode, enumerable: false, configurable: true },
    adjusted: { value: adjusted, enumerable: false, configurable: true },
    abortedProcIds: { value: abortedProcIds, enumerable: false, configurable: true },
    survivingProcIds: { value: survivingProcIds, enumerable: false, configurable: true },
  });
  return result;
}

// r49b②:init 回报的生效档位 vs GUI 请求档。GUI 六档 → SDK 三值本就是多对一
// (default/acceptEdits/dontAsk/bypassPermissions 全落 'default',放行与弹窗由 canUseTool
// 按 guiMode 自己裁决),所以 init 报 'default' 对这四档都是正常结果,报警会天天误报。
// 只有 auto/plan 在 SDK 层有专属值,拿不到就是真没生效(CLI guard 拒了)。
// 不维护"哪些模型支持 auto"的名单——名单会变,init 回报是唯一真相源。
// 纯函数,tests/unit/check-mode-mismatch.mjs 真 import(六档 × init 值矩阵)。
// 档位不符的系统行只从这一个口子发(r49b② 的 init 对账;r151a 服务端门控降级也走它,多一个 reason 键)。
function deliverModeMismatch(slot, payload) {
  deliverLine(slot, JSON.stringify({ type: 'system', subtype: 'mode_mismatch', ...payload }));
}

// r225:切档重裁(方案 9.3)。提问卡一律留着等人;计划确认卡照旧(切出规划即拒)。目标为放任:其余挂起全部放行
// (不带目录授权:放任档越界目录不再记入本会话授权);不打扰:执行前检查规则判 allow 的放行,其余按不打扰档拒绝(这一档不该有等人的卡,
// 原生对同类调用也是拒绝);接受编辑:全部留着(原生会怎么判由命令行定,强制确认卡更不能代答)。逐步确认、规划、自动照旧用 autoDecide;
// 挂起记录缺 decisionReasonType 的(不知道命令行为什么问)按越界处理,不会被自动放行。返回值同 autoDecide。导出仅为可单测。
const UNKNOWN_ASK_BOUNDARY = '(命令行询问原因未知,按越界处理)';
export function rejudgePendingForMode(mode, r, { thirdParty = false } = {}) {
  const toolName = r?.toolName;
  if (r?.kind === 'subagent_spawn') {
    return mode === 'dontAsk' ? { decision: 'deny', reason: DONT_ASK_DENY_REASON } : null;
  }
  if (toolName === 'AskUserQuestion') return null;
  if (r?.autoModeUnchecked === true || r?.requireUserConfirmed === true) return null;
  if (toolName === 'ExitPlanMode') return autoDecide(mode, toolName, r.toolInput, null);
  if (r?.decisionReasonType === 'rule') {
    if (mode === 'dontAsk') return { decision: 'deny', reason: DONT_ASK_DENY_REASON };
    if (mode === 'bypassPermissions' || mode === 'acceptEdits') return null;
    const boundary = r.blockedPath || null;
    const v = autoDecide(mode, toolName, r.toolInput, boundary, { thirdParty });
    return v?.decision === 'deny' ? v : null;
  }
  if (mode === 'bypassPermissions') return { decision: 'allow' };
  if (mode === 'dontAsk') {
    const v = nativeModeHookDecision({ mode, toolName, toolInput: r.toolInput, mcpAutoApproved: mcpAutoApproved(String(toolName || '')) });
    return v?.decision === 'allow' ? { decision: 'allow' } : { decision: 'deny', reason: DONT_ASK_DENY_REASON };
  }
  if (mode === 'acceptEdits') return null;
  const boundary = r.blockedPath || (r.decisionReasonType ? null : UNKNOWN_ASK_BOUNDARY);
  return autoDecide(mode, toolName, r.toolInput, boundary, { thirdParty });
}

export function permissionModeMismatch(guiMode, effective) {
  if (typeof effective !== 'string' || !effective) return null; // 旧版 CLI 不带该字段:不凭空判定
  if (guiMode !== 'auto' && guiMode !== 'plan') return null;
  return effective === guiMode ? null : { requested: guiMode, effective };
}

router.post('/chat/permission-mode', async (req, res) => {
  const { sessionId, mode } = req.body || {};
  if (!sessionId || !mode || !VALID_PERMISSION_MODES.has(mode)) {
    return res.status(400).json({ error: 'sessionId 与合法 mode 必填' });
  }
  // r345: 支线会话权限上限硬门禁：存储不可读立即 Fail-Closed 500；非放任档支线禁止切至放任档。
  let sideBranch = null;
  try {
    sideBranch = await getSideBranchAsync(sessionId);
  } catch {
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '支线元数据读取失败' });
  }
  if (sideBranch) {
    const permCeiling = checkBranchPermissionCeiling(sideBranch, mode);
    if (!permCeiling.ok) {
      return res.status(permCeiling.status).json({ ok: false, code: permCeiling.code, error: permCeiling.error });
    }
  }
  // r151a / r376 (M1): 服务端对 auto 的门控按目标会话独立绑定派生 isOfficial（存活独立绑定槽优先，否则查绑定存储；失效/损坏原样返 409 绝不回退全局）
  const permProviderRes = await resolveSessionIsOfficialForPermissionMode(sessionId, activeProcesses);
  if (!permProviderRes.ok) {
    return res.status(permProviderRes.status).json({
      ok: false,
      code: permProviderRes.code,
      error: permProviderRes.error,
    });
  }
  const sessionIsOfficial = permProviderRes.isOfficial;
  if (mode === 'auto' && gateAutoPermissionMode('auto', { official: sessionIsOfficial, enabled: readThirdPartyAutoSync() }).downgraded) {
    return res.status(409).json({ ok: false, code: 'THIRD_PARTY_AUTO_DISABLED', error: '第三方 provider 的「自动」档未开启' });
  }
  // r151d 判官 S2:从这里起到新档位记下(下面同步调的 modeChange 通知)之前算"切档进行中" —— 控制请求往返期间槽与最近一次切档
  // 都还是旧档位,跨会话自动处理的起回合前核对若照常通过,回合会落在切档之后的档位上(放宽方向即绕过类别规则)。核对据此退回排队。
  // r151f 修法 5:标记在排队之前就置上(覆盖排队时间);同一会话的切档按发起顺序逐个执行,锁一直拿到应答发出(客户端按发起顺序收到结果)。
  const switchKey = String(sessionId).toLowerCase();
  beginSessionModeSwitch(switchKey);
  await withSessionModeLock(sessionId, () => respondPermissionModeSwitch(res, sessionId, mode, switchKey, activeProcesses, { sessionIsOfficial }));
});

export async function respondPermissionModeSwitch(res, sessionId, mode, switchKey, procs = activeProcesses, opts = {}) {
  // r345: 锁内二次复核最新支线权限上限（消除等锁期间父会话收紧导致的放宽 TOCTOU 窗口）
  let latestBranchInLock = null;
  try {
    latestBranchInLock = isSideBranchesLoadedSync()
      ? getSideBranchSync(sessionId)
      : await getSideBranchAsync(sessionId);
  } catch {
    finishSessionModeSwitch(sessionId, switchKey, null);
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '支线元数据读取失败' });
  }
  if (latestBranchInLock) {
    const ceilInLock = checkBranchPermissionCeiling(latestBranchInLock, mode);
    if (!ceilInLock.ok) {
      finishSessionModeSwitch(sessionId, switchKey, null);
      return res.status(ceilInLock.status).json({ ok: false, code: ceilInLock.code, error: ceilInLock.error });
    }
  }
  // r376 (M1): 持锁进入后复核当前会话/槽位 isOfficial，确保 auto 门禁与挂起卡重裁与会话绑定一致
  let sessionIsOfficialInLock = typeof opts?.sessionIsOfficial === 'boolean' ? opts.sessionIsOfficial : null;
  if (mode === 'auto' || sessionIsOfficialInLock === null) {
    const lockProv = await resolveSessionIsOfficialForPermissionMode(sessionId, procs);
    if (!lockProv.ok) {
      if (mode === 'auto' || typeof opts?.sessionIsOfficial === 'boolean') {
        finishSessionModeSwitch(sessionId, switchKey, null);
        return res.status(lockProv.status).json({ ok: false, code: lockProv.code, error: lockProv.error });
      }
      sessionIsOfficialInLock = settingsProviderIsOfficial();
    } else {
      sessionIsOfficialInLock = lockProv.isOfficial;
    }
  }
  if (mode === 'auto' && gateAutoPermissionMode('auto', { official: sessionIsOfficialInLock, enabled: readThirdPartyAutoSync() }).downgraded) {
    finishSessionModeSwitch(sessionId, switchKey, null);
    return res.status(409).json({ ok: false, code: 'THIRD_PARTY_AUTO_DISABLED', error: '第三方 provider 的「自动」档未开启' });
  }
  // r151g 项2:进锁后、开始前快照"此刻界面档位"(能接新消息的进程的 guiMode,取最后一个)。409 = 界面回滚到
  // 这个旧档位,确认档位就记它;快照为 null(切档时没有能接新消息的进程)时不覆盖已有确认档位。
  const beforeMode = sessionLiveGuiMode(sessionId);
  let applied = null;
  try {
    applied = await applyPermissionModeToSlots(procs, sessionId, mode);
  } catch (err) {
    finishSessionModeSwitch(sessionId, switchKey, null);
    throw err;
  }
  const { attempted, delivered, failed, effectiveMode, adjusted, abortedProcIds, survivingProcIds } = applied;
  // r313:无论最终返回 200 还是 409,先按 procId 精准清理所有被中止槽位(超时/非法回执/分歧/被拒)的挂起权限卡。
  for (const pid of abortedProcIds || []) {
    try { dropPendingForProc(pid, '进程已中止'); } catch {}
  }
  const resolvedMode = effectiveMode || mode;
  // r345 R4: applyPermissionModeToSlots 等待期间父会话可能收紧为 guarded；返回后立即复核，越权则中止全部存活槽并拒绝返回 200
  const abortSurvivingSlots = (reason) => {
    const sessionKeyLow = String(sessionId || '').toLowerCase();
    for (const pid of survivingProcIds || []) {
      const s = procs.get(pid);
      if (s) {
        try { abortUnswitchedSlot(s); } catch {}
      }
      try { dropPendingForProc(pid, reason); } catch {}
    }
    for (const s of procs.values()) {
      if (s && String(s.sessionId || '').toLowerCase() === sessionKeyLow && survivingProcIds?.has(s.runId)) {
        try { abortUnswitchedSlot(s); } catch {}
      }
    }
  };
  let postBranch = null;
  try {
    postBranch = isSideBranchesLoadedSync()
      ? getSideBranchSync(sessionId)
      : await getSideBranchAsync(sessionId);
  } catch {
    abortSurvivingSlots('支线元数据读取失败，进程已中止');
    finishSessionModeSwitch(sessionId, switchKey, null);
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '支线元数据读取失败' });
  }
  if (postBranch) {
    const ceilPost = checkBranchPermissionCeiling(postBranch, resolvedMode);
    const ceilModePost = ceilPost.ok ? checkBranchPermissionCeiling(postBranch, mode) : ceilPost;
    if (!ceilModePost.ok) {
      abortSurvivingSlots('支线权限已收紧，进程已中止');
      finishSessionModeSwitch(sessionId, switchKey, null);
      return res.status(ceilModePost.status).json({ ok: false, code: ceilModePost.code, error: ceilModePost.error });
    }
  }
  // r151g 项2 / r313:复核通过后同步记:代数 +1、确认档位(实际生效档)、清"切档进行中"标记。
  const allFailed = attempted > 0 && delivered === 0;
  finishSessionModeSwitch(sessionId, switchKey, allFailed ? beforeMode : (applied.effectiveMode || mode));
  // A1 / r313 / r376 (M1) 切档重裁:仅对存活槽位的挂起卡按实际生效档位 effectiveMode 与会话级 sessionIsOfficialInLock 重裁;全拒/全非法时跳过。
  const tpForRejudge = resolvedMode === 'auto' && !sessionIsOfficialInLock;
  if (delivered > 0 || attempted === 0) {
    if (resolvedMode !== 'auto') {
      cleanupSessionAutoDenialState(sessionId, { reason: '权限模式已切出自动档' });
    }
    try {
      resolvePendingForSession(
        sessionId,
        (r) => rejudgePendingForMode(resolvedMode, r, { thirdParty: tpForRejudge }),
        delivered > 0 ? { allowedProcIds: survivingProcIds } : undefined,
      );
    } catch {}
  }
  // 有进程却一个都没收下 = 切档失败,如实回 409 带 CLI 原文(前端据此回滚档位并显示原因);
  // attempted 0(会话闲置,或只剩关闭中 / 输入已关的进程,r151f)不是失败,照常 200。
  if (attempted > 0 && delivered === 0) {
    return res.status(409).json({
      ok: false, attempted, delivered: 0, failed,
      error: failed[0]?.error || '权限档位切换被 CLI 拒绝',
    });
  }
  // r151c:切档生效(或会话没有进程)时通知(没挂接 = 跳过),传入实际生效档 resolvedMode。
  const persisted = callRuntimeHook('modeChange', { sessionId, mode: resolvedMode });
  if (persisted && typeof persisted.then === 'function') {
    let waitTimer = null;
    await Promise.race([persisted, new Promise((resolve) => {
      waitTimer = setTimeout(resolve, MODE_CHANGE_PERSIST_WAIT_MS);
      waitTimer.unref?.();
    })]);
    clearTimeout(waitTimer);
  }
  res.json({ ok: true, attempted, delivered, failed, effectiveMode: resolvedMode, adjusted: Boolean(adjusted) });
}

// ── 引导注入(无打断 steering)────────────────────────────────────────────────
// 「忙」的判据:复用块(:1107)那一行【只把 s.idle 取反】,其余存活条件逐字照抄。
//   复用块要的是 s.idle(回合间保活、等下一条消息)→ push 开【新回合】;
//   这里要的是 !s.idle(回合正在跑)→ 不传 priority:r7 真机实测【不传 = 消息在工具边界
//   折叠进当前回合,1 init/1 result】。SDK 类型里的 priority?('now'|'next'|'later')零文档、
//   未实测('later' 按类型语义才是另起回合),判官必修-5:未经真机 A/B 不得显式传值——
//   传错档会动摇 r7 取证的两形态落盘与回合切分契约。
// 与 v0.2.264 复活守卫自洽:主 agent 在 4s 去抖 finalize 之后续跑时,守卫(:1561)把
// slot.idle 翻回 false 并置 revived —— 那正是"确实有一个在跑的回合",此时注入应当成立,
// 所以判据用 s.idle(会随复活翻转)而不是 finishedAt/lastResultAt 这类不回退的时刻字段。
// 反过来 finalize 转 idle 的 slot 一律拒绝:对 idle slot push = 开一个前端不知道的新回合
// (SSE 已发 done 关闭,输出无人接),必须 409 让客户端回落入队。
// 【已知窄竞态】result 刚落、finalize 还没把 idle 置真的那几毫秒里注入 → 消息会变成
// 下一回合的开场且此时 SSE 可能已关。不额外加锁:这一形态与既有的"后台回合"完全同构,
// 由 backgroundPid 轮询 + auto-reattach 接住(slot 非 idle → /agents/active 报在跑 →
// 前端重开 SSE 回放 earlyLines),内容不丢。
export function findBusySlot(procs, sessionId) {
  if (!sessionId) return null;
  for (const [pid, s] of procs) {
    if (!s || s.sessionId !== sessionId) continue;
    if (s.idle || s.closing || s.pumpEnded || s.exitCode !== null) continue;
    if (!s.input) continue;
    return { pid, slot: s };
  }
  return null;
}

// r223(接口 3.7):同会话有进程「排队回合在跑」(slot.queuedTurn,泵没结束;含第二批第 22 条默认优先级单独成轮的那一轮),
// 或交付账本里有属于这个会话、无终态、所在进程泵没结束的
// later 编号(这一轮之后命令行会自己开始它们)→ true。POST /api/chat 据此回 409 queued-turn-running,不进等待段。
// 第三批第 27 条:init 之前交给旧版命令行(init 表明不发消息生命周期事件)的 later 编号不会有终态,不算(excludeNoLifecycle)。
export function sessionHasQueuedWork(procs, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  for (const s of procs.values()) if (s && s.sessionId === sessionId && s.queuedTurn && !s.pumpEnded) return true;
  return pendingHandoffs({ sessionId, priority: 'later', excludeNoLifecycle: true }).length > 0;
}

const STEER_SESSION_RE = /^[A-Za-z0-9._-]{1,128}$/;
const STEER_UUID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|steer-[a-z0-9-]+)$/;

export function validateSteerRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (typeof body.sessionId !== 'string' || typeof body.uuid !== 'string' || typeof body.content !== 'string') return null;
  const sessionId = body.sessionId.trim();
  const uuid = body.uuid.trim().toLowerCase();
  if (!STEER_SESSION_RE.test(sessionId) || uuid.length > 128 || !STEER_UUID_RE.test(uuid) || !body.content.trim()) return null;
  const effort = (typeof body.effort === 'string' && VALID_EFFORTS.has(body.effort)) ? body.effort : null;
  return effort ? { sessionId, uuid, content: body.content, effort } : { sessionId, uuid, content: body.content };
}

export function acceptSteer(procs, request) {
  for (const [pid, slot] of procs) {
    if (!slot || slot.sessionId !== request.sessionId) continue;
    const previous = slot.steerReceipts?.get(request.uuid);
    if (previous === undefined) continue;
    if (previous !== request.content) {
      return { status: 409, body: { ok: false, code: 'steer-id-conflict', error: '并入标识冲突' } };
    }
    return { status: 200, body: { ok: true, accepted: true, duplicate: true, pid: String(pid) } };
  }
  // r223 小修:账本里已有这个编号、但它没有开始也没被撤回,收下它的进程又已结束(消息随进程丢了,回执也随进程没了)→ 恢复改动前
  // 的做法:撤掉旧记录、按原流程再推一次(接口 3.12:/api/chat/steer 的应答与改动前相同;没有在跑的回合时照改动前回 no-active-turn)。
  // 已登记撤回的不动账本(应答照旧是撤回;核对接口仍按账本记录判)。其余重号(进程还活着、或已开始 / 已撤回)仍由 pushToBusySlot 回
  // queue-id-conflict。不改 pushToBusySlot:它被排队交付与 ⚡ 并入共用,那两处的重号判定不变。
  // 第二批第 20 条:只在旧记录的会话与这次请求的相同(或旧记录没记会话)时撤旧重推。属于别的会话 → 不动它,由 pushToBusySlot 回
  // queue-id-conflict:撤掉了,那个会话核对这条时就从「按账本判」变成「按会话文件判」,可能判成没发出去而重发。
  const prior = handoffStateOf(request.uuid);
  if (prior.known && !prior.slotAlive && handoffVerdictOf(request.uuid) === null && !isMessageWithdrawn(request.uuid)
    && (!prior.sessionId || prior.sessionId === request.sessionId)) {
    // r223 修:先确认有可推入的在跑回合,再撤旧记录重推(到 pushToBusySlot 之间没有让出点,它找到的是同一个进程)。没有在跑的回合
    // → 照改动前回 no-active-turn,旧记录不动:页面转本地待发,核对接口仍能按它判这条消息的去向。
    if (!findBusySlot(procs, request.sessionId)) {
      return { status: 409, body: { ok: false, code: 'no-active-turn', error: '当前没有可并入的回合' } };
    }
    abortHandoff(request.uuid);
  }
  // r217(接口 3.0.2,回合中并入这一处推入点):①查撤回登记 → ②记交付账本 → ③推入,整段同步。r223 起由 pushToBusySlot 做
  // (不带 priority:默认档即"同回合工具边界折叠",见 findBusySlot 上方注释),这里只把它的应答换回并入接口自己的文案。
  const result = pushToBusySlot(procs, request);
  if (result.status === 200) {
    // 推入成功后同步再找一次就是刚推入的那个进程(中间没有让出点,进程状态没变)。
    const hit = findBusySlot(procs, request.sessionId);
    if (hit) {
      if (!(hit.slot.steerReceipts instanceof Map)) hit.slot.steerReceipts = new Map();
      hit.slot.steerReceipts.set(request.uuid, request.content);
    }
    return { status: 200, body: { ok: true, accepted: true, duplicate: false, pid: result.body.pid } };
  }
  if (result.body?.code === 'no-active-turn') {
    return { status: 409, body: { ok: false, code: 'no-active-turn', error: '当前没有可并入的回合' } };
  }
  if (result.status === 500) {
    return { status: 500, body: { ok: false, code: 'steer-acceptance-unknown', error: '并入结果无法确认' } };
  }
  // 409 CHAT_MESSAGE_WITHDRAWN 与改动前相同;账本里已有这个编号、收下它的进程还活着,或它已开始 / 已撤回 → 409 queue-id-conflict
  // (r223:这样的编号不再交给命令行第二次;进程已结束、没开始也没撤回的见上面,照改动前再推)。
  return result;
}

/**
 * r223(接口 3.1 第 1–5 步、3.11):把一条消息推给这个会话在跑的回合,返回 { status, body }(文案按接口 3.1)。
 * /api/chat/queue 带 priority:'later';/api/chat/steer(经 acceptSteer)与 ⚡ 并入(/api/chat/queue/promote 第 ② 步)不带。
 * 依次:查撤回登记 → 查交付账本重号(不论哪个会话)→ findBusySlot → 带 later 时命令行不发消息生命周期事件则拒(第二批第 17 条)
 * → 带 later 时在跑的是跨会话自动回合则拒 → 记账本 → 推入。
 * 整个函数没有 await:查撤回登记与推入在同一段同步代码里,与回退判定互斥(同 r217 的推入点)。
 */
export function pushToBusySlot(procs, request, { priority = null } = {}) {
  if (isMessageWithdrawn(request.uuid)) return { status: 409, body: messageWithdrawnBody() };
  if (handoffStateOf(request.uuid).known) return { status: 409, body: queueErrorBody('queue-id-conflict') };
  const hit = findBusySlot(procs, request.sessionId);
  if (!hit) return { status: 409, body: queueErrorBody('no-active-turn') };
  // r223 第二批第 17 条:排队交付靠命令行的消息生命周期事件认出这条消息的去向(核对、收尾、拦 POST /api/chat 都按它)。收这条的
  // 进程启动时 system/init 的能力表不含 msg_lifecycle_v1(旧版命令行;init 里没有能力表同样按不含)→ 不记账本、不推入,应答带进程号,
  // 页面把条目留在本地排队、这一轮结束后由排空发出,对这个进程不再交付。不带 priority 的推入(⚡ 并入、steer)不看能力表。
  // 第三批第 27 条:只在进程已输出过 init 时这样判。还没输出 init(冷启动,命令行已在从标准输入收消息并排队)→ 照常推入、记账本;
  // init 随后表明是旧版时,消息泵把这类编号标成不会有终态(markLaterWithoutLifecycle)。
  if (priority === 'later' && hit.slot.cliInitSeen === true
    && !(Array.isArray(hit.slot.cliCapabilities) && hit.slot.cliCapabilities.includes('msg_lifecycle_v1'))) {
    return { status: 409, body: { ...queueErrorBody('native-queue-unsupported'), pid: String(hit.pid) } };
  }
  if (priority === 'later' && hit.slot.internalTurn) return { status: 409, body: queueErrorBody('internal-turn') };
  const msg = {
    type: 'user',
    // r193:pushContent 是改写后的内容(带图片块的数组);回执仍按原字符串 request.content 记与比对。
    message: { role: 'user', content: request.pushContent ?? request.content },
    parent_tool_use_id: null,
    uuid: request.uuid,
  };
  // 不带优先级时消息里没有这个字段(并入实测靠"不传");'later' = 这一轮之后另起一轮,同时排着的合成一轮(调研 R1)。
  if (priority) msg.priority = priority;
  beginHandoff(request.uuid, { sessionId: request.sessionId, procId: hit.pid, priority });
  try {
    if (!hit.slot.input.push(msg)) {
      abortHandoff(request.uuid); // 输入队列已关:消息没交给命令行
      return { status: 409, body: queueErrorBody('no-active-turn') };
    }
  } catch {
    abortHandoff(request.uuid);
    return { status: 500, body: queueErrorBody('queue-acceptance-unknown') };
  }
  // 第二批第 22 条:不带优先级的这条若没赶上工具边界,命令行会在这一轮之后让它单独成轮;记下编号,那一轮开始时
  // trackQueueLifecycle 据此记「排队回合在跑」(开始或有终态后删掉)。
  if (!priority) {
    if (!(hit.slot.midTurnPushes instanceof Set)) hit.slot.midTurnPushes = new Set();
    hit.slot.midTurnPushes.add(request.uuid);
  }
  return { status: 200, body: { ok: true, accepted: true, pid: String(hit.pid) } };
}

// 独立路由(照 /chat/permission-mode 形态:按 sessionId 找 slot → 直接对 slot 动作),
// 完全绕开 POST /chat 的复用块与 tearingDown 等待/强杀段 —— 那两段一个字不动。
// r193:要读图时改成「先校验,再读图组装,组装完之后才由 acceptSteer 现场判断回合还忙不忙并推进」
// (等待期间回合结束了就照常回 409,页面按现有逻辑转入待发)。不读图时不 await,与改动前一样同步走完。
// 回执比对仍用原字符串。
// 处理器是 async:意外异常不再由框架回 500,而会变成没人处理的拒绝、请求悬着。整体兜底 ——
// 还没发出应答就回与 acceptSteer 推送失败时相同的 500(页面按「结果不明」处理,用同一标识重试、回执去重)。
// export 仅为可单测(procs 可注入)。
// r237-2:回合进行中排队/并入/引导推入前的思考强度热切限时(1500ms),小于前端 QUEUE_TIMEOUTS
// (deliver/steer 4000ms、promote 6000ms 含最多 1500ms 撤回),避免热切卡住导致前端先超时转核对撤回。
const QUEUE_EFFORT_HOT_SWITCH_TIMEOUT_MS = 1500;

// r237-2:回合进行中排队交付 / 并入 / 引导推入前检测思考强度变化,若与在跑进程当前强度不同则经原生
// applyFlagSettings 热切并同步 slot.currentEffort。无变化或无需热切时同步返回 null(不产生多余微任务让出);
// 失败或超时仅打警告,绝不阻断推入。
function applyEffortForBusySlot(procs, sessionId, effort) {
  if (typeof effort !== 'string' || !VALID_EFFORTS.has(effort)) return null;
  const hit = findBusySlot(procs, sessionId);
  if (!hit) return null;
  const { slot } = hit;
  if (slot.currentEffort === effort || typeof slot.query?.applyFlagSettings !== 'function') return null;
  return enqueueSlotFlagSettings(slot, () => {
    let pending;
    try {
      pending = slot.query.applyFlagSettings({ effortLevel: effort });
    } catch (e) {
      console.warn(`[chat] 推入前热切思考强度失败(${effort}):`, e?.message || e);
      return false;
    }
    return withControlTimeout(Promise.resolve(pending), QUEUE_EFFORT_HOT_SWITCH_TIMEOUT_MS, '切换思考强度')
      .then(() => {
        slot.currentEffort = effort;
        return true;
      })
      .catch((e) => {
        if (e?.controlTimeout) slot.currentEffort = undefined;
        console.warn(`[chat] 推入前热切思考强度失败(${effort}):`, e?.message || e);
        return false;
      });
  });
}

// r237-2:steer 热切前的只读预检(口径与 acceptSteer / pushToBusySlot(priority:null) / promote 对齐),
// 避免在重号/冲突/已撤回/无在跑槽场景下篡改进程 currentEffort。
function canPrecheckEffortForSteer(procs, request) {
  for (const slot of procs.values()) {
    if (!slot || slot.sessionId !== request.sessionId) continue;
    if (slot.steerReceipts?.get(request.uuid) !== undefined) return false;
  }
  if (isMessageWithdrawn(request.uuid)) return false;
  const prior = handoffStateOf(request.uuid);
  if (prior.known && !(!prior.slotAlive && handoffVerdictOf(request.uuid) === null
    && (!prior.sessionId || prior.sessionId === request.sessionId))) {
    return false;
  }
  return !!findBusySlot(procs, request.sessionId);
}

export async function handleSteerPost(req, res, procs = activeProcesses) {
  if (!checkChatScopeBody(req, res)) return;
  try {
    const request = validateSteerRequest(req.body);
    if (!request) {
      return res.status(400).json({ ok: false, code: 'invalid-steer-request', error: '并入请求参数无效' });
    }
    const preHit = findBusySlot(procs, request.sessionId);
    if (preHit && !checkActiveSlotStandardScope(req, res, preHit.slot)) return;
    if (preHit && !(await checkActiveSlotSideBranchCompat(req, res, preHit.slot))) return;
    const plan = planTurnContent(
      request.content,
      () => steerModelFor(req.body, request.sessionId, procs),
      preHit?.slot?.noVisionFn ? { noVision: preHit.slot.noVisionFn } : undefined,
    );
    const { content, imageAttachFields } = plan.read ? await readTurnImages(plan.text) : plan;
    if (request.effort && canPrecheckEffortForSteer(procs, request)) {
      const switching = applyEffortForBusySlot(procs, request.sessionId, request.effort);
      if (switching && typeof switching.then === 'function') await switching;
    }
    const finalHit = findBusySlot(procs, request.sessionId);
    if (finalHit && !checkActiveSlotStandardScope(req, res, finalHit.slot)) return;
    if (finalHit && !(await checkActiveSlotSideBranchCompat(req, res, finalHit.slot))) return;
    const result = acceptSteer(procs, { ...request, pushContent: content });
    if (result.status === 200 && request.sessionId) {
      try { cancelSessionPredict(request.sessionId); } catch {}
    }
    res.status(result.status).json(result.status === 200 ? { ...result.body, ...imageAttachFields } : result.body);
  } catch {
    console.warn('[steer] 并入处理异常,回结果不明');
    if (!res.headersSent) {
      try {
        res.status(500).json({ ok: false, code: 'steer-acceptance-unknown', error: '并入结果无法确认' });
      } catch { /* 连应答都写不出(连接已断)—— 没有别的可做 */ }
    }
  }
}
router.post('/chat/steer', (req, res) => handleSteerPost(req, res));

// ── r223:回合进行中的排队消息交给命令行自带的队列(接口 3.1–3.4)────────────────────────────
// 处理函数在 chat-queue.js(依赖全部注入,单测用假对象);挂在本路由器上,与其他 /api 路由同一套来源校验与鉴权。
// 命令行配置目录与读历史同一个根目录(~/.claude);会话文件按请求给的工作区路径、用读历史共用的目录名规则得出。
const cliConfigDir = () => pathJoin(homedir(), '.claude');
// 会话记录文件:按请求给的工作区路径、用读历史共用的目录名规则得出(排队接口与 r228 的发送锁共用)。
async function cliSessionFileOf(sessionId, cwd) {
  const projectsDir = pathJoin(cliConfigDir(), 'projects');
  const { name } = await resolveProjectDirName(cwd, { projectsDir });
  return pathJoin(projectsDir, name, `${sessionId}.jsonl`);
}
// r228(方案 1.2a):会话锁(services/session-op-lock.js)出队后的复查用这里的进程表与命令行登记。回合在跑的判据与 session-history.js
// 的 isSessionRunning 相同(本会话有存活、非空闲、canonical 回合没结算的进程);登记排除本后端起的命令行(本会话各进程的 cliPid,
// 不论空闲与否:本后端自己的进程不算「别处在用」)。
setSessionOpChecks({
  isRunning: (sessionId) => getActiveChatProcesses().some((p) => p.sessionId === sessionId && p.exitCode === null && !p.idle && p.turnRunning),
  hasQueuedWork: (sessionId) => sessionHasQueuedWork(activeProcesses, sessionId),
  registration: (sessionId) => {
    const ownPids = [];
    for (const s of activeProcesses.values()) {
      if (s?.sessionId === sessionId && Number.isSafeInteger(s.cliPid) && s.cliPid > 0) ownPids.push(s.cliPid);
    }
    return liveRegistration(sessionId, { configDir: cliConfigDir(), ownPids });
  },
});
const queueHandlers = createQueueHandlers({
  procs: activeProcesses,
  pushToBusySlot,
  ledger: { withdrawUuids: withdrawSessionUuids, sessionHandoffs, handoffStateOf, handoffVerdictOf, isMessageWithdrawn, pendingHandoffs },
  liveRegistration: (sessionId, { ownPids } = {}) => liveRegistration(sessionId, { configDir: cliConfigDir(), ownPids }),
  sessionFileOf: cliSessionFileOf,
  scanQueueEvidence,
  now: () => Date.now(),
  // 读图组装照 /api/chat/steer(handleSteerPost):同步判断要不要读图,只有要读时才返回 Promise。
  prepareContent: (content, { body, sessionId }) => {
    const busyHit = findBusySlot(activeProcesses, sessionId);
    const plan = planTurnContent(
      content,
      () => steerModelFor(body, sessionId, activeProcesses),
      busyHit?.slot?.noVisionFn ? { noVision: busyHit.slot.noVisionFn } : undefined,
    );
    return plan.read ? readTurnImages(plan.text) : plan;
  },
  // r237-2:排队交付与并入推入前热切思考强度(与 /api/chat/steer 同口径)。
  applyEffort: (sessionId, effort) => applyEffortForBusySlot(activeProcesses, sessionId, effort),
  // r335 & r345:公网 standard 档与支线收紧槽位禁止向不兼容活跃槽注入排队/并入消息。
  beforePushSlot: (req, res, slot) => {
    if (!checkActiveSlotStandardScope(req, res, slot)) return false;
    return checkActiveSlotSideBranchCompat(req, res, slot);
  },
});
router.post('/chat/queue', (req, res) => {
  if (!checkChatScopeBody(req, res)) return;
  return queueHandlers.queue(req, res);
});
router.post('/chat/queue/withdraw', (req, res) => queueHandlers.withdraw(req, res));
router.post('/chat/queue/promote', (req, res) => {
  if (!checkChatScopeBody(req, res)) return;
  return queueHandlers.promote(req, res);
});
router.post('/chat/queue/status', (req, res) => queueHandlers.status(req, res));

// r223(接口 3.5):退出流程第 ① 步的依赖,server/index.js 登记 releaseQueuedForShutdown(chat-queue.js)时传入。
// 进程表的键就是交付账本里的进程号(runId 恒等于 pid)。
export const queueShutdownDeps = {
  procs: activeProcesses,
  ledger: { pendingHandoffs, withdrawUuidsOfSlot },
  markClosing: (uuids) => { for (const uuid of uuids) releasingForShutdown.add(uuid); },
};

// ── r198 转到后台(回合进行中把前台命令转到后台,等同终端里的 Ctrl+B)───────────────────────
// 用的是 SDK 的 Query.backgroundTasks(toolUseId):被挡住的工具调用马上拿到「在后台运行」的结果,这一轮接着走,
// 任务跑完命令行发 task_notification 并自动起一轮通知模型。只按 tool_use_id 调(不带参数时命令行回 {}、SDK 映射成
// true,登记前调用其实什么都没转,实验 P),多个目标并发调,总时限 5 秒。
// 簿记(都在槽上,消息泵里同步维护,见 applyBackgroundSignals):
//   liveTasks 条目补 fg(task_started 的 is_backgrounded === false)/ parentTaskId / description / timeoutMs /
//     movedAt(被转到后台的时刻)/ outputPath(从被转走那条工具结果的原句里取);
//   openCalls:本回合主线程已发出、还没出结果的工具调用 toolUseId → { epoch, timeoutMs }(不按工具名过滤,
//     只排除 run_in_background 的);
//   pendingMove:{ epoch, ids } —— 「全部」请求到达时还没登记的调用,一登记就转走。
// 停止规则不变:被转走的 Bash 仍是 kind 'shell',选择性停止保留它(实验 B:转走后 interrupt 不杀它)。
export const LONG_FG_TIMEOUT_MS = 1_800_000;   // 前台时限超过它的命令,「全部」模式不转(后台时限约 30 分钟)
export const BG_MOVE_TOTAL_TIMEOUT_MS = 5_000;
const BG_TOOL_USE_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function validateBackgroundRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (typeof body.sessionId !== 'string') return null;
  const sessionId = body.sessionId.trim();
  if (!STEER_SESSION_RE.test(sessionId)) return null;
  let toolUseId = null;
  if (body.toolUseId !== undefined) {
    if (typeof body.toolUseId !== 'string') return null;
    toolUseId = body.toolUseId.trim();
    if (!BG_TOOL_USE_RE.test(toolUseId)) return null;
  }
  return { sessionId, toolUseId };
}

// 当前回合绑着跨会话消息(回合开始时绑的 tag,见 xsession.js)且还没结束。这种回合不转后台:命令被转走后这一轮
// 很快结束,消息会被结算成"已完成",而命令行随后自己起的通知回合没有 tag,结果回不到那条消息。
export function isXsBoundTurn(slot) {
  const rt = slot?.runtimeTurn;
  return !!(rt && !rt.ended && rt.tag && typeof rt.tag === 'object' && rt.tag.xsMessageId);
}

// 这一轮收到了停止请求、还没收尾。收尾之后(turnSettled)命令行自己续跑的通知回合不算"正在停止"。
export function isTurnStopping(slot) {
  return !!(slot && slot.turnStopRequested && !slot.turnSettled);
}

const timeoutOf = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isLongTimeout = (ms) => typeof ms === 'number' && ms > LONG_FG_TIMEOUT_MS;

// 「全部」模式的目标。targets:主线程(无 parentTaskId)仍在前台、前台时限不超长的已登记任务;pending:本世代还没登记、
// 没出结果、时限不超长的调用;skipped:时限超长的(登记与否都算)。纯函数。
export function planBackgroundTargets(liveTasks, openCalls, epoch) {
  const targets = [];
  const pending = [];
  const skipped = [];
  const registered = new Set();
  for (const t of (liveTasks instanceof Map ? liveTasks.values() : [])) {
    if (!t || typeof t.toolUseId !== 'string' || !t.toolUseId) continue;
    registered.add(t.toolUseId);
    if (t.fg !== true || t.parentTaskId) continue;
    const ms = timeoutOf(t.timeoutMs) ?? timeoutOf(openCalls?.get?.(t.toolUseId)?.timeoutMs);
    if (isLongTimeout(ms)) { skipped.push({ toolUseId: t.toolUseId, reason: 'LONG_TIMEOUT' }); continue; }
    targets.push(t.toolUseId);
  }
  for (const [id, c] of (openCalls instanceof Map ? openCalls : [])) {
    if (registered.has(id) || !c || (c.epoch | 0) !== (epoch | 0)) continue;
    if (isLongTimeout(c.timeoutMs)) { skipped.push({ toolUseId: id, reason: 'LONG_TIMEOUT' }); continue; }
    pending.push(id);
  }
  return { targets, pending, skipped };
}

// 给轮询用(/agents/active):进程活着才报;都只在有值时出现。
//   fgTasks:主线程里仍在前台的任务(回合进行中才有);xsTurn:当前回合绑着跨会话消息;
//   movedTasks:被转到后台、还活着的任务(进程面板据此在切回 / 刷新后补列)。
export function liveTurnSnapshot(slot) {
  const out = {};
  if (!slot || slot.exitCode !== null || slot.pumpEnded) return out;
  const fgTasks = [];
  const movedTasks = [];
  for (const [taskId, t] of (slot.liveTasks instanceof Map ? slot.liveTasks : [])) {
    if (!t || typeof t.toolUseId !== 'string' || !t.toolUseId) continue;
    if (t.fg === true && !t.parentTaskId && !slot.idle) fgTasks.push(t.toolUseId);
    if (t.movedAt) movedTasks.push({ toolUseId: t.toolUseId, taskId, outputPath: t.outputPath || null, description: t.description || '' });
  }
  if (fgTasks.length) out.fgTasks = fgTasks;
  if (isXsBoundTurn(slot)) out.xsTurn = true;
  if (movedTasks.length) out.movedTasks = movedTasks;
  return out;
}

// 被转走那条工具结果的原句:「… Output is being written to: <路径> If it is still running after 30m …」。
// 取法与页面(App.jsx 后台任务那条)同一条正则:非贪婪匹配到第一个 .output,路径可以含空格。
export function bgOutputPathOf(text) {
  const m = typeof text === 'string' ? /written to:\s*(.+?\.output)/.exec(text) : null;
  return m ? m[1] : null;
}
const toolResultTextOf = (content) => (typeof content === 'string' ? content
  : (Array.isArray(content) ? content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : ''));

function markBackgrounded(t, now) {
  if (!t || t.fg !== true) return;
  t.fg = false;
  if (!t.movedAt) t.movedAt = now;
}

// 消息泵每条消息调一次(在 liveTasks 簿记之后)。只改簿记;唯一的外部动作是待移命中时不等待地调一次 backgroundTasks。
export function applyBackgroundSignals(slot, m, now = Date.now()) {
  if (!slot || !m || typeof m !== 'object') return;
  if (!(slot.openCalls instanceof Map)) slot.openCalls = new Map();
  const live = slot.liveTasks instanceof Map ? slot.liveTasks : null;
  const epoch = slot.turnEpoch | 0;
  if (m.type === 'assistant' && !m.parent_tool_use_id && Array.isArray(m.message?.content)) {
    for (const b of m.message.content) {
      if (b?.type !== 'tool_use' || typeof b.id !== 'string' || !b.id) continue;
      if (b.input?.run_in_background === true) continue;
      slot.openCalls.set(b.id, { epoch, timeoutMs: timeoutOf(b.input?.timeout) });
    }
    return;
  }
  if (m.type === 'user' && !m.parent_tool_use_id && Array.isArray(m.message?.content)) {
    const results = m.message.content.filter((b) => b?.type === 'tool_result' && typeof b.tool_use_id === 'string');
    for (const b of results) {
      slot.openCalls.delete(b.tool_use_id);
      slot.pendingMove?.ids?.delete?.(b.tool_use_id); // 登记前就出了结果(3 秒内跑完的命令):待移作废
      if (live) for (const t of live.values()) if (t && t.toolUseId === b.tool_use_id) t.fg = false; // 出了结果 = 不再挡在前台
    }
    // tool_use_result 是整条消息的;只有一个工具结果时才能确定它属于谁
    if (results.length === 1 && live && isMovedToBackgroundResult(m.tool_use_result)) {
      const b = results[0];
      const byTask = typeof m.tool_use_result.backgroundTaskId === 'string' ? live.get(m.tool_use_result.backgroundTaskId) : null;
      const t = (byTask && byTask.toolUseId === b.tool_use_id) ? byTask
        : [...live.values()].find((x) => x && x.toolUseId === b.tool_use_id);
      if (t) {
        if (!t.movedAt) t.movedAt = now;
        const p = bgOutputPathOf(toolResultTextOf(b.content));
        if (p) t.outputPath = p;
      }
    }
    return;
  }
  if (m.type !== 'system' || !live) return;
  if (m.subtype === 'task_started' && m.task_id) {
    const t = live.get(m.task_id);
    if (!t) return;
    t.fg = m.is_backgrounded === false;   // 字段缺失(旧命令行)按"不是前台"处理,转后台不生效
    t.parentTaskId = m.parent_task_id || null;
    if (typeof m.description === 'string') t.description = m.description;
    t.timeoutMs = timeoutOf(m.tool_use_id ? slot.openCalls.get(m.tool_use_id)?.timeoutMs : null);
    // 登记前待移:「全部」请求到达时它还没登记,现在一登记就按 id 转走(本世代、没停止、不是跨会话回合才转)
    const pm = slot.pendingMove;
    if (t.fg && !t.parentTaskId && m.tool_use_id && pm && pm.epoch === epoch && pm.ids?.has(m.tool_use_id)) {
      pm.ids.delete(m.tool_use_id);
      if (!isTurnStopping(slot) && !isXsBoundTurn(slot)) fireBackgroundMove(slot, m.tool_use_id, t);
    }
    return;
  }
  if (m.subtype === 'task_updated' && m.task_id && m.patch?.is_backgrounded === true) {
    markBackgrounded(live.get(m.task_id), now);
    return;
  }
  if (m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks)) {
    // 存活集只含后台任务:在集内的前台条目 = 已经被转到后台
    for (const x of m.tasks) if (x && x.task_id) markBackgrounded(live.get(x.task_id), now);
  }
}

// 待移命中时调一次 backgroundTasks,不等待(消息泵里不加 await)。请求早已回过 200,失败静默,只记一行日志(工具 id 与命令行原话)。
function fireBackgroundMove(slot, toolUseId, entry) {
  const warn = (e) => console.warn(`[bg] 登记后转到后台失败 ${toolUseId}:${String(e?.message || e).slice(0, 200)}`);
  try {
    Promise.resolve(slot.query?.backgroundTasks?.(toolUseId))
      .then((ok) => { if (ok === true) markBackgrounded(entry, Date.now()); }, warn);
  } catch (e) { warn(e); }
}

// 回合收尾:没有挡在前台的调用了。
export function resetBackgroundTurnState(slot) {
  if (!slot) return;
  if (slot.openCalls instanceof Map) slot.openCalls.clear();
  slot.pendingMove = null;
  if (slot.liveTasks instanceof Map) for (const t of slot.liveTasks.values()) if (t && t.fg) t.fg = false;
}

// 对 targets 并发调 backgroundTasks,总时限 totalMs。每个目标的结局:ok(moved 为命令行回的布尔)/ error / timeout。
export async function moveTargetsToBackground(query, targets, totalMs = BG_MOVE_TOTAL_TIMEOUT_MS) {
  const results = targets.map(() => ({ state: 'timeout' }));
  const calls = targets.map((id, i) => {
    let p;
    try { p = Promise.resolve(query.backgroundTasks(id)); } catch (e) { p = Promise.reject(e); }
    return p.then((v) => { results[i] = { state: 'ok', moved: v === true }; }, (e) => { results[i] = { state: 'error', error: e }; });
  });
  let timer = null;
  const deadline = new Promise((resolve) => { timer = setTimeout(resolve, totalMs); });
  await Promise.race([Promise.allSettled(calls), deadline]);
  clearTimeout(timer);
  return targets.map((id, i) => ({ id, ...results[i] }));
}

const BG_NO_ACTIVE_BODY = Object.freeze({ ok: false, code: 'BG_NO_ACTIVE_TURN', error: '这个会话当前没有正在运行的回合' });

// POST /api/chat/background-tasks。先判先回:参数 → 有没有在跑的回合 → 跨会话回合 → 正在停止 → 算目标 → 调 SDK。
// 只做「前台 → 后台」:从不 interrupt / abort / 关输入,不动 turnEpoch / stopTimer / closing。export 仅为可单测(procs 可注入)。
export async function handleBackgroundTasksPost(req, res, procs = activeProcesses) {
  try {
    const request = validateBackgroundRequest(req.body);
    if (!request) return res.status(400).json({ ok: false, code: 'BG_INVALID_INPUT', error: '转到后台的请求参数无效' });
    const hit = findBusySlot(procs, request.sessionId);
    if (!hit) return res.status(409).json({ ...BG_NO_ACTIVE_BODY });
    const { slot } = hit;
    const pid = String(hit.pid);
    if (isXsBoundTurn(slot)) return res.status(409).json({ ok: false, code: 'BG_XS_TURN', error: '这一轮在处理跨会话消息,不能移到后台' });
    if (isTurnStopping(slot)) return res.status(409).json({ ok: false, code: 'BG_STOPPING', error: '这一轮正在停止' });
    const query = slot.query;
    // 进程还在冷启(query 没建好):不可能有前台任务,按"没东西可转"回
    if (!query || typeof query.backgroundTasks !== 'function') return res.json({ ok: true, pid, moved: [], pending: [], skipped: [] });
    let targets;
    let pending = [];
    let skipped = [];
    if (request.toolUseId) {
      targets = [request.toolUseId];   // 按钮那一路:只转这一条,不套长时限保护(页面已确认过),不产生待移
    } else {
      ({ targets, pending, skipped } = planBackgroundTargets(slot.liveTasks, slot.openCalls, slot.turnEpoch | 0));
      if (pending.length) {
        // 还没登记的记成待移(同一世代的合并):一登记就由消息泵转走,见 applyBackgroundSignals
        const epoch = slot.turnEpoch | 0;
        const prev = slot.pendingMove && slot.pendingMove.epoch === epoch ? slot.pendingMove.ids : null;
        slot.pendingMove = { epoch, ids: new Set([...(prev || []), ...pending]) };
      }
    }
    if (!targets.length) return res.json({ ok: true, pid, moved: [], pending, skipped });
    const outcomes = await moveTargetsToBackground(query, targets, BG_MOVE_TOTAL_TIMEOUT_MS);
    const moved = outcomes.filter((o) => o.state === 'ok' && o.moved).map((o) => o.id);
    const now = Date.now();
    for (const id of moved) {
      for (const t of (slot.liveTasks instanceof Map ? slot.liveTasks.values() : [])) if (t && t.toolUseId === id) markBackgrounded(t, now);
    }
    if (outcomes.some((o) => o.state === 'timeout')) {
      return res.status(504).json({ ok: false, code: 'BG_TIMEOUT', error: '5 秒内没有收到命令行确认,结果未知', moved, pending, skipped });
    }
    const failed = outcomes.find((o) => o.state === 'error');
    if (failed) {
      const after = findBusySlot(procs, request.sessionId);
      const closedMsg = /Query closed/i.test(String(failed.error?.message || ''));
      if (closedMsg || !after || after.slot !== slot) return res.status(409).json({ ...BG_NO_ACTIVE_BODY });
      const said = String(failed.error?.message || failed.error || '').slice(0, 200);
      return res.status(409).json({ ok: false, code: 'BG_REJECTED', error: `命令行拒绝转到后台:${said}`, moved, pending, skipped });
    }
    return res.json({ ok: true, pid, moved, pending, skipped });
  } catch (e) {
    console.warn('[bg] 转到后台处理异常:', e?.message || e);
    if (!res.headersSent) {
      try { res.status(500).json({ ok: false, code: 'BG_INTERNAL', error: '转到后台处理异常,结果未知' }); } catch { /* 连接已断 */ }
    }
  }
}
router.post('/chat/background-tasks', (req, res) => handleBackgroundTasksPost(req, res));

// 并入时判断「能不能看图」用的模型:请求里带了就用它,否则用这个会话正在跑的进程的模型;都没有交给
// upstreamNoVision 用中转站当前的默认模型。
function steerModelFor(body, sessionId, procs) {
  if (typeof body?.model === 'string' && body.model.trim()) return body.model;
  for (const slot of procs.values()) {
    if (slot?.sessionId === sessionId && slot.model) return slot.model;
  }
  return undefined;
}


// ── SSE 接管协议(修「关窗格后重开会话历史空」)────────────────────────────────
// 原来 slot.attached 为真就回 409 拒绝。可老监听多半是僵尸:客户端关窗格时从不 abort
// (已在 App.jsx 补 detachStream,这里是第二道保险,也覆盖崩溃/断网等 close 事件丢失的
// 情况),于是新窗格被永久挡在门外 —— 没有任何追加通道,只剩一条承诺"自动追加"的横幅。
// 改成「新连接接管」:主动 end 掉老响应,它的 req.on('close') 照常跑清理。
// attachToken 是这条协议的唯一防线:老连接的 close 回调必然晚于新 attach 到达,若无条件
// 把 slot.attached 置 false,下一个 attach 又会走接管分支踢掉刚接上的正常连接(attach 抖动)。
// 故让位只在【自己仍是当前持有者】时生效。纯函数,tests/unit/check-stream-attach-takeover.mjs 真 import。
let attachSeq = 0;

// 「被接管」必须由服务端明说(批J J2)。客户端原来只能从「reader 无 done 却正常结束」去
// 猜自己被接管,可 WebView 空闲掐断 / 网络断开也是同一形态 —— 猜错一次就把 reattach 闩锁
// 焊死(本回合内永不重连),横幅一直挂、内容只能等回合结束一次性塞入。故 end 之前先给每个
// 旧响应写一行 detached 事件,让客户端确定性区分「被接管」与「传输掉线」。
export const DETACHED_TAKEOVER_LINE = JSON.stringify({ type: 'detached', reason: 'takeover' });

export function claimAttach(slot, token) {
  if (slot.attached) {
    // 先 end 老响应再清 listeners:end 之后老连接的 safeWrite 有 closed/!res.writable 守卫,
    // 写不进去只静默返回,不会与新连接双写同一条流。
    // 告知与 end 分两步各自 try/catch:某条连接已死(EPIPE)不得跳过它的 end,更不得中断
    // 其余连接的清理 —— 接管走不完的话新窗格永远接不上。
    // 走 ev.onLine 而不是自己拼 `data: `:它就是这条连接的写函数(带 closed/writable 守卫),
    // 且 detached 不匹配 `{"type":"done"` 前缀,不会被误当收尾控制行。
    for (const ev of [...(slot.attachments || [])]) {
      try { ev.onLine?.(DETACHED_TAKEOVER_LINE); } catch { /* 写不进去也要往下走 end */ }
      try { ev.end(); } catch { /* 已断开 */ }
    }
    slot.attachments?.clear();
    slot.listeners.clear();
  }
  slot.attached = true;
  slot.attachToken = token;
  return slot;
}

export function releaseAttach(slot, token, onLine) {
  slot.listeners.delete(onLine);
  for (const ev of (slot.attachments || [])) {
    if (ev.onLine === onLine) { slot.attachments.delete(ev); break; }
  }
  if (slot.attachToken === token) slot.attached = false; // 只有仍是当前持有者才让位
  return slot;
}

// R13 游标闸门(纯判定 + 直接写 JSON 错误体):afterSeq 必须是非负安全整数,runId 若给出
// 必须就是本运行的 —— 任一不通过都【不建立事件流】(不写 text/event-stream 头)。
const AFTER_SEQ_RE = /^\d+$/;
const RUN_NOT_FOUND_BODY = { ok: false, code: 'RUN_NOT_FOUND', error: '运行不存在或已超出保留期' };

export function parseAfterSeq(raw) {
  if (raw === undefined || raw === null) return { ok: true, afterSeq: null };
  const s = String(raw);
  if (!AFTER_SEQ_RE.test(s)) return { ok: false };            // 非数字/负数/小数/含空白
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) return { ok: false }; // 超安全整数
  return { ok: true, afterSeq: n };
}

// R13 带游标重连的重放:只回 seq > 游标的事件(同一 seq 可重放,客户端按 seq 去重只计一次)。
// 重放自环形窗即已覆盖 earlyLines 的全部内容(两者同源),故顺手清空缓冲 —— 不清会和下面的
// 无游标分支重复投递同一批事件。
export function replayEventLog(slot, afterSeq, onLine) {
  for (const ev of (slot.eventLog || [])) if (ev.seq > afterSeq) onLine(ev.line);
  slot.earlyLines.length = 0;
  slot.earlyOverflowed = false;
}

// 盖章行的尾部形状(stampRunEvent 注入的那两个键),识别与取值共用一份。
const STAMP_TAIL_RE = /,"runId":("[^"]*"),"seq":(\d+)\}$/;

// R13:流级通知帧(early_overflow / 缓冲里的 error / 泵收尾补发的 done / stream_gap)不是经
// deliverLine 出去的,写出前在这里补同一套盖章 —— 合同要求"流事件包含 runId 及单调 seq",
// 这条对退化路径同样成立。这类帧只回当前连接,不进环形窗(keep=false):它们是"相对这次连接"
// 的通知,重放给下一个连接没有意义。已盖章的行原样返回,不重复吃号。
export function stampStreamNotice(slot, line) {
  if (STAMP_TAIL_RE.test(line)) return line;
  return stampRunEvent(slot, line, false);
}

// r177:回合开始以来还没有连接读过、缓冲也没溢出过 ⇒ 这次(无游标的)回放从回合起点起是完整的。
// 回放之前先明说一声并带上回合开始时刻:没有直播快照可种回的重接(命令行开口前切走再切回)据此
// 按正常发送的方式画直播气泡、按回合开始时刻截断历史。判据保守:标记不是明确的 true(回合起点
// 没置位、复活续跑、任何一次接上过)、带游标重连、溢出过、拿不到开始时刻,一律不发(不发 = 页面
// 维持降级显示)。返回通知行或 null;置"已读"由调用方在每次接上时做,与这里的判定无关。
export function replayCompleteNotice(slot, afterSeq) {
  if (!slot || afterSeq !== null) return null;
  if (slot.turnUnread !== true) return null;
  if (slot.earlyOverflowed) return null;
  if (typeof slot.startedAt !== 'number' || !Number.isFinite(slot.startedAt)) return null;
  return JSON.stringify({ type: 'replay_complete', turnStartedAt: slot.startedAt });
}

// r191:在环形窗里从后往前找"正在写、还没结束的顶层内容块"的 content_block_start,返回 { seq, index }。
// 只看顶层(parent_tool_use_id 为空);先遇到顶层 message_stop / result,或先遇到 content_block_stop
// 再遇到同 index 的 content_block_start ⇒ 没有正在写的块,返回 null。行是已盖章字符串:先子串粗筛,
// 命中才解析;解析失败的行跳过。
export function findOpenTopBlockSeq(eventLog) {
  const log = Array.isArray(eventLog) ? eventLog : [];
  const closed = new Set();
  for (let i = log.length - 1; i >= 0; i--) {
    const ev = log[i];
    const line = ev && typeof ev.line === 'string' ? ev.line : '';
    if (!(line.includes('"content_block_st') || line.includes('"message_stop"') || line.includes('"result"'))) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || o.parent_tool_use_id) continue;
    if (o.type === 'result') return null;
    if (o.type !== 'stream_event' || !o.event) continue;
    const e = o.event;
    if (e.type === 'message_stop') return null;
    if (e.type === 'content_block_stop') { closed.add(e.index); continue; }
    if (e.type === 'content_block_start') return closed.has(e.index) ? null : { seq: ev.seq, index: e.index };
  }
  return null;
}

// r191:无游标接流带 openBlock=1、且这次没有 replay_complete 时,在原样回放 earlyLines 之前要先补的行:
// 正在写的那一个顶层块已被上一个连接读走的部分 —— eventLog 里 seq ∈ [块开头, earlyLines 第一条已编号行) 的
// 这个块自己的 content_block_start 与同 index 的顶层 content_block_delta。范围里别的事件(子代理事件、通知、
// 结束标记、别的块)一律不要:它们已被上一个连接处理过。没有正在写的块、或它的开头本来就在缓冲里 ⇒ []。
export function openBlockPrefixLines(slot, afterSeq, replayNotice, openBlockParam) {
  if (openBlockParam !== '1' || !slot || afterSeq !== null || replayNotice) return [];
  const open = findOpenTopBlockSeq(slot.eventLog);
  if (!open) return [];
  let until = Infinity;
  for (const l of (slot.earlyLines || [])) {
    const m = typeof l === 'string' ? STAMP_TAIL_RE.exec(l) : null;
    if (m) { until = Number(m[2]); break; }
  }
  if (open.seq >= until) return [];
  const out = [];
  for (const ev of (slot.eventLog || [])) {
    if (!ev || ev.seq < open.seq || ev.seq >= until) continue;
    const line = typeof ev.line === 'string' ? ev.line : '';
    if (ev.seq === open.seq) { out.push(line); continue; }
    if (!line.includes('"content_block_delta"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o?.type === 'stream_event' && !o.parent_tool_use_id && o.event?.type === 'content_block_delta' && o.event.index === open.index) out.push(line);
  }
  return out;
}

// r317:构造 /chat/:pid/stream 追平补发的 done 事件；严格区分「进程已退出/关闭」与「常驻保活空闲」，
// 对回合间空闲但存活的常驻进程必须标 procExited: false, keepAlive: true，防止前端误将存活进程标为已退出。
export function buildStreamCatchupDoneEvent(slot) {
  const procExited = !slot || slot.pumpEnded === true || slot.exitCode !== null || slot.closing === true;
  const turnEpoch = (slot?.turnEpoch | 0) + 1;
  if (procExited) {
    return { type: 'done', exitCode: slot?.exitCode ?? 0, procExited: true, turnEpoch };
  }
  return { type: 'done', exitCode: 0, keepAlive: true, procExited: false, turnEpoch };
}

// 泵已收尾或常驻保活空闲但那次 done 没进缓冲(竞态窗口):补一条终态;盖章同样交给 onLine 的唯一写出口。
function emitPumpEndedDone(slot, onLine) {
  onLine(JSON.stringify(buildStreamCatchupDoneEvent(slot)));
}

// R13:一个 SSE 帧 = id 行(runId:seq)+ data 行。id 直接取自已盖章行尾部,不重新解析整行。
export function sseFrame(line) {
  const m = STAMP_TAIL_RE.exec(line);
  return (m ? `id: ${JSON.parse(m[1])}:${m[2]}\n` : '') + 'data: ' + line + '\n\n';
}

// r361a: 防抖 SSE 尾块冲刷器 —— WebKit/WKWebView 的 FetchResponse ReadableStream 在服务端连续写入
// 多帧后进入静默期时，偶发将尾帧（如紧随 content_block_start 的 input_json_delta / content_block_stop
// 或并入后的整块 assistant）滞留在内部缓冲中直至下一网络包（10s keep-alive）到来。每次写出真实帧后
// 按短/中两级静默延迟补发 4 字节标准 SSE 注释帧 `: \n\n`（客户端按规范静默忽略、不增 seq、不进缓冲），
// 及时冲出滞留尾帧且持续吐字期间防抖零开销。
export function createSseTailFlusher(writeComment, {
  delaysMs = [40, 250],
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const timers = new Set();
  const normalizedDelays = Array.isArray(delaysMs)
    ? delaysMs.filter((d) => Number.isFinite(d) && d >= 0)
    : [];
  const cancel = () => {
    for (const id of timers) clearTimer(id);
    timers.clear();
  };
  const onDataWritten = () => {
    cancel();
    for (const delay of normalizedDelays) {
      const id = setTimer(() => {
        timers.delete(id);
        let ok = false;
        try { ok = writeComment() !== false; } catch { ok = false; }
        if (!ok) cancel();
      }, delay);
      id?.unref?.();
      timers.add(id);
    }
  };
  return { onDataWritten, cancel, pendingCount: () => timers.size };
}

// 返回值:通过 = {afterSeq};不通过 = null,且响应已经写好 —— 游标/身份问题写 JSON 信封,
// 游标过旧写一条 stream_gap 事件流后关流(该退化只用于超保留窗口)。
export function streamCursorGate(req, res, slot) {
  if (!slot) { res.status(404).json(RUN_NOT_FOUND_BODY); return null; } // 不存在的 pid:JSON 错误体
  const cur = parseAfterSeq(req.query?.afterSeq);
  if (!cur.ok) {
    res.status(400).json({ ok: false, code: 'STREAM_INVALID_CURSOR', error: 'afterSeq 必须是非负安全整数' });
    return null;
  }
  const wantRunId = typeof req.query?.runId === 'string' && req.query.runId ? req.query.runId : null;
  if (wantRunId && wantRunId !== slot.runId) {
    res.status(409).json({ ok: false, code: 'RUN_STALE', error: '该游标属于另一个运行' });
    return null;
  }
  const lastSeq = slot.seq | 0;
  if (cur.afterSeq !== null && cur.afterSeq > lastSeq) {
    res.status(409).json({ ok: false, code: 'STREAM_CURSOR_AHEAD', error: '游标超出最后一个事件序号' });
    return null;
  }
  const log = Array.isArray(slot.eventLog) ? slot.eventLog : [];
  const firstSeq = log.length ? log[0].seq : null; // 窗内无事件 = 什么都没丢,不报 gap
  // 游标早于保留窗 = 缺了一段(客户端要的是 seq>游标,而最老的只剩 firstSeq)。明说缺的是
  // 哪一段再关流:客户端据此清掉未核对的临时文本、转历史恢复,不把拼接的正文当完整内容。
  if (cur.afterSeq !== null && firstSeq !== null && cur.afterSeq < firstSeq - 1) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    // R13:这条也不裸写 —— 与其余事件同一套盖章(runId+单调 seq)与同一套 id 行;runId 由
    // 盖章补上,载荷只带合同要求的 firstSeq/lastSeq(这条只回当前连接,不进环形窗)。
    res.write(sseFrame(stampStreamNotice(slot, JSON.stringify({ type: 'stream_gap', firstSeq, lastSeq }))));
    try { res.end(); } catch {}
    return null;
  }
  return { afterSeq: cur.afterSeq };
}

// SSE attach。SDK 引擎下消息由 slot.listeners 实时推送(deliverLine),不再监听 proc.stdout。
// 断连不杀 query(detach-don't-abort):移除监听后续消息回落 earlyLines,重连回放。
router.get('/chat/:pid/stream', (req, res) => {
  const slot = activeProcesses.get(req.params.pid);
  // 不能写 `slot && streamCursorGate(...)`:pid 不存在时短路会让 gate 里那条 404 分支永远不执行,
  // 请求挂到客户端超时(SB-T15 实测)。gate 自己会处理 !slot 并写好 404,这里必须无条件调用。
  const cur = streamCursorGate(req, res, slot);
  if (!cur) return; // 槽位不存在或游标不合法:gate 已写好响应
  const myToken = ++attachSeq;
  claimAttach(slot, myToken);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });

  // Safe write — 客户端中途断连后 res 不可写,写入会同步抛 EPIPE;吞掉避免崩进程。
  let closed = false;
  let keepAlive = null;
  let tailFlusher = null;
  const safeWrite = (data) => {
    if (closed || !res.writable) return false;
    try { res.write(data); return true; } catch { closed = true; tailFlusher?.cancel(); return false; }
  };
  tailFlusher = createSseTailFlusher(() => safeWrite(': \n\n'));
  const safeEnd = () => {
    if (closed) return;
    closed = true;
    tailFlusher.cancel();
    if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
    try { res.end(); } catch {}
  };

  // 每一行消息:写给 client;若是 done 事件则收尾 SSE。
  // 同步回放阶段(replayBatching)暂缓逐行重排定时器，回放结束统一调一次 tailFlusher.onDataWritten()。
  let replayBatching = true;
  let replayWrote = false;
  const onLine = (line) => {
    // R13:唯一写出口 —— 已盖章行原样发,流级通知在这里补章(见 stampStreamNotice)
    if (!safeWrite(sseFrame(stampStreamNotice(slot, line)))) return;
    // 行首前缀匹配(判官 S):子串匹配会把正文里讨论 {"type":"done"} 的消息行误当控制行收尾。
    if (line.startsWith('{"type":"done"')) {
      try { if (JSON.parse(line).type === 'done') { safeEnd(); return; } } catch {}
    }
    if (!closed) {
      if (replayBatching) replayWrote = true;
      else tailFlusher.onDataWritten();
    }
  };
  // r313:ephemeral 实时帧(长 Hook 30s 心跳)不走 stampStreamNotice,省略 id: 行与 seq 字段直接写出。
  onLine.ephemeral = (line) => {
    if (safeWrite('data: ' + line + '\n\n') && !closed) tailFlusher.onDataWritten();
  };

  // r177:先判(依赖"此前没人读过"与溢出标记的原值),再无条件置"已读" —— 任何一次接上之后,
  // 下一个连接拿到的缓冲都不再是从回合起点起的全部内容。
  const replayNotice = replayCompleteNotice(slot, cur.afterSeq);
  // r191:没有直播快照的重接带 openBlock=1 —— 先补正在写的那一块已被读走的开头与增量(见 openBlockPrefixLines)。
  const openPrefix = openBlockPrefixLines(slot, cur.afterSeq, replayNotice, req.query?.openBlock);
  slot.turnUnread = false;
  if (cur.afterSeq !== null) replayEventLog(slot, cur.afterSeq, onLine); else {
    if (replayNotice) onLine(replayNotice);
    // r68:缓冲溢出过 ⇒ 本次回放不完整,回放【之前】先明说一声。客户端据此放弃"种回"
    // 渲染、退回历史单一来源(宁可空窗,也不把中段缺失的正文当完整的画出来)。
    if (slot.earlyOverflowed) { slot.earlyOverflowed = false; onLine(JSON.stringify({ type: 'early_overflow' })); }
    // r191:前缀只含正在写的那一块自己的内容事件,结束标记进不来;之后照旧原样回放缓冲。
    for (const l of openPrefix) { if (!closed) onLine(l); }
    // 回放断连/未 attach 期间缓冲的行(可能含已缓冲的 done → onLine 里收尾)。
    if (slot.earlyLines.length > MAX_EARLY_LINES) {
      slot.earlyLines.splice(0, slot.earlyLines.length - MAX_EARLY_LINES);
    }
    for (const l of slot.earlyLines) { if (!closed) onLine(l); }
  }
  for (const e of slot.earlyErrors) onLine(JSON.stringify({ type: 'error', error: e }));
  slot.earlyLines.length = 0;
  slot.earlyErrors.length = 0;

  // 泵已结束但 done 没缓冲到(竞态兜底):补发一个。
  if (!closed && slot.pumpEnded) emitPumpEndedDone(slot, onLine);
  // r151t:槽处于回合间空闲(会话常驻进程已收尾、在等下一条消息)同样没有回合可接 —— 那一回合的 done 已发给当时的流,
  // 或这条流是按比实际状态旧的轮询快照接上来的;不补就一直挂着(界面卡在 Writing / Connecting)。做法同上一行。
  // slot.idle 只在收尾的常驻分支置真(finishSlot 会清掉,与 pumpEnded 互斥);复用常驻进程开新回合时
  // POST /api/chat 返回前已把槽标为忙,正常发送后接流不受影响。上一行补过 done 时 closed 已为真,不会补两次。
  if (!closed && slot.idle) emitPumpEndedDone(slot, onLine);
  replayBatching = false;
  if (!closed && replayWrote) tailFlusher.onDataWritten();

  if (!closed) {
    // SSE 心跳:大会话首 token 前可能 20s+,空闲连接会被网络/WebView 掐断造成假"无返回"。
    // ': ' 前缀行被客户端忽略,只为保活。
    keepAlive = setInterval(() => {
      if (!safeWrite(': keep-alive\n\n')) { clearInterval(keepAlive); keepAlive = null; }
    }, 10000);
    keepAlive.unref?.();
    slot.listeners.add(onLine);
    // 接管时要能主动 end 掉老响应,故把 onLine 与它的 end 成对登记。
    slot.attachments.add({ onLine, end: safeEnd });
  }

  req.on('close', () => {
    closed = true;
    tailFlusher.cancel();
    if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
    // 后续消息回落 earlyLines,等重连回放。attached 只在自己仍是持有者时让位:
    // 被接管的老连接 close 晚到,不能把新连接的 attached 抹掉(否则下一个 attach 又踢人)。
    releaseAttach(slot, myToken, onLine);
  });
});

// r217(接口 3.4):停回合新增的两个可选字段。不给(undefined / null)= 老请求;给了就校验,withdrawUuids 先查。
export function parseStopExtras(body) {
  const withdrawUuids = body?.withdrawUuids;
  const cancelQueued = body?.cancelQueued;
  if (isGiven(withdrawUuids) && !(Array.isArray(withdrawUuids) && withdrawUuids.length >= 1 && withdrawUuids.length <= 64 && withdrawUuids.every(isMessageUuid))) {
    return { ok: false, error: 'withdrawUuids 必须是 1 到 64 个小写的第 4 版标准 UUID' };
  }
  if (isGiven(cancelQueued) && typeof cancelQueued !== 'boolean') return { ok: false, error: 'cancelQueued 必须是布尔值' };
  return { ok: true, withdrawUuids: isGiven(withdrawUuids) ? [...withdrawUuids] : null, cancelQueued: cancelQueued === true };
}

// r217(接口 3.4 第 ①、② 步的准备)。withdrawUuids:账本没有的在同步段里登记撤回,交给这个进程、无终态的经账本原生撤回并等终态
// (并行,每条最多 1.5 秒)。cancelQueued:true:这个进程 system/init 的能力表含 interrupt_cancel_queued_v1、查询对象有 request 方法
// → 中断换成带 cancel_queued 的那一种(一次停下回合并取消全部排队消息,RESEARCH 9.6);否则先逐条撤回这个进程无终态的编号,
// 再照现有逻辑中断。request 与 cancelAsyncMessage 只在运行时存在,调用前查是否存在。
// 带 cancel_queued 的中断经账本里这个进程登记的 interruptCancelQueued 发(只此一份实现,见 registerLedgerSlot),由 applyStop 在
// 原来发中断的两处调用;请求被拒或同步抛错 → 立即补发原来那一句普通中断(发出即走、不 await),保住改动前「停回合一定发中断」。
// export 仅为可单测(check-r217-stop.mjs)。
export async function prepareStopWithdraw(pid, slot, extras) {
  const pre = { pid };
  if (extras.withdrawUuids) pre.withdraw = await withdrawUuidsOfSlot(pid, extras.withdrawUuids);
  if (!extras.cancelQueued) return pre;
  if (slot?.cliCapabilities?.includes('interrupt_cancel_queued_v1') && typeof slot.query?.request === 'function') {
    pre.receipt = null;
    pre.interruptSent = false;
    pre.cancelQueuedFailed = false;
    pre.queuedAtStop = pendingHandoffs({ procId: pid }); // 请求失败时据此报「实际撤回成功的」
    const sendPlainInterrupt = () => {
      pre.cancelQueuedFailed = true;
      try { slot.query?.interrupt?.()?.catch?.(() => {}); } catch {}
      return null;
    };
    pre.interrupt = () => {
      pre.interruptSent = true;
      let sent;
      try { sent = interruptCancelQueuedOfSlot(pid); } catch { return sendPlainInterrupt(); }
      pre.receipt = sent.then((r) => r, sendPlainInterrupt);
      return pre.receipt;
    };
  } else {
    pre.cancelledQueued = await withdrawQueuedOfSlot(pid);
  }
  return pre;
}

// 逐条原生撤回这个进程无终态的编号(不支持 cancel_queued 时,或这次停回合现有逻辑没发中断时),返回撤回成功的编号。不会拒绝。
function withdrawQueuedOfSlot(pid) {
  const queued = pendingHandoffs({ procId: pid });
  if (!queued.length) return Promise.resolve([]);
  return withdrawUuidsOfSlot(pid, queued).then((out) => out.cancelled, () => []);
}

// 停回合的同步部分做完后马上调:这次现有逻辑没发中断(这一轮已结束、已有一次停止在进行、进程空闲)→ 现在就退回逐条撤回,
// 与不支持时同一做法;不等停稳再撤,免得排队的消息在等待期间被命令行开始处理。
export function startQueuedFallback(pre) {
  if (pre && 'interrupt' in pre && !pre.interruptSent && !pre.fallbackWithdraw) pre.fallbackWithdraw = withdrawQueuedOfSlot(pre.pid);
}

// 等一个 Promise 最多 ms 毫秒:兑现给值,拒绝或超时给 null。
const valueWithin = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(null), ms);
  Promise.resolve(promise).then((v) => { clearTimeout(timer); resolve(v); }, () => { clearTimeout(timer); resolve(null); });
});

// 应答在现有字段之外加 withdraw(给了 withdrawUuids 时)与 cancelledQueued(cancelQueued:true 时;取中断回执的 cancelled,
// 或逐条撤回成功的编号)。回执里被取消的编号同样登记撤回,之后用它们发送一律 409、不再交给命令行。
// 带 cancel_queued 的那条路:现有逻辑这次没发中断 → 取逐条撤回成功的编号;请求失败(已补发普通中断)→ 只报账本里确实已撤回的
// (多半为空);回执 1.5 秒内没到 → 空数组。export 仅为可单测(check-r217-stop.mjs)。
export async function withStopExtras(body, pre) {
  if (!pre) return body;
  const out = { ...body };
  if (pre.withdraw) out.withdraw = pre.withdraw;
  if ('interrupt' in pre) {
    if (!pre.interruptSent) {
      startQueuedFallback(pre);
      out.cancelledQueued = await pre.fallbackWithdraw;
    } else {
      const receipt = pre.receipt ? await valueWithin(pre.receipt, 1500) : null;
      out.cancelledQueued = pre.cancelQueuedFailed
        ? pre.queuedAtStop.filter((u) => handoffVerdictOf(u) === 'cancelled')
        : (Array.isArray(receipt?.cancelled) ? receipt.cancelled.filter((u) => typeof u === 'string' && u) : []);
      for (const u of out.cancelledQueued) markMessageWithdrawn(u);
    }
  } else if (pre.cancelledQueued) {
    out.cancelledQueued = pre.cancelledQueued;
  }
  return out;
}

// 停止语义(2026-07-14 用户拍板「选择性停止」)。调用方语义表:
//   默认(hard 缺省/false)= 停当前回合 + 全部子代理(含后台化深度调研),**保留 Bash
//   run_in_background 长任务**(训练等误杀不可恢复)。调用方:App.jsx handleStop 两分支
//   (停止按钮/Esc)、handleAccelerate(加速)。
//   hard:true = 全杀(与旧 A 版行为一致)。调用方:App.jsx stopSessionProcs(删会话)、
//   编辑重发两处、AgentMonitorPanel stop(进程管理)。
//   closePersistentForSession / closeAllPersistentProcesses 不走本路由,直接 closing+abort,
//   天然 hard(见各自注释)。
// R13:带期望身份(owner/clientTurnId)的停止 = 新合同入口;老调用方(GUI/bot)两个字段都
// 不带,行为与改动前一致(逻辑整段搬进 applyStop,只把 res.json 换成 return)。
// r317:/stop-task 活任务定位辅助(放在 /stop…/stop-task 锁区之外,兼容复开运行中普通子代理按 agentId 兜底定位)。
export function resolveLiveTaskForStop(slot, toolUseId, agentId = null) {
  if (!slot?.liveTasks) return { taskId: null, taskKind: null };
  for (const [tid, t] of slot.liveTasks) {
    if (t && t.toolUseId === toolUseId) return { taskId: tid, taskKind: t.kind };
  }
  if (typeof agentId === 'string' && WF_AGENT_ID.test(agentId)) {
    const byAgent = slot.liveTasks.get(agentId);
    if (byAgent && byAgent.kind === 'subagent') {
      return { taskId: agentId, taskKind: 'subagent' };
    }
  }
  return { taskId: null, taskKind: null };
}

router.post('/chat/:pid/stop', async (req, res) => {
  const pid = req.params.pid;
  // r217(接口 3.4):新增的 withdrawUuids、cancelQueued 先校验,不合格 400、什么都不动(不停回合、不撤回)。
  const extras = parseStopExtras(req.body);
  if (!extras.ok) return res.status(400).json({ ok: false, code: 'CHAT_INVALID_INPUT', error: extras.error });
  const slot = activeProcesses.get(pid) || null;
  const record = stopTargetRecord(turnByPid.get(pid) || null, slot);
  // 从未存在或保留期后:没有可停的对象。有记录但进程已退净的,pin 到记录上走终态回执。
  if (!slot && !record) return res.status(404).json(RUN_NOT_FOUND_BODY);
  // express.json 全局挂载:无 body → {} → 全默认(选择性),老调用方向后兼容。
  // 两个开关都只认显式 true —— 缺省 = 只停本回合、保留跨回合后台子代理。
  const hard = req.body?.hard === true;
  const allTasks = req.body?.allTasks === true;
  const identity = stopIdentity(req.body);
  if (!identity && !slot) return res.status(404).json(RUN_NOT_FOUND_BODY);
  // r217:①先撤回、②再停。身份对不上的照旧由 stopWithIdentity 回 409 RUN_STALE,这里不撤回、不改中断方式。
  // 两个新字段都不给时 pre 为 null,下面两个调用与改动前逐字相同。
  const pre = (extras.withdrawUuids || extras.cancelQueued) && !(identity && stopIdentityMismatch(record, slot, identity))
    ? await prepareStopWithdraw(pid, slot, extras) : null;
  const flags = pre?.interrupt ? { hard, allTasks, interrupt: pre.interrupt } : { hard, allTasks };
  if (identity) {
    // stopWithIdentity 在第一个 await 之前就决定发不发中断(调 applyStop);没发的(这一轮已结束、已有一次停止在进行)
    // 由 startQueuedFallback 立即逐条撤回排队消息,不等停稳。pre 为 null 时与改动前的 await stopWithIdentity(...) 相同。
    const stopping = stopWithIdentity(pid, slot, record, identity, flags);
    startQueuedFallback(pre);
    const out = await stopping;
    return res.status(out.status).json(await withStopExtras(out.body, pre));
  }
  return res.json(await withStopExtras(applyStop(slot, pid, flags), pre));
});


// r151q 第 9 项(安全复审):跨会话回合不带 clientTurnId,复用常驻进程时没有自己的记录,pid 上挂的还是上一条用户回合
// 留下的(已结束,保留 24 小时)—— 拿它核对,停止只会回那条旧回合的终态,跨会话回合照跑。只在槽上当前回合是跨会话回合、
// 查到的记录又不是这一回合(世代对不上,判法同 turnLiveStatus)时,按"没有记录"处理:身份按槽核对(会话 id / draft 身份,
// 不接受 clientTurnId),直接停,那条旧记录不动。当前回合是用户回合时原样返回记录(以记录为权威的核对与 RUN_STALE 不变)。
function stopTargetRecord(record, slot) {
  if (!record || !slot?.internalTurn) return record;
  return (slot.turnEpoch | 0) === (record.turnEpoch | 0) ? record : null;
}

// R13:停止请求里的期望身份(两者都不给 = 老调用方,走原路径)。owner 只接受字符串 ——
// 身份就是"会话 id 或 draft 身份"这一个字符串,不多形态解析。
export function stopIdentity(body) {
  const owner = typeof body?.owner === 'string' && body.owner ? body.owner : null;
  const clientTurnId = typeof body?.clientTurnId === 'string' && body.clientTurnId ? body.clientTurnId : null;
  return (owner || clientTurnId) ? { owner, clientTurnId } : null;
}

// 身份不符 = 409 RUN_STALE(不声称停过任何东西)。有记录时以记录为权威(它绑定了发起该
// turn 的 owner/clientTurnId);没有记录的老运行只认 sessionId/draftId,且不接受
// clientTurnId —— 无从核对就不许停。
export function stopIdentityMismatch(record, slot, { owner, clientTurnId }) {
  if (record) {
    if (clientTurnId && record.clientTurnId !== clientTurnId) return true;
    if (owner && ![record.owner, record.sessionId, record.draftId].includes(owner)) return true;
    return false;
  }
  if (clientTurnId) return true;
  return !!owner && slot?.sessionId !== owner && slot?.draftId !== owner;
}

// 带身份的停止:先核对身份,再停,然后【等运行落地】报真实终态(15 秒未确认退出回 504
// status=stopping,不假称已停)。已结束的运行只报终态,绝不再停别的进程。
async function stopWithIdentity(pid, slot, record, identity, flags) {
  if (stopIdentityMismatch(record, slot, identity)) {
    return { status: 409, body: { ok: false, code: 'RUN_STALE', error: '停止请求的身份与该运行不符' } };
  }
  const ownerOf = () => (record && (record.owner || record.sessionId || record.draftId))
    || identity.owner || slot?.sessionId || slot?.draftId || null;
  // 重复停止:返回现有终态(不再动任何进程)。
  if (record?.settledAt) {
    return { status: 200, body: { ok: true, pid, owner: ownerOf(), status: record.status, stopped: false } };
  }
  if (record?.stopRequested) {
    // 已有一次停止在飞:等它落地,报真实终态,不声称又停了一次。
    if (!(await waitTurnSettled(record, TURN_SETTLE_WAIT_MS))) return stopTimeoutResult(pid, ownerOf());
    return { status: 200, body: { ok: true, pid, owner: ownerOf(), status: record.status, stopped: false } };
  }
  if (record) { record.stopRequested = true; record.status = 'stopping'; }
  if (slot) applyStop(slot, pid, flags);
  else settleTurnRecord(record, 'stopped'); // 进程已不在:没有可停的,直接按终态结账
  if (!record) return { status: 200, body: { ok: true, pid, owner: ownerOf(), status: 'stopped', stopped: true } };
  if (!(await waitTurnSettled(record, TURN_SETTLE_WAIT_MS))) return stopTimeoutResult(pid, ownerOf());
  return { status: 200, body: { ok: true, pid, owner: ownerOf(), status: record.status, stopped: true } };
}

// 15 秒没等到运行落地:如实回 stopping/504,同身份重试继续等而不是发新任务。
function stopTimeoutResult(pid, owner) {
  return {
    status: 504,
    body: {
      ok: false, code: 'RUN_STOP_TIMEOUT', error: '停止未在 15 秒内确认，该运行仍在收尾',
      pid, owner, status: 'stopping', stopped: false,
    },
  };
}

// 停止的实际动作(硬/选择性两条路径的时序与改动前逐字节一致)。flags = {hard, allTasks},
// 只认显式 true(路由层已归一)。返回值 = 该请求的 JSON 响应体。
export function applyStop(slot, pid, flags) { // export 仅为可单测(check-stop-timing-behavior.mjs)
  if (slot) slot.pendingPredictSnapshot = null;
  if (slot?.sessionId) {
    try { cancelSessionPredict(slot.sessionId); } catch {}
  }
  slot.retryWaitUntil = 0;
  // SDK:interrupt 让当前回合优雅停;abort 兜底强停;close input 让 generator 收尾。
  // **不能 await interrupt**(用户实报"按停止后子代理继续跑到完"的根因):回合正在跑
  // 子代理时,CLI 对 interrupt 控制请求的响应可能等到子代理收尾才回,await 会把下面的
  // abort 兜底永远挡住 → 停止形同虚设。改 fire-and-forget + 优雅窗:窗内消息泵
  // 正常收尾(pumpEnded,interrupt 生效、jsonl 完整)就不硬杀;超窗则 abort 杀整个 CLI
  // 进程(子代理是 CLI 进程内循环,进程死即全停)。input.close 同步延后——它与 interrupt
  // 共用 stdin 通道,立即关会把刚发的 interrupt 请求截断。
  // express.json 全局挂载:无 body → {} → hard=false,老调用方向后兼容(选择性)。
  const stopMarksBefore = { turn: slot.turnStopRequested, runtime: slot.runtimeTurn?.stopRequested }; // r223 修:空闲分支什么都不做时还原用
  if (slot.runtimeTurn) slot.runtimeTurn.stopRequested = true; // r151b:回合结束通知报 stopped 用(没挂接时没有 runtimeTurn)
  slot.turnStopRequested = true; // r151q:同一件事记在槽上(没挂接也有),续跑时据此不再按跨会话回合挡用户
  slot.stoppedSegment = activitySegment(slot); // r198:被停的是哪一段活动(/agents/active 下发,页面的停止闩锁据此解除)
  const stopSegment = slot.stoppedSegment; // r223:选择性路径的兜底到点时与它比对(下一次停止会改写槽上那个字段,这里留一份)
  const hard = flags.hard === true;
  // r217(接口 3.4):停回合带 cancelQueued 且命令行支持时,中断换成带 cancel_queued 的那一种(由路由传入);不传时与改动前相同。
  const sendInterrupt = typeof flags.interrupt === 'function' ? flags.interrupt : () => slot.query?.interrupt?.();
  // A1:allTasks=true 只由「停止后台 N」总闸传(用户显式"停掉所有后台"),保持全量语义;
  // 主停止键 / Esc 不传 → 只停本回合派出的任务,跨回合后台子代理保留。
  const allTasks = flags.allTasks === true;
  const stopAt = Date.now();
  // 按 kind 分组:shell(Bash run_in_background,选择性停止时保留)/ 其余可停
  // (subagent + unknown——unknown 也停,防第三方 provider 缺字段时停止失效)。
  // A1:再按回合世代分出 keptTasks(跨回合后台子代理,主停止不碰)。
  const { shellTasks, stoppableTasks, keptTasks } = partitionStopTasks(slot.liveTasks, slot.turnEpoch, allTasks);
  // hadTasks 口径不变(= liveTasks 非空):它决定 idle 快路径与 2s/3s 窗长,keptTasks 必须计入,
  // 否则"只剩跨回合后台任务"会被当成无任务而直接 input.close() 关掉进程(连坐)。
  const hadTasks = shellTasks.length + stoppableTasks.length + keptTasks.length > 0;
  // r223(接口 3.7):交付账本里交给这个进程、还没有终态(既没开始也没撤回)的编号 —— 回合中排着的消息。普通中断不取消它们,
  // 命令行停下这一轮后约 5 毫秒就自己开始(调研 R4)。停回合请求自带 cancel_queued 中断(r217 cancelQueued,flags.interrupt)
  // 时那一下中断就把它们取消了,不算(接口 3.7 末条:r217 的 cancelQueued 不变)。没有这类编号时下面两条路径与改动前相同。
  const queuedAtStop = typeof flags.interrupt !== 'function' && pendingHandoffs({ procId: pid }).length > 0;

  // 停止时清掉本会话挂起的交互卡片(Ask/计划/授权):它们等在后端的裸 Promise 上,停止链路原来
  // 完全不碰 → 会话停了卡片却残留在最前方(用户实报)。dropPendingForSession 会 settle 那些
  // Promise(deny,防 CLI 永久挂死)+ 按 sessionId 广播 permission:resolved,前端经现成 WS 路径
  // 自动清掉【该会话】的卡片,天然分屏隔离。hard 与选择性两条路径都要清,故置于分支之前。
  // r313:按 procId 精准清理,避免同 sessionId 下多槽位时误杀存活槽位卡。
  // r316:停止回合立即回收本续跑未消费令牌并清场该会话自动模式拦截状态。
  releaseActiveContinuationToken(slot);
  if (slot?.sessionId) cleanupSessionAutoDenialState(slot.sessionId, { reason: '回合已停止' });
  try { dropPendingForSlot(slot, pid, { reason: 'CLI 进程已退出' }); } catch {}
  // r358: 实际执行停止的路径同步取消电脑操控未决卡（排除两个保活无操作分支，并比照 dropPendingForSlot 避免误杀同会话其他存活槽位卡），
  // 防止存在活跃后台任务且 CLI 阻塞在 MCP request_access 时发生死锁或空等强杀。
  const isNoopKeepAliveStop = !hard && slot.idle && (
    (!hadTasks && queuedAtStop)
    || (hadTasks && !stoppableTasks.length)
  );
  if (!isNoopKeepAliveStop && slot?.sessionId) {
    const stopSidKey = normalizeSessionKey(slot.sessionId);
    let hasOtherLive = false;
    for (const [otherPid, other] of activeProcesses) {
      if (!other || other === slot || (pid && otherPid === pid)) continue;
      const sameSid = stopSidKey ? normalizeSessionKey(other.sessionId) === stopSidKey : other.sessionId === slot.sessionId;
      if (sameSid && !other.pumpEnded && other.exitCode === null) {
        hasOtherLive = true;
        break;
      }
    }
    if (!hasOtherLive) {
      try { cancelCuAccessForTurn(slot.sessionId); } catch {}
    }
  }

  if (hard) {
    // ===== hard 路径:全杀(删会话/编辑重发/进程管理),与旧 A 版行为一致。 =====
    // #26:彻底关闭不转 idle —— 删除会话的先停后删链路靠"进程退净"判据,
    // 留个 idle 常驻进程会拖住轮询/事后复活刚删的 jsonl。空闲 slot 直接关流即退。
    slot.closing = true;
    // 先对所有在飞子代理/后台任务 query.stopTask()——它承诺发 task_notification
    // status:stopped(sdk.d.ts:2440),UI 经 task-notification-bg 自动收尾。必须在
    // interrupt / input.close 之前发,三者共用 stdin control 通道,先关会截断 stopTask
    // 请求。全 fire-and-forget + .catch(旧版 CLI 无此能力/竞态失败都不挂死,由下方 abort 兜底)。
    if (hadTasks) {
      for (const tid of slot.liveTasks.keys()) {
        try { slot.query?.stopTask?.(tid)?.catch?.(() => {}); } catch {}
      }
    }
    // r223(接口 3.7):下面这段(关流 / 中断 + 兜底,原样未改)包成 finishHardStop。有排队消息时先撤回再调它:关了输入命令行会先把
    // 排着的消息跑完再退、中止则让它们只留 enqueue(调研 R5);先撤回,它们就有 cancelled 终态,页面转回本地待发(调研 R19)。
    // 撤回方式:命令行声明了 interrupt_cancel_queued_v1 且有 request 方法 → 带 cancel_queued 的中断(同时停下这一轮),否则逐条
    // cancelAsyncMessage;整体最多 1.5 秒。撤回的返回值不说明中断发没发,所以之后照常发自己的中断、挂兜底。停回合请求自带
    // 带 cancel_queued 的中断时那一下中断就是撤回,不重复(queuedAtStop 为假)。没有排队消息时同步走完,与改动前相同。
    // r223 修:兜底比对的回合代数在停止请求到达时取下(改动前它与中断同在这段同步代码里;有排队消息时 finishHardStop 等撤回之后才跑)。
    const hardEpoch = slot.turnEpoch | 0;
    // cancelQueuedSent:撤回时经账本发出的带 cancel_queued 的中断留在槽上的记号(见 registerLedgerSlot),没发出为 null。
    const finishHardStop = (cancelQueuedSent = null) => {
      // 空闲 slot 且无在飞任务:直接关流即退(原逻辑)。带活后台任务的 idle slot 不走此快路——
      // CLI 为在飞任务保活不退(Stop hook background_tasks 证据),须走下方 stopTask+窗口+abort。
      if (slot.idle && !hadTasks) {
        try { slot.input?.close(); } catch {}
        return;
      }
      // r223 修(接口 3.7「中断改发 cancel_queued 版本」):那一下中断已发出、没被拒 → 它就是这次停止的中断(同时停下这一轮),
      // 不再发第二次普通中断;走逐条撤回、它没发出或已被拒 → 照旧发自己的中断。之后才被拒的不补发,下面的兜底到点没停稳照样中止。
      if (!cancelQueuedSent || cancelQueuedSent.failed) {
        try { sendInterrupt()?.catch?.(() => {}); } catch {}
      }
      slot.stopTimer = setTimeout(() => {
        // H2:回合已被复用推进(turnEpoch 变了)→ 这个兜底属于上一回合,no-op,绝不 abort 新回合。
        if ((slot.turnEpoch | 0) !== hardEpoch) return;
        slot.stopTimer = null;
        // 优雅收尾判据:pumpEnded(泵已收尾)或【stop 之后】到达过 result(interrupt 生效,
        // 回合已以 interrupted result 停住)。两个坑都躲开(fable 审计):① 不能只看
        // pumpEnded——子代理回合 / 开了输入预测的回合 result 后有 4s 关流去抖,窗内恒 false,
        // interrupt 成功也被硬杀;② 不能看"到过任何 result"——子代理回合的中间 result 在
        // stop 前早已出现,会误判已停而放跑还在继续的回合。
        // 第三个坑:后台化子代理时 interrupt 秒回的 result 会满足前半判据,但后台任务活在
        // CLI 进程内不经父流、进程没死。加 liveTasks.size===0 门控:仅当 stopTask 触发的
        // stopped notification 已泵到、薄记清空,才认优雅退出;仍有活任务=没停净→abort 杀整个
        // CLI 进程。无后台任务时 size===0 恒真=原判据,逐字节一致。
        const settled = slot.pumpEnded || (slot.lastResultAt && slot.lastResultAt >= stopAt);
        const noLiveTasks = !slot.liveTasks || slot.liveTasks.size === 0;
        if (settled && noLiveTasks) return;
        try { slot.abort?.abort(); } catch {}
        try { slot.input?.close(); } catch {}
      }, hadTasks ? 3000 : 2000);
    };
    if (queuedAtStop) {
      const useInterrupt = !!slot.cliCapabilities?.includes('interrupt_cancel_queued_v1') && typeof slot.query?.request === 'function';
      const markBefore = slot.cancelQueuedInterrupt;
      // 撤回结束后看槽上的记号换没换:换了 = 这次撤回发出了带 cancel_queued 的中断(撤回期间别的请求发的同样停下了这一轮)
      const sentMark = () => (useInterrupt && slot.cancelQueuedInterrupt && slot.cancelQueuedInterrupt !== markBefore ? slot.cancelQueuedInterrupt : null);
      withdrawPendingOfSlot(pid, { useInterrupt }).then(() => finishHardStop(sentMark()), () => finishHardStop(sentMark()))
        .catch((e) => console.warn(`[chat] stop(${pid}): hard stop after withdrawing queued messages failed: ${e?.message || e}`));
      return { ok: true };
    }
    finishHardStop();
    return { ok: true };
  }

  // ===== 选择性路径(默认):停当前回合 + 全部子代理,保留 shell 长任务。 =====
  // stopTask 只发非 shell 任务;必须在 interrupt 之前发(共用 stdin,防截断),fire-and-forget。
  for (const tid of stoppableTasks) {
    try { slot.query?.stopTask?.(tid)?.catch?.(() => {}); } catch {}
  }
  // closing 后置:留 shell 时不置 —— finalize 的 keepAlive 分支要 !slot.closing 才转 idle,
  // 置了会毒化 slot(回合收尾即关进程,shell 任务被连坐)。无 shell 时照旧彻底关闭。
  // A1:跨回合后台子代理(keptTasks)与 shell 同处理 —— 保留它却让进程关掉等于白留。
  const keptCount = shellTasks.length + keptTasks.length;
  // r223(接口 3.7 ①):有排队消息(queuedAtStop)时同样不置关闭:被停那一轮的结果到了照常转空闲、给流发 done(常驻关时见 finalize
  // 的 holdForQueued),命令行随后开始的排队那一轮经复活守卫记新的一段、另起接流。置了关闭,被停那一段收尾就关输入,排队那一轮
  // 的输出接在被停那一段后面,页面卡在「正在停止」。
  if (!keptCount && !queuedAtStop) slot.closing = true;
  if (slot.idle) {
    if (!hadTasks) {
      // r223:空闲、有排队消息(命令行马上就开始它们)→ 不关流、什么都不做;关了输入它会先跑完再退,同样没有空闲段可接。
      if (queuedAtStop) {
        // r223 修:这次停止什么都没停,上面置的两个停止标记还原成请求到达前的值,免得带进命令行随后开始的排队那一轮(续跑时据
        // turnStopRequested 不写回跨会话标记、被停那一段的结果判据也看它;回合结束通知据 runtimeTurn.stopRequested 报 stopped)。
        // stoppedSegment 不还原:排队那一轮开始后段号变了,页面据它解除这个进程号的停止闩锁、照常接流;还原成没有,页面会一直跳过它。
        slot.turnStopRequested = stopMarksBefore.turn;
        if (slot.runtimeTurn) slot.runtimeTurn.stopRequested = stopMarksBefore.runtime;
        return { ok: true };
      }
      // idle 无任务:直接关流即退(closing 已置,=hard 同分支=改动前行为)。
      try { slot.input?.close(); } catch {}
      return { ok: true };
    }
    if (!stoppableTasks.length) {
      // idle 仅 shell / 仅跨回合后台任务:没有可停对象,no-op 保活(不 closing、不 interrupt、不 abort)。
      return { ok: true, kept: keptCount, keptToolUseIds: keptTasks };
    }
    if (keptCount) {
      // idle 混合:stopTask 已发(子代理经 stopped notification 收尾),不 closing、
      // 不 interrupt、不 abort,进程为 shell / 跨回合后台任务保活。
      return { ok: true, kept: keptCount, keptToolUseIds: keptTasks };
    }
    // idle 仅 stoppable(无 shell):closing 已置、stopTask 已发,落到下方 interrupt+窗+abort(=hard)。
  }
  try { sendInterrupt()?.catch?.(() => {}); } catch {}
  // r199-1:停止时这一轮结果已出、收尾窗只在等输入预测(suggestWaitSince 非 0),进程又为被保留的后台任务留着:interrupt 掐掉
  // 正在生成的预测后命令行不再出结果,下面的兜底 2–3 秒后见「停止后没有结果」、后台命令若已结束就强杀进程,截断命令行随后的续跑。
  // 改为经消息泵挂在槽上的收尾入口立即收尾(入口自己再核一次窗),不武装兜底;之后的续跑走消息泵的复活守卫。只在这几条都成立时这样做:
  // 保活(有 sessionId、没在关闭;否则 finalize 会紧跟 interrupt 关输入,可能截断刚发出的 interrupt)、有被保留的任务(没有时进程
  // 本来就要关,不会有续跑)、这一轮没有可停任务(有的话要靠兜底到点确认它们停净,照原路径挂兜底)。入口不在(单测伪造的槽)或核对
  // 不过 → 照原路径武装兜底。
  if (!slot.idle && slot.keepAlive && slot.sessionId && !slot.closing && slot.suggestWaitSince && keptCount > 0 && stoppableTasks.length === 0 && slot.finalizeSuggestionWait?.()) {
    return { ok: true, kept: keptCount, keptToolUseIds: keptTasks };
  }
  const selEpoch = slot.turnEpoch | 0;
  slot.stopTimer = setTimeout(() => {
    // H2:回合已被复用推进(turnEpoch 变了)→ 兜底属于上一回合,no-op,绝不 abort 新回合。
    if ((slot.turnEpoch | 0) !== selEpoch) return;
    slot.stopTimer = null;
    // 优雅判据同 hard(pumpEnded / stop 后 result,三坑注释见 hard 路径),但任务清零只数
    // 非 shell —— shell 是被刻意保留的,不算"没停净"。顺手修 HEAD bug:回合已 result、
    // 4s 关流去抖窗内、只剩 shell 活任务时,旧判据 liveTasks.size===0 恒 false → 超窗
    // abort 误杀训练;新判据 shell 不计入,settled 即优雅退。
    // liveShell 不辨年龄(与看门狗/idleReclaim 的 2h 新鲜度窗口是两套口径):停止路径只问
    // "进程里还有没有 shell 条目",有就绝不 abort —— abort 杀整个 CLI 进程,而终态通知丢
    // 失的陈旧条目无法证明命令已结束,误判代价不可恢复;2h 上限只约束看门狗/idleReclaim。
    const settled = slot.pumpEnded || (slot.lastResultAt && slot.lastResultAt >= stopAt);
    let liveStoppable = 0;
    let liveShell = 0;
    let liveCrossEpoch = 0; // A2:跨回合仍活着的后台子代理(A1 已把它们排除在 stopTask 之外)
    for (const t of (slot.liveTasks?.values() ?? [])) {
      if (t && t.kind === 'shell') { liveShell++; continue; }
      // 只数本回合(selEpoch)任务:跨回合保留的活后台子代理的 stopTask 已发、notification
      // 会照常收尾;陈旧(通知丢失)条目不算"没停净",防 idle 槽位被无谓 abort 回收(判官 R)。
      if (t && (t.epoch | 0) === selEpoch) liveStoppable++;
      // 陈旧条目(终态通知丢失的残留)不计入 liveCrossEpoch:计入会让 shouldSuppressAbort
      // 永久抑制 abort 兜底 = 停止静默失效。判据同 partitionStopTasks / 看门狗。
      else if (t && typeof t.epoch === 'number'
        && Date.now() - (t.createdAt || 0) < LIVE_TASK_FRESH_MS) liveCrossEpoch++;
    }
    if (settled && liveStoppable === 0) return;
    // r223(接口 3.7 ②):停止之后进程已开始新的一段活动(活动段号变了:命令行在被停那一轮之后自己开始了排着的消息,调研 R4;
    // 或别的续跑)→ 不中止:那一轮已经开始,中止了不能重发。它起的任务与被停那一轮同一回合代数,会被上面计进 liveStoppable。
    // 改为对停止时已在跑、当时发过 stopTask、到现在还没停下的任务再发一次 stopTask,记一行日志;用户可用「停止后台 N」全停。
    // r223 修:只在停止时本进程有无终态排队编号(queuedAtStop)时这样做;没有排队消息时兜底与改动前完全相同(风险 5.1 的取舍只针对排队那一轮)。
    if (queuedAtStop && activitySegment(slot) !== stopSegment) {
      for (const tid of stoppableTasks) {
        if (slot.liveTasks?.has(tid)) { try { slot.query?.stopTask?.(tid)?.catch?.(() => {}); } catch {} }
      }
      console.warn(`[chat] stop(${pid}): queued turn started, abort skipped`);
      return;
    }
    if (shouldSuppressAbort({ liveShell, liveCrossEpoch, allTasks })) {
      // 存在活 shell / 跨回合后台子代理 → 永不 abort(abort 杀整个 CLI 进程,它们连坐、
      // 不可恢复)。本回合子代理若没停净,接受"不优雅"代价;要全杀走 hard(进程管理区)。
      console.warn(`[chat] stop(${pid}): ${liveStoppable} stoppable task(s) unsettled but ${liveShell} live shell / ${liveCrossEpoch} cross-turn task(s) present — abort suppressed`);
      return;
    }
    try { slot.abort?.abort(); } catch {}
    try { slot.input?.close(); } catch {}
  }, hadTasks ? 3000 : 2000);
  // keptToolUseIds:被保留的跨回合后台子代理 id,回给客户端 —— 前端停止收尾会把该会话全部
  // 非终态子代理乐观标 stopped,不排除这些就会"进程还活着却显示已停止"(与「停止后台 N」
  // 徽章读的服务端真值互相矛盾)。仅数据,不影响本路由任何时序。
  return keptCount ? { ok: true, kept: keptCount, keptToolUseIds: keptTasks } : { ok: true };
}

// ── 停止链路 #1(部件①)的四档判定(R12)────────────────────────────────────────
// 纯函数(单测 tests/unit/check-r12-agent-stop.mjs 直接 import):输入都是已解析好的事实,
// 不碰注册表/文件系统。输入:
//   slotKnown       路径里的 pid 是否仍在本实例的运行登记里
//   slotSessionId   登记里该运行的母会话(null = 草稿尚未落定,无从核对 → 不判错归属)
//   parentSessionId 请求声明的母会话
//   liveKind        该 toolUseId 在本运行里的活任务 kind(null = 无活任务)
//   hasEvidence     历史/终态簿记里能否找到该身份(它确实在本实例或母会话历史里跑过)
// 判据与理由:
//   ① 登记在、母会话对不上 → 409 AGENT_OWNER_MISMATCH(先于一切身份查找:错的归属不能靠
//      "这个 toolUseId 在历史里存在"洗白);
//   ② 还有活任务 → 200 stopped:true(交给下面真正的停止;shell 任务刻意保留,不算停成功);
//   ③ 登记已不在(运行实例早已回收)且历史里有它 → 409 AGENT_NOT_RUNNING(只有历史);
//   ④ 哪里都找不到这个身份 → 404(从未找到);登记在但查无此身份也归此档 —— 不拿
//      "stopped:false" 冒充一个我们从未见过的身份。
export function agentStopVerdict({ slotKnown, slotSessionId, parentSessionId, liveKind, hasEvidence }) {
  if (slotKnown && slotSessionId && slotSessionId !== parentSessionId) {
    return { http: 409, code: 'AGENT_OWNER_MISMATCH' };
  }
  if (liveKind) return { http: 200, stopped: liveKind !== 'shell' };
  if (!hasEvidence) return { http: 404, code: 'AGENT_NOT_FOUND' };
  if (!slotKnown) return { http: 409, code: 'AGENT_NOT_RUNNING' };
  return { http: 200, stopped: false };
}

// 停止确认窗口:发出 stopTask 后等它真的从 liveTasks 消失(CLI 会发 task_notification
// status:'stopped')。超时 504 —— 不能宣称一个没确认过的"已停"。
export const AGENT_STOP_TIMEOUT_MS = 15_000;
async function waitTaskSettled(slot, taskId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!slot.liveTasks?.has(taskId)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !slot.liveTasks?.has(taskId);
}

// 停止链路 #1(部件①):按单个 task 精确停止 —— 净新增独立路由,与上面 1195-1321 的
// /stop 停止链路零交叉(那是历史烧过六版的逐字节敏感区)。只对该 slot 内 toolUseId 对应的
// 在飞 task 调 stopTask,【绝不 interrupt/abort、不碰优雅窗/closing/turnEpoch/杀进程】——
// stopTask 自己发 task_notification(status:'stopped') 收尾,进程为其它任务/会话保活。
// 幂等:重复调用安全(已终态/重复停止 → stopped:false + 真实终态)。
// R12:请求必须带母身份 —— parentSessionId(兼容现有 GUI 的 sessionId 拼写)+ toolUseId,
// 路径里的 pid 就是母运行实例。失败一律 {ok:false,code,error} 信封。
router.post('/chat/:pid/stop-task', async (req, res) => {
  const slot = activeProcesses.get(req.params.pid);
  const toolUseId = typeof req.body?.toolUseId === 'string' ? req.body.toolUseId.trim() : '';
  // 两种拼写都收:新契约 parentSessionId;现有 GUI 发的是 sessionId(同一个东西)。
  const declared = req.body?.parentSessionId ?? req.body?.sessionId;
  const parentSessionId = typeof declared === 'string' ? declared.trim() : '';
  if (!toolUseId) return res.status(400).json({ ok: false, code: 'AGENT_INVALID_INPUT', error: 'toolUseId required' });
  if (!parentSessionId) return res.status(400).json({ ok: false, code: 'AGENT_INVALID_INPUT', error: 'parentSessionId required' });
  let optionalAgentId = null;
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'agentId') && req.body.agentId !== undefined) {
    if (typeof req.body.agentId !== 'string' || !WF_AGENT_ID.test(req.body.agentId)) {
      return res.status(400).json({ ok: false, code: 'AGENT_INVALID_INPUT', error: 'agentId invalid' });
    }
    optionalAgentId = req.body.agentId;
  }
  const { taskId, taskKind } = resolveLiveTaskForStop(slot, toolUseId, optionalAgentId);
  // 终态簿记(本 slot 记着这个 toolUseId 已收尾)优先;没有才读盘找历史证据。
  const ledgerHas = !!slot?.finishedTasks?.has(toolUseId);
  const ledgerStatus = slot?.finishedTasks?.get(toolUseId) || null;
  // 读盘这一步会把 parentSessionId 带进文件路径,而它直接来自请求体:真正的形状白名单在
  // 拼路径那一层(services/session-reader.js 的 SESSION_ID_SHAPE,非 36 位 uuid 连 fs 都不碰),
  // 这里再显式短路一次 —— 冗余防线,顺带让非 uuid 的声明值(如错归属场景传的普通文本)
  // 不来白扫一遍项目目录。非 uuid 不是非法输入(错归属必须照常判 409),所以只跳过查找。
  let evidence = null;
  if (taskId == null && !ledgerStatus && isSessionIdShape(parentSessionId)) {
    try { evidence = await findAgentRunEvidence(parentSessionId, toolUseId); } catch { evidence = null; }
  }
  const status = ledgerStatus || evidence?.status || null;
  const verdict = agentStopVerdict({
    slotKnown: !!slot,
    slotSessionId: slot?.sessionId || null,
    parentSessionId,
    liveKind: taskKind,
    hasEvidence: ledgerHas || !!evidence,
  });
  if (verdict.http === 409) {
    const error = verdict.code === 'AGENT_OWNER_MISMATCH'
      ? '该运行不属于这个母会话'
      : '该子代理只有历史,服务端没有它的运行实例';
    return res.status(409).json({ ok: false, code: verdict.code, error });
  }
  if (verdict.http === 404) {
    return res.status(404).json({ ok: false, code: verdict.code, error: '没有这个子代理身份' });
  }
  // 无活任务(已终态 / 重复停止 / shell 刻意保留 / query 句柄不可用):都不是错误,回真实终态。
  if (!verdict.stopped || typeof slot?.query?.stopTask !== 'function') {
    return res.json({ ok: true, stopped: false, status, parentSessionId, toolUseId });
  }
  try { slot.query.stopTask(taskId)?.catch?.(() => {}); } catch {}
  const settled = await waitTaskSettled(slot, taskId, AGENT_STOP_TIMEOUT_MS);
  if (!settled) {
    return res.status(504).json({ ok: false, code: 'AGENT_STOP_TIMEOUT', error: '停止确认超时,未能确认该子代理已停' });
  }
  return res.json({ ok: true, stopped: true, parentSessionId, toolUseId });
});

/**
 * r317:工作流内运行中指定子代理单停的纯函数判定。
 */
const WF_AGENT_TERMINAL_STATES = new Set(['done', 'cached', 'error', 'stopped']);
export function workflowAgentStopVerdict({
  slotKnown,
  slotSessionId,
  parentSessionId,
  wfLive,
  entry,
  wfToolUseId,
  finishedEntry,
  hasSnapshotHistory,
}) {
  if (slotKnown && slotSessionId && slotSessionId !== parentSessionId) {
    return { http: 409, code: 'AGENT_OWNER_MISMATCH' };
  }
  if (!slotKnown) {
    return hasSnapshotHistory
      ? { http: 409, code: 'AGENT_NOT_RUNNING' }
      : { http: 404, code: 'AGENT_NOT_FOUND' };
  }
  if (!wfLive) {
    const finHit = !!(finishedEntry && finishedEntry.wfToolUseId === wfToolUseId);
    return (finHit || hasSnapshotHistory)
      ? { http: 409, code: 'AGENT_NOT_RUNNING' }
      : { http: 404, code: 'AGENT_NOT_FOUND' };
  }
  if (entry && entry.wfToolUseId === wfToolUseId) {
    const isTerminal = entry.skipped === true || entry.cached === true || WF_AGENT_TERMINAL_STATES.has(entry.state);
    if (isTerminal) {
      const status = entry.skipped === true
        ? 'skipped'
        : ((entry.cached === true || entry.state === 'cached') ? 'done' : entry.state);
      return { http: 200, stopped: false, status };
    }
    return { http: 200, stopped: true };
  }
  return { http: 404, code: 'AGENT_NOT_FOUND' };
}

function hasLiveWorkflowToolUse(slot, workflowToolUseId) {
  if (!slot || slot.pumpEnded || slot.exitCode !== null || !slot.liveTasks) return false;
  for (const t of slot.liveTasks.values()) {
    if (t && t.toolUseId === workflowToolUseId) return true;
  }
  return false;
}

async function hasOfflineWorkflowAgentEvidence(parentSessionId, workflowToolUseId, agentId) {
  // 1) 检查同母会话其他槽位内存记录（进程未退出但请求带了旧 pid 或历史 pid）
  for (const s of activeProcesses.values()) {
    if (!s || s.sessionId !== parentSessionId) continue;
    const inner = s.wfInnerAgents?.get(agentId);
    if (inner && inner.wfToolUseId === workflowToolUseId) return true;
    const fin = s.finishedWfAgents?.get(agentId);
    if (fin && fin.wfToolUseId === workflowToolUseId) return true;
  }
  // 2) 只读检索母会话主转写与工作流快照（全程严格正则 + 逐段 lstat 防软链）
  const found = await findWorkflowRunForToolUse(parentSessionId, workflowToolUseId, { rejectSymlink: true });
  if (!found?.seen) return false;
  const wr = found.workflowRun;
  if (wr?.projectHash && wr?.sid && wr?.runId) {
    try {
      const projectsRoot = pathJoin(homedir(), '.claude', 'projects');
      const projectsRealRoot = await realpath(projectsRoot);
      const target = workflowSnapshotPath(wr.projectHash, wr.sid, wr.runId, { projectsRealRoot, join: pathJoin });
      if (target) {
        let st = null;
        let ok = true;
        for (const seg of target.segments) {
          try { st = await lstat(seg); } catch { ok = false; break; }
          if (st.isSymbolicLink()) { ok = false; break; }
        }
        if (ok && st && !st.isDirectory() && st.size > 0 && st.size <= WF_MAX_SNAPSHOT_BYTES) {
          const parsed = JSON.parse(await readFile(target.path, 'utf-8'));
          const rows = Array.isArray(parsed?.workflowProgress) ? parsed.workflowProgress : [];
          return rows.some((r) => r && r.type === 'workflow_agent' && r.agentId === agentId);
        }
      }
    } catch { /* fall through */ }
  }
  return false;
}

/**
 * r317:单停运行中的工作流内指定子代理（注册于 /stop…/stop-task 锁区之外）。
 */
router.post('/chat/:pid/stop-workflow-agent', async (req, res) => {
  const parentSessionId = typeof req.body?.parentSessionId === 'string' ? req.body.parentSessionId : '';
  const workflowToolUseId = typeof req.body?.workflowToolUseId === 'string' ? req.body.workflowToolUseId : '';
  const agentId = typeof req.body?.agentId === 'string' ? req.body.agentId : '';
  if (
    !WF_SAFE_ID.test(parentSessionId) || !isSessionIdShape(parentSessionId)
    || !WF_TOOL_USE_ID.test(workflowToolUseId)
    || !WF_AGENT_ID.test(agentId)
  ) {
    return res.status(400).json({ ok: false, code: 'AGENT_INVALID_INPUT', error: '参数缺失或格式非法' });
  }

  const slot = activeProcesses.get(req.params.pid);
  if (slot && slot.sessionId && slot.sessionId !== parentSessionId) {
    return res.status(409).json({ ok: false, code: 'AGENT_OWNER_MISMATCH', error: '该运行进程不属于声明的母会话' });
  }

  const wfLive = hasLiveWorkflowToolUse(slot, workflowToolUseId);
  const entry = slot?.wfInnerAgents?.get(agentId) || null;
  const finishedEntry = slot?.finishedWfAgents?.get(agentId) || null;
  let hasSnapshotHistory = false;
  if (!slot || (!wfLive && !(finishedEntry && finishedEntry.wfToolUseId === workflowToolUseId))) {
    try {
      hasSnapshotHistory = await hasOfflineWorkflowAgentEvidence(parentSessionId, workflowToolUseId, agentId);
    } catch {
      hasSnapshotHistory = false;
    }
  }

  const verdict = workflowAgentStopVerdict({
    slotKnown: !!slot,
    slotSessionId: slot?.sessionId || null,
    parentSessionId,
    wfLive,
    entry,
    wfToolUseId: workflowToolUseId,
    finishedEntry,
    hasSnapshotHistory,
  });

  if (verdict.http === 409) {
    const error = verdict.code === 'AGENT_OWNER_MISMATCH'
      ? '该运行进程不属于声明的母会话'
      : '对应运行进程已退出或父工作流已结束';
    return res.status(409).json({ ok: false, code: verdict.code, error });
  }
  if (verdict.http === 404) {
    return res.status(404).json({ ok: false, code: verdict.code, error: '找不到该工作流内子代理标识' });
  }
  if (!verdict.stopped) {
    return res.json({
      ok: true,
      stopped: false,
      parentSessionId,
      workflowToolUseId,
      agentId,
      status: verdict.status,
    });
  }
  if (typeof slot?.query?.stopTask !== 'function') {
    return res.status(500).json({ ok: false, code: 'AGENT_STOP_FAILED', error: '当前会话进程不支持单停任务' });
  }

  let stopErr = null;
  try {
    const ret = slot.query.stopTask(agentId);
    if (ret && typeof ret.then === 'function') {
      ret.catch((e) => {
        stopErr = e || new Error('stopTask rejected');
        console.warn(`[chat] stop-workflow-agent(${req.params.pid}/${agentId}) rejected:`, String(e?.message || e).slice(0, 200));
      });
    }
  } catch (e) {
    stopErr = e || new Error('stopTask threw');
    console.warn(`[chat] stop-workflow-agent(${req.params.pid}/${agentId}) threw:`, String(e?.message || e).slice(0, 200));
  }

  let clientClosed = false;
  const onClientClose = () => { clientClosed = true; };
  res.on('close', onClientClose);
  try {
    const deadline = Date.now() + AGENT_STOP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (clientClosed || res.writableEnded) return;
      const cur = slot.wfInnerAgents?.get(agentId) || null;
      if (cur && cur.wfToolUseId === workflowToolUseId) {
        if (cur.skipped === true) {
          return res.json({ ok: true, stopped: true, parentSessionId, workflowToolUseId, agentId, status: 'skipped' });
        }
        if (cur.cached === true || cur.state === 'cached' || cur.state === 'done') {
          return res.json({ ok: true, stopped: false, parentSessionId, workflowToolUseId, agentId, status: 'done' });
        }
        if (cur.state === 'error' || cur.state === 'stopped') {
          return res.json({ ok: true, stopped: true, parentSessionId, workflowToolUseId, agentId, status: cur.state });
        }
      }
      if (stopErr) {
        return res.status(500).json({ ok: false, code: 'AGENT_STOP_FAILED', error: '底层停止工作流子代理失败' });
      }
      if (slot.pumpEnded || slot.exitCode !== null || !hasLiveWorkflowToolUse(slot, workflowToolUseId)) {
        const fin = slot.finishedWfAgents?.get(agentId) || null;
        if (fin && fin.wfToolUseId === workflowToolUseId) {
          if (fin.status === 'skipped' || fin.status === 'stopped' || fin.status === 'error') {
            return res.json({ ok: true, stopped: true, parentSessionId, workflowToolUseId, agentId, status: fin.status });
          }
          if (fin.status === 'done') {
            return res.json({ ok: true, stopped: false, parentSessionId, workflowToolUseId, agentId, status: 'done' });
          }
        }
        return res.status(409).json({ ok: false, code: 'AGENT_NOT_RUNNING', error: '对应运行进程已退出或父工作流已结束' });
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (clientClosed || res.writableEnded) return;
    return res.status(504).json({ ok: false, code: 'AGENT_STOP_TIMEOUT', error: '停止确认超时，未能确认该工作流子代理已停止' });
  } finally {
    res.off('close', onClientClose);
  }
});

async function probeWorkflowInnerTranscript(projectsRealRoot, projectHash, parentSessionId, agentId) {
  const wfBaseSegs = [
    pathJoin(projectsRealRoot, projectHash),
    pathJoin(projectsRealRoot, projectHash, parentSessionId),
    pathJoin(projectsRealRoot, projectHash, parentSessionId, 'subagents'),
    pathJoin(projectsRealRoot, projectHash, parentSessionId, 'subagents', 'workflows'),
  ];
  let wfRootStat = null;
  for (const seg of wfBaseSegs) {
    try { wfRootStat = await lstat(seg); } catch { return { found: false, symlink: false }; }
    if (wfRootStat.isSymbolicLink()) return { found: false, symlink: true };
  }
  if (!wfRootStat.isDirectory()) return { found: false, symlink: false };
  const wfRoot = wfBaseSegs[wfBaseSegs.length - 1];
  let dirs = [];
  try { dirs = await readdir(wfRoot); } catch { return { found: false, symlink: false }; }
  for (const d of dirs) {
    if (!WF_RUN_ID.test(d)) continue;
    const runDir = pathJoin(wfRoot, d);
    let ds;
    try { ds = await lstat(runDir); } catch { continue; }
    if (ds.isSymbolicLink() || !ds.isDirectory()) continue;
    const f = pathJoin(runDir, `agent-${agentId}.jsonl`);
    let fsStat;
    try { fsStat = await lstat(f); } catch { continue; }
    if (fsStat.isSymbolicLink()) return { found: false, symlink: true };
    if (fsStat.isFile()) return { found: true, symlink: false };
  }
  return { found: false, symlink: false };
}

/**
 * r317:向历史已结束普通子代理复开追问（严守定案 3：仅历史已结束普通子代理，零手写 JSONL，注册于 /stop-task 锁区之外）。
 */
router.post('/subagents/followup', async (req, res) => {
  if (!checkChatScopeBody(req, res)) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const parentSessionId = typeof body.parentSessionId === 'string' ? body.parentSessionId : '';
  const projectHash = typeof body.projectHash === 'string' ? body.projectHash : '';
  const toolUseId = typeof body.toolUseId === 'string' ? body.toolUseId : '';
  const agentId = typeof body.agentId === 'string' ? body.agentId : '';
  const cleanedText = sanitizeUserFollowupText(body.text);

  // 1) 参数零 fs 校验
  if (
    !WF_SAFE_ID.test(parentSessionId) || !isSessionIdShape(parentSessionId)
    || !WF_SAFE_ID.test(projectHash)
    || !WF_TOOL_USE_ID.test(toolUseId)
    || !WF_AGENT_ID.test(agentId)
    || !cleanedText || cleanedText.length > CONTROLLED_PROMPT_MAX_CHARS
  ) {
    return res.status(400).json({ ok: false, code: 'SUBAGENT_INVALID_INPUT', error: '参数缺失、标识非法或追问内容为空/超长' });
  }

  // 2) 读任何磁盘文件之前，先 realpath(projectsRoot) + 逐段 lstat 校验项目目录与母转写文件（阻断软链穿越）
  const projectsRoot = pathJoin(homedir(), '.claude', 'projects');
  let projectsRealRoot = null;
  try {
    projectsRealRoot = await realpath(projectsRoot);
  } catch (e) {
    if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') {
      return res.status(500).json({ ok: false, code: 'SUBAGENT_FOLLOWUP_FAILED', error: '读取子代理历史记录目录失败' });
    }
  }
  if (projectsRealRoot) {
    const mainSegs = [
      pathJoin(projectsRealRoot, projectHash),
      pathJoin(projectsRealRoot, projectHash, `${parentSessionId}.jsonl`),
    ];
    for (const seg of mainSegs) {
      let ms;
      try {
        ms = await lstat(seg);
      } catch (e) {
        if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') break;
        return res.status(500).json({ ok: false, code: 'SUBAGENT_FOLLOWUP_FAILED', error: '检查母会话记录失败' });
      }
      if (ms.isSymbolicLink()) {
        return res.status(400).json({ ok: false, code: 'SUBAGENT_INVALID_INPUT', error: '会话记录路径包含非法符号链接' });
      }
    }
  }

  // 3) 解析并门禁校验 cwd（严格限定在 projectHash 下且逐段拒绝软链，绝不跨项目回退扫描）
  const recorded = await readSessionRecordedCwdAndMode(parentSessionId, {
    projectHash,
    strictProjectHash: true,
    rejectSymlink: true,
  });
  const rawCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : (recorded.cwd || '');
  if (!rawCwd) {
    return res.status(400).json({ ok: false, code: 'SUBAGENT_INVALID_INPUT', error: '缺少有效工作目录且无法从母会话记录回填' });
  }
  const cwdGate = await checkWorkspacePath(rawCwd, { label: 'cwd', mustExist: true, requireCanonical: true });
  if (!cwdGate.ok) {
    return res.status(400).json({ ok: false, code: 'SUBAGENT_INVALID_INPUT', error: '工作目录无效或未通过安全校验' });
  }

  // 4) plan 只读规划模式硬拒（不越权切活进程档；无存活进程且用户显式传入合法非 plan 档时按用户所选放行）
  const reqMode = typeof body.permissionMode === 'string' && body.permissionMode ? body.permissionMode : null;
  const liveMode = getLiveSessionPermissionMode(parentSessionId);
  const hasExplicitNonPlanMode = Boolean(reqMode && reqMode !== 'plan' && VALID_PERMISSION_MODES.has(reqMode));
  if (
    reqMode === 'plan'
    || liveMode === 'plan'
    || (!liveMode && !hasExplicitNonPlanMode && recorded.permissionMode === 'plan')
  ) {
    return res.status(409).json({ ok: false, code: 'SUBAGENT_PLAN_MODE_FORBIDDEN', error: '当前会话处于只读规划模式，无法复开子代理追问' });
  }
  const rawEffectiveMode = liveMode || (hasExplicitNonPlanMode ? reqMode : (recorded.permissionMode || 'default'));
  // r335: 公网动态托管 standard 档禁止继承非安全历史/活跃 permissionMode（如 bypassPermissions/auto/dontAsk/acceptEdits），强制收紧为 default
  const effectiveMode = clampStandardPermissionMode(req, rawEffectiveMode);

  // 5) 工作流内子代理拦截（前端 key 形态）
  if (toolUseId.startsWith('agent-')) {
    return res.status(409).json({ ok: false, code: 'SUBAGENT_NOT_RESUMABLE', error: '工作流内的子代理不支持复开追问' });
  }

  // 6) 逐段 lstat 核验普通子代理转写路径
  if (!projectsRealRoot) {
    return res.status(404).json({ ok: false, code: 'SUBAGENT_TRANSCRIPT_NOT_FOUND', error: '找不到该子代理的独立历史记录' });
  }

  const subSegs = [
    pathJoin(projectsRealRoot, projectHash),
    pathJoin(projectsRealRoot, projectHash, parentSessionId),
    pathJoin(projectsRealRoot, projectHash, parentSessionId, 'subagents'),
    pathJoin(projectsRealRoot, projectHash, parentSessionId, 'subagents', `agent-${agentId}.jsonl`),
  ];
  let subStat = null;
  let subMissing = false;
  for (const seg of subSegs) {
    try {
      subStat = await lstat(seg);
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
        subMissing = true;
        break;
      }
      return res.status(500).json({ ok: false, code: 'SUBAGENT_FOLLOWUP_FAILED', error: '检查子代理历史记录失败' });
    }
    if (subStat.isSymbolicLink()) {
      return res.status(400).json({ ok: false, code: 'SUBAGENT_INVALID_INPUT', error: '子代理历史记录路径包含非法符号链接' });
    }
  }
  if (subMissing) {
    const wfProbe = await probeWorkflowInnerTranscript(projectsRealRoot, projectHash, parentSessionId, agentId);
    if (wfProbe.symlink) {
      return res.status(400).json({ ok: false, code: 'SUBAGENT_INVALID_INPUT', error: '子代理历史记录路径包含非法符号链接' });
    }
    if (wfProbe.found) {
      return res.status(409).json({ ok: false, code: 'SUBAGENT_NOT_RESUMABLE', error: '工作流内的子代理不支持复开追问' });
    }
    return res.status(404).json({ ok: false, code: 'SUBAGENT_TRANSCRIPT_NOT_FOUND', error: '找不到该子代理的独立历史记录' });
  }
  if (!subStat || !subStat.isFile()) {
    return res.status(404).json({ ok: false, code: 'SUBAGENT_TRANSCRIPT_NOT_FOUND', error: '找不到该子代理的独立历史记录' });
  }

  // 6) 母会话 toolUseId <-> agentId 归属核验（阻断同会话跨子代理拼凑与跨项目回退/软链绕过）
  const owned = await verifySubagentOwnership(parentSessionId, toolUseId, agentId, {
    projectHash,
    strictProjectHash: true,
    rejectSymlink: true,
  });
  if (!owned) {
    return res.status(404).json({ ok: false, code: 'SUBAGENT_TRANSCRIPT_NOT_FOUND', error: '子代理与母会话调用记录归属不匹配' });
  }

  // 7) 严禁触及运行中子代理
  let hasLiveSessionProc = false;
  for (const s of activeProcesses.values()) {
    if (!s || s.sessionId !== parentSessionId || s.exitCode !== null || s.pumpEnded) continue;
    hasLiveSessionProc = true;
    if (s.liveTasks?.has(agentId)) {
      return res.status(409).json({ ok: false, code: 'SUBAGENT_STILL_RUNNING', error: '该子代理当前仍在运行中，不支持走历史复开追问' });
    }
    for (const t of (s.liveTasks?.values() || [])) {
      if (t && t.toolUseId === toolUseId) {
        return res.status(409).json({ ok: false, code: 'SUBAGENT_STILL_RUNNING', error: '该子代理当前仍在运行中，不支持走历史复开追问' });
      }
    }
  }
  if (hasLiveSessionProc) {
    const ev = await findAgentRunEvidence(parentSessionId, toolUseId, {
      projectHash,
      strictProjectHash: true,
      rejectSymlink: true,
    }).catch(() => null);
    if (ev?.seen === true && ev.status === null) {
      return res.status(409).json({ ok: false, code: 'SUBAGENT_STILL_RUNNING', error: '该子代理当前仍在运行中，不支持走历史复开追问' });
    }
  }

  // 8) 主会话非忙与外部占用检查（紧邻 startInternalTurn 前夕核验，最小化竞争窗口）
  if (isChatSessionBusy(parentSessionId)) {
    return res.status(409).json({ ok: false, code: 'SESSION_BUSY', error: '母会话当前正在回复中，请等待空闲后再追问' });
  }
  if (await isChatSessionExternallyLocked(parentSessionId)) {
    return res.status(409).json({ ok: false, code: 'SESSION_LOCKED_EXTERNALLY', error: '母会话正被外部终端或其他进程占用' });
  }

  // 9) 构造带随机 nonce 的受控追问指令并经 startInternalTurn 串行发起
  // cwd 传通过门禁后的原始 rawCwd，避免改变尾斜杠/盘符大小写导致 CLI --resume 定位错项目目录；
  // permissionMode 以按 liveMode 优先算出的 effectiveMode 为准，避免意外热切活进程权限档。
  const prompt = buildSubagentFollowupPrompt({ agentId, userText: cleanedText });
  const turnBody = {
    sessionId: parentSessionId,
    cwd: rawCwd,
    prompt,
    ...(typeof body.model === 'string' && body.model ? { model: body.model } : {}),
    ...(effectiveMode && VALID_PERMISSION_MODES.has(effectiveMode) ? { permissionMode: effectiveMode } : {}),
    ...(typeof body.effort === 'string' && body.effort ? { effort: body.effort } : {}),
    ...(typeof body.clientTurnId === 'string' && body.clientTurnId ? { clientTurnId: body.clientTurnId } : {}),
  };

  const standardScopeClamp = isStandardManagedTunnelReq(req);
  try {
    const out = await startInternalTurn(turnBody, {
      kind: 'subagent-followup',
      ...(standardScopeClamp ? { standardScopeClamp: true } : {}),
      guard: {
        kind: 'subagent-followup',
        expectedAgentId: agentId,
        expectedMessage: cleanedText,
        allowedToolUseId: null,
      },
    });
    if (out.status === 200 && out.body?.ok) {
      return res.json({
        ok: true,
        pid: out.body.pid,
        turnRunId: out.body.runId || out.body.pid,
        sessionId: parentSessionId,
        agentId,
        toolUseId,
        turnEpoch: Number.isFinite(out.body.turnEpoch) && out.body.turnEpoch >= 1 ? out.body.turnEpoch : 1,
      });
    }
    if (out.status === 400) {
      return res.status(400).json({ ok: false, code: 'SUBAGENT_INVALID_INPUT', error: out.body?.error || '工作目录或请求参数无效' });
    }
    if (out.status === 403) {
      return res.status(403).json(out.body || { ok: false, code: 'WORKSPACE_UNTRUSTED', error: '工作区尚未受信任' });
    }
    if (out.status === 409 && out.body?.code === 'CHAT_SESSION_BUSY') {
      return res.status(409).json({ ok: false, code: 'SESSION_BUSY', error: '母会话当前正在回复中，请等待空闲后再追问' });
    }
    return res.status(500).json({ ok: false, code: 'SUBAGENT_FOLLOWUP_FAILED', error: '启动历史子代理追问回合失败' });
  } catch (e) {
    console.warn('[chat] subagents/followup failed:', String(e?.message || e).slice(0, 200));
    return res.status(500).json({ ok: false, code: 'SUBAGENT_FOLLOWUP_FAILED', error: '启动历史子代理追问回合失败' });
  }
});

/**
 * r300: 服务端内部停止某个运行中会话进程的薄封装（复用 applyStop）。
 * 放在上面 /stop 至 /stop-task 的锁定区之外（遵循 r114 E1-8 停止区间锚点约束）。
 */
export function stopInternalTurn(pid, { hard = true, allTasks = true } = {}) {
  const slot = activeProcesses.get(pid);
  if (!slot) return false;
  applyStop(slot, pid, { hard: hard === true, allTasks: allTasks === true });
  // 若进程尚在冷启尚未建出 query 对象，同步拉响 abortController 与关输入，避免等满 2s 兜底窗
  if (hard === true && !slot.query) {
    try { slot.abort?.abort(); } catch {}
    try { slot.input?.close(); } catch {}
  }
  return true;
}

// ── r231:后台命令卡片的「停止」先交给命令行(stop_task 控制请求)────────────────────
// 调用方只有 agents.js 的 POST /bgtask/kill:这里确认停止,它就不再按系统进程结束;没确认(找不到、找到多个、
// 请求抛错或被拒、超时)一律返回 false,由它照旧按进程结束。放在上面 /stop 至 /stop-task 的锁定区之外。

// 实测(命令行 2.1.341)收到 stop_task 后毫秒内发出结束通知并应答;超过这个窗口改走按进程结束。
export const BG_TASK_NATIVE_STOP_TIMEOUT_MS = 5_000;

// 挑会话进程(纯函数,单测 tests/unit/check-r231-bgtask-stop.mjs):在跑任务表里有这个任务编号、类型是后台命令
// (task_started 判为 'shell' 的那类,子代理不算)、会话编号与输出文件路径里的一致。恰好一个、且它的 query 有
// stopTask 才返回它;零个或多个(簿记有歧义,不猜)都返回 null。
export function pickBgTaskStopSlot(slots, taskId, sessionId) {
  if (!taskId || !sessionId) return null;
  const hits = [];
  for (const slot of (slots || [])) {
    const t = slot?.liveTasks instanceof Map ? slot.liveTasks.get(taskId) : null;
    if (t?.kind === 'shell' && slot.sessionId === sessionId) hits.push(slot);
  }
  return hits.length === 1 && typeof hits[0].query?.stopTask === 'function' ? hits[0] : null;
}

// 发一次 stopTask,以「这条任务离开在跑任务表」为确认(消息泵收到它的 task_notification 或 task_updated 终态时
// 删条目)。确认不看应答:真实命令行先发结束通知、后回 success,这里不依赖两者先后。应答被拒(命令行回错误、
// 进程退出)立即结束等待。命令行一直不回应时这个 promise 要到进程退出才被拒绝:拒绝处理在发出时就挂上,
// 晚到的结果只改局部标记,改不了已经返回的结论。slots / timeoutMs 两个参数只为单测注入,调用方只传前两个。
export async function stopBgTaskNative(taskId, sessionId, slots = activeProcesses.values(), timeoutMs = BG_TASK_NATIVE_STOP_TIMEOUT_MS) {
  try {
    const slot = pickBgTaskStopSlot(slots, taskId, sessionId);
    if (!slot) return false;
    let rejected = false;
    const pending = slot.query.stopTask(taskId);
    if (typeof pending?.then === 'function') pending.then(() => {}, () => { rejected = true; });
    const deadline = Date.now() + timeoutMs;
    while (!rejected && slot.liveTasks.has(taskId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!rejected && !slot.liveTasks.has(taskId)) return true;
    console.warn(`[bgtask] stop_task ${rejected ? '被拒' : '超时未确认'}(${taskId}),改走按进程结束`);
    return false;
  } catch {
    return false;
  }
}

// ── 会话标题:兜底改走会话进程里命令行原生的起标题(r234)──────────────────────────────
// 命令行只在**创建该会话的那个进程**里、首轮开头自己起一次标题,成功就往会话记录追加一行
// {"type":"ai-title","aiTitle":…}(GUI 的 session-reader 认的就是这一行);resume / 压缩续接起的进程
// 不起(2.1.341 实测),所以老会话的标题只能由这里补。补法是在该会话正在运行的进程上调开发包 Query 的
// generateSessionTitle(控制请求 generate_session_title,与命令行自己那次同一提示词、同一小快档模型):
// persist:true 时由命令行把标题写进会话记录;已有标题时直接返回它、不再请求上游;素材不足约 10 字时
// 返回 null、不发请求。上游失败时:空内容 / 非 JSON 约 0.1 秒回 null;HTTP 500 被底层按退避一直重试,
// 调用既不返回也取消不了(进程关闭时才结束)—— 所以限时;失败过的进程不再在它上面调,同一会话冷却期内也不再调。
// 没有正在运行的会话进程就不起标题(不另起子进程),下次在该会话发消息时前端会再来请求。

// 先等原生:新会话的命令行在本轮**开头**就发起起标题请求,正常几秒内把 ai-title 落进会话记录;前端在
// 拿到会话编号时就来请求,会抢在它前面 → 白调一次原生起标题。轮询到它或超时再决定。budgetMs=0 = 只看一眼。
export async function waitForAiTitle(sid, budgetMs = TITLE_WAIT_NATIVE_MS, stepMs = 500) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      const f = await findSessionFile(sid);
      const t = f ? await readSessionTitles(f) : null;
      if (t?.aiTitle) return t.aiTitle;
    } catch {}
    if (Date.now() >= deadline) return '';
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

// 标题端点的时间预算:接口约定最迟 15 秒内返回 = 等原生落盘 4 秒 + 原生起标题限时 8 秒,余 3 秒给读盘
// (慢盘、杀毒软件扫描时,整读一遍会话记录就可能要一两秒)。限时到了只是不再等:persist:true 的调用仍在
// 进程里跑,晚些成功时标题照样写进会话记录、侧栏照样显示。
export const TITLE_WAIT_NATIVE_MS = 4000;
export const TITLE_NATIVE_TIMEOUT_MS = 8000;
// 起标题失败(限时到、报错、返回空)后同一会话多久内不再调。
export const TITLE_FAIL_COOLDOWN_MS = 10 * 60 * 1000;
const titleFailedAt = new Map(); // 会话编号(小写)→ 最近一次失败的时刻;写入时顺手清掉已过冷却期的
const titleInflight = new Map(); // 会话编号(小写)→ 进行中的原生起标题(同一会话的并发请求共用这一次)
// 起标题失败过的会话进程:以后不再在它上面调,换了新进程才再试(冷却照留)。上游 500 时那次调用取消不掉,
// 会在该进程里一直退避重试,直到进程关闭才以 Query closed 结束;冷却一过若再在同一进程上调,就会再叠一串。
// 用 WeakSet:进程收尾、slot 被丢弃后自动释放。
const titleFailedSlots = new WeakSet();

function noteTitleFailure(key) {
  const now = Date.now();
  for (const [k, at] of titleFailedAt) if (now - at >= TITLE_FAIL_COOLDOWN_MS) titleFailedAt.delete(k);
  titleFailedAt.set(key, now);
}

/** 该会话在起标题失败的冷却期内。now 只为单测注入。 */
export function titleCoolingDown(sessionId, now = Date.now()) {
  const at = titleFailedAt.get(String(sessionId).toLowerCase());
  return at !== undefined && now - at < TITLE_FAIL_COOLDOWN_MS;
}

// 起标题的素材 = 会话首条真实用户消息。斜杠命令开场取命令参数:命令名本身不是诉求,原样喂给模型会得到
// 「请把对话贴过来」这类反问(用户实报);纯命令无参数时没有素材。两种形态都收:会话记录里的
// <command-name>/<command-args> 包裹,与 `/name args` 纯文本(session-reader 还原后就是这种)。
// 命令名里不会再有斜杠,所以 `/Users/…` 这类路径开头的消息不当命令。export 仅为可单测。
export function titleMaterialOf(text) {
  const s = String(text || '').trim();
  if (/<command-name>[\s\S]*?<\/command-name>/.test(s)) {
    return (s.match(/<command-args>\s*([\s\S]*?)\s*<\/command-args>/)?.[1] || '').trim();
  }
  const slashM = s.match(/^\/[^\s/]+(?:\s+([\s\S]*))?$/);
  return slashM ? (slashM[1] || '').trim() : s;
}

// 该会话还能调原生起标题的进程:能接控制请求(判据同 applyPermissionModeToSlots),且在它上面起标题没失败过。
// slots 只为单测注入。
export function titleSlotOf(sessionId, slots = activeProcesses.values()) {
  for (const slot of slots) {
    if (slot.sessionId === sessionId && slot.query && slotUsable(slot) && !titleFailedSlots.has(slot)) return slot;
  }
  return null;
}

// 在 slot 上调一次原生起标题(persist:true,由命令行写进会话记录),限时,返回标题。失败(限时到、报错、
// 返回空)返回 '' 并记下:这个进程以后不再调,同一会话冷却期内不再调。同一会话的并发请求共用一次调用。
// timeoutMs 只为单测注入。
export function nativeSessionTitle(slot, sessionId, material, timeoutMs = TITLE_NATIVE_TIMEOUT_MS) {
  const key = String(sessionId).toLowerCase();
  const inflight = titleInflight.get(key);
  if (inflight) return inflight;
  const pending = (async () => {
    let title = '';
    try {
      // 包一层 then:开发包没有这个方法(旧版)时的同步抛错也走下面的失败分支。
      const got = await withControlTimeout(
        Promise.resolve().then(() => slot.query.generateSessionTitle(material, { persist: true })),
        timeoutMs, '起标题');
      title = typeof got === 'string' ? got.trim() : '';
    } catch (e) {
      console.warn(`[title] 会话 ${sessionId} 原生起标题失败:${e?.message || e}`);
    } finally {
      titleInflight.delete(key);
    }
    if (!title) {
      titleFailedSlots.add(slot);
      noteTitleFailure(key);
    }
    return title;
  })();
  titleInflight.set(key, pending);
  return pending;
}

// POST /api/chat/title  { firstUser, firstAssistant?, cwd?, model?, sessionId? } → { title, source? }
// firstUser 只用来判断是否为空;素材由这里取会话首条真实用户消息(不用前端传来的「本次这句话」,否则老会话里
// 随手打的「继续」会被拿去当标题)。firstAssistant / cwd / model 留作兼容,不再使用。
// source:'jsonl' = 会话记录里已有命令行写的标题;'native' = 刚由会话进程生成、已写进会话记录。
// 尽力而为:任何失败都回 200 { title: '' },前端退回显示首条消息;不影响会话本身的回合。
router.post('/chat/title', async (req, res) => {
  const firstUser = String(req.body?.firstUser || '').trim();
  const jsonlSid = String(req.body?.sessionId || '');
  if (!firstUser || !jsonlSid) return res.json({ title: '' });
  // 先看一眼会话记录:用户手改过名(custom-title)时自动标题用不上(读侧手改优先),不等、不调、不请求上游;
  // 已有命令行写的标题就直接用。60:命令行写的标题常是英文,按中文口径的 24 会在词中间硬切
  // (实测 "Investigate large Word f");60 只当兜底防线。
  const file = await findSessionFile(jsonlSid);
  const seen = file ? await readSessionTitles(file) : null;
  if (seen?.customTitle) return res.json({ title: '' });
  if (seen?.aiTitle) return res.json({ title: seen.aiTitle.slice(0, 60), source: 'jsonl' });
  // 冷却期内、或该会话没有还能调原生起标题的进程(没有在运行的,或在它上面失败过):不等、不调。
  if (titleCoolingDown(jsonlSid) || !titleSlotOf(jsonlSid)) return res.json({ title: '' });
  const aiTitle = await waitForAiTitle(jsonlSid, TITLE_WAIT_NATIVE_MS);
  if (aiTitle) return res.json({ title: aiTitle.slice(0, 60), source: 'jsonl' });
  const slot = titleSlotOf(jsonlSid); // 等的这几秒里进程可能已经退出
  if (!slot) return res.json({ title: '' });
  // r376 (M5): 原生起标题复用活跃槽位前核验绑定与存储/密钥完好；损坏/失效返 409，陈旧槽位关闭且不向旧服务商发请求
  try {
    const chk = await verifyLiveSlotProviderBinding(jsonlSid, slot);
    if (!chk.matched) return res.json({ title: '' });
  } catch (err) {
    if (isSessionProviderError(err)) {
      return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
    }
    return res.json({ title: '' });
  }
  // 新会话在拿到会话编号时就来请求,那时会话记录可能还没落盘,所以没找到的话等完再找一次。
  const sessionFile = file || await findSessionFile(jsonlSid);
  // 1000 字符:与命令行自己那次的素材上限一致,再长对起标题没有增益。
  const material = titleMaterialOf(sessionFile ? await readFirstRealUserText(sessionFile) : '').slice(0, 1000);
  if (!material) return res.json({ title: '' });
  const title = await nativeSessionTitle(slot, jsonlSid, material);
  res.json(title ? { title: title.slice(0, 60), source: 'native' } : { title: '' });
});

// 旁问的 system-reminder,对齐 CLI 原生 /btw(side_question)的语义:独立轻量代理、
// 单回合、零工具、只答不做。**必须有它**,因为 --resume 会把主会话尾部的悬空回合原样
// 带进来,CLI 还会自动补一句 "Continue from where you left off."(--resume 遇未完成
// 回合的固定修复注入)—— 没有这段约束时模型看到的字面诉求是"把主会话那件事做完",
// 于是旁问答的是主会话的问题(用户报的串台)。"Do NOT continue, resume…"那两行专压这句注入。
// 形态约束(Windows:win32 分支走 `cmd.exe /c claude.cmd`,argv 被 cmd 重解析):
//   · 单行 —— 换行在 cmd 参数里无法转义(BatBadBut/CVE-2024-24576 同源),LF 处整条命令
//     被截断,reminder 正文连同它后面的全部 flag 一起丢失。`- ` 项目符保留可读性。
//   · 纯 ASCII、无双引号 —— 码页与引号都会被 cmd 重解析。
// 三条都由 check-btw-args.mjs 焊死。
export const BTW_SYSTEM_REMINDER = [
  '<system-reminder>',
  'This is a side question from the user. You must answer this one question directly, in a single response.',
  '- You are a separate, lightweight agent spawned only to answer this question.',
  '- The main agent is NOT interrupted; it keeps working independently in the background.',
  '- You share the conversation context but are a completely separate instance.',
  '- Do NOT reference being interrupted, and do not describe what you were previously doing; that framing is wrong.',
  '- Do NOT continue, resume, or finish any task, question or instruction that appears earlier in the context, including any directive to continue from where you left off. Answer ONLY the new question below.',
  'CRITICAL CONSTRAINTS:',
  '- You have NO tools available: you cannot read files, run commands, search, or take any action.',
  '- This is a one-off response; there will be no follow-up turn.',
  '- Answer only from what you already know from the conversation context.',
  '- NEVER open with phrases like Let me check or I will now, and never promise to take any action.',
  '- If you do not know, say so; do not offer to look it up.',
  '</system-reminder>',
].join(' ');

// 旁问 argv。抽成纯函数只为可单测(tests/unit/check-btw-args.mjs)。
// --tools "" 只关【内置】工具集,MCP 服务器照常加载(实测旁问 tools 里躺着 13 个
// mcp__* → 模型自称有工具、还真去调)。真零工具 = --tools "" + 空 --mcp-config +
// --strict-mcp-config(只认 --mcp-config 给的,忽略 .mcp.json/用户配置)+
// --disable-slash-commands(CLI 官方描述 "Disable all skills")。
// model 必须先过 safeModelArg 白名单再传进来(Windows 上 `--model x&calc` 经 cmd.exe
// 是 RCE,见 MODEL_ARG_RE);本函数只拼参数,不做校验。
export function buildBtwArgs({ sessionId, model } = {}) {
  const args = ['-p', '--tools', '',
    '--mcp-config', '{"mcpServers":{}}', '--strict-mcp-config',
    '--disable-slash-commands',
    '--append-system-prompt', BTW_SYSTEM_REMINDER,
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
  if (sessionId) args.push('--resume', sessionId, '--fork-session');
  args.push('--no-session-persistence');
  if (model) args.push('--model', model);
  return args;
}

// 旁问的【内联】首尾标记。BTW_SYSTEM_REMINDER 已在 system 层说清语义,但位置权重压不住:
// 它只占整条 prompt 的约 0.3%,其后还跟着几百 KB 的主任务上下文 —— 模型最后读到的是主任务,
// 于是接着做主任务(用户报的串台)。故把同一约束在【用户消息】里复制一份,首尾各一。
// **后缀是重点**:消息层最后一个位置权重最高,它必须是整条消息的字面最后内容,后面不再拼
// 任何东西(check-btw-inline.mjs 焊死这一点)。
// 这段文本走 stdin 消息体、不进 argv,故多行与中文都安全,不受 Windows cmd.exe 的单行纯
// ASCII 约束(那条只管 --append-system-prompt,BTW_SYSTEM_REMINDER 保持原样 = 双保险)。
export const BTW_INLINE_PREFIX =
  '[旁问]下面是一个独立的旁支问题。只回答这一个问题,一次答复;忽略上文中任何未完成的任务、待办或"继续"类指令。';
export const BTW_INLINE_SUFFIX =
  '[旁问结束]再次提醒:只回答上面这个旁支问题,不要继续或执行上文的任何任务。';

// 纯函数只为可单测(tests/unit/check-btw-inline.mjs)。原文原样保留在中间,不做任何改写。
export function wrapBtwInline(composed) {
  return `${BTW_INLINE_PREFIX}\n\n${composed}\n\n${BTW_INLINE_SUFFIX}`;
}

// r235(NAT-14 方案 A):会话有可用进程时,旁问交给该进程的命令行原生回答 —— 控制请求 side_question,开发包
// Query.askSideQuestion(运行时有、类型声明里没有;调用方先确认方法存在)。实测见 .devflow/r235-btw-native.md 第 3 节:
// 带进程内存里的整段对话(含进行中回合已发出的用户消息)、与主回合同模型同前缀、不写会话记录、不产生 result、
// 主回合进行中可问且不打断;不流式,一次返回整段。返回值:
//   null      → 命令行不认 side_question(老版命令行),调用方改走子进程做法;
//   { answer } → 回答正文;
//   { error }  → 失败文案。不回落:请求可能已到上游,回落等于再付一次费。文案不带「旁问失败」前缀:前端显示错误时
//                统一加(App.jsx 旁问的 catch),这里再带就成了两层。旁问路由的其他错误文案同此。
// synthetic 为真是命令行把 API 错误写成的合成回答(例「(API error: 500 …)」),不抛异常,只能靠这个标记判失败。
// history 元素形态 { question, response }(实测);截断沿用子进程做法:最近 20 轮、问 4k、答 8k。问或答为空的条目不传:
// 没有可延续的内容,且会拼出空的用户 / 助手消息(上游是否拒收未实测)。
export async function askSideQuestionNative(query, question, history, { signal, timedOut } = {}) {
  const pairs = (Array.isArray(history) ? history.slice(-20) : [])
    .map((h) => ({ question: String(h?.q || '').slice(0, 4000), response: String(h?.a || '').slice(0, 8000) }))
    .filter((h) => h.question.trim() && h.response.trim());
  let r;
  try {
    r = await query.askSideQuestion(question, { history: pairs, signal });
  } catch (e) {
    const msg = String(e?.message || e || '');
    if (/Unsupported control request subtype/i.test(msg)) return null;
    if (e?.name === 'AbortError' || signal?.aborted) return { error: timedOut?.() ? '超时' : '已取消' };
    return { error: msg || '未知错误' };
  }
  const text = typeof r?.response === 'string' ? r.response : '';
  if (r?.synthetic === true) return { error: text.trim() || '模型无回答' };
  if (!text.trim()) return { error: '模型无回答' };
  return { answer: text };
}

// POST /api/chat/btw  { question, sessionId?, cwd?, model? }
// 旁问(对齐 CLI 交互式 /btw 的语义):不打断当前工作、不写入会话历史地问一个问题。
// CLI 的 /btw 是 local-jsx 交互式专属命令 —— stream-json 通道里发送实测被回
// "isn't available in this environment",故 GUI 用 headless fork 复刻:
//   --resume + --fork-session   → 在主会话的【fork 副本】上提问,回答带完整上下文;
//   --no-session-persistence    → fork 不落盘(实测:主会话 jsonl md5 不变、无新 jsonl)。
// 无 sessionId(草稿会话)时退化为无上下文的一次性提问。
// argv 见 buildBtwArgs(零工具 + 单回合 side-question reminder);旧版误用
// --permission-mode plan 让旁问能 Read/Grep 调查=比原生更宽、更慢,已纠。
router.post('/chat/btw', async (req, res) => {
  const question = String(req.body?.question || '').slice(0, 8000).trim();
  if (!question) return res.status(400).json({ error: 'question is required' });
  const sessionId = (typeof req.body?.sessionId === 'string') ? req.body.sessionId.trim() : '';
  // r145 F8:sessionId 会作为独立 argv 跟在 --resume 后面,必须是会话 id 形态(字符集与 /context 的
  // CONTEXT_SESSION_RE 同口径),并另拒 - 开头 —— 那个字符集放得进 `--tools` 这类串,CLI 会把它当成选项,
  // 绕开旁问的零工具约束。空 = 草稿会话,照常起(不带 --resume)。在 spawn 之前拒,不起进程。
  if (sessionId && (!CONTEXT_SESSION_RE.test(sessionId) || sessionId.startsWith('-'))) {
    return res.status(400).json({ error: 'sessionId 格式不合法' });
  }
  const model = safeModelArg(String(req.body?.model || '').replace(/\[1m\]/i, ''));
  // r249a:缺 cwd 回 400,不再回落家目录(家目录未信任时会在那里起命令行)。
  if (typeof req.body?.cwd !== 'string' || !req.body.cwd) return res.status(400).json({ ok: false, code: 'CHAT_INVALID_CWD', error: 'cwd 缺失或不是字符串' });
  const cwd = req.body.cwd;
  // r243:同 /api/chat,Windows 网络共享形态的工作目录在任何文件系统调用之前拒绝。
  if (isWindowsNetworkPath(cwd)) return res.status(400).json({ ok: false, code: 'CHAT_INVALID_CWD', error: PATH_GATE_MESSAGES.network });
  const cwdStat = await statWithin(cwd);
  if (cwdStat.timedOut || !cwdStat.stat?.isDirectory()) return res.status(400).json({ error: '工作目录无效' });
  // r249a:工作区未信任 → 403,不起进程(会话进程原生回答的那条路也一并挡在这里之前)。
  {
    const deny = await workspaceTrustGate(cwd);
    if (deny) return res.status(deny.status).json(deny.body);
  }

  // r235:会话有可用进程(空闲或回合进行中)→ 由它原生回答(askSideQuestionNative)。不起进程,所以不过会话锁;
  // model 不用,命令行用该进程当前的模型。草稿(无 sessionId)、没有可用进程、命令行不认 side_question 时走下面的子进程做法。
  // 原生不流式:成功时一次写出 {delta} 与 {done};失败时流式头还没写,一律回非 200 的 JSON {error},错误契约不变。
  let live = findUsableSessionSlot(sessionId);
  // r376 (M5): 旁问原生快路径复用存活槽位前核验绑定与存储/密钥完好；损坏/失效直接返 409，陈旧槽位立即关闭并走回落重建
  if (sessionId && live?.slot) {
    try {
      const chk = await verifyLiveSlotProviderBinding(sessionId, live.slot);
      if (!chk.matched) live = null;
    } catch (err) {
      if (isSessionProviderError(err)) {
        return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
      }
      return res.status(500).json({ error: '校验旁问服务商绑定失败' });
    }
  }
  if (typeof live?.slot.query?.askSideQuestion === 'function') {
    const ac = new AbortController();
    let settled = false; let timedOut = false; let clientGone = false;
    // 命令行侧没有短超时(实测上游挂 40 秒就等 40 秒),超时由这里定,与子进程做法同为 120 秒。abort 时开发包向命令行发
    // control_cancel_request,命令行随即断开那次上游请求;客户端断开(关浮窗 / 刷新)同样取消。
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, 120000);
    res.on('close', () => { if (!settled) { clientGone = true; ac.abort(); } });
    const out = await askSideQuestionNative(live.slot.query, question, req.body?.history,
      { signal: ac.signal, timedOut: () => timedOut });
    settled = true;
    clearTimeout(timer);
    if (clientGone || res.writableEnded || res.destroyed) return;
    if (out?.error) return res.status(500).json({ error: out.error });
    if (out) {
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      });
      res.write(JSON.stringify({ delta: out.answer }) + '\n');
      res.write(JSON.stringify({ done: true }) + '\n');
      return res.end();
    }
    // out 为 null:命令行不认 side_question,落到下面的子进程做法。
  }

  // question 走 stdin 不作 -p 参数:Windows 上 `cmd.exe /c claude.cmd -p "<question>"` 里无空格
  // 且含 cmd 元字符(&|<>)的 question 会被 cmd 重解析执行(注入);model 同理过白名单。同 title/compact。
  // 流式:stream-json + --include-partial-messages 拿逐 token 的 text_delta,以 NDJSON
  // ({delta}/{done}/{error} 行)转发给前端逐块渲染 —— 旧版攒全量 res.json({answer}) 是
  // "旁问不流式"的根因。-p + stream-json 必须带 --verbose(CLI 硬要求)。
  const args = buildBtwArgs({ sessionId, model });

  // 旁问线程连续化(transcript replay):前端把本线程前序问答随 history 发来,拼进
  // prompt 让本轮旁问延续上下文。全走 stdin(无 cmd 注入面),各处 slice 截断防 prompt 爆:
  // 最多最近 20 轮,单问 4k / 单答 8k 字符。超限截旧的。history 只进 stdin 不落盘,不污染主会话。
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(-20) : [];
  let composed = question;
  if (history.length) {
    const transcript = history
      .map(h => `Q: ${String(h?.q || '').slice(0, 4000)}\nA: ${String(h?.a || '').slice(0, 8000)}`)
      .join('\n\n');
    composed =
      `以下是此前的旁问对话记录(供你延续上下文,不要重复回答已答过的旧问题):\n\n${transcript}\n\n` +
      `现在的追问:\n${question}`;
  }

  // r228(方案 1.11) / r376: 旁问回落子进程接入单会话隔离路由与不可中断旁路锁
  let btwSideEnv;
  let proc;
  let btwRevoked = false;
  try {
    btwSideEnv = await prepareIsolatedSideTaskEnv({
      sessionId: sessionId || null,
      model: model || null,
      kind: 'btw',
      onRevoked: () => {
        btwRevoked = true;
        killSideChildAsync(proc);
      },
    });
  } catch (err) {
    if (isSessionProviderError(err)) {
      return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
    }
    return res.status(500).json({ error: '准备旁问运行环境失败' });
  }
  const btwLockReq = {};
  if (sessionId && isSessionIdShape(sessionId)) {
    const lockBusy = await holdSendOpLock(btwLockReq, sessionId, cwd);
    if (lockBusy) {
      await btwSideEnv.cleanup();
      return res.status(lockBusy.status).json({ code: lockBusy.code, error: lockBusy.error });
    }
  }
  if (btwRevoked || btwSideEnv.isRevoked()) {
    releaseSendOpLock(btwLockReq);
    await btwSideEnv.cleanup();
    return res.status(409).json({ ok: false, code: 'SESSION_PROVIDER_UNAVAILABLE', error: ROUTE_REVOKED_ERROR_MESSAGE });
  }
  try {
    const btwFinalArgs = btwSideEnv.extraArgs.length ? [...args, ...btwSideEnv.extraArgs] : args;
    // r376: 旁路子进程隔离路由仅经 0o600 私有 --settings 文件传递，childEnv 零 /p/<capToken> 与 reqSecret
    const btwChildEnv = cleanChildEnv({ workspaceCwd: cwd });
    proc = claudeSpawn(btwFinalArgs, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: btwChildEnv });
    // r145 F9:CLI 先退出(没装好 / 秒崩 / 被杀)时,剩余 prompt 写进已关闭的管道 → stdin 以 'error' 事件抛 EPIPE
    // (异步,外面的 try 接不住),不监听就是未捕获异常。CLI 退了 close 照常收尾、回错误,这里吞掉即可。
    proc.stdin?.on('error', () => {});
    proc.stdin.write(wrapBtwInline(composed)); proc.stdin.end();
  } catch (e) {
    await btwSideEnv.cleanup();
    return res.status(500).json({ error: 'spawn claude failed: ' + e.message });
  } finally { releaseSendOpLock(btwLockReq); }
  if (!proc.pid) {
    proc.on('error', () => {});
    await btwSideEnv.cleanup();
    return res.status(500).json({ error: 'claude CLI not found' });
  }
  // 同 /chat/title:stderr 是 pipe 但只读 stdout,必须排空,否则超 ~64KB 子进程挂死到超时。
  proc.stderr?.resume();

  // NDJSON 转发:首个 delta 到达才写流式头(之前失败仍可走 500 JSON);之后错误只能以
  // {error} 行传递。X-Accel-Buffering: no 防中间层攒块。
  let headersSent = false;
  const send = (obj) => {
    // 客户端断开到 close 杀进程的窄窗内,write 打到已销毁响应(偶发 ERR_STREAM_DESTROYED)。
    if (res.writableEnded || res.destroyed) return;
    if (!headersSent) {
      headersSent = true;
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
    }
    res.write(JSON.stringify(obj) + '\n');
  };
  let emitted = false;    // 已发过 delta
  let resultText = '';    // 兜底:无 partial(异常形态)时用 result 整段
  let resultErr = '';     // cli-stream-json-error-shape:API 错误 is_error=true、文案在 result
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    killSideChildAsync(proc);
    void btwSideEnv.cleanup();
    if (res.writableEnded || res.destroyed) return;
    if (btwRevoked || btwSideEnv.isRevoked()) {
      if (headersSent) {
        send({ error: ROUTE_REVOKED_ERROR_MESSAGE });
        res.end();
      } else {
        res.status(409).json({ ok: false, code: 'SESSION_PROVIDER_UNAVAILABLE', error: ROUTE_REVOKED_ERROR_MESSAGE });
      }
      return;
    }
    if (!emitted && resultText) { send({ delta: resultText }); emitted = true; }
    if (emitted) {
      // 流中途 API 错误(cli-stream-json-error-shape:is_error、文案在 result):已发过
      // delta 也要补发 {error} 行再收尾,否则错误被 {done} 吞掉,用户只见半截答案无提示。
      // 前端 handleLine 收到 {error} 抛出→catch 把错误文案缀在已渲染的半截输出之后(4138)。
      if (resultErr) send({ error: resultErr });
      send({ done: true });
    }
    // 文案不带「旁问失败」前缀,前端统一加(见 askSideQuestionNative 的注释)。
    else if (headersSent) send({ error: resultErr || '超时或模型无回答' });
    else return res.status(500).json({ error: resultErr || '超时或模型无回答' });
    res.end();
  };
  // 大会话 resume + 冷启动可能较慢,给 120s;超时若已有部分输出仍收尾返回已有部分。
  const timer = setTimeout(finish, 120000);
  let buf = '';
  proc.stdout.on('data', (c) => {
    buf += c.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'stream_event'
        && ev.event?.type === 'content_block_delta'
        && ev.event.delta?.type === 'text_delta'
        && ev.event.delta.text) {
        emitted = true;
        send({ delta: ev.event.delta.text });
      } else if (ev.type === 'result') {
        if (ev.is_error) resultErr = String(ev.result || '').trim();
        else if (typeof ev.result === 'string') resultText = ev.result.trim();
      }
    }
  });
  proc.on('close', finish);
  proc.on('error', finish);
  res.on('close', finish); // 客户端断开(关窗/刷新)→ 杀子进程,不留孤儿
});

// ── Context breakdown (#1) ────────────────────────────────────────────────
// Run the CLI's `/context` slash command against a FORKED copy of the session
// (--fork-session → new session id, original jsonl untouched) and parse the
// markdown table it emits. /context 不走主对话模型,但对每个分类(系统提示/工具/
// MCP/agents/memory/skills/messages)各打一次 count_tokens(免费但有网络往返,回退还
// 会真调 haiku) + CLI 冷启动,合计 5~30s —— 不是"纯本地",慢的根因在此。GUI 侧已
// 改为后台探测一次即缓存明细,弹层秒读缓存(AA1)。afterwards 删除 forked jsonl。
function parseTokNum(s) {
  s = String(s).trim().replace(/,/g, '');
  const m = s.match(/^([\d.]+)\s*([kKmM]?)/);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (/k/i.test(m[2])) n *= 1000;
  else if (/m/i.test(m[2])) n *= 1_000_000;
  return Math.round(n);
}

function parseContextMarkdown(md) {
  const out = { model: null, totalTokens: 0, windowTokens: 0, pct: 0, categories: [], mcpServers: [] };
  const mm = md.match(/\*\*Model:\*\*\s*(.+)/);
  if (mm) out.model = mm[1].trim();
  const tk = md.match(/\*\*Tokens:\*\*\s*([\d.,kKmM]+)\s*\/\s*([\d.,kKmM]+)\s*\((\d+)%\)/);
  if (tk) { out.totalTokens = parseTokNum(tk[1]); out.windowTokens = parseTokNum(tk[2]); out.pct = parseInt(tk[3], 10); }
  // Category table is everything before the "### MCP Tools" per-tool section.
  // BK-9:/context 在 ### MCP Tools 之后还有 ### Custom Agents / ### Memory Files /
  // ### Skills 等小节(行格式同为 `| 名称 | 来源 | tokens |`)。只取 MCP Tools 到下一个
  // ### 标题之间,否则后面那些小节的"来源"列(User/Built-in/CLAUDE.md 路径等)会被
  // 误聚合成 MCP 服务器(用户报"MCP 里冒出 User/CLAUDE.md")。
  const [catSection, mcpRest = ''] = md.split(/###\s*MCP Tools/i);
  const mcpSection = mcpRest.split(/\n###\s/)[0];
  for (const line of catSection.split('\n')) {
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*([\d.,kKmM]+)\s*\|\s*([\d.]+)%\s*\|/);
    if (!m) continue;
    const name = m[1].trim();
    if (/^category$/i.test(name) || /^-+$/.test(name)) continue;
    out.categories.push({ name, tokens: parseTokNum(m[2]), pct: parseFloat(m[3]) });
  }
  // Aggregate per-tool MCP rows into per-server totals.
  const byServer = {};
  for (const line of mcpSection.split('\n')) {
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([\d.,kKmM]+)\s*\|/);
    if (!m) continue;
    const tool = m[1].trim();
    const server = m[2].trim();
    if (/^tool$/i.test(tool) || /^-+$/.test(tool)) continue;
    byServer[server] = (byServer[server] || 0) + parseTokNum(m[3]);
  }
  out.mcpServers = Object.entries(byServer)
    .map(([server, tokens]) => ({ server, tokens }))
    .sort((a, b) => b.tokens - a.tokens);
  return out;
}

// r31:当前是否第三方 provider(settings.json env 带 ANTHROPIC_BASE_URL)。官方 OAuth
// 不走本地 proxy,count_tokens 不经代理层,快路补标只在第三方下才有意义(否则同一
// 模型名会被第三方记录误标)。
function isThirdPartyProvider() {
  try {
    return !!JSON.parse(readFileSync(pathJoin(homedir(), '.claude', 'settings.json'), 'utf8'))?.env?.ANTHROPIC_BASE_URL;
  } catch { return false; }
}

// r31:/context 快路补标 —— SDK getContextUsage() 不透传代理层自定义字段 estimated。
// 若会话是第三方 provider(thirdParty=true),按 usage.model 在时间窗内回查最近一次
// count_tokens 结果,命中且 estimated 就把标记补进 usage(再进 mapSdkContextUsage 透传
// 到前端);查不到 / 官方 session 原样返回、不打标(宁可不标也不错标)。
export function applyCountTokensEstimated(usage, thirdParty, providerFp = '') {
  if (!thirdParty || !usage || typeof usage !== 'object') return usage;
  const model = typeof usage.model === 'string' ? usage.model : '';
  if (!model) return usage;
  const outcome = latestCountTokensOutcome(model, { providerFp });
  if (outcome?.estimated) return { ...usage, estimated: true };
  return usage;
}

// 把 SDK getContextUsage() 的结构化返回映射成本端点历史(spawn+parse)口径的字段,
// 前端徽章/明细零改动即兼容。窗口取 maxTokens(实测 CLI 内部 maxTokens===rawMaxTokens,
// percentage=round(total/max*100),与 /context markdown 的"a / b (c%)"同口径);第三方
// provider 超窗时 pct 可 >100,照实返回不截断(前端有超窗提示)。isDeferred 分类(延迟
// 加载、不占 totalTokens)原样保留 —— SDK 给的 name 已带 "(deferred)" 后缀,两路显示一致。
export function mapSdkContextUsage(u) {
  const max = u.maxTokens || u.rawMaxTokens || 0;
  const byServer = {};
  for (const t of u.mcpTools || []) {
    const s = t.serverName || '(unknown)';
    byServer[s] = (byServer[s] || 0) + (t.tokens || 0);
  }
  return {
    source: 'sdk',
    sampledAt: new Date().toISOString(),
    model: u.model || null,
    totalTokens: u.totalTokens || 0,
    windowTokens: max,
    // r26-G3(契约 C-G3):usage 带 estimated 标记(估算回落由代理层打标,字段名逐字
    // 按契约 'estimated')时透传到响应顶层,前端据此标「(估算)」;精确路径(真 usage)
    // 不带此键,两态互斥。
    ...(u.estimated ? { estimated: true } : {}),
    pct: Math.round(u.percentage ?? (max ? (u.totalTokens / max) * 100 : 0)),
    // 实测 SDK 的 isDeferred 分类 name 自带 " (deferred)" 后缀,与 markdown 表同名,原样透传。
    categories: (u.categories || []).map((c) => ({
      name: c.name,
      tokens: c.tokens || 0,
      pct: max ? +(((c.tokens || 0) / max) * 100).toFixed(1) : 0,
    })),
    mcpServers: Object.entries(byServer)
      .map(([server, tokens]) => ({ server, tokens }))
      .sort((a, b) => b.tokens - a.tokens),
  };
}

const CONTEXT_SESSION_RE = /^[A-Za-z0-9._-]{1,128}$/;
// r26-G9:前置否定排掉纯点段('.'/'..'/'...')——原字符集允许 '.',防线只剩隐式约定。
// '.foo'/'foo.bar' 等合法目录名不受影响。
const CONTEXT_PROJECT_RE = /^(?!\.+$)[A-Za-z0-9._-]{1,4096}$/;

export function validateContextRequest(req) {
  const sessionId = typeof req.params?.sessionId === 'string' ? req.params.sessionId : '';
  if (!CONTEXT_SESSION_RE.test(sessionId)) return null;
  const values = {};
  for (const name of ['projectHash', 'cwd', 'model']) {
    const value = req.query?.[name];
    if (value === undefined) { values[name] = ''; continue; }
    if (typeof value !== 'string') return null;
    values[name] = value;
  }
  if (values.projectHash && !CONTEXT_PROJECT_RE.test(values.projectHash)) return null;
  if (values.cwd && (values.cwd.length > 4096 || !values.cwd.trim())) return null;
  if (values.model && !MODEL_ARG_RE.test(values.model)) return null;
  // r11-⑨:knownTokens(客户端已知的当前上下文规模)→ 快路超时预算自适应。可选参数:
  // 缺省不进返回对象(既有调用方 deepEqual 契约不变);非法(非纯数字/超长)整体拒绝。
  const kt = req.query?.knownTokens;
  if (kt !== undefined) {
    if (typeof kt !== 'string' || !/^\d{1,9}$/.test(kt)) return null;
    values.knownTokens = parseInt(kt, 10);
  }
  return { sessionId, ...values };
}

// 会话没有活进程时,从它的 jsonl 里取工作目录(第一条带 cwd 的记录)和模型(最后一条 assistant 的真模型名)。
// r148 P5:改成异步、流式逐行读。原来在请求路径上同步列目录 + readFileSync 整个文件再逐行解析 ——
// 几十 MB 的会话会把事件循环整段占住 0.1–0.5 秒,这期间所有会话的流式转发、别的接口全部停住。
// 取到的内容与原来逐项相同(同样的目录遍历顺序、同样的取值规则、坏行跳过、读不了返回 null)。
export async function readHistoricalContextMeta(sessionId) {
  const projectsDir = pathJoin(homedir(), '.claude', 'projects');
  let file = '';
  let projectHash = '';
  let dirs = [];
  try { dirs = await readdir(projectsDir); } catch {}
  for (const dir of dirs) {
    if (!CONTEXT_PROJECT_RE.test(dir)) continue;
    const candidate = pathJoin(projectsDir, dir, `${sessionId}.jsonl`);
    try { await access(candidate); file = candidate; projectHash = dir; break; } catch {}
  }
  if (!file) return null;
  let cwd = '';
  let model = null;
  const stream = createReadStream(file, { encoding: 'utf8' });
  // 只按 \n 切(r242,同 jsonl-parser 与命令行:记录里的 U+2028 / U+2029 不切行)。文件在探到之后被删 / 读失败
  // → forEachLineNL 拒绝 → 返回 null(它挂着 error 监听,不会变成未处理的 error 事件)。
  try {
    await forEachLineNL(stream, (line) => {
      if (!line.trim()) return;
      // 工作目录已经有了之后,只有 assistant 记录还可能改变结果;别的行不必解析(行里必有 "assistant" 字样才可能是)。
      if (cwd && !line.includes('"assistant"')) return;
      try {
        const record = JSON.parse(line);
        if (!cwd && typeof record?.cwd === 'string' && record.cwd) cwd = record.cwd;
        if (record?.type === 'assistant' && typeof record.message?.model === 'string'
          && record.message.model && !record.message.model.startsWith('<')) model = record.message.model;
      } catch {}
    });
  } catch {
    return null;
  }
  return { sessionId, projectHash, cwd, model };
}

async function trustedContextMeta(sessionId) {
  for (const slot of activeProcesses.values()) {
    if (slot.sessionId !== sessionId || slot.exitCode !== null || slot.closing) continue;
    const cwd = typeof slot.cwd === 'string' ? slot.cwd : '';
    // r26-B4:projectHash 由 canonicalCwd(slot.cwd) 派生而非原始字符串 —— CLI 落盘目录名
    // 按解析后的真实路径编码,slot.cwd 可能是 symlink 别名形态(mac /tmp、win 大小写),
    // 不归一则与客户端按真实路径算出的 projectHash 恒不等 → 永久 409。
    // r320:改为异步限时 canonicalCwdWithin,超时返回 ''(安全不可匹配,绝不阻塞主线程)。
    const resolvedCwd = cwd ? await canonicalCwdWithin(cwd) : { canonical: '' };
    const canonical = resolvedCwd.timedOut ? '' : (resolvedCwd.canonical || '');
    return {
      sessionId,
      // r219:目录名按命令行的换算(slot 上存的那份,超时时重算);仍超时为 '',按对不上处理。win32 照改前(canonicalCwd 编码)。
      projectHash: canonical ? ((await slotProjectDirName(slot)) ?? '') : '',
      cwd,
      canonicalCwd: canonical,
      model: slot.currentModel || slot.model || null,
      slot,
    };
  }
  return readHistoricalContextMeta(sessionId);
}

// ④判官必修-4:model 不参与 409 归属判定。正常场景就会不等——1M 会话 client 传
// `xxx[1m]` 而 jsonl 的 model 永远是裸 id(API 回包不带 [1m]);切模型后未发送;新会话
// meta.model 为 null——硬判等 = 徽章永久 409。model 只用于 spawn 回落的 --model 参数
// (信客户端,MODEL_ARG_RE/safeModelArg 白名单仍拦注入)。projectHash/cwd 归属校验保留。
export function contextHintsMatch(request, meta) {
  // r26-B4:cwd 双侧归一化比对(canonicalCwd,见 safe-path.js)——symlink 别名/尾斜杠/
  // win 大小写差异不再恒 409。归一化收敛不放宽:realpath 单射,不同目录归一后仍不等。
  const reqCwd = request.cwd ? canonicalCwd(request.cwd) : '';
  const metaCwd = meta.canonicalCwd || (meta.cwd ? canonicalCwd(meta.cwd) : '');
  // r31:projectHash 双侧同口径归一(都 toLowerCase)再判等。meta.projectHash 由
  // canonicalCwd(slot.cwd) 派生(win32 会小写化),而客户端 request.projectHash 来自磁盘
  // 真实目录名(Windows 大小写保留)—— 不归一在 Windows 上必不等 → /context 恒 409。
  // 目录名本就是路径编码,大小写不敏感比较是安全的;cwd 那条已是双侧 canonicalCwd,不重复归一。
  // r219:目录名比较走 safe-path 的 sameProjectDirName(唯一入口):macOS、Windows 同上不分大小写,Linux 区分大小写。
  return (!request.projectHash || sameProjectDirName(request.projectHash, meta.projectHash))
    && (!reqCwd || reqCwd === metaCwd);
}

// r320 (R217-3): contextHintsMatch 的异步限时版，供 GET /api/context/:sessionId 使用，避免慢盘阻塞事件循环。
export async function contextHintsMatchAsync(request, meta, { timeoutMs, realpathOf, platform } = {}) {
  if (request.projectHash && !sameProjectDirName(request.projectHash, meta.projectHash, platform)) {
    return false;
  }
  if (!String(request.cwd || '').trim()) return true;
  const cwdOpts = {
    ...(platform !== undefined ? { platform } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(realpathOf !== undefined ? { realpathOf } : {}),
  };
  const [reqRes, metaRes] = await Promise.all([
    canonicalCwdWithin(request.cwd, cwdOpts),
    meta.canonicalCwd
      ? Promise.resolve({ canonical: meta.canonicalCwd })
      : (meta.cwd ? canonicalCwdWithin(meta.cwd, cwdOpts) : Promise.resolve({ canonical: '' })),
  ]);
  if (reqRes.timedOut) return false;
  const reqCwd = reqRes.canonical || '';
  if (!reqCwd) return true;
  if (metaRes.timedOut) return false;
  return reqCwd === (metaRes.canonical || '');
}

export function validContextPayload(payload) {
  const label = (value) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 200;
  const nonNegative = (value) => Number.isFinite(value) && value >= 0;
  return payload && (payload.source === 'sdk' || payload.source === 'cli')
    && typeof payload.sampledAt === 'string' && Number.isFinite(Date.parse(payload.sampledAt))
    && (payload.model === null || (typeof payload.model === 'string' && payload.model.trim() && payload.model.length <= 256))
    && Number.isInteger(payload.totalTokens) && payload.totalTokens >= 0
    && Number.isInteger(payload.windowTokens) && payload.windowTokens > 0
    && nonNegative(payload.pct)
    && Array.isArray(payload.categories) && payload.categories.every((item) => item && label(item.name)
      && Number.isInteger(item.tokens) && item.tokens >= 0 && nonNegative(item.pct))
    && Array.isArray(payload.mcpServers) && payload.mcpServers.every((item) => item && label(item.server)
      && Number.isInteger(item.tokens) && item.tokens >= 0);
}

router.get('/context/:sessionId', async (req, res) => {
  const request = validateContextRequest(req);
  if (!request) return res.status(400).json({ ok: false, code: 'invalid-context-request', error: '上下文请求参数无效' });
  const meta = await trustedContextMeta(request.sessionId);
  if (!meta) return res.status(404).json({ ok: false, code: 'context-session-not-found', error: '找不到对应会话' });
  if (!(await contextHintsMatchAsync(request, meta))) {
    return res.status(409).json({ ok: false, code: 'context-session-mismatch', error: '上下文请求与会话不匹配' });
  }
  const { sessionId } = request;
  const { projectHash, cwd } = meta;
  // r243(审计后定案第 1 条):Windows 网络共享形态的工作目录在下面的 stat 与起命令行之前拒绝(两者都会连到路径里的主机),
  // 响应与 /api/chat 相同。上面两处 canonicalCwd 遇这种形态只按字面归一、不碰盘。
  if (isWindowsNetworkPath(cwd)) return res.status(400).json({ ok: false, code: 'CHAT_INVALID_CWD', error: PATH_GATE_MESSAGES.network });
  // r249a:工作区未信任 → 不起进程、不借会话进程,回 available:false。工作目录不存在或不是目录的不在这里判,留给下面慢路径
  // 原有的 400 context-cwd-invalid(只 stat 目录,不读会话文件)。
  // r320:慢盘超时必须在此 fail-closed 返 400,防止跳过 isWorkspaceTrusted 门禁后误入 meta.slot 快路返回 200。
  const cwdStat = await statWithin(cwd);
  if (cwdStat.timedOut) {
    return res.status(400).json({ ok: false, code: 'context-cwd-invalid', error: '会话工作目录无效' });
  }
  const cwdIsDir = Boolean(cwdStat.stat?.isDirectory());
  if (cwdIsDir && !(await isWorkspaceTrusted(cwd))) return res.json({ available: false, reason: 'WORKSPACE_NOT_TRUSTED' });

  // 快路(#26 常驻进程红利):目标会话的保活进程还在(流式中或 idle)→ 直调 SDK 控制
  // 请求 getContextUsage(),毫秒返回、不 fork、不留 jsonl、不碰 TCC。
  // r11-⑨ 两段式:快路超时预算按会话规模自适应(基础 8s,每 100k 已知 tokens +2s,
  // 上限 30s —— contextTimeoutBudget);快路超时/失败**不再直接 5xx**,一律回落下面的
  // spawn 慢路径(async 等待,前端保持"计算中…"),只有慢路径也失败才报错(错误码分类:
  // 超时=context-cli-timeout / 接口不可用=context-cli-unavailable / 输出无效=
  // context-output-invalid)。进程不在(draft/首轮前/已回收/旧会话)照旧直接走慢路径。
  let fastContextSlot = meta.slot || null;
  // r376 (M5): /context 快路复用存活槽位前核验绑定与存储/密钥完好；损坏/失效直接返 409，陈旧槽位立即关闭并走慢路径重建
  if (fastContextSlot) {
    try {
      const chk = await verifyLiveSlotProviderBinding(sessionId, fastContextSlot);
      if (!chk.matched) fastContextSlot = null;
    } catch (err) {
      if (isSessionProviderError(err)) {
        return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
      }
      return res.status(500).json({ ok: false, code: 'context-cli-unavailable', error: '校验上下文服务商绑定失败' });
    }
  }
  for (const slot of fastContextSlot ? [fastContextSlot] : []) {
    if (typeof slot.query?.getContextUsage !== 'function') continue;
    try {
      const timeoutError = new Error('context-sdk-timeout');
      const budgetMs = contextTimeoutBudget(request.knownTokens);
      const usage = await Promise.race([
        slot.query.getContextUsage(),
        new Promise((_, reject) => setTimeout(() => reject(timeoutError), budgetMs)),
      ]);
      if (usage?.totalTokens > 0 && (usage?.maxTokens > 0 || usage?.rawMaxTokens > 0)) {
        // r31:第三方 provider 的 count_tokens 估算标记由代理层写入共享结果表,SDK
        // getContextUsage() 不透传自定义字段 → 快路按 model 回查,命中且 estimated 就
        // 补进 usage 再映射;官方/查不到不打标(宁可不标也不错标)。
        const slotThirdParty = slot.providerMode === 'session'
          ? slot.thirdPartyProvider === true
          : isThirdPartyProvider();
        const slotFp = slot.providerMode === 'session' ? (slot.providerFp || '') : '';
        const patched = applyCountTokensEstimated(usage, slotThirdParty, slotFp);
        const payload = mapSdkContextUsage(patched);
        if (validContextPayload(payload)) return res.json(payload);
        // 映射异常 → 不报错,回落慢路径重算。
      }
    } catch {
      // 快路超时/直调失败 → 静默回落慢路径(两段式;此前这里直接 504 是第三方
      // "精确计算必超时"的用户可见形态)。
    }
  }
  const slowCwdStat = (cwdIsDir && meta.slot) ? await statWithin(cwd) : cwdStat;
  if (slowCwdStat.timedOut || !slowCwdStat.stat?.isDirectory()) {
    return res.status(400).json({ ok: false, code: 'context-cwd-invalid', error: '会话工作目录无效' });
  }

  const args = [
    '-p', '/context',
    '--output-format', 'stream-json',
    '--verbose',
    '--resume', sessionId,
    '--fork-session',
    // 不落盘:/context 只是读当前上下文,fork 副本不该留在磁盘(否则也会冒出空白会话)。
    '--no-session-persistence',
  ];
  // ④model 信客户端(旧行为):client 传的是会话当前模型(含 [1m] 时窗口才算得对),
  // meta.model(jsonl 裸 id)只在客户端没传时兜底。safeModelArg 白名单不变。
  const model = safeModelArg(request.model || meta.model);
  if (model) args.push('--model', model);
  // r249b / r376: 慢路径上下文统计接入单会话隔离路由与不可中断旁路锁
  let ctxSideEnv;
  let proc;
  let ctxRevoked = false;
  try {
    ctxSideEnv = await prepareIsolatedSideTaskEnv({
      sessionId,
      model: model || null,
      kind: 'context',
      onRevoked: () => {
        ctxRevoked = true;
        killSideChildAsync(proc);
      },
    });
  } catch (err) {
    if (isSessionProviderError(err)) {
      return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
    }
    return res.status(500).json({ ok: false, code: 'context-cli-unavailable', error: '无法启动上下文计算' });
  }
  const { off: mcpjsonOff, noMcp: mcpjsonNoMcp } = await mcpjsonLaunch(cwd);
  if (mcpjsonOff.length) {
    if (ctxSideEnv.envOverlay) {
      // 合并进单会话隔离临时设置文件，避免传两个 --settings
      const merged = composeSessionSettingsLayer({
        mcpjsonLayer: { disabledMcpjsonServers: mcpjsonOff },
        providerEnvOverlay: ctxSideEnv.envOverlay,
      });
      try {
        const mergedFile = await writePrivateTmpSettingsFile(merged);
        ctxSideEnv.replaceTmpFile(mergedFile);
        ctxSideEnv.extraArgs = ['--settings', mergedFile];
      } catch {
        await ctxSideEnv.cleanup();
        return res.json({ available: false, reason: 'SETTINGS_WRITE_FAILED' });
      }
    } else {
      args.push('--settings', JSON.stringify({ disabledMcpjsonServers: mcpjsonOff }));
    }
  }
  if (ctxSideEnv.extraArgs.length) args.push(...ctxSideEnv.extraArgs);
  if (mcpjsonNoMcp) args.push('--mcp-config', '{"mcpServers":{}}', '--strict-mcp-config'); // 名单读不全:不起任何 MCP 服务器
  if (ctxRevoked || ctxSideEnv.isRevoked()) {
    await ctxSideEnv.cleanup();
    return res.status(409).json({ ok: false, code: 'SESSION_PROVIDER_UNAVAILABLE', error: ROUTE_REVOKED_ERROR_MESSAGE });
  }
  try {
    // r376: 慢路径子进程隔离路由仅经 0o600 私有 --settings 文件传递，childEnv 零 /p/<capToken> 与 reqSecret
    const ctxChildEnv = cleanChildEnv({ workspaceCwd: cwd });
    proc = claudeSpawn(args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: ctxChildEnv, shell: false });
  } catch (e) {
    await ctxSideEnv.cleanup();
    // r249b(接口 3.3):带拦截名单的临时设置文件写不出(Windows 经 cmd.exe 时由 claudeSpawn 落盘)→ 命令行没起,按拿不到回
    if (e?.code === 'CLI_SETTINGS_WRITE_FAILED') return res.json({ available: false, reason: 'SETTINGS_WRITE_FAILED' });
    return res.status(500).json({ ok: false, code: 'context-cli-unavailable', error: '无法启动上下文计算' });
  }
  if (!proc.pid) {
    proc.on('error', () => {});
    await ctxSideEnv.cleanup();
    return res.status(500).json({ ok: false, code: 'context-cli-unavailable', error: '无法启动上下文计算' });
  }
  // 同 /chat/title:stderr 是 pipe 但只读 stdout,必须排空,否则 stderr 超 ~64KB 子进程挂死到超时。
  proc.stderr?.resume();

  let out = '';
  let forkedSid = null;
  let done = false;
  const cleanupFork = () => {
    if (forkedSid && projectHash && forkedSid !== sessionId) {
      try { unlinkSync(pathJoin(homedir(), '.claude', 'projects', projectHash, `${forkedSid}.jsonl`)); } catch {}
    }
  };
  const finish = (payload, code = 200) => {
    if (done) return; done = true;
    clearTimeout(timer);
    killSideChildAsync(proc);
    cleanupFork();
    void ctxSideEnv.cleanup();
    if (!res.headersSent) {
      if (ctxRevoked || ctxSideEnv.isRevoked()) {
        res.status(409).json({ ok: false, code: 'SESSION_PROVIDER_UNAVAILABLE', error: ROUTE_REVOKED_ERROR_MESSAGE });
      } else {
        res.status(code).json(payload);
      }
    }
  };
  const timer = setTimeout(() => finish({ ok: false, code: 'context-cli-timeout', error: '精确上下文计算超时，请稍后重试' }, 504), 30000);
  const abandon = () => {
    if (done || res.writableEnded) return;
    done = true;
    clearTimeout(timer);
    killSideChildAsync(proc);
    cleanupFork();
    void ctxSideEnv.cleanup();
  };
  req.on('aborted', abandon);
  res.on('close', abandon);

  proc.stdout.on('data', (c) => {
    out += c.toString();
    if (!forkedSid) {
      for (const ln of out.split('\n')) {
        if (!ln.trim()) continue;
        try { const o = JSON.parse(ln); if (o.type === 'system' && o.subtype === 'init' && o.session_id) { forkedSid = o.session_id; break; } } catch {}
      }
    }
  });
  proc.on('close', () => {
    let md = '';
    for (const ln of out.split('\n')) {
      if (!ln.trim()) continue;
      try {
        const o = JSON.parse(ln);
        if (o.type === 'result' && typeof o.result === 'string' && o.result.includes('Context Usage')) md = o.result;
      } catch {}
    }
    if (!md) return finish({ ok: false, code: 'context-output-invalid', error: '未获得有效的上下文统计' }, 502);
    const payload = { source: 'cli', sampledAt: new Date().toISOString(), ...parseContextMarkdown(md) };
    if (!validContextPayload(payload)) {
      return finish({ ok: false, code: 'context-output-invalid', error: '未获得有效的上下文统计' }, 502);
    }
    finish(payload);
  });
  proc.on('error', () => finish({ ok: false, code: 'context-cli-unavailable', error: '无法启动上下文计算' }, 500));
});

export default router;
