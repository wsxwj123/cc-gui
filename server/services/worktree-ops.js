// r300: 共享 Git Worktree 服务层（从 routes/worktree.js 抽取，供 worktree 路由与自动化引擎共同复用）。
// 全部仓库命令经 services/launch-gate.js 的 gitIn 执行，参数统一使用 '--' 隔断，严禁拼接 shell。
import path, { join, dirname, basename, resolve as pathResolve } from 'node:path';
import { mkdir, stat, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isPathInside, resolveProjectDirName } from '../utils/safe-path.js';
import { gitIn } from './launch-gate.js';

export const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * 统一路径归一，用于跨平台（含 Windows 盘符大小写、正反斜杠与尾斜杠）路径比较。
 */
export function normPath(p, platform = process.platform) {
  const raw = String(p ?? '');
  if (!raw) return '';
  if (platform === 'win32') {
    return path.win32.resolve(raw.replace(/\//g, '\\')).toLowerCase();
  }
  return path.posix.resolve(raw.replace(/\\/g, '/'));
}

/**
 * base ref 白名单：字符集收紧 + 拒首字符 '-'（防止 Git 选项注入）。
 */
export const isValidBaseRef = (s) =>
  typeof s === 'string' && s.length > 0 && !s.startsWith('-') && /^[A-Za-z0-9._/-]+$/.test(s);

/**
 * 严格校验 40 位十六进制提交 SHA。
 */
export const isValidCommitSha = (s) => typeof s === 'string' && COMMIT_SHA_RE.test(s);

/**
 * 向上查找所在仓库主工作树根；在 linked worktree 内调用时通过 --git-common-dir 归一至主仓根。
 */
export async function findGitRoot(start, { signal, timeoutMs = 5000 } = {}) {
  let cwd = start;
  for (let i = 0; i < 24 && cwd; i += 1) {
    if (signal?.aborted) throw Object.assign(new Error('操作已中止'), { code: 'ABORT_ERR', name: 'AbortError' });
    try {
      await stat(join(cwd, '.git'));
      try {
        const { stdout } = await gitIn(cwd, ['rev-parse', '--git-common-dir'], { timeout: timeoutMs, signal });
        return dirname(pathResolve(cwd, stdout.trim()));
      } catch {
        return cwd;
      }
    } catch {}
    const parent = dirname(cwd);
    if (parent === cwd) break;
    cwd = parent;
  }
  return null;
}

/**
 * 校验仓库是否存在至少一个提交（HEAD^{commit} 可解析）。
 */
export async function hasGitHead(root, { signal, timeoutMs = 5000 } = {}) {
  try {
    const { stdout } = await gitIn(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { timeout: timeoutMs, signal });
    return isValidCommitSha(stdout.trim());
  } catch {
    return false;
  }
}

/**
 * 校验可选基线 ref 是否存在并解析为有效提交。
 */
export async function verifyBaseRef(root, baseRef, { signal, timeoutMs = 5000 } = {}) {
  if (!isValidBaseRef(baseRef)) return { ok: false, reason: 'invalid_syntax' };
  try {
    const { stdout } = await gitIn(
      root,
      ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`],
      { timeout: timeoutMs, signal },
    );
    const sha = stdout.trim();
    if (!isValidCommitSha(sha)) return { ok: false, reason: 'not_found' };
    return { ok: true, sha };
  } catch {
    return { ok: false, reason: 'not_found' };
  }
}

/**
 * 解析主仓的 `worktree list --porcelain` 输出。
 */
export async function listWorktrees(root, { signal, timeoutMs = 10_000, platform = process.platform } = {}) {
  const out = await gitIn(root, ['worktree', 'list', '--porcelain'], { timeout: timeoutMs, signal });
  const trees = [];
  let cur = null;
  for (const rawLine of out.stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('worktree ')) {
      if (cur) trees.push(cur);
      cur = { path: line.slice(9), branch: null, head: null };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice(5);
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    } else if (cur && line.startsWith('prunable')) {
      cur.prunable = true;
    }
  }
  if (cur) trees.push(cur);
  const normRoot = normPath(root, platform);
  for (const t of trees) t.isMain = normPath(t.path, platform) === normRoot;
  return trees;
}

/**
 * 工作树脏文件清单（porcelain -z 解析；不含 gitignored 文件）。
 */
export async function dirtyFiles(wtPath, { signal, timeoutMs = 10_000 } = {}) {
  const out = await gitIn(wtPath, ['status', '--porcelain=v1', '-z'], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    signal,
  });
  const tokens = out.stdout.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tk = tokens[i];
    if (tk.length < 4) continue;
    const status = tk.slice(0, 2);
    files.push({ file: tk.slice(3), status: status.trim() });
    if (status.includes('R') || status.includes('C')) {
      i += 1;
      const from = tokens[i];
      if (from && status.includes('R')) files.push({ file: from, status: 'D', origin: true });
    }
  }
  return files;
}

/**
 * 托管工作树容器目录：`<主仓父目录>/<主仓名>-worktrees`。
 */
export function worktreeContainerFor(root, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  return pathMod.resolve(root, '..', `${pathMod.basename(root)}-worktrees`);
}

function makeOpError(code, status, message, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra });
}

/**
 * 在 `<主仓父目录>/<主仓名>-worktrees/<name>` 创建托管 Worktree，分支为 `gui/<name>`。
 * 支持 AbortSignal 与默认 30s 超时；取消或失败时尽力清理半成品目录。
 */
export async function createManagedWorktree({
  cwd,
  root: givenRoot = null,
  name,
  base = null,
  signal,
  timeoutMs = 30_000,
  requireHead = false,
} = {}) {
  const root = givenRoot || await findGitRoot(cwd, { signal, timeoutMs: Math.min(timeoutMs, 5000) });
  if (!root) {
    throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, 'not inside a git repo', { reason: 'not_git_repo' });
  }
  if (requireHead) {
    const hasHead = await hasGitHead(root, { signal, timeoutMs: Math.min(timeoutMs, 5000) });
    if (!hasHead) {
      throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, 'repository has no commits yet', { reason: 'no_head' });
    }
  }

  let validatedBase = null;
  if (base !== null && base !== undefined && base !== '') {
    const raw = String(base);
    if (!isValidBaseRef(raw)) {
      throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, `invalid base ref: ${raw}`, { reason: 'invalid_base' });
    }
    const check = await verifyBaseRef(root, raw, { signal, timeoutMs: Math.min(timeoutMs, 5000) });
    if (!check.ok) {
      throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, `base not found: ${raw}`, { reason: 'base_not_found' });
    }
    validatedBase = raw;
  }

  let safeName = String(name || `session-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '-');
  if (!/[a-zA-Z0-9]/.test(safeName)) safeName = `session-${Date.now()}`;

  const container = worktreeContainerFor(root);
  if (isPathInside(root, homedir()) && !isPathInside(container, homedir())) {
    throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, 'worktree container would fall outside $HOME', { reason: 'outside_home' });
  }
  await mkdir(container, { recursive: true });
  const target = join(container, safeName);
  const branch = `gui/${safeName}`;

  let branchExists = false;
  try {
    await gitIn(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
      timeout: Math.min(timeoutMs, 5000),
      signal,
    });
    branchExists = true;
  } catch {}

  const addArgs = branchExists
    ? ['worktree', 'add', '--', target, branch]
    : ['worktree', 'add', '-b', branch, '--', target, ...(validatedBase ? [validatedBase] : [])];

  try {
    await gitIn(root, addArgs, { timeout: timeoutMs, signal });
  } catch (err) {
    // 若在建树期间中止或失败，尽力清理半成品目录与工作树元数据
    try { await gitIn(root, ['worktree', 'remove', '--force', '--', target], { timeout: 5000 }); } catch {}
    try { await rm(target, { recursive: true, force: true }); } catch {}
    try { await gitIn(root, ['worktree', 'prune'], { timeout: 5000 }); } catch {}
    if (!branchExists) {
      try { await gitIn(root, ['branch', '-D', '--', branch], { timeout: 5000 }); } catch {}
    }
    throw err;
  }

  let baseHead = null;
  try {
    const rev = await gitIn(target, ['rev-parse', 'HEAD'], { timeout: 5000, signal });
    const sha = rev.stdout.trim();
    if (isValidCommitSha(sha)) baseHead = sha;
  } catch {}

  const projectHash = (await resolveProjectDirName(target)).name;
  return {
    path: target,
    branch,
    root,
    reusedBranch: branchExists,
    base: validatedBase,
    baseHead,
    projectHash,
  };
}

/**
 * 统计托管工作树的脏文件数与相对 baseHead 的领先提交数。
 * 使用 baseHead 前强制校验 40 位十六进制 SHA。
 */
export async function inspectWorktreeChanges(root, wtPath, baseHead, { signal, timeoutMs = 10_000 } = {}) {
  if (!isValidCommitSha(baseHead)) {
    throw makeOpError('AUTO_INVALID_INPUT', 400, 'invalid baseHead sha');
  }
  const files = await dirtyFiles(wtPath, { signal, timeoutMs });
  const dirtyFileCount = files.filter((f) => !f.origin).length;

  let aheadCommitCount = 0;
  try {
    const headRes = await gitIn(wtPath, ['rev-parse', 'HEAD'], { timeout: Math.min(timeoutMs, 5000), signal });
    const curHead = headRes.stdout.trim();
    if (isValidCommitSha(curHead) && curHead.toLowerCase() !== baseHead.toLowerCase()) {
      const cnt = await gitIn(root, ['rev-list', '--count', `${baseHead}..${curHead}`], {
        timeout: timeoutMs,
        signal,
      });
      aheadCommitCount = Number.parseInt(cnt.stdout.trim(), 10) || 0;
    }
  } catch {
    aheadCommitCount = 0;
  }

  return { dirtyFileCount, aheadCommitCount, dirtyFiles: files };
}

/**
 * 移除托管 Worktree，并可选删除对应本地分支（分支名仅从 porcelain 列表解析，不信外部传参）。
 */
export async function removeManagedWorktree({
  cwd,
  root: givenRoot = null,
  wtPath,
  force = false,
  deleteBranch = false,
  signal,
  timeoutMs = 15_000,
} = {}) {
  const root = givenRoot || await findGitRoot(cwd, { signal, timeoutMs: 5000 });
  if (!root) {
    throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, 'not inside a git repo');
  }
  if (normPath(wtPath) === normPath(root)) {
    throw makeOpError('AUTO_INVALID_INPUT', 400, 'refusing to remove main worktree');
  }

  let branch = null;
  let listed = null;
  try {
    const trees = await listWorktrees(root, { signal, timeoutMs: 10_000 });
    const targetNorm = normPath(wtPath);
    listed = trees.find((t) => normPath(t.path) === targetNorm) || null;
    if (deleteBranch && listed?.branch) branch = listed.branch;
  } catch {}

  let dirExists = false;
  try {
    await stat(wtPath);
    dirExists = true;
  } catch {}

  if (listed && listed.prunable && !dirExists) {
    await gitIn(root, ['worktree', 'prune'], { timeout: 10_000, signal });
  } else if (listed || dirExists) {
    const args = ['worktree', 'remove', ...(force ? ['--force'] : []), '--', wtPath];
    await gitIn(root, args, { timeout: timeoutMs, signal });
  }

  let branchDeleted = false;
  let branchError = null;
  if (deleteBranch && branch) {
    try {
      await gitIn(root, ['branch', '-D', '--', branch], { timeout: 10_000, signal });
      branchDeleted = true;
    } catch (e) {
      branchError = e.stderr || e.message;
    }
  }

  return { ok: true, branch, branchDeleted, branchError };
}

// commit/merge 都要求仓库提交身份；环境未配置时兜底。
export const gitIdentityEnv = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'claude-gui',
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'gui@claude',
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'claude-gui',
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'gui@claude',
});

/**
 * 将 wtPath 检出的分支合并进主工作树当前分支（原样从 routes/worktree.js 抽取共用）。
 */
export async function mergeWorktreeIntoMain(root, wtPath) {
  const fail = (msg, statusCode) => { const e = new Error(msg); e.statusCode = statusCode; return e; };
  const trees = await listWorktrees(root, { timeoutMs: 10_000 });
  const hit = trees.find((t) => normPath(t.path) === normPath(wtPath));
  const branch = hit?.branch || null;
  if (!branch) throw fail('该工作树处于 detached HEAD,没有可合并的分支', 400);

  let targetBranch;
  try {
    const sym = await gitIn(root, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 4000 });
    targetBranch = sym.stdout.trim();
  } catch {
    throw fail('主工作树处于 detached HEAD,无法确定合并目标分支', 400);
  }
  if (!targetBranch) throw fail('主工作树处于 detached HEAD,无法确定合并目标分支', 400);

  const st = await gitIn(root, ['status', '--porcelain'], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
  if (st.stdout.trim()) throw fail('主工作树有未提交改动,先提交或暂存后再合并', 409);

  let warning = null;
  try {
    const wst = await gitIn(wtPath, ['status', '--porcelain'], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    const n = wst.stdout.trim() ? wst.stdout.trim().split('\n').length : 0;
    if (n > 0) warning = `该工作树还有 ${n} 个未提交文件,本次合并不包含它们`;
  } catch {}

  let mergedCommits = 0;
  try {
    const c = await gitIn(root, ['rev-list', '--count', `HEAD..refs/heads/${branch}`], { timeout: 10_000 });
    mergedCommits = Number.parseInt(c.stdout.trim(), 10) || 0;
  } catch {}

  try {
    await gitIn(root, ['merge', '-m', `Merge branch '${branch}' (cc-gui)`, `refs/heads/${branch}`], {
      timeout: 30_000,
      env: gitIdentityEnv(),
    });
  } catch (err) {
    let conflicts = [];
    try {
      const d = await gitIn(root, ['diff', '--name-only', '--diff-filter=U'], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
      conflicts = d.stdout.split('\n').filter(Boolean);
    } catch {}
    try { await gitIn(root, ['merge', '--abort'], { timeout: 15_000 }); } catch {}
    const aborted = await gitIn(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { timeout: 4000 })
      .then(() => false, () => true);
    return {
      ok: false,
      branch,
      targetBranch,
      conflicts,
      error: conflicts.length
        ? (aborted ? '合并冲突,已自动取消合并' : '合并冲突且自动取消失败,主工作树处于合并中状态,请手动执行 git merge --abort')
        : (err.stderr || err.message),
    };
  }

  let sha = null;
  try { sha = (await gitIn(root, ['rev-parse', 'HEAD'], { timeout: 4000 })).stdout.trim(); } catch {}
  return { ok: true, branch, targetBranch, mergedCommits, sha, warning };
}
