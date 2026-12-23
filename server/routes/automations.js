// r300: 自动化任务与收件箱 15 个 REST API 路由 + 同步前置校验 + Body Error Handler。
// 路由注册严格遵守：静态路径（/runs、/runs/mark-all-read、/preview-schedule、/settings）全部早于参数路径（/:id、/runs/:runId/*）。
import { Router } from 'express';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { isAuthorized } from '../services/auth.js';
import { checkWorkspacePath } from '../utils/safe-path.js';
import { workspaceTrustGate, isManagedWorktreeTrustedForInternal } from '../services/workspace-trust.js';
import {
  findGitRoot,
  hasGitHead,
  verifyBaseRef,
  listWorktrees,
  dirtyFiles,
  inspectWorktreeChanges,
  removeManagedWorktree,
  isLexicalAutoWorktreePath,
  sameWorktreePath,
  normPath,
  isValidCommitSha,
} from '../services/worktree-ops.js';
import {
  parseCron,
  previewCronRuns,
  describeScheduleZh,
  isValidTimeZone,
  getHostTimeZone,
  CronError,
} from '../utils/cron.js';
import {
  AutomationError,
  MAX_TASKS,
  MIN_CONCURRENT_RUNS,
  MAX_CONCURRENT_RUNS,
  MAX_RETAINED_WORKTREES_PER_TASK,
  MAX_RETAINED_WORKTREES_GLOBAL,
  VALID_RUN_STATUSES,
  assertPlainObjectPayload,
  validateTaskInput,
  readTasksState,
  readRunsState,
  mutateTasksState,
  mutateRunsState,
  countRetainedWorktrees,
  computeSummary,
  toTaskDto,
  toRunDto,
} from '../services/automations-store.js';
import {
  computeInitialNextRunAt,
  isTaskRunning,
  getRunningRunIdForTask,
  submitRun,
  cancelRun,
  updateMaxConcurrentRuns,
  syncSchedulerTimers,
} from '../services/automations-scheduler.js';
import { markTaskDeleted, isWorktreePathInActiveRun } from '../services/automations-runner.js';
import { broadcast } from '../broadcast.js';

const router = Router();

const VALID_FILTERS = new Set(['unread', 'all', 'archived']);
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function sendError(res, err) {
  if (err instanceof AutomationError) {
    if (err.status >= 500) {
      return res.status(err.status).json({
        ok: false,
        code: err.code,
        error: err.message,
      });
    }
    return res.status(err.status).json({
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.extra && typeof err.extra === 'object' ? err.extra : {}),
    });
  }
  if (err instanceof CronError) {
    return res.status(400).json({ ok: false, code: err.code, error: err.message });
  }
  if (err && err.isTrustDeny && err.deny) {
    return res.status(err.deny.status).json(err.deny.body);
  }
  console.error('[automations] 服务端内部异常:', err?.code || err?.name || 'Error');
  return res.status(500).json({
    ok: false,
    code: 'AUTO_INTERNAL_ERROR',
    error: '服务端处理自动化请求时发生内部错误，请稍后重试',
  });
}

function throwTrustDeny(deny) {
  const e = new Error(deny?.body?.error || 'workspace not trusted');
  e.isTrustDeny = true;
  e.deny = deny;
  throw e;
}

/**
 * 同步校验工作区路径存在性、工作区信任（含 Git 子目录仓根信任）与 Worktree 环境可用性。
 */
async function validateWorkspaceAndEnv(cwd, { executionEnv = 'local', worktreeBaseRef = null } = {}) {
  const pathGate = await checkWorkspacePath(cwd, {
    requireCanonical: true,
    legacy: true,
    mustExist: true,
  });
  // 形态非法、网络共享路径、目录不存在、无法解析或超时直接 400 AUTO_INVALID_CWD；
  // 位于 $HOME 外但合法存在的本地目录（OUTSIDE / LINK_OUTSIDE）交由 workspaceTrustGate 裁决（未信任返 403 WORKSPACE_NOT_TRUSTED，已信任按 chat.js 同口径放行）。
  if (!pathGate?.ok && pathGate?.code !== 'OUTSIDE' && pathGate?.code !== 'LINK_OUTSIDE') {
    throw new AutomationError(400, 'AUTO_INVALID_CWD', '工作区目录不存在或超出允许访问范围');
  }
  let isDir = false;
  try { isDir = (await fsp.stat(cwd)).isDirectory(); } catch {}
  if (!isDir) {
    throw new AutomationError(400, 'AUTO_INVALID_CWD', '工作区路径不是有效目录');
  }

  const cwdDeny = await workspaceTrustGate(cwd, { fresh: true });
  if (cwdDeny) throwTrustDeny(cwdDeny);

  if (executionEnv !== 'worktree') {
    return { rootReal: null };
  }

  const root = await findGitRoot(cwd, { timeoutMs: 5000 });
  if (!root) {
    throw new AutomationError(400, 'AUTO_WORKTREE_UNAVAILABLE', '目标工作区不是 Git 仓库，无法使用隔离工作树');
  }

  let rootReal = root;
  try { rootReal = await fsp.realpath(root); } catch {}
  // A16 / PLAN §5.2：当 cwd 为 Git 子目录且选 worktree 时，同步校验仓库根已信任
  const rootDeny = await workspaceTrustGate(rootReal, { fresh: true });
  if (rootDeny) throwTrustDeny(rootDeny);

  const hasHead = await hasGitHead(rootReal, { timeoutMs: 5000 });
  if (!hasHead) {
    throw new AutomationError(400, 'AUTO_WORKTREE_UNAVAILABLE', '目标 Git 仓库尚无提交，无法创建隔离工作树');
  }

  if (worktreeBaseRef) {
    const refCheck = await verifyBaseRef(rootReal, worktreeBaseRef, { timeoutMs: 5000 });
    if (!refCheck.ok) {
      throw new AutomationError(400, 'AUTO_WORKTREE_UNAVAILABLE', '指定的基线分支或提交不存在');
    }
  }

  return { rootReal };
}

/**
 * 检查 reuse + worktree 任务的既有托管工作树是否仍在磁盘与 git worktree list 中有效。
 */
async function hasReusableManagedWorktree(task, rootReal) {
  if (task.sessionMode !== 'reuse' || !task.managedWorktreePath || !rootReal) return false;
  let existsOnDisk = false;
  try { existsOnDisk = (await fsp.stat(task.managedWorktreePath)).isDirectory(); } catch {}
  if (!existsOnDisk) return false;
  try {
    const trees = await listWorktrees(rootReal, { timeoutMs: 10_000 });
    const targetNorm = normPath(task.managedWorktreePath);
    let wtRealNorm = targetNorm;
    try { wtRealNorm = normPath(await fsp.realpath(task.managedWorktreePath)); } catch {}
    for (const t of trees) {
      if (t.prunable) continue;
      let pNorm = normPath(t.path);
      if (pNorm !== targetNorm && pNorm !== wtRealNorm) {
        try { pNorm = normPath(await fsp.realpath(t.path)); } catch {}
      }
      if (pNorm === targetNorm || pNorm === wtRealNorm) return true;
    }
  } catch {}
  return false;
}

/**
 * 同步前置校验（供 POST /:id/run 与 POST /runs/:runId/retry 共用）：
 * 任一校验失败直接抛错拒返，绝不创建 Run 记录。
 */
async function preflightSyncRun(task) {
  if (isTaskRunning(task.id)) {
    throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
  }
  const { rootReal } = await validateWorkspaceAndEnv(task.cwd, {
    executionEnv: task.executionEnv,
    worktreeBaseRef: task.worktreeBaseRef,
  });

  if (task.executionEnv === 'worktree') {
    const reusing = await hasReusableManagedWorktree(task, rootReal);
    if (!reusing) {
      // 代码致命 #3 + 重要-3: reuse 托管目录已被外部删除时，先释放该已丢失路径占用的旧 retained 配额并广播 WS，避免误拦重建
      if (task.sessionMode === 'reuse' && task.managedWorktreePath) {
        let oldDirExists = false;
        try { oldDirExists = (await fsp.stat(task.managedWorktreePath)).isDirectory(); } catch {}
        if (!oldDirExists) {
          const updatedDtos = await markWorktreeRunsStatus(task.managedWorktreePath, 'auto_cleaned');
          await broadcastUpdatedRuns(updatedDtos);
        }
      }
      const runsState = await readRunsState();
      const counts = countRetainedWorktrees(runsState.runs, task.id);
      if (
        counts.taskCount >= MAX_RETAINED_WORKTREES_PER_TASK
        || counts.globalCount >= MAX_RETAINED_WORKTREES_GLOBAL
      ) {
        throw new AutomationError(
          409,
          'AUTO_WORKTREE_LIMIT_REACHED',
          '保留的隔离工作树数量已达上限，请先清理旧工作树',
        );
      }
    }
  }
}

/**
 * 将 automation-runs.json 中指向同一规范化工作树路径的所有 retained 记录批量更新为目标状态（auto_cleaned / cleaned）。
 */
async function markWorktreeRunsStatus(wtPath, newStatus) {
  if (typeof wtPath !== 'string' || !wtPath) return [];
  const updatedDtos = [];
  await mutateRunsState(async (state) => {
    let changed = false;
    for (const r of state.runs) {
      if (r.worktree?.status === 'retained' && r.worktree.path && await sameWorktreePath(r.worktree.path, wtPath)) {
        r.worktree = { ...r.worktree, status: newStatus };
        updatedDtos.push(toRunDto(r));
        changed = true;
      }
    }
    return { changed };
  });
  return updatedDtos;
}

async function broadcastUpdatedRuns(updatedDtos) {
  if (!Array.isArray(updatedDtos) || updatedDtos.length === 0) return;
  try {
    const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
    const summary = computeSummary(tasksState, runsState);
    for (const dto of updatedDtos) {
      broadcast({ type: 'automation:run-updated', run: dto, summary });
    }
    broadcast({ type: 'automation:summary', summary });
  } catch {}
}

/**
 * PATCH 环境变更或 DELETE 任务时处置旧托管工作树（PLAN §5.2 N3 / A22）：
 * - 无改动（dirty === 0 && ahead === 0）：自动移除并将历史记录同路径 retained 全部标为 auto_cleaned 且广播 WS；
 * - 有改动或基线不可核验：严格保守保留目录并返回 retainedWorktreePath。
 */
async function disposeManagedWorktreeOnChange(task) {
  const wtPath = task?.managedWorktreePath;
  if (!wtPath) return { retainedWorktreePath: null };

  let existsOnDisk = false;
  try { existsOnDisk = (await fsp.stat(wtPath)).isDirectory(); } catch {}
  if (!existsOnDisk) {
    const updatedDtos = await markWorktreeRunsStatus(wtPath, 'auto_cleaned');
    await broadcastUpdatedRuns(updatedDtos);
    return { retainedWorktreePath: null };
  }

  try {
    const root = await findGitRoot(task.cwd, { timeoutMs: 5000 });
    if (!root) return { retainedWorktreePath: wtPath };
    let rootReal = root;
    try { rootReal = await fsp.realpath(root); } catch {}
    // I1: 强制核验受管范围返回 trusted === true，绝不忽略返回值
    const tr = await isManagedWorktreeTrustedForInternal({ mainCwd: rootReal, wtPath });
    if (tr?.trusted !== true) {
      return { retainedWorktreePath: wtPath };
    }

    // 重要-1: 定位最初基线 baseHead（优先任务自身持久化基线 → 历史最早同路径合法 baseHead → 主仓 HEAD）；
    // 三者均无效时无法核验领先提交，严格保守保留，绝不回退 dirtyFiles 自动删目录。
    let baseHead = isValidCommitSha(task.managedWorktreeBaseHead) ? task.managedWorktreeBaseHead : null;
    if (!baseHead) {
      const runsState = await readRunsState();
      for (let i = runsState.runs.length - 1; i >= 0; i -= 1) {
        const r = runsState.runs[i];
        if (r.worktree?.path && await sameWorktreePath(r.worktree.path, wtPath) && isValidCommitSha(r.worktree.baseHead)) {
          baseHead = r.worktree.baseHead;
          break;
        }
      }
    }
    if (!baseHead) {
      const ref = await verifyBaseRef(rootReal, 'HEAD', { timeoutMs: 5000 });
      if (ref.ok) baseHead = ref.sha;
    }
    if (!isValidCommitSha(baseHead)) {
      return { retainedWorktreePath: wtPath };
    }

    const diff = await inspectWorktreeChanges(rootReal, wtPath, baseHead, { timeoutMs: 10_000 });
    if (diff.dirtyFileCount === 0 && diff.aheadCommitCount === 0) {
      await removeManagedWorktree({
        cwd: rootReal,
        root: rootReal,
        wtPath,
        force: false,
        deleteBranch: true,
        allowedBranchPrefix: 'gui/auto-',
        timeoutMs: 15_000,
      });
      const updatedDtos = await markWorktreeRunsStatus(wtPath, 'auto_cleaned');
      await broadcastUpdatedRuns(updatedDtos);
      return { retainedWorktreePath: null };
    }
    return { retainedWorktreePath: wtPath };
  } catch {
    return { retainedWorktreePath: wtPath };
  }
}

function parseBoolOption(queryVal, bodyVal, defaultVal) {
  if (typeof bodyVal === 'boolean') return bodyVal;
  if (queryVal === '1' || queryVal === 'true') return true;
  if (queryVal === '0' || queryVal === 'false') return false;
  return defaultVal;
}

// ── 1. GET /api/automations ───────────────────────────────────────────────────
router.get('/automations', async (_req, res) => {
  try {
    const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
    const tasks = tasksState.tasks
      .slice()
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .map((t) => toTaskDto(t, { includePrompt: true }));
    const summary = computeSummary(tasksState, runsState);
    res.json({ ok: true, tasks, settings: tasksState.settings, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 3. POST /api/automations ──────────────────────────────────────────────────
router.post('/automations', async (req, res) => {
  try {
    const nowMs = Date.now();
    const fields = validateTaskInput(req.body, { isCreate: true, nowMs });

    // 先检查任务上限再做慢 IO（队列内还会再检查一次防并发突破 100）
    const curState = await readTasksState();
    if (curState.tasks.length >= MAX_TASKS) {
      throw new AutomationError(400, 'AUTO_TASK_LIMIT_REACHED', `自动化任务数量已达上限（${MAX_TASKS} 条）`);
    }

    await validateWorkspaceAndEnv(fields.cwd, {
      executionEnv: fields.executionEnv,
      worktreeBaseRef: fields.worktreeBaseRef,
    });

    const nowIso = new Date(nowMs).toISOString();
    const task = {
      id: crypto.randomUUID(),
      ...fields,
      nextRunAt: fields.enabled ? computeInitialNextRunAt(fields, nowMs) : null,
      lastRunAt: null,
      lastRunId: null,
      lastRunStatus: null,
      lastSessionId: null,
      managedWorktreePath: null,
      managedWorktreeBranch: null,
      managedWorktreeBaseHead: null,
      lastMissedSkippedAt: null,
      lastOverlapSkippedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const tasksState = await mutateTasksState((state) => {
      if (state.tasks.length >= MAX_TASKS) {
        throw new AutomationError(400, 'AUTO_TASK_LIMIT_REACHED', `自动化任务数量已达上限（${MAX_TASKS} 条）`);
      }
      state.tasks.unshift(task);
      return { changed: true, result: structuredClone(state) };
    });

    await syncSchedulerTimers();

    const runsState = await readRunsState();
    const summary = computeSummary(tasksState, runsState);
    const fullDto = toTaskDto(task, { includePrompt: true });
    broadcast({
      type: 'automation:task-changed',
      action: 'created',
      taskId: task.id,
      task: toTaskDto(task, { includePrompt: false }),
      summary,
    });
    res.status(201).json({ ok: true, task: fullDto, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 7. POST /api/automations/preview-schedule（静态路由，早于 /:id）─────────────
router.post('/automations/preview-schedule', (req, res) => {
  try {
    const body = assertPlainObjectPayload(req.body);
    const { scheduleType, cronExpr, runAt } = body;
    if (scheduleType !== 'cron' && scheduleType !== 'once') {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'scheduleType 仅支持 cron 或 once');
    }
    let timezone;
    if (body.timezone !== undefined && body.timezone !== null && body.timezone !== '') {
      if (!isValidTimeZone(body.timezone)) {
        throw new AutomationError(400, 'AUTO_INVALID_TIMEZONE', '无效的时区标识');
      }
      timezone = body.timezone;
    } else {
      timezone = getHostTimeZone();
    }

    const nowMs = Date.now();
    if (scheduleType === 'cron') {
      const parsed = parseCron(cronExpr);
      const nextRuns = previewCronRuns(parsed, { fromMs: nowMs, timezone, count: 3 });
      const scheduleText = describeScheduleZh({ scheduleType: 'cron', cronExpr: parsed.normalizedExpr, timezone });
      return res.json({
        ok: true,
        valid: true,
        normalizedExpr: parsed.normalizedExpr,
        timezone,
        scheduleText,
        nextRuns,
      });
    }

    if (typeof runAt !== 'string' || !ISO_DATETIME_RE.test(runAt.trim())) {
      throw new AutomationError(400, 'AUTO_INVALID_RUN_AT', '一次性任务时间必须晚于当前时间');
    }
    const ms = Date.parse(runAt.trim());
    if (!Number.isFinite(ms) || ms <= nowMs) {
      throw new AutomationError(400, 'AUTO_INVALID_RUN_AT', '一次性任务时间必须晚于当前时间');
    }
    const iso = new Date(ms).toISOString();
    const scheduleText = describeScheduleZh({ scheduleType: 'once', runAt: iso, timezone });
    return res.json({
      ok: true,
      valid: true,
      normalizedExpr: null,
      timezone,
      scheduleText,
      nextRuns: [iso],
    });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 8. PUT /api/automations/settings（静态路由，早于 /:id）──────────────────────
router.put('/automations/settings', async (req, res) => {
  try {
    const body = assertPlainObjectPayload(req.body);
    const val = body.maxConcurrentRuns;
    if (!Number.isInteger(val) || val < MIN_CONCURRENT_RUNS || val > MAX_CONCURRENT_RUNS) {
      throw new AutomationError(
        400,
        'AUTO_INVALID_INPUT',
        `maxConcurrentRuns 必须为 ${MIN_CONCURRENT_RUNS}..${MAX_CONCURRENT_RUNS} 的整数`,
      );
    }

    const tasksState = await mutateTasksState((state) => {
      state.settings.maxConcurrentRuns = val;
      return { changed: true, result: structuredClone(state) };
    });

    updateMaxConcurrentRuns(val);

    const runsState = await readRunsState();
    const summary = computeSummary(tasksState, runsState);
    broadcast({ type: 'automation:summary', summary });
    res.json({ ok: true, settings: { maxConcurrentRuns: val }, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 9. GET /api/automations/runs（静态路由，早于 /:id）──────────────────────────
router.get('/automations/runs', async (req, res) => {
  try {
    const filter = req.query.filter === undefined ? 'all' : String(req.query.filter);
    if (!VALID_FILTERS.has(filter)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'filter 仅支持 unread、all 或 archived');
    }
    const taskId = req.query.taskId !== undefined && req.query.taskId !== '' ? String(req.query.taskId) : null;
    const status = req.query.status !== undefined && req.query.status !== '' ? String(req.query.status) : null;
    if (status && !VALID_RUN_STATUSES.has(status)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '无效的 status 筛选值');
    }

    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'limit 须为 1..200 的整数');
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'offset 须为不小于 0 的整数');
    }

    const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
    const filtered = runsState.runs
      .filter((r) => {
        if (filter === 'unread') {
          if (r.status === 'running' || r.read !== false || r.archived !== false) return false;
        } else if (filter === 'all') {
          if (r.archived === true) return false;
        } else if (filter === 'archived') {
          if (r.archived !== true) return false;
        }
        if (taskId && r.taskId !== taskId) return false;
        if (status && r.status !== status) return false;
        return true;
      })
      .sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0));

    const total = filtered.length;
    const page = filtered.slice(offset, offset + limit).map(toRunDto);
    const summary = computeSummary(tasksState, runsState);
    res.json({ ok: true, runs: page, total, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 12. POST /api/automations/runs/mark-all-read（静态路由，早于 /runs/:runId）──
router.post('/automations/runs/mark-all-read', async (req, res) => {
  try {
    const body = assertPlainObjectPayload(req.body ?? {}, { allowEmpty: true });
    let taskId = null;
    if (body.taskId !== undefined && body.taskId !== null && body.taskId !== '') {
      if (typeof body.taskId !== 'string') {
        throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'taskId 必须为字符串');
      }
      taskId = body.taskId;
    }

    let updated = 0;
    const runsState = await mutateRunsState((state) => {
      for (const r of state.runs) {
        if (r.status === 'running' || r.archived === true || r.read === true) continue;
        if (taskId && r.taskId !== taskId) continue;
        r.read = true;
        updated += 1;
      }
      return { changed: updated > 0, result: structuredClone(state) };
    });

    const tasksState = await readTasksState();
    const summary = computeSummary(tasksState, runsState);
    if (updated > 0) {
      broadcast({ type: 'automation:summary', summary });
    }
    res.json({ ok: true, updated, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 10. GET /api/automations/runs/:runId ──────────────────────────────────────
router.get('/automations/runs/:runId', async (req, res) => {
  try {
    const runsState = await readRunsState();
    const hit = runsState.runs.find((r) => r.id === req.params.runId);
    if (!hit) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
    res.json({ ok: true, run: toRunDto(hit) });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 11. PATCH /api/automations/runs/:runId ────────────────────────────────────
router.patch('/automations/runs/:runId', async (req, res) => {
  try {
    const body = assertPlainObjectPayload(req.body);
    const hasRead = Object.hasOwn(body, 'read');
    const hasArchived = Object.hasOwn(body, 'archived');
    if (!hasRead && !hasArchived) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '至少提供 read 或 archived 字段之一');
    }
    if (hasRead && typeof body.read !== 'boolean') {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'read 必须为布尔值');
    }
    if (hasArchived && typeof body.archived !== 'boolean') {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'archived 必须为布尔值');
    }

    let updatedRun = null;
    const runsState = await mutateRunsState((state) => {
      const hit = state.runs.find((r) => r.id === req.params.runId);
      if (!hit) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
      if (hit.status === 'running') {
        throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法执行此操作');
      }

      const nextArchived = hasArchived ? body.archived : hit.archived;
      if (nextArchived === true && hasRead && body.read === false) {
        throw new AutomationError(409, 'AUTO_RUN_ARCHIVED', '已归档记录需先取消归档再标为未读');
      }

      let nextRead = hasRead ? body.read : hit.read;
      if (nextArchived === true) nextRead = true;

      hit.archived = nextArchived;
      hit.read = nextRead;
      updatedRun = toRunDto(hit);
      return { changed: true, result: structuredClone(state) };
    });

    const tasksState = await readTasksState();
    const summary = computeSummary(tasksState, runsState);
    broadcast({ type: 'automation:run-updated', run: updatedRun, summary });
    res.json({ ok: true, run: updatedRun, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 13. POST /api/automations/runs/:runId/cancel ──────────────────────────────
router.post('/automations/runs/:runId/cancel', async (req, res) => {
  try {
    const { run, summary } = await cancelRun(req.params.runId);
    if (!run) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
    res.json({ ok: true, run, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 14. POST /api/automations/runs/:runId/retry ───────────────────────────────
router.post('/automations/runs/:runId/retry', async (req, res) => {
  try {
    const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
    const oldRun = runsState.runs.find((r) => r.id === req.params.runId);
    if (!oldRun) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
    if (oldRun.status === 'running' || oldRun.status === 'succeeded') {
      throw new AutomationError(409, 'AUTO_RUN_NOT_RETRYABLE', '仅失败、超时或已中止的运行支持重试');
    }
    const task = tasksState.tasks.find((t) => t.id === oldRun.taskId);
    if (!task) throw new AutomationError(404, 'AUTO_TASK_NOT_FOUND', '自动化任务不存在');

    await preflightSyncRun(task);
    const { run, queued, summary } = await submitRun(task, { trigger: 'retry', scheduledFor: null });
    res.status(202).json({ ok: true, run, queued, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 15. DELETE /api/automations/runs/:runId/worktree ──────────────────────────
router.delete('/automations/runs/:runId/worktree', async (req, res) => {
  try {
    const body = assertPlainObjectPayload(req.body ?? {}, { allowEmpty: true });
    const force = parseBoolOption(req.query.force, body.force, false);
    const deleteBranch = parseBoolOption(req.query.deleteBranch, body.deleteBranch, true);

    const runsState = await readRunsState();
    const hit = runsState.runs.find((r) => r.id === req.params.runId);
    if (!hit) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');

    // ① 本次运行仍在跑 → 409 AUTO_RUN_ACTIVE
    if (hit.status === 'running') {
      throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法执行此操作');
    }
    // ② 所属任务存在任一运行中记录 → 409 AUTO_TASK_RUNNING（F4 防误删共享复用目录）
    if (isTaskRunning(hit.taskId)) {
      throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
    }

    // ③ 无工作树或已清理 → 幂等返回 200 alreadyCleaned: true
    if (!hit.worktree || !hit.worktree.path || hit.worktree.status === 'auto_cleaned' || hit.worktree.status === 'cleaned') {
      return res.json({ ok: true, run: toRunDto(hit), alreadyCleaned: true });
    }

    const wtPath = hit.worktree.path;
    let existsOnDisk = false;
    try { existsOnDisk = (await fsp.stat(wtPath)).isDirectory(); } catch {}

    const root = await findGitRoot(hit.cwd, { timeoutMs: 5000 });
    let rootReal = root;
    if (root) {
      try { rootReal = await fsp.realpath(root); } catch {}
    }

    if (existsOnDisk) {
      if (!rootReal) {
        throw new AutomationError(400, 'AUTO_WORKTREE_UNAVAILABLE', '无法定位目标工作树所属 Git 仓库根');
      }
      const rootDeny = await workspaceTrustGate(rootReal, { fresh: true });
      if (rootDeny) throwTrustDeny(rootDeny);
      // I1: 强制 4 条件受管范围核验，必须 trusted === true 才允许清理
      const tr = await isManagedWorktreeTrustedForInternal({ mainCwd: rootReal, wtPath });
      if (tr?.trusted !== true) {
        throw new AutomationError(403, 'AUTO_WORKTREE_UNTRUSTED', '目标工作树不在自动化受管范围内，已拒绝清理');
      }
      if (!force) {
        // I1: force=false 时 dirtyFiles 失败必须直接上抛，绝不静默回退旧快照导致误删脏树
        const files = await dirtyFiles(wtPath, { timeoutMs: 10_000 });
        const dirtyCount = files.filter((f) => !f.origin).length;
        if (dirtyCount > 0) {
          throw new AutomationError(
            409,
            'AUTO_WORKTREE_DIRTY',
            '工作树包含未提交改动，请确认强制清理',
            { dirtyFileCount: dirtyCount },
          );
        }
      }
      // I1 防 TOCTOU：真正删树前二次复核任务运行态与活跃运行工作树路径占用
      if (isTaskRunning(hit.taskId) || await isWorktreePathInActiveRun(wtPath)) {
        throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
      }
      await removeManagedWorktree({
        cwd: rootReal,
        root: rootReal,
        wtPath,
        force,
        deleteBranch,
        allowedBranchPrefix: 'gui/auto-',
        timeoutMs: 15_000,
      });
    } else if (rootReal) {
      // 目录已被外部删掉：校验词法受管路径后再清理残留 git worktree 元数据与受管分支
      if (!isLexicalAutoWorktreePath(rootReal, wtPath)) {
        throw new AutomationError(403, 'AUTO_WORKTREE_UNTRUSTED', '目标工作树路径不在自动化受管范围内，已拒绝清理');
      }
      if (isTaskRunning(hit.taskId) || await isWorktreePathInActiveRun(wtPath)) {
        throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
      }
      try {
        await removeManagedWorktree({
          cwd: rootReal,
          root: rootReal,
          wtPath,
          force: true,
          deleteBranch,
          allowedBranchPrefix: 'gui/auto-',
          timeoutMs: 15_000,
        });
      } catch {}
    }

    // ④ 清理成功后，同步将所有指向同一规范化路径的 retained Run 置为 cleaned，并清空对应任务指针
    const updatedDtos = await markWorktreeRunsStatus(wtPath, 'cleaned');
    await mutateTasksState(async (state) => {
      let changed = false;
      for (const t of state.tasks) {
        if (t.managedWorktreePath && await sameWorktreePath(t.managedWorktreePath, wtPath)) {
          t.managedWorktreePath = null;
          t.managedWorktreeBranch = null;
          t.managedWorktreeBaseHead = null;
          changed = true;
        }
      }
      return { changed };
    });

    const [tasksAfter, runsAfter] = await Promise.all([readTasksState(), readRunsState()]);
    const finalRun = runsAfter.runs.find((r) => r.id === hit.id);
    const finalDto = finalRun ? toRunDto(finalRun) : toRunDto({ ...hit, worktree: { ...hit.worktree, status: 'cleaned' } });
    const summary = computeSummary(tasksAfter, runsAfter);
    for (const dto of updatedDtos) {
      broadcast({ type: 'automation:run-updated', run: dto, summary });
    }
    broadcast({ type: 'automation:summary', summary });
    res.json({ ok: true, run: finalDto });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 2. GET /api/automations/:id（参数路由，位于静态路径之后）────────────────────
router.get('/automations/:id', async (req, res) => {
  try {
    const tasksState = await readTasksState();
    const task = tasksState.tasks.find((t) => t.id === req.params.id);
    if (!task) throw new AutomationError(404, 'AUTO_TASK_NOT_FOUND', '自动化任务不存在');
    res.json({ ok: true, task: toTaskDto(task, { includePrompt: true }) });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 4. PATCH /api/automations/:id ─────────────────────────────────────────────
router.patch('/automations/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const curState = await readTasksState();
    const existing = curState.tasks.find((t) => t.id === id);
    if (!existing) throw new AutomationError(404, 'AUTO_TASK_NOT_FOUND', '自动化任务不存在');

    const nowMs = Date.now();
    const fields = validateTaskInput(req.body, { isCreate: false, existingTask: existing, nowMs });

    const envChanged = fields.cwd !== existing.cwd
      || fields.executionEnv !== existing.executionEnv
      || fields.sessionMode !== existing.sessionMode
      || (fields.worktreeBaseRef ?? null) !== (existing.worktreeBaseRef ?? null);

    if (envChanged && isTaskRunning(id)) {
      throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
    }

    // 除纯停用（仅传 { enabled: false }）外，所有修改均同步复检工作区存在性、信任与 Git 环境（INTERFACE §3 / A05）
    const bodyKeys = Object.keys(req.body);
    const isPureDisable = bodyKeys.length === 1 && bodyKeys[0] === 'enabled' && req.body.enabled === false;
    if (!isPureDisable) {
      await validateWorkspaceAndEnv(fields.cwd, {
        executionEnv: fields.executionEnv,
        worktreeBaseRef: fields.worktreeBaseRef,
      });
    }

    const scheduleChanged = fields.scheduleType !== existing.scheduleType
      || (fields.cronExpr ?? null) !== (existing.cronExpr ?? null)
      || (fields.runAt ?? null) !== (existing.runAt ?? null)
      || fields.timezone !== existing.timezone;

    // 代码重要 #3: 先在 mutateTasksState 内原子校验 !isTaskRunning(id) 并清空指针落盘，随后再清理旧托管工作树
    const nowIso = new Date(nowMs).toISOString();
    let updatedTask = null;
    let oldSnapshotForWorktree = null;
    const tasksState = await mutateTasksState((state) => {
      const idx = state.tasks.findIndex((t) => t.id === id);
      if (idx === -1) throw new AutomationError(404, 'AUTO_TASK_NOT_FOUND', '自动化任务不存在');
      const cur = state.tasks[idx];
      if (envChanged && isTaskRunning(id)) {
        throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
      }
      if (envChanged && cur.managedWorktreePath) {
        oldSnapshotForWorktree = { ...cur };
      }

      let nextRunAt = cur.nextRunAt;
      if (!fields.enabled) {
        nextRunAt = null;
      } else if (!cur.enabled || scheduleChanged || !cur.nextRunAt) {
        nextRunAt = computeInitialNextRunAt(fields, nowMs);
      }

      const nextTask = {
        ...cur,
        ...fields,
        nextRunAt,
        ...(envChanged ? {
          lastSessionId: null,
          managedWorktreePath: null,
          managedWorktreeBranch: null,
          managedWorktreeBaseHead: null,
        } : {}),
        updatedAt: nowIso,
      };
      state.tasks[idx] = nextTask;
      updatedTask = nextTask;
      return { changed: true, result: structuredClone(state) };
    });

    let retainedWorktreePath = null;
    if (oldSnapshotForWorktree) {
      const disposed = await disposeManagedWorktreeOnChange(oldSnapshotForWorktree);
      retainedWorktreePath = disposed.retainedWorktreePath;
    }

    await syncSchedulerTimers();

    const runsState = await readRunsState();
    const summary = computeSummary(tasksState, runsState);
    broadcast({
      type: 'automation:task-changed',
      action: 'updated',
      taskId: id,
      task: toTaskDto(updatedTask, { includePrompt: false }),
      summary,
    });
    res.json({
      ok: true,
      task: toTaskDto(updatedTask, { includePrompt: true }),
      retainedWorktreePath,
      summary,
    });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 5. DELETE /api/automations/:id ────────────────────────────────────────────
router.delete('/automations/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const body = assertPlainObjectPayload(req.body ?? {}, { allowEmpty: true });
    const force = parseBoolOption(req.query.force, body.force, false);

    const curState = await readTasksState();
    const existing = curState.tasks.find((t) => t.id === id);
    if (!existing) throw new AutomationError(404, 'AUTO_TASK_NOT_FOUND', '自动化任务不存在');

    if (isTaskRunning(id)) {
      if (!force) {
        throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
      }
      // 先标记已删（防迟到 turnEnd 复活任务），再中止并等待停稳（上限 4.5s）
      markTaskDeleted(id);
      const activeRunId = getRunningRunIdForTask(id);
      if (activeRunId) {
        try { await cancelRun(activeRunId); } catch {}
      }
    } else {
      markTaskDeleted(id);
    }

    // 加固-5: 先在 mutateTasksState 内原子移除任务落盘，再处置旧托管工作树
    let removedTask = null;
    const tasksState = await mutateTasksState((state) => {
      const idx = state.tasks.findIndex((t) => t.id === id);
      if (idx === -1) return { changed: false, result: structuredClone(state) };
      removedTask = state.tasks[idx];
      state.tasks.splice(idx, 1);
      return { changed: true, result: structuredClone(state) };
    });

    let retainedWorktreePath = null;
    if (removedTask?.managedWorktreePath) {
      const disposed = await disposeManagedWorktreeOnChange(removedTask);
      retainedWorktreePath = disposed.retainedWorktreePath;
    }

    await syncSchedulerTimers();

    const runsState = await readRunsState();
    const summary = computeSummary(tasksState, runsState);
    broadcast({
      type: 'automation:task-changed',
      action: 'deleted',
      taskId: id,
      summary,
    });
    broadcast({ type: 'automation:summary', summary });
    res.json({ ok: true, id, retainedWorktreePath, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── 6. POST /api/automations/:id/run ──────────────────────────────────────────
router.post('/automations/:id/run', async (req, res) => {
  try {
    const tasksState = await readTasksState();
    const task = tasksState.tasks.find((t) => t.id === req.params.id);
    if (!task) throw new AutomationError(404, 'AUTO_TASK_NOT_FOUND', '自动化任务不存在');

    await preflightSyncRun(task);
    const { run, queued, summary } = await submitRun(task, { trigger: 'manual', scheduledFor: null });
    res.status(202).json({ ok: true, run, queued, summary });
  } catch (err) {
    sendError(res, err);
  }
});

// ── Body Error Handler（对齐 xsessionBodyErrorHandler 鉴权优先模式）──────────────
const AUTO_URL_RE = /^\/api\/automations(\/[^?]*)?(?:\?|$)/i;
export function automationsBodyErrorHandler(err, req, res, next) {
  const m = AUTO_URL_RE.exec(req.originalUrl || '');
  const isBodyError = typeof err?.type === 'string' && err.status >= 400 && err.status < 500;
  if (!m || !isBodyError || res.headersSent || !isAuthorized(req)) return next(err);
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, code: 'AUTO_INVALID_INPUT', error: '请求体不是合法的 JSON 对象' });
  }
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({ ok: false, code: 'AUTO_INVALID_INPUT', error: '请求体体积过大' });
  }
  return next(err);
}

export default router;
