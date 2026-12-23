import { Router } from 'express';
import { resolve as pathResolve } from 'path';
import { stat } from 'fs/promises';
import { checkWorkspacePath, resolveProjectDirName } from '../utils/safe-path.js';
import { revealInFileManager } from '../utils/reveal-path.js';
import { gitIn } from '../services/launch-gate.js';
import { workspaceTrustGate, isWorkspaceTrusted } from '../services/workspace-trust.js';
import {
  findGitRoot,
  normPath,
  dirtyFiles,
  isValidBaseRef,
  listWorktrees,
  createManagedWorktree,
  removeManagedWorktree,
  mergeWorktreeIntoMain,
  gitIdentityEnv,
} from '../services/worktree-ops.js';

export { dirtyFiles, isValidBaseRef, mergeWorktreeIntoMain };

const router = Router();

// r243:路径门禁 = 按真实路径在家目录内或已登记工作区内(Windows 项目常在 D:\ 等其他盘,工作区例外照旧;工作区里指向外部的
// 链接不放行);../. 段仍拒。返回字面路径(保持 git、工作树里的路径形态);被拒抛带 status 的错误(400,超时 504)。
async function safe(p) {
  const g = await checkWorkspacePath(p, { requireCanonical: true, legacy: true, mustExist: false });
  if (!g.ok) throw Object.assign(new Error(g.message), { status: g.status });
  return g.lexical;
}

/** 校验 query/body 里的 path 是本仓 `git worktree list` 登记的树。
 *  safe() 只挡 $HOME 外与 ../,白名单再收紧到"只能对本仓 worktree 执行 git",
 *  不开任意路径 git 执行口。校验失败已写响应,调用方拿到 null 直接 return。 */
async function requireWorktree(req, res, { needTrust = false } = {}) {
  const src = req.method === 'GET' ? req.query : (req.body || {});
  const cwd = await safe(String(src.cwd || ''));
  const wtPath = await safe(String(src.path || ''));
  // r249a:写操作(提交、合并)与只读的提交列表、脏文件清单在任何 git 调用之前判定工作区信任(工作树与主仓同一个根),
  // 未信任回 403(接口文件 3.1 节的返回体)、不跑 git
  if (needTrust) {
    const deny = await workspaceTrustGate(cwd);
    if (deny) { res.status(deny.status).json(deny.body); return null; }
  }
  const root = await findGitRoot(cwd);
  if (!root) { res.status(400).json({ error: 'not inside a git repo' }); return null; }
  const out = await gitIn(root, ['worktree', 'list', '--porcelain'], { timeout: 10000 });
  const target = normPath(wtPath);
  const listed = out.stdout.split('\n')
    .some((l) => l.startsWith('worktree ') && normPath(l.slice(9)) === target);
  if (!listed) { res.status(400).json({ error: 'path is not a worktree of this repo' }); return null; }
  return { root, wtPath };
}

/** POST /api/worktree  { cwd, name?, base? } → creates a sibling worktree
 *  base(可选):分支名或 commit,新建分支从它出发;缺省保持现状(当前 HEAD)。 */
router.post('/worktree', async (req, res) => {
  try {
    const cwd = await safe(req.body?.cwd || '');
    // r249a:工作区未信任 → 403,判定在任何 git 调用之前(worktree add 会检出文件,执行仓库配置里的过滤器)
    { const deny = await workspaceTrustGate(cwd); if (deny) return res.status(deny.status).json(deny.body); }
    const root = await findGitRoot(cwd);
    if (!root) return res.status(400).json({ error: 'not inside a git repo' });
    const created = await createManagedWorktree({
      cwd,
      root,
      name: req.body?.name,
      base: req.body?.base ?? null,
    });
    res.json({
      ok: true,
      path: created.path,
      branch: created.branch,
      root: created.root,
      reusedBranch: created.reusedBranch,
      base: created.base,
      projectHash: created.projectHash,
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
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
    if (normPath(wtPath) === normPath(root)) {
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

/** DELETE /api/worktree  { cwd, path, force?, deleteBranch? } */
router.delete('/worktree', async (req, res) => {
  try {
    const cwd = await safe(req.body?.cwd || '');
    const wtPath = await safe(req.body?.path || '');
    // r249a:工作区未信任 → 403,判定在任何 git 调用之前(删树、删分支是写操作)
    { const deny = await workspaceTrustGate(cwd); if (deny) return res.status(deny.status).json(deny.body); }
    const root = await findGitRoot(cwd);
    if (!root) return res.status(400).json({ error: 'not inside a git repo' });
    if (normPath(wtPath) === normPath(root)) return res.status(400).json({ error: 'refusing to remove main worktree' });
    const out = await removeManagedWorktree({
      cwd,
      root,
      wtPath,
      force: req.body?.force === true,
      deleteBranch: req.body?.deleteBranch === true,
    });
    res.json(out);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

export default router;
