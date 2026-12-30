// r300: 自动化任务与收件箱 15 个 REST API 路由 + 同步前置校验 + Body Error Handler。
// 路由注册严格遵守：静态路径（/runs、/runs/mark-all-read、/preview-schedule、/settings）全部早于参数路径（/:id、/runs/:runId/*）。
import express, { Router } from 'express';
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isAuthorized } from '../services/auth.js';
import { isTunnelRestrictedReq, matchesApiPrefix } from '../services/local-only-gate.js';
import {
  checkWorkspacePath,
  statWithin,
  realpathWithinLimit,
  REALPATH_TIMED_OUT,
  realpathNative,
  stripWin32LongPrefix,
} from '../utils/safe-path.js';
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
  isValidCommitSha,
  canonicalizePathWithMissingTail,
  normalizeWorktreePathKey,
  canonicalWorktreeLockKey,
  isUnsafeNetworkOrDevicePath,
  findWorktreeMetadataEntry,
  removePrunableWorktreeMetadata,
  checkManagedBranchExists,
  verifyManagedBranchesMerged,
  deleteManagedBranches,
  inspectWorktreeBidirectionalPointer,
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
  hasPrototypePollution,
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
  isRunActive,
  getRunningRunIdForTask,
  submitRun,
  cancelRun,
  updateMaxConcurrentRuns,
  syncSchedulerTimers,
} from '../services/automations-scheduler.js';
import {
  markTaskDeleted,
  isWorktreePathInActiveRun,
  withWorktreePathLock,
  beginWorktreeDisposing,
  endWorktreeDisposing,
  isWorktreePathDisposing,
} from '../services/automations-runner.js';
import { broadcast } from '../broadcast.js';

const router = Router();
const deleteCompatJsonParser = express.json({ limit: '64kb' });

const VALID_FILTERS = new Set(['unread', 'all', 'archived']);
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const QUERY_POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SINGLE_DELETE_QUERY_KEYS = new Set(['worktreePolicy', 'deleteBranch']);
const BATCH_DELETE_QUERY_KEYS = new Set(['scope', 'taskId', 'keepWorktrees']);
const VALID_WORKTREE_POLICIES = new Set(['block', 'keep', 'force_clean']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ZERO_CONTENT_LENGTH_RE = /^\s*0+\s*$/;
const DOT_GIT_FILE_MAX_BYTES = 8 * 1024;
const SMALL_FILE_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0);
const LSTAT_TIMEOUT_MS = 3000;
const GIT_READ_TIMEOUT_MS = 5000;
const GIT_INSPECT_TIMEOUT_MS = 10_000;
const GIT_REMOVE_TIMEOUT_MS = 15_000;
const MANAGED_BRANCH_PREFIX = 'gui/auto-';
const LOCAL_ONLY_DELETE_ERROR = '该功能仅限电脑本机操作，公网受限访问已拦截';
const WORKTREE_CLEAN_FAILED_MSG = '强制清理隔离工作树失败，运行记录未删除';
const STORAGE_FAILED_MSG = '保存自动化数据失败，请重试';

function sendLocalOnlyBlocked(res) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(403).json({
    ok: false,
    code: 'LOCAL_ONLY',
    error: LOCAL_ONLY_DELETE_ERROR,
  });
}

function requireNotTunnelRestrictedDelete(req, res, next) {
  if (isTunnelRestrictedReq(req)) {
    return sendLocalOnlyBlocked(res);
  }
  return next();
}

/**
 * r371: 严格拒收非空体、分块传输或畸形 Content-Length（仅允许无体或 Content-Length 匹配 /^\s*0+\s*$/）。
 */
export function rejectNonEmptyDeleteBody(req) {
  const headers = req?.headers || {};
  if (Object.hasOwn(headers, 'transfer-encoding') && headers['transfer-encoding'] !== undefined) {
    throw new AutomationError(400, 'AUTO_INVALID_INPUT', '该删除接口不接受请求体，请改用查询参数');
  }
  if (Object.hasOwn(headers, 'content-length') && headers['content-length'] !== undefined) {
    const cl = headers['content-length'];
    if (Array.isArray(cl) || typeof cl !== 'string' || !ZERO_CONTENT_LENGTH_RE.test(cl)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '该删除接口不接受请求体或非法 Content-Length');
    }
  }
  if (Array.isArray(req?.rawHeaders)) {
    let clCount = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = String(req.rawHeaders[i] || '').toLowerCase();
      if (k === 'transfer-encoding') {
        throw new AutomationError(400, 'AUTO_INVALID_INPUT', '该删除接口不接受请求体，请改用查询参数');
      }
      if (k === 'content-length') {
        clCount += 1;
        const v = req.rawHeaders[i + 1];
        if (typeof v !== 'string' || !ZERO_CONTENT_LENGTH_RE.test(v)) {
          throw new AutomationError(400, 'AUTO_INVALID_INPUT', '该删除接口不接受请求体或非法 Content-Length');
        }
      }
    }
    if (clCount > 1) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '该删除接口不接受重复 Content-Length');
    }
  }
  if (Number.isFinite(req?.jsonBodyBytes) && req.jsonBodyBytes > 0) {
    throw new AutomationError(400, 'AUTO_INVALID_INPUT', '该删除接口不接受请求体，请改用查询参数');
  }
  if (req?.body !== undefined && req?.body !== null) {
    if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
      if (req.body.length > 0) {
        throw new AutomationError(400, 'AUTO_INVALID_INPUT', '该删除接口不接受请求体，请改用查询参数');
      }
    } else if (typeof req.body === 'object') {
      const isEmptyPlainObj = !Array.isArray(req.body)
        && Object.keys(req.body).length === 0
        && !hasPrototypePollution(req.body);
      if (!isEmptyPlainObj) {
        throw new AutomationError(400, 'AUTO_INVALID_INPUT', '该删除接口不接受请求体，请改用查询参数');
      }
    } else {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '该删除接口不接受请求体，请改用查询参数');
    }
  }
}

/**
 * r371: 原始查询串单源无原型 Map 扫描器（严禁读 req.query，杜绝 qs 吞 __proto__ 与 + 转空格分歧）。
 */
export function parseRawQueryStrict(rawUrl, allowedKeys = null) {
  const map = Object.create(null);
  if (typeof rawUrl !== 'string' || !rawUrl) return map;
  const qIdx = rawUrl.indexOf('?');
  if (qIdx < 0) return map;
  const queryStr = rawUrl.slice(qIdx + 1);
  if (queryStr.length === 0) return map;

  const segments = queryStr.split('&');
  for (const seg of segments) {
    if (!seg) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '查询参数包含空段');
    }
    const eqIdx = seg.indexOf('=');
    if (eqIdx <= 0) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '查询参数必须为 key=value 格式');
    }
    const rawKey = seg.slice(0, eqIdx);
    const rawVal = seg.slice(eqIdx + 1);
    let key;
    let val;
    try {
      key = decodeURIComponent(rawKey);
      val = decodeURIComponent(rawVal);
    } catch {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '查询参数包含非法百分号编码');
    }
    if (!key || QUERY_POISON_KEYS.has(key)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '查询参数包含禁止的键名');
    }
    if (rawKey.includes('[') || rawKey.includes(']') || key.includes('[') || key.includes(']')) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '查询参数不支持嵌套括号语法');
    }
    if (allowedKeys && !allowedKeys.has(key)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '查询参数包含不支持的字段');
    }
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '查询参数不允许重复键');
    }
    map[key] = val;
  }
  return map;
}

export function validateAutoId(rawId, label = 'id') {
  if (typeof rawId !== 'string') {
    throw new AutomationError(400, 'AUTO_INVALID_INPUT', `${label} 参数无效`);
  }
  const charLen = [...rawId].length;
  if (charLen < 1 || charLen > 128 || rawId.length > 128 || rawId.trim() !== rawId) {
    throw new AutomationError(400, 'AUTO_INVALID_INPUT', `${label} 长度须为 1..128 且不得含首尾空白`);
  }
  if (rawId === '.' || rawId === '..' || CONTROL_CHAR_RE.test(rawId) || rawId.includes('/') || rawId.includes('\\')) {
    throw new AutomationError(400, 'AUTO_INVALID_INPUT', `${label} 包含非法字符`);
  }
  return rawId;
}

export function parseStrictQueryBool(rawVal, defaultVal, keyName = 'flag') {
  if (rawVal === undefined) return defaultVal;
  if (rawVal === 'true' || rawVal === '1') return true;
  if (rawVal === 'false' || rawVal === '0') return false;
  throw new AutomationError(400, 'AUTO_INVALID_INPUT', `${keyName} 仅支持 true、false、1 或 0`);
}

function makeRetainedWorktreeBlockError(reason, worktreePath, { dirtyFileCount = null, aheadCommitCount = null } = {}) {
  const messages = {
    dirty_or_ahead: dirtyFileCount === null
      ? '工作树目录已不存在，但受管分支存在未合入主仓的提交，已阻止自动清理'
      : '隔离工作树包含未提交改动或未合入提交，已阻止自动清理',
    unverifiable: '无法核验隔离工作树状态，已阻止自动清理',
    untrusted: '目标工作树路径不受信任或不在受管范围内，已阻止自动清理',
    auto_clean_failed: '自动安全清理隔离工作树失败，记录未删除',
  };
  return new AutomationError(
    409,
    'AUTO_RUN_HAS_RETAINED_WORKTREE',
    messages[reason] || messages.unverifiable,
    {
      worktreePath,
      reason,
      dirtyFileCount: reason === 'dirty_or_ahead' ? dirtyFileCount : null,
      aheadCommitCount: reason === 'dirty_or_ahead' ? aheadCommitCount : null,
    },
  );
}

async function readSmallDotGitRegularFile(filePath, {
  lstatFn = fsp.lstat,
  openFn = fsp.open,
  platform = process.platform,
} = {}) {
  const stRes = await statWithin(filePath, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: lstatFn, platform });
  if (!stRes.stat || stRes.stat.isSymbolicLink() || !stRes.stat.isFile() || stRes.stat.size > DOT_GIT_FILE_MAX_BYTES) {
    return null;
  }
  let fh;
  try {
    fh = await openFn(filePath, SMALL_FILE_OPEN_FLAGS);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > DOT_GIT_FILE_MAX_BYTES) return null;
    const chunks = [];
    let total = 0;
    for (let want = st.size + 1; total <= DOT_GIT_FILE_MAX_BYTES; want = 4096) {
      const buf = Buffer.allocUnsafe(Math.min(want, DOT_GIT_FILE_MAX_BYTES + 1 - total));
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      chunks.push(buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > DOT_GIT_FILE_MAX_BYTES) return null;
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * r371: 纯 FS 信任前置精确 5 步门禁（未信任目录、.git 软链、未信任 gitdir: 或无 .git 候选根时零 git 子进程）。
 * 返回 `{ ok: true, realCwd, candidateRootReal, rootReal }`
 * 或 `{ ok: false, kind: 'cwd_unavailable' | 'workspace_not_trusted' | 'worktree_untrusted' | 'no_git_root', deny? }`。
 */
export async function precheckRunWorkspaceTrust(runCwd, {
  platform = process.platform,
  realpathFn = realpathNative,
  lstatFn = fsp.lstat,
  openFn = fsp.open,
  trustGateFn = workspaceTrustGate,
  findGitRootFn = findGitRoot,
  skipGitRoot = false,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const cleanReal = (r) => (platform === 'win32' ? stripWin32LongPrefix(r) : r);

  // 1. realpathWithinLimit(run.cwd)
  if (typeof runCwd !== 'string' || !runCwd.trim() || isUnsafeNetworkOrDevicePath(runCwd, platform)) {
    return { ok: false, kind: 'cwd_unavailable' };
  }
  const realCwdRes = await realpathWithinLimit(realpathFn, runCwd, LSTAT_TIMEOUT_MS);
  if (realCwdRes === REALPATH_TIMED_OUT || typeof realCwdRes !== 'string' || !realCwdRes) {
    return { ok: false, kind: 'cwd_unavailable' };
  }
  const realCwd = cleanReal(realCwdRes);
  const cwdStRes = await statWithin(realCwd, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: lstatFn, platform });
  if (!cwdStRes.stat || !cwdStRes.stat.isDirectory() || cwdStRes.stat.isSymbolicLink()) {
    return { ok: false, kind: 'cwd_unavailable' };
  }

  // 2. 先验 workspaceTrustGate(realCwd, { fresh: true })（未信任立即止步，零向上扫描、零 git）
  let cwdDeny = null;
  try {
    cwdDeny = await trustGateFn(realCwd, { fresh: true });
  } catch {
    cwdDeny = { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_TRUSTED', error: '此工作区未信任，需先确认信任后再使用。' } };
  }
  if (cwdDeny) {
    return { ok: false, kind: 'workspace_not_trusted', deny: cwdDeny };
  }

  // 3. 向上纯 FS 查 .git 最多 24 级
  let candidateRootReal = null;
  let dir = realCwd;
  for (let i = 0; i < 24 && dir; i += 1) {
    const dotGit = pathMod.join(dir, '.git');
    const dgRes = await statWithin(dotGit, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: lstatFn, platform });
    if (dgRes.error && (dgRes.error.code === 'ENOENT' || dgRes.error.code === 'ENOTDIR')) {
      const parent = pathMod.dirname(dir);
      if (parent === dir) break;
      dir = parent;
      continue;
    }
    if (dgRes.timedOut || dgRes.error || !dgRes.stat) {
      return { ok: false, kind: 'worktree_untrusted' };
    }
    if (dgRes.stat.isSymbolicLink()) {
      return { ok: false, kind: 'worktree_untrusted' };
    }
    if (dgRes.stat.isDirectory()) {
      candidateRootReal = dir;
      break;
    }
    if (dgRes.stat.isFile()) {
      const content = await readSmallDotGitRegularFile(dotGit, { lstatFn, openFn, platform });
      if (content === null) {
        return { ok: false, kind: 'worktree_untrusted' };
      }
      const firstLine = content.split(/\r?\n/, 1)[0];
      const m = /^gitdir:\s*(.+)$/.exec(firstLine);
      if (!m || !m[1].trim()) {
        return { ok: false, kind: 'worktree_untrusted' };
      }
      const rawTarget = m[1].trim();
      if (isUnsafeNetworkOrDevicePath(rawTarget, platform)) {
        return { ok: false, kind: 'worktree_untrusted' };
      }
      const resolvedGitDir = pathMod.resolve(dir, rawTarget);
      const gitDirLstat = await statWithin(resolvedGitDir, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: lstatFn, platform });
      if (!gitDirLstat.stat || gitDirLstat.stat.isSymbolicLink() || !gitDirLstat.stat.isDirectory()) {
        return { ok: false, kind: 'worktree_untrusted' };
      }
      const gitdirRealRes = await realpathWithinLimit(realpathFn, resolvedGitDir, LSTAT_TIMEOUT_MS);
      if (gitdirRealRes === REALPATH_TIMED_OUT || typeof gitdirRealRes !== 'string' || !gitdirRealRes) {
        return { ok: false, kind: 'worktree_untrusted' };
      }
      const gitdirReal = cleanReal(gitdirRealRes);
      let gitdirDeny = null;
      try {
        gitdirDeny = await trustGateFn(gitdirReal, { fresh: true });
      } catch {
        gitdirDeny = { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_TRUSTED', error: '此工作区未信任' } };
      }
      if (gitdirDeny) {
        return { ok: false, kind: 'worktree_untrusted' };
      }
      const parentName = pathMod.basename(pathMod.dirname(gitdirReal)).toLowerCase();
      const grandParentName = pathMod.basename(pathMod.dirname(pathMod.dirname(gitdirReal))).toLowerCase();
      if (parentName === 'worktrees' && grandParentName === '.git') {
        const mainDotGit = pathMod.dirname(pathMod.dirname(gitdirReal));
        const mainDotGitSt = await statWithin(mainDotGit, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: lstatFn, platform });
        if (!mainDotGitSt.stat || mainDotGitSt.stat.isSymbolicLink() || !mainDotGitSt.stat.isDirectory()) {
          return { ok: false, kind: 'worktree_untrusted' };
        }
        const mainRootCand = pathMod.dirname(mainDotGit);
        const mainRealRes = await realpathWithinLimit(realpathFn, mainRootCand, LSTAT_TIMEOUT_MS);
        if (mainRealRes === REALPATH_TIMED_OUT || typeof mainRealRes !== 'string' || !mainRealRes) {
          return { ok: false, kind: 'worktree_untrusted' };
        }
        candidateRootReal = cleanReal(mainRealRes);
      } else {
        candidateRootReal = dir;
      }
      break;
    }
    return { ok: false, kind: 'worktree_untrusted' };
  }

  if (!candidateRootReal) {
    return { ok: false, kind: 'no_git_root' };
  }

  // 4. 验候选根 workspaceTrustGate(candidateRootReal, { fresh: true })（失败同步 2，零 git）
  const normRealCwd = normalizeWorktreePathKey(realCwd, platform);
  const normCandRoot = normalizeWorktreePathKey(candidateRootReal, platform);
  if (normCandRoot !== normRealCwd) {
    let candDeny = null;
    try {
      candDeny = await trustGateFn(candidateRootReal, { fresh: true });
    } catch {
      candDeny = { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_TRUSTED', error: '此工作区未信任，需先确认信任后再使用。' } };
    }
    if (candDeny) {
      return { ok: false, kind: 'workspace_not_trusted', deny: candDeny };
    }
  }

  if (skipGitRoot) {
    return { ok: true, realCwd, candidateRootReal, rootReal: candidateRootReal };
  }

  // 5. 全部通过后方调 findGitRoot(run.cwd)（归一 rootReal 若不同再复验 workspaceTrustGate(rootReal, { fresh: true })）
  let gitRoot = null;
  try {
    gitRoot = await findGitRootFn(realCwd, { timeoutMs: GIT_READ_TIMEOUT_MS });
  } catch {
    return { ok: false, kind: 'cwd_unavailable' };
  }
  if (!gitRoot) {
    return { ok: false, kind: 'no_git_root' };
  }
  const rootRealRes = await realpathWithinLimit(realpathFn, gitRoot, LSTAT_TIMEOUT_MS);
  if (rootRealRes === REALPATH_TIMED_OUT || typeof rootRealRes !== 'string' || !rootRealRes) {
    return { ok: false, kind: 'cwd_unavailable' };
  }
  const rootReal = cleanReal(rootRealRes);
  const normRootReal = normalizeWorktreePathKey(rootReal, platform);
  if (normRootReal !== normCandRoot && normRootReal !== normRealCwd) {
    let rootDeny = null;
    try {
      rootDeny = await trustGateFn(rootReal, { fresh: true });
    } catch {
      rootDeny = { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_TRUSTED', error: '此工作区未信任，需先确认信任后再使用。' } };
    }
    if (rootDeny) {
      return { ok: false, kind: 'workspace_not_trusted', deny: rootDeny };
    }
  }

  return { ok: true, realCwd, candidateRootReal, rootReal };
}

function collectManagedBranches(candidates, prefix = MANAGED_BRANCH_PREFIX) {
  const out = [];
  const seen = new Set();
  for (const b of candidates) {
    if (typeof b !== 'string' || !b || !b.startsWith(prefix)) continue;
    if (seen.has(b)) continue;
    seen.add(b);
    out.push(b);
  }
  return out;
}

function hasValidRetainedWorktreePath(run) {
  return run?.worktree?.status === 'retained'
    && typeof run.worktree.path === 'string'
    && run.worktree.path.trim().length > 0;
}

function anchorSortTimestamp(run) {
  for (const field of [run?.finishedAt, run?.startedAt, run?.createdAt]) {
    if (typeof field === 'string' && field) {
      const ms = Date.parse(field);
      if (Number.isFinite(ms)) return ms;
    }
  }
  return 0;
}

function compareAnchorDesc(a, b) {
  const ta = anchorSortTimestamp(a);
  const tb = anchorSortTimestamp(b);
  if (tb !== ta) return tb - ta;
  const ida = String(a?.id ?? '');
  const idb = String(b?.id ?? '');
  if (idb > ida) return 1;
  if (idb < ida) return -1;
  return 0;
}

async function buildNormKeyMap(paths) {
  const map = new Map();
  const unique = [...new Set(paths.filter((p) => typeof p === 'string' && p.trim()))];
  await runWithConcurrency(unique, 8, async (raw) => {
    const key = await canonicalWorktreeLockKey(raw);
    map.set(raw, key || normalizeWorktreePathKey(raw));
  });
  return map;
}

function lookupNormKey(normKeyMap, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  return normKeyMap?.get(rawPath) || normalizeWorktreePathKey(rawPath);
}

async function runWithConcurrency(items, concurrency, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function runByBucketWithConcurrency(items, getBucketKey, concurrency, fn) {
  if (!Array.isArray(items) || items.length === 0) return;
  const buckets = new Map();
  for (const item of items) {
    const key = getBucketKey(item) || '__default__';
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(item);
  }
  const bucketLists = [...buckets.values()];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, bucketLists.length) }, async () => {
    while (cursor < bucketLists.length) {
      const idx = cursor;
      cursor += 1;
      for (const item of bucketLists[idx]) {
        await fn(item);
      }
    }
  });
  await Promise.all(workers);
}

export function hasOtherStaticWorktreeRef(runs, tasks, normKeyMap, targetNormKey, excludeRunIds, ownTaskIds = null) {
  if (!targetNormKey) return false;
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r || excludeRunIds?.has(r.id)) continue;
    if (!hasValidRetainedWorktreePath(r)) continue;
    if (lookupNormKey(normKeyMap, r.worktree.path) === targetNormKey) return true;
  }
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || (ownTaskIds && ownTaskIds.has(t.id))) continue;
    if (typeof t.managedWorktreePath !== 'string' || !t.managedWorktreePath.trim()) continue;
    if (lookupNormKey(normKeyMap, t.managedWorktreePath) === targetNormKey) return true;
  }
  return false;
}

/**
 * r371: 单条或批量实际成功清理工作树后，同步清空指向该路径的存活任务的 managedWorktreePath/Branch/BaseHead 指针
 * （与既有 DELETE /runs/:runId/worktree 保持一致；mutateTasksState 回调内纯同步，零磁盘 IO）。
 */
export async function clearManagedWorktreePointersForPath(wtPath, targetNormKey = null) {
  if (typeof wtPath !== 'string' || !wtPath.trim()) return false;
  const targetKey = targetNormKey || await canonicalWorktreeLockKey(wtPath);
  if (!targetKey) return false;
  try {
    const tasksSnap = await readTasksState();
    const keyMap = await buildNormKeyMap(tasksSnap.tasks.map((t) => t?.managedWorktreePath));
    const matchedTaskIds = new Set();
    for (const t of tasksSnap.tasks) {
      if (typeof t?.managedWorktreePath !== 'string' || !t.managedWorktreePath.trim()) continue;
      if (lookupNormKey(keyMap, t.managedWorktreePath) === targetKey) {
        matchedTaskIds.add(t.id);
      }
    }
    if (matchedTaskIds.size === 0) return false;
    let cleared = false;
    await mutateTasksState((state) => {
      let changed = false;
      for (const t of state.tasks) {
        if (!matchedTaskIds.has(t.id)) continue;
        if (typeof t?.managedWorktreePath !== 'string' || !t.managedWorktreePath.trim()) continue;
        if (lookupNormKey(keyMap, t.managedWorktreePath) === targetKey) {
          t.managedWorktreePath = null;
          t.managedWorktreeBranch = null;
          t.managedWorktreeBaseHead = null;
          changed = true;
          cleared = true;
        }
      }
      return { changed };
    });
    return cleared;
  } catch (err) {
    console.warn('[automations] 清理工作树后清空任务托管指针失败:', err?.code || err?.name || 'Error');
    return false;
  }
}

async function broadcastRunsDeletedSummary({ deletedIds, scope, autoCleanedWorktreeCount = 0 }) {
  if (deletedIds.length === 0 && autoCleanedWorktreeCount === 0) return null;
  const [tasksState, runsState] = await Promise.all([readTasksState(), readRunsState()]);
  const summary = computeSummary(tasksState, runsState);
  if (deletedIds.length > 0) {
    broadcast({
      type: 'automation:runs-deleted',
      runIds: deletedIds,
      scope,
      summary,
    });
    broadcast({ type: 'automation:summary', summary });
  } else if (autoCleanedWorktreeCount > 0) {
    broadcast({ type: 'automation:summary', summary });
  }
  return summary;
}

/**
 * r371: 目录存在时的统一纯 FS -> 信任 -> 双向指针 -> findGitRoot -> 复验 -> 受管范围核验管道。
 * 供 evaluateAndDisposeRunWorktree、disposeManagedWorktreeOnChange 与 DELETE /runs/:runId/worktree 共用，
 * 确保任意软链/未信任/篡改 .git 在派生任何 git 子进程之前即被纯 FS 拦截且不污染信任表。
 */
async function resolveExistingManagedWorktreeRoot(cwd, wtPath, deps = null) {
  const platform = deps?.platform ?? process.platform;
  const realpathFn = deps?.realpathFn ?? realpathNative;
  const lstatFn = deps?.lstatFn ?? fsp.lstat;
  const openFn = deps?.openFn ?? fsp.open;
  const trustGateFn = deps?.trustGateFn ?? workspaceTrustGate;
  const findGitRootFn = deps?.findGitRootFn ?? findGitRoot;
  const inspectPointerFn = deps?.inspectWorktreeBidirectionalPointerFn
    ?? (deps?.verifyWorktreeBidirectionalPointerFn
      ? async (...args) => ({ ok: Boolean(await deps.verifyWorktreeBidirectionalPointerFn(...args)), kind: 'untrusted' })
      : inspectWorktreeBidirectionalPointer);
  const isManagedTrustedFn = deps?.isManagedWorktreeTrustedForInternalFn ?? isManagedWorktreeTrustedForInternal;
  const cleanReal = (r) => (platform === 'win32' ? stripWin32LongPrefix(r) : r);

  // 1) 纯 FS 步骤 1–4（零 git 子进程）：校验 cwd 存在/信任与主仓候选根 .git 非软链/信任
  const preFs = await precheckRunWorkspaceTrust(cwd, {
    platform,
    realpathFn,
    lstatFn,
    openFn,
    trustGateFn,
    findGitRootFn,
    skipGitRoot: true,
  });
  if (!preFs.ok) {
    return preFs;
  }

  // 2) 纯 FS 校验目标工作树 <wtPath>/.git 非软链且与主仓候选根双向互指（在任何 git 子进程与 isManagedWorktreeTrustedForInternal 之前！）
  const bidirPre = await inspectPointerFn(wtPath, preFs.candidateRootReal, {
    platform,
    realpathFn,
    lstatFn,
  });
  if (!bidirPre?.ok) {
    return {
      ok: false,
      kind: bidirPre?.kind === 'broken_gitfile' ? 'broken_gitfile' : 'worktree_untrusted',
    };
  }

  // 3) 纯 FS 双向互指通过后方调 findGitRoot 归一主仓根；若 rootReal 不同于候选根再复验信任与双向指针
  let gitRoot = null;
  try {
    gitRoot = await findGitRootFn(preFs.realCwd, { timeoutMs: GIT_READ_TIMEOUT_MS });
  } catch {
    return { ok: false, kind: 'cwd_unavailable' };
  }
  if (!gitRoot) {
    return { ok: false, kind: 'no_git_root' };
  }
  const rootRealRes = await realpathWithinLimit(realpathFn, gitRoot, LSTAT_TIMEOUT_MS);
  if (rootRealRes === REALPATH_TIMED_OUT || typeof rootRealRes !== 'string' || !rootRealRes) {
    return { ok: false, kind: 'cwd_unavailable' };
  }
  const rootReal = cleanReal(rootRealRes);
  const normRootReal = normalizeWorktreePathKey(rootReal, platform);
  const normCandRoot = normalizeWorktreePathKey(preFs.candidateRootReal, platform);
  const normRealCwd = normalizeWorktreePathKey(preFs.realCwd, platform);
  if (normRootReal !== normCandRoot) {
    if (normRootReal !== normRealCwd) {
      let rootDeny = null;
      try {
        rootDeny = await trustGateFn(rootReal, { fresh: true });
      } catch {
        rootDeny = { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_TRUSTED', error: '此工作区未信任，需先确认信任后再使用。' } };
      }
      if (rootDeny) {
        return { ok: false, kind: 'workspace_not_trusted', deny: rootDeny };
      }
    }
    const bidirRoot = await inspectPointerFn(wtPath, rootReal, {
      platform,
      realpathFn,
      lstatFn,
    });
    if (!bidirRoot?.ok) {
      return {
        ok: false,
        kind: bidirRoot?.kind === 'broken_gitfile' ? 'broken_gitfile' : 'worktree_untrusted',
      };
    }
  }

  // 4) 全部纯 FS 与主仓复验通过后，才调用 4 条件内部受管工作树信任核验
  const tr = await isManagedTrustedFn({ mainCwd: rootReal, wtPath });
  if (tr?.trusted !== true) {
    return { ok: false, kind: 'worktree_untrusted' };
  }

  return { ok: true, rootReal };
}

/**
 * r371: 统一评估并清理单条或批量路径组的保留工作树（不包含写盘逻辑或按调用方模式执行）。
 * 供单条 DELETE /runs/:runId（block / force_clean）与批量阶段 1 复用。
 */
export async function evaluateAndDisposeRunWorktree({
  run,
  extraBranches = [],
  policy = 'block',
  deleteBranch = true,
  dryRunOnly = false,
  lstatResult = null,
  deps = null,
} = {}) {
  const platform = deps?.platform ?? process.platform;
  const realpathFn = deps?.realpathFn ?? realpathNative;
  const lstatFn = deps?.lstatFn ?? fsp.lstat;
  const openFn = deps?.openFn ?? fsp.open;
  const trustGateFn = deps?.trustGateFn ?? workspaceTrustGate;
  const findGitRootFn = deps?.findGitRootFn ?? findGitRoot;
  const listWorktreesFn = deps?.listWorktreesFn ?? listWorktrees;
  const inspectWorktreeChangesFn = deps?.inspectWorktreeChangesFn ?? inspectWorktreeChanges;
  const verifyBranchesFn = deps?.verifyManagedBranchesMergedFn ?? verifyManagedBranchesMerged;
  const removeWorktreeFn = deps?.removeManagedWorktreeFn ?? removeManagedWorktree;
  const findMetadataEntryFn = deps?.findWorktreeMetadataEntryFn ?? findWorktreeMetadataEntry;
  const removePrunableMetaFn = deps?.removePrunableWorktreeMetadataFn ?? removePrunableWorktreeMetadata;
  const checkBranchExistsFn = deps?.checkManagedBranchExistsFn ?? checkManagedBranchExists;
  const deleteBranchesFn = deps?.deleteManagedBranchesFn ?? deleteManagedBranches;

  const displayWtPath = run.worktree.path;
  const stRes = lstatResult || await statWithin(displayWtPath, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: lstatFn, platform });

  // ③ 存在性与软链门禁
  if (stRes.timedOut || (stRes.error && stRes.error.code !== 'ENOENT')) {
    if (policy === 'force_clean') {
      throw new AutomationError(500, 'AUTO_WORKTREE_CLEAN_FAILED', WORKTREE_CLEAN_FAILED_MSG);
    }
    return { action: 'block', reason: 'unverifiable', dirtyFileCount: null, aheadCommitCount: null };
  }
  if (stRes.stat && (stRes.stat.isSymbolicLink() || !stRes.stat.isDirectory())) {
    if (policy === 'force_clean') {
      throw new AutomationError(403, 'AUTO_WORKTREE_UNTRUSTED', '目标工作树路径不受信任或为符号链接，已拒绝清理');
    }
    return { action: 'block', reason: 'untrusted', dirtyFileCount: null, aheadCommitCount: null };
  }

  const dirExists = Boolean(stRes.stat && stRes.stat.isDirectory() && !stRes.stat.isSymbolicLink());

  // 支路 I：目录存在
  if (dirExists) {
    const resolved = await resolveExistingManagedWorktreeRoot(run.cwd, displayWtPath, deps);
    if (!resolved.ok) {
      if (policy === 'force_clean') {
        if (resolved.kind === 'workspace_not_trusted') throwTrustDeny(resolved.deny);
        if (resolved.kind === 'worktree_untrusted' || resolved.kind === 'broken_gitfile') {
          throw new AutomationError(403, 'AUTO_WORKTREE_UNTRUSTED', '目标工作树 .git 指针异常或不受信任，已拒绝清理');
        }
        throw new AutomationError(400, 'AUTO_WORKTREE_UNAVAILABLE', '任务工作区不可用或无法定位目标工作树所属 Git 仓库根');
      }
      const blockReason = (resolved.kind === 'cwd_unavailable' || resolved.kind === 'broken_gitfile')
        ? 'unverifiable'
        : 'untrusted';
      return { action: 'block', reason: blockReason, dirtyFileCount: null, aheadCommitCount: null };
    }

    const { rootReal } = resolved;

    let trees;
    let listedEntry = null;
    let mainBranch = null;
    try {
      trees = await listWorktreesFn(rootReal, { timeoutMs: GIT_READ_TIMEOUT_MS });
      mainBranch = trees.find((t) => t.isMain)?.branch || null;
      const canonWt = await canonicalizePathWithMissingTail(displayWtPath, { platform, realpathFn });
      for (const t of trees) {
        if (t.prunable) continue;
        const canonT = await canonicalizePathWithMissingTail(t.path, { platform, realpathFn });
        if ((canonWt && canonT && canonWt === canonT) || await sameWorktreePath(t.path, displayWtPath, { platform, realpathFn })) {
          listedEntry = t;
          break;
        }
      }
    } catch {
      if (policy === 'force_clean') {
        throw new AutomationError(500, 'AUTO_WORKTREE_CLEAN_FAILED', WORKTREE_CLEAN_FAILED_MSG);
      }
      return { action: 'block', reason: 'unverifiable', dirtyFileCount: null, aheadCommitCount: null };
    }

    const managedBranches = collectManagedBranches([
      listedEntry?.branch,
      run.worktree?.branch,
      ...extraBranches,
    ]);

    if (policy === 'force_clean') {
      if (dryRunOnly) {
        return { action: 'clean_ready', mode: 'exists', rootReal, listedEntry, mainBranch, verifiedBranches: managedBranches };
      }
      try {
        const rmRes = await removeWorktreeFn({
          cwd: rootReal,
          root: rootReal,
          wtPath: displayWtPath,
          force: true,
          safeDeleteBranch: false,
          deleteBranch,
          allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
          branchesToDelete: deleteBranch ? managedBranches : [],
          listedEntry,
          mainBranch,
          timeoutMs: GIT_REMOVE_TIMEOUT_MS,
        });
        if (rmRes?.branchError) {
          console.warn('[automations] force_clean 清理工作树后删除受管分支失败（工作树目录已移除）');
        }
      } catch (err) {
        console.warn('[automations] force_clean 清理工作树失败:', err?.code || err?.name || 'Error');
        throw new AutomationError(500, 'AUTO_WORKTREE_CLEAN_FAILED', WORKTREE_CLEAN_FAILED_MSG);
      }
      return { action: 'disposed', disposition: 'cleaned', rootReal };
    }

    // block / 批量 keepWorktrees=false
    if (!isValidCommitSha(run.worktree?.baseHead)) {
      return { action: 'block', reason: 'unverifiable', dirtyFileCount: null, aheadCommitCount: null };
    }
    let diff;
    try {
      diff = await inspectWorktreeChangesFn(rootReal, displayWtPath, run.worktree.baseHead, {
        timeoutMs: GIT_INSPECT_TIMEOUT_MS,
      });
    } catch {
      return { action: 'block', reason: 'unverifiable', dirtyFileCount: null, aheadCommitCount: null };
    }

    const branchCheck = await verifyBranchesFn(rootReal, managedBranches, {
      allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
      timeoutMs: GIT_READ_TIMEOUT_MS,
    });
    if (branchCheck.status === 'unverifiable') {
      return { action: 'block', reason: 'unverifiable', dirtyFileCount: null, aheadCommitCount: null };
    }
    if (branchCheck.status === 'dirty_or_ahead') {
      const mergedAhead = Math.max(diff.aheadCommitCount ?? 0, branchCheck.aheadVsHead ?? 1, 1);
      return {
        action: 'block',
        reason: 'dirty_or_ahead',
        dirtyFileCount: diff.dirtyFileCount,
        aheadCommitCount: mergedAhead,
      };
    }
    const curHeadVerifiedMerged = Boolean(
      listedEntry?.branch
      && branchCheck.verifiedBranches.includes(listedEntry.branch),
    );
    if (diff.dirtyFileCount > 0 || (diff.aheadCommitCount > 0 && !curHeadVerifiedMerged)) {
      return {
        action: 'block',
        reason: 'dirty_or_ahead',
        dirtyFileCount: diff.dirtyFileCount,
        aheadCommitCount: diff.aheadCommitCount,
      };
    }

    if (dryRunOnly) {
      return {
        action: 'clean_ready',
        mode: 'exists',
        rootReal,
        listedEntry,
        mainBranch,
        verifiedBranches: branchCheck.verifiedBranches,
      };
    }

    try {
      const rmRes = await removeWorktreeFn({
        cwd: rootReal,
        root: rootReal,
        wtPath: displayWtPath,
        force: false,
        safeDeleteBranch: true,
        deleteBranch: true,
        allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
        branchesToDelete: branchCheck.verifiedBranches,
        listedEntry,
        mainBranch,
        timeoutMs: GIT_REMOVE_TIMEOUT_MS,
      });
      if (rmRes?.branchError) {
        console.warn('[automations] 自动清理工作树后删除受管分支失败（工作树目录已移除）');
      }
      return { action: 'disposed', disposition: 'auto_cleaned', rootReal };
    } catch {
      return { action: 'block', reason: 'auto_clean_failed', dirtyFileCount: null, aheadCommitCount: null };
    }
  }

  // 支路 II：目录已失（ENOENT）
  const pre = await precheckRunWorkspaceTrust(run.cwd, {
    platform,
    realpathFn,
    lstatFn,
    openFn,
    trustGateFn,
    findGitRootFn,
  });
  if (!pre.ok) {
    // 目录已失且未过门禁：绝不触 Git，直接删记录返 none
    return { action: 'gone_unmanaged', disposition: 'none' };
  }
  const { rootReal } = pre;
  const canonWt = await canonicalizePathWithMissingTail(displayWtPath, { platform, realpathFn });
  if (!canonWt || !isLexicalAutoWorktreePath(rootReal, canonWt, platform)) {
    return { action: 'gone_unmanaged', disposition: 'none' };
  }

  // 复检目录是否仍为 ENOENT（防并发瞬时重建）
  if (!dryRunOnly) {
    const recheckSt = await statWithin(displayWtPath, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: lstatFn, platform });
    if (recheckSt.error?.code !== 'ENOENT') {
      return { action: 'concurrent_recreated' };
    }
    const recheckTrust = await trustGateFn(rootReal, { fresh: true }).catch(() => ({ denied: true }));
    if (recheckTrust) {
      return { action: 'gone_unmanaged', disposition: 'none' };
    }
  }

  let trees;
  let prunableEntry = null;
  let mainBranch = null;
  try {
    trees = await listWorktreesFn(rootReal, { timeoutMs: GIT_READ_TIMEOUT_MS });
    mainBranch = trees.find((t) => t.isMain)?.branch || null;
    for (const t of trees) {
      if (t.isMain) continue;
      const canonT = await canonicalizePathWithMissingTail(t.path, { platform, realpathFn });
      if ((canonT && canonT === canonWt) || await sameWorktreePath(t.path, displayWtPath, { platform, realpathFn })) {
        prunableEntry = t;
        break;
      }
    }
  } catch {
    if (policy === 'force_clean') {
      throw new AutomationError(500, 'AUTO_WORKTREE_CLEAN_FAILED', WORKTREE_CLEAN_FAILED_MSG);
    }
    return { action: 'block', reason: 'unverifiable', dirtyFileCount: null, aheadCommitCount: null };
  }

  const metaEntry = await findMetadataEntryFn(rootReal, displayWtPath, { platform, realpathFn, lstatFn });
  const managedBranches = collectManagedBranches([
    prunableEntry?.branch,
    metaEntry?.branch,
    run.worktree?.branch,
    ...extraBranches,
  ]);

  if (policy === 'force_clean') {
    const existingBranches = [];
    if (deleteBranch) {
      for (const b of managedBranches) {
        if (mainBranch && b === mainBranch) continue;
        const ex = await checkBranchExistsFn(rootReal, b, {
          allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
          timeoutMs: GIT_READ_TIMEOUT_MS,
        });
        if (ex === 'unverifiable') {
          throw new AutomationError(500, 'AUTO_WORKTREE_CLEAN_FAILED', WORKTREE_CLEAN_FAILED_MSG);
        }
        if (ex === 'exists') existingBranches.push(b);
      }
    }
    const hasMeta = Boolean(metaEntry || prunableEntry);
    const hasBranches = deleteBranch && existingBranches.length > 0;
    if (!hasMeta && !hasBranches) {
      return { action: 'disposed', disposition: 'none', rootReal };
    }
    if (dryRunOnly) {
      return { action: 'clean_ready', mode: 'missing', rootReal, metaEntry, prunableEntry, mainBranch, verifiedBranches: existingBranches };
    }
    try {
      if (hasMeta) {
        if (!metaEntry) {
          throw new Error('target metadata entry missing');
        }
        await removePrunableMetaFn(rootReal, displayWtPath, { platform, realpathFn, lstatFn });
      }
      if (hasBranches) {
        const delRes = await deleteBranchesFn(rootReal, existingBranches, {
          safe: false,
          allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
          mainBranch,
          timeoutMs: GIT_REMOVE_TIMEOUT_MS,
        });
        if (delRes.errors.length > 0) {
          throw new Error('branch force delete failed');
        }
      }
    } catch (err) {
      console.warn('[automations] force_clean 清理已失工作树元数据或分支失败:', err?.code || err?.name || 'Error');
      throw new AutomationError(500, 'AUTO_WORKTREE_CLEAN_FAILED', WORKTREE_CLEAN_FAILED_MSG);
    }
    return { action: 'disposed', disposition: 'cleaned', rootReal };
  }

  // block / 批量 keepWorktrees=false：清理元数据前必须先校验全部受管分支均已合入 HEAD
  const branchCheck = await verifyBranchesFn(rootReal, managedBranches, {
    allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
    timeoutMs: GIT_READ_TIMEOUT_MS,
  });
  if (branchCheck.status === 'unverifiable') {
    return { action: 'block', reason: 'unverifiable', dirtyFileCount: null, aheadCommitCount: null };
  }
  if (branchCheck.status === 'dirty_or_ahead') {
    return {
      action: 'block',
      reason: 'dirty_or_ahead',
      dirtyFileCount: null,
      aheadCommitCount: Math.max(1, branchCheck.aheadVsHead ?? 1),
    };
  }

  const hasMeta = Boolean(metaEntry || prunableEntry);
  const hasBranches = branchCheck.verifiedBranches.length > 0;
  if (!hasMeta && !hasBranches) {
    return { action: 'disposed', disposition: 'none', rootReal };
  }
  if (dryRunOnly) {
    return {
      action: 'clean_ready',
      mode: 'missing',
      rootReal,
      metaEntry,
      prunableEntry,
      mainBranch,
      verifiedBranches: branchCheck.verifiedBranches,
    };
  }

  try {
    if (hasMeta) {
      if (!metaEntry) {
        return { action: 'block', reason: 'auto_clean_failed', dirtyFileCount: null, aheadCommitCount: null };
      }
      await removePrunableMetaFn(rootReal, displayWtPath, { platform, realpathFn, lstatFn });
    }
    if (hasBranches) {
      const delRes = await deleteBranchesFn(rootReal, branchCheck.verifiedBranches, {
        safe: true,
        allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
        mainBranch,
        timeoutMs: GIT_REMOVE_TIMEOUT_MS,
      });
      if (delRes.errors.length > 0) {
        return { action: 'block', reason: 'auto_clean_failed', dirtyFileCount: null, aheadCommitCount: null };
      }
    }
    return { action: 'disposed', disposition: 'auto_cleaned', rootReal };
  } catch {
    return { action: 'block', reason: 'auto_clean_failed', dirtyFileCount: null, aheadCommitCount: null };
  }
}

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
    for (const t of trees) {
      if (t.prunable) continue;
      if (await sameWorktreePath(t.path, task.managedWorktreePath)) return true;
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
 * PATCH 环境变更或 DELETE 任务时处置旧托管工作树（PLAN §5.2 N3 / A22 / r371）：
 * - 统一纯 FS lstat -> 信任门禁 -> 双向指针前置，悬空软链/软链/非受管零 git 子进程保守保留；
 * - 无改动（dirty === 0 && ahead === 0）：自动移除并将历史记录同路径 retained 全部标为 auto_cleaned 且广播 WS；
 * - 目录已失：经纯 FS 信任门禁与词法受管路径核验后定向清理残留元数据并安全删受管分支；
 * - 有改动或基线不可核验：严格保守保留目录并返回 retainedWorktreePath。
 */
async function disposeManagedWorktreeOnChange(task) {
  const wtPath = task?.managedWorktreePath;
  if (!wtPath) return { retainedWorktreePath: null };

  const stRes = await statWithin(wtPath, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: fsp.lstat });
  if (stRes.timedOut || (stRes.error && stRes.error.code !== 'ENOENT')) {
    return { retainedWorktreePath: wtPath };
  }
  if (stRes.stat && (stRes.stat.isSymbolicLink() || !stRes.stat.isDirectory())) {
    // 软链（含悬空软链）或非目录：零 git 子进程，严格保守返回
    return { retainedWorktreePath: wtPath };
  }

  // 目录已失（ENOENT）：先过完整纯 FS 信任前置 + 词法受管校验，定向清理残留元数据与已合入受管分支
  if (stRes.error?.code === 'ENOENT') {
    try {
      const pre = await precheckRunWorkspaceTrust(task.cwd);
      if (pre.ok) {
        const { rootReal } = pre;
        const canonWt = await canonicalizePathWithMissingTail(wtPath);
        if (canonWt && isLexicalAutoWorktreePath(rootReal, canonWt)) {
          const metaEntry = await findWorktreeMetadataEntry(rootReal, wtPath);
          const managedBranches = collectManagedBranches([metaEntry?.branch, task.managedWorktreeBranch]);
          const branchCheck = await verifyManagedBranchesMerged(rootReal, managedBranches, {
            allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
            timeoutMs: GIT_READ_TIMEOUT_MS,
          });
          if (branchCheck.status === 'ok') {
            if (metaEntry) {
              await removePrunableWorktreeMetadata(rootReal, wtPath);
            }
            if (branchCheck.verifiedBranches.length > 0) {
              await deleteManagedBranches(rootReal, branchCheck.verifiedBranches, {
                safe: true,
                allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
                timeoutMs: GIT_REMOVE_TIMEOUT_MS,
              });
            }
          }
        }
      }
    } catch {}
    const updatedDtos = await markWorktreeRunsStatus(wtPath, 'auto_cleaned');
    await broadcastUpdatedRuns(updatedDtos);
    return { retainedWorktreePath: null };
  }

  // 目录存在：纯 FS 信任前置 -> 双向指针校验 -> findGitRoot -> 复验 -> 受管核验
  try {
    const resolved = await resolveExistingManagedWorktreeRoot(task.cwd, wtPath);
    if (!resolved.ok) {
      return { retainedWorktreePath: wtPath };
    }
    const { rootReal } = resolved;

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
        safeDeleteBranch: true,
        deleteBranch: true,
        allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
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

// ── 9b. DELETE /api/automations/runs（静态路由，早于 /runs/:runId）──────────────
router.delete('/automations/runs', requireNotTunnelRestrictedDelete, async (req, res) => {
  try {
    if (isTunnelRestrictedReq(req)) return sendLocalOnlyBlocked(res);
    rejectNonEmptyDeleteBody(req);
    const queryMap = parseRawQueryStrict(req.originalUrl || req.url, BATCH_DELETE_QUERY_KEYS);
    if (queryMap.scope !== 'archived') {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', '批量删除仅支持 scope=archived');
    }
    let taskId = null;
    if (Object.prototype.hasOwnProperty.call(queryMap, 'taskId')) {
      taskId = validateAutoId(queryMap.taskId, 'taskId');
    }
    const keepWorktrees = parseStrictQueryBool(queryMap.keepWorktrees, false, 'keepWorktrees');

    const [initialTasksState, initialRunsState] = await Promise.all([readTasksState(), readRunsState()]);
    const matchedInitial = initialRunsState.runs.filter(
      (r) => r && r.archived === true && (!taskId || r.taskId === taskId),
    );
    if (matchedInitial.length === 0) {
      const summary = computeSummary(initialTasksState, initialRunsState);
      return res.json({
        ok: true,
        scope: 'archived',
        deletedCount: 0,
        deletedIds: [],
        skippedCount: 0,
        skipped: [],
        autoCleanedWorktreeCount: 0,
        retainedWorktreePaths: [],
        summary,
      });
    }

    // 分支一：keepWorktrees === true
    if (keepWorktrees) {
      const allPaths = [
        ...initialRunsState.runs.filter(hasValidRetainedWorktreePath).map((r) => r.worktree.path),
        ...initialTasksState.tasks.map((t) => t?.managedWorktreePath),
      ];
      let normKeyMap = await buildNormKeyMap(allPaths);

      // 若待删保留路径命中正在删树的 activeDisposingPaths，按规范化键字典序短持锁等待其完成
      const waitKeys = [...new Set(
        matchedInitial
          .filter((r) => r.status !== 'running' && !isRunActive(r.id) && hasValidRetainedWorktreePath(r))
          .map((r) => lookupNormKey(normKeyMap, r.worktree.path))
          .filter((k) => k && isWorktreePathDisposing(k)),
      )].sort();
      for (const k of waitKeys) {
        await withWorktreePathLock(k, async () => {});
      }

      const [tasksSnap, runsSnap] = waitKeys.length > 0
        ? await Promise.all([readTasksState(), readRunsState()])
        : [initialTasksState, initialRunsState];
      normKeyMap = await buildNormKeyMap([
        ...runsSnap.runs.filter(hasValidRetainedWorktreePath).map((r) => r.worktree.path),
        ...tasksSnap.tasks.map((t) => t?.managedWorktreePath),
      ]);

      const taskManagedByKey = new Map();
      for (const t of tasksSnap.tasks) {
        if (typeof t?.managedWorktreePath !== 'string' || !t.managedWorktreePath.trim()) continue;
        const k = lookupNormKey(normKeyMap, t.managedWorktreePath);
        if (!k) continue;
        let ids = taskManagedByKey.get(k);
        if (!ids) {
          ids = new Set();
          taskManagedByKey.set(k, ids);
        }
        ids.add(t.id);
      }
      const uniqueCandidatePaths = [...new Set(
        runsSnap.runs
          .filter((r) => r && r.archived === true && (!taskId || r.taskId === taskId) && hasValidRetainedWorktreePath(r))
          .map((r) => r.worktree.path),
      )];
      const activePathKeySet = new Set();
      await runWithConcurrency(uniqueCandidatePaths, 4, async (p) => {
        if (await isWorktreePathInActiveRun(p)) {
          activePathKeySet.add(lookupNormKey(normKeyMap, p));
        }
      });

      const deletedIds = [];
      const skipped = [];
      const orphanCandidates = []; // [{ normKey, displayPath }]

      await mutateRunsState((state) => {
        const deletedRetainedByKey = new Map(); // normKey -> { displayPath, taskIds: Set<string> }
        const keptRuns = [];
        for (const r of state.runs) {
          if (!r || r.archived !== true || (taskId && r.taskId !== taskId)) {
            keptRuns.push(r);
            continue;
          }
          if (r.status === 'running' || isRunActive(r.id)) {
            keptRuns.push(r);
            skipped.push({ runId: r.id, reason: 'AUTO_RUN_ACTIVE' });
            continue;
          }
          deletedIds.push(r.id);
          if (hasValidRetainedWorktreePath(r)) {
            const k = lookupNormKey(normKeyMap, r.worktree.path);
            if (k) {
              let entry = deletedRetainedByKey.get(k);
              if (!entry) {
                entry = { displayPath: r.worktree.path, taskIds: new Set() };
                deletedRetainedByKey.set(k, entry);
              }
              if (r.taskId) entry.taskIds.add(r.taskId);
            }
          }
        }
        if (deletedIds.length === 0) {
          return { changed: false };
        }
        const remainingRunKeys = new Set();
        for (const r of keptRuns) {
          if (hasValidRetainedWorktreePath(r)) {
            const k = lookupNormKey(normKeyMap, r.worktree.path);
            if (k) remainingRunKeys.add(k);
          }
        }
        for (const [k, entry] of deletedRetainedByKey.entries()) {
          if (remainingRunKeys.has(k) || activePathKeySet.has(k)) continue;
          // 仅统计其他不同存活任务的 managedWorktreePath 为静态共享引用
          const owningTaskIds = taskManagedByKey.get(k);
          let hasOtherTaskRef = false;
          if (owningTaskIds) {
            for (const tid of owningTaskIds) {
              if (!entry.taskIds.has(tid)) {
                hasOtherTaskRef = true;
                break;
              }
            }
          }
          if (!hasOtherTaskRef) {
            orphanCandidates.push({ normKey: k, displayPath: entry.displayPath });
          }
        }
        state.runs = keptRuns;
        return { changed: true };
      });

      // 离开 mutateRunsState 回调后以有界并发 4 执行限时 lstat 组装 retainedWorktreePaths
      const retainedWorktreePaths = [];
      const lstatChecks = await runWithConcurrency(orphanCandidates, 4, async ({ displayPath }) => {
        if (await isWorktreePathInActiveRun(displayPath)) return null;
        const stRes = await statWithin(displayPath, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: fsp.lstat });
        if (stRes.stat && stRes.stat.isDirectory() && !stRes.stat.isSymbolicLink()) {
          return displayPath;
        }
        return null;
      });
      for (const p of lstatChecks) {
        if (p) retainedWorktreePaths.push(p);
      }

      const summary = deletedIds.length > 0
        ? await broadcastRunsDeletedSummary({ deletedIds, scope: 'archived', autoCleanedWorktreeCount: 0 })
        : computeSummary(...(await Promise.all([readTasksState(), readRunsState()])));

      return res.json({
        ok: true,
        scope: 'archived',
        deletedCount: deletedIds.length,
        deletedIds,
        skippedCount: skipped.length,
        skipped,
        autoCleanedWorktreeCount: 0,
        retainedWorktreePaths,
        summary,
      });
    }

    // 分支二：keepWorktrees === false
    const deletedIds = [];
    const deletedIdSet = new Set();
    const skipped = [];
    const skippedIdSet = new Set();
    let autoCleanedWorktreeCount = 0;

    const recordSkipped = (runId, reason, worktreePath = undefined) => {
      if (skippedIdSet.has(runId)) return;
      skippedIdSet.add(runId);
      const item = { runId, reason };
      if (reason !== 'AUTO_RUN_ACTIVE' && typeof worktreePath === 'string' && worktreePath) {
        item.worktreePath = worktreePath;
      }
      skipped.push(item);
    };
    const recordDeleted = (runId) => {
      if (deletedIdSet.has(runId)) return;
      deletedIdSet.add(runId);
      deletedIds.push(runId);
    };

    try {
      const normKeyMap = await buildNormKeyMap([
        ...initialRunsState.runs.filter(hasValidRetainedWorktreePath).map((r) => r.worktree.path),
        ...initialTasksState.tasks.map((t) => t?.managedWorktreePath),
      ]);

      // 队列外先排除活跃项计 skipped(AUTO_RUN_ACTIVE) 并留在剩余引用集
      const stage2PlainIds = new Set();
      const stage2SharedCandidateIds = new Set();
      const stage2OldNonAnchorIds = new Set();
      const stage2GoneUntrustedKeys = new Set();
      const stage2GoneUntrustedIds = new Set();
      const groupsByKey = new Map();

      for (const r of matchedInitial) {
        if (r.status === 'running' || isRunActive(r.id)) {
          recordSkipped(r.id, 'AUTO_RUN_ACTIVE');
          continue;
        }
        if (!hasValidRetainedWorktreePath(r)) {
          stage2PlainIds.add(r.id);
          continue;
        }
        const k = lookupNormKey(normKeyMap, r.worktree.path);
        if (!k) {
          stage2PlainIds.add(r.id);
          continue;
        }
        let g = groupsByKey.get(k);
        if (!g) {
          g = { normKey: k, displayPath: r.worktree.path, runs: [] };
          groupsByKey.set(k, g);
        }
        g.runs.push(r);
      }

      // 分离共享组 vs 孤立组
      const isolatedGroups = [];
      for (const g of groupsByKey.values()) {
        g.runs.sort(compareAnchorDesc);
        const groupIdSet = new Set(g.runs.map((r) => r.id));
        const groupTaskIds = new Set(g.runs.map((r) => r.taskId).filter(Boolean));
        const hasStaticRef = hasOtherStaticWorktreeRef(
          initialRunsState.runs,
          initialTasksState.tasks,
          normKeyMap,
          g.normKey,
          groupIdSet,
          groupTaskIds,
        );
        const inActive = await isWorktreePathInActiveRun(g.displayPath);
        if (hasStaticRef || inActive) {
          for (const r of g.runs) stage2SharedCandidateIds.add(r.id);
        } else {
          isolatedGroups.push(g);
        }
      }

      // 锁外有界并发 4 只读预筛各孤立组
      const stage1CleanableGroups = [];
      await runWithConcurrency(isolatedGroups, 4, async (g) => {
        const anchor = g.runs[0];
        const extraBranches = g.runs.map((r) => r.worktree?.branch).filter(Boolean);
        const evalRes = await evaluateAndDisposeRunWorktree({
          run: anchor,
          extraBranches,
          policy: 'block',
          dryRunOnly: true,
        });
        if (evalRes.action === 'clean_ready') {
          stage1CleanableGroups.push({
            ...g,
            bucketKey: normalizeWorktreePathKey(evalRes.rootReal),
            mode: evalRes.mode,
          });
        } else if (evalRes.action === 'gone_unmanaged' || evalRes.action === 'disposed') {
          // 未过门禁的已失目录或早清：标记进阶段 1/2 复核后直接删记录，不计入 autoCleanedWorktreeCount
          stage2GoneUntrustedKeys.add(g.normKey);
          for (const r of g.runs) stage2GoneUntrustedIds.add(r.id);
        } else {
          // blocked: 留最新 1 条锚点跳过，同路径其余旧归档项照常删除
          recordSkipped(anchor.id, 'AUTO_RUN_HAS_RETAINED_WORKTREE', g.displayPath);
          for (let i = 1; i < g.runs.length; i += 1) {
            stage2OldNonAnchorIds.add(g.runs[i].id);
          }
        }
      });

      // 阶段 1：目录存在与目录已失共用按规范化 rootReal 串行、跨仓并发 2 的执行器
      await runByBucketWithConcurrency(stage1CleanableGroups, (g) => g.bucketKey, 2, async (g) => {
        await withWorktreePathLock(g.normKey, async () => {
          beginWorktreeDisposing(g.normKey);
          try {
            const [curTasks, curRuns] = await Promise.all([readTasksState(), readRunsState()]);
            const curKeyMap = await buildNormKeyMap([
              ...curRuns.runs.filter(hasValidRetainedWorktreePath).map((r) => r.worktree.path),
              ...curTasks.tasks.map((t) => t?.managedWorktreePath),
            ]);
            const groupOriginalIds = new Set(g.runs.map((r) => r.id));
            const liveDeletable = [];
            let groupHasUnarchivedOrActive = false;
            for (const r of curRuns.runs) {
              if (!groupOriginalIds.has(r.id)) continue;
              if (r.status === 'running' || isRunActive(r.id)) {
                recordSkipped(r.id, 'AUTO_RUN_ACTIVE');
                groupHasUnarchivedOrActive = true;
                continue;
              }
              if (r.archived !== true || (taskId && r.taskId !== taskId)) {
                groupHasUnarchivedOrActive = true;
                continue;
              }
              liveDeletable.push(r);
            }
            if (liveDeletable.length === 0) return;
            liveDeletable.sort(compareAnchorDesc);
            const liveIdSet = new Set(liveDeletable.map((r) => r.id));
            const liveTaskIds = new Set(liveDeletable.map((r) => r.taskId).filter(Boolean));

            const hasOutsideStatic = groupHasUnarchivedOrActive || hasOtherStaticWorktreeRef(
              curRuns.runs,
              curTasks.tasks,
              curKeyMap,
              g.normKey,
              liveIdSet,
              liveTaskIds,
            );
            const inActive = await isWorktreePathInActiveRun(g.displayPath);
            if (hasOutsideStatic || inActive) {
              // 整组转 shared 不删树，送阶段 2 统一做退化复核与删记录
              for (const r of liveDeletable) stage2SharedCandidateIds.add(r.id);
              return;
            }

            // 持锁内完整复检并执行清理
            const anchor = liveDeletable[0];
            const extraBranches = liveDeletable.map((r) => r.worktree?.branch).filter(Boolean);
            const disposeRes = await evaluateAndDisposeRunWorktree({
              run: anchor,
              extraBranches,
              policy: 'block',
              dryRunOnly: false,
            });

            if (disposeRes.action === 'disposed') {
              const cleaned = disposeRes.disposition === 'auto_cleaned';
              if (cleaned) autoCleanedWorktreeCount += 1;
              await mutateRunsState((state) => {
                let changed = false;
                const kept = [];
                for (const r of state.runs) {
                  if (!liveIdSet.has(r.id)) {
                    kept.push(r);
                    continue;
                  }
                  if (r.status === 'running' || isRunActive(r.id)) {
                    if (cleaned && r.worktree?.status === 'retained') {
                      r.worktree = { ...r.worktree, status: 'auto_cleaned' };
                      changed = true;
                    }
                    kept.push(r);
                    recordSkipped(r.id, 'AUTO_RUN_ACTIVE');
                    continue;
                  }
                  if (r.archived !== true || (taskId && r.taskId !== taskId)) {
                    // 极端态：物理已删但组内某项取消归档，同次 mutateRunsState 保留并收敛为 auto_cleaned
                    if (cleaned && r.worktree?.status === 'retained') {
                      r.worktree = { ...r.worktree, status: 'auto_cleaned' };
                      changed = true;
                    }
                    kept.push(r);
                    continue;
                  }
                  recordDeleted(r.id);
                  changed = true;
                }
                if (changed) state.runs = kept;
                return { changed };
              });
              if (cleaned) {
                await clearManagedWorktreePointersForPath(g.displayPath, g.normKey);
              }
              return;
            }

            if (disposeRes.action === 'gone_unmanaged') {
              await mutateRunsState((state) => {
                let changed = false;
                const kept = [];
                for (const r of state.runs) {
                  if (!liveIdSet.has(r.id)) {
                    kept.push(r);
                    continue;
                  }
                  if (r.status === 'running' || isRunActive(r.id)) {
                    kept.push(r);
                    recordSkipped(r.id, 'AUTO_RUN_ACTIVE');
                    continue;
                  }
                  if (r.archived !== true || (taskId && r.taskId !== taskId)) {
                    kept.push(r);
                    continue;
                  }
                  recordDeleted(r.id);
                  changed = true;
                }
                if (changed) state.runs = kept;
                return { changed };
              });
              return;
            }

            // 持锁复检阻断 / 并发重建 / 清理失败：留最新 1 条锚点跳过，同路径旧归档项照常删除
            const skipReason = disposeRes.reason === 'auto_clean_failed'
              ? 'AUTO_WORKTREE_CLEAN_FAILED'
              : 'AUTO_RUN_HAS_RETAINED_WORKTREE';
            recordSkipped(anchor.id, skipReason, g.displayPath);
            for (let i = 1; i < liveDeletable.length; i += 1) {
              stage2OldNonAnchorIds.add(liveDeletable[i].id);
            }
          } finally {
            endWorktreeDisposing(g.normKey);
          }
        });
      });

      // 阶段 2（尾部汇总）：普通记录 + 静态 shared 项 + 同路径非锚点旧归档项 + 未过门禁已失目录项
      const stage2CandidateIds = new Set([
        ...stage2PlainIds,
        ...stage2SharedCandidateIds,
        ...stage2OldNonAnchorIds,
        ...stage2GoneUntrustedIds,
      ]);

      if (stage2CandidateIds.size > 0) {
        const [tasksSnap, runsSnap] = await Promise.all([readTasksState(), readRunsState()]);
        const stage2KeyMap = await buildNormKeyMap([
          ...runsSnap.runs.filter(hasValidRetainedWorktreePath).map((r) => r.worktree.path),
          ...tasksSnap.tasks.map((t) => t?.managedWorktreePath),
        ]);
        const taskManagedByKey = new Map();
        for (const t of tasksSnap.tasks) {
          if (typeof t?.managedWorktreePath !== 'string' || !t.managedWorktreePath.trim()) continue;
          const k = lookupNormKey(stage2KeyMap, t.managedWorktreePath);
          if (!k) continue;
          let ids = taskManagedByKey.get(k);
          if (!ids) {
            ids = new Set();
            taskManagedByKey.set(k, ids);
          }
          ids.add(t.id);
        }

        // 对 stage2 涉及的保留路径锁外预判活跃占用，以及复核 gone_untrusted 是否仍 ENOENT
        const stage2RetainedPaths = new Map();
        for (const r of runsSnap.runs) {
          if (!stage2CandidateIds.has(r.id) || !hasValidRetainedWorktreePath(r)) continue;
          const k = lookupNormKey(stage2KeyMap, r.worktree.path);
          if (k && !stage2RetainedPaths.has(k)) stage2RetainedPaths.set(k, r.worktree.path);
        }
        const activePathKeySet = new Set();
        const confirmedGoneKeys = new Set();
        await runWithConcurrency([...stage2RetainedPaths.entries()], 4, async ([k, p]) => {
          if (await isWorktreePathInActiveRun(p)) activePathKeySet.add(k);
          if (stage2GoneUntrustedKeys.has(k)) {
            const stRes = await statWithin(p, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: fsp.lstat });
            if (stRes.error?.code === 'ENOENT') confirmedGoneKeys.add(k);
          }
        });

        await mutateRunsState((state) => {
          const deletableNow = [];
          const keptRunStaticKeys = new Set();

          // 第一遍：找出真正仍在、已归档、非活跃的候选，以及其余必留记录的静态引用集
          for (const r of state.runs) {
            if (!stage2CandidateIds.has(r.id)) {
              if (hasValidRetainedWorktreePath(r)) {
                const k = lookupNormKey(stage2KeyMap, r.worktree.path);
                if (k) keptRunStaticKeys.add(k);
              }
              continue;
            }
            if (r.archived !== true || (taskId && r.taskId !== taskId)) {
              if (hasValidRetainedWorktreePath(r)) {
                const k = lookupNormKey(stage2KeyMap, r.worktree.path);
                if (k) keptRunStaticKeys.add(k);
              }
              continue;
            }
            if (r.status === 'running' || isRunActive(r.id)) {
              recordSkipped(r.id, 'AUTO_RUN_ACTIVE');
              if (hasValidRetainedWorktreePath(r)) {
                const k = lookupNormKey(stage2KeyMap, r.worktree.path);
                if (k) keptRunStaticKeys.add(k);
              }
              continue;
            }
            deletableNow.push(r);
          }

          if (deletableNow.length === 0) return { changed: false };

          // 第二遍：对带保留路径的待删项按规范化键分组执行统一退化拦截
          const retainedGroups = new Map();
          const finalRemoveIds = new Set();
          for (const r of deletableNow) {
            if (!hasValidRetainedWorktreePath(r)) {
              finalRemoveIds.add(r.id);
              continue;
            }
            const k = lookupNormKey(stage2KeyMap, r.worktree.path);
            if (!k) {
              finalRemoveIds.add(r.id);
              continue;
            }
            let list = retainedGroups.get(k);
            if (!list) {
              list = [];
              retainedGroups.set(k, list);
            }
            list.push(r);
          }

          for (const [k, list] of retainedGroups.entries()) {
            const groupTaskIds = new Set(list.map((r) => r.taskId).filter(Boolean));
            const owningTaskIds = taskManagedByKey.get(k);
            let hasOtherTaskRef = false;
            if (owningTaskIds) {
              for (const tid of owningTaskIds) {
                if (!groupTaskIds.has(tid)) {
                  hasOtherTaskRef = true;
                  break;
                }
              }
            }
            const hasRemainingRef = keptRunStaticKeys.has(k) || hasOtherTaskRef || activePathKeySet.has(k);
            if (hasRemainingRef || confirmedGoneKeys.has(k)) {
              for (const r of list) finalRemoveIds.add(r.id);
            } else {
              // 退化为最后引用：按锚点排序留最新 1 条计 skipped(AUTO_RUN_HAS_RETAINED_WORKTREE) 且必附 worktreePath
              list.sort(compareAnchorDesc);
              const anchor = list[0];
              recordSkipped(anchor.id, 'AUTO_RUN_HAS_RETAINED_WORKTREE', anchor.worktree.path);
              for (let i = 1; i < list.length; i += 1) {
                finalRemoveIds.add(list[i].id);
              }
            }
          }

          if (finalRemoveIds.size === 0) return { changed: false };
          state.runs = state.runs.filter((r) => !finalRemoveIds.has(r.id));
          for (const id of finalRemoveIds) recordDeleted(id);
          return { changed: true };
        });
      }
    } catch (err) {
      // 补偿：部分阶段已提交落盘或清树，后续写盘抛 500 时仍补发 WS 并记脱敏告警
      if (deletedIds.length > 0 || autoCleanedWorktreeCount > 0) {
        console.warn('[automations] 批量清空已归档部分成功后落盘异常，已补发同步事件:', err?.code || err?.name || 'Error');
        try {
          await broadcastRunsDeletedSummary({ deletedIds, scope: 'archived', autoCleanedWorktreeCount });
        } catch {}
      }
      if (err instanceof AutomationError) throw err;
      throw new AutomationError(500, 'AUTO_STORAGE_FAILED', STORAGE_FAILED_MSG);
    }

    const summary = (deletedIds.length > 0 || autoCleanedWorktreeCount > 0)
      ? await broadcastRunsDeletedSummary({ deletedIds, scope: 'archived', autoCleanedWorktreeCount })
      : computeSummary(...(await Promise.all([readTasksState(), readRunsState()])));

    return res.json({
      ok: true,
      scope: 'archived',
      deletedCount: deletedIds.length,
      deletedIds,
      skippedCount: skipped.length,
      skipped,
      autoCleanedWorktreeCount,
      retainedWorktreePaths: [],
      summary,
    });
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

// ── 11b. DELETE /api/automations/runs/:runId（早于 /:id）──────────────────────
router.delete('/automations/runs/:runId', requireNotTunnelRestrictedDelete, async (req, res) => {
  try {
    if (isTunnelRestrictedReq(req)) return sendLocalOnlyBlocked(res);
    rejectNonEmptyDeleteBody(req);
    const runId = validateAutoId(req.params.runId, 'runId');
    const queryMap = parseRawQueryStrict(req.originalUrl || req.url, SINGLE_DELETE_QUERY_KEYS);

    const worktreePolicy = queryMap.worktreePolicy === undefined ? 'block' : queryMap.worktreePolicy;
    if (!VALID_WORKTREE_POLICIES.has(worktreePolicy)) {
      throw new AutomationError(400, 'AUTO_INVALID_INPUT', 'worktreePolicy 仅支持 block、keep 或 force_clean');
    }
    const deleteBranch = parseStrictQueryBool(queryMap.deleteBranch, true, 'deleteBranch');

    if (isRunActive(runId)) {
      throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法删除');
    }

    const initialRunsState = await readRunsState();
    const initialHit = initialRunsState.runs.find((r) => r.id === runId);
    if (!initialHit) {
      throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
    }
    if (initialHit.status === 'running' || isRunActive(runId)) {
      throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法删除');
    }

    // 无有效保留工作树路径：直接原子删除返 none
    if (!hasValidRetainedWorktreePath(initialHit)) {
      await mutateRunsState((state) => {
        const idx = state.runs.findIndex((r) => r.id === runId);
        if (idx === -1) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
        if (state.runs[idx].status === 'running' || isRunActive(runId)) {
          throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法删除');
        }
        state.runs.splice(idx, 1);
        return { changed: true };
      });
      const summary = await broadcastRunsDeletedSummary({ deletedIds: [runId], scope: 'single' });
      return res.json({
        ok: true,
        id: runId,
        worktreeDisposition: 'none',
        retainedWorktreePath: null,
        summary,
      });
    }

    const displayWtPath = initialHit.worktree.path;
    const normKey = await canonicalWorktreeLockKey(displayWtPath);

    // 固定锁序：pathLock -> mutateRunsState（包含 keep，防与并发删树破坏承诺）
    if (worktreePolicy === 'keep') {
      let alreadyNotRetained = false;
      let wasShared = false;
      await withWorktreePathLock(normKey, async () => {
        const [tasksSnap, runsSnap] = await Promise.all([readTasksState(), readRunsState()]);
        const keyMap = await buildNormKeyMap([
          ...runsSnap.runs.filter(hasValidRetainedWorktreePath).map((r) => r.worktree.path),
          ...tasksSnap.tasks.map((t) => t?.managedWorktreePath),
          displayWtPath,
        ]);
        const targetKey = lookupNormKey(keyMap, displayWtPath);
        const inActive = await isWorktreePathInActiveRun(displayWtPath);
        await mutateRunsState((state) => {
          const idx = state.runs.findIndex((r) => r.id === runId);
          if (idx === -1) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
          const cur = state.runs[idx];
          if (cur.status === 'running' || isRunActive(runId)) {
            throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法删除');
          }
          if (!hasValidRetainedWorktreePath(cur)) {
            alreadyNotRetained = true;
          } else {
            const ownTaskIds = cur.taskId ? new Set([cur.taskId]) : null;
            const otherStatic = hasOtherStaticWorktreeRef(
              state.runs,
              tasksSnap.tasks,
              keyMap,
              targetKey,
              new Set([runId]),
              ownTaskIds,
            );
            wasShared = inActive || otherStatic;
          }
          state.runs.splice(idx, 1);
          return { changed: true };
        });
      });

      // 离开 mutateRunsState 与锁后执行限时 lstat 组装响应
      let worktreeDisposition = 'none';
      let retainedWorktreePath = null;
      if (!alreadyNotRetained) {
        if (wasShared) {
          worktreeDisposition = 'shared';
        } else {
          const stRes = await statWithin(displayWtPath, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: fsp.lstat });
          if (stRes.stat && stRes.stat.isDirectory() && !stRes.stat.isSymbolicLink()) {
            worktreeDisposition = 'kept';
            retainedWorktreePath = displayWtPath;
          }
        }
      }

      const summary = await broadcastRunsDeletedSummary({ deletedIds: [runId], scope: 'single' });
      return res.json({
        ok: true,
        id: runId,
        worktreeDisposition,
        retainedWorktreePath,
        summary,
      });
    }

    // block / force_clean：至多重试 1 轮（共 2 轮）应对并发共享退化或目录瞬时重建
    let finalDisposition = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let needRetry = false;
      await withWorktreePathLock(normKey, async () => {
        beginWorktreeDisposing(normKey);
        try {
          const [tasksSnap, runsSnap] = await Promise.all([readTasksState(), readRunsState()]);
          const cur = runsSnap.runs.find((r) => r.id === runId);
          if (!cur) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
          if (cur.status === 'running' || isRunActive(runId)) {
            throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法删除');
          }
          if (!hasValidRetainedWorktreePath(cur)) {
            await mutateRunsState((state) => {
              const idx = state.runs.findIndex((r) => r.id === runId);
              if (idx === -1) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
              if (state.runs[idx].status === 'running' || isRunActive(runId)) {
                throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法删除');
              }
              state.runs.splice(idx, 1);
              return { changed: true };
            });
            finalDisposition = 'none';
            return;
          }

          const curPath = cur.worktree.path;
          const keyMap = await buildNormKeyMap([
            ...runsSnap.runs.filter(hasValidRetainedWorktreePath).map((r) => r.worktree.path),
            ...tasksSnap.tasks.map((t) => t?.managedWorktreePath),
            curPath,
          ]);
          const targetKey = lookupNormKey(keyMap, curPath);

          const ownTaskIds = cur.taskId ? new Set([cur.taskId]) : null;
          const deleteAsShared = async (expectedActive) => {
            const resObj = await mutateRunsState((state) => {
              const idx = state.runs.findIndex((r) => r.id === runId);
              if (idx === -1) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
              if (state.runs[idx].status === 'running' || isRunActive(runId)) {
                throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法删除');
              }
              const stillStatic = hasOtherStaticWorktreeRef(
                state.runs,
                tasksSnap.tasks,
                keyMap,
                targetKey,
                new Set([runId]),
                ownTaskIds,
              );
              if (!expectedActive && !stillStatic) {
                return { changed: false, result: { degraded: true } };
              }
              state.runs.splice(idx, 1);
              return { changed: true, result: { degraded: false } };
            });
            if (resObj?.degraded) {
              needRetry = true;
              return;
            }
            finalDisposition = 'shared';
          };

          // ① 活跃占用与静态共享优先（解耦 isTaskRunning）
          const inActiveBefore = await isWorktreePathInActiveRun(curPath);
          if (inActiveBefore) {
            if (worktreePolicy === 'force_clean') {
              throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该工作树正被活跃运行占用，无法强制清理');
            }
            await deleteAsShared(true);
            return;
          }
          const hasStaticBefore = hasOtherStaticWorktreeRef(
            runsSnap.runs,
            tasksSnap.tasks,
            keyMap,
            targetKey,
            new Set([runId]),
            ownTaskIds,
          );
          if (hasStaticBefore) {
            await deleteAsShared(false);
            return;
          }

          // 最后引用：评估并执行清理
          const evalRes = await evaluateAndDisposeRunWorktree({
            run: cur,
            policy: worktreePolicy,
            deleteBranch,
            dryRunOnly: false,
          });

          if (evalRes.action === 'concurrent_recreated') {
            needRetry = true;
            return;
          }
          if (evalRes.action === 'block') {
            throw makeRetainedWorktreeBlockError(evalRes.reason, curPath, {
              dirtyFileCount: evalRes.dirtyFileCount,
              aheadCommitCount: evalRes.aheadCommitCount,
            });
          }

          // 删树/元数据清理已成功（或目录已失未受管无需动 Git）：提交删除记录
          try {
            await mutateRunsState((state) => {
              const idx = state.runs.findIndex((r) => r.id === runId);
              if (idx === -1) throw new AutomationError(404, 'AUTO_RUN_NOT_FOUND', '运行记录不存在');
              if (state.runs[idx].status === 'running' || isRunActive(runId)) {
                throw new AutomationError(409, 'AUTO_RUN_ACTIVE', '运行尚未结束，无法删除');
              }
              state.runs.splice(idx, 1);
              return { changed: true };
            });
          } catch (storageErr) {
            if (storageErr instanceof AutomationError && storageErr.status < 500) {
              throw storageErr;
            }
            console.warn('[automations] 删树后提交删除记录落盘失败（下次重删可幂等收敛）:', storageErr?.code || storageErr?.name || 'Error');
            throw new AutomationError(500, 'AUTO_STORAGE_FAILED', STORAGE_FAILED_MSG);
          }

          finalDisposition = evalRes.disposition || 'none';
          if (finalDisposition === 'cleaned' || finalDisposition === 'auto_cleaned') {
            await clearManagedWorktreePointersForPath(curPath, targetKey);
          }
        } finally {
          endWorktreeDisposing(normKey);
        }
      });

      if (!needRetry) break;
      if (attempt === 1) {
        throw new AutomationError(409, 'AUTO_RUN_CONCURRENT_CONFLICT', '并发操作导致工作树状态变化，请重试');
      }
    }

    const summary = await broadcastRunsDeletedSummary({ deletedIds: [runId], scope: 'single' });
    return res.json({
      ok: true,
      id: runId,
      worktreeDisposition: finalDisposition || 'none',
      retainedWorktreePath: null,
      summary,
    });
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

/**
 * r371: DELETE /api/automations/runs/:runId/worktree 的物理与元数据安全清理核心（导出供白盒单测直接断言零 git 子进程）。
 */
export async function disposeRunWorktreeForEndpoint({
  hit,
  force = false,
  deleteBranch = true,
  deps = null,
} = {}) {
  const platform = deps?.platform ?? process.platform;
  const realpathFn = deps?.realpathFn ?? realpathNative;
  const lstatFn = deps?.lstatFn ?? fsp.lstat;
  const openFn = deps?.openFn ?? fsp.open;
  const trustGateFn = deps?.trustGateFn ?? workspaceTrustGate;
  const findGitRootFn = deps?.findGitRootFn ?? findGitRoot;
  const dirtyFilesFn = deps?.dirtyFilesFn ?? dirtyFiles;
  const isTaskRunningFn = deps?.isTaskRunningFn ?? isTaskRunning;
  const isActivePathFn = deps?.isWorktreePathInActiveRunFn ?? isWorktreePathInActiveRun;
  const removeWorktreeFn = deps?.removeManagedWorktreeFn ?? removeManagedWorktree;
  const listWorktreesFn = deps?.listWorktreesFn ?? listWorktrees;
  const findMetadataEntryFn = deps?.findWorktreeMetadataEntryFn ?? findWorktreeMetadataEntry;
  const removePrunableMetaFn = deps?.removePrunableWorktreeMetadataFn ?? removePrunableWorktreeMetadata;
  const checkBranchExistsFn = deps?.checkManagedBranchExistsFn ?? checkManagedBranchExists;
  const verifyBranchesFn = deps?.verifyManagedBranchesMergedFn ?? verifyManagedBranchesMerged;
  const deleteBranchesFn = deps?.deleteManagedBranchesFn ?? deleteManagedBranches;

  const wtPath = hit.worktree.path;
  const stRes = await statWithin(wtPath, { timeoutMs: LSTAT_TIMEOUT_MS, statOf: lstatFn, platform });
  if (stRes.timedOut || (stRes.error && stRes.error.code !== 'ENOENT')) {
    throw new AutomationError(500, 'AUTO_WORKTREE_CLEAN_FAILED', WORKTREE_CLEAN_FAILED_MSG);
  }
  if (stRes.stat && (stRes.stat.isSymbolicLink() || !stRes.stat.isDirectory())) {
    // 软链（含悬空软链）或非目录：零 git 子进程立即拒绝
    throw new AutomationError(403, 'AUTO_WORKTREE_UNTRUSTED', '目标工作树路径不受信任或为符号链接，已拒绝清理');
  }

  const dirExists = Boolean(stRes.stat && stRes.stat.isDirectory() && !stRes.stat.isSymbolicLink());

  if (dirExists) {
    // 目录存在：纯 FS lstat -> 信任门禁 -> 双向指针 -> findGitRoot -> 复验 -> 4 条件受管核验
    const resolved = await resolveExistingManagedWorktreeRoot(hit.cwd, wtPath, deps);
    if (!resolved.ok) {
      if (resolved.kind === 'workspace_not_trusted') throwTrustDeny(resolved.deny);
      if (resolved.kind === 'worktree_untrusted' || resolved.kind === 'broken_gitfile') {
        throw new AutomationError(403, 'AUTO_WORKTREE_UNTRUSTED', '目标工作树 .git 指针异常或不受信任，已拒绝清理');
      }
      throw new AutomationError(400, 'AUTO_WORKTREE_UNAVAILABLE', '无法定位目标工作树所属 Git 仓库根');
    }
    const { rootReal } = resolved;

    if (!force) {
      // I1: force=false 时 dirtyFiles 失败必须直接上抛，绝不静默回退旧快照导致误删脏树
      const files = await dirtyFilesFn(wtPath, { timeoutMs: 10_000 });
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
    if (isTaskRunningFn(hit.taskId) || await isActivePathFn(wtPath)) {
      throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
    }
    await removeWorktreeFn({
      cwd: rootReal,
      root: rootReal,
      wtPath,
      force,
      deleteBranch,
      allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
      timeoutMs: 15_000,
    });
    return { mode: 'exists', rootReal };
  }

  // 目录已失（ENOENT）：先经完整纯 FS 信任前置 + canonicalizePathWithMissingTail + 词法受管路径校验，定向清理残留元数据与受管分支
  const pre = await precheckRunWorkspaceTrust(hit.cwd, {
    platform,
    realpathFn,
    lstatFn,
    openFn,
    trustGateFn,
    findGitRootFn,
  });
  if (!pre.ok) {
    if (pre.kind === 'workspace_not_trusted') throwTrustDeny(pre.deny);
    if (pre.kind === 'worktree_untrusted') {
      throw new AutomationError(403, 'AUTO_WORKTREE_UNTRUSTED', '目标工作树所属仓库 Git 目录不受信任，已拒绝清理');
    }
    // 主仓工作区已不存在或非 Git 仓库：不触 Git，直接放行收敛历史状态
    return { mode: 'missing_no_repo', rootReal: null };
  }

  const { rootReal } = pre;
  const canonWt = await canonicalizePathWithMissingTail(wtPath, { platform, realpathFn });
  if (!canonWt || !isLexicalAutoWorktreePath(rootReal, canonWt, platform)) {
    throw new AutomationError(403, 'AUTO_WORKTREE_UNTRUSTED', '目标工作树路径不在自动化受管范围内，已拒绝清理');
  }
  if (isTaskRunningFn(hit.taskId) || await isActivePathFn(wtPath)) {
    throw new AutomationError(409, 'AUTO_TASK_RUNNING', '该自动化任务正在运行中');
  }

  try {
    const metaEntry = await findMetadataEntryFn(rootReal, wtPath, { platform, realpathFn, lstatFn });
    let mainBranch = null;
    let prunableBranch = null;
    try {
      const trees = await listWorktreesFn(rootReal, { timeoutMs: GIT_READ_TIMEOUT_MS });
      mainBranch = trees.find((t) => t.isMain)?.branch || null;
      for (const t of trees) {
        if (t.isMain) continue;
        const canonT = await canonicalizePathWithMissingTail(t.path, { platform, realpathFn });
        if ((canonT && canonT === canonWt) || await sameWorktreePath(t.path, wtPath, { platform, realpathFn })) {
          prunableBranch = t.branch || null;
          break;
        }
      }
    } catch {}

    const managedBranches = collectManagedBranches([
      prunableBranch,
      metaEntry?.branch,
      hit.worktree?.branch,
    ]);

    if (metaEntry) {
      await removePrunableMetaFn(rootReal, wtPath, { platform, realpathFn, lstatFn });
    }
    if (deleteBranch && managedBranches.length > 0) {
      if (force) {
        const existingBranches = [];
        for (const b of managedBranches) {
          if (mainBranch && b === mainBranch) continue;
          const ex = await checkBranchExistsFn(rootReal, b, {
            allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
            timeoutMs: GIT_READ_TIMEOUT_MS,
          });
          if (ex === 'exists') existingBranches.push(b);
        }
        if (existingBranches.length > 0) {
          await deleteBranchesFn(rootReal, existingBranches, {
            safe: false,
            allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
            mainBranch,
            timeoutMs: GIT_REMOVE_TIMEOUT_MS,
          });
        }
      } else {
        const branchCheck = await verifyBranchesFn(rootReal, managedBranches, {
          allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
          timeoutMs: GIT_READ_TIMEOUT_MS,
        });
        if (branchCheck.status === 'ok' && branchCheck.verifiedBranches.length > 0) {
          await deleteBranchesFn(rootReal, branchCheck.verifiedBranches, {
            safe: true,
            allowedBranchPrefix: MANAGED_BRANCH_PREFIX,
            mainBranch,
            timeoutMs: GIT_REMOVE_TIMEOUT_MS,
          });
        }
      }
    }
  } catch {}

  return { mode: 'missing', rootReal };
}

// ── 15. DELETE /api/automations/runs/:runId/worktree ──────────────────────────
router.delete('/automations/runs/:runId/worktree', requireNotTunnelRestrictedDelete, deleteCompatJsonParser, async (req, res) => {
  try {
    if (isTunnelRestrictedReq(req)) return sendLocalOnlyBlocked(res);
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
    await disposeRunWorktreeForEndpoint({ hit, force, deleteBranch });

    // ④ 清理成功后，同步将所有指向同一规范化路径的 retained Run 置为 cleaned，并清空对应任务指针
    const updatedDtos = await markWorktreeRunsStatus(wtPath, 'cleaned');
    await clearManagedWorktreePointersForPath(wtPath);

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
router.delete('/automations/:id', requireNotTunnelRestrictedDelete, deleteCompatJsonParser, async (req, res) => {
  try {
    if (isTunnelRestrictedReq(req)) return sendLocalOnlyBlocked(res);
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

// ── Body Error Handler（鉴权 401 > DELETE 公网受限 403 LOCAL_ONLY > 400 AUTO_INVALID_INPUT）──
const AUTO_URL_RE = /^\/+api\/automations(\/[^?]*)?(?:\?|$)/i;
export function automationsBodyErrorHandler(err, req, res, next) {
  const isAutomations = matchesApiPrefix(req, '/api/automations') || AUTO_URL_RE.test(req.originalUrl || '');
  const isUriError = err instanceof URIError || err?.name === 'URIError';
  const isBodyError = (typeof err?.type === 'string' && err.status >= 400 && err.status < 500) || isUriError;
  if (!isAutomations || !isBodyError || res.headersSent) return next(err);
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: 'unauthorized', authRequired: true });
  }
  if (req.method === 'DELETE' && isTunnelRestrictedReq(req)) {
    return sendLocalOnlyBlocked(res);
  }
  if (isUriError || err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, code: 'AUTO_INVALID_INPUT', error: '请求体或查询参数格式无效' });
  }
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({ ok: false, code: 'AUTO_INVALID_INPUT', error: '请求体体积过大' });
  }
  return next(err);
}

export default router;
