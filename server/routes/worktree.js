import { Router } from 'express';
import { dirname, resolve as pathResolve } from 'path';
import { stat } from 'fs/promises';
import {
  checkWorkspacePath,
  realpathNative,
  resolveProjectDirName,
  stripWin32LongPrefix,
} from '../utils/safe-path.js';
import { revealInFileManager } from '../utils/reveal-path.js';
import { gitIn } from '../services/launch-gate.js';
import {
  isWorkspaceTrusted,
  notTrustedBody,
  recordTrustedManagedWorktree,
  revokeTrustedManagedWorktree,
} from '../services/workspace-trust.js';
import { isTunnelRestrictedReq } from '../services/local-only-gate.js';
import { getActiveChatProcesses, closePersistentForSession } from './chat.js';
import { isWorktreePathInActiveRun } from '../services/automations-runner.js';
import {
  allowManagedSiblingOutsideHome,
  findGitRoot,
  hasGitHead,
  normPath,
  sameWorktreePath,
  canonicalizePathWithMissingTail,
  isSameOrSubWorktreePath,
  isUnsafeNetworkOrDevicePath,
  resolveWorktreeTrustPrecheck,
  worktreeContainerFor,
  withRepoWorktreeLock,
  dirtyFiles,
  isValidBaseRef,
  listWorktrees,
  createManagedWorktree,
  removeManagedWorktree,
  mergeWorktreeIntoMain,
  buildMergeGuidance,
  gitIdentityEnv,
} from '../services/worktree-ops.js';

export { dirtyFiles, isValidBaseRef, mergeWorktreeIntoMain, allowManagedSiblingOutsideHome };

const router = Router();

const MAX_DIRTY_FILES_PREVIEW = 50;

// r243: 保留既有路由使用的路径门禁（r333/r373 复用 worktree-ops.js 的 allowManagedSiblingOutsideHome）
async function safe(p) {
  const g = await checkWorkspacePath(p, { requireCanonical: true, legacy: true, mustExist: false });
  if (g.ok) return g.lexical;
  if (g.code === 'OUTSIDE') {
    const sibling = await allowManagedSiblingOutsideHome(p, { mustExist: false });
    if (sibling?.ok) return sibling.lexical;
  }
  throw Object.assign(new Error(g.message), { status: g.status });
}

function hasRelativePathSegment(p) {
  return String(p).split(/[\\/]+/).some((seg) => seg === '.' || seg === '..');
}

async function checkWorktreeCwd(rawCwd, { mustExist = true, invalidCode = 'INVALID_CWD' } = {}) {
  if (typeof rawCwd !== 'string' || !rawCwd || isUnsafeNetworkOrDevicePath(rawCwd) || hasRelativePathSegment(rawCwd)) {
    return { ok: false, status: 400, code: invalidCode, error: '工作目录路径无效' };
  }
  const g = await checkWorkspacePath(rawCwd, { requireCanonical: true, legacy: false, mustExist });
  if (!g.ok) {
    if (g.code === 'OUTSIDE') {
      const sibling = await allowManagedSiblingOutsideHome(rawCwd, { mustExist });
      if (sibling?.ok) return sibling;
    }
    if (g.code === 'TIMEOUT') {
      return { ok: false, status: 504, code: 'WORKSPACE_TIMEOUT', error: g.message || '工作区路径解析超时' };
    }
    if (g.code === 'OUTSIDE' || g.code === 'LINK_OUTSIDE') {
      return { ok: false, status: 403, code: 'FORBIDDEN_WORKSPACE', error: g.message || '路径超出允许的工作区范围' };
    }
    return { ok: false, status: 400, code: invalidCode, error: g.message || '工作目录路径无效' };
  }
  return { ok: true, lexical: g.lexical, real: g.real };
}

async function checkWorktreeDeletePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || isUnsafeNetworkOrDevicePath(rawPath) || hasRelativePathSegment(rawPath)) {
    return { ok: false, status: 400, code: 'INVALID_PATH', error: '待清理的工作树路径无效' };
  }
  const g = await checkWorkspacePath(rawPath, { requireCanonical: true, legacy: false, mustExist: false });
  if (!g.ok) {
    if (g.code === 'OUTSIDE') {
      const sibling = await allowManagedSiblingOutsideHome(rawPath, { mustExist: false });
      if (sibling?.ok) return sibling;
    }
    if (g.code === 'TIMEOUT') {
      return { ok: false, status: 504, code: 'WORKSPACE_TIMEOUT', error: g.message || '工作树路径解析超时' };
    }
    if (g.code === 'OUTSIDE' || g.code === 'LINK_OUTSIDE') {
      return { ok: false, status: 403, code: 'FORBIDDEN_WORKSPACE', error: g.message || '待清理路径超出允许的工作区范围' };
    }
    return { ok: false, status: 400, code: 'INVALID_PATH', error: g.message || '待清理的工作树路径无效' };
  }
  return { ok: true, lexical: g.lexical, real: g.real };
}

function sendNotTrusted(res, directory) {
  return res.status(403).json(notTrustedBody(null, { directory }));
}

function isRunningChatProcess(p) {
  if (!p) return false;
  if (p.turnRunning === true) return true;
  return !p.finishedAt && !p.idle && p.exitCode === null;
}

async function hasActiveProcessInWorktree(wtPath) {
  const procs = getActiveChatProcesses();
  for (const p of procs) {
    if (!isRunningChatProcess(p) || !p.cwd) continue;
    if (await isSameOrSubWorktreePath(p.cwd, wtPath)) return true;
  }
  if (await isWorktreePathInActiveRun(wtPath)) return true;
  return false;
}

async function closeIdlePersistentProcessesInWorktree(wtPath) {
  const procs = getActiveChatProcesses();
  for (const p of procs) {
    if (!p || !p.idle || !p.cwd || !p.sessionId) continue;
    try {
      if (await isSameOrSubWorktreePath(p.cwd, wtPath)) {
        closePersistentForSession(p.sessionId);
      }
    } catch { /* 忽略清理闲置保活进程异常 */ }
  }
}

function mapCreateError(err) {
  const reason = err?.reason;
  if (err?.code === 'INVALID_WORKTREE_NAME' || reason === 'invalid_name') {
    return { status: 400, code: 'INVALID_WORKTREE_NAME', error: err.message || '工作树名称不合法' };
  }
  if (reason === 'not_git_repo') {
    return { status: 400, code: 'NOT_GIT_REPO', error: '当前目录不是 Git 仓库' };
  }
  if (reason === 'no_head') {
    return { status: 400, code: 'NO_GIT_HEAD', error: '当前 Git 仓库尚无任何提交记录，请先创建首次提交' };
  }
  if (reason === 'invalid_base') {
    return { status: 400, code: 'INVALID_BASE_REF', error: err.message || '基线分支或提交引用格式非法' };
  }
  if (reason === 'base_not_found') {
    return { status: 400, code: 'BASE_REF_NOT_FOUND', error: err.message || '未找到指定的基线分支或提交' };
  }
  if (reason === 'target_exists' || err?.code === 'AUTO_WORKTREE_ALREADY_EXISTS') {
    return { status: 409, code: 'WORKTREE_ALREADY_EXISTS', error: err.message || '目标工作树目录已存在' };
  }
  if (reason === 'branch_in_use' || err?.code === 'WORKTREE_BRANCH_IN_USE') {
    return { status: 409, code: 'WORKTREE_BRANCH_IN_USE', error: err.message || '目标分支已被另一工作树检出' };
  }
  return {
    status: err?.status || 500,
    code: err?.code || 'WORKTREE_CREATE_FAILED',
    error: err?.message || '创建工作树失败',
  };
}

/** 校验 query/body 里的 path 是本仓 `git worktree list` 登记的树。 */
async function requireWorktree(req, res, { needTrust = false } = {}) {
  const src = req.method === 'GET' ? req.query : (req.body || {});
  const cwd = await safe(String(src.cwd || ''));
  const wtPath = await safe(String(src.path || ''));
  let pre = null;
  if (needTrust) {
    pre = await resolveWorktreeTrustPrecheck(cwd);
    if (!pre.isGitRepo) {
      res.status(400).json({ code: 'NOT_GIT_REPO', error: '当前目录不是 Git 仓库' });
      return null;
    }
    if (!pre.trusted) {
      sendNotTrusted(res, cwd);
      return null;
    }
  }
  const root = pre?.candidateRoot || await findGitRoot(cwd);
  if (!root) { res.status(400).json({ code: 'NOT_GIT_REPO', error: 'not inside a git repo' }); return null; }
  const trees = await listWorktrees(root, { timeoutMs: 10000 });
  const canonTarget = await canonicalizePathWithMissingTail(wtPath);
  let hit = null;
  for (const t of trees) {
    const canonT = await canonicalizePathWithMissingTail(t.path);
    if ((canonTarget && canonT && canonTarget === canonT) || await sameWorktreePath(t.path, wtPath)) {
      hit = t;
      break;
    }
  }
  if (!hit) { res.status(400).json({ code: 'NOT_REPO_WORKTREE', error: 'path is not a worktree of this repo' }); return null; }
  return { root, wtPath: hit.path };
}

/** POST /api/worktree { cwd, name?, base? } → 创建受管独立 Worktree（统一纯 FS 前置信任、防套娃、严格命名校验） */
router.post('/worktree', async (req, res) => {
  try {
    const cwdCheck = await checkWorktreeCwd(req.body?.cwd, { mustExist: true });
    if (!cwdCheck.ok) {
      return res.status(cwdCheck.status).json({ code: cwdCheck.code, error: cwdCheck.error });
    }
    const cwd = cwdCheck.lexical;

    // 统一纯 FS 前置信任门禁（零未信任 git 派生）
    const pre = await resolveWorktreeTrustPrecheck(cwd, { allowMissingLeaf: false });
    if (pre.kind === 'not_git') {
      return res.status(400).json({ code: 'NOT_GIT_REPO', error: '当前目录不是 Git 仓库' });
    }
    if (pre.kind === 'forbidden_workspace' || pre.forbiddenRoot === true) {
      if (pre.forbiddenCode === 'WORKSPACE_TIMEOUT') {
        return res.status(504).json({ ok: false, code: 'WORKSPACE_TIMEOUT', error: '解析所属主仓库路径超时，请稍后重试' });
      }
      return res.status(403).json({ ok: false, code: 'FORBIDDEN_WORKSPACE', error: '所属主仓库超出允许的工作区范围，已拒绝' });
    }
    if (!pre.trusted || !pre.candidateRoot) {
      return sendNotTrusted(res, cwd);
    }

    // 防套娃：linked_worktree 归拢至主仓 candidateRoot，在主仓旁受管容器建平级兄弟树（按主仓串行锁隔离并发）
    const mainRoot = pre.candidateRoot;
    const created = await withRepoWorktreeLock(mainRoot, () => createManagedWorktree({
      cwd: mainRoot,
      root: mainRoot,
      name: req.body?.name,
      base: req.body?.base ?? null,
      strictName: true,
      requireHead: true,
    }));
    // 刚在已信任主仓旁建出的受管 Worktree 登记到内存托管映射表，供紧随其后的首条消息与状态查询无缝承接主仓信任
    recordTrustedManagedWorktree(created.path, created.root);

    return res.json({
      ok: true,
      path: created.path,
      branch: created.branch,
      root: created.root,
      reusedBranch: created.reusedBranch,
      base: created.base,
      baseHead: created.baseHead,
      projectHash: created.projectHash,
    });
  } catch (err) {
    const mapped = mapCreateError(err);
    return res.status(mapped.status).json({ code: mapped.code, error: mapped.error });
  }
});

/** GET /api/worktree/session-summary?cwd=<path>[&forFork=1] → 会话级 Worktree 状态与分叉前置探测（纯只读、零未信任 git 派生） */
router.get('/worktree/session-summary', async (req, res) => {
  try {
    // r373: 公网受限前置短路（位于 checkWorktreeCwd 与单值精确校验之前，防重复参数 ?forFork=1&forFork=1 绕过与路径探测泄露）
    const rawForFork = req.query?.forFork;
    const hasForForkIntent = rawForFork === '1'
      || (Array.isArray(rawForFork) && rawForFork.includes('1'));
    if (hasForForkIntent && isTunnelRestrictedReq(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        ok: true,
        isGitRepo: false,
        isWorktree: false,
        canForkWorktree: false,
        forkWorktreeDisabledReason: 'restricted',
        hasHead: null,
        dirtyFileCount: null,
      });
    }
    const isForFork = rawForFork === '1';

    const rawCwd = typeof req.query?.cwd === 'string' ? req.query.cwd : '';
    const cwdCheck = await checkWorktreeCwd(rawCwd, { mustExist: false });
    if (!cwdCheck.ok) {
      return res.status(cwdCheck.status).json({ code: cwdCheck.code, error: cwdCheck.error });
    }
    const cwd = cwdCheck.lexical;

    // 统一纯 FS 前置信任门禁（零未信任 git 派生）
    const pre = await resolveWorktreeTrustPrecheck(cwd, { allowMissingLeaf: true });
    if (pre.kind === 'not_git') {
      return res.json({
        ok: true,
        isGitRepo: false,
        isWorktree: false,
        ...(isForFork
          ? {
            canForkWorktree: false,
            forkWorktreeDisabledReason: 'not_git',
            hasHead: null,
            dirtyFileCount: null,
          }
          : {}),
      });
    }
    if (pre.kind === 'forbidden_workspace' || pre.forbiddenRoot === true) {
      return res.json({
        ok: true,
        isGitRepo: true,
        isWorktree: pre.isWorktree,
        trusted: false,
        isManaged: false,
        prunable: false,
        root: null,
        worktreePath: null,
        branch: null,
        ...(isForFork
          ? {
            canForkWorktree: false,
            forkWorktreeDisabledReason: 'untrusted',
            hasHead: null,
            dirtyFileCount: null,
            untrustedTarget: null,
            canTrustInPlace: false,
          }
          : {}),
      });
    }
    if (pre.kind === 'untrusted_abnormal') {
      return res.json({
        ok: true,
        isGitRepo: true,
        isWorktree: pre.isWorktree,
        trusted: false,
        isManaged: false,
        prunable: false,
        root: null,
        worktreePath: pre.worktreeRoot || cwd,
        branch: null,
        ...(isForFork
          ? {
            canForkWorktree: false,
            forkWorktreeDisabledReason: 'untrusted',
            hasHead: null,
            dirtyFileCount: null,
            untrustedTarget: pre.untrustedTarget || pre.worktreeRoot || cwd,
            canTrustInPlace: false,
          }
          : {}),
      });
    }
    if (!pre.trusted || !pre.candidateRoot) {
      const resolvedUntrustedTarget = pre.untrustedTarget === null
        ? null
        : (pre.untrustedTarget || pre.candidateRoot || pre.worktreeRoot || cwd);
      const forkUntrustedExtra = isForFork
        ? {
          canForkWorktree: false,
          forkWorktreeDisabledReason: 'untrusted',
          hasHead: null,
          dirtyFileCount: null,
          untrustedTarget: resolvedUntrustedTarget,
          canTrustInPlace: Boolean(pre.canTrustInPlace),
        }
        : {};
      if (pre.kind === 'linked_worktree' || pre.kind === 'prunable_candidate') {
        return res.json({
          ok: true,
          isGitRepo: true,
          isWorktree: true,
          trusted: false,
          isManaged: false,
          prunable: false,
          root: null,
          worktreePath: pre.worktreeRoot || cwd,
          branch: null,
          ...forkUntrustedExtra,
        });
      }
      return res.json({
        ok: true,
        isGitRepo: true,
        isWorktree: false,
        trusted: false,
        root: null,
        branch: null,
        ...forkUntrustedExtra,
      });
    }

    const root = pre.candidateRoot;
    const probeTimeoutMs = isForFork ? 2500 : 10000;

    // 主工作树或 Submodule / 非 Worktree 仓库（R1 Judge-建议 1：并行探测使最坏耗时收敛在 <=2500ms）
    if (pre.kind === 'main_repo' || pre.kind === 'non_worktree_git') {
      const sourceWtRoot = pre.worktreeRoot || root;
      if (isForFork) {
        const [branch, hasHeadVal, dirtyRaw] = await Promise.all([
          gitIn(sourceWtRoot, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 2500, killTreeOnTimeout: true })
            .then((sym) => sym.stdout.trim() || null)
            .catch(() => null),
          hasGitHead(sourceWtRoot, { timeoutMs: 2500, killTreeOnTimeout: true }),
          dirtyFiles(sourceWtRoot, { timeoutMs: 2500, killTreeOnTimeout: true }).catch(() => null),
        ]);
        const dirtyCountVal = hasHeadVal && Array.isArray(dirtyRaw)
          ? dirtyRaw.filter((f) => f && f.origin !== true).length
          : null;
        return res.json({
          ok: true,
          isGitRepo: true,
          isWorktree: false,
          trusted: true,
          root,
          branch,
          canForkWorktree: hasHeadVal,
          forkWorktreeDisabledReason: hasHeadVal ? null : 'no_head',
          hasHead: hasHeadVal,
          dirtyFileCount: dirtyCountVal,
        });
      }
      let branch = null;
      try {
        const sym = await gitIn(sourceWtRoot, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 4000 });
        branch = sym.stdout.trim() || null;
      } catch {
        branch = null;
      }
      return res.json({
        ok: true,
        isGitRepo: true,
        isWorktree: false,
        trusted: true,
        root,
        branch,
      });
    }

    // 独立 Worktree 或 prunable 候选：查询主仓登记清单
    const trees = await listWorktrees(root, { timeoutMs: probeTimeoutMs, killTreeOnTimeout: isForFork });
    const mainEntry = trees.find((t) => t.isMain) || null;
    const mainBranch = mainEntry?.branch || null;

    if (pre.kind === 'prunable_candidate') {
      let hit = null;
      for (const t of trees) {
        if (t.isMain || !t.prunable) continue;
        if (await isSameOrSubWorktreePath(cwd, t.path)) {
          hit = t;
          break;
        }
      }
      if (!hit) {
        return res.json({
          ok: true,
          isGitRepo: false,
          isWorktree: false,
          ...(isForFork
            ? {
              canForkWorktree: false,
              forkWorktreeDisabledReason: 'not_git',
              hasHead: null,
              dirtyFileCount: null,
            }
            : {}),
        });
      }
      const container = worktreeContainerFor(root);
      const canonHit = await canonicalizePathWithMissingTail(hit.path);
      const isManaged = Boolean(
        canonHit
        && normPath(dirname(canonHit)) === normPath(container)
        && typeof hit.branch === 'string'
        && hit.branch.startsWith('gui/'),
      );
      return res.json({
        ok: true,
        isGitRepo: true,
        isWorktree: true,
        trusted: true,
        isManaged,
        prunable: true,
        root,
        worktreePath: hit.path,
        branch: hit.branch || null,
        headSha: hit.head || null,
        mainBranch,
        mainDirtyCount: 0,
        dirtyFileCount: isForFork ? null : 0,
        dirtyFiles: [],
        aheadCount: 0,
        behindCount: 0,
        hasActiveProcess: false,
        mergeGuidance: buildMergeGuidance({ prunable: true }),
        ...(isForFork
          ? {
            canForkWorktree: false,
            forkWorktreeDisabledReason: 'prunable',
            hasHead: null,
          }
          : {}),
      });
    }

    // 活跃 linked_worktree：用预检定位的 worktreeRoot 精确匹配 listWorktrees 条目（支持 cwd 在子目录内）
    const matchKey = pre.worktreeRoot || cwd;
    let hit = null;
    for (const t of trees) {
      if (t.isMain) continue;
      if (await sameWorktreePath(t.path, matchKey)) {
        hit = t;
        break;
      }
    }
    if (!hit) {
      if (isForFork) {
        const [branch, hasHeadVal, dirtyRaw] = await Promise.all([
          gitIn(root, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 2500, killTreeOnTimeout: true })
            .then((sym) => sym.stdout.trim() || null)
            .catch(() => null),
          hasGitHead(root, { timeoutMs: 2500, killTreeOnTimeout: true }),
          dirtyFiles(root, { timeoutMs: 2500, killTreeOnTimeout: true }).catch(() => null),
        ]);
        const dirtyCountVal = hasHeadVal && Array.isArray(dirtyRaw)
          ? dirtyRaw.filter((f) => f && f.origin !== true).length
          : null;
        return res.json({
          ok: true,
          isGitRepo: true,
          isWorktree: false,
          trusted: true,
          root,
          branch,
          canForkWorktree: hasHeadVal,
          forkWorktreeDisabledReason: hasHeadVal ? null : 'no_head',
          hasHead: hasHeadVal,
          dirtyFileCount: dirtyCountVal,
        });
      }
      let branch = null;
      try {
        const sym = await gitIn(root, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 4000 });
        branch = sym.stdout.trim() || null;
      } catch {}
      return res.json({
        ok: true,
        isGitRepo: true,
        isWorktree: false,
        trusted: true,
        root,
        branch,
      });
    }

    const branch = hit.branch || null;
    const isManaged = Boolean(
      pre.inManagedContainer
      && pre.bidirectionalVerified
      && typeof branch === 'string'
      && branch.startsWith('gui/'),
    );

    const [wtDirtyRaw, mainDirtyRaw, hasActiveProcess, hasHeadVal] = await Promise.all([
      dirtyFiles(hit.path, { timeoutMs: probeTimeoutMs, killTreeOnTimeout: isForFork }).catch(() => (isForFork ? null : [])),
      dirtyFiles(root, { timeoutMs: probeTimeoutMs, killTreeOnTimeout: isForFork }).catch(() => []),
      hasActiveProcessInWorktree(hit.path),
      isForFork ? hasGitHead(hit.path, { timeoutMs: 2500, killTreeOnTimeout: true }) : Promise.resolve(null),
    ]);

    const wtDirtyFiltered = Array.isArray(wtDirtyRaw) ? wtDirtyRaw.filter((f) => f && f.origin !== true) : null;
    const mainDirtyFiltered = mainDirtyRaw.filter((f) => f && f.origin !== true);
    const dirtyFileCount = (isForFork && !hasHeadVal)
      ? null
      : (wtDirtyFiltered === null ? null : wtDirtyFiltered.length);
    const dirtyFilesPreview = (wtDirtyFiltered || [])
      .slice(0, MAX_DIRTY_FILES_PREVIEW)
      .map((f) => ({ file: f.file, status: f.status }));
    const mainDirtyCount = mainDirtyFiltered.length;

    let aheadCount = null;
    let behindCount = null;
    if (branch && mainBranch) {
      try {
        const [aOut, bOut] = await Promise.all([
          gitIn(hit.path, ['rev-list', '--count', `refs/heads/${mainBranch}..HEAD`], { timeout: isForFork ? 2500 : 4000, killTreeOnTimeout: isForFork }),
          gitIn(hit.path, ['rev-list', '--count', `HEAD..refs/heads/${mainBranch}`], { timeout: isForFork ? 2500 : 4000, killTreeOnTimeout: isForFork }),
        ]);
        aheadCount = Number.parseInt(aOut.stdout.trim(), 10) || 0;
        behindCount = Number.parseInt(bOut.stdout.trim(), 10) || 0;
      } catch {
        aheadCount = 0;
        behindCount = 0;
      }
    }

    const mergeGuidance = buildMergeGuidance({
      prunable: false,
      hasActiveProcess,
      root,
      worktreePath: hit.path,
      branch,
      mainBranch,
      mainDirtyCount,
      dirtyFileCount: dirtyFileCount ?? 0,
      aheadCount,
      behindCount,
    });

    return res.json({
      ok: true,
      isGitRepo: true,
      isWorktree: true,
      trusted: true,
      isManaged,
      prunable: false,
      root,
      worktreePath: hit.path,
      branch,
      headSha: hit.head || null,
      mainBranch,
      mainDirtyCount,
      dirtyFileCount,
      dirtyFiles: dirtyFilesPreview,
      aheadCount,
      behindCount,
      hasActiveProcess,
      mergeGuidance,
      ...(isForFork
        ? {
          canForkWorktree: Boolean(hasHeadVal),
          forkWorktreeDisabledReason: hasHeadVal ? null : 'no_head',
          hasHead: Boolean(hasHeadVal),
        }
        : {}),
    });
  } catch (err) {
    return res.status(err?.status || 500).json({
      code: err?.code || 'WORKTREE_SUMMARY_ERROR',
      error: '读取工作树状态失败',
    });
  }
});

/** GET /api/worktree?cwd=... → list worktrees + last commit + dirty file count */
router.get('/worktree', async (req, res) => {
  try {
    const cwd = await safe(String(req.query.cwd || ''));
    const trusted = await isWorkspaceTrusted(cwd);
    const root = await findGitRoot(cwd);
    if (!root) return res.status(400).json({ error: 'not inside a git repo' });
    const trees = await listWorktrees(root, { timeoutMs: 10000 });
    const mainBranch = trees.find((t) => t.isMain)?.branch || null;

    for (const t of trees) {
      t.projectHash = (await resolveProjectDirName(t.path)).name;
      if (!trusted) continue;
      await isWorkspaceTrusted(t.path);
      try {
        const log = await gitIn(t.path, ['log', '-1', '--no-show-signature', '--format=%H%x09%ct%x09%s'], { timeout: 4000 });
        const [sha, ts, ...rest] = log.stdout.trim().split('\t');
        t.lastCommit = { sha, ts: Number(ts) * 1000, subject: rest.join('\t') };
      } catch {}
      try {
        const status = await gitIn(t.path, ['status', '--porcelain'], { timeout: 4000 });
        t.dirtyFileCount = status.stdout.trim().split('\n').filter(Boolean).length;
      } catch { t.dirtyFileCount = 0; }
      try {
        let out = null, base = null, baseRef = null;
        try {
          out = await gitIn(t.path, ['rev-list', '--count', '@{u}..HEAD'], { timeout: 4000 });
          base = 'upstream'; baseRef = '@{u}';
        } catch {
          if (!t.isMain && mainBranch && t.branch !== mainBranch) {
            out = await gitIn(t.path, ['rev-list', '--count', `refs/heads/${mainBranch}..HEAD`], { timeout: 4000 });
            base = mainBranch; baseRef = `refs/heads/${mainBranch}`;
          }
        }
        if (out) { t.aheadCount = parseInt(out.stdout.trim(), 10) || 0; t.aheadBase = base; }
        if (out && !t.isMain) {
          try {
            const behind = await gitIn(t.path, ['rev-list', '--count', `HEAD..${baseRef}`], { timeout: 4000 });
            t.behindCount = parseInt(behind.stdout.trim(), 10) || 0;
          } catch {}
        }
      } catch {}
    }

    let branches;
    try {
      const br = await gitIn(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], { timeout: 4000 });
      branches = br.stdout.split('\n').map((s) => s.trim()).filter(isValidBaseRef);
    } catch {}

    res.json({ root, trees, branches, trusted });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** GET /api/worktree/commits?cwd=&path= → 相对基准领先的 commit 列表 */
router.get('/worktree/commits', async (req, res) => {
  try {
    const ctx = await requireWorktree(req, res, { needTrust: true }); // r249a:未信任回 403,判定在任何 git 调用之前
    if (!ctx) return;
    const { root, wtPath } = ctx;
    let range = null, base = null;
    try {
      await gitIn(wtPath, ['rev-parse', '--verify', '--quiet', '@{u}'], { timeout: 4000 });
      range = '@{u}..HEAD'; base = 'upstream';
    } catch {
      if (normPath(wtPath) !== normPath(root)) {
        try {
          const r = await gitIn(root, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 4000 });
          const mainBranch = r.stdout.trim();
          if (mainBranch) { range = `refs/heads/${mainBranch}..HEAD`; base = mainBranch; }
        } catch {}
      }
    }
    const args = ['log', '--no-show-signature', '--format=%H%x09%ct%x09%s'];
    if (range) args.push(range, '-n', '50');
    else args.push('-n', '20');
    const out = await gitIn(wtPath, args, { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
    const commits = out.stdout.split('\n').filter(Boolean).map((l) => {
      const [sha, ts, ...rest] = l.split('\t');
      return { sha, ts: Number(ts) * 1000, subject: rest.join('\t') };
    });
    res.json({ base, commits });
  } catch (err) {
    res.status(500).json({ error: err.stderr || err.message });
  }
});

/** GET /api/worktree/dirty?cwd=&path= → 脏文件清单(勾选提交的候选;不含 gitignored) */
router.get('/worktree/dirty', async (req, res) => {
  try {
    const ctx = await requireWorktree(req, res, { needTrust: true });
    if (!ctx) return;
    res.json({ files: await dirtyFiles(ctx.wtPath) });
  } catch (err) {
    res.status(500).json({ error: err.stderr || err.message });
  }
});

/** POST /api/worktree/commit  { cwd, path, files[], message } → 勾选的脏文件提交 */
router.post('/worktree/commit', async (req, res) => {
  try {
    const ctx = await requireWorktree(req, res, { needTrust: true });
    if (!ctx) return;
    const { wtPath } = ctx;
    const message = String(req.body?.message || '').trim();
    if (!message) return res.status(400).json({ error: 'commit message required' });
    const files = req.body?.files;
    if (!Array.isArray(files) || files.length === 0 || !files.every((f) => typeof f === 'string' && f)) {
      return res.status(400).json({ error: 'files must be a non-empty string array' });
    }
    const dirtyList = await dirtyFiles(wtPath);
    const dirty = new Set(dirtyList.map((f) => f.file));
    for (const f of files) {
      if (!dirty.has(f)) return res.status(400).json({ error: `file not in dirty list: ${f}` });
    }
    const origins = new Set(dirtyList.filter((f) => f.origin).map((f) => f.file));
    const addFiles = files.filter((f) => !origins.has(f));
    if (addFiles.length) await gitIn(wtPath, ['add', '-A', '--', ...addFiles], { timeout: 15000 });
    await gitIn(wtPath, ['commit', '-m', message, '--', ...files], {
      timeout: 30000,
      env: gitIdentityEnv(),
    });
    const rev = await gitIn(wtPath, ['rev-parse', 'HEAD'], { timeout: 4000 });
    res.json({ ok: true, sha: rev.stdout.trim(), committed: files.length });
  } catch (err) {
    res.status(500).json({ error: err.stderr || err.message });
  }
});

/** POST /api/worktree/merge  { cwd, path } → 把该树分支 merge 进主树当前分支 */
router.post('/worktree/merge', async (req, res) => {
  try {
    const ctx = await requireWorktree(req, res, { needTrust: true });
    if (!ctx) return;
    const { root, wtPath } = ctx;
    if (await sameWorktreePath(wtPath, root)) {
      return res.status(400).json({ error: '不能对主工作树自身执行合并' });
    }
    const result = await mergeWorktreeIntoMain(root, wtPath);
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.stderr || err.message });
  }
});

/** POST /api/worktree/reveal  { cwd, path } → 在系统文件管理器中显示该树目录 */
router.post('/worktree/reveal', async (req, res) => {
  try {
    const ctx = await requireWorktree(req, res);
    if (!ctx) return;
    const target = pathResolve(ctx.wtPath);
    let isDir = false;
    try { isDir = (await stat(target)).isDirectory(); } catch {}
    if (!isDir) return res.status(400).json({ error: 'worktree path is not a directory' });
    await revealInFileManager(target, { isDir: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.stderr || err.message });
  }
});

/** DELETE /api/worktree { cwd, path, force?, deleteBranch? } → 安全清理 Worktree */
router.delete('/worktree', async (req, res) => {
  try {
    const cwdCheck = await checkWorktreeCwd(req.body?.cwd, { mustExist: true });
    if (!cwdCheck.ok) {
      return res.status(cwdCheck.status).json({ code: cwdCheck.code, error: cwdCheck.error });
    }
    const pathCheck = await checkWorktreeDeletePath(req.body?.path);
    if (!pathCheck.ok) {
      return res.status(pathCheck.status).json({ code: pathCheck.code, error: pathCheck.error });
    }
    const cwd = cwdCheck.lexical;
    const rawTargetPath = pathCheck.lexical;

    // 统一纯 FS 前置信任门禁（零未信任 git 派生）
    const pre = await resolveWorktreeTrustPrecheck(cwd, { allowMissingLeaf: false });
    if (pre.kind === 'not_git') {
      return res.status(400).json({ code: 'NOT_GIT_REPO', error: '当前目录不是 Git 仓库' });
    }
    if (pre.kind === 'forbidden_workspace' || pre.forbiddenRoot === true) {
      if (pre.forbiddenCode === 'WORKSPACE_TIMEOUT') {
        return res.status(504).json({ ok: false, code: 'WORKSPACE_TIMEOUT', error: '解析所属主仓库路径超时，请稍后重试' });
      }
      return res.status(403).json({ ok: false, code: 'FORBIDDEN_WORKSPACE', error: '所属主仓库超出允许的工作区范围，已拒绝' });
    }
    if (!pre.trusted || !pre.candidateRoot) {
      return sendNotTrusted(res, cwd);
    }

    const root = pre.candidateRoot;
    const result = await withRepoWorktreeLock(root, async () => {
      const trees = await listWorktrees(root, { timeoutMs: 10000 });
      const mainEntry = trees.find((t) => t.isMain) || null;
      const mainBranch = mainEntry?.branch || null;

      // 请求 path 与 listed.path 双方经 canonicalizePathWithMissingTail 规范化匹配，后续全程仅使用受控 listed.path
      const canonReqPath = await canonicalizePathWithMissingTail(rawTargetPath);
      let listed = null;
      for (const t of trees) {
        const canonListed = await canonicalizePathWithMissingTail(t.path);
        if (canonReqPath && canonListed && canonReqPath === canonListed) {
          listed = t;
          break;
        }
      }
      if (!listed) {
        return { status: 400, body: { code: 'NOT_REPO_WORKTREE', error: '目标路径不在当前仓库已登记的工作树列表中' } };
      }
      if (listed.isMain) {
        return { status: 400, body: { code: 'CANNOT_REMOVE_MAIN', error: '禁止清理主工作树目录' } };
      }

      // 活跃进程与自动化占用拦截（按目录边界覆子目录，防误伤兄弟目录）
      if (!listed.prunable) {
        const inUse = await hasActiveProcessInWorktree(listed.path);
        if (inUse) {
          return {
            status: 409,
            body: {
              code: 'WORKTREE_IN_USE',
              error: '该工作树（或其子目录）仍有活跃会话或自动化任务正在运行，请先停止后再清理',
            },
          };
        }
      }

      // 脏树拦截（force !== true）
      const force = req.body?.force === true;
      if (!listed.prunable && !force) {
        const rawDirty = await dirtyFiles(listed.path, { timeoutMs: 10000 });
        const dirtyCount = rawDirty.filter((f) => f && f.origin !== true).length;
        if (dirtyCount > 0) {
          return {
            status: 409,
            body: {
              code: 'WORKTREE_DIRTY',
              dirtyFileCount: dirtyCount,
              error: `该工作树存在 ${dirtyCount} 个未提交改动，确认丢弃后方可强制清理`,
            },
          };
        }
      }

      // 释放该目录上可能存在的已闲置保活子进程句柄（非运行态），防止 Windows 句柄占用
      if (!listed.prunable) {
        await closeIdlePersistentProcessesInWorktree(listed.path);
      }

      // R1 安全-建议 3：删目录前先解析 realWtPath 并立即撤销托管信任（防删后 ENOENT 漏清 realpath 键），删后再幂等清理
      let realWtPath = listed.path;
      try {
        const resolved = await realpathNative(listed.path);
        realWtPath = process.platform === 'win32' ? stripWin32LongPrefix(resolved) : resolved;
      } catch {}
      revokeTrustedManagedWorktree(realWtPath, { mainRootReal: root });
      if (listed.path !== realWtPath) {
        revokeTrustedManagedWorktree(listed.path, { mainRootReal: root });
      }

      const out = await removeManagedWorktree({
        cwd: root,
        root,
        wtPath: listed.path,
        listedEntry: listed,
        mainBranch,
        force,
        deleteBranch: req.body?.deleteBranch === true,
      });
      revokeTrustedManagedWorktree(realWtPath, { mainRootReal: root });
      if (listed.path !== realWtPath) {
        revokeTrustedManagedWorktree(listed.path, { mainRootReal: root });
      }
      return { status: 200, body: out };
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    return res.status(err?.status || 500).json({
      code: err?.code || 'WORKTREE_DELETE_FAILED',
      error: err?.message || '清理工作树失败',
    });
  }
});

export default router;
