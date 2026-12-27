// r300: 自动化任务与运行历史的双文件原子持久化存储、DTO 裁剪、200 条滚动裁剪与强校验。
// 所有路径在每次调用时动态经 os.homedir() 解析，绝不在模块顶层缓存，确保隔离 HOME 测试完全独立。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson } from '../utils/atomic-json.js';
import { readRegularFileCapped } from '../utils/read-capped.js';
import { ensureBackup } from '../utils/guarded-json.js';
import { parseCron, isValidTimeZone, getHostTimeZone, describeScheduleZh, CronError } from '../utils/cron.js';
import { isValidBaseRef, normPath } from './worktree-ops.js';
import { isWindowsNetworkPath } from '../utils/safe-path.js';

export const STORE_VERSION = 1;
export const MAX_TASKS = 100;
export const MAX_RUNS = 200;
export const MAX_RETAINED_WORKTREES_PER_TASK = 5;
export const MAX_RETAINED_WORKTREES_GLOBAL = 20;
export const DEFAULT_MAX_CONCURRENT_RUNS = 2;
export const MIN_CONCURRENT_RUNS = 1;
export const MAX_CONCURRENT_RUNS = 5;
const MAX_STORE_BYTES = 8 * 1024 * 1024;
const CORRUPT_REREAD_DELAY_MS = 100;

export const VALID_SCHEDULE_TYPES = new Set(['cron', 'once']);
export const VALID_MISSED_POLICIES = new Set(['catch_up_once', 'skip']);
export const VALID_PERMISSION_MODES = new Set([
  'default',
  'plan',
  'acceptEdits',
  'dontAsk',
  'auto',
  'bypassPermissions',
]);
export const VALID_SESSION_MODES = new Set(['new', 'reuse']);
export const VALID_EXECUTION_ENVS = new Set(['local', 'worktree']);
export const VALID_RUN_STATUSES = new Set(['running', 'succeeded', 'failed', 'timed_out', 'cancelled']);
export const VALID_RUN_PHASES = new Set(['queued', 'executing', 'done']);
export const VALID_RUN_TRIGGERS = new Set(['scheduled', 'catch_up', 'manual', 'retry']);
export const MODEL_ARG_RE = /^[\w.:\-\[\]/]{1,128}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const POISON_KEYS = ['__proto__', 'constructor', 'prototype'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AutomationError extends Error {
  constructor(status, code, message, extra = {}) {
    const hasExtra = extra && typeof extra === 'object';
    const cause = hasExtra && Object.hasOwn(extra, 'cause') ? extra.cause : undefined;
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'AutomationError';
    this.status = status;
    this.code = code;
    if (hasExtra) {
      const rest = { ...extra };
      delete rest.cause;
      this.extra = rest;
    } else {
      this.extra = {};
    }
  }
}

export function tasksFilePath() {
  return path.join(os.homedir(), '.claude-gui', 'automations.json');
}

export function runsFilePath() {
  return path.join(os.homedir(), '.claude-gui', 'automation-runs.json');
}

export function hasPersistedStoreFiles() {
  return fs.existsSync(tasksFilePath()) || fs.existsSync(runsFilePath());
}

export function defaultTasksState() {
  return {
    version: STORE_VERSION,
    settings: { maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS },
    tasks: [],
  };
}

export function defaultRunsState() {
  return {
    version: STORE_VERSION,
    runs: [],
  };
}

/**
 * 递归检查任意嵌套对象/数组中是否包含自有原型污染键（仅用 Object.hasOwn，不误伤普通对象）。
 */
export function hasPrototypePollution(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasPrototypePollution(value[i], seen)) return true;
    }
    return false;
  }
  for (const k of POISON_KEYS) {
    if (Object.hasOwn(value, k)) return true;
  }
  for (const k of Object.keys(value)) {
    if (hasPrototypePollution(value[k], seen)) return true;
  }
  return false;
}

/**
 * 断言请求体为普通 JSON 对象且无递归原型污染键。
 */
export function assertPlainObjectPayload(body, { allowEmpty = false } = {}) {
  if (body === undefined && allowEmpty) return {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AutomationError(400, 'AUTO_INVALID_INPUT', '请求体必须为 JSON 对象');
  }
  if (hasPrototypePollution(body)) {
    throw new AutomationError(400, 'AUTO_INVALID_INPUT', '请求体包含禁止的原型键');
  }
  return body;
}

function normalizeTasksState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const maxConc = Number.isInteger(raw.settings?.maxConcurrentRuns)
    && raw.settings.maxConcurrentRuns >= MIN_CONCURRENT_RUNS
    && raw.settings.maxConcurrentRuns <= MAX_CONCURRENT_RUNS
    ? raw.settings.maxConcurrentRuns
    : DEFAULT_MAX_CONCURRENT_RUNS;
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks.filter((t) => t && typeof t === 'object' && !Array.isArray(t) && typeof t.id === 'string' && t.id)
    : [];
  return {
    version: STORE_VERSION,
    settings: { maxConcurrentRuns: maxConc },
    tasks,
  };
}

function normalizeRunsState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const runs = Array.isArray(raw.runs)
    ? raw.runs.filter((r) => r && typeof r === 'object' && !Array.isArray(r) && typeof r.id === 'string' && r.id)
    : [];
  return {
    version: STORE_VERSION,
    runs,
  };
}

async function readStoreFile(filePath, defaultFactory, normalizeFn) {
  const attemptRead = async () => {
    let text;
    try {
      text = await readRegularFileCapped(filePath, MAX_STORE_BYTES);
    } catch (err) {
      if (err?.code === 'ENOENT') return { status: 'missing' };
      return { status: 'corrupt', err };
    }
    const clean = text.replace(/^\uFEFF/, '');
    if (!clean.trim()) return { status: 'corrupt', err: new Error('empty store file') };
    try {
      const parsed = JSON.parse(clean);
      const norm = normalizeFn(parsed);
      if (!norm) return { status: 'corrupt', err: new Error('invalid store shape') };
      return { status: 'ok', data: norm };
    } catch (err) {
      return { status: 'corrupt', err };
    }
  };

  let first = await attemptRead();
  if (first.status === 'missing') {
    return { data: defaultFactory(), exists: false, recovered: false, backup: null };
  }
  if (first.status === 'ok') {
    return { data: first.data, exists: true, recovered: false, backup: null };
  }

  // 坏文件：等待 100ms 重读一次（防范并发半写），仍坏则经 ensureBackup 备份原字节后以空初始态自愈
  await sleep(CORRUPT_REREAD_DELAY_MS);
  const second = await attemptRead();
  if (second.status === 'missing') {
    return { data: defaultFactory(), exists: false, recovered: false, backup: null };
  }
  if (second.status === 'ok') {
    return { data: second.data, exists: true, recovered: false, backup: null };
  }

  let backup = null;
  try {
    const st = await fsp.lstat(filePath);
    if (st.isFile() && st.size <= MAX_STORE_BYTES) {
      const rawBuf = await fsp.readFile(filePath);
      backup = await ensureBackup(filePath, rawBuf);
    } else {
      console.warn(`[automations-store] 跳过非常规或超限损坏文件备份 (${path.basename(filePath)})`);
    }
  } catch (e) {
    console.warn(`[automations-store] 备份损坏文件失败 (${path.basename(filePath)}): ${e?.code || e?.message || e}`);
  }
  const fresh = defaultFactory();
  try {
    await atomicWriteJson(filePath, fresh, { mode: 0o600, dirMode: 0o700 });
  } catch (e) {
    console.warn(`[automations-store] 自愈覆盖损坏文件失败 (${path.basename(filePath)}): ${e?.code || e?.message || e}`);
  }
  return { data: fresh, exists: true, recovered: true, backup };
}

async function writeStoreFile(filePath, data) {
  try {
    await atomicWriteJson(filePath, data, { mode: 0o600, dirMode: 0o700 });
  } catch (err) {
    throw new AutomationError(500, 'AUTO_STORAGE_FAILED', '保存自动化数据失败，请重试', { cause: err });
  }
}

// 双独立串行 Promise 队列（失败不断链）
let tasksQueue = Promise.resolve();
let runsQueue = Promise.resolve();

function enqueueTasks(op) {
  const run = tasksQueue.then(op, op);
  tasksQueue = run.then(() => undefined, () => undefined);
  return run;
}

function enqueueRuns(op) {
  const run = runsQueue.then(op, op);
  runsQueue = run.then(() => undefined, () => undefined);
  return run;
}

export async function readTasksState() {
  return enqueueTasks(async () => {
    const res = await readStoreFile(tasksFilePath(), defaultTasksState, normalizeTasksState);
    return res.data;
  });
}

export async function readRunsState() {
  return enqueueRuns(async () => {
    const res = await readStoreFile(runsFilePath(), defaultRunsState, normalizeRunsState);
    return res.data;
  });
}

/**
 * 串行读-改-写 automations.json。
 * mutator(state) 若返回 { changed: false, result } 则不写盘；默认认为已修改并原子落盘。
 */
export async function mutateTasksState(mutator) {
  return enqueueTasks(async () => {
    const file = tasksFilePath();
    const res = await readStoreFile(file, defaultTasksState, normalizeTasksState);
    const state = res.data;
    const out = await mutator(state, { existed: res.exists, recovered: res.recovered });
    if (out && typeof out === 'object' && Object.hasOwn(out, 'changed') && out.changed === false) {
      return out.result;
    }
    await writeStoreFile(file, state);
    return out && typeof out === 'object' && Object.hasOwn(out, 'result') ? out.result : out;
  });
}

/**
 * 串行读-改-写 automation-runs.json（自动应用 200 条定量滚动裁剪）。
 */
export async function mutateRunsState(mutator) {
  return enqueueRuns(async () => {
    const file = runsFilePath();
    const res = await readStoreFile(file, defaultRunsState, normalizeRunsState);
    const state = res.data;
    const out = await mutator(state, { existed: res.exists, recovered: res.recovered });
    if (out && typeof out === 'object' && Object.hasOwn(out, 'changed') && out.changed === false) {
      return out.result;
    }
    state.runs = pruneRuns(state.runs, MAX_RUNS);
    await writeStoreFile(file, state);
    return out && typeof out === 'object' && Object.hasOwn(out, 'result') ? out.result : out;
  });
}

/**
 * 启动期只读探测并仅对已存在文件执行加载/损坏自愈（零任务零建文件）。
 */
export async function loadPersistedForBoot() {
  const tasksExists = fs.existsSync(tasksFilePath());
  const runsExists = fs.existsSync(runsFilePath());
  if (!tasksExists && !runsExists) {
    return {
      hadFiles: false,
      tasksState: defaultTasksState(),
      runsState: defaultRunsState(),
      tasksRecovered: false,
      runsRecovered: false,
    };
  }
  const [tRes, rRes] = await Promise.all([
    enqueueTasks(() => readStoreFile(tasksFilePath(), defaultTasksState, normalizeTasksState)),
    enqueueRuns(() => readStoreFile(runsFilePath(), defaultRunsState, normalizeRunsState)),
  ]);
  return {
    hadFiles: true,
    tasksState: tRes.data,
    runsState: rRes.data,
    tasksRecovered: tRes.recovered,
    runsRecovered: rRes.recovered,
  };
}

function runTimestampMs(run) {
  const s = Date.parse(run?.startedAt || '');
  if (Number.isFinite(s)) return s;
  const f = Date.parse(run?.finishedAt || '');
  return Number.isFinite(f) ? f : 0;
}

/**
 * 200 条定量滚动裁剪（PLAN §2.2 / I7 / N1）：
 *   1. 永不淘汰 running 记录；
 *   2. 按规范化 worktree.path 去重，对每个仍为 retained 的物理路径仅强制保护最新 1 条终态记录；
 *      同路径的较旧历史 Run 不占豁免名额，参与第 3 级淘汰；
 *   3. 其余终态记录按以下优先级从最旧开始淘汰至总数 <= maxRuns：
 *      已归档终态 -> 已读未归档终态 -> 未读终态。
 */
export function pruneRuns(runs, maxRuns = MAX_RUNS, platform = process.platform) {
  if (!Array.isArray(runs)) return [];
  // 统一按 startedAt 倒序排列（最新在前）
  const sorted = runs.slice().sort((a, b) => runTimestampMs(b) - runTimestampMs(a));
  if (sorted.length <= maxRuns) return sorted;

  const protectedIds = new Set();
  const protectedRetainedPaths = new Set();

  for (const r of sorted) {
    if (r.status === 'running') {
      protectedIds.add(r.id);
      continue;
    }
    if (r.worktree?.status === 'retained' && typeof r.worktree.path === 'string' && r.worktree.path) {
      const key = normPath(r.worktree.path, platform);
      if (key && !protectedRetainedPaths.has(key)) {
        protectedRetainedPaths.add(key);
        protectedIds.add(r.id);
      }
    }
  }

  const evictable = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const r = sorted[i];
    if (protectedIds.has(r.id)) continue;
    let bucket = 2; // 未读终态（最后淘汰）
    if (r.archived === true) bucket = 0; // 已归档终态（最先淘汰）
    else if (r.read === true) bucket = 1; // 已读未归档终态（其次淘汰）
    evictable.push({ id: r.id, bucket, ts: runTimestampMs(r), order: i });
  }

  // 越小的 bucket 越先淘汰；同 bucket 内越旧（ts 越小，或原序越靠后）越先淘汰
  evictable.sort((a, b) => {
    if (a.bucket !== b.bucket) return a.bucket - b.bucket;
    if (a.ts !== b.ts) return a.ts - b.ts;
    return b.order - a.order;
  });

  const needDrop = sorted.length - maxRuns;
  const dropIds = new Set();
  for (let i = 0; i < evictable.length && dropIds.size < needDrop; i += 1) {
    dropIds.add(evictable[i].id);
  }

  return sorted.filter((r) => !dropIds.has(r.id));
}

/**
 * 按规范化物理路径去重统计 retained 工作树数量（全局 + 可选单任务）。
 */
export function countRetainedWorktrees(runs, taskId = null, platform = process.platform) {
  const globalPaths = new Set();
  const taskPaths = new Set();
  for (const r of Array.isArray(runs) ? runs : []) {
    if (r?.worktree?.status !== 'retained' || typeof r.worktree.path !== 'string' || !r.worktree.path) continue;
    const key = normPath(r.worktree.path, platform);
    if (!key) continue;
    globalPaths.add(key);
    if (taskId && r.taskId === taskId) taskPaths.add(key);
  }
  return {
    globalCount: globalPaths.size,
    taskCount: taskPaths.size,
    globalPaths,
    taskPaths,
  };
}

export function computeSummary(tasksState, runsState, platform = process.platform) {
  const tasks = Array.isArray(tasksState?.tasks) ? tasksState.tasks : [];
  const runs = Array.isArray(runsState?.runs) ? runsState.runs : [];
  let unreadCount = 0;
  let runningCount = 0;
  for (const r of runs) {
    if (r.status === 'running') runningCount += 1;
    else if (r.read === false && r.archived === false) unreadCount += 1;
  }
  const enabledCount = tasks.filter((t) => t.enabled === true).length;
  const maxConcurrentRuns = Number.isInteger(tasksState?.settings?.maxConcurrentRuns)
    ? tasksState.settings.maxConcurrentRuns
    : DEFAULT_MAX_CONCURRENT_RUNS;
  const retainedWorktreeCount = countRetainedWorktrees(runs, null, platform).globalCount;
  return {
    unreadCount,
    runningCount,
    enabledCount,
    totalTasks: tasks.length,
    maxConcurrentRuns,
    retainedWorktreeCount,
  };
}

export async function getSummarySnapshot() {
  const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
  return computeSummary(tasksState, runsState);
}

// r302: 只读提取自动化任务/运行记录里已知的自动化会话 ID 集合（零建文件、8 MiB 护栏、按 mtime+size 缓存）。
let knownAutoSessionsCache = null; // { key, ids }

async function statRegularStoreFile(filePath) {
  try {
    const st = await fsp.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      console.warn(`[automations-store] 跳过非常规自动化存储文件 (${path.basename(filePath)})`);
      return null;
    }
    if (st.size > MAX_STORE_BYTES) {
      console.warn(`[automations-store] 自动化存储文件超过体积上限 (${path.basename(filePath)})`);
      return null;
    }
    return st;
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      const code = String(e?.code || e?.name || 'ERR').slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '?');
      console.warn(`[automations-store] 检测自动化存储文件失败 (${path.basename(filePath)}:${code})`);
    }
    return null;
  }
}

async function readJsonQuietlyCapped(filePath) {
  try {
    const text = await readRegularFileCapped(filePath, MAX_STORE_BYTES);
    const clean = text.replace(/^\uFEFF/, '').trim();
    if (!clean) return null;
    const parsed = JSON.parse(clean);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      const code = String(e?.code || e?.name || 'ERR').slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '?');
      console.warn(`[automations-store] 只读解析自动化存储失败 (${path.basename(filePath)}:${code})`);
    }
    return null;
  }
}

export async function getKnownAutomationSessionIds() {
  const tPath = tasksFilePath();
  const rPath = runsFilePath();
  const [tStat, rStat] = await Promise.all([statRegularStoreFile(tPath), statRegularStoreFile(rPath)]);
  if (!tStat && !rStat) {
    knownAutoSessionsCache = null;
    return new Set();
  }
  const cacheKey = `${tPath}|${tStat ? `${tStat.mtimeMs}:${tStat.size}` : 'none'}|${rPath}|${rStat ? `${rStat.mtimeMs}:${rStat.size}` : 'none'}`;
  if (knownAutoSessionsCache && knownAutoSessionsCache.key === cacheKey) {
    return knownAutoSessionsCache.ids;
  }
  const [tObj, rObj] = await Promise.all([
    tStat ? readJsonQuietlyCapped(tPath) : Promise.resolve(null),
    rStat ? readJsonQuietlyCapped(rPath) : Promise.resolve(null),
  ]);
  const ids = new Set();
  if (Array.isArray(tObj?.tasks)) {
    for (const t of tObj.tasks) {
      if (t && typeof t === 'object' && typeof t.lastSessionId === 'string' && t.lastSessionId && t.lastSessionDeleted !== true) {
        ids.add(t.lastSessionId.toLowerCase());
      }
    }
  }
  if (Array.isArray(rObj?.runs)) {
    for (const r of rObj.runs) {
      if (r && typeof r === 'object' && typeof r.sessionId === 'string' && r.sessionId && r.sessionDeleted !== true) {
        ids.add(r.sessionId.toLowerCase());
      }
    }
  }
  knownAutoSessionsCache = { key: cacheKey, ids };
  return ids;
}

/**
 * r302: 会话被用户永久删除时，同步在已存在的自动化存储中标记该会话已删（零建文件、不破坏 reuse 的 deleted_recreated 语义），
 * 防止同 UUID 后续被普通人工会话复用时误判为 isAutomation=true。
 */
export async function forgetDeletedAutomationSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const needle = sessionId.toLowerCase();
  const [tStat, rStat] = await Promise.all([
    statRegularStoreFile(tasksFilePath()),
    statRegularStoreFile(runsFilePath()),
  ]);
  if (!tStat && !rStat) return;
  let touched = false;
  if (tStat) {
    await mutateTasksState((state) => {
      let changed = false;
      for (const t of state.tasks) {
        if (t && typeof t.lastSessionId === 'string' && t.lastSessionId.toLowerCase() === needle && t.lastSessionDeleted !== true) {
          t.lastSessionDeleted = true;
          changed = true;
        }
      }
      if (changed) touched = true;
      return { changed };
    });
  }
  if (rStat) {
    await mutateRunsState((state) => {
      let changed = false;
      for (const r of state.runs) {
        if (r && typeof r.sessionId === 'string' && r.sessionId.toLowerCase() === needle && r.sessionDeleted !== true) {
          r.sessionDeleted = true;
          changed = true;
        }
      }
      if (changed) touched = true;
      return { changed };
    });
  }
  if (touched) knownAutoSessionsCache = null;
}

export function makePromptPreview(prompt) {
  const single = String(prompt ?? '').replace(/\s+/g, ' ').trim();
  const chars = [...single];
  return chars.length > 120 ? chars.slice(0, 120).join('') : single;
}

/**
 * Task 显式白名单 DTO 序列化：剥离 managedWorktreePath / managedWorktreeBranch / managedWorktreeBaseHead，附加 scheduleText。
 * includePrompt=false 用于 WS automation:task-changed 推送，仅携带 <= 120 字符 promptPreview。
 */
export function toTaskDto(task, { includePrompt = true } = {}) {
  if (!task || typeof task !== 'object') return null;
  const dto = {
    id: task.id,
    name: task.name,
    ...(includePrompt ? { prompt: task.prompt } : { promptPreview: makePromptPreview(task.prompt) }),
    cwd: task.cwd,
    scheduleType: task.scheduleType,
    cronExpr: task.cronExpr ?? null,
    runAt: task.runAt ?? null,
    timezone: task.timezone,
    scheduleText: describeScheduleZh({
      scheduleType: task.scheduleType,
      cronExpr: task.cronExpr,
      runAt: task.runAt,
      timezone: task.timezone,
    }),
    missedPolicy: task.missedPolicy,
    graceWindowMinutes: task.graceWindowMinutes,
    model: task.model ?? null,
    permissionMode: task.permissionMode,
    denyInsteadOfPrompting: task.denyInsteadOfPrompting !== false,
    timeoutMinutes: task.timeoutMinutes,
    sessionMode: task.sessionMode,
    executionEnv: task.executionEnv,
    worktreeBaseRef: task.worktreeBaseRef ?? null,
    enabled: Boolean(task.enabled),
    nextRunAt: task.enabled ? (task.nextRunAt ?? null) : null,
    lastRunAt: task.lastRunAt ?? null,
    lastRunId: task.lastRunId ?? null,
    lastRunStatus: task.lastRunStatus ?? null,
    lastSessionId: task.lastSessionId ?? null,
    lastMissedSkippedAt: task.lastMissedSkippedAt ?? null,
    lastOverlapSkippedAt: task.lastOverlapSkippedAt ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
  return dto;
}

/**
 * 定时推进精简 Patch（WS automation:task-changed action === 'scheduled'）。
 */
export function toTaskSchedulePatch(task) {
  return {
    id: task.id,
    enabled: Boolean(task.enabled),
    nextRunAt: task.enabled ? (task.nextRunAt ?? null) : null,
    lastRunAt: task.lastRunAt ?? null,
    lastRunId: task.lastRunId ?? null,
    lastRunStatus: task.lastRunStatus ?? null,
    lastSessionId: task.lastSessionId ?? null,
    lastMissedSkippedAt: task.lastMissedSkippedAt ?? null,
    lastOverlapSkippedAt: task.lastOverlapSkippedAt ?? null,
    updatedAt: task.updatedAt,
  };
}

/**
 * Run 显式白名单 DTO 序列化：与 INTERFACE §2.1 严格 1:1 对齐，绝不包含 pid 或内存句柄。
 */
export function toRunDto(run) {
  if (!run || typeof run !== 'object') return null;
  const wt = run.worktree && typeof run.worktree === 'object'
    ? {
      path: run.worktree.path,
      branch: run.worktree.branch ?? null,
      baseHead: run.worktree.baseHead ?? null,
      status: run.worktree.status,
      dirtyFileCount: Number.isInteger(run.worktree.dirtyFileCount) ? run.worktree.dirtyFileCount : 0,
      aheadCommitCount: Number.isInteger(run.worktree.aheadCommitCount) ? run.worktree.aheadCommitCount : 0,
    }
    : null;
  return {
    id: run.id,
    taskId: run.taskId,
    taskName: run.taskName,
    cwd: run.cwd,
    effectiveCwd: run.effectiveCwd,
    projectHash: run.projectHash ?? null,
    trigger: run.trigger,
    scheduledFor: run.scheduledFor ?? null,
    status: run.status,
    phase: run.phase,
    sessionId: run.sessionId ?? null,
    sessionMode: run.sessionMode,
    sessionFallback: run.sessionFallback ?? null,
    executionEnv: run.executionEnv,
    permissionMode: run.permissionMode,
    model: run.model ?? null,
    worktree: wt,
    headlessDenyCount: Number.isInteger(run.headlessDenyCount) ? run.headlessDenyCount : 0,
    summary: run.summary ?? null,
    errorCode: run.errorCode ?? null,
    error: run.error ?? null,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt ?? null,
    durationMs: Number.isFinite(run.durationMs) ? run.durationMs : null,
    read: Boolean(run.read),
    archived: Boolean(run.archived),
  };
}

function validateStrictIsoDate(val) {
  if (typeof val !== 'string' || !ISO_DATETIME_RE.test(val.trim())) return null;
  const ms = Date.parse(val.trim());
  if (!Number.isFinite(ms)) return null;
  return ms;
}

/**
 * 同步强校验任务的全部可编辑字段（创建或 PATCH 部分更新）。
 * 不做磁盘 IO；工作区路径存在性、信任与 Git 校验由路由层紧随执行。
 */
export function validateTaskInput(rawBody, { isCreate = true, existingTask = null, nowMs = Date.now(), platform = process.platform } = {}) {
  const body = assertPlainObjectPayload(rawBody);
  const has = (k) => Object.hasOwn(body, k);

  // name
  let name;
  if (isCreate || has('name')) {
    if (typeof body.name !== 'string') {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '任务名称必须为非空字符串（1..120 字符）');
    }
    const trimmed = body.name.trim();
    const len = [...trimmed].length;
    if (len < 1 || len > 120 || /[\x00-\x1f]/.test(trimmed)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '任务名称长度须为 1..120 字符且不含控制字符');
    }
    name = trimmed;
  } else {
    name = existingTask.name;
  }

  // prompt
  let prompt;
  if (isCreate || has('prompt')) {
    if (typeof body.prompt !== 'string') {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '提示词必须为非空字符串（1..32768 字符，≤ 64 KiB）');
    }
    const trimmed = body.prompt.trim();
    const trimmedLen = [...trimmed].length;
    const rawLen = [...body.prompt].length;
    if (trimmedLen < 1 || rawLen > 32768 || Buffer.byteLength(body.prompt, 'utf8') > 65536) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '提示词长度须为 1..32768 字符且 UTF-8 体积不超过 64 KiB');
    }
    prompt = body.prompt;
  } else {
    prompt = existingTask.prompt;
  }

  // cwd（词法级基础校验；存在性与门禁随后异步校验）
  let cwd;
  if (isCreate || has('cwd')) {
    if (typeof body.cwd !== 'string' || !body.cwd.trim() || body.cwd.includes('\0')) {
      throw new AutomationError(400, 'AUTO_INVALID_CWD', '工作区路径无效');
    }
    const rawCwd = body.cwd.trim();
    const pathMod = platform === 'win32' ? path.win32 : path.posix;
    if (isWindowsNetworkPath(rawCwd, platform) || !pathMod.isAbsolute(rawCwd)) {
      throw new AutomationError(400, 'AUTO_INVALID_CWD', '工作区路径必须为本地绝对路径');
    }
    cwd = rawCwd;
  } else {
    cwd = existingTask.cwd;
  }

  // timezone
  let timezone;
  if (has('timezone') && body.timezone !== undefined && body.timezone !== null && body.timezone !== '') {
    if (!isValidTimeZone(body.timezone)) {
      throw new AutomationError(400, 'AUTO_INVALID_TIMEZONE', '无效的时区标识');
    }
    timezone = body.timezone;
  } else if (isCreate) {
    timezone = getHostTimeZone();
  } else {
    timezone = existingTask.timezone;
  }

  // scheduleType
  let scheduleType;
  if (isCreate || has('scheduleType')) {
    if (!VALID_SCHEDULE_TYPES.has(body.scheduleType)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'scheduleType 仅支持 cron 或 once');
    }
    scheduleType = body.scheduleType;
  } else {
    scheduleType = existingTask.scheduleType;
  }

  // enabled
  let enabled;
  if (has('enabled') && body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'enabled 必须为布尔值');
    }
    enabled = body.enabled;
  } else if (isCreate) {
    enabled = false;
  } else {
    enabled = existingTask.enabled;
  }

  // cronExpr / runAt
  let cronExpr = null;
  let runAt = null;
  if (scheduleType === 'cron') {
    const rawCron = has('cronExpr') ? body.cronExpr : (isCreate ? undefined : existingTask.cronExpr);
    try {
      const parsed = parseCron(rawCron);
      cronExpr = parsed.normalizedExpr;
    } catch (e) {
      if (e instanceof CronError) throw new AutomationError(400, e.code, e.message);
      throw new AutomationError(400, 'AUTO_INVALID_CRON', '无效的 Cron 表达式');
    }
    runAt = null;
  } else {
    const rawRunAt = has('runAt') ? body.runAt : (isCreate ? undefined : existingTask.runAt);
    const ms = validateStrictIsoDate(rawRunAt);
    if (ms === null) {
      throw new AutomationError(400, 'AUTO_INVALID_RUN_AT', '一次性任务时间必须晚于当前时间');
    }
    const needFuture = isCreate
      || has('runAt')
      || has('scheduleType')
      || (enabled === true && existingTask?.enabled === false);
    if (needFuture && ms <= nowMs) {
      throw new AutomationError(400, 'AUTO_INVALID_RUN_AT', '一次性任务时间必须晚于当前时间');
    }
    runAt = new Date(ms).toISOString();
    cronExpr = null;
  }

  // missedPolicy
  let missedPolicy;
  if (has('missedPolicy') && body.missedPolicy !== undefined) {
    if (!VALID_MISSED_POLICIES.has(body.missedPolicy)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'missedPolicy 仅支持 catch_up_once 或 skip');
    }
    missedPolicy = body.missedPolicy;
  } else {
    missedPolicy = isCreate ? 'catch_up_once' : existingTask.missedPolicy;
  }

  // graceWindowMinutes
  let graceWindowMinutes;
  if (has('graceWindowMinutes') && body.graceWindowMinutes !== undefined) {
    if (!Number.isInteger(body.graceWindowMinutes) || body.graceWindowMinutes < 5 || body.graceWindowMinutes > 10080) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'graceWindowMinutes 须为 5..10080 的整数');
    }
    graceWindowMinutes = body.graceWindowMinutes;
  } else {
    graceWindowMinutes = isCreate ? 1440 : existingTask.graceWindowMinutes;
  }

  // model (I6: 禁止前导 '-')
  let model;
  if (has('model')) {
    if (body.model === null || body.model === '') {
      model = null;
    } else if (typeof body.model !== 'string' || body.model.startsWith('-') || !MODEL_ARG_RE.test(body.model)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'model 参数格式不合法或包含禁止的前导字符');
    } else {
      model = body.model;
    }
  } else {
    model = isCreate ? null : (existingTask.model ?? null);
  }

  // permissionMode + I6 全路径 bypassPermissions 二次确认
  let permissionMode;
  if (has('permissionMode') && body.permissionMode !== undefined) {
    if (!VALID_PERMISSION_MODES.has(body.permissionMode)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'permissionMode 不在允许的 6 档权限模式范围内');
    }
    permissionMode = body.permissionMode;
  } else {
    permissionMode = isCreate ? 'default' : existingTask.permissionMode;
  }

  const switchingIntoBypass = permissionMode === 'bypassPermissions'
    && (isCreate || existingTask?.permissionMode !== 'bypassPermissions');
  const mutatingSensitiveBypassField = !isCreate
    && existingTask?.permissionMode === 'bypassPermissions'
    && permissionMode === 'bypassPermissions'
    && ((has('cwd') && cwd !== existingTask.cwd) || (has('prompt') && prompt !== existingTask.prompt));

  if ((switchingIntoBypass || mutatingSensitiveBypassField) && body.confirmBypass !== true) {
    throw new AutomationError(400, 'AUTO_BYPASS_CONFIRM_REQUIRED', '全放行模式需要显式二次确认');
  }

  // denyInsteadOfPrompting（默认开；编辑缺省沿用现有值，兼容存量无此键旧任务默认 true）
  let denyInsteadOfPrompting;
  if (has('denyInsteadOfPrompting') && body.denyInsteadOfPrompting !== undefined) {
    if (typeof body.denyInsteadOfPrompting !== 'boolean') {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'denyInsteadOfPrompting 必须为布尔值');
    }
    denyInsteadOfPrompting = body.denyInsteadOfPrompting;
  } else if (isCreate) {
    denyInsteadOfPrompting = true;
  } else {
    denyInsteadOfPrompting = existingTask.denyInsteadOfPrompting !== false;
  }

  // timeoutMinutes
  let timeoutMinutes;
  if (has('timeoutMinutes') && body.timeoutMinutes !== undefined) {
    if (!Number.isInteger(body.timeoutMinutes) || body.timeoutMinutes < 1 || body.timeoutMinutes > 60) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'timeoutMinutes 须为 1..60 的整数');
    }
    timeoutMinutes = body.timeoutMinutes;
  } else {
    timeoutMinutes = isCreate ? 15 : existingTask.timeoutMinutes;
  }

  // sessionMode
  let sessionMode;
  if (has('sessionMode') && body.sessionMode !== undefined) {
    if (!VALID_SESSION_MODES.has(body.sessionMode)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'sessionMode 仅支持 new 或 reuse');
    }
    sessionMode = body.sessionMode;
  } else {
    sessionMode = isCreate ? 'new' : existingTask.sessionMode;
  }

  // executionEnv
  let executionEnv;
  if (has('executionEnv') && body.executionEnv !== undefined) {
    if (!VALID_EXECUTION_ENVS.has(body.executionEnv)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'executionEnv 仅支持 local 或 worktree');
    }
    executionEnv = body.executionEnv;
  } else {
    executionEnv = isCreate ? 'local' : existingTask.executionEnv;
  }

  // worktreeBaseRef (I6 / A04: 前导 '-' 或非法字符返 400 AUTO_INVALID_INPUT)
  let worktreeBaseRef;
  if (has('worktreeBaseRef')) {
    if (body.worktreeBaseRef === null || body.worktreeBaseRef === '') {
      worktreeBaseRef = null;
    } else if (typeof body.worktreeBaseRef !== 'string' || !isValidBaseRef(body.worktreeBaseRef)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'worktreeBaseRef 格式不合法或包含禁止的前导字符');
    } else {
      worktreeBaseRef = body.worktreeBaseRef;
    }
  } else {
    worktreeBaseRef = isCreate ? null : (existingTask.worktreeBaseRef ?? null);
  }

  return {
    name,
    prompt,
    cwd,
    scheduleType,
    cronExpr,
    runAt,
    timezone,
    missedPolicy,
    graceWindowMinutes,
    model,
    permissionMode,
    denyInsteadOfPrompting,
    timeoutMinutes,
    sessionMode,
    executionEnv,
    worktreeBaseRef,
    enabled,
  };
}
