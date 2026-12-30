// r228(接口 3.2.1–3.2.3;方案 1.2、1.2a、1.3、1.5、1.6、1.12):文件还原的三个接口。
//   POST /api/sessions/:sessionId/rewind-files      整轮预演 / 真还原(命令行原生 rewindFiles)
//   GET  /api/sessions/:sessionId/file-checkpoints  检查点列表
//   POST /api/sessions/:sessionId/restore-file      单个文件恢复到那一轮之前(按命令行的备份由 CC-GUI 写回)
// 执行者选择在这里:先试本会话的常驻进程(chat.js 的 rewindFilesOnLiveSlot;返回 null = 没有可用的),再起续接进程
// (services/native-file-rewind.js 的 withSideRewind)。真还原先在同一执行者上预演、核对清单哈希,一致才还原;常驻进程在预演之后
// 不可用了,改到续接进程上从预演重来。3.2.1、3.2.3 进会话锁(services/session-op-lock.js):排队超过 30 秒 503;出队后回合在跑
// 409 SESSION_RUNNING(预演除外)、本后端以外的命令行进程在用 409 SESSION_IN_USE。执行者超时或中止时由执行者自己先终止再返回,
// 锁在那之后才放。
// 日志(方案 R12):只记操作名、会话编号前 8 位、错误代码、原因类别与文件数;命令行「没有备份」一类的原文另记(只进日志);
// 执行失败的 detail(命令行报错原文,可能含路径)不进响应也不进日志。
import { Router } from 'express';
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseJsonl } from '../utils/jsonl-parser.js';
import { isSessionIdShape, readCurrentBranch, wellFormedRewindPoint, cwdFromHead } from '../services/session-reader.js';
import { branchFilter, isPromptLine, normUuid } from '../utils/session-branch.js';
import { isRefId } from '../utils/message-anchor.js';
import { withSessionOp } from '../services/session-op-lock.js';
import { withSideRewind, isCheckpointMissingText, SIDE_REWIND_TIMEOUT_MS } from '../services/native-file-rewind.js';
import { workspaceTrustGate } from '../services/workspace-trust.js';
import { listFileCheckpoints, planFileRestore, applyFileRestore, selectRewindCwd } from '../services/file-history-restore.js';
import { rewindFilesOnLiveSlot, rewindProbeLaunch, LIVE_REWIND_TIMEOUT_MS } from './chat.js';
import { isCuaRuntimePath } from '../computer-use/cu-common.js';
import { isManagedBrowserProtectedPath } from '../utils/managed-browser-guard.js';
import { safeId } from './sessions.js';
import { cancelSessionPredict } from '../services/input-predict.js';

const INVALID = 'SESSION_INVALID_INPUT';
const DRY_RUN_ERROR = 'dryRun 必须是布尔值(true=只预演,false=还原)';
const EXPECTED_HASH_ERROR = 'expectedHash 必须是预演返回的 previewHash';
const FILE_ERROR = 'file 必须是绝对路径';
const FILE_PATH_MAX = 4096;
const HASH_RE = /^[0-9a-f]{16}$/;
const SESSION_NOT_FOUND = Object.freeze({ status: 404, code: 'SESSION_NOT_FOUND', error: '会话不存在' });
const MESSAGE_NOT_FOUND = Object.freeze({ status: 404, code: 'MESSAGE_NOT_FOUND', error: '这条消息不在当前对话里，或不是用户提问' });
const REWIND_BUSY = Object.freeze({ status: 503, code: 'FILE_REWIND_BUSY', error: '同时在还原的会话太多，请稍后再试' });
const HISTORY_READ_FAILED = Object.freeze({ status: 500, code: 'FILE_HISTORY_READ_FAILED', error: '读取会话记录失败' });
const BACKUP_MISSING_ERROR = '这一轮没有这个文件的备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮，或备份已被清理），无法单独恢复';
// 命令行对「这一轮没有文件备份」的两种原文与其他任何 canRewind:false 原文,对外都是这一句(方案 1.10;原文只进日志)
const CHECKPOINT_MISSING = Object.freeze({ code: 'FILE_CHECKPOINT_MISSING', error: '这一轮没有文件备份' });
const READ_FAILED_REASON = '读取会话记录失败';

const DEFAULT_DEPS = Object.freeze({
  configDir: () => path.join(homedir(), '.claude'),
  withSessionOp,
  liveRewind: (sessionId, messageUuid, opts) => rewindFilesOnLiveSlot(sessionId, messageUuid, opts),
  sideRewind: withSideRewind,
  sideLaunch: rewindProbeLaunch,
  trustGate: workspaceTrustGate, // r249a:起续接进程前的工作区信任判定
  liveTimeoutMs: LIVE_REWIND_TIMEOUT_MS,
  sideTimeoutMs: SIDE_REWIND_TIMEOUT_MS,
});

// 清单哈希(接口 3.2.1):按字符串排序后用换行连接,取 sha256 的前 16 位小写十六进制
export const previewHashOf = (files) => createHash('sha256').update([...files].sort().join('\n')).digest('hex').slice(0, 16);

const http = (status, body) => ({ http: { status, body } });
const errorHttp = (f) => http(f.status, { ok: false, code: f.code, error: f.error });
const invalidHttp = (error) => http(400, { ok: false, code: INVALID, error });
const runningHttp = (error) => http(409, { ok: false, code: 'SESSION_RUNNING', error });
const rewindFailedHttp = (reason, partial) => http(500, { ok: false, code: 'FILE_REWIND_FAILED', error: `文件还原没有完成：${reason}`, partial: partial === true });
const restoreFailedHttp = (reason) => http(500, { ok: false, code: 'FILE_RESTORE_FAILED', error: `恢复没有完成：${reason}` });
const sid8 = (sessionId) => String(sessionId).slice(0, 8).replace(/[^A-Za-z0-9_-]/g, '?');
function logOp(op, sessionId, code, extra = '') {
  console.warn(`[file-rewind] ${op} sid=${sid8(sessionId)} code=${code}${extra}`);
}
// 命令行「没有备份」一类的原文:只进日志,压成一行、截到 200 字
const cliTextForLog = (text) => JSON.stringify(String(text ?? '').slice(0, 200));

// ── 公共部分(接口 3.2 公共约定)────────────────────────────────────────────────────────────────────
// sessionId、projectHash(与 messageUuid,给了 needMessage 时)的形态。→ { sessionId, projectHash, file } | { error }
function baseInput(d, req, projectHash, { messageUuid, needMessage }) {
  // R228-SEC-1:统一转小写再校验与拼路径,与落盘文件名的大小写一致。
  const raw = req.params.sessionId;
  const sessionId = typeof raw === 'string' ? raw.toLowerCase() : raw;
  if (!isSessionIdShape(sessionId)) return { error: 'sessionId 必须是会话编号' };
  if (typeof projectHash !== 'string' || !projectHash || !safeId(projectHash)) return { error: 'projectHash 必填且必须是合法标识' };
  if (needMessage && !isRefId(messageUuid)) return { error: 'messageUuid 必须是 1 到 128 位字母、数字、_ 或 -' };
  return { sessionId, projectHash, file: path.join(d.configDir(), 'projects', projectHash, `${sessionId}.jsonl`) };
}
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

// 会话记录在不在:不在 → 'missing';在但取不了状态(权限等)→ 'unreadable';否则 null
async function sessionFileState(file) {
  try {
    await stat(file);
    return null;
  } catch (e) {
    return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? 'missing' : 'unreadable';
  }
}

// 整份读一遍会话记录,得出页面读历史那份视图(当前分支筛选、有效回退点之后不显示,与 getSessionMessages 同一取法)。
// 登记读取与检查点列表都用这一遍的结果(方案 1.12)。读不了抛错(ENOENT = 会话记录在排队期间被删了)。
async function readSessionView(sessionId, file) {
  const records = await parseJsonl(file);
  const sdkMessages = await readCurrentBranch(sessionId, records, file);
  const view = branchFilter(records, { sdkMessages, rewindPoint: wellFormedRewindPoint(sessionId) }).records;
  return { records, view };
}

// 编号在视图里、第一次出现的那条是用户提问(不是子代理里的) → 返回落盘原始 uuid，否则 null
function findPromptDiskUuidInView(view, messageUuid) {
  const want = normUuid(messageUuid);
  if (!want) return null;
  const r = view.find((x) => x && typeof x === 'object' && normUuid(x.uuid) === want);
  if (!r || r.isSidechain === true || !isPromptLine(r)) return null;
  return typeof r.uuid === 'string' && r.uuid ? r.uuid : null;
}

// ── 执行者选择(方案 1.2)────────────────────────────────────────────────────────────────────────────
// flow(exec):在一个执行者上做完预演(以及需要时的真还原);exec(dryRun) → 执行结果(native-file-rewind.js 的形态),常驻进程不可用时
// 为 null,flow 随之返回 null。先在常驻进程上跑 flow;返回 null 再起续接进程,在它上面从头跑一遍。
// cwd = 续接进程的工作目录,调用方给会话工作目录(cwdFromHead:第一条带 cwd 的记录,与常驻进程的启动目录一致)。命令行按进程的
// 工作目录展开备份登记里的相对路径,登记又以启动目录为基准;给最后一条的 cwd(sdkDirOf)的话,模型中途 cd 进子目录之后预演
// 清单会错成 sub/sub/… 、真还原一个文件也不动(.devflow/SECURITY-r228-native-checkpoint.md 末尾实测)。
// → flow 的返回值 | { busy:true }(续接进程没有名额)| { failed }(会话记录里没有工作目录,起不了续接进程)
async function withExecutor(d, { sessionId, messageUuid, cwd, records }, flow) {
  const live = await flow((dryRun) => d.liveRewind(sessionId, messageUuid, { dryRun, timeoutMs: d.liveTimeoutMs }), cwd);
  if (live !== null) return live;
  // r268 (R228-8): 起续接进程前按本轮备份登记的 realParentDir 核验并挑出匹配的会话工作目录；对不上直接 409，不起进程。
  const picked = await selectRewindCwd(records, messageUuid);
  if (!picked.ok) {
    logOp('rewind-cwd', sessionId, picked.code, ` status=${picked.status || 409}`);
    return http(picked.status || 409, { ok: false, code: picked.code, error: picked.error });
  }
  const sideCwd = picked.cwd;
  if (typeof sideCwd !== 'string' || !path.isAbsolute(sideCwd)) {
    return { failed: { ok: false, kind: 'failed', reason: 'spawn', error: '会话记录里没有工作目录', partial: false } };
  }
  // r249a:续接进程在会话工作目录里起命令行(还原的是这个工作区里的文件);工作区未信任时不起,回 403。已信任时这一步顺带
  // 把判定写进缓存,起进程的同步检查(launch-gate.js)随之放行。常驻进程那条路不起新进程,不在这里判。
  const deny = await d.trustGate(sideCwd);
  if (deny) return http(deny.status, deny.body);
  const { env, claudePath } = d.sideLaunch(sideCwd);
  const side = await d.sideRewind({ sessionId, cwd: sideCwd, env, claudePath, timeoutMs: d.sideTimeoutMs },
    (rewind) => flow((dryRun) => rewind(messageUuid, { dryRun }), sideCwd));
  return side && side.busy === true ? { busy: true } : side;
}

// ── 3.2.1 rewind-files ──────────────────────────────────────────────────────────────────────────────
// 在一个执行者上:预演 → (真还原时)核对清单哈希 → 清单非空才真还原。→ { http } | { failed } | null(常驻进程不可用)
async function rewindFilesFlow(exec, { dryRun, expectedHash, sessionId, cwd }) {
  const pre = await exec(true);
  if (pre === null) return null;
  if (!pre.ok) return pre.kind === 'running' ? runningHttp('会话正在回复，请先停止再还原文件') : { failed: pre };
  const r = pre.result;
  if (!r.canRewind) {
    logOp('rewind-files', sessionId, CHECKPOINT_MISSING.code, ` stage=preview cli=${cliTextForLog(r.error)}`);
    return dryRun ? http(200, { ok: true, canRewind: false, ...CHECKPOINT_MISSING }) : http(409, { ok: false, ...CHECKPOINT_MISSING });
  }
  const files = r.filesChanged;
  // r250 安全修复(第 3 轮):与 restore-file 同一道门——回退清单里任一文件落在电脑操控运行目录下时，预演与真还原都按 403 拒绝。
  // 原生文件回退会把检查点备份写回磁盘，不拦就绕过了通用文件接口对运行目录的封禁（可把 grants.json 等写回旧内容）。
  // 清单必须是字符串数组；条目按会话工作目录解析成绝对路径，末段符号链接存在时先取真实路径再判定（与 files.js 口径一致）。
  // 非字符串数组、空条目、无法解析成绝对路径、或真实路径查询出错（ENOENT/ENOTDIR 以外）都按拒绝处理（fail closed）。
  const absOf = (s) => {
    if (path.isAbsolute(s)) return s;
    return typeof cwd === 'string' && path.isAbsolute(cwd) ? path.resolve(cwd, s) : '';
  };
  let blocked = !Array.isArray(files) || !files.every((f) => typeof f === 'string' && f.length > 0);
  if (!blocked) {
    for (const f of files) {
      const abs = absOf(f);
      if (!abs) { blocked = true; break; }
      let real = abs;
      try {
        real = realpathSync(abs);
      } catch (e) {
        if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) { blocked = true; break; }
      }
      if (isCuaRuntimePath(real) || isManagedBrowserProtectedPath(abs) || isManagedBrowserProtectedPath(real)) { blocked = true; break; }
    }
  }
  if (blocked) {
    logOp('rewind-files', sessionId, 'FILE_REWIND_REJECTED', ' status=403 reason=cu-runtime');
    return http(403, { ok: false, code: 'FILE_REWIND_REJECTED', error: '该路径属于电脑操控运行目录,不提供访问' });
  }
  const previewHash = previewHashOf(files);
  if (dryRun) return http(200, { ok: true, canRewind: true, files, previewHash, insertions: r.insertions, deletions: r.deletions });
  if (previewHash !== expectedHash) {
    logOp('rewind-files', sessionId, 'FILE_REWIND_CHANGED', ` files=${files.length}`);
    return http(409, { ok: false, code: 'FILE_REWIND_CHANGED', error: '要还原的文件在确认之后有变化，请重新确认', files, previewHash });
  }
  if (!files.length) return http(200, { ok: true, restored: false, files: [] });
  const real = await exec(false);
  if (real === null) return null;
  if (!real.ok) return real.kind === 'running' ? runningHttp('会话正在回复，请先停止再还原文件') : { failed: real };
  if (real.result.canRewind !== true) {
    // 命令行以「没有备份」拒绝真还原(outcomeOfRejection 归成 canRewind:false)→ 与预演同一种 409;其余 canRewind:false =
    // 命令行报告这次还原失败(sdk.d.ts:每个要还原的文件都失败时整次失败),拿到了结果,partial:false
    if (isCheckpointMissingText(real.result.error)) {
      logOp('rewind-files', sessionId, CHECKPOINT_MISSING.code, ` stage=restore cli=${cliTextForLog(real.result.error)}`);
      return http(409, { ok: false, ...CHECKPOINT_MISSING });
    }
    logOp('rewind-files', sessionId, 'FILE_REWIND_FAILED', ` reason=cli-refused cli=${cliTextForLog(real.result.error)}`);
    return rewindFailedHttp('命令行报错', false);
  }
  logOp('rewind-files', sessionId, 'OK', ` restored files=${files.length} skippedLinks=${real.result.skippedLinks}`);
  return http(200, { ok: true, restored: true, files, skippedLinks: real.result.skippedLinks });
}

// 锁内:读视图 → MESSAGE_NOT_FOUND → 执行者。→ { http }
async function rewindFilesLocked(d, { sessionId, file, messageUuid, dryRun, expectedHash }) {
  let read;
  try {
    read = await readSessionView(sessionId, file);
  } catch (e) {
    if (e?.code === 'ENOENT') return errorHttp(SESSION_NOT_FOUND);
    logOp('rewind-files', sessionId, 'FILE_REWIND_FAILED', ' reason=read');
    return rewindFailedHttp(READ_FAILED_REASON, false);
  }
  const diskUuid = findPromptDiskUuidInView(read.view, messageUuid);
  if (!diskUuid) return errorHttp(MESSAGE_NOT_FOUND);
  const cwd = cwdFromHead(read.records);
  const out = await withExecutor(d, { sessionId, messageUuid: diskUuid, cwd, records: read.records },
    (exec, execCwd) => rewindFilesFlow(exec, { dryRun, expectedHash, sessionId, cwd: execCwd }));
  if (out.busy) {
    logOp('rewind-files', sessionId, REWIND_BUSY.code);
    return errorHttp(REWIND_BUSY);
  }
  if (out.failed) {
    logOp('rewind-files', sessionId, 'FILE_REWIND_FAILED', ` reason=${out.failed.reason} partial=${out.failed.partial === true} dryRun=${dryRun}`);
    return rewindFailedHttp(out.failed.error, out.failed.partial);
  }
  return out;
}

// ── 3.2.3 restore-file ──────────────────────────────────────────────────────────────────────────────
// 只预演(与 3.2.1 的预演相同)。→ { files } | { missing } | { failed } | null(常驻进程不可用)
async function restorePreviewFlow(exec) {
  const pre = await exec(true);
  if (pre === null) return null;
  if (!pre.ok) return { failed: pre };
  if (!pre.result.canRewind) return { missing: pre.result.error || '' };
  return { files: pre.result.filesChanged };
}

// 锁内,判定顺序按接口 3.2.3:(400、409 SESSION_RUNNING 已在前面)→ 403 工作区外 → 404 / 500(登记与预演)→ 403 链接、目录已变
// → 200 unchanged → 写盘。消息不在视图里或不是用户提问的 404 放在 403 之前(公共约定,判定顺序里没排它)。→ { http }
async function restoreFileLocked(d, { sessionId, file, messageUuid, target }) {
  let read;
  try {
    read = await readSessionView(sessionId, file);
  } catch (e) {
    if (e?.code === 'ENOENT') return errorHttp(SESSION_NOT_FOUND);
    logOp('restore-file', sessionId, 'FILE_RESTORE_FAILED', ' reason=read');
    return restoreFailedHttp(READ_FAILED_REASON);
  }
  const diskUuid = findPromptDiskUuidInView(read.view, messageUuid);
  if (!diskUuid) return errorHttp(MESSAGE_NOT_FOUND);
  const planned = await planFileRestore({ records: read.records, sessionId, messageUuid: diskUuid, file: target, configDir: d.configDir() });
  if (!planned.ok) {
    logOp('restore-file', sessionId, planned.code, ` status=${planned.status}`);
    return errorHttp(planned);
  }
  // r250 安全修复(第 2 轮建议 6):计划恢复的目标落在电脑操控运行目录时按 403 拒绝(错误形状同本路由既有拒绝)。
  if (isCuaRuntimePath(planned.plan.target) || isManagedBrowserProtectedPath(planned.plan.target)) {
    logOp('restore-file', sessionId, 'FILE_RESTORE_REJECTED', ' status=403 reason=cu-runtime');
    return errorHttp({ status: 403, code: 'FILE_RESTORE_REJECTED', error: '该路径属于电脑操控运行目录,不提供访问' });
  }
  const pv = await withExecutor(d, { sessionId, messageUuid: diskUuid, cwd: cwdFromHead(read.records), records: read.records }, restorePreviewFlow);
  if (pv.http) return pv; // r249a:工作区未信任(403)
  if (pv.busy) {
    logOp('restore-file', sessionId, REWIND_BUSY.code);
    return errorHttp(REWIND_BUSY);
  }
  if (pv.failed) {
    logOp('restore-file', sessionId, 'FILE_RESTORE_FAILED', ` reason=${pv.failed.reason}`);
    return restoreFailedHttp(pv.failed.error);
  }
  if (pv.missing !== undefined) {
    logOp('restore-file', sessionId, 'FILE_BACKUP_MISSING', ` stage=preview cli=${cliTextForLog(pv.missing)}`);
    return http(404, { ok: false, code: 'FILE_BACKUP_MISSING', error: BACKUP_MISSING_ERROR });
  }
  const applied = await applyFileRestore(planned.plan, { previewFiles: pv.files });
  if (!applied.ok) {
    logOp('restore-file', sessionId, applied.code, ` status=${applied.status}`);
    return errorHttp(applied);
  }
  logOp('restore-file', sessionId, 'OK', ` action=${applied.action}`);
  return http(200, { ok: true, action: applied.action });
}

// 锁给的拒绝(503 SESSION_OP_BUSY、409 SESSION_RUNNING、409 SESSION_IN_USE)或锁内的结果 → 应答
function sendOutcome(res, op, sessionId, out) {
  if (out && out.http) return res.status(out.http.status).json(out.http.body);
  logOp(op, sessionId, out?.code || 'UNKNOWN', ` status=${out?.status}`);
  return res.status(out?.status || 500).json({ ok: false, code: out?.code || 'FILE_REWIND_FAILED', error: out?.error || '文件还原没有完成：服务端出错' });
}
const errClass = (err) => String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?');

/** 路由。deps 只供单测替换(锁、执行者、配置目录、限时),产品用默认值。 */
export function createFileRewindRouter(deps = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const router = Router();

  router.post('/sessions/:sessionId/rewind-files', async (req, res) => {
    const op = 'rewind-files';
    try {
      const body = bodyOf(req);
      const base = baseInput(d, req, body.projectHash, { messageUuid: body.messageUuid, needMessage: true });
      if (base.error) return sendOutcome(res, op, '-', invalidHttp(base.error));
      if (typeof body.dryRun !== 'boolean') return sendOutcome(res, op, '-', invalidHttp(DRY_RUN_ERROR));
      const dryRun = body.dryRun;
      if (!dryRun && !(typeof body.expectedHash === 'string' && HASH_RE.test(body.expectedHash))) {
        return sendOutcome(res, op, '-', invalidHttp(EXPECTED_HASH_ERROR));
      }
      const { sessionId, file } = base;
      const state = await sessionFileState(file);
      if (state === 'missing') return sendOutcome(res, op, sessionId, errorHttp(SESSION_NOT_FOUND));
      if (state === 'unreadable') return sendOutcome(res, op, sessionId, rewindFailedHttp(READ_FAILED_REASON, false));
      const ctx = { sessionId, file, messageUuid: body.messageUuid, dryRun, expectedHash: dryRun ? null : body.expectedHash };
      const out = await d.withSessionOp(file, dryRun ? 'rewind-preview' : 'rewind-files', () => rewindFilesLocked(d, ctx));
      if (!dryRun && out?.status === 200) {
        try { cancelSessionPredict(sessionId); } catch {}
      }
      return sendOutcome(res, op, sessionId, out);
    } catch (err) {
      logOp(op, typeof req.params?.sessionId === 'string' ? req.params.sessionId.toLowerCase() : req.params?.sessionId,'FILE_REWIND_FAILED', ` reason=server err=${errClass(err)}`);
      if (!res.headersSent) res.status(500).json({ ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：服务端出错', partial: false });
    }
  });

  router.get('/sessions/:sessionId/file-checkpoints', async (req, res) => {
    const op = 'file-checkpoints';
    try {
      const base = baseInput(d, req, req.query?.projectHash, { needMessage: false });
      if (base.error) return sendOutcome(res, op, '-', invalidHttp(base.error));
      const { sessionId, file } = base;
      const state = await sessionFileState(file);
      if (state === 'missing') return sendOutcome(res, op, sessionId, errorHttp(SESSION_NOT_FOUND));
      if (state === 'unreadable') return sendOutcome(res, op, sessionId, errorHttp(HISTORY_READ_FAILED));
      let read;
      try {
        read = await readSessionView(sessionId, file);
      } catch (e) {
        if (e?.code === 'ENOENT') return sendOutcome(res, op, sessionId, errorHttp(SESSION_NOT_FOUND));
        logOp(op, sessionId, HISTORY_READ_FAILED.code, ` err=${errClass(e)}`);
        return sendOutcome(res, op, sessionId, errorHttp(HISTORY_READ_FAILED));
      }
      return res.json({ ok: true, entries: listFileCheckpoints(read.view) });
    } catch (err) {
      logOp(op, typeof req.params?.sessionId === 'string' ? req.params.sessionId.toLowerCase() : req.params?.sessionId,HISTORY_READ_FAILED.code, ` reason=server err=${errClass(err)}`);
      if (!res.headersSent) res.status(500).json({ ok: false, code: HISTORY_READ_FAILED.code, error: HISTORY_READ_FAILED.error });
    }
  });

  router.post('/sessions/:sessionId/restore-file', async (req, res) => {
    const op = 'restore-file';
    try {
      const body = bodyOf(req);
      const base = baseInput(d, req, body.projectHash, { messageUuid: body.messageUuid, needMessage: true });
      if (base.error) return sendOutcome(res, op, '-', invalidHttp(base.error));
      const target = body.file;
      if (typeof target !== 'string' || !path.isAbsolute(target) || target.length > FILE_PATH_MAX || target.includes('\0')) {
        return sendOutcome(res, op, '-', invalidHttp(FILE_ERROR));
      }
      const { sessionId, file } = base;
      const state = await sessionFileState(file);
      if (state === 'missing') return sendOutcome(res, op, sessionId, errorHttp(SESSION_NOT_FOUND));
      if (state === 'unreadable') return sendOutcome(res, op, sessionId, restoreFailedHttp(READ_FAILED_REASON));
      const ctx = { sessionId, file, messageUuid: body.messageUuid, target };
      const out = await d.withSessionOp(file, 'restore-file', () => restoreFileLocked(d, ctx));
      if (out?.status === 200) {
        try { cancelSessionPredict(sessionId); } catch {}
      }
      return sendOutcome(res, op, sessionId, out);
    } catch (err) {
      logOp(op, typeof req.params?.sessionId === 'string' ? req.params.sessionId.toLowerCase() : req.params?.sessionId,'FILE_RESTORE_FAILED', ` reason=server err=${errClass(err)}`);
      if (!res.headersSent) res.status(500).json({ ok: false, code: 'FILE_RESTORE_FAILED', error: '恢复没有完成：服务端出错' });
    }
  });

  return router;
}

export default createFileRewindRouter();
