// r300: 自动化任务后台执行引擎（零重造复用 chat.js、worktree-ops.js、workspace-trust.js）。
// 严格单向分层：不导入 automations-scheduler.js，通过 onSettled 回调通知调度层释放并发槽。
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  startInternalTurn,
  stopInternalTurn,
  registerSessionRuntimeHooks,
  summarizeTurnError,
} from '../routes/chat.js';
import { checkWorkspacePath, resolveProjectDirName } from '../utils/safe-path.js';
import { workspaceTrustGate, isManagedWorktreeTrustedForInternal } from './workspace-trust.js';
import { findSessionFile, AUTOMATION_MARKER_SUFFIX, isSessionIdShape, isPathInsideDir, isSafeProjectDirSegment } from './session-reader.js';
import {
  findGitRoot,
  hasGitHead,
  listWorktrees,
  createManagedWorktree,
  inspectWorktreeChanges,
  removeManagedWorktree,
  pruneWorktrees,
  sameWorktreePath,
  isSameOrSubWorktreePath,
  normPath,
  isValidCommitSha,
  worktreeContainerFor,
  normalizeWorktreePathKey,
  canonicalWorktreeLockKey,
} from './worktree-ops.js';
import {
  mutateTasksState,
  mutateRunsState,
  readRunsState,
  countRetainedWorktrees,
  computeSummary,
  readTasksState,
  toRunDto,
  toTaskSchedulePatch,
  MAX_RETAINED_WORKTREES_PER_TASK,
  MAX_RETAINED_WORKTREES_GLOBAL,
} from './automations-store.js';
import { broadcast } from '../broadcast.js';

const HARD_STOP_FALLBACK_MS = 3000;
const SESSION_BUSY_RETRY_DELAY_MS = 10_000;
const SESSION_BUSY_MAX_RETRIES = 3;
const DELETED_TASK_IDS_MAX = 512;

const activeRuns = new Map(); // runId -> ctx（含运行期内存 pid，绝不落盘、绝不对外返回）
const deletedTaskIds = new Set(); // 已删除任务防复活（FIFO 上限 512）
// r371: 跨模块工作树并发协调原语（全局固定锁序：pathLock -> mutateRunsState）
const worktreePathLocks = new Map(); // normKey -> tail Promise（尾节点完成后若仍为尾则 delete 防泄漏）
const activeDisposingPaths = new Map(); // normKey -> number（删树在途计数）
const activeWorktreePaths = new Map(); // normKey -> Set<runId>（runner 活跃路径引用计数）
let unhookRuntime = null;

// 依赖注入点（默认全部为真实模块实现，仅白盒单测可替换部分时钟/依赖）
const defaultDeps = {
  startInternalTurn,
  stopInternalTurn,
  checkWorkspacePath,
  resolveProjectDirName,
  workspaceTrustGate,
  isManagedWorktreeTrustedForInternal,
  findSessionFile,
  findGitRoot,
  hasGitHead,
  listWorktrees,
  createManagedWorktree,
  inspectWorktreeChanges,
  removeManagedWorktree,
  pruneWorktrees,
  mutateTasksState,
  mutateRunsState,
  broadcast,
  now: () => Date.now(),
  hardStopFallbackMs: HARD_STOP_FALLBACK_MS,
  sessionBusyRetryDelayMs: SESSION_BUSY_RETRY_DELAY_MS,
  sessionBusyMaxRetries: SESSION_BUSY_MAX_RETRIES,
  timeoutMsOf: (task) => Math.max(1000, (Number.isInteger(task?.timeoutMinutes) ? task.timeoutMinutes : 15) * 60_000),
};
let deps = { ...defaultDeps };

export function _setRunnerDepsForTest(overrides = null) {
  deps = overrides ? { ...defaultDeps, ...overrides } : { ...defaultDeps };
}

export function _resetRunnerStateForTest() {
  for (const ctx of activeRuns.values()) {
    if (ctx.timeoutTimer) clearTimeout(ctx.timeoutTimer);
    if (ctx.hardStopTimer) clearTimeout(ctx.hardStopTimer);
    try { ctx.abortController.abort(); } catch {}
  }
  activeRuns.clear();
  deletedTaskIds.clear();
  activeWorktreePaths.clear();
  activeDisposingPaths.clear();
  worktreePathLocks.clear();
}

/**
 * r371: 按规范化路径键串行化工作树操作，尾节点完成后若仍为尾则删除键防泄漏。
 */
export async function withWorktreePathLock(normKey, fn) {
  if (typeof normKey !== 'string' || !normKey) return fn();
  const prev = worktreePathLocks.get(normKey) || Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  const tail = prev.then(() => gate, () => gate);
  worktreePathLocks.set(normKey, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (worktreePathLocks.get(normKey) === tail) {
      worktreePathLocks.delete(normKey);
    }
  }
}

export function beginWorktreeDisposing(normKey) {
  if (typeof normKey !== 'string' || !normKey) return;
  activeDisposingPaths.set(normKey, (activeDisposingPaths.get(normKey) || 0) + 1);
}

export function endWorktreeDisposing(normKey) {
  if (typeof normKey !== 'string' || !normKey) return;
  const cur = activeDisposingPaths.get(normKey) || 0;
  if (cur <= 1) activeDisposingPaths.delete(normKey);
  else activeDisposingPaths.set(normKey, cur - 1);
}

export function isWorktreePathDisposing(normKey) {
  return Boolean(typeof normKey === 'string' && normKey && (activeDisposingPaths.get(normKey) || 0) > 0);
}

export function registerActiveWorktreePath(normKey, runId) {
  if (typeof normKey !== 'string' || !normKey || typeof runId !== 'string' || !runId) return;
  let set = activeWorktreePaths.get(normKey);
  if (!set) {
    set = new Set();
    activeWorktreePaths.set(normKey, set);
  }
  set.add(runId);
}

export function unregisterActiveWorktreePath(normKey, runId) {
  if (typeof normKey !== 'string' || !normKey || typeof runId !== 'string' || !runId) return;
  const set = activeWorktreePaths.get(normKey);
  if (!set) return;
  set.delete(runId);
  if (set.size === 0) activeWorktreePaths.delete(normKey);
}

function registerCtxWorktreeKey(ctx, normKey) {
  if (!ctx || typeof normKey !== 'string' || !normKey) return;
  if (!ctx._registeredWorktreeKeys) ctx._registeredWorktreeKeys = new Set();
  ctx._registeredWorktreeKeys.add(normKey);
  registerActiveWorktreePath(normKey, ctx.runId);
}

function unregisterCtxWorktreeKey(ctx, normKey) {
  if (!ctx || typeof normKey !== 'string' || !normKey) return;
  ctx._registeredWorktreeKeys?.delete(normKey);
  unregisterActiveWorktreePath(normKey, ctx.runId);
}

function unregisterAllCtxWorktreeKeys(ctx) {
  if (!ctx?._registeredWorktreeKeys) return;
  for (const key of ctx._registeredWorktreeKeys) {
    unregisterActiveWorktreePath(key, ctx.runId);
  }
  ctx._registeredWorktreeKeys.clear();
}

export function _getWorktreeCoordinationStateForTest() {
  return {
    lockKeys: [...worktreePathLocks.keys()],
    disposing: new Map(activeDisposingPaths),
    activePaths: new Map([...activeWorktreePaths.entries()].map(([k, s]) => [k, new Set(s)])),
  };
}

export function markTaskDeleted(taskId) {
  if (!taskId) return;
  if (deletedTaskIds.has(taskId)) deletedTaskIds.delete(taskId);
  deletedTaskIds.add(taskId);
  while (deletedTaskIds.size > DELETED_TASK_IDS_MAX) {
    const oldest = deletedTaskIds.values().next().value;
    if (oldest === undefined) break;
    deletedTaskIds.delete(oldest);
  }
}

export function isTaskDeleted(taskId) {
  return deletedTaskIds.has(taskId);
}

export function getActiveRunContext(runId) {
  return activeRuns.get(runId) || null;
}

export function getActiveRunForTask(taskId) {
  for (const ctx of activeRuns.values()) {
    if (ctx.taskId === taskId) return ctx;
  }
  return null;
}

/**
 * 检查给定工作树路径是否被任意活跃（含建树中与收尾中）自动化运行占用，供删除与清理防 TOCTOU 二次复核。
 */
export async function isWorktreePathInActiveRun(wtPath) {
  if (typeof wtPath !== 'string' || !wtPath) return false;
  const targetKeys = new Set();
  const canonKey = await canonicalWorktreeLockKey(wtPath);
  if (canonKey) targetKeys.add(canonKey);
  const syncKey = normalizeWorktreePathKey(wtPath);
  if (syncKey) targetKeys.add(syncKey);

  if (targetKeys.size > 0 && activeWorktreePaths.size > 0) {
    for (const [key, runIds] of activeWorktreePaths.entries()) {
      if (!runIds || runIds.size === 0) continue;
      const keyPrefix = key.endsWith('/') ? key : `${key}/`;
      for (const tk of targetKeys) {
        const prefix = tk.endsWith('/') ? tk : `${tk}/`;
        if (key === tk || key.startsWith(prefix) || tk.startsWith(keyPrefix)) {
          return true;
        }
      }
    }
  }
  for (const ctx of activeRuns.values()) {
    const cand = ctx.managedWorktree?.path || ctx.effectiveCwd || ctx.run?.effectiveCwd;
    if (cand && await isSameOrSubWorktreePath(cand, wtPath)) return true;
  }
  return false;
}

function keyMatches(expected, given) {
  if (typeof expected !== 'string' || typeof given !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function short6(id) {
  return String(id || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || '000000';
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve('aborted');
    const onAbort = () => {
      clearTimeout(timer);
      resolve('aborted');
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve('elapsed');
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeSummaryBroadcastPayload(tasksState, runsState) {
  return computeSummary(tasksState, runsState);
}

async function emitRunUpdated(runDto) {
  try {
    const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
    const summary = makeSummaryBroadcastPayload(tasksState, runsState);
    deps.broadcast({ type: 'automation:run-updated', run: runDto, summary });
  } catch {}
}

/**
 * 自动化 chatEntry 钩子：严格 fail-closed（PLAN §4.3 I5）。
 * 仅接管 internal?.kind === 'automation'；凭证无效/已收敛/已中止一律明确 403 拒绝，绝不返回 null 放行。
 */
export function automationChatEntry({ body, internal } = {}) {
  if (!internal || internal.kind !== 'automation') return null;
  const deny = () => ({
    reject: {
      status: 403,
      body: { ok: false, code: 'AUTO_INTERNAL_DENIED', error: '自动化内部回合凭证无效' },
    },
  });
  if (typeof internal.runId !== 'string' || typeof internal.key !== 'string') return deny();
  const ctx = activeRuns.get(internal.runId);
  if (!ctx || ctx.settled || ctx.abortController.signal.aborted || ctx.cancelReason) return deny();
  if (!keyMatches(ctx.key, internal.key)) return deny();
  return {
    prompt: body.prompt,
    tag: { automationRunId: ctx.runId, key: ctx.key },
  };
}

/**
 * r302: 为自动化产出的会话原子写入 0 字节 <sid>.jsonl.automation 侧车标记（幂等、双 lstat 非 symlink、O_CREAT|O_EXCL|O_WRONLY + POSIX O_NOFOLLOW）。
 */
export async function ensureAutomationMarker(ctx, sessionId) {
  const sid = typeof sessionId === 'string' ? sessionId.trim().toLowerCase() : '';
  if (!isSessionIdShape(sid)) return false;
  if (ctx?._markedSessions?.has(sid)) return true;

  let projectHash = typeof ctx?.run?.projectHash === 'string' ? ctx.run.projectHash : '';
  if (!projectHash && typeof ctx?.effectiveCwd === 'string' && ctx.effectiveCwd) {
    try {
      const resolved = await deps.resolveProjectDirName(ctx.effectiveCwd);
      if (typeof resolved?.name === 'string' && resolved.name) projectHash = resolved.name;
    } catch {}
  }
  if (!isSafeProjectDirSegment(projectHash)) {
    return false;
  }

  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  const projectDir = path.join(projectsDir, projectHash);
  if (!isPathInsideDir(projectDir, projectsDir)) return false;

  try {
    const dirSt = await fsp.lstat(projectDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return false;
  } catch {
    return false;
  }

  const jsonlPath = path.join(projectDir, `${sid}.jsonl`);
  if (!isPathInsideDir(jsonlPath, projectDir)) return false;
  try {
    const jsonlSt = await fsp.lstat(jsonlPath);
    if (jsonlSt.isSymbolicLink() || !jsonlSt.isFile()) return false;
  } catch {
    return false;
  }

  const markerPath = `${jsonlPath}${AUTOMATION_MARKER_SUFFIX}`;
  if (!isPathInsideDir(markerPath, projectDir)) return false;

  const markOk = () => {
    if (ctx) {
      if (!ctx._markedSessions) ctx._markedSessions = new Set();
      ctx._markedSessions.add(sid);
    }
    return true;
  };

  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0);
  try {
    const fh = await fsp.open(markerPath, flags, 0o600);
    await fh.close();
    return markOk();
  } catch (err) {
    if (err?.code === 'EEXIST') {
      try {
        const mSt = await fsp.lstat(markerPath);
        if (!mSt.isSymbolicLink() && mSt.isFile()) return markOk();
      } catch {}
      return false;
    }
    const code = String(err?.code || err?.name || 'ERR').slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '?');
    console.warn(`[automations-runner] 写入自动化会话标记失败 (${sid.slice(0, 8)}:${code})`);
    return false;
  }
}

function onAutomationTurnStart(info) {
  const runId = info?.tag?.automationRunId;
  if (!runId) return;
  const ctx = activeRuns.get(runId);
  if (!ctx || !keyMatches(ctx.key, info.tag?.key)) return;
  ctx.pid = info.pid;
  if (!ctx.settled && info.sessionId && !ctx.run.sessionId) {
    ctx.run.sessionId = info.sessionId;
    void persistRunPatch(ctx.runId, { sessionId: info.sessionId }, { broadcastUpdate: true });
    void ensureAutomationMarker(ctx, info.sessionId);
  } else if (info.sessionId) {
    void ensureAutomationMarker(ctx, info.sessionId);
  }
  // N2 竞态补停：若在 pid 回填前已触发中止/超时/收敛，立即补发硬停
  if (ctx.cancelReason || ctx.abortController.signal.aborted || ctx.settled) {
    try { deps.stopInternalTurn(info.pid, { hard: true, allTasks: true }); } catch {}
  }
}

function onAutomationSessionBound(info) {
  const runId = info?.tag?.automationRunId;
  if (!runId) return;
  const ctx = activeRuns.get(runId);
  if (!ctx || ctx.settled || !keyMatches(ctx.key, info.tag?.key)) return;
  if (info.sessionId && ctx.run.sessionId !== info.sessionId) {
    ctx.run.sessionId = info.sessionId;
    void persistRunPatch(ctx.runId, { sessionId: info.sessionId }, { broadcastUpdate: true });
  }
  if (info.sessionId) void ensureAutomationMarker(ctx, info.sessionId);
}

function onAutomationTurnEnd(info) {
  const runId = info?.tag?.automationRunId;
  if (!runId) return;
  const ctx = activeRuns.get(runId);
  if (!ctx || !keyMatches(ctx.key, info.tag?.key)) return;
  if (info.sessionId && !ctx.run.sessionId) {
    ctx.run.sessionId = info.sessionId;
  }
  if (ctx.run.sessionId) void ensureAutomationMarker(ctx, ctx.run.sessionId);
  const denyCount = Number.isInteger(info.headlessDenyCount) ? info.headlessDenyCount : 0;
  void settleRun(ctx, {
    outcome: info.outcome,
    resultSummary: info.resultSummary ?? null,
    errorSummary: info.errorSummary ?? null,
    headlessDenyCount: denyCount,
  });
}

/**
 * 向 chat.js 注册自动化运行时钩子（幂等；进程启动时调用一次）。
 */
export function installAutomationsRuntime() {
  if (unhookRuntime) return unhookRuntime;
  unhookRuntime = registerSessionRuntimeHooks({
    chatEntry: automationChatEntry,
    turnStart: onAutomationTurnStart,
    sessionBound: onAutomationSessionBound,
    turnEnd: onAutomationTurnEnd,
  });
  return unhookRuntime;
}

async function persistRunPatch(runId, patch, { broadcastUpdate = false } = {}) {
  try {
    const updated = await mutateRunsState((state) => {
      const idx = state.runs.findIndex((r) => r.id === runId);
      if (idx === -1) return { changed: false, result: null };
      state.runs[idx] = { ...state.runs[idx], ...patch };
      return { changed: true, result: toRunDto(state.runs[idx]) };
    });
    if (updated && broadcastUpdate) {
      await emitRunUpdated(updated);
    }
    return updated;
  } catch (e) {
    console.warn(`[automations-runner] 更新运行记录失败 (${runId}): ${e?.message || e}`);
    return null;
  }
}

/**
 * 幂等收敛函数（PLAN §4.2 F2 / N2）：
 *   1. 首行幂等闩锁，确保仅落盘一次、仅释放槽位一次；
 *   2. 严格按「先 cancelReason 后 outcome」映射最终状态，杜绝超时/取消被强杀退出码覆写为 failed；
 *   3. hardFallback=true 时跳过阻塞式删目录，优先完成落盘与解锁；
 *   4. deletedTaskIds 防复活：任务已删时跳过回写任务表。
 */
async function settleRun(
  ctx,
  {
    outcome = 'failed',
    resultSummary = null,
    errorSummary = null,
    errorCode = null,
    error = null,
    headlessDenyCount = null,
    hardFallback = false,
  } = {},
) {
  if (ctx.settled) return ctx.settlePromise;
  ctx.settled = true;

  if (ctx.timeoutTimer) { clearTimeout(ctx.timeoutTimer); ctx.timeoutTimer = null; }
  if (ctx.hardStopTimer) { clearTimeout(ctx.hardStopTimer); ctx.hardStopTimer = null; }

  try {
    let status;
    let finalErrorCode = null;
    let finalError = null;

    if (ctx.cancelReason === 'timeout') {
      status = 'timed_out';
      finalErrorCode = 'AUTO_TIMEOUT';
      finalError = '任务执行超过超时上限，已自动中止';
    } else if (ctx.cancelReason === 'user') {
      status = 'cancelled';
      finalErrorCode = 'AUTO_CANCELLED_BY_USER';
      finalError = '运行已被用户中止';
    } else if (outcome === 'completed') {
      status = 'succeeded';
    } else if (outcome === 'stopped') {
      status = 'cancelled';
      finalErrorCode = 'AUTO_CANCELLED_BY_USER';
      finalError = '运行已被中止';
    } else {
      status = 'failed';
      finalErrorCode = errorCode || 'AUTO_TURN_FAILED';
      const rawErr = error || errorSummary || '自动化任务执行失败';
      finalError = summarizeTurnError(String(rawErr), 400) || '自动化任务执行失败';
    }

    const finalSummary = typeof resultSummary === 'string' && resultSummary.trim()
      ? summarizeTurnError(resultSummary, 400)
      : null;

    // Worktree 后置处置
    let finalWorktree = ctx.run.worktree ? { ...ctx.run.worktree } : null;
    if (ctx.managedWorktree && finalWorktree) {
      if (hardFallback) {
        // 硬收敛兜底：子进程可能仍占目录句柄，跳过阻塞删目录，记 retained 留待后续/重启清理
        finalWorktree.status = 'retained';
      } else {
        let dirtyFileCount = finalWorktree.dirtyFileCount || 0;
        let aheadCommitCount = finalWorktree.aheadCommitCount || 0;
        let inspected = false;
        let wtTrusted = false;
        if (isValidCommitSha(ctx.managedWorktree.baseHead)) {
          try {
            // I1: 强制核验受管范围返回 trusted === true 后才允许 inspect 与自动清理
            const tr = await deps.isManagedWorktreeTrustedForInternal({
              mainCwd: ctx.managedWorktree.root,
              wtPath: ctx.managedWorktree.path,
            });
            wtTrusted = tr?.trusted === true;
            if (wtTrusted) {
              const diff = await deps.inspectWorktreeChanges(
                ctx.managedWorktree.root,
                ctx.managedWorktree.path,
                ctx.managedWorktree.baseHead,
                { timeoutMs: 10_000 },
              );
              dirtyFileCount = diff.dirtyFileCount;
              aheadCommitCount = diff.aheadCommitCount;
              inspected = true;
            }
          } catch {}
        }
        finalWorktree.dirtyFileCount = dirtyFileCount;
        finalWorktree.aheadCommitCount = aheadCommitCount;

        if (
          ctx.task.sessionMode === 'new'
          && wtTrusted
          && inspected
          && dirtyFileCount === 0
          && aheadCommitCount === 0
        ) {
          try {
            await deps.removeManagedWorktree({
              cwd: ctx.managedWorktree.root,
              root: ctx.managedWorktree.root,
              wtPath: ctx.managedWorktree.path,
              force: false,
              deleteBranch: true,
              allowedBranchPrefix: 'gui/auto-',
              timeoutMs: 15_000,
            });
            finalWorktree.status = 'auto_cleaned';
          } catch {
            finalWorktree.status = 'retained';
          }
        } else {
          finalWorktree.status = 'retained';
        }
      }
    }

    const finishedMs = deps.now();
    const startedMs = Date.parse(ctx.run.startedAt) || finishedMs;
    const durationMs = Math.max(0, finishedMs - startedMs);
    const finishedAt = new Date(finishedMs).toISOString();
    const finalDenyCount = Number.isInteger(headlessDenyCount)
      ? headlessDenyCount
      : (ctx.run.headlessDenyCount | 0);

    const patch = {
      effectiveCwd: ctx.effectiveCwd || ctx.run.effectiveCwd,
      projectHash: ctx.run.projectHash ?? null,
      status,
      phase: 'done',
      sessionId: ctx.run.sessionId ?? null,
      sessionFallback: ctx.run.sessionFallback ?? null,
      worktree: finalWorktree,
      headlessDenyCount: finalDenyCount,
      summary: finalSummary,
      errorCode: finalErrorCode,
      error: finalError,
      finishedAt,
      durationMs,
      read: false, // 落终态自动变为未读
    };

    if (ctx.run.sessionId) {
      await ensureAutomationMarker(ctx, ctx.run.sessionId);
    }

    // 1. 先回写任务表元数据（防复活已删任务）；若此步后崩溃，重启恢复会自动收敛遗留 running 记录
    let taskPatchDto = null;
    if (!isTaskDeleted(ctx.taskId)) {
      try {
        taskPatchDto = await deps.mutateTasksState((state) => {
          if (isTaskDeleted(ctx.taskId)) return { changed: false, result: null };
          const t = state.tasks.find((item) => item.id === ctx.taskId);
          if (!t) return { changed: false, result: null };
          t.lastRunAt = ctx.run.startedAt;
          t.lastRunId = ctx.runId;
          t.lastRunStatus = status;
          if (patch.sessionId && t.cwd === ctx.task.cwd && t.executionEnv === ctx.task.executionEnv && t.sessionMode === ctx.task.sessionMode) {
            t.lastSessionId = patch.sessionId;
            delete t.lastSessionDeleted;
          }
          if (finalWorktree && t.sessionMode === 'reuse' && t.executionEnv === 'worktree') {
            if (finalWorktree.status === 'retained') {
              t.managedWorktreePath = finalWorktree.path;
              t.managedWorktreeBranch = finalWorktree.branch;
              if (isValidCommitSha(finalWorktree.baseHead)) {
                t.managedWorktreeBaseHead = finalWorktree.baseHead;
              }
            } else if (
              (finalWorktree.status === 'auto_cleaned' || finalWorktree.status === 'cleaned')
              && t.managedWorktreePath
              && normPath(t.managedWorktreePath) === normPath(finalWorktree.path)
            ) {
              t.managedWorktreePath = null;
              t.managedWorktreeBranch = null;
              t.managedWorktreeBaseHead = null;
            }
          }
          t.updatedAt = finishedAt;
          return { changed: true, result: toTaskSchedulePatch(t) };
        });
      } catch (e) {
        console.warn(`[automations-runner] 终态回写任务失败 (${ctx.taskId}): ${e?.message || e}`);
      }
    }

    // 2. 再落盘 Run 终态，并在落盘返回后的紧邻同步行（无任何 await 间隔）立即注销活跃路径并释放并发槽与单任务锁
    let finalRunDto = toRunDto({ ...ctx.run, ...patch });
    try {
      const saved = await deps.mutateRunsState((state) => {
        const idx = state.runs.findIndex((r) => r.id === ctx.runId);
        if (idx === -1) return { changed: false, result: null };
        state.runs[idx] = { ...state.runs[idx], ...patch };
        return { changed: true, result: toRunDto(state.runs[idx]) };
      });
      if (saved) finalRunDto = saved;
    } catch (e) {
      console.warn(`[automations-runner] 终态写入 Run 失败 (${ctx.runId}): ${e?.message || e}`);
    } finally {
      unregisterAllCtxWorktreeKeys(ctx);
      try { ctx.onSettled?.(ctx.runId, ctx.taskId, finalRunDto); } catch {}
    }

    // 3. 最后异步读盘广播 WS 并通知等待者
    try {
      const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
      const summary = makeSummaryBroadcastPayload(tasksState, runsState);
      deps.broadcast({ type: 'automation:run-updated', run: finalRunDto, summary });
      if (taskPatchDto) {
        deps.broadcast({
          type: 'automation:task-changed',
          action: 'scheduled',
          taskId: ctx.taskId,
          patch: taskPatchDto,
          summary,
        });
      }
      deps.broadcast({ type: 'automation:summary', summary });
    } catch {}

    ctx.resolveSettle(finalRunDto);
    return finalRunDto;
  } finally {
    unregisterAllCtxWorktreeKeys(ctx);
    activeRuns.delete(ctx.runId);
  }
}

/**
 * 发起中止（用户手动中止、超时熔断或强制删除任务）。
 * 挂 3000 ms 硬收敛兜底定时器，确保子进程卡死时也必落盘、必释放槽位。
 */
export function requestStop(runId, reason = 'user') {
  const ctx = activeRuns.get(runId);
  if (!ctx) return null;
  if (ctx.settled) return ctx.settlePromise;
  if (!ctx.cancelReason) ctx.cancelReason = reason;
  try { ctx.abortController.abort(); } catch {}
  if (ctx.pid) {
    try { deps.stopInternalTurn(ctx.pid, { hard: true, allTasks: true }); } catch {}
  }
  if (!ctx.hardStopTimer) {
    ctx.hardStopTimer = setTimeout(() => {
      ctx.hardStopTimer = null;
      void settleRun(ctx, { outcome: 'stopped', hardFallback: true });
    }, deps.hardStopFallbackMs);
    ctx.hardStopTimer.unref?.();
  }
  return ctx.settlePromise;
}

/**
 * 停机时同步中止全部活跃运行的定时器与 AbortController。
 * 先置 settled=true 并 resolveSettle(null) 再 abort，阻断 runPipeline 微任务在退出前脏写 AUTO_CANCELLED_BY_USER。
 */
export function abortAllActiveRunsForShutdown() {
  for (const ctx of activeRuns.values()) {
    if (ctx.timeoutTimer) { clearTimeout(ctx.timeoutTimer); ctx.timeoutTimer = null; }
    if (ctx.hardStopTimer) { clearTimeout(ctx.hardStopTimer); ctx.hardStopTimer = null; }
    ctx.settled = true;
    try { ctx.resolveSettle(null); } catch {}
    try { ctx.abortController.abort(); } catch {}
    if (ctx.pid) {
      try { deps.stopInternalTurn(ctx.pid, { hard: true, allTasks: true }); } catch {}
    }
    unregisterAllCtxWorktreeKeys(ctx);
  }
  activeRuns.clear();
  activeWorktreePaths.clear();
}

async function runPipeline(ctx) {
  const { task } = ctx;
  const signal = ctx.abortController.signal;

  const checkAborted = () => {
    if (ctx.settled) return true;
    if (signal.aborted || ctx.cancelReason) {
      void settleRun(ctx, { outcome: 'stopped' });
      return true;
    }
    return false;
  };

  try {
    if (checkAborted()) return;

    // 1. 复检工作区路径与存在性
    const pathGate = await deps.checkWorkspacePath(task.cwd, {
      requireCanonical: true,
      legacy: true,
      mustExist: true,
    });
    if (!pathGate?.ok && pathGate?.code !== 'OUTSIDE' && pathGate?.code !== 'LINK_OUTSIDE') {
      await settleRun(ctx, {
        outcome: 'failed',
        errorCode: 'AUTO_CWD_UNAVAILABLE',
        error: '工作区目录不存在或不可访问',
      });
      return;
    }
    let isDir = false;
    try { isDir = (await fsp.stat(task.cwd)).isDirectory(); } catch {}
    if (!isDir) {
      await settleRun(ctx, {
        outcome: 'failed',
        errorCode: 'AUTO_CWD_UNAVAILABLE',
        error: '工作区路径不是有效目录',
      });
      return;
    }

    if (checkAborted()) return;

    // 2. 复检工作区信任（实时 fresh 校验防 TOCTOU）
    const cwdDeny = await deps.workspaceTrustGate(task.cwd, { fresh: true });
    if (cwdDeny) {
      await settleRun(ctx, {
        outcome: 'failed',
        errorCode: 'AUTO_WORKSPACE_NOT_TRUSTED',
        error: '目标工作区尚未获得信任',
      });
      return;
    }

    if (checkAborted()) return;

    // 3. Worktree 隔离环境准备（绝不降级至 local）
    let sessionFallback = null;
    if (task.executionEnv === 'worktree') {
      const mainRoot = await deps.findGitRoot(task.cwd, { signal, timeoutMs: 5000 });
      if (checkAborted()) return;
      if (!mainRoot || !(await deps.hasGitHead(mainRoot, { signal, timeoutMs: 5000 }))) {
        if (checkAborted()) return;
        await settleRun(ctx, {
          outcome: 'failed',
          errorCode: 'AUTO_WORKTREE_CREATE_FAILED',
          error: '创建隔离工作树失败：目标目录不是有提交的 Git 仓库',
        });
        return;
      }

      let rootReal = mainRoot;
      try { rootReal = await fsp.realpath(mainRoot); } catch {}
      const rootDeny = await deps.workspaceTrustGate(rootReal, { fresh: true });
      if (rootDeny) {
        await settleRun(ctx, {
          outcome: 'failed',
          errorCode: 'AUTO_WORKSPACE_NOT_TRUSTED',
          error: 'Git 仓库根目录尚未获得信任',
        });
        return;
      }

      if (checkAborted()) return;

      let reusedExisting = false;
      let wtPath = null;
      let wtBranch = null;
      let baseHead = null;
      let projectHash = null;

      if (task.sessionMode === 'reuse' && task.managedWorktreePath) {
        const reuseLockKey = await canonicalWorktreeLockKey(task.managedWorktreePath);
        let reuseInspectFailed = null;
        await withWorktreePathLock(reuseLockKey, async () => {
          let existsOnDisk = false;
          try { existsOnDisk = (await fsp.stat(task.managedWorktreePath)).isDirectory(); } catch {}
          let listedEntry = null;
          if (existsOnDisk) {
            // F1: 目录存在时 listWorktrees 失败绝不静默吞错触发重建，直接终止本轮
            let trees;
            try {
              trees = await deps.listWorktrees(rootReal, { signal, timeoutMs: 10_000 });
            } catch (err) {
              reuseInspectFailed = err;
              return;
            }
            for (const t of trees) {
              if (t.prunable) continue;
              if (await sameWorktreePath(t.path, task.managedWorktreePath)) {
                listedEntry = t;
                break;
              }
            }
          }

          if (existsOnDisk && listedEntry) {
            reusedExisting = true;
            let resolvedWtPath = task.managedWorktreePath;
            try { resolvedWtPath = await fsp.realpath(task.managedWorktreePath); } catch {}
            wtPath = resolvedWtPath;
            wtBranch = listedEntry.branch || task.managedWorktreeBranch || null;
            // r371: 复用路径在持锁期间立即按 runId 登记活跃占用，防止并发删树破坏
            registerCtxWorktreeKey(ctx, reuseLockKey);
            const resolvedKey = await canonicalWorktreeLockKey(wtPath);
            if (resolvedKey && resolvedKey !== reuseLockKey) {
              registerCtxWorktreeKey(ctx, resolvedKey);
            }
            // 重要-1: reuse 复用优先保持初始 baseHead（绝不用 listedEntry.head 覆盖导致领先提交归零）
            baseHead = isValidCommitSha(task.managedWorktreeBaseHead) ? task.managedWorktreeBaseHead : null;
            if (!baseHead) {
              try {
                const hist = await readRunsState();
                for (let i = hist.runs.length - 1; i >= 0; i -= 1) {
                  const r = hist.runs[i];
                  if (r.worktree?.path && await sameWorktreePath(r.worktree.path, wtPath) && isValidCommitSha(r.worktree.baseHead)) {
                    baseHead = r.worktree.baseHead;
                    break;
                  }
                }
              } catch {}
            }
            projectHash = (await deps.resolveProjectDirName(wtPath)).name;
          } else {
            // 代码致命 #3 + 重要-3: 原托管目录已丢失，清理元数据、释放该丢失路径的 retained 配额并广播 WS，按当前 HEAD 重建
            sessionFallback = 'worktree_recreated';
            try { await deps.pruneWorktrees(rootReal, { signal, timeoutMs: 10_000 }); } catch {}
            const lostPath = task.managedWorktreePath;
            const autoCleanedDtos = [];
            try {
              await deps.mutateRunsState(async (state) => {
                let changed = false;
                for (const r of state.runs) {
                  if (r.worktree?.status === 'retained' && r.worktree.path && await sameWorktreePath(r.worktree.path, lostPath)) {
                    r.worktree = { ...r.worktree, status: 'auto_cleaned' };
                    autoCleanedDtos.push(toRunDto(r));
                    changed = true;
                  }
                }
                return { changed };
              });
              if (autoCleanedDtos.length > 0) {
                const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
                const summary = makeSummaryBroadcastPayload(tasksState, runsState);
                for (const dto of autoCleanedDtos) {
                  deps.broadcast({ type: 'automation:run-updated', run: dto, summary });
                }
                deps.broadcast({ type: 'automation:summary', summary });
              }
            } catch {}
          }
        });
        if (reuseInspectFailed) {
          if (checkAborted()) return;
          await settleRun(ctx, {
            outcome: 'failed',
            errorCode: 'AUTO_WORKTREE_CREATE_FAILED',
            error: summarizeTurnError(`检查已有隔离工作树失败：${reuseInspectFailed?.message || '未知错误'}`, 400) || '检查已有隔离工作树失败',
          });
          return;
        }
      }

      if (!reusedExisting) {
        const wtName = task.sessionMode === 'reuse'
          ? `auto-${short6(task.id)}-reuse`
          : `auto-${short6(task.id)}-${short6(ctx.runId)}`;
        const isRecreatingReuse = sessionFallback === 'worktree_recreated';
        const baseArg = isRecreatingReuse ? null : (task.worktreeBaseRef || null);
        const expectedTarget = path.join(worktreeContainerFor(rootReal), wtName);
        const createLockKey = await canonicalWorktreeLockKey(expectedTarget);

        let limitReached = false;
        let createErr = null;
        let abortedAfterCreate = false;
        let created = null;

        await withWorktreePathLock(createLockKey, async () => {
          // 新建工作树前复查保留上限（单任务 5 / 全局 20，按规范化路径去重）
          const runsState = await readRunsState();
          const counts = countRetainedWorktrees(runsState.runs, task.id);
          if (counts.taskCount >= MAX_RETAINED_WORKTREES_PER_TASK || counts.globalCount >= MAX_RETAINED_WORKTREES_GLOBAL) {
            limitReached = true;
            return;
          }

          // r371: 建树持锁期间按 runId 登记活跃路径，异常或中止时仅撤回当前 runId（防误抹他 Run 占用）
          registerCtxWorktreeKey(ctx, createLockKey);
          try {
            created = await deps.createManagedWorktree({
              cwd: task.cwd,
              root: rootReal,
              name: wtName,
              base: baseArg,
              recreateFromHead: isRecreatingReuse,
              signal,
              timeoutMs: 30_000,
              requireHead: true,
            });
          } catch (err) {
            unregisterCtxWorktreeKey(ctx, createLockKey);
            createErr = err;
            return;
          }
          if (ctx.settled || signal.aborted || ctx.cancelReason) {
            abortedAfterCreate = true;
            // 刚建完但正好中止：先清理空新树再撤回登记并调 settleRun 收敛，避免并发抢占目录
            try {
              const tr = await deps.isManagedWorktreeTrustedForInternal({
                mainCwd: rootReal,
                wtPath: created.path,
              });
              if (tr?.trusted === true) {
                await deps.removeManagedWorktree({
                  cwd: rootReal,
                  root: rootReal,
                  wtPath: created.path,
                  force: true,
                  deleteBranch: true,
                  allowedBranchPrefix: 'gui/auto-',
                  timeoutMs: 10_000,
                });
              }
            } catch {}
            unregisterCtxWorktreeKey(ctx, createLockKey);
            return;
          }
          let createdReal = created.path;
          try { createdReal = await fsp.realpath(created.path); } catch {}
          const createdRealKey = await canonicalWorktreeLockKey(createdReal);
          if (createdRealKey && createdRealKey !== createLockKey) {
            registerCtxWorktreeKey(ctx, createdRealKey);
            unregisterCtxWorktreeKey(ctx, createLockKey);
          }
          wtPath = createdReal;
          wtBranch = created.branch;
          baseHead = created.baseHead;
          projectHash = created.projectHash;
          if (task.sessionMode === 'reuse' && !isTaskDeleted(ctx.taskId)) {
            try {
              await deps.mutateTasksState((state) => {
                if (isTaskDeleted(ctx.taskId)) return { changed: false };
                const t = state.tasks.find((item) => item.id === ctx.taskId);
                if (!t || t.sessionMode !== 'reuse' || t.executionEnv !== 'worktree') return { changed: false };
                t.managedWorktreePath = wtPath;
                t.managedWorktreeBranch = wtBranch;
                t.managedWorktreeBaseHead = isValidCommitSha(baseHead) ? baseHead : null;
                return { changed: true };
              });
            } catch (e) {
              console.warn(`[automations-runner] 建树后立即持久化托管指针失败 (${ctx.taskId}): ${e?.code || e?.message || 'unknown'}`);
            }
          }
        });

        if (limitReached) {
          await settleRun(ctx, {
            outcome: 'failed',
            errorCode: 'AUTO_WORKTREE_LIMIT_REACHED',
            error: '保留的隔离工作树数量已达上限，请先清理旧工作树',
          });
          return;
        }
        if (createErr) {
          if (checkAborted()) return;
          await settleRun(ctx, {
            outcome: 'failed',
            errorCode: 'AUTO_WORKTREE_CREATE_FAILED',
            error: summarizeTurnError(`创建隔离工作树失败：${createErr?.message || '未知错误'}`, 400) || '创建隔离工作树失败',
          });
          return;
        }
        if (abortedAfterCreate) {
          if (!ctx.settled) {
            await settleRun(ctx, { outcome: 'stopped' });
          }
          return;
        }
      }

      ctx.effectiveCwd = wtPath;
      ctx.managedWorktree = { mainCwd: rootReal, root: rootReal, path: wtPath, branch: wtBranch, baseHead };
      ctx.run.effectiveCwd = wtPath;
      ctx.run.projectHash = projectHash;
      ctx.run.sessionFallback = sessionFallback;
      ctx.run.worktree = {
        path: wtPath,
        branch: wtBranch,
        baseHead,
        status: 'active',
        dirtyFileCount: 0,
        aheadCommitCount: 0,
      };
      await persistRunPatch(ctx.runId, {
        effectiveCwd: wtPath,
        projectHash,
        sessionFallback,
        worktree: ctx.run.worktree,
      }, { broadcastUpdate: true });
    } else {
      ctx.effectiveCwd = task.cwd;
      try {
        const proj = await deps.resolveProjectDirName(ctx.effectiveCwd);
        ctx.run.projectHash = proj?.name ?? null;
      } catch {
        ctx.run.projectHash = null;
      }
      await persistRunPatch(ctx.runId, { projectHash: ctx.run.projectHash });
    }

    if (checkAborted()) return;

    // 4. 解析 reuse 会话续接（上次会话已删 → deleted_recreated）
    let resumeSessionId = null;
    if (task.sessionMode === 'reuse' && !sessionFallback && task.lastSessionId) {
      const existsFile = await deps.findSessionFile(task.lastSessionId);
      if (existsFile) {
        resumeSessionId = task.lastSessionId;
        ctx.run.sessionId = resumeSessionId;
        await persistRunPatch(ctx.runId, { sessionId: resumeSessionId });
        await ensureAutomationMarker(ctx, resumeSessionId);
      } else {
        sessionFallback = 'deleted_recreated';
        ctx.run.sessionFallback = sessionFallback;
        await persistRunPatch(ctx.runId, { sessionFallback });
      }
    }

    if (checkAborted()) return;

    // 5. 调用 startInternalTurn（reuse 遇 409 CHAT_SESSION_BUSY 退避等待最多 3 次 × 10s = 30s，不打断人工对话）
    const chatBody = {
      prompt: task.prompt,
      cwd: ctx.effectiveCwd,
      permissionMode: task.permissionMode,
      keepAlive: false,
      promptSuggestions: false,
      ...(task.model ? { model: task.model } : {}),
      ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
    };
    const internal = {
      kind: 'automation',
      runId: ctx.runId,
      key: ctx.key,
      headless: true,
      denyInsteadOfPrompting: task.denyInsteadOfPrompting !== false,
      ...(ctx.managedWorktree ? { managedWorktree: { mainCwd: ctx.managedWorktree.mainCwd } } : {}),
    };

    let res = null;
    for (let attempt = 0; ; attempt += 1) {
      if (checkAborted()) return;
      res = await deps.startInternalTurn(chatBody, internal);
      if (checkAborted()) {
        if (res?.body?.pid) {
          ctx.pid = res.body.pid;
          try { deps.stopInternalTurn(res.body.pid, { hard: true, allTasks: true }); } catch {}
        }
        return;
      }
      const isBusy = res?.status === 409 && res?.body?.code === 'CHAT_SESSION_BUSY';
      if (isBusy && resumeSessionId) {
        if (attempt >= deps.sessionBusyMaxRetries) {
          await settleRun(ctx, {
            outcome: 'failed',
            errorCode: 'AUTO_SESSION_BUSY',
            error: '目标复用会话正被人工对话占用，等待 30 秒仍未空闲',
          });
          return;
        }
        const waitRes = await sleepAbortable(deps.sessionBusyRetryDelayMs, signal);
        if (waitRes === 'aborted' || checkAborted()) return;
        continue;
      }
      break;
    }

    if (res?.status !== 200 || !res?.body?.ok) {
      const code = res?.body?.code;
      if (res?.status === 403 && code === 'WORKSPACE_NOT_TRUSTED') {
        await settleRun(ctx, {
          outcome: 'failed',
          errorCode: 'AUTO_WORKSPACE_NOT_TRUSTED',
          error: '目标工作区尚未获得信任',
        });
        return;
      }
      await settleRun(ctx, {
        outcome: 'failed',
        errorCode: code === 'CHAT_SESSION_BUSY' ? 'AUTO_SESSION_BUSY' : 'AUTO_START_FAILED',
        error: summarizeTurnError(res?.body?.error || '会话进程启动失败', 400) || '会话进程启动失败',
      });
      return;
    }

    if (res.body.pid && !ctx.pid) ctx.pid = res.body.pid;
    if (ctx.cancelReason || signal.aborted) {
      if (ctx.pid) {
        try { deps.stopInternalTurn(ctx.pid, { hard: true, allTasks: true }); } catch {}
      }
      return;
    }
    // 进程已启动，等待 turnEnd 钩子回调 settleRun
  } catch (err) {
    if (checkAborted()) return;
    await settleRun(ctx, {
      outcome: 'failed',
      errorCode: 'AUTO_START_FAILED',
      error: summarizeTurnError(err?.message || '自动化执行异常', 400) || '自动化执行异常',
    });
  }
}

/**
 * 执行一次已进入 executing 状态的 Run，返回可等待收敛的 ctx 对象。
 */
export function executeRun(taskSnapshot, runSnapshot, { onSettled } = {}) {
  installAutomationsRuntime();
  const key = crypto.randomBytes(24).toString('hex');
  const abortController = new AbortController();
  let resolveSettle;
  const settlePromise = new Promise((r) => { resolveSettle = r; });

  const ctx = {
    runId: runSnapshot.id,
    taskId: taskSnapshot.id,
    key,
    task: { ...taskSnapshot },
    run: { ...runSnapshot },
    effectiveCwd: runSnapshot.effectiveCwd || taskSnapshot.cwd,
    managedWorktree: null,
    abortController,
    pid: null,
    cancelReason: null,
    settled: false,
    settlePromise,
    resolveSettle,
    timeoutTimer: null,
    hardStopTimer: null,
    onSettled,
    _registeredWorktreeKeys: new Set(),
  };

  activeRuns.set(ctx.runId, ctx);

  // 一进入 executing 立即武装总超时定时器（贯穿建树 / 30s 退避 / 执行全阶段）
  const timeoutMs = deps.timeoutMsOf(ctx.task);
  ctx.timeoutTimer = setTimeout(() => {
    ctx.timeoutTimer = null;
    requestStop(ctx.runId, 'timeout');
  }, timeoutMs);
  ctx.timeoutTimer.unref?.();

  void runPipeline(ctx);
  return ctx;
}
