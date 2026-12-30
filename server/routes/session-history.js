// R25:历史变换的合同入口(dry-run 预览 → 提交)。
//
// 【合同要点】所有实际提交都是 POST + 业务参数 + `dryRun:false,baseVersion,previewToken`;
// dryRun 缺省或非布尔一律 400(**绝不"字段缺失就直接改历史"**,旧实现正是这样把用户会话
// 裁掉的)。预览零改写、不停止任务;提交先写完整备份再原子替换,失败不写会话。
// 错误统一 {ok:false,code,error},code 稳定、error 可读且不含调用堆栈/正文。
//
// 【为什么单独一个模块】原来 trim/strip-thinking/repair 各写一套读盘+改写,判据(运行中?
// 版本变了?)各不相同。这里收敛成一台引擎:参数校验 → 定位/改写(纯计算) → 预览令牌 →
// 提交(备份+双闸+原子替换)。单测直接 import 纯函数。
import { Router } from 'express';
import { readFile, writeFile, stat, unlink, chmod } from 'fs/promises';
import { join, basename, dirname } from 'path';
import { randomUUID, randomBytes, createHash } from 'crypto';
import { mkdirSync, rmSync, existsSync } from 'fs';
import { homedir } from 'os';
import { ownDir } from '../utils/own-empty-dir.js';
import { revealInFileManager } from '../utils/reveal-path.js';
import { isLocalReq, requestHostname } from '../services/auth.js';
import { findSessionFile, getSessionMessages as readHistoryView, readCurrentBranch, liveRewindPointOf, isSessionIdShape, cwdFromHead, sdkReadDirFor } from '../services/session-reader.js';
import { resolveProjectDirName, sameProjectDirName, isWindowsNetworkPath } from '../utils/safe-path.js';
import { withSessionOp } from '../services/session-op-lock.js';
import { repairOfficialCompat } from '../utils/session-repair.js';
import { markSessionBusy, cleanupAfterHistoryOp, discardPartialBackup } from '../services/history-backup-retention.js';
import {
  isGiven, isRefId, isMessageWithdrawn, markMessageWithdrawn,
  PREV_PROMPT_UUID_FORMAT_ERROR, PREV_PROMPT_UUID_WITH_TIMESTAMP_ERROR,
} from '../utils/message-anchor.js';
import {
  planNativeRewind, classifyRewindFailure, sdkDirOf, isBeforeLastSegment, leafUuidOf, sdkReadFailureOf, branchHasPrompt, isRewindPointLive, normUuid, isPromptLine, isDroppedHostRecord,
} from '../utils/session-branch.js';
import {
  rewindPointPath, readRewindPoint, isRewindPointWellFormed, writeRewindPoint, deleteRewindPoint, REWIND_PENDING_CODE, REWIND_PENDING_ERROR,
} from '../services/rewind-points.js';
import { createProbeGate, PROBE_RUNNING_MAX } from '../services/rewind-probe.js';
import { cancelSessionPredict } from '../services/input-predict.js';
import { workspaceTrustGate } from '../services/workspace-trust.js';
import { handoffStateOf, handoffVerdictOf, withdrawUuids, pendingHandoffs } from '../services/handoff-ledger.js';
import {
  claudeSpawn, cleanChildEnv, safeModelArg, closePersistentForSession, getActiveChatProcesses, rewindProbeLaunch,
  prepareIsolatedSideTaskEnv,
} from './chat.js';
import { isSessionProviderError } from '../services/session-providers.js';
import { ROUTE_REVOKED_ERROR_MESSAGE } from '../services/proxy-route-registry.js';
import { killTreeByPidAsync } from '../utils/process-tree.js';
import {
  safeId, sessionFile, projectsRoot, writeJsonlAtomic,
  broadcastSessionFileChange, compactSegmentJsonl,
  renderSegmentTranscript, repairSessionFileGuarded,
} from './sessions.js';

const router = Router();

// ── 错误信封与身份 ─────────────────────────────────────────────────────────
// 合同「公共规则、身份与错误」:本节新增/修改的 JSON 失败一律 {ok:false,code,error}。
// 兼容保留旧字段时也必须在同一 body 里带这三个(旧前端读 error,新前端读 code)。
function fail(res, status, code, error, detail, trust) {
  return res.status(status).json({ ok: false, code, error, ...(detail !== undefined ? { detail } : {}), ...(trust ? { trust } : {}) });
}

const SESSION_INVALID_INPUT = 'SESSION_INVALID_INPUT';
const SESSION_NOT_FOUND = 'SESSION_NOT_FOUND';
const SESSION_RUNNING = 'SESSION_RUNNING';
const SESSION_CHANGED = 'SESSION_CHANGED';
const SESSION_MESSAGE_STARTED_UNPERSISTED = 'SESSION_MESSAGE_STARTED_UNPERSISTED';
const SESSION_OPERATION_CONFLICT = 'SESSION_OPERATION_CONFLICT';
const SESSION_PREVIEW_EXPIRED = 'SESSION_PREVIEW_EXPIRED';
const SESSION_PREVIEW_BUSY = 'SESSION_PREVIEW_BUSY';
const SESSION_BACKUP_FAILED = 'SESSION_BACKUP_FAILED';
const SESSION_OPERATION_TIMEOUT = 'SESSION_OPERATION_TIMEOUT';

// 「主体」:本地请求(回环)与每个远端来源各算一个。备份/预览都按主体隔离,
// 越权读别人的备份引用 → 403(不是 404:对象存在但无权)。
function principalOf(req) {
  if (isLocalReq(req)) return 'local';
  return `remote:${requestHostname(req) || 'unknown'}`;
}

// ── 版本标识 ───────────────────────────────────────────────────────────────
// baseVersion/resultVersion = 内容哈希 + 字节数。不含正文、不可反推内容,任何写入都会变,
// 跨进程可比 —— 正好用来做"提交点再验一次版本"与"旧预览不得再执行"。
export function versionOf(text) {
  const h = createHash('sha256').update(String(text), 'utf8').digest('hex');
  return `v1-${h.slice(0, 16)}-${Buffer.byteLength(String(text), 'utf8')}`;
}

// 文件按行重组的规范形态(与 writeJsonlAtomic 的收尾一致):版本比较不受尾行换行影响。
function normalized(text) {
  const s = String(text ?? '');
  return s.length && !s.endsWith('\n') ? `${s}\n` : s;
}

// 会话"正在跑回合"的判据。
// 【为什么不是"slot 非 idle 就算"】实测(隔离实例,2026-09-11):slot 在【回合已收尾但状态
// 未回收】与【CLI 冷启动/上游重试】两种情况下都会长时间停在非 idle 上 —— 把它当"运行中"
// 会让一个其实没在干活的会话被历史操作拒之门外(套件里 [CLI] 夹具会话正是这一种:POST 建完
// 会话后回合仍在重试,旧判据一律 409)。
// 【正确判据】"回合"在本合同里的身份是 canonical turn(clientTurnId 起的那个回合,见会话流
// 一节):该 slot 绑定了未结算的 turnRecord 才是"有回合在跑"。GUI 发送恒带 clientTurnId,
// 所以用户真实回合照样拦住;而检测/脚本那种不带 clientTurnId 的裸 POST 不构成 canonical turn,
// 不阻塞历史操作。进程已退出或回合已结算都不算运行中。
export function isSessionRunning(sessionId) {
  return getActiveChatProcesses().some(
    (p) => p.sessionId === sessionId && p.exitCode === null && !p.idle && p.turnRunning,
  );
}

// ── 预览存储 ───────────────────────────────────────────────────────────────
// 预览最多保留 5 分钟、每桶最多 64 项;提交完成后条目留到到期(同进程重放要回原结果)。
// 桶 = 主体+会话+操作+锚点形态:同一会话上用不同定位方式(按 uuid / 按时间戳)的预览
// 各自独立计额,互不挤占 —— 容量是内存保护,不是"用户只能攒 64 条预览"的产品限制。
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const PREVIEW_CAP = 64;
const previewQuotaFailure = () => ({ ok: false, status: 503, code: SESSION_PREVIEW_BUSY, error: `待提交预览已达上限(${PREVIEW_CAP}),请先提交或等待预览过期` });
const previews = new Map(); // token -> entry

function bucketOf(entry) {
  return `${entry.principal}\x00${entry.projectHash}\x00${entry.sid}\x00${entry.op}\x00${entry.anchorKind}`;
}

function gcPreviews(now) {
  for (const [token, entry] of previews) {
    if (entry.expiresAt <= now) previews.delete(token);
  }
}

export function previewBucketCount(key, now = Date.now()) {
  let n = 0;
  for (const entry of previews.values()) {
    if (entry.expiresAt > now && bucketOf(entry) === key) n += 1;
  }
  return n;
}

// ── 各操作的纯计算(读入原文 → 输出新内容与报告)────────────────────────────
// 返回 {ok:false,status,code,error} 或
//      {ok:true, changed, report, affectedRange, compatibility, requiresNewSession, newContent, extra?}
//
// compatibility 是保留字段:五个操作都返回 'compatible',已不表达任何判定,调用方不要据此分支
// (以后整理接口时删除)。保留段里没有结果的工具调用 —— 记录里本来就有的,或这次截断把调用和
// 结果拆开的 —— 不拒绝,也不删改、不补写结果,续接时由命令行自行处理:2026-11-26 用命令行
// 2.1.331 实测,落在末尾的调用由命令行补一条标为出错的结果,落在中间的整次丢掉,续接都不报错。
// 若将来某个操作确实无法保证改写后的历史还能继续发送,需要在提交处重新设闸,并同步前端的失败原因文案。

function parseJsonl(text) {
  return String(text || '').split('\n').map((line) => {
    if (!line.trim()) return null;
    try { return JSON.parse(line); } catch { return null; }
  });
}

// 提交时"关闭常驻空闲进程"会写盘(CLI 落收尾记录)。判定这次漂移能不能算我们自己的:
// 必须同时满足 ①确实关了本会话的常驻空闲进程 ②新内容是旧内容的纯追加(收尾记录只追加、
// 不改写既有行)。只满足一半就照旧 SESSION_CHANGED —— 第三方新写入绝不能被当成这次提交的
// 一部分吞掉(那是丢用户消息)。纯函数,单测直接钉。
export function closeWriteAbsorbable({ prevRaw, freshRaw, idleSlotsClosed } = {}) {
  if (!idleSlotsClosed) return false;
  if (typeof prevRaw !== 'string' || typeof freshRaw !== 'string') return false;
  return freshRaw.length >= prevRaw.length && freshRaw.startsWith(prevRaw);
}

// ── trim、trim-before-tool:命令行原生回退(r217,接口 3.0.3–3.0.6、3.1)──────────────────────────
// 回退不再改写会话记录:按当前分支(开发包 getSessionMessages)求回退点,交给命令行校验(校验进程),通过后记一个
// 「待生效回退点」;下一次发送带 resumeSessionAt 续接,新分支由命令行写下。这两个操作的预览与提交走
// createRewindPreview / runRewindSubmitLocked,不经 applyHistoryOp、不写备份、不写会话文件(源码守卫见 check-r217-history)。
const SEEN_UUIDS_MAX = 500;
const SEEN_UUIDS_FORMAT_ERROR = 'seenUuids 必须是 1 到 500 个编号的数组,每个是 1 到 128 位字母、数字、_ 或 -';
const PROBE_FORMAT_ERROR = 'probe 必须是布尔值';
// 中止后命令行约 0.2 秒内还可能追加无编号记录(RESEARCH 9.3);经过中止的进程,收尾满 10 秒才认「这条没写下」。
const ABORTED_SLOT_SETTLE_MS = 10_000;
const NUMBERED_TYPES = new Set(['user', 'assistant', 'system', 'attachment', 'progress']);
const runningFailure = () => ({ ok: false, status: 409, code: SESSION_RUNNING, error: '该会话有回合正在运行,请先停止再做历史操作' });
const changedLiveFailure = () => ({ ok: false, status: 409, code: SESSION_CHANGED, error: '会话刚有新活动,请重新预览再提交' });
// 接口 3.1.4 末行(没有可分类的拒绝信息);classifyRewindFailure 对空输入给的就是这一条。
const unconfirmedFailure = () => ({ ok: false, ...classifyRewindFailure({}) });

// 接口 3.1.1 新增的两项(排在 prevPromptUuid 两项之后)。seenUuids 进 params(提交按 JSON 文本与预览逐项比对);
// probe 不进 params(只管预览起不起校验进程,提交里忽略)。
function parseRewindExtras(body, params) {
  const { seenUuids, probe } = body;
  if (isGiven(seenUuids) && !(Array.isArray(seenUuids) && seenUuids.length >= 1 && seenUuids.length <= SEEN_UUIDS_MAX && seenUuids.every(isRefId))) {
    return { ok: false, error: SEEN_UUIDS_FORMAT_ERROR };
  }
  if (isGiven(probe) && typeof probe !== 'boolean') return { ok: false, error: PROBE_FORMAT_ERROR };
  return { ok: true, params: isGiven(seenUuids) ? { ...params, seenUuids: [...seenUuids] } : params, probe: probe === true };
}

const anchorOf = (params) => (params.uuid ? { uuid: params.uuid }
  : params.toolUseId ? { toolUseId: params.toolUseId } : { fromTimestamp: params.fromTimestamp });

// 开发包读不到当前分支时用:锚点是否出现在会话记录里(在 → 不猜、回未确认;不在 → 照旧「本来就不在」或找不到)。
function anchorInRecords(records, anchor) {
  if (anchor.uuid) {
    const want = normUuid(anchor.uuid);
    if (!want) return false;
    return records.some((r) => r && (
      normUuid(r.uuid) === want
      || (r.type === 'attachment' && r.attachment?.type === 'queued_command' && normUuid(r.attachment.source_uuid) === want)
      || (Array.isArray(r.mergedSendUuids) && r.mergedSendUuids.some((u) => normUuid(u) === want))
      || (Array.isArray(r.droppedPromptUuids) && r.droppedPromptUuids.some((u) => normUuid(u) === want))
    ));
  }
  if (anchor.toolUseId) {
    return records.some((r) => r?.type === 'assistant' && Array.isArray(r.message?.content)
      && r.message.content.some((b) => b?.type === 'tool_use' && b.id === anchor.toolUseId));
  }
  const from = Date.parse(anchor.fromTimestamp);
  return records.some((r) => r?.type === 'user' && Date.parse(r.timestamp) >= from);
}

/**
 * 读会话文件并按接口 3.0.3、3.0.4 求回退计划(预览与提交第 2、3 步共用)。
 * → { ok:false, status, code, error } 或 { ok:true, plan, buf(原字节,文件不存在时 null), raw, records, sdkMessages, requiresNewSession }。
 */
async function planRewind({ sid, projectHash, params }) {
  const anchor = anchorOf(params);
  const filePath = sessionFile(projectHash, sid);
  let buf = null;
  try { buf = await readFile(filePath); } catch { buf = null; }
  if (!buf) {
    // 会话文件读不到:请求编号在交付账本里属于本会话、或已登记撤回 → 按「本来就不在」继续(接口 3.1.2)
    const rawU = typeof anchor.uuid === 'string' ? anchor.uuid.trim() : '';
    const st = rawU ? handoffStateOf(rawU) : null;
    const withdrawn = rawU ? (isMessageWithdrawn(rawU) || isMessageWithdrawn(rawU.toLowerCase())) : false;
    if (!st || !((st.known && st.sessionId === sid) || withdrawn)) {
      return { ok: false, status: 404, code: SESSION_NOT_FOUND, error: '会话不存在' };
    }
  }
  const raw = buf ? buf.toString('utf-8') : '';
  const records = buf ? parseJsonl(raw) : [];
  let sdkMessages = buf ? await readCurrentBranch(sid, records, filePath) : null;
  if (sdkMessages && sdkReadFailureOf(records, sdkMessages)) sdkMessages = null;
  if (!sdkMessages && buf && anchorInRecords(records, anchor)) return unconfirmedFailure();
  let plan = planNativeRewind({ records, sdkMessages, params: anchor });
  // 页面可见性(接口 3.0.4 末条):M 取与读历史同一读取(含当前分支筛选、不分页);只在给了 seenUuids、且不是 absent 时读
  if (plan.ok && params.seenUuids && plan.kind !== 'absent') {
    const view = await readHistoryView(sid, projectHash);
    const displayed = Array.isArray(view?.messages) ? view.messages : [];
    plan = planNativeRewind({ records, sdkMessages, params: anchor, displayed, seenUuids: params.seenUuids });
  }
  if (!plan.ok) return { ok: false, status: plan.status, code: plan.code, error: plan.error };
  const requiresNewSession = plan.kind === 'first' || (plan.kind === 'absent' && !branchHasPrompt(records, sdkMessages));
  return { ok: true, plan, buf, raw, records, sdkMessages, requiresNewSession, filePath };
}

// 校验进程限流(r217 安全审计;规则见 rewind-probe.js 的 createProbeGate):预览与提交共用一个闸门,全局同时在跑的校验进程
// 最多 PROBE_RUNNING_MAX 个(只在 rewind-probe.js 定义);合并键 = 会话、回退点、要丢弃的提问、会话文件内容的版本。没有名额时预览立即回 503;提交排队等名额,最多等
// PROBE_SLOT_WAIT_MS(单次校验最长约 26 秒),到点仍没有同样回 503。
const PROBE_SLOT_WAIT_MS = 30_000;
const probeGate = createProbeGate({ max: PROBE_RUNNING_MAX });
const probeBusyFailure = () => ({ ok: false, status: 503, code: SESSION_PREVIEW_BUSY, error: '同时在核对的回退太多,请稍后再试' });

const PROBE_CWD_CANDIDATES_MAX = 16;

// r267(R228-6):校验进程的工作目录选择。不再盲取最后一条 cwd(sdkDirOf,模型中途 cd 进临时目录或已删 worktree
// 时会失配或失效):优先验 cwdFromHead(存在且为目录、非 Windows 网络路径、且能换算出当前会话所在 projectHash),
// 不成再验 sdkReadDirFor 与记录中的去重候选 cwd,仍无则回落 sdkDirOf(兼容无文件/旧行为)。
export async function selectProbeCwd(records, filePath) {
  const list = Array.isArray(records) ? records : [];
  if (typeof filePath !== 'string' || !filePath) return sdkDirOf(list);
  const projectHash = basename(dirname(filePath));
  if (!projectHash) return sdkDirOf(list);
  const projectsDir = dirname(dirname(filePath));
  const checked = new Set();
  const usable = async (dir) => {
    if (typeof dir !== 'string' || !dir || checked.has(dir)) return false;
    checked.add(dir);
    if (isWindowsNetworkPath(dir)) return false;
    let st;
    try { st = await stat(dir); } catch { return false; }
    if (!st.isDirectory()) return false;
    const resolved = await resolveProjectDirName(dir, { projectsDir }).catch(() => null);
    return !!resolved && !resolved.timedOut && sameProjectDirName(resolved.name, projectHash);
  };
  const head = cwdFromHead(list);
  if (head && await usable(head)) return head;
  const sdkDir = await sdkReadDirFor(list, filePath);
  if (sdkDir && await usable(sdkDir)) return sdkDir;
  let tried = 0;
  for (let i = list.length - 1; i >= 0 && tried < PROBE_CWD_CANDIDATES_MAX; i--) {
    const cwd = list[i]?.cwd;
    if (typeof cwd !== 'string' || !cwd || checked.has(cwd)) continue;
    tried += 1;
    if (await usable(cwd)) return cwd;
  }
  return sdkDirOf(list);
}

// 起校验进程(接口 3.0.5),经上面的闸门:接受返回 null;拒绝返回按 3.1.4 分类的失败(命令行拒绝那一类带 detail);没有名额回 503。
// version = 会话文件内容的版本(合并键的一部分);signal = 预览请求的连接断开(合并后还有别的请求在等时不中止进程);
// waitMs = 没有名额时排队等多久(提交用,预览不等)。
async function probeRewind(sid, state, plan, { version, signal = null, waitMs = 0 } = {}) {
  const { records } = state;
  // r249a:校验进程以会话工作目录起命令行(续接按目录找会话记录,需要这个工作区);工作区未信任时不起,回 403。
  // 已信任时这一步顺带把判定写进缓存,起进程的同步检查(launch-gate.js)随之放行。
  const probeCwd = await selectProbeCwd(records, state.filePath);
  if (probeCwd) {
    const deny = await workspaceTrustGate(probeCwd);
    if (deny) return { ok: false, status: deny.status, code: deny.body.code, error: deny.body.error, trust: deny.body.trust };
  }
  const { env, claudePath } = rewindProbeLaunch(probeCwd);
  const key = JSON.stringify([sid, plan.forkAtUuid, plan.dropsTurnUuid ?? null, version]);
  let out;
  try {
    out = await probeGate.probe(key, {
      sessionId: sid, cwd: probeCwd, env, claudePath, forkAtUuid: plan.forkAtUuid, dropsTurnUuid: plan.dropsTurnUuid,
    }, { signal, waitMs });
  } catch {
    return unconfirmedFailure();
  }
  if (out.busy) return probeBusyFailure();
  if (out.detached) return unconfirmedFailure(); // 预览请求已断开,这个结论没人看得到
  if (out.accepted) return null;
  const verdict = classifyRewindFailure({
    resultErrors: out.resultErrors, errorText: out.errorText, stderrTail: out.stderrTail,
    forkAtBeforeLastSegment: isBeforeLastSegment(records, plan.forkAtUuid),
  });
  if (verdict.code === 'SESSION_REWIND_MISMATCH') {
    console.warn(`[history-op] rewind-mismatch sid=${String(sid).slice(0, 8).replace(/[^A-Za-z0-9_-]/g, '?')}`);
  }
  return { ok: false, ...verdict };
}

function rewindReport(op, params, plan, probed) {
  const anchor = op === 'trim-before-tool' ? { kind: 'toolUse', toolUseId: params.toolUseId }
    : params.uuid ? { kind: 'uuid', uuid: params.uuid } : { kind: 'timestamp', fromTimestamp: params.fromTimestamp };
  return {
    op, anchor, mode: 'native', target: plan.kind, ...(plan.kind === 'absent' ? { absent: true } : {}),
    targetUuid: plan.targetUuid, forkAtUuid: plan.forkAtUuid ?? null, dropsTurnUuid: plan.dropsTurnUuid,
    validated: plan.validated, droppedEntries: plan.droppedEntries, probed,
  };
}

// 「本来就不在」的提交(接口 3.1.3 第 4 步):按交付账本判,不查回合在跑、不关进程、不起校验进程。
// 账本没有这条(a)→ withdrawUuids 在它的同步段里登记撤回;撤回成功(b)→ 登记;已开始(c)→ 409 SESSION_MESSAGE_STARTED_UNPERSISTED;
// 无终态且进程还活着(d)→ 原生撤回并等终态;无终态且进程已收尾(e)→ 没经过中止、或中止已满 10 秒才登记。
// 从读账本到登记之间没有 await:发送接口的推入点也在同步段里先查登记,两边在同一个事件循环里互斥。
async function settleAbsent(sid, uuid) {
  const raw = typeof uuid === 'string' ? uuid.trim() : '';
  const low = raw.toLowerCase();
  const st = handoffStateOf(raw);
  if (st.known && st.sessionId === sid && !handoffVerdictOf(raw) && !st.slotAlive) {
    const quiet = st.endedAt !== null && (!st.endedByAbort || Date.now() - st.endedAt >= ABORTED_SLOT_SETTLE_MS);
    if (!quiet) return unconfirmedFailure();
    if (!markMessageWithdrawn(raw) && low !== raw) markMessageWithdrawn(low);
    return { ok: true };
  }
  const out = await withdrawUuids(sid, [raw]);
  if (out.beforeHandoff.length || out.cancelled.length) return { ok: true };
  if (out.started.length) {
    return {
      ok: false,
      status: 409,
      code: SESSION_MESSAGE_STARTED_UNPERSISTED,
      error: '这条消息命令行已经开始处理，但尚未写入会话记录，请稍候重试',
    };
  }
  return unconfirmedFailure();
}

// 提交时发现本会话已有的回退点无效 → 删(接口 3.0.6:删除只在串行的提交、发送、删会话三处)。开发包读不到时判不出记录级,不删。
async function dropStaleRewindPoint(sid, state) {
  const file = rewindPointPath(sid);
  if (!file || !existsSync(file)) return;
  const stored = readRewindPoint(sid);
  const stale = !stored || !isRewindPointWellFormed(stored, sid)
    || (state.sdkMessages && !isRewindPointLive(stored, state.records, state.sdkMessages));
  if (stale) await deleteRewindPoint(sid).catch(() => {});
}

// 新增的一行可能是带编号记录吗:解析不了的也算(宁可不回退)。
function lineMayBeNumbered(line) {
  if (!line.trim()) return false;
  let obj;
  try { obj = JSON.parse(line); } catch { return true; }
  return !!obj && typeof obj === 'object' && typeof obj.uuid === 'string' && obj.uuid !== '' && NUMBERED_TYPES.has(obj.type);
}

// 第 6e 步复核:第 3 步之后文件没变短、原有字节不变、新增的行全是无编号记录,且当前分支的末端没变 → 返回此刻的内容;否则 null。
async function recheckAfterClose(sid, projectHash, state) {
  let fresh;
  try { fresh = await readFile(sessionFile(projectHash, sid)); } catch { return null; }
  const before = state.buf;
  if (fresh.length < before.length || !fresh.subarray(0, before.length).equals(before)) return null;
  if (fresh.subarray(before.length).toString('utf-8').split('\n').some(lineMayBeNumbered)) return null;
  const raw = fresh.toString('utf-8');
  const records = parseJsonl(raw);
  const sdkMessages = await readCurrentBranch(sid, records, sessionFile(projectHash, sid));
  if (!sdkMessages || sdkReadFailureOf(records, sdkMessages) || leafUuidOf(sdkMessages) !== state.plan.leafUuid) return null;
  return raw;
}

const COMPACT_SEGMENT_QUEUED_ERROR = '已并入消息不支持分段摘要压缩，请选用所属主提问';
const COMPACT_SEGMENT_DROPPED_ERROR = '已中断未落盘消息不支持分段摘要压缩，请选用有效提问锚点';
const COMPACT_SEGMENT_NON_PROMPT_ERROR = '分段摘要压缩锚点必须为用户提问记录';

function locateCompactSegmentAnchor(records, rawUuid) {
  const want = normUuid(rawUuid);
  if (!want) return { kind: 'missing' };
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    if (!r) continue;
    if (r.type === 'attachment' && r.attachment?.type === 'queued_command'
      && (normUuid(r.uuid) === want || normUuid(r.attachment.source_uuid) === want)) {
      return { kind: 'queued', index: i, record: r };
    }
    if (isDroppedHostRecord(r)) {
      if (normUuid(r.uuid) === want || r.droppedPromptUuids.some((u) => normUuid(u) === want)) {
        return { kind: 'dropped', index: i, record: r };
      }
    }
  }
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    if (r && normUuid(r.uuid) === want) {
      if (r.isSidechain === true || !isPromptLine(r)) {
        return { kind: 'non-prompt', index: i, record: r };
      }
      return { kind: 'record', index: i, record: r };
    }
  }
  return { kind: 'missing' };
}

function compactSegmentAnchorFailure(hit) {
  if (hit.kind === 'queued') {
    return { ok: false, status: 400, code: SESSION_INVALID_INPUT, error: COMPACT_SEGMENT_QUEUED_ERROR };
  }
  if (hit.kind === 'dropped') {
    return { ok: false, status: 400, code: SESSION_INVALID_INPUT, error: COMPACT_SEGMENT_DROPPED_ERROR };
  }
  if (hit.kind === 'non-prompt') {
    return { ok: false, status: 400, code: SESSION_INVALID_INPUT, error: COMPACT_SEGMENT_NON_PROMPT_ERROR };
  }
  return { ok: false, status: 404, code: SESSION_NOT_FOUND, error: '会话里找不到该锚点' };
}

const OPS = {  trim: {
    native: true, // r217:走命令行原生回退(createRewindPreview / runRewindSubmitLocked),没有改写计算
    anchorKind: (p) => (p.uuid ? 'uuid' : 'fromTimestamp'),
    parse(body) {
      const { uuid, fromTimestamp, prevPromptUuid } = body;
      const hasUuid = typeof uuid === 'string' && uuid.trim() !== '';
      const hasTs = typeof fromTimestamp === 'string' && fromTimestamp.trim() !== '';
      if (hasUuid === hasTs) {
        return { ok: false, error: 'trim 需要 uuid 或 fromTimestamp 二者之一' };
      }
      if (hasTs && Number.isNaN(Date.parse(fromTimestamp))) {
        return { ok: false, error: 'fromTimestamp 必须是合法 ISO 时间' };
      }
      // prevPromptUuid:格式照旧校验(只能配 uuid 锚点),值不使用、不进 params —— 缓存着旧页面的客户端仍会发它(接口 3.1.1)。
      const hasPrev = isGiven(prevPromptUuid);
      if (hasPrev && !isRefId(prevPromptUuid)) return { ok: false, error: PREV_PROMPT_UUID_FORMAT_ERROR };
      if (hasPrev && !hasUuid) return { ok: false, error: PREV_PROMPT_UUID_WITH_TIMESTAMP_ERROR };
      // 键序固定(锚点在前、seenUuids 在后),提交时按 JSON 文本与预览比对参数。
      return parseRewindExtras(body, hasUuid ? { uuid: uuid.trim() } : { fromTimestamp: new Date(fromTimestamp).toISOString() });
    },
  },

  'strip-thinking': {
    rewritesWholeRecord: true, // r217 接口 3.6:有待生效回退点时 409 SESSION_REWIND_PENDING
    anchorKind: () => 'none',
    parse() { return { ok: true, params: {} }; },
    apply(raw) {
      const lines = String(raw).split('\n');
      let strippedBlocks = 0;
      let touchedLines = 0;
      let skippedThinkingOnly = 0;
      const out = lines.map((line) => {
        if (!line.trim()) return line;
        let obj;
        try { obj = JSON.parse(line); } catch { return line; }
        if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
          const before = obj.message.content.length;
          const filtered = obj.message.content.filter((c) => c?.type !== 'thinking' && c?.type !== 'redacted_thinking');
          // 纯 thinking 轮次:剥离后 content 变 [] → 上游会拒绝空 content 的 assistant 记录
          // (400)导致 resume 失败。这种行保留原样(与旧实现同判据)。
          if (filtered.length === 0) { skippedThinkingOnly += 1; return line; }
          const removed = before - filtered.length;
          if (removed > 0) {
            obj.message.content = filtered;
            strippedBlocks += removed;
            touchedLines += 1;
            return JSON.stringify(obj);
          }
        }
        return line;
      });
      const newContent = normalized(out.join('\n'));
      return {
        ok: true,
        changed: newContent !== normalized(raw),
        newContent,
        requiresNewSession: false,
        // 这个操作的目的就是清掉跨 provider 失效的思考块(用户显式请求),保留段其余内容逐字未改。
        compatibility: 'compatible',
        affectedRange: { kind: 'blocks', touchedLines, strippedBlocks },
        report: {
          op: 'strip-thinking', strippedBlocks, touchedLines, skippedThinkingOnly,
        },
      };
    },
  },

  'trim-before-tool': {
    native: true,
    anchorKind: () => 'toolUseId',
    parse(body) {
      const toolUseId = typeof body.toolUseId === 'string' ? body.toolUseId.trim() : '';
      if (!toolUseId) return { ok: false, error: 'toolUseId 必填' };
      return parseRewindExtras(body, { toolUseId });
    },
  },

  'compact-segment': {
    rewritesWholeRecord: true, // r217 接口 3.6:有待生效回退点时 409 SESSION_REWIND_PENDING
    anchorKind: () => 'compact',
    parse(body) {
      const uuid = typeof body.uuid === 'string' ? body.uuid.trim() : '';
      const direction = body.direction;
      if (!uuid) return { ok: false, error: 'uuid 必填' };
      if (direction !== 'before' && direction !== 'after') {
        return { ok: false, error: 'direction 必须是 before 或 after' };
      }
      const model = typeof body.model === 'string' ? body.model : '';
      return { ok: true, params: { uuid, direction, model } };
    },
    // 摘要只在明确请求 compact 时生成(预览阶段一次,存进预览项;提交复用同一份摘要,
    // 不接受客户端替换)。
    needsSummary: true,
    apply(raw, params, extra = {}) {
      const records = parseJsonl(raw);
      const hit = locateCompactSegmentAnchor(records, params.uuid);
      if (hit.kind !== 'record') return compactSegmentAnchorFailure(hit);
      const summary = extra.summary;
      if (!summary) {
        return { ok: false, status: 503, code: SESSION_OPERATION_TIMEOUT, error: '摘要未生成,请重新预览' };
      }
      const summaryContent = params.direction === 'before'
        ? `此前的对话内容已被压缩为以下摘要(原始记录保留在会话文件中,不再计入上下文):\n\n${summary}`
        : `以下是本会话中已被回退移除的一段后续对话的摘要,供参考:\n\n${summary}`;
      const diskUuid = hit.record.uuid;
      const result = compactSegmentJsonl(raw, diskUuid, params.direction, summaryContent);
      if (!result.ok) {
        return { ok: false, status: 400, code: SESSION_INVALID_INPUT, error: result.error || '该锚点不能作为压缩段边界' };
      }
      const anchorIdx = hit.index;
      return {
        ok: true,
        changed: true,
        newContent: normalized(result.lines.join('\n')),
        requiresNewSession: false,
        compatibility: 'compatible',
        affectedRange: params.direction === 'before'
          ? { kind: 'lines', fromLine: 0, toLine: anchorIdx }
          : { kind: 'lines', fromLine: anchorIdx, toLine: records.length },
        report: { op: 'compact-segment', direction: params.direction, anchorUuid: diskUuid },
      };
    },
  },

  'repair-official-compat': {
    rewritesWholeRecord: true, // r217 接口 3.6:有待生效回退点时 409 SESSION_REWIND_PENDING
    anchorKind: () => 'none',
    parse() { return { ok: true, params: {} }; },
    apply(raw) {
      const { lines, report } = repairOfficialCompat(String(raw).split('\n'));
      const changed = !!(report.emptyText || report.emptyThinking || report.droppedLines || report.relinked);
      return {
        ok: true,
        changed,
        newContent: changed ? normalized(lines.join('\n')) : normalized(raw),
        requiresNewSession: false,
        // 只删空块/空行并重挂 parentUuid 链:保留的每条记录内容都逐字未改。
        compatibility: 'compatible',
        affectedRange: { kind: 'blocks', changedBlocks: (report.emptyText || 0) + (report.emptyThinking || 0), droppedLines: report.droppedLines || 0 },
        report,
      };
    },
  },
};

export const HISTORY_OP_NAMES = Object.keys(OPS);

/** 参数校验(纯函数,单测直 import;路由也用同一条路径,不给测试留"影子实现")。 */
export function parseHistoryParams(op, body = {}) {
  const def = OPS[op];
  if (!def) return { ok: false, error: '未知的历史操作' };
  return def.parse(body);
}

/** 变换计算(纯函数:原文进、新内容与报告出。不读盘、不写盘)。 */
export function applyHistoryOp(op, raw, params, extra = {}) {
  const def = OPS[op];
  if (!def) return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: '未知的历史操作' };
  if (def.native) return { ok: false, status: 400, code: SESSION_INVALID_INPUT, error: '这个操作走命令行原生回退,不改写会话记录' };
  return def.apply(raw, params, extra);
}

/** 定位形态(预览配额分桶用)。 */
export function anchorKindOf(op, params) {
  const def = OPS[op];
  return def ? def.anchorKind(params) : 'none';
}

// ── 备份:不透明引用 + 在文件管理器中定位 ───────────────────────────────────
// backupRef 与原会话同权限,不是可跨项目读取的路径;副本正文不回传浏览器(见 GET 备份注释),
// 结果入口只在系统文件管理器里定位这份文件。备份按 r209 的保留规则清理(services/history-backup-retention.js:
// 14 天内、每会话最多 3 份,刚写的那份在收尾时无条件保留);被删之后「在访达中显示」走现有的 404 文案。
const backups = new Map(); // ref -> { path, sid, projectHash, principal, at }

// ref 形态:`bk-<创建时刻 base36>-<随机令牌 96bit>`。时刻与令牌跟**文件名**同源(见
// writeHistoryBackup),所以服务端重启、登记表清空之后,单凭 ref 就能把路径推回来
// (recoverBackup)—— 不必让用户以为"备份被清理了"。令牌照旧是保密的那一半:光知道时刻
// 推不出文件名。
function makeBackupRef(ts) {
  return `bk-${ts.toString(36)}-${randomBytes(12).toString('hex')}`;
}

async function writeHistoryBackup(file, raw, meta) {
  const ts = Date.now();
  const token = randomBytes(12).toString('hex');
  const path = `${file}.histbak-${ts}-${token}`;
  try {
    // R4:备份沿用原文件权限(原文件 0600 不能被备份文件放宽成 0644);原文件不存在按 0600。
    const st = await stat(file).catch(() => null);
    // Windows 没有 POSIX 权限位,chmod 只影响只读属性;沿用原 mode(如 0444)会让后续 unlink 报 EPERM,统一按 0600。
    const mode = process.platform === 'win32' ? 0o600 : (st && Number.isFinite(st.mode) ? (st.mode & 0o777) || 0o600 : 0o600);
    await writeFile(path, raw, { encoding: 'utf-8', mode }); // 备份失败 → 调用方 500,原文件一个字都不动
    await chmod(path, mode).catch(() => {}); // 抵消 umask 对创建权限的裁剪
  } catch (e) {
    // r209:写到一半失败(磁盘满等)会留下名字合法、内容截断的一份,会被当成备份占名额。尽力删掉再抛;
    // 名字里带这次新生成的随机令牌,删到的只可能是这次自己建的文件。
    await discardPartialBackup(path, meta?.sid);
    throw e;
  }
  const ref = `bk-${ts.toString(36)}-${token}`;
  backups.set(ref, { path, at: ts, ...meta });
  return ref;
}

/**
 * r209:写历史操作备份的唯一入口(守卫单测钉住:产品代码里 writeHistoryBackup( 只出现在这里)。
 * 三件事绑在一起,以后另开写备份的路也自动得到保护:
 *   登记会话忙(自动清理、设置页删除、删除会话连带遇到它就跳过)→ 写备份 → rewrite(backupRef) →
 *   按结果收尾(INTERFACE 3.2)→ finally 解除会话忙(抛错也解除,否则该会话的备份永远被跳过)。
 * rewrite 返回 { outcome, sessionUntouched }:只有失败且显式标明 sessionUntouched:true(改写前就拦下、
 * 会话记录确定没被改写)才删掉本次那份、同组别的不动;没标明的失败与 rewrite 抛错(500 SESSION_WRITE_FAILED)
 * 一律当「可能已改写」,保留本次并按规则清理。成功(含 changed:false)保留本次:backupRef 已经回给页面,
 * 「在访达中显示」要能定位到它。收尾吞掉一切错误,不改变 outcome;收尾仍在该会话的提交队列内,返回响应前做完。
 */
async function runWithHistoryBackup({ file, raw, sid, projectHash, principal }, rewrite) {
  const release = markSessionBusy(sid);
  try {
    let backupRef;
    try {
      backupRef = await writeHistoryBackup(file, raw, { sid, projectHash, principal });
    } catch (e) {
      console.warn(`[histbak] 写备份失败 err=${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
      return { ok: false, status: 500, code: SESSION_BACKUP_FAILED, error: '备份失败,会话未改动' };
    }
    let ret;
    try {
      ret = await rewrite(backupRef);
    } catch (e) {
      console.warn(`[histbak] 改写失败 err=${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
      ret = { outcome: { ok: false, status: 500, code: 'SESSION_WRITE_FAILED', error: '改写失败,原会话可能未改动' } };
    }
    const outcome = ret.outcome;
    await cleanupAfterHistoryOp(projectsRoot(), {
      projectHash,
      sid,
      ownName: basename(backups.get(backupRef)?.path || ''),
      dropOwn: !outcome.ok && ret.sessionUntouched === true,
    });
    return outcome;
  } finally {
    release();
  }
}

const BACKUP_REF_SHAPE = /^bk-([0-9a-z]+)-([0-9a-f]{24})$/;

/**
 * 登记表是纯内存的(不为重启后的展示另落一份盘:那会多一份要保证不腐坏的副本)。
 * 重启后备份文件还在原处(会话记录文件旁边),而 ref 里编着创建时刻与令牌 —— 拿它配上
 * 会话文件路径就能把登记**找回来**。
 *
 * 为什么"提交 ref 本身"就够授权:令牌是 96 bit 随机、只随创建那条响应发出去,文件名里
 * 也得有同一份令牌才推得出路径 —— 拿不出 ref 就没法枚举(时间戳单独不构成凭证)。
 * 主体身份在重启后无从恢复,按**出示 ref 者**记账(与"引用即能力令牌"同义)。
 *
 * @returns {{entry: null|object, reason: null|'unresolvable'|'file-missing'}}
 *   reason 只用于给出如实的 404 文案:`unresolvable` = ref 形态对不上(旧版建的备份),
 *   `file-missing` = 定位到了路径但文件确实不在磁盘上。
 */
async function recoverBackup(ref, sid, principal) {
  const m = BACKUP_REF_SHAPE.exec(String(ref || ''));
  if (!m) return { entry: null, reason: 'unresolvable' };
  const file = await findSessionFile(sid).catch(() => null);
  const path = file ? `${file}.histbak-${parseInt(m[1], 36)}-${m[2]}` : '';
  if (!path || !existsSync(path)) return { entry: null, reason: 'file-missing' };
  const entry = { path, at: parseInt(m[1], 36), sid, projectHash: basename(dirname(file)), principal };
  backups.set(ref, entry); // 本进程后续请求直接命中,不再走恢复
  return { entry, reason: null };
}

/** 找不到备份时的如实说明:别让用户以为文件被删了。 */
function backupMissingText(reason) {
  if (reason === 'file-missing') return '备份文件已不在磁盘上（已被删除或移走）';
  return '这次运行里没有这份备份的登记（服务端重启过就会这样）；备份文件本身没有被动过，它是与该会话记录同目录、文件名以 .histbak- 结尾的那份副本';
}

// ── 摘要生成(只服务于 compact-segment 预览；r376 接入单会话隔离路由与不可中断旁路锁) ──
async function generateSegmentSummary(segment, model, sessionId = null) {
  const transcript = renderSegmentTranscript(segment);
  if (!transcript.trim()) return { ok: true, summary: '' };
  const prompt = `请把下面 <对话></对话> 标签内的一段开发对话压缩成一份信息保全的中文摘要。要求:\n- 保留:任务目标、关键决策与理由、涉及的文件路径与函数名、已完成/未完成事项、重要结论与数据、用户明确的要求与偏好。\n- 省略:寒暄、重复内容、工具调用的过程细节。\n- 用条目式陈述,直接输出摘要本身,不加任何前言或解释。\n\n<对话>\n${transcript}\n</对话>`;
  let proc = null;
  let revoked = false;
  let sideEnv;
  try {
    sideEnv = await prepareIsolatedSideTaskEnv({
      sessionId,
      model: model || null,
      kind: 'compact-segment',
      onRevoked: () => {
        revoked = true;
        if (proc?.pid) {
          void killTreeByPidAsync(proc.pid).catch(() => {});
        } else {
          try { proc?.kill('SIGTERM'); } catch {}
        }
      },
    });
  } catch (err) {
    if (isSessionProviderError(err)) {
      return { ok: false, status: err.status, code: err.code, error: err.message };
    }
    return { ok: true, summary: '' };
  }
  return new Promise((resolve) => {
    let compactCwd;
    try { compactCwd = join(ownDir('compact'), `${process.pid}-${randomUUID()}`); }
    catch {
      void sideEnv.cleanup();
      return resolve({ ok: true, summary: '' });
    }
    const cleanup = () => {
      try { rmSync(compactCwd, { recursive: true, force: true }); } catch {}
      void sideEnv.cleanup();
    };
    try {
      const args = ['-p', '--permission-mode', 'plan', '--no-session-persistence', '--mcp-config', '{"mcpServers":{}}', '--strict-mcp-config'];
      if (model) args.push('--model', model);
      if (sideEnv.extraArgs.length) args.push(...sideEnv.extraArgs);
      mkdirSync(compactCwd, { recursive: true }); // 必须同步建目录:spawn 的 cwd 不存在 = 首次必失败
      // r376: 压缩摘要子进程隔离路由仅经 0o600 私有 --settings 文件传递，env 零 /p/<capToken> 与 reqSecret
      const env = cleanChildEnv({ workspaceCwd: compactCwd });
      proc = claudeSpawn(args, { cwd: compactCwd, stdio: ['pipe', 'pipe', 'pipe'], env });
      proc.stdin?.on('error', () => {});
      proc.stdin.write(prompt); proc.stdin.end();
    } catch { cleanup(); return resolve({ ok: true, summary: '' }); }
    if (!proc.pid) { proc.on('error', () => {}); cleanup(); return resolve({ ok: true, summary: '' }); }
    proc.stderr?.resume(); // 不排空 stderr 超 64KB 会把子进程写死
    let out = '';
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      clearTimeout(timer);
      if (Number.isSafeInteger(proc?.pid) && proc.pid > 0) {
        void killTreeByPidAsync(proc.pid).catch(() => {});
      } else {
        try { proc?.kill?.('SIGTERM'); } catch {}
      }
      cleanup();
      if (revoked || sideEnv.isRevoked()) {
        return resolve({ ok: false, status: 409, code: 'SESSION_PROVIDER_UNAVAILABLE', error: ROUTE_REVOKED_ERROR_MESSAGE });
      }
      resolve({ ok: true, summary: out.trim() });
    };
    const timer = setTimeout(finish, 120_000);
    proc.stdout.on('data', (c) => { out += c.toString(); });
    proc.on('close', finish);
    proc.on('error', () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        cleanup();
        if (revoked || sideEnv.isRevoked()) {
          return resolve({ ok: false, status: 409, code: 'SESSION_PROVIDER_UNAVAILABLE', error: ROUTE_REVOKED_ERROR_MESSAGE });
        }
        resolve({ ok: true, summary: '' });
      }
    });
  });
}

// ── 预览 ───────────────────────────────────────────────────────────────────
// r217 接口 3.1.2:trim、trim-before-tool 的预览。顺序:读会话文件 → 求计划(其错误先返回)→ 待提交预览配额 → probe:true 且种类为
// turn / fold / before-tool 时起校验进程。配额在起校验之前查(安全审计:原来校验之后才查,配额满了照样起进程);校验期间同一桶里
// 可能又进了别的预览,写入前再查一次,保住每桶上限。不查回合在跑、不撤回、不关进程(应答带 sessionRunning)。
// signal = 预览请求的连接断开(由路由给),只传给校验。
async function createRewindPreview({ op, sid, projectHash, principal, params, probe, signal = null }) {
  const state = await planRewind({ sid, projectHash, params });
  if (!state.ok) return state;
  const { plan } = state;
  gcPreviews(Date.now());
  if (previewBucketCount(bucketOf({ principal, projectHash, sid, op, anchorKind: anchorKindOf(op, params) })) >= PREVIEW_CAP) {
    return previewQuotaFailure();
  }
  const baseVersion = versionOf(state.raw);
  let probed = false;
  if (probe && (plan.kind === 'turn' || plan.kind === 'fold' || plan.kind === 'before-tool' || plan.kind === 'dropped')) {
    const rejected = await probeRewind(sid, state, plan, { version: baseVersion, signal });
    if (rejected) return rejected;
    probed = true;
  }
  gcPreviews(Date.now());
  const now = Date.now();
  const token = `pv-${randomUUID().replace(/-/g, '')}`;
  const report = rewindReport(op, params, plan, probed);
  const entry = {
    token,
    principal,
    sid,
    projectHash,
    op,
    anchorKind: anchorKindOf(op, params),
    params,
    extra: {},
    baseVersion,
    changed: plan.kind !== 'absent',
    report,
    compatibility: 'compatible',
    affectedRange: { kind: 'branch', forkAtUuid: plan.forkAtUuid, droppedEntries: plan.droppedEntries },
    requiresNewSession: state.requiresNewSession,
    // 提交第 3 步按当前内容重算后与这四项比对
    plan: { kind: plan.kind, targetUuid: plan.targetUuid, forkAtUuid: plan.forkAtUuid, dropsTurnUuid: plan.dropsTurnUuid },
    createdAt: now,
    expiresAt: now + PREVIEW_TTL_MS,
    result: null,
    inFlight: null,
  };
  if (previewBucketCount(bucketOf(entry), now) >= PREVIEW_CAP) return previewQuotaFailure();
  previews.set(token, entry);
  return {
    ok: true,
    preview: entry,
    payload: {
      ok: true,
      baseVersion: entry.baseVersion,
      previewToken: token,
      expiresAt: entry.expiresAt,
      changed: entry.changed,
      report,
      compatibility: 'compatible',
      affectedRange: entry.affectedRange,
      requiresNewSession: entry.requiresNewSession,
      sessionRunning: isSessionRunning(sid),
    },
  };
}

// r217 接口 3.1.3:trim、trim-before-tool 的提交(在本会话的提交队列里串行)。任何一步失败都不回退、不写回退点;
// 整个过程不写会话记录(记录只会被命令行追加),也不写备份。第 1 步(令牌、参数一致性)在 submitPreview 里。
async function runRewindSubmitLocked(entry) {
  const { sid, projectHash, params } = entry;
  // 第 2、3 步:按当前内容重算计划,与预览的种类与三个编号比对
  const state = await planRewind({ sid, projectHash, params });
  if (!state.ok) return state;
  const { plan } = state;
  const prev = entry.plan;
  if (plan.kind !== prev.kind || plan.targetUuid !== prev.targetUuid || plan.forkAtUuid !== prev.forkAtUuid || plan.dropsTurnUuid !== prev.dropsTurnUuid) {
    return { ok: false, status: 409, code: SESSION_CHANGED, error: '会话在预览后发生了变化,请重新预览再提交' };
  }
  await dropStaleRewindPoint(sid, state);
  const done = (changed, resultVersion, resultSessionId) => ({
    ok: true,
    result: { ok: true, changed, baseVersion: entry.baseVersion, resultVersion, backupRef: null, resultSessionId, report: entry.report, compatibility: 'compatible' },
  });
  // 第 4 步:本来就不在
  if (plan.kind === 'absent') {
    const settled = await settleAbsent(sid, params.uuid);
    if (!settled.ok) return settled;
    return done(false, state.buf ? versionOf(state.raw) : null, state.requiresNewSession ? null : sid);
  }
  // 第 5 步 / 6a:回合在跑一律先拒
  if (isSessionRunning(sid)) return runningFailure();
  // 第 5 步:回退到第一条之前 → 转成新草稿,会话记录原样保留,不起进程、不写回退点
  if (plan.kind === 'first') return done(true, versionOf(state.raw), null);
  // 6b:命令行校验(权威结论);拒绝时什么都还没动。没有名额时排队等,到点仍没有回 503(同样什么都没动)
  const rejected = await probeRewind(sid, state, plan, { version: versionOf(state.raw), waitMs: PROBE_SLOT_WAIT_MS });
  if (rejected) return rejected;
  // 6a 复查:校验期间(含排队等名额,最多 30 秒)回合可能已经开始。关进程之前按 6a 同一判据再查一次,在跑就回同样的 409
  // (页面重试器会重试),此时还什么都没动、不写回退点
  if (isSessionRunning(sid)) return runningFailure();
  // 6c:先撤回本会话剩余的排队消息(关输入会把排队消息执行掉,RESEARCH 9.3),不论结果都继续
  const queued = pendingHandoffs({ sessionId: sid });
  if (queued.length) await withdrawUuids(sid, queued);
  // 6d:关闭本会话的全部命令行进程(5 秒没退出则补中止并强制收尾,继续往下,由 6e 复核兜底)
  await closePersistentForSession(sid);
  // 6e:复核后写回退点(覆盖本会话原有的)
  const freshRaw = await recheckAfterClose(sid, projectHash, state);
  if (freshRaw === null) return changedLiveFailure();
  try {
    await writeRewindPoint({
      v: 1, sessionId: sid, projectHash, targetUuid: plan.targetUuid, kind: plan.kind,
      forkAtUuid: plan.forkAtUuid, dropsTurnUuid: plan.dropsTurnUuid, leafUuid: plan.leafUuid, createdAt: Date.now(),
    });
  } catch {
    return { ok: false, status: 500, code: 'SESSION_REWIND_SAVE_FAILED', error: '回退点没能保存,对话保持原样' };
  }
  // 记录没变、显示变了:照改写记录时的做法通知各窗口重拉这个会话的历史
  broadcastSessionFileChange(sessionFile(projectHash, sid));
  return done(true, versionOf(freshRaw), sid); // 6f
}

async function createPreview({ op, sid, projectHash, principal, params, probe, signal = null }) {
  const def = OPS[op];
  if (def.native) return createRewindPreview({ op, sid, projectHash, principal, params, probe, signal });
  const file = sessionFile(projectHash, sid);
  let raw;
  try { raw = await readFile(file, 'utf-8'); }
  catch { return { ok: false, status: 404, code: SESSION_NOT_FOUND, error: '会话不存在' }; }
  const extra = {};
  if (def.needsSummary) {
    const records = parseJsonl(raw);
    const hit = locateCompactSegmentAnchor(records, params.uuid);
    if (hit.kind !== 'record') return compactSegmentAnchorFailure(hit);
    const anchorIdx = hit.index;
    const segment = params.direction === 'before' ? records.slice(0, anchorIdx) : records.slice(anchorIdx);
    const sumRes = await generateSegmentSummary(segment, safeModelArg(String(params.model || '').replace(/\[1m\]/i, '')), sid);
    if (!sumRes.ok) {
      return { ok: false, status: sumRes.status || 409, code: sumRes.code || 'SESSION_PROVIDER_UNAVAILABLE', error: sumRes.error || ROUTE_REVOKED_ERROR_MESSAGE };
    }
    const summary = sumRes.summary;
    if (!summary || summary.length < 20 || /not logged in|please run|api key|unauthor|rate limit|error:|usage:/i.test(summary.slice(0, 200))) {
      // 摘要失败不是"会话问题",是依赖不可用:不写会话,明确让用户重试。
      return { ok: false, status: 503, code: 'SESSION_SUMMARY_UNAVAILABLE', error: '摘要生成失败(模型无输出或返回错误),会话未改动' };
    }
    extra.summary = summary;
  }
  // 先做纯计算(定位锚点/算变换):锚点不存在是 404,与"会话在跑"无关 —— 顺序反过来会把
  // "未知锚点"错报成 409 SESSION_RUNNING(同一次请求的两种拒绝理由,取更根本的那个)。
  const applied = applyHistoryOp(op, raw, params, extra);
  if (!applied.ok) return applied;
  if (isSessionRunning(sid)) {
    return { ok: false, status: 409, code: SESSION_RUNNING, error: '该会话有回合正在运行,请先停止再做历史操作' };
  }

  gcPreviews(Date.now());
  const now = Date.now();
  const token = `pv-${randomUUID().replace(/-/g, '')}`;
  const entry = {
    token,
    principal,
    sid,
    projectHash,
    op,
    anchorKind: anchorKindOf(op, params),
    params,
    extra,
    baseVersion: versionOf(raw),
    changed: applied.changed,
    report: applied.report,
    compatibility: applied.compatibility,
    affectedRange: applied.affectedRange,
    requiresNewSession: applied.requiresNewSession,
    createdAt: now,
    expiresAt: now + PREVIEW_TTL_MS,
    result: null,
    inFlight: null,
  };
  if (previewBucketCount(bucketOf(entry), now) >= PREVIEW_CAP) {
    return { ok: false, status: 503, code: SESSION_PREVIEW_BUSY, error: `待提交预览已达上限(${PREVIEW_CAP}),请先提交或等待预览过期` };
  }
  previews.set(token, entry);
  return {
    ok: true,
    preview: entry,
    payload: {
      ok: true,
      baseVersion: entry.baseVersion,
      previewToken: token,
      expiresAt: new Date(entry.expiresAt).toISOString(),
      changed: entry.changed,
      report: entry.report,
      compatibility: entry.compatibility,
      affectedRange: entry.affectedRange,
      requiresNewSession: entry.requiresNewSession,
      ...(extra.summary ? { summary: extra.summary } : {}),
    },
  };
}

// ── 提交 ───────────────────────────────────────────────────────────────────
// 同一会话文件的提交按会话串行,范围从第一次 stat 覆盖到 rename 落盘之后。不串行时两个不同预览
// 各自的双闸都可能在对方 rename 前放行:后写用变换前的原文覆盖前写,且双方都报成功。串行后排在
// 后面的那个在版本对比处自然拿到 409 SESSION_CHANGED。
// 这是独立于 writeJsonlAtomic 每文件写队列的另一条队列:锁内要调用它,共用同一条会自己等自己。
// r228(方案 1.2a):原来只排提交的 submitQueues 换成按会话互斥的会话锁(services/session-op-lock.js),与发送、文件还原、
// 对话回退的预览排同一队;排队超过 30 秒回 503 SESSION_OP_BUSY(什么都没动)。会话锁只认 <会话编号>.jsonl:编号不是会话编号
// 形态的记录(命令行不会建这样的会话,发送与文件还原也碰不到它们)只把提交按文件串行,照旧保住两次提交互斥。
const looseSubmitTails = new Map(); // 会话文件路径 → 队尾 Promise(永不 reject);只给编号不是会话编号形态的记录用
function withHistoryOpLock(sid, projectHash, kind, fn) {
  const file = sessionFile(projectHash, sid);
  if (isSessionIdShape(sid)) return withSessionOp(file, kind, fn);
  if (kind !== 'history-submit') return fn();
  const run = (looseSubmitTails.get(file) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {}); // 前一个抛错不能把后面的永远卡住
  looseSubmitTails.set(file, tail);
  tail.then(() => { if (looseSubmitTails.get(file) === tail) looseSubmitTails.delete(file); });
  return run;
}
function runSubmit(entry) {
  return withHistoryOpLock(entry.sid, entry.projectHash, 'history-submit', () => runSubmitLocked(entry));
}

async function runSubmitLocked(entry) {
  const { op, sid, projectHash, params } = entry;
  const def = OPS[op];
  if (def.native) return runRewindSubmitLocked(entry);
  const file = sessionFile(projectHash, sid);
  // 双闸之一:先拍 stat 基准再读文件(读期间有写入 → 后面的复查会发现,原文件不动)。
  let before;
  let raw;
  try {
    before = await stat(file);
    raw = await readFile(file, 'utf-8');
  } catch { return { ok: false, status: 404, code: SESSION_NOT_FOUND, error: '会话不存在' }; }
  // 提交前有新内容 → 409(旧预览不得再执行;不是"自动重做一次压缩/删除")。
  if (versionOf(raw) !== entry.baseVersion) {
    return { ok: false, status: 409, code: SESSION_CHANGED, error: '会话在预览后发生了变化,请重新预览再提交' };
  }
  if (isSessionRunning(sid)) {
    return { ok: false, status: 409, code: SESSION_RUNNING, error: '该会话有回合正在运行,请先停止再做历史操作' };
  }

  // 关闭常驻空闲进程(原 trim/strip 同判据:它的内存上下文与改写后的 jsonl 已分叉)。
  // 【为什么这里要认下自己的写入】关闭动作会让 CLI 落一笔收尾记录 —— 旧顺序(先备份、
  // 出错前才关)把这一笔算进"会话刚有新活动",于是带常驻空闲 slot 的会话【第一次提交
  // 必败 SESSION_CHANGED、第二次才过】(第一次已经关掉了 slot,重试无 slot 可关)。
  // 真机实测 2026-09-11:提交前后文件 +553B、该会话 slot 由 idle 转 done、回退第一次
  // 点击即报"会话记录裁剪失败"。判定收窄到两条同时成立才吸收:①确实关掉了本会话的
  // 常驻空闲进程;②新内容是旧内容的【纯追加】(收尾记录只追加,不改写既有行)。
  const idleSlotsBefore = getActiveChatProcesses()
    .filter((p) => p.sessionId === sid && p.exitCode === null && p.idle).length;
  await closePersistentForSession(sid);
  let closedStat;
  try { closedStat = await stat(file); }
  catch { return { ok: false, status: 404, code: SESSION_NOT_FOUND, error: '会话不存在' }; }
  if (closedStat.mtimeMs !== before.mtimeMs || closedStat.size !== before.size) {
    let fresh = null;
    try { fresh = await readFile(file, 'utf-8'); } catch { fresh = null; }
    if (!closeWriteAbsorbable({ prevRaw: raw, freshRaw: fresh, idleSlotsClosed: idleSlotsBefore > 0 })) {
      return { ok: false, status: 409, code: SESSION_CHANGED, error: '会话刚有新活动,请重新预览再提交' };
    }
    raw = fresh;   // 基准内容换成关闭之后的内容:变换与备份都按它算
  }
  before = closedStat; // 双闸之二以"关闭之后"那一刻为准;repair 分支把它连同 raw 交给 repairSessionFileGuarded 作基准

  const applied = applyHistoryOp(op, raw, params, entry.extra);
  if (!applied.ok) return applied;

  // r209:写备份 → 改写 → 收尾 → 解除会话忙,全部经 runWithHistoryBackup(五个操作与两条自动去思考块路径都走这里)。
  // 改写前就拦下的失败必须显式标 sessionUntouched:true,收尾才会删掉本次那份;rewrite 里抛出的一律算
  // 「可能已改写」(500 SESSION_WRITE_FAILED),保留本次。
  return runWithHistoryBackup({ file, raw, sid, projectHash, principal: entry.principal }, async (backupRef) => {
    if (op === 'repair-official-compat') {
      // repair 沿用 repairSessionFileGuarded 的双闸语义(写前复查在跑进程 + mtime/size 判变)。r209 起它不再另写
      // .bak-<时刻>(卡点 1 选 B):这次的备份就是包装刚写的 .histbak,backupRef 指向它。
      // 基准交给它(before + 写进备份的 raw):它读到的原文与 raw 逐字对不上(写备份那几秒里有第三方写入)→ stale、
      // 不改写;改写前复查也以 before 为准。改写的内容因此与本次备份是同一份,口径与下面的双闸之二一致。
      const outcome = await repairSessionFileGuarded(file, () => isSessionRunning(sid), { stat: before, raw });
      if (outcome.status === 'running') {
        return { sessionUntouched: true, outcome: { ok: false, status: 409, code: SESSION_RUNNING, error: '该会话有回合正在运行,请先停止再做历史操作' } };
      }
      if (outcome.status === 'stale') {
        return { sessionUntouched: true, outcome: { ok: false, status: 409, code: SESSION_CHANGED, error: '会话刚有新活动,请重新预览再提交' } };
      }
      const fresh = await readFile(file, 'utf-8');
      if (outcome.changed) broadcastSessionFileChange(file);
      return {
        outcome: {
          ok: true,
          result: {
            ok: true,
            changed: outcome.changed,
            baseVersion: entry.baseVersion,
            resultVersion: versionOf(fresh),
            backupRef,
            resultSessionId: sid,
            report: outcome.report,
            compatibility: entry.compatibility,
          },
        },
      };
    }
    // 双闸之二:备份写完、原子替换前复验文件没被写过(CLI 落盘延迟/新回合)。基准
    // `before` 是"关闭常驻进程之后"那一刻拍的,所以这条闸只反映第三方写入。
    const now = await stat(file);
    if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) {
      return { sessionUntouched: true, outcome: { ok: false, status: 409, code: SESSION_CHANGED, error: '会话刚有新活动,请重新预览再提交' } };
    }
    await writeJsonlAtomic(file, applied.newContent);
    broadcastSessionFileChange(file);
    return {
      outcome: {
        ok: true,
        result: {
          ok: true,
          changed: applied.changed,
          baseVersion: entry.baseVersion,
          resultVersion: versionOf(applied.newContent),
          backupRef,
          resultSessionId: applied.requiresNewSession ? null : sid,
          report: applied.report,
          compatibility: entry.compatibility,
        },
      },
    };
  });
}

/** 提交入口:令牌/参数/版本三道检查,同预览并发共用一次执行。 */
async function submitPreview({ op, sid, projectHash, principal, params, previewToken, baseVersion }) {
  const entry = previews.get(previewToken);
  const now = Date.now();
  if (!entry || entry.expiresAt <= now) {
    return { ok: false, status: 409, code: SESSION_PREVIEW_EXPIRED, error: '预览已失效(过期或服务已重启),请重新预览' };
  }
  if (entry.principal !== principal || entry.sid !== sid || entry.projectHash !== projectHash || entry.op !== op
    || JSON.stringify(entry.params) !== JSON.stringify(params)) {
    return { ok: false, status: 409, code: SESSION_OPERATION_CONFLICT, error: '提交参数与预览不一致,请重新预览' };
  }
  if (baseVersion !== undefined && String(baseVersion) !== entry.baseVersion) {
    return { ok: false, status: 409, code: SESSION_OPERATION_CONFLICT, error: 'baseVersion 与预览不一致,请重新预览' };
  }
  if (entry.result) return { ok: true, result: entry.result, replay: true };
  if (entry.inFlight) return await entry.inFlight; // 同预览并发:只写一次,另一个拿同一结果
  const run = (async () => {
    try { return await runSubmit(entry); } finally { entry.inFlight = null; }
  })();
  entry.inFlight = run;
  const outcome = await run;
  // 成功结果留到预览到期:同进程重放要回原结果(不二次写入)。
  if (outcome.ok) entry.result = outcome.result;
  return outcome;
}

// ── 路由 ───────────────────────────────────────────────────────────────────
function resolveOp(name) {
  return Object.prototype.hasOwnProperty.call(OPS, name) ? OPS[name] : null;
}

// r205:历史操作失败时往标准错误输出记一行,事后能查出是哪种失败(回给页面的内容不变)。只记操作名、
// 会话号前 8 位、阶段、失败代码、状态码,不记会话内容、锚点、路径与密钥。会话号取自 URL,safeId 不拦
// 换行这类字符,所以前 8 位里标识字符以外的一律换成「?」,免得混进日志。阶段按请求里的 dryRun 认:
// 只有 dryRun:true 算预览;缺省 / 非布尔这类在分阶段之前就被拒的按提交记(格式只有这两个值)。
function historyOpSid8(req) {
  return String(req.params?.sessionId ?? '').slice(0, 8).replace(/[^A-Za-z0-9_-]/g, '?') || '-';
}

function logHistoryOpFailure(req, opName, status, code) {
  const sid8 = historyOpSid8(req);
  const stage = req.body?.dryRun === true ? 'preview' : 'submit';
  console.warn(`[history-op] ${opName} sid=${sid8} stage=${stage} code=${code || '-'} status=${status}`);
}

// r206:已经回过页面之后才抛错 —— 页面已拿到这次的结果(成功或失败已记过),不再回 500(响应头已发,再发会抛错),
// 也不记 [history-op] 失败行(否则多记一次并不存在的失败)。只留一行诊断:操作名、会话号前 8 位、错误代码或类名
// (只留标识字符;不记错误原文,原文里可能有路径)。
function logHistoryOpAfterResponse(req, opName, err) {
  const kind = String(err?.code || err?.name || '-').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?');
  console.warn(`历史操作已回过页面之后出错 op=${opName} sid=${historyOpSid8(req)} err=${kind}`);
}

async function handleHistoryOp(req, res, opName, dryRunFlag) {
  const failOp = (status, code, error, detail, trust) => {
    logHistoryOpFailure(req, opName, status, code);
    return fail(res, status, code, error, detail, trust);
  };
  const def = resolveOp(opName);
  if (!def) return failOp(404, SESSION_NOT_FOUND, '未知的历史操作');
  const body = req.body || {};
  const sid = req.params.sessionId;
  const projectHash = typeof body.projectHash === 'string' ? body.projectHash.trim() : '';
  // 非法身份/参数一律 400(先验身份,再验 dryRun 与业务参数 —— 缺 dryRun 绝不落进执行分支)。
  if (!safeId(sid) || !safeId(projectHash) || !projectHash) {
    return failOp(400, SESSION_INVALID_INPUT, 'projectHash 与 sessionId 必填且必须是合法标识');
  }
  const dryRun = body.dryRun;
  if (typeof dryRun !== 'boolean') {
    return failOp(400, SESSION_INVALID_INPUT, 'dryRun 必须是布尔值(true=只预览,false=提交)');
  }
  const parsed = parseHistoryParams(opName, body);
  if (!parsed.ok) return failOp(400, SESSION_INVALID_INPUT, parsed.error);
  // r217 接口 3.6:改写或复制整份记录的操作,在参数校验之后、读计划之前查待生效回退点(预览与提交都查)
  if (def.rewritesWholeRecord && await liveRewindPointOf(sid, sessionFile(projectHash, sid))) {
    return failOp(409, REWIND_PENDING_CODE, REWIND_PENDING_ERROR);
  }
  const principal = principalOf(req);

  if (dryRun) {
    if (dryRunFlag === 'get') return failOp(400, SESSION_INVALID_INPUT, 'dryRun 预览必须用 POST 提交参数');
    // 预览请求的连接断开(应答还没写完就关了)时中止它起的校验;合并后还有别的请求在等同一个结果时由闸门保留进程
    const disconnected = new AbortController();
    const onClose = () => { if (!res.writableEnded) disconnected.abort(); };
    res.once('close', onClose);
    let out;
    try {
      // r228(方案 1.2a):对话回退的预览会起校验进程续接这个会话(rewind-probe.js),进会话锁(排队超过 30 秒回 503 SESSION_OP_BUSY);
      // 其余操作的预览只读记录,不进锁。
      const preview = () => createPreview({ op: opName, sid, projectHash, principal, params: parsed.params, probe: parsed.probe === true, signal: disconnected.signal });
      out = await (def.native ? withHistoryOpLock(sid, projectHash, 'history-preview', preview) : preview());
    } finally {
      res.off('close', onClose);
    }
    if (!out.ok) return failOp(out.status, out.code, out.error, out.detail, out.trust);
    return res.json(out.payload);
  }
  if (typeof body.previewToken !== 'string' || !body.previewToken) {
    return failOp(400, SESSION_INVALID_INPUT, '提交需要 previewToken(先用 dryRun:true 预览)');
  }
  if (body.baseVersion === undefined || body.baseVersion === null || body.baseVersion === '') {
    return failOp(400, SESSION_INVALID_INPUT, '提交需要 baseVersion(取预览响应里的值)');
  }
  const out = await submitPreview({
    op: opName, sid, projectHash, principal, params: parsed.params,
    previewToken: body.previewToken, baseVersion: body.baseVersion,
  });
  if (!out.ok) return failOp(out.status, out.code, out.error, out.detail, out.trust);
  try { cancelSessionPredict(sid); } catch {}
  return res.json(out.result);
}

// 五个历史操作统一入口。实际提交一律 POST + dryRun:false。
for (const opName of HISTORY_OP_NAMES) {
  router.post(`/sessions/:sessionId/${opName}`, async (req, res) => {
    try {
      await handleHistoryOp(req, res, opName, 'post');
    } catch (err) {
      if (res.headersSent) { logHistoryOpAfterResponse(req, opName, err); return; }
      logHistoryOpFailure(req, opName, 500, 'SESSION_OPERATION_FAILED');
      fail(res, 500, 'SESSION_OPERATION_FAILED', '历史操作失败');
    }
  });
}

/**
 * GET /api/sessions/:sessionId/repair-official-compat?projectHash=... — 只读体检。
 * 200 {changed,report,compatibility};不关进程、不生成摘要、不写备份。
 * projectHash 可省(旧调用点按 sid 反查项目目录),给了就必须合法。
 */
router.get('/sessions/:sessionId/repair-official-compat', async (req, res) => {
  try {
    const sid = req.params.sessionId;
    if (!safeId(sid)) return fail(res, 400, SESSION_INVALID_INPUT, 'sessionId 非法');
    const projectHash = req.query.projectHash;
    if (projectHash !== undefined && !safeId(String(projectHash))) {
      return fail(res, 400, SESSION_INVALID_INPUT, 'projectHash 非法');
    }
    const file = projectHash ? sessionFile(String(projectHash), sid) : await findSessionFile(sid);
    if (!file) return fail(res, 404, SESSION_NOT_FOUND, '会话不存在');
    let raw;
    try { raw = await readFile(file, 'utf-8'); }
    catch { return fail(res, 404, SESSION_NOT_FOUND, '会话不存在'); }
    const { report } = repairOfficialCompat(String(raw).split('\n'));
    const changed = !!(report.emptyText || report.emptyThinking || report.droppedLines || report.relinked);
    // wouldChange 是旧前端的兼容字段(与 changed 同义),新前端读 changed/compatibility。
    res.json({ ok: true, changed, report, compatibility: 'compatible', wouldChange: changed });
  } catch (err) {
    console.warn(`[history-op] repair-official-compat sid=${historyOpSid8(req)} err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    fail(res, 500, 'SESSION_OPERATION_FAILED', '服务内部错误');
  }
});

/**
 * GET /api/sessions/:sessionId/backups/:backupRef — 历史操作备份副本的**元数据**,只读。
 *
 * 【为什么不再回正文(V0.2.x 实修)】旧实现把整份副本原文当 content 字段回,前端塞进 <pre>
 * —— 16.9MB 会话实测:接口 54ms 出 17.8MB payload,前端 JSON.parse 51ms,<pre> 排版 11.9s、
 * 界面 38.1s 对任何操作没应答(正文 347 万 px 高)。副本本身有价值(读文件管理器里的真文件即可),
 * 但"把整份原文送进浏览器"这条路径没有任何用户价值 → 砍掉。正文一律不进 HTTP 响应。
 * 无恢复/覆盖副作用;越权 403,对象不存在 404。
 */
router.get('/sessions/:sessionId/backups/:backupRef', async (req, res) => {
  try {
    const sid = req.params.sessionId;
    const backupRef = req.params.backupRef;
    if (!safeId(sid) || !/^[A-Za-z0-9_-]{1,128}$/.test(backupRef)) {
      return fail(res, 400, SESSION_INVALID_INPUT, '备份引用非法');
    }
    let entry = backups.get(backupRef);
    let missReason = null;
    // 登记表没有 → 服务端重启过而已(文件还在磁盘上),按 ref 把登记找回来再走正常路径。
    if (!entry) ({ entry, reason: missReason } = await recoverBackup(backupRef, sid, principalOf(req)));
    // 越权与不存在分开:对象在,但不是本主体的 → 403(与 404 不同,便于诊断)。
    if (entry && entry.principal !== principalOf(req)) {
      return fail(res, 403, 'SESSION_FORBIDDEN', '无权读取该备份');
    }
    if (!entry || entry.sid !== sid) return fail(res, 404, SESSION_NOT_FOUND, backupMissingText(missReason));
    let bytes;
    try { bytes = (await stat(entry.path)).size; }
    catch { return fail(res, 404, SESSION_NOT_FOUND, backupMissingText('file-missing')); }
    res.json({
      ok: true,
      backupRef,
      sessionId: sid,
      projectHash: entry.projectHash,
      createdAt: new Date(entry.at).toISOString(),
      bytes,
      // 只给展示用文件名,不给完整路径:前端拿不到服务器目录结构,路径一律由服务端自持。
      fileName: basename(entry.path),
    });
  } catch (err) {
    console.warn(`[history-op] backups-get sid=${historyOpSid8(req)} err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    fail(res, 500, 'SESSION_OPERATION_FAILED', '备份读取失败');
  }
});

/**
 * POST /api/sessions/:sessionId/backups/:backupRef/reveal — 在系统文件管理器中定位备份文件。
 * 路径**只**从服务端备份登记表(backups.get(ref))取,不接受客户端传的任何路径(防路径穿越);
 * 重启后登记表是空的 → 先按 ref 恢复(见 recoverBackup,路径仍由服务端自己推),不报"不存在";
 * 身份口径与 GET 备份一致(越权 403、对象不存在 404)。
 * mac `open -R` 高亮该文件,win `explorer /select,`(成功也常以非零退出码结束,不当失败
 * —— memory Win 三坑),其余平台 xdg-open 打开所在目录。数组传参不拼命令串。
 * 远程/手机访问时作用在服务器本机(与 /settings/reveal、/reveal-path 同预期)。
 */
router.post('/sessions/:sessionId/backups/:backupRef/reveal', async (req, res) => {
  try {
    const sid = req.params.sessionId;
    const backupRef = req.params.backupRef;
    if (!safeId(sid) || !/^[A-Za-z0-9_-]{1,128}$/.test(backupRef)) {
      return fail(res, 400, SESSION_INVALID_INPUT, '备份引用非法');
    }
    let entry = backups.get(backupRef);
    let missReason = null;
    // 同 GET:重启后登记表是空的,但备份文件还在磁盘上 → 按 ref 恢复登记,别报成"不存在"。
    if (!entry) ({ entry, reason: missReason } = await recoverBackup(backupRef, sid, principalOf(req)));
    if (entry && entry.principal !== principalOf(req)) {
      return fail(res, 403, 'SESSION_FORBIDDEN', '无权访问该备份');
    }
    if (!entry || entry.sid !== sid) return fail(res, 404, SESSION_NOT_FOUND, backupMissingText(missReason));
    if (!existsSync(entry.path)) return fail(res, 404, SESSION_NOT_FOUND, backupMissingText('file-missing'));
    await revealInFileManager(entry.path, { isDir: false });
    res.json({ ok: true });
  } catch (err) {
    console.warn(`[history-op] backups-reveal sid=${historyOpSid8(req)} err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    fail(res, 500, 'SESSION_OPERATION_FAILED', '打开备份位置失败');
  }
});

// 单测用:备份写入 + 重启后的登记恢复 + 404 文案。三者的耦合点就是 ref 形态(时刻+令牌),
// 拆开测不出「ref 与文件名同源」这条不变量 —— 它一旦走散,重启后就再也找不回备份。
export { writeHistoryBackup as __writeHistoryBackup, recoverBackup as __recoverBackup, backupMissingText as __backupMissingText };
export { runWithHistoryBackup as __runWithHistoryBackup };

// 单测用:清空预览/备份登记表(不导出给产品路径)。
export function __resetHistoryStores() {
  previews.clear();
  backups.clear();
}

export default router;
