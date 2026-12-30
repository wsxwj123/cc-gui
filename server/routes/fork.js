import { Router } from 'express';
import { homedir } from 'os';
import path, { join } from 'path';
import { lstat, mkdir, readdir, realpath, rmdir, stat, unlink } from 'fs/promises';
import { liveRewindPointOf, cwdFromHead } from '../services/session-reader.js';
import { REWIND_PENDING_CODE, REWIND_PENDING_ERROR } from '../services/rewind-points.js';
import {
  REALPATH_TIMED_OUT,
  SESSION_UUID_RE,
  checkWorkspacePath,
  isPathInside,
  isStrictChildPath,
  readSidecarCwd,
  realpathNative,
  realpathWithinLimit,
  resolveProjectDirName,
  stripWin32LongPrefix,
} from '../utils/safe-path.js';
import { atomicWriteJson } from '../utils/atomic-json.js';
import { parseJsonl } from '../utils/jsonl-parser.js';
import { isRealUserQuestion, runFork } from '../services/fork-native.js';
import { copyTurnMetrics } from '../services/turn-metrics-store.js';
import { isTunnelRestrictedReq } from '../services/local-only-gate.js';
import { recordAuditEvent } from '../services/auth.js';
import { gitIn } from '../services/launch-gate.js';
import {
  recordTrustedManagedWorktree,
  revokeTrustedManagedWorktree,
  trustKey,
} from '../services/workspace-trust.js';
import {
  allowManagedSiblingOutsideHome,
  createManagedWorktree,
  isPathBusyError,
  isSameOrSubWorktreePath,
  isUnsafeNetworkOrDevicePath,
  isValidCommitSha,
  isValidWorktreeName,
  listWorktrees,
  removeManagedWorktree,
  resolveWorktreeTrustPrecheck,
  withRepoWorktreeLock,
  worktreeContainerFor,
} from '../services/worktree-ops.js';

const router = Router();

// projectHash 是 Claude Code 把路径里的 '/' 换成 '-' 形成的目录名，只允许这些字符。
const PROJECT_HASH_RE = /^-?[A-Za-z0-9._-]{1,300}$/;
const FILE_UNLINK_RETRY_DELAYS = [100, 250, 500];
const WORKTREE_ROLLBACK_RETRY_DELAYS = [200, 500, 1000];
const WORKTREE_ROLLBACK_BUDGET_MS = 10_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// r373: 动态求值 projects 根目录（消除模块加载时静态固化 $HOME，兼顾 macOS /var→/private/var 与 Windows 8.3 短名）。
export async function resolveProjectsDir({ platform = process.platform, home = homedir(), realpathFn = null } = {}) {
  const raw = join(home, '.claude', 'projects');
  const rp = realpathFn || (platform === 'win32' ? realpathNative : realpath);
  try {
    const resolved = await rp(raw);
    return platform === 'win32' ? stripWin32LongPrefix(resolved) : resolved;
  } catch {
    return raw;
  }
}

function isValidProjectHashSegment(hash) {
  if (typeof hash !== 'string' || !PROJECT_HASH_RE.test(hash)) return false;
  if (hash === '.' || hash === '..') return false;
  if (hash.includes('/') || hash.includes('\\') || hash.includes('\0')) return false;
  return true;
}

// r222: 分叉失败的回复形状 { ok:false, code, error }，error 按 code 固定；开发包原文与路径只写 server.log。
const FORK_FAILURES = {
  SESSION_EMPTY: [409, '会话里还没有可分叉的消息'],
  FORK_ANCHOR_OFF_BRANCH: [409, '这条消息已被回退或改写，请刷新会话后重试'],
  FORK_READ_FAILED: [500, '读取会话记录时出错'],
  FORK_SDK_ERROR: [500, '生成分叉记录时出错，详情见服务端日志'],
  FORK_SDK_CONTRACT: [500, '分叉接口与预期不符，未写入任何文件'],
  FORK_WRITE_FAILED: [500, '写入分叉记录时出错'],
  FORK_CHILD_EXIT: [500, '分叉进程意外退出，会话过大时可能是内存不足'],
  FORK_TIMEOUT: [500, '分叉超过 120 秒未完成，已中止'],
};

function sendForkFailure(res, sessionId, failure) {
  const code = Object.hasOwn(FORK_FAILURES, failure?.code) ? failure.code : 'FORK_SDK_ERROR';
  const [status, error] = FORK_FAILURES[code];
  const detail = String(failure?.detail || '').replace(/\s+/g, ' ').slice(0, 800);
  console.warn(`[fork] failed sid=${sessionId} code=${failure?.code}${failure?.oom ? ' oom' : ''} detail=${detail}`);
  const body = { ok: false, code, error };
  if (code === 'FORK_CHILD_EXIT' && failure?.oom) body.oom = true;
  return res.status(status).json(body);
}

/**
 * r373: 严格校验 mode 与 worktree 参数。
 * 返回 { ok: true, forkMode: 'in-place' | 'worktree', wtName: string | null }
 * 或 { ok: false, status: 400, code, error }。
 */
export function validateForkWorktreeParams(body) {
  const rawMode = body?.mode;
  if (rawMode !== undefined && rawMode !== 'in-place' && rawMode !== 'worktree') {
    return { ok: false, status: 400, code: 'INVALID_FORK_MODE', error: '无效的分叉模式，仅支持 in-place 或 worktree' };
  }
  const forkMode = rawMode === 'worktree' ? 'worktree' : 'in-place';
  const hasWorktreeField = body != null
    && Object.prototype.hasOwnProperty.call(body, 'worktree')
    && body.worktree !== undefined;

  if (forkMode === 'in-place') {
    if (hasWorktreeField) {
      return { ok: false, status: 400, code: 'INVALID_WORKTREE_OPTIONS', error: '原位分叉模式不允许传入 worktree 参数' };
    }
    return { ok: true, forkMode: 'in-place', wtName: null };
  }

  if (!hasWorktreeField) {
    return { ok: true, forkMode: 'worktree', wtName: null };
  }

  const wtOpt = body.worktree;
  if (
    !wtOpt
    || typeof wtOpt !== 'object'
    || Array.isArray(wtOpt)
    || Object.getPrototypeOf(wtOpt) !== Object.prototype
  ) {
    return { ok: false, status: 400, code: 'INVALID_WORKTREE_OPTIONS', error: 'worktree 参数必须为普通对象' };
  }
  const ownKeys = Object.getOwnPropertyNames(wtOpt);
  if (ownKeys.some((k) => k !== 'name')) {
    return { ok: false, status: 400, code: 'INVALID_WORKTREE_OPTIONS', error: 'worktree 参数仅允许包含 name 字段' };
  }
  const rawName = wtOpt.name;
  if (rawName === undefined || rawName === null) {
    return { ok: true, forkMode: 'worktree', wtName: null };
  }
  if (typeof rawName !== 'string' || !isValidWorktreeName(rawName)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WORKTREE_NAME',
      error: '工作树名称不合法：仅允许字母、数字、点、下划线与连字符，不得含空格、连续点、尾点、.lock 后缀或系统保留设备名',
    };
  }
  return { ok: true, forkMode: 'worktree', wtName: rawName };
}

/**
 * r373: 跨平台统一计算目标 Worktree 规范 cwd 与 projectHash，确保
 * `.cgui-meta.json` cwd === JSONL entry.cwd === 响应 projectPath === 计算 targetHash 输入四方同源。
 */
export async function resolveTargetWorktreeProject(
  wtPath,
  realProjectsDir,
  {
    platform = process.platform,
    timeoutMs = 5000,
    resolveProjectDirNameFn = resolveProjectDirName,
    realpathNativeFn = realpathNative,
  } = {},
) {
  if (platform === 'win32') {
    const realRes = await realpathWithinLimit(realpathNativeFn, wtPath, timeoutMs);
    if (realRes === REALPATH_TIMED_OUT) {
      throw Object.assign(new Error('resolve target worktree realpath timed out'), { code: 'WORKSPACE_TIMEOUT', status: 504 });
    }
    const targetCwd = realRes
      ? stripWin32LongPrefix(realRes)
      : stripWin32LongPrefix(path.win32.resolve(String(wtPath)));
    const resolved = await resolveProjectDirNameFn(targetCwd, {
      platform,
      timeoutMs,
      projectsDir: realProjectsDir,
    });
    if (resolved?.timedOut) {
      throw Object.assign(new Error('resolve target project timed out'), { code: 'WORKSPACE_TIMEOUT', status: 504 });
    }
    return { targetCwd, targetHash: resolved.name };
  }

  const resolved = await resolveProjectDirNameFn(wtPath, {
    platform,
    timeoutMs,
    projectsDir: realProjectsDir,
  });
  if (resolved?.timedOut) {
    throw Object.assign(new Error('resolve target project timed out'), { code: 'WORKSPACE_TIMEOUT', status: 504 });
  }
  return { targetCwd: resolved.canonical, targetHash: resolved.name };
}

async function unlinkWithBusyRetry(filePath, { baseDir = null, platform = process.platform } = {}) {
  if (typeof filePath !== 'string' || !filePath) return;
  if (baseDir && !isStrictChildPath(filePath, baseDir, platform)) return;
  let st;
  try {
    st = await lstat(filePath);
  } catch (e) {
    if (e?.code === 'ENOENT') return;
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) return;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await unlink(filePath);
      return;
    } catch (e) {
      if (e?.code === 'ENOENT') return;
      if ((e?.code === 'EBUSY' || e?.code === 'EPERM') && attempt < FILE_UNLINK_RETRY_DELAYS.length) {
        await sleep(FILE_UNLINK_RETRY_DELAYS[attempt]);
        continue;
      }
      throw e;
    }
  }
}

async function rmdirIfEmptyWithBusyRetry(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath) return;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rmdir(dirPath);
      return;
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTEMPTY' || e?.code === 'EEXIST') return;
      if ((e?.code === 'EBUSY' || e?.code === 'EPERM') && attempt < FILE_UNLINK_RETRY_DELAYS.length) {
        await sleep(FILE_UNLINK_RETRY_DELAYS[attempt]);
        continue;
      }
      throw e;
    }
  }
}

/**
 * r373: 四步独立 try/catch 全量幂等回滚：
 * 1. 撤托管信任（仅删 managedWorktreeInternal，绝不动主仓）；
 * 2. 删本次创建的 jsonl 与 forkTmpPath（lstat 核非软链普通文件 + isStrictChildPath + EBUSY/EPERM 重试）；
 * 3. 若无其他 .jsonl 且本次新建了 .cgui-meta.json 则删侧车；若本次新建了目标项目目录且已空则 rmdir（ENOTEMPTY 保留）；
 * 4. 独立入 withRepoWorktreeLock(mainRoot) 在总预算 10s 内删树与 gui/* 分支（超时透传 killTreeOnTimeout）。
 */
export async function rollbackWorktreeForkTransaction(
  tx,
  {
    mainRoot,
    platform = process.platform,
    revokeTrustFn = revokeTrustedManagedWorktree,
    withRepoLockFn = withRepoWorktreeLock,
    removeWorktreeFn = removeManagedWorktree,
    budgetMs = WORKTREE_ROLLBACK_BUDGET_MS,
  } = {},
) {
  if (!tx || tx.rolledBack) return;
  tx.rolledBack = true;

  // Step 1: 撤销本次登记的托管 Worktree 进程内信任
  try {
    if (tx.trustedRecorded) {
      const rootRef = tx.createdWorktree?.root || mainRoot || null;
      if (tx.createdWorktree?.path) {
        revokeTrustFn(tx.createdWorktree.path, { mainRootReal: rootRef, platform });
      }
      if (tx.targetCwd && tx.targetCwd !== tx.createdWorktree?.path) {
        revokeTrustFn(tx.targetCwd, { mainRootReal: rootRef, platform });
      }
      tx.trustedRevoked = true;
    }
  } catch (e) {
    console.warn(`[fork-worktree] rollback step 1 (trust) failed err=${e?.code || e?.name || 'Error'}`);
  }

  // Step 2: 清理本次产出的 .jsonl 与 .jsonl.forking 临时文件
  try {
    const targetDir = tx.realTargetDir;
    if (tx.createdJsonlPath && targetDir) {
      await unlinkWithBusyRetry(tx.createdJsonlPath, { baseDir: targetDir, platform });
    }
    if (tx.forkTmpPath && targetDir) {
      await unlinkWithBusyRetry(tx.forkTmpPath, { baseDir: targetDir, platform });
    }
  } catch (e) {
    console.warn(`[fork-worktree] rollback step 2 (files) failed err=${e?.code || e?.name || 'Error'}`);
  }

  // Step 3: 清理本次新建的 .cgui-meta.json（仅当目录无 .jsonl）与空目标项目目录
  try {
    const targetDir = tx.realTargetDir;
    if (targetDir) {
      let names = [];
      try { names = await readdir(targetDir); } catch {}
      const hasAnyJsonl = names.some((n) => typeof n === 'string' && n.endsWith('.jsonl'));
      if (tx.createdSidecar && !hasAnyJsonl) {
        await unlinkWithBusyRetry(join(targetDir, '.cgui-meta.json'), { baseDir: targetDir, platform });
      }
      if (tx.createdTargetDir) {
        await rmdirIfEmptyWithBusyRetry(targetDir);
      }
    }
  } catch (e) {
    console.warn(`[fork-worktree] rollback step 3 (sidecar/dir) failed err=${e?.code || e?.name || 'Error'}`);
  }

  // Step 4: 独立入仓库锁，在 10s 总预算内删除新建工作树目录与 gui/* 分支
  if (tx.createdWorktree?.path && mainRoot) {
    const deadline = Date.now() + budgetMs;
    try {
      await withRepoLockFn(mainRoot, async () => {
        const wtPath = tx.createdWorktree.path;
        const wtBranch = tx.createdWorktree.branch || null;
        let lastErr = null;
        for (let attempt = 0; ; attempt += 1) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          try {
            await removeWorktreeFn({
              cwd: mainRoot,
              root: mainRoot,
              wtPath,
              force: true,
              deleteBranch: true,
              allowedBranchPrefix: 'gui/',
              branchesToDelete: wtBranch ? [wtBranch] : null,
              timeoutMs: Math.max(500, remaining),
              killTreeOnTimeout: true,
            });
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            const retryable = isPathBusyError(err) || err?.code === 'WORKTREE_PATH_BUSY';
            if (!retryable || attempt >= WORKTREE_ROLLBACK_RETRY_DELAYS.length) break;
            const waitMs = Math.min(WORKTREE_ROLLBACK_RETRY_DELAYS[attempt], Math.max(0, deadline - Date.now()));
            if (waitMs <= 0) break;
            await sleep(waitMs);
          }
        }
        if (lastErr) {
          console.warn(
            `[fork-worktree] rollback step 4 exhausted path=${wtPath} branch=${wtBranch || ''} trustedRevoked=${tx.trustedRevoked} errCode=${String(lastErr?.code || lastErr?.name || 'ERR')}`,
          );
        }
      });
    } catch (e) {
      console.warn(
        `[fork-worktree] rollback step 4 lock/exec failed path=${tx.createdWorktree.path} branch=${tx.createdWorktree.branch || ''} trustedRevoked=${tx.trustedRevoked} errCode=${String(e?.code || e?.name || 'ERR')}`,
      );
    }
  }
}

function mapPhase1CreateError(err) {
  const reason = err?.reason;
  if (err?.code === 'ETIMEDOUT' || err?.killed) {
    return { status: 504, code: 'WORKSPACE_TIMEOUT', error: '创建独立工作树超时，请稍后重试' };
  }
  if (reason === 'target_exists' || err?.code === 'AUTO_WORKTREE_ALREADY_EXISTS') {
    return { status: 409, code: 'WORKTREE_ALREADY_EXISTS', error: '目标工作树目录已存在，请更换其他名称' };
  }
  if (reason === 'branch_in_use' || err?.code === 'WORKTREE_BRANCH_IN_USE') {
    return { status: 409, code: 'WORKTREE_BRANCH_IN_USE', error: '目标本地分支已被另一工作树检出，请更换其他名称' };
  }
  if (reason === 'branch_exists' || err?.code === 'WORKTREE_BRANCH_EXISTS') {
    return { status: 409, code: 'WORKTREE_BRANCH_EXISTS', error: '目标本地分支已存在，拒绝静默复用，请更换其他名称' };
  }
  if (reason === 'outside_home') {
    return { status: 403, code: 'FORBIDDEN_WORKSPACE', error: '工作树目标容器超出允许的工作区范围' };
  }
  if (reason === 'no_head') {
    return { status: 400, code: 'NO_GIT_HEAD', error: '源仓库尚无任何提交记录，请先创建至少一个提交' };
  }
  if (reason === 'invalid_name' || err?.code === 'INVALID_WORKTREE_NAME') {
    return { status: 400, code: 'INVALID_WORKTREE_NAME', error: '工作树名称不合法' };
  }
  if (reason === 'not_git_repo') {
    return { status: 400, code: 'NOT_GIT_REPO', error: '源会话目录不是 Git 仓库' };
  }
  return { status: 500, code: 'WORKTREE_CREATE_FAILED', error: '创建独立工作树失败，详情见服务端日志' };
}

async function resolveHomeKey() {
  const h = homedir();
  try {
    const r = await realpathNative(h);
    return trustKey(process.platform === 'win32' ? stripWin32LongPrefix(r) : r);
  } catch {
    return trustKey(h);
  }
}

async function buildNotTrustedResponse(pre, fallbackCwd) {
  const homeKey = await resolveHomeKey();
  const isAbnormalOrNoRoot = pre.kind === 'untrusted_abnormal' || !pre.candidateRoot;
  let dir;
  let root;
  let canTrustInPlace;
  let error = '此工作区未信任，需先确认信任后再使用。';

  if (isAbnormalOrNoRoot) {
    dir = pre.worktreeRoot || fallbackCwd;
    root = dir;
    canTrustInPlace = false;
  } else if (pre.kind === 'linked_worktree' && pre.rootTrusted === true && !pre.trusted) {
    dir = pre.worktreeRoot || fallbackCwd;
    root = dir;
    canTrustInPlace = false;
    error = '此外部工作树目录尚未直接信任，请先将其添加为工作区并完成信任，或切换到所属主仓库后再执行独立分支分叉。';
  } else if (pre.kind === 'non_worktree_git') {
    dir = pre.untrustedTarget === null ? null : (pre.untrustedTarget || pre.candidateRoot);
    root = dir;
    canTrustInPlace = false;
  } else {
    dir = pre.candidateRoot;
    root = pre.candidateRoot;
    canTrustInPlace = true;
  }

  const isHome = Boolean(dir && trustKey(dir) === homeKey);
  const rootIsHome = Boolean(!isHome && root && trustKey(root) === homeKey);
  return {
    ok: false,
    code: 'WORKSPACE_NOT_TRUSTED',
    error,
    trust: {
      directory: dir || null,
      root: root || dir || null,
      isHome,
      rootIsHome,
      nativeRequired: false,
      canTrustInPlace,
    },
  };
}

/**
 * r373: 两阶段 Worktree 分叉核心事务（抽离为可依赖注入的纯异步函数，便于白盒单测验证所有异常/断连/回滚/提交点路径）。
 */
export async function executeWorktreeForkTransaction({
  mainRoot,
  sourceHeadSha,
  wtName,
  realProjectsDir,
  realSrcDir,
  srcFile,
  sessionId,
  upToUuid,
  forkTitle,
  isClientGone,
  onCommit,
  deps = {},
}) {
  const {
    withRepoLockFn = withRepoWorktreeLock,
    createManagedWorktreeFn = createManagedWorktree,
    resolveTargetWorktreeProjectFn = resolveTargetWorktreeProject,
    runForkFn = runFork,
    recordTrustFn = recordTrustedManagedWorktree,
    revokeTrustFn = revokeTrustedManagedWorktree,
    removeWorktreeFn = removeManagedWorktree,
    copyTurnMetricsFn = copyTurnMetrics,
    unhideProjectInPrefsFn = async (hash) => {
      const mod = await import('./prefs.js');
      return mod.unhideProjectInPrefs(hash);
    },
    atomicWriteJsonFn = atomicWriteJson,
    rollbackBudgetMs = WORKTREE_ROLLBACK_BUDGET_MS,
  } = deps;

  const tx = {
    createdWorktree: null,
    targetCwd: null,
    realTargetDir: null,
    createdTargetDir: false,
    createdSidecar: false,
    forkTmpPath: null,
    createdJsonlPath: null,
    trustedRecorded: false,
    trustedRevoked: false,
    rolledBack: false,
  };
  let committed = false;

  const doRollback = () => rollbackWorktreeForkTransaction(tx, {
    mainRoot,
    revokeTrustFn,
    withRepoLockFn,
    removeWorktreeFn,
    budgetMs: rollbackBudgetMs,
  });

  // ── Phase 1（仓库串行锁内建树，不与 fork-native 队列嵌套）──
  let created;
  try {
    created = await withRepoLockFn(mainRoot, async () => {
      if (isClientGone()) {
        return { aborted: true };
      }
      const res = await createManagedWorktreeFn({
        cwd: mainRoot,
        root: mainRoot,
        name: wtName,
        base: sourceHeadSha,
        strictName: true,
        requireHead: true,
        disallowReuseBranch: true,
        timeoutMs: 30_000,
        killTreeOnTimeout: true,
      });
      tx.createdWorktree = res;
      return { aborted: false, created: res };
    });
  } catch (err) {
    console.warn(`[fork-worktree] phase1 create failed sid=${sessionId} reason=${err?.reason || err?.code || 'ERR'}`);
    const mapped = mapPhase1CreateError(err);
    return { status: mapped.status, body: { ok: false, code: mapped.code, error: mapped.error }, tx };
  }

  if (created?.aborted || isClientGone()) {
    await doRollback();
    return { aborted: true, tx };
  }
  const wt = created.created;
  const baseHead = isValidCommitSha(wt?.baseHead) ? wt.baseHead : sourceHeadSha;

  // ── Phase 2（仓库锁外，整段统一 try/catch + 唯一 committed 提交点）──
  try {
    if (isClientGone()) {
      await doRollback();
      return { aborted: true, tx };
    }

    // Step 1: 跨平台同源求 targetCwd 与 targetHash
    const { targetCwd, targetHash } = await resolveTargetWorktreeProjectFn(wt.path, realProjectsDir);
    tx.targetCwd = targetCwd;

    // Step 2: 严检 targetHash 单段边界与防软链目标目录
    if (!isValidProjectHashSegment(targetHash)) {
      throw Object.assign(new Error('invalid target project hash'), { code: 'FORK_WRITE_FAILED' });
    }
    const targetDirPath = join(realProjectsDir, targetHash);
    let existingDirSt = null;
    try {
      existingDirSt = await lstat(targetDirPath);
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
    }
    if (existingDirSt) {
      if (existingDirSt.isSymbolicLink() || !existingDirSt.isDirectory()) {
        throw Object.assign(new Error('target project path is symlink or non-directory'), { code: 'FORK_WRITE_FAILED' });
      }
    } else {
      await mkdir(targetDirPath, { mode: 0o700 });
      tx.createdTargetDir = true;
    }
    const afterDirSt = await lstat(targetDirPath);
    if (afterDirSt.isSymbolicLink() || !afterDirSt.isDirectory()) {
      throw Object.assign(new Error('target project dir verification failed'), { code: 'FORK_WRITE_FAILED' });
    }
    const realTargetDirRaw = await (process.platform === 'win32' ? realpathNative(targetDirPath) : realpath(targetDirPath));
    const realTargetDir = process.platform === 'win32' ? stripWin32LongPrefix(realTargetDirRaw) : realTargetDirRaw;
    if (!isStrictChildPath(realTargetDir, realProjectsDir)) {
      throw Object.assign(new Error('target project dir escaped projects root'), { code: 'FORK_WRITE_FAILED' });
    }
    tx.realTargetDir = realTargetDir;

    // Step 3: 若 .cgui-meta.json 不存在，先 lstat 拒悬空软链再原子写侧车
    const sidecarPath = join(realTargetDir, '.cgui-meta.json');
    let sidecarSt = null;
    try {
      sidecarSt = await lstat(sidecarPath);
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
    }
    if (sidecarSt) {
      if (sidecarSt.isSymbolicLink() || !sidecarSt.isFile()) {
        throw Object.assign(new Error('sidecar is symlink or non-file'), { code: 'FORK_WRITE_FAILED' });
      }
    } else {
      await atomicWriteJsonFn(sidecarPath, { cwd: targetCwd, addedAt: Date.now() }, { mode: 0o600 });
      tx.createdSidecar = true;
    }

    // Step 4: 子进程执行分叉并改写 cwd / gitBranch / 清理 relocated
    if (isClientGone()) {
      await doRollback();
      return { aborted: true, tx };
    }
    let result;
    try {
      result = await runForkFn({
        projectDir: realSrcDir,
        targetProjectDir: realTargetDir,
        srcFile,
        sessionId,
        upToUuid,
        title: forkTitle,
        rewriteCwd: targetCwd,
        rewriteGitBranch: wt.branch,
      });
    } catch (e) {
      result = { ok: false, code: 'FORK_SDK_ERROR', detail: e?.stack || e?.message || String(e), forkTmpPath: null };
    }
    tx.forkTmpPath = result?.forkTmpPath || null;
    tx.createdJsonlPath = result?.createdJsonlPath || null;

    if (!result?.ok) {
      await doRollback();
      if (isClientGone()) return { aborted: true, tx };
      if (result?.code === 'ANCHOR_NOT_FOUND') {
        return { status: 404, body: { error: 'upToUuid not found in session' }, tx };
      }
      return { forkFailure: result, tx };
    }

    if (isClientGone()) {
      await doRollback();
      return { aborted: true, tx };
    }

    // Step 5: 缩小信任暴露窗口 + 唯一 committed 提交点
    recordTrustFn(targetCwd, wt.root);
    if (wt.path && wt.path !== targetCwd) {
      recordTrustFn(wt.path, wt.root);
    }
    tx.trustedRecorded = true;

    if (isClientGone()) {
      await doRollback();
      return { aborted: true, tx };
    }

    committed = true;
    const responseBody = {
      newSessionId: result.newSessionId,
      projectHash: targetHash,
      projectPath: targetCwd,
      worktree: {
        path: targetCwd,
        branch: wt.branch,
        root: wt.root,
        baseHead,
      },
    };
    if (typeof onCommit === 'function') {
      onCommit(responseBody);
    }

    // 旁路尽力而为：提交后任何失败绝不回滚
    try {
      await copyTurnMetricsFn(sessionId, result.newSessionId);
    } catch (e) {
      console.warn(`[turn-metrics] 分叉拷贝测速旁路失败 code=${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    try {
      await unhideProjectInPrefsFn(targetHash);
    } catch (e) {
      console.warn(`[fork-worktree] unhideProjectInPrefs 旁路失败 code=${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }

    return { status: 200, body: responseBody, committed: true, tx };
  } catch (err) {
    if (!committed) {
      await doRollback();
    }
    if (committed || isClientGone()) {
      return { aborted: !committed, committed, tx };
    }
    console.warn(`[fork-worktree] phase2 failed sid=${sessionId} code=${String(err?.code || err?.name || 'ERR')}`);
    if (err?.code === 'WORKSPACE_TIMEOUT' || err?.status === 504) {
      return { status: 504, body: { ok: false, code: 'WORKSPACE_TIMEOUT', error: '解析工作树路径超时，请稍后重试' }, tx };
    }
    return { status: 500, body: { ok: false, code: 'FORK_WRITE_FAILED', error: '写入分叉记录时出错' }, tx };
  }
}

/**
 * Fork a session（r222 起由开发包 forkSession 完成，r373 扩展支持 mode:'worktree' 跨独立工作树分叉）。
 */
router.post('/fork', async (req, res) => {
  // 1. 公网受限双检（动态托管 standard/readonly-approve 已由中间件先拦 403 TUNNEL_SCOPE_RESTRICTED + no-store；
  //    静态外置隧道或独立挂载路由时由入口双检返 403 LOCAL_ONLY + no-store）。
  if (isTunnelRestrictedReq(req)) {
    res.setHeader('Cache-Control', 'no-store');
    recordAuditEvent({
      event: 'local_only_blocked',
      source: 'tunnel',
      req,
      detail: 'POST /api/fork',
    });
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机或局域网操作，公网受限访问已拦截',
    });
  }

  const body = req.body || {};
  const { sessionId, projectHash, upToUuid, title } = body;
  if (!sessionId || !projectHash) {
    return res.status(400).json({ error: 'sessionId and projectHash required' });
  }
  if (!SESSION_UUID_RE.test(String(sessionId))) {
    return res.status(400).json({ error: 'invalid sessionId' });
  }
  if (upToUuid != null && !SESSION_UUID_RE.test(String(upToUuid))) {
    return res.status(400).json({ error: 'invalid upToUuid' });
  }
  const phStr = String(projectHash);
  if (!isValidProjectHashSegment(phStr)) {
    return res.status(400).json({ error: 'invalid projectHash' });
  }

  // 校验新增 mode / worktree 参数（零新参时完全不影响既有错误顺序与文案）
  const paramCheck = validateForkWorktreeParams(body);
  if (!paramCheck.ok) {
    return res.status(paramCheck.status).json({
      ok: false,
      code: paramCheck.code,
      error: paramCheck.error,
    });
  }
  const { forkMode, wtName } = paramCheck;

  const realProjectsDir = await resolveProjectsDir();
  const dir = join(realProjectsDir, phStr);
  // Containment check — block '..' traversal and symlinks escaping the projects dir.
  const realDir = await (process.platform === 'win32' ? realpathNative(dir) : realpath(dir))
    .then((r) => (process.platform === 'win32' ? stripWin32LongPrefix(r) : r))
    .catch(() => null);
  if (!realDir || !isStrictChildPath(realDir, realProjectsDir)) {
    return res.status(400).json({ error: 'invalid projectHash' });
  }
  // 标题同改名接口：字符串或 null；只去首尾空白，不设长度上限，中间换行原样。
  if (title != null && typeof title !== 'string') {
    return res.status(400).json({ error: 'invalid title' });
  }

  const sid = String(sessionId);
  const src = join(realDir, `${sid}.jsonl`);
  let srcStat;
  try {
    srcStat = await lstat(src);
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return res.status(404).json({ error: 'session file not found' });
    return sendForkFailure(res, sid, { code: 'FORK_READ_FAILED', detail: e?.message });
  }
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    return sendForkFailure(res, sid, { code: 'FORK_READ_FAILED', detail: 'source is not a regular file' });
  }
  // 0 字节不起子进程：没有可分叉的消息（同一编号在别处另有一份时也绝不去分叉那一份）。
  if (srcStat.size === 0) return sendForkFailure(res, sid, { code: 'SESSION_EMPTY', detail: 'source file is empty' });

  // r217: 会话有有效的待生效回退点时不分叉
  let rewindPending;
  try {
    rewindPending = await liveRewindPointOf(sid, src);
  } catch (e) {
    return sendForkFailure(res, sid, { code: 'FORK_READ_FAILED', detail: e?.message });
  }
  if (rewindPending) {
    return res.status(409).json({ ok: false, code: REWIND_PENDING_CODE, error: REWIND_PENDING_ERROR });
  }

  const forkTitle = typeof title === 'string' && title.trim() ? title.trim() : undefined;

  // ── 原位分叉（100% 沿用既有路径，响应与错误体逐字不变）──
  if (forkMode === 'in-place') {
    let result;
    try {
      result = await runFork({ projectDir: realDir, srcFile: src, sessionId: sid, upToUuid: upToUuid ? String(upToUuid) : null, title: forkTitle });
    } catch (e) {
      result = { ok: false, code: 'FORK_SDK_ERROR', detail: e?.stack || e?.message || String(e) };
    }
    if (result?.ok) {
      try { await copyTurnMetrics(sid, result.newSessionId); } catch (e) {
        console.warn(`[turn-metrics] 分叉拷贝测速旁路失败 code=${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
      }
      return res.json({ newSessionId: result.newSessionId });
    }
    if (result?.code === 'ANCHOR_NOT_FOUND') return res.status(404).json({ error: 'upToUuid not found in session' });
    return sendForkFailure(res, sid, result);
  }

  // ── Worktree 独立分支分叉：前置无副作用校验 ──
  let sourceCwd = null;
  try {
    const head = await parseJsonl(src, { limit: 40, regularOnly: true });
    sourceCwd = cwdFromHead(head);
  } catch (e) {
    return sendForkFailure(res, sid, { code: 'FORK_READ_FAILED', detail: e?.message });
  }
  if (!sourceCwd) {
    sourceCwd = await readSidecarCwd(realDir);
  }
  if (typeof sourceCwd !== 'string' || !sourceCwd.trim()) {
    return res.status(400).json({
      ok: false,
      code: 'WORKTREE_SOURCE_CWD_UNKNOWN',
      error: '无法定位源会话的工作目录，无法创建独立分支工作树',
    });
  }

  // 共享路径门禁（不接受客户端传路径，仅校验服务端解析出的 sourceCwd）
  if (
    isUnsafeNetworkOrDevicePath(sourceCwd)
    || sourceCwd.split(/[\\/]+/).some((seg) => seg === '.' || seg === '..')
  ) {
    return res.status(400).json({ ok: false, code: 'INVALID_CWD', error: '源会话工作目录路径无效' });
  }
  let gatedSourceCwd = null;
  const gate = await checkWorkspacePath(sourceCwd, { requireCanonical: true, legacy: false, mustExist: false });
  if (gate.ok) {
    gatedSourceCwd = gate.lexical;
  } else if (gate.code === 'OUTSIDE') {
    const sibling = await allowManagedSiblingOutsideHome(sourceCwd, { mustExist: false });
    if (sibling?.ok) {
      gatedSourceCwd = sibling.lexical;
    } else {
      return res.status(403).json({ ok: false, code: 'FORBIDDEN_WORKSPACE', error: '源会话工作目录超出允许的工作区范围' });
    }
  } else if (gate.code === 'TIMEOUT') {
    return res.status(504).json({ ok: false, code: 'WORKSPACE_TIMEOUT', error: '解析工作区路径超时，请稍后重试' });
  } else if (gate.code === 'LINK_OUTSIDE') {
    return res.status(403).json({ ok: false, code: 'FORBIDDEN_WORKSPACE', error: '源会话工作目录经符号链接指向工作区外，已拒绝' });
  } else {
    return res.status(400).json({ ok: false, code: 'INVALID_CWD', error: '源会话工作目录路径无效' });
  }

  // 纯 FS 前置信任门禁（零未信任 git 派生）
  const pre = await resolveWorktreeTrustPrecheck(gatedSourceCwd, { allowMissingLeaf: true });
  if (pre.kind === 'not_git') {
    let existsDir = false;
    try {
      existsDir = (await stat(gatedSourceCwd)).isDirectory();
    } catch {}
    if (existsDir) {
      return res.status(400).json({ ok: false, code: 'NOT_GIT_REPO', error: '源会话工作目录不是 Git 仓库' });
    }
    return res.status(400).json({ ok: false, code: 'INVALID_CWD', error: '源会话工作目录不存在或已被移除' });
  }

  if (pre.kind === 'forbidden_workspace' || pre.forbiddenRoot === true) {
    if (pre.forbiddenCode === 'WORKSPACE_TIMEOUT') {
      return res.status(504).json({ ok: false, code: 'WORKSPACE_TIMEOUT', error: '解析所属主仓库路径超时，请稍后重试' });
    }
    return res.status(403).json({ ok: false, code: 'FORBIDDEN_WORKSPACE', error: '所属主仓库超出允许的工作区范围，已拒绝' });
  }

  if (pre.kind === 'untrusted_abnormal' || !pre.trusted || !pre.candidateRoot) {
    const body403 = await buildNotTrustedResponse(pre, gatedSourceCwd);
    return res.status(403).json(body403);
  }

  if (pre.kind === 'prunable_candidate') {
    let trees;
    try {
      trees = await listWorktrees(pre.candidateRoot, { timeoutMs: 2500, killTreeOnTimeout: true });
    } catch (e) {
      if (e?.code === 'ETIMEDOUT' || e?.killed) {
        return res.status(504).json({ ok: false, code: 'WORKSPACE_TIMEOUT', error: '查询工作树状态超时，请稍后重试' });
      }
      return res.status(500).json({ ok: false, code: 'WORKTREE_CREATE_FAILED', error: '查询源工作树状态失败' });
    }
    let matchedPrunable = false;
    for (const t of trees) {
      if (t.isMain || !t.prunable) continue;
      if (await isSameOrSubWorktreePath(gatedSourceCwd, t.path)) {
        matchedPrunable = true;
        break;
      }
    }
    if (matchedPrunable) {
      return res.status(409).json({
        ok: false,
        code: 'WORKTREE_PRUNABLE',
        error: '源工作树目录已被外部移除，无法基于该工作树创建独立分支，请先清理残留记录或切回主仓库',
      });
    }
    return res.status(400).json({ ok: false, code: 'INVALID_CWD', error: '源会话工作目录不存在或已被移除' });
  }

  const mainRoot = pre.candidateRoot;
  const sourceWtRoot = pre.worktreeRoot || gatedSourceCwd;

  // R1 安全-重要 1 双检：进入 Phase 1 建树前再次校验 mainRoot 处于允许工作区边界内（绝不回显越界路径）
  const mainRootGate = await checkWorkspacePath(mainRoot, { requireCanonical: true, legacy: false, mustExist: true });
  if (!mainRootGate.ok) {
    if (mainRootGate.code === 'TIMEOUT') {
      return res.status(504).json({ ok: false, code: 'WORKSPACE_TIMEOUT', error: '解析所属主仓库路径超时，请稍后重试' });
    }
    return res.status(403).json({ ok: false, code: 'FORBIDDEN_WORKSPACE', error: '所属主仓库超出允许的工作区范围，已拒绝' });
  }

  // 检查 $HOME 内主仓的兄弟工作树容器不越出 $HOME
  const homeDir = homedir();
  const realHomeDir = await realpathNative(homeDir)
    .then((r) => (process.platform === 'win32' ? stripWin32LongPrefix(r) : r))
    .catch(() => homeDir);
  const container = worktreeContainerFor(mainRoot);
  if (
    (isPathInside(mainRoot, homeDir) && !isPathInside(container, homeDir))
    || (isPathInside(mainRoot, realHomeDir) && !isPathInside(container, realHomeDir))
  ) {
    return res.status(403).json({
      ok: false,
      code: 'FORBIDDEN_WORKSPACE',
      error: '工作树目标容器超出允许的工作区范围',
    });
  }

  // 校验源工作树 HEAD（主仓与 linked_worktree 同口径，锚定源工作树当前 HEAD）
  let sourceHeadSha = null;
  try {
    const rev = await gitIn(sourceWtRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
      timeout: 2500,
      killTreeOnTimeout: true,
    });
    const sha = rev.stdout.trim();
    if (isValidCommitSha(sha)) sourceHeadSha = sha;
  } catch (e) {
    if (e?.code === 'ETIMEDOUT' || e?.killed) {
      return res.status(504).json({ ok: false, code: 'WORKSPACE_TIMEOUT', error: '读取源仓库提交记录超时，请稍后重试' });
    }
  }
  if (!sourceHeadSha) {
    return res.status(400).json({
      ok: false,
      code: 'NO_GIT_HEAD',
      error: '源仓库或源工作树尚无提交记录，请先创建至少一个提交',
    });
  }

  // ── 注册连接中断监听与唯一提交点隔离 ──
  let clientGone = false;
  let committed = false;
  const onResClose = () => {
    if (!res.writableEnded && !committed) clientGone = true;
  };
  res.on('close', onResClose);
  const isClientGone = () => clientGone
    || (!committed && (Boolean(res.closed && !res.writableEnded) || res.destroyed || Boolean(req.socket?.destroyed)));

  try {
    const outcome = await executeWorktreeForkTransaction({
      mainRoot,
      sourceHeadSha,
      wtName,
      realProjectsDir,
      realSrcDir: realDir,
      srcFile: src,
      sessionId: sid,
      upToUuid: upToUuid ? String(upToUuid) : null,
      forkTitle,
      isClientGone,
      onCommit: (payload) => {
        committed = true;
        res.json(payload);
      },
    });
    if (outcome.committed || outcome.aborted || res.headersSent) return undefined;
    if (outcome.forkFailure) {
      return sendForkFailure(res, sid, outcome.forkFailure);
    }
    return res.status(outcome.status || 500).json(outcome.body || {
      ok: false,
      code: 'FORK_WRITE_FAILED',
      error: '写入分叉记录时出错',
    });
  } finally {
    res.off('close', onResClose);
  }
});

export default router;
export { isRealUserQuestion }; // sessions.js 的回滚锚点校验在用
