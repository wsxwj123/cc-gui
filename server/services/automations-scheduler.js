// r300: 自动化单飞调度引擎、休眠/时钟漂移探针、独占并发槽与 FIFO 队列、重启恢复与优雅停机。
// 严格单向分层：scheduler -> runner / store / cron，绝无循环依赖。
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { nextCronRun, prevCronRun } from '../utils/cron.js';
import {
  hasPersistedStoreFiles,
  loadPersistedForBoot,
  readTasksState,
  readRunsState,
  mutateTasksState,
  mutateRunsState,
  computeSummary,
  toRunDto,
  toTaskSchedulePatch,
  DEFAULT_MAX_CONCURRENT_RUNS,
  AutomationError,
} from './automations-store.js';
import {
  installAutomationsRuntime,
  executeRun,
  requestStop,
  abortAllActiveRunsForShutdown,
  getActiveRunContext,
  isTaskDeleted,
} from './automations-runner.js';
import {
  findGitRoot,
  inspectWorktreeChanges,
  removeManagedWorktree,
  isValidCommitSha,
} from './worktree-ops.js';
import { isManagedWorktreeTrustedForInternal } from './workspace-trust.js';
import { broadcast } from '../broadcast.js';

const ON_TIME_TOLERANCE_MS = 60_000;
const MAIN_TIMER_MIN_MS = 50;
const MAIN_TIMER_MAX_MS = 30 * 60_000;
const DRIFT_PROBE_INTERVAL_MS = 5_000;
const DRIFT_JUMP_THRESHOLD_MS = 45_000;
const CANCEL_WAIT_MS = 4500;

async function raceWithTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let stopped = false;
let reconciling = false;
let pendingReconcile = false;
let reconcilePromise = null;
let mainTimer = null;
let driftTimer = null;
let lastTickWallMs = 0;
let earliestArmedMs = Infinity;

let maxConcurrentRuns = DEFAULT_MAX_CONCURRENT_RUNS;
const runningTaskIds = new Set(); // 单任务并发上限 1（含 launching + queued + executing）
const executingRunIds = new Set(); // 当前 executing 槽位（上限 maxConcurrentRuns）
const fifoQueue = []; // [{ runId, taskId, taskSnapshot, runSnapshot }]
const launchingRuns = new Map(); // runId -> { runId, taskId, runSnapshot, hasSlot, cancelled, settledCancelled, finalDto, launchDone, resolveLaunch }

const defaultDeps = {
  now: () => Date.now(),
  executeRun,
  requestStop,
  broadcast,
};
let deps = { ...defaultDeps };

export function _setSchedulerDepsForTest(overrides = null) {
  deps = overrides ? { ...defaultDeps, ...overrides } : { ...defaultDeps };
}

export function _getSchedulerTimersForTest() {
  return {
    hasMainTimer: mainTimer !== null,
    hasDriftTimer: driftTimer !== null,
    stopped,
    reconciling,
    runningTaskCount: runningTaskIds.size,
    executingRunCount: executingRunIds.size,
    queuedCount: fifoQueue.length,
    earliestArmedMs,
  };
}

export function _resetSchedulerStateForTest() {
  stopAutomationsScheduler();
  stopped = false;
  reconciling = false;
  pendingReconcile = false;
  reconcilePromise = null;
  earliestArmedMs = Infinity;
  lastTickWallMs = 0;
  maxConcurrentRuns = DEFAULT_MAX_CONCURRENT_RUNS;
  deps = { ...defaultDeps };
}

function clearAllTimers() {
  if (mainTimer) {
    clearTimeout(mainTimer);
    mainTimer = null;
  }
  if (driftTimer) {
    clearInterval(driftTimer);
    driftTimer = null;
  }
  earliestArmedMs = Infinity;
}

/**
 * 依据当前启用任务重装单主定时器与 5s 漂移探针。
 * - 停机后首行早退，绝不重挂；
 * - 0 条启用任务立即销毁全部定时器（0 CPU、0 写盘）。
 */
function armNextTimer(tasks) {
  if (stopped) return;
  const nowMs = deps.now();
  let earliest = Infinity;
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (t?.enabled !== true || typeof t.nextRunAt !== 'string') continue;
    const ms = Date.parse(t.nextRunAt);
    if (Number.isFinite(ms) && ms < earliest) earliest = ms;
  }

  if (!Number.isFinite(earliest)) {
    clearAllTimers();
    return;
  }

  earliestArmedMs = earliest;
  const delay = Math.max(MAIN_TIMER_MIN_MS, Math.min(earliest - nowMs, MAIN_TIMER_MAX_MS));
  if (mainTimer) {
    clearTimeout(mainTimer);
    mainTimer = null;
  }
  mainTimer = setTimeout(() => {
    mainTimer = null;
    void requestReconcile();
  }, delay);
  mainTimer.unref?.();

  if (!driftTimer) {
    lastTickWallMs = nowMs;
    driftTimer = setInterval(() => {
      if (stopped) {
        clearAllTimers();
        return;
      }
      const cur = deps.now();
      const jump = Math.abs(cur - lastTickWallMs);
      lastTickWallMs = cur;
      if (jump > DRIFT_JUMP_THRESHOLD_MS || cur >= earliestArmedMs) {
        void requestReconcile();
      }
    }, DRIFT_PROBE_INTERVAL_MS);
    driftTimer.unref?.();
  }
}

async function armNextTimerFromStore() {
  if (stopped) return;
  if (!hasPersistedStoreFiles()) {
    clearAllTimers();
    return;
  }
  try {
    const tasksState = await readTasksState();
    maxConcurrentRuns = tasksState.settings.maxConcurrentRuns;
    armNextTimer(tasksState.tasks);
  } catch (e) {
    console.warn(`[automations-scheduler] 读取任务刷新定时器失败: ${e?.message || e}`);
  }
}

/**
 * 计算启用任务的下一次触发时刻（ISO-8601 或 null）。
 */
export function computeInitialNextRunAt(task, fromMs = deps.now()) {
  if (!task || task.enabled !== true) return null;
  if (task.scheduleType === 'once') {
    const ms = typeof task.runAt === 'string' ? Date.parse(task.runAt) : NaN;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const next = nextCronRun(task.cronExpr, fromMs, task.timezone);
  return next !== null ? new Date(next).toISOString() : null;
}

async function broadcastSummaryOnly() {
  try {
    const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
    const summary = computeSummary(tasksState, runsState);
    deps.broadcast({ type: 'automation:summary', summary });
  } catch {}
}

async function runReconcileOnce() {
  if (stopped) return;
  if (!hasPersistedStoreFiles()) return;

  const nowMs = deps.now();
  const nowIso = new Date(nowMs).toISOString();
  const dueDispatches = [];
  const taskPatches = [];

  await mutateTasksState((state) => {
    maxConcurrentRuns = state.settings.maxConcurrentRuns;
    let changed = false;

    for (const t of state.tasks) {
      if (t.enabled !== true) {
        if (t.nextRunAt !== null) {
          t.nextRunAt = null;
          changed = true;
        }
        continue;
      }

      if (!t.nextRunAt) {
        const computed = computeInitialNextRunAt(t, nowMs);
        if (computed) {
          t.nextRunAt = computed;
          t.updatedAt = nowIso;
          taskPatches.push(toTaskSchedulePatch(t));
          changed = true;
        }
        continue;
      }

      const dueMs = Date.parse(t.nextRunAt);
      if (!Number.isFinite(dueMs)) {
        t.nextRunAt = computeInitialNextRunAt(t, nowMs);
        t.updatedAt = nowIso;
        taskPatches.push(toTaskSchedulePatch(t));
        changed = true;
        continue;
      }

      if (dueMs > nowMs) continue; // 尚未到期

      // 推进下一次触发时间（at-most-once：先落盘推进再派发，杜绝崩溃双发）
      const advanceNext = () => {
        if (t.scheduleType === 'once') {
          t.enabled = false;
          t.nextRunAt = null;
        } else {
          const nextMs = nextCronRun(t.cronExpr, Math.max(nowMs, dueMs), t.timezone);
          t.nextRunAt = nextMs !== null ? new Date(nextMs).toISOString() : null;
        }
      };

      // 单任务防重入：上轮仍在跑则跳过本次并记 lastOverlapSkippedAt
      if (runningTaskIds.has(t.id)) {
        advanceNext();
        t.lastOverlapSkippedAt = nowIso;
        t.updatedAt = nowIso;
        taskPatches.push(toTaskSchedulePatch(t));
        changed = true;
        continue;
      }

      const lagMs = nowMs - dueMs;
      if (lagMs <= ON_TIME_TOLERANCE_MS) {
        // 正常准点触发
        const scheduledFor = new Date(dueMs).toISOString();
        advanceNext();
        t.updatedAt = nowIso;
        taskPatches.push(toTaskSchedulePatch(t));
        dueDispatches.push({
          taskSnapshot: structuredClone(t),
          trigger: 'scheduled',
          scheduledFor,
        });
        changed = true;
        continue;
      }

      // 超出 60s 容忍窗：按 missedPolicy 决定是否补跑 1 次
      // 宽限窗以磁盘原定 dueMs 落后时长判定（避免高频每小时 Cron 停机超宽限窗后被 prevCronRun 误判在窗内）；
      // 命中补跑时 scheduledFor 取最近一次错过点 lastDueMs。
      let lastDueMs = dueMs;
      if (t.scheduleType === 'cron') {
        const prev = prevCronRun(t.cronExpr, nowMs, t.timezone, { inclusive: true });
        if (prev !== null && prev >= dueMs) lastDueMs = prev;
      }
      const graceMs = (Number.isInteger(t.graceWindowMinutes) ? t.graceWindowMinutes : 1440) * 60_000;
      const withinGrace = (nowMs - dueMs) <= graceMs;

      advanceNext();
      t.updatedAt = nowIso;

      if (t.missedPolicy === 'catch_up_once' && withinGrace) {
        taskPatches.push(toTaskSchedulePatch(t));
        dueDispatches.push({
          taskSnapshot: structuredClone(t),
          trigger: 'catch_up',
          scheduledFor: new Date(lastDueMs).toISOString(),
        });
      } else {
        t.lastMissedSkippedAt = nowIso;
        taskPatches.push(toTaskSchedulePatch(t));
      }
      changed = true;
    }

    return { changed };
  });

  if (taskPatches.length > 0) {
    try {
      const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
      const summary = computeSummary(tasksState, runsState);
      for (const patch of taskPatches) {
        deps.broadcast({
          type: 'automation:task-changed',
          action: 'scheduled',
          taskId: patch.id,
          patch,
          summary,
        });
      }
    } catch {}
  }

  for (const item of dueDispatches) {
    if (stopped) break;
    try {
      await submitRun(item.taskSnapshot, {
        trigger: item.trigger,
        scheduledFor: item.scheduledFor,
        allowOverlapSkip: true,
      });
    } catch (e) {
      console.warn(`[automations-scheduler] 派发定时运行失败 (${item.taskSnapshot.id}): ${e?.message || e}`);
    }
  }
}

/**
 * 单飞互斥调度入口（F3）：任意触发源（主定时、5s 漂移探针、启动恢复、CRUD）一律经此串行收敛。
 */
export function requestReconcile() {
  if (stopped) return Promise.resolve();
  if (reconciling) {
    pendingReconcile = true;
    return reconcilePromise;
  }
  reconciling = true;
  reconcilePromise = (async () => {
    try {
      do {
        pendingReconcile = false;
        await runReconcileOnce();
      } while (pendingReconcile && !stopped);
    } catch (e) {
      console.warn(`[automations-scheduler] reconcile 异常: ${e?.message || e}`);
    } finally {
      try {
        if (!stopped) {
          await armNextTimerFromStore();
        }
      } catch {}
      reconciling = false;
      reconcilePromise = null;
      if (pendingReconcile && !stopped) {
        void requestReconcile();
      }
    }
  })();
  return reconcilePromise;
}

export function isTaskRunning(taskId) {
  return runningTaskIds.has(taskId);
}

/**
 * r371: 只读判断指定 runId 当前是否处于活跃运行态（覆盖 launching / fifoQueue / executing / activeRuns）。
 */
export function isRunActive(runId) {
  if (typeof runId !== 'string' || !runId) return false;
  if (launchingRuns.has(runId)) return true;
  if (executingRunIds.has(runId)) return true;
  if (fifoQueue.some((item) => item.runId === runId)) return true;
  if (getActiveRunContext(runId) !== null) return true;
  return false;
}

export function getRunningRunIdForTask(taskId) {
  for (const entry of launchingRuns.values()) {
    if (entry.taskId === taskId) return entry.runId;
  }
  const qHit = fifoQueue.find((item) => item.taskId === taskId);
  if (qHit) return qHit.runId;
  for (const rid of executingRunIds) {
    const ctx = getActiveRunContext(rid);
    if (ctx && ctx.taskId === taskId) return rid;
  }
  return null;
}

function createLaunchEntry({ runId, taskId, runSnapshot, hasSlot }) {
  let resolveLaunch;
  const launchDone = new Promise((resolve) => { resolveLaunch = resolve; });
  return {
    runId,
    taskId,
    runSnapshot,
    hasSlot,
    cancelled: false,
    settledCancelled: false,
    finalDto: null,
    launchDone,
    resolveLaunch,
  };
}

async function finalizeCancelledBeforeExecute(entry, reasonMsg = '运行已被用户中止') {
  const finishedMs = deps.now();
  const startedMs = Date.parse(entry.runSnapshot.startedAt) || finishedMs;
  const finishedAt = new Date(finishedMs).toISOString();
  let finalDto = null;
  try {
    if (!isTaskDeleted(entry.taskId)) {
      await mutateTasksState((state) => {
        if (isTaskDeleted(entry.taskId)) return { changed: false };
        const t = state.tasks.find((x) => x.id === entry.taskId);
        if (!t) return { changed: false };
        t.lastRunAt = entry.runSnapshot.startedAt;
        t.lastRunId = entry.runId;
        t.lastRunStatus = 'cancelled';
        t.updatedAt = finishedAt;
        return { changed: true };
      }).catch(() => {});
    }
    finalDto = await mutateRunsState((state) => {
      const idx = state.runs.findIndex((r) => r.id === entry.runId);
      if (idx === -1) return { changed: false, result: null };
      state.runs[idx] = {
        ...state.runs[idx],
        status: 'cancelled',
        phase: 'done',
        errorCode: 'AUTO_CANCELLED_BY_USER',
        error: reasonMsg,
        finishedAt,
        durationMs: Math.max(0, finishedMs - startedMs),
        read: false,
      };
      return { changed: true, result: toRunDto(state.runs[idx]) };
    });
  } finally {
    launchingRuns.delete(entry.runId);
    if (entry.hasSlot) executingRunIds.delete(entry.runId);
    runningTaskIds.delete(entry.taskId);
    entry.settledCancelled = true;
    entry.finalDto = finalDto;
    entry.resolveLaunch(finalDto);
    if (entry.hasSlot && !stopped) void drainQueue();
  }
  try {
    const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
    const summary = computeSummary(tasksState, runsState);
    if (finalDto) {
      deps.broadcast({ type: 'automation:run-updated', run: finalDto, summary });
      deps.broadcast({ type: 'automation:summary', summary });
    }
  } catch {}
  return finalDto;
}

function handleRunSettled(runId, taskId) {
  executingRunIds.delete(runId);
  runningTaskIds.delete(taskId);
  void drainQueue();
}

async function drainQueue() {
  while (!stopped && executingRunIds.size < maxConcurrentRuns && fifoQueue.length > 0) {
    const item = fifoQueue.shift();
    if (!item) break;
    if (isTaskDeleted(item.taskId)) {
      const finishedMs = deps.now();
      const startedMs = Date.parse(item.runSnapshot.startedAt) || finishedMs;
      let finalDto = null;
      try {
        finalDto = await mutateRunsState((state) => {
          const idx = state.runs.findIndex((r) => r.id === item.runId);
          if (idx === -1) return { changed: false, result: null };
          state.runs[idx] = {
            ...state.runs[idx],
            status: 'cancelled',
            phase: 'done',
            errorCode: 'AUTO_CANCELLED_BY_USER',
            error: '所属任务已删除，排队运行已取消',
            finishedAt: new Date(finishedMs).toISOString(),
            durationMs: Math.max(0, finishedMs - startedMs),
            read: false,
          };
          return { changed: true, result: toRunDto(state.runs[idx]) };
        }).catch(() => null);
      } finally {
        runningTaskIds.delete(item.taskId);
      }
      try {
        const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
        const summary = computeSummary(tasksState, runsState);
        if (finalDto) {
          deps.broadcast({ type: 'automation:run-updated', run: finalDto, summary });
          deps.broadcast({ type: 'automation:summary', summary });
        }
      } catch {}
      continue;
    }

    executingRunIds.add(item.runId);
    const updatedRun = { ...item.runSnapshot, phase: 'executing' };
    const entry = createLaunchEntry({
      runId: item.runId,
      taskId: item.taskId,
      runSnapshot: updatedRun,
      hasSlot: true,
    });
    launchingRuns.set(item.runId, entry);

    try {
      const saved = await mutateRunsState((state) => {
        const idx = state.runs.findIndex((r) => r.id === item.runId);
        if (idx === -1 || state.runs[idx].status !== 'running') return { changed: false, result: null };
        state.runs[idx] = { ...state.runs[idx], phase: 'executing' };
        return { changed: true, result: toRunDto(state.runs[idx]) };
      });
      if (saved && !stopped && !entry.cancelled && !isTaskDeleted(item.taskId)) {
        const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
        deps.broadcast({
          type: 'automation:run-updated',
          run: saved,
          summary: computeSummary(tasksState, runsState),
        });
      }
    } catch {}

    if (stopped) {
      launchingRuns.delete(item.runId);
      executingRunIds.delete(item.runId);
      runningTaskIds.delete(item.taskId);
      entry.resolveLaunch();
      break;
    }
    if (entry.cancelled || isTaskDeleted(item.taskId)) {
      await finalizeCancelledBeforeExecute(
        entry,
        isTaskDeleted(item.taskId) ? '所属任务已删除，排队运行已取消' : '运行已被用户中止',
      );
      continue;
    }

    launchingRuns.delete(item.runId);
    deps.executeRun(item.taskSnapshot, updatedRun, { onSettled: handleRunSettled });
    entry.resolveLaunch();
  }
}

/**
 * 提交一次运行（定时、补跑、试跑、重试）：
 * - 单任务防重入；
 * - 全局有空闲槽立即 executing，否则 queued 进 FIFO 队列；
 * - 跨 await 期间通过 launchingRuns 占位，确保 cancelRun / getRunningRunIdForTask 全程可见且不饥饿。
 */
export async function submitRun(taskSnapshot, { trigger = 'manual', scheduledFor = null, allowOverlapSkip = false } = {}) {
  if (stopped) {
    if (allowOverlapSkip) return null;
    throw new AutomationError(503, 'AUTO_SCHEDULER_STOPPED', '自动化调度器已停止');
  }
  if (runningTaskIds.has(taskSnapshot.id)) {
    if (allowOverlapSkip) return null;
    throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
  }

  // 先同步最新并发配置（防止测试或外部刚写入）
  try {
    const tState = await readTasksState();
    maxConcurrentRuns = tState.settings.maxConcurrentRuns;
  } catch {}

  if (stopped || isTaskDeleted(taskSnapshot.id)) {
    if (allowOverlapSkip) return null;
    throw new AutomationError(404, 'AUTO_TASK_NOT_FOUND', '自动化任务不存在');
  }
  if (runningTaskIds.has(taskSnapshot.id)) {
    if (allowOverlapSkip) return null;
    throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
  }

  runningTaskIds.add(taskSnapshot.id);
  const hasSlot = executingRunIds.size < maxConcurrentRuns;
  const runId = crypto.randomUUID();
  const startedAt = new Date(deps.now()).toISOString();

  const runObj = {
    id: runId,
    taskId: taskSnapshot.id,
    taskName: taskSnapshot.name,
    cwd: taskSnapshot.cwd,
    effectiveCwd: taskSnapshot.cwd,
    projectHash: null,
    trigger,
    scheduledFor: scheduledFor ?? null,
    status: 'running',
    phase: hasSlot ? 'executing' : 'queued',
    sessionId: null,
    sessionMode: taskSnapshot.sessionMode,
    sessionFallback: null,
    executionEnv: taskSnapshot.executionEnv,
    permissionMode: taskSnapshot.permissionMode,
    model: taskSnapshot.model ?? null,
    worktree: null,
    headlessDenyCount: 0,
    summary: null,
    errorCode: null,
    error: null,
    startedAt,
    finishedAt: null,
    durationMs: null,
    read: true, // 运行中初始为已读，落终态后置 false
    archived: false,
  };

  if (hasSlot) executingRunIds.add(runId);
  const entry = createLaunchEntry({ runId, taskId: taskSnapshot.id, runSnapshot: runObj, hasSlot });
  launchingRuns.set(runId, entry);

  try {
    await mutateRunsState((state) => {
      state.runs.unshift(runObj);
      return { changed: true };
    });
  } catch (err) {
    launchingRuns.delete(runId);
    runningTaskIds.delete(taskSnapshot.id);
    if (hasSlot) executingRunIds.delete(runId);
    entry.resolveLaunch();
    if (hasSlot && !stopped) void drainQueue();
    throw err;
  }

  const runDto = toRunDto(runObj);
  let summary = null;
  if (!stopped && !entry.cancelled && !isTaskDeleted(taskSnapshot.id)) {
    try {
      const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
      summary = computeSummary(tasksState, runsState);
      deps.broadcast({ type: 'automation:run-updated', run: runDto, summary });
    } catch {
      summary = null;
    }
  }

  if (stopped) {
    launchingRuns.delete(runId);
    runningTaskIds.delete(taskSnapshot.id);
    if (hasSlot) executingRunIds.delete(runId);
    entry.resolveLaunch();
    return { run: runDto, queued: !hasSlot, summary };
  }
  if (entry.cancelled || isTaskDeleted(taskSnapshot.id)) {
    const finalDto = await finalizeCancelledBeforeExecute(
      entry,
      isTaskDeleted(taskSnapshot.id) ? '所属任务已删除，运行已取消' : '运行已被用户中止',
    );
    try {
      const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
      summary = computeSummary(tasksState, runsState);
    } catch {}
    return { run: finalDto || runDto, queued: false, summary };
  }

  launchingRuns.delete(runId);
  if (hasSlot) {
    deps.executeRun(taskSnapshot, runObj, { onSettled: handleRunSettled });
    entry.resolveLaunch();
  } else {
    fifoQueue.push({
      runId,
      taskId: taskSnapshot.id,
      taskSnapshot: structuredClone(taskSnapshot),
      runSnapshot: runObj,
    });
    entry.resolveLaunch();
    // 防止在 submitRun 跨 await 期间并发槽已释放导致队列永久饥饿
    if (!stopped && executingRunIds.size < maxConcurrentRuns) {
      void drainQueue();
    }
  }

  return { run: runDto, queued: !hasSlot, summary };
}

/**
 * 取消一次运行中记录（支持 launching 占位、queued 立即出队或 executing 中止并等待停稳上限 4.5s）。
 */
export async function cancelRun(runId) {
  // 0. 若正处于 submitRun / drainQueue 跨 await 占位期：标记取消并等待交接/收敛完成
  const launching = launchingRuns.get(runId);
  if (launching) {
    launching.cancelled = true;
    await raceWithTimeout(launching.launchDone, CANCEL_WAIT_MS);
    if (launching.settledCancelled) {
      const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
      const found = runsState.runs.find((r) => r.id === runId);
      const summary = computeSummary(tasksState, runsState);
      return { run: found ? toRunDto(found) : launching.finalDto, summary };
    }
    // 若在标记取消前刚好完成交接（进入 fifoQueue 或 activeRuns），继续走后续分支衔接中止
  }

  // 1. 若在 FIFO 排队中：先出队防被拉起，先回写任务表、再落盘 Run 终态，紧接同步释放单任务锁
  const qIdx = fifoQueue.findIndex((item) => item.runId === runId);
  if (qIdx !== -1) {
    const [item] = fifoQueue.splice(qIdx, 1);
    const finishedMs = deps.now();
    const startedMs = Date.parse(item.runSnapshot.startedAt) || finishedMs;
    const finishedAt = new Date(finishedMs).toISOString();

    let finalDto = null;
    try {
      if (!isTaskDeleted(item.taskId)) {
        await mutateTasksState((state) => {
          if (isTaskDeleted(item.taskId)) return { changed: false };
          const t = state.tasks.find((x) => x.id === item.taskId);
          if (!t) return { changed: false };
          t.lastRunAt = item.runSnapshot.startedAt;
          t.lastRunId = runId;
          t.lastRunStatus = 'cancelled';
          t.updatedAt = finishedAt;
          return { changed: true };
        }).catch(() => {});
      }

      finalDto = await mutateRunsState((state) => {
        const idx = state.runs.findIndex((r) => r.id === runId);
        if (idx === -1) return { changed: false, result: null };
        state.runs[idx] = {
          ...state.runs[idx],
          status: 'cancelled',
          phase: 'done',
          errorCode: 'AUTO_CANCELLED_BY_USER',
          error: '运行已被用户中止',
          finishedAt,
          durationMs: Math.max(0, finishedMs - startedMs),
          read: false,
        };
        return { changed: true, result: toRunDto(state.runs[idx]) };
      });
    } finally {
      runningTaskIds.delete(item.taskId);
    }

    const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
    const summary = computeSummary(tasksState, runsState);
    if (finalDto) {
      deps.broadcast({ type: 'automation:run-updated', run: finalDto, summary });
      deps.broadcast({ type: 'automation:summary', summary });
    }
    return { run: finalDto, summary };
  }

  // 2. 若在执行中（含 settleRun 收尾期）：发中止并等待最多 4500ms（3000ms 硬收敛 + 1500ms 落盘余量）
  const settlePromise = deps.requestStop(runId, 'user');
  if (settlePromise) {
    await raceWithTimeout(settlePromise, CANCEL_WAIT_MS);
    const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
    const found = runsState.runs.find((r) => r.id === runId);
    const summary = computeSummary(tasksState, runsState);
    return { run: found ? toRunDto(found) : null, summary };
  }

  // 3. 既不在队列也不在活跃上下文：查磁盘判断状态
  const runsState = await readRunsState();
  const existing = runsState.runs.find((r) => r.id === runId);
  if (!existing) {
    throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
  }
  if (existing.status !== 'running') {
    throw new AutomationError(409, 'AUTO_RUN_NOT_RUNNING', '该运行已结束');
  }

  // 孤儿 running 记录兜底收敛：在 mutateRunsState 内二次核验仍为 running 才落盘，仅无活跃同任务运行时才释放锁
  const finishedMs = deps.now();
  const startedMs = Date.parse(existing.startedAt) || finishedMs;
  const finishedAt = new Date(finishedMs).toISOString();
  let finalDto = null;
  let alreadyTerminal = false;
  let missingInStore = false;
  try {
    const res = await mutateRunsState((state) => {
      const idx = state.runs.findIndex((r) => r.id === runId);
      if (idx === -1) return { changed: false, result: { missing: true } };
      if (state.runs[idx].status !== 'running') {
        return { changed: false, result: { alreadyTerminal: true } };
      }
      state.runs[idx] = {
        ...state.runs[idx],
        status: 'cancelled',
        phase: 'done',
        errorCode: 'AUTO_CANCELLED_BY_USER',
        error: '运行已被用户中止',
        finishedAt,
        durationMs: Math.max(0, finishedMs - startedMs),
        read: false,
      };
      return { changed: true, result: { dto: toRunDto(state.runs[idx]) } };
    });
    if (res?.missing) missingInStore = true;
    else if (res?.alreadyTerminal) alreadyTerminal = true;
    else finalDto = res?.dto || null;

    if (finalDto && !isTaskDeleted(existing.taskId)) {
      await mutateTasksState((state) => {
        if (isTaskDeleted(existing.taskId)) return { changed: false };
        const t = state.tasks.find((x) => x.id === existing.taskId);
        if (!t) return { changed: false };
        if (t.lastRunStatus === 'running' || t.lastRunId === runId || t.lastRunStatus === null) {
          t.lastRunAt = existing.startedAt;
          t.lastRunId = runId;
          t.lastRunStatus = 'cancelled';
          t.updatedAt = finishedAt;
          return { changed: true };
        }
        return { changed: false };
      }).catch(() => {});
    }
  } finally {
    executingRunIds.delete(runId);
    if (getRunningRunIdForTask(existing.taskId) === null) {
      runningTaskIds.delete(existing.taskId);
    }
  }
  if (missingInStore) {
    throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
  }
  if (alreadyTerminal) {
    throw new AutomationError(409, 'AUTO_RUN_NOT_RUNNING', '该运行已结束');
  }
  const [tasksState, runsAfter] = await Promise.all([readTasksState(), readRunsState()]);
  const summary = computeSummary(tasksState, runsAfter);
  if (finalDto) {
    deps.broadcast({ type: 'automation:run-updated', run: finalDto, summary });
    deps.broadcast({ type: 'automation:summary', summary });
  }
  return { run: finalDto, summary };
}

/**
 * 更新全局最大并发上限并立即尝试拉起排队运行。
 */
export function updateMaxConcurrentRuns(nextMax) {
  maxConcurrentRuns = nextMax;
  void drainQueue();
}

/**
 * 任务增删改后通知调度器刷新定时器（零启用任务立即销毁定时器）。
 */
export async function syncSchedulerTimers() {
  if (stopped) return;
  await armNextTimerFromStore();
}

/**
 * 服务启动恢复（PLAN §8 / A01 / A23）：
 * - 零持久化文件时绝不建目录、绝不写文件、绝不挂定时器；
 * - 文件存在时收敛遗留 running 记录、清理遗留空新建工作树、同步任务 lastRunStatus，并执行一次单飞 reconcile。
 */
export async function bootAutomations() {
  installAutomationsRuntime();
  stopped = false;

  const boot = await loadPersistedForBoot();
  if (!boot.hadFiles) {
    clearAllTimers();
    return;
  }

  maxConcurrentRuns = boot.tasksState.settings.maxConcurrentRuns;
  const nowMs = deps.now();
  const nowIso = new Date(nowMs).toISOString();

  const staleTaskIds = new Map(); // taskId -> latest stale runId
  const orphanNewWorktrees = []; // [{ runId, cwd, wtPath, baseHead }]

  const hadStaleRunning = boot.runsState.runs.some((r) => r.status === 'running');
  if (hadStaleRunning) {
    await mutateRunsState((state) => {
      let changed = false;
      for (const r of state.runs) {
        if (r.status !== 'running') continue;
        const startedMs = Date.parse(r.startedAt) || nowMs;
        r.status = 'cancelled';
        r.phase = 'done';
        r.errorCode = 'AUTO_SERVER_RESTARTED';
        r.error = '服务重启导致运行中断';
        r.finishedAt = nowIso;
        r.durationMs = Math.max(0, nowMs - startedMs);
        r.read = false;
        if (r.worktree && r.worktree.status === 'active') {
          r.worktree.status = 'retained';
          if (r.sessionMode === 'new' && r.worktree.path) {
            orphanNewWorktrees.push({
              runId: r.id,
              cwd: r.cwd,
              wtPath: r.worktree.path,
              baseHead: r.worktree.baseHead,
            });
          }
        }
        staleTaskIds.set(r.taskId, r.id);
        changed = true;
      }
      return { changed };
    });

    // 尝试清理遗留的空新建工作树（无改动自动清理）
    for (const item of orphanNewWorktrees) {
      try {
        let dirExists = false;
        try { dirExists = (await fsp.stat(item.wtPath)).isDirectory(); } catch {}
        if (!dirExists) {
          await mutateRunsState((state) => {
            const hit = state.runs.find((r) => r.id === item.runId);
            if (hit?.worktree) {
              hit.worktree.status = 'auto_cleaned';
              return { changed: true };
            }
            return { changed: false };
          });
          continue;
        }
        const root = await findGitRoot(item.cwd, { timeoutMs: 5000 });
        if (root && isValidCommitSha(item.baseHead)) {
          const tr = await isManagedWorktreeTrustedForInternal({ mainCwd: root, wtPath: item.wtPath });
          if (tr?.trusted !== true) continue;
          const diff = await inspectWorktreeChanges(root, item.wtPath, item.baseHead, { timeoutMs: 5000 });
          if (diff.dirtyFileCount === 0 && diff.aheadCommitCount === 0) {
            await removeManagedWorktree({
              cwd: root,
              root,
              wtPath: item.wtPath,
              force: false,
              deleteBranch: true,
              allowedBranchPrefix: 'gui/auto-',
            });
            await mutateRunsState((state) => {
              const hit = state.runs.find((r) => r.id === item.runId);
              if (hit?.worktree) {
                hit.worktree.status = 'auto_cleaned';
                hit.worktree.dirtyFileCount = 0;
                hit.worktree.aheadCommitCount = 0;
                return { changed: true };
              }
              return { changed: false };
            });
          }
        }
      } catch {}
    }

    // 同步回写受影响任务的 lastRunStatus: 'cancelled'
    if (staleTaskIds.size > 0) {
      await mutateTasksState((state) => {
        let changed = false;
        for (const t of state.tasks) {
          if (!staleTaskIds.has(t.id)) continue;
          const staleRunId = staleTaskIds.get(t.id);
          if (t.lastRunStatus === 'running' || t.lastRunId === staleRunId || t.lastRunStatus === null) {
            t.lastRunStatus = 'cancelled';
            if (!t.lastRunId) t.lastRunId = staleRunId;
            t.updatedAt = nowIso;
            changed = true;
          }
        }
        return { changed };
      });
    }

    await broadcastSummaryOnly();
  }

  // 启动时跑一轮单飞 reconcile（处理错过补跑并按启用任务数武装或清空定时器）
  await requestReconcile();
}

/**
 * 优雅停机（注册于 utils/shutdown.js kill 阶段，必须同步完成）：
 * 立即置 stopped=true、销毁全部定时器、清空队列并中止活跃运行。
 */
export function stopAutomationsScheduler() {
  stopped = true;
  clearAllTimers();
  fifoQueue.length = 0;
  for (const entry of launchingRuns.values()) {
    entry.cancelled = true;
    try { entry.resolveLaunch(); } catch {}
  }
  launchingRuns.clear();
  runningTaskIds.clear();
  executingRunIds.clear();
  abortAllActiveRunsForShutdown();
}
