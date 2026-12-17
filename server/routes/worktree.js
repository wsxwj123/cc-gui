import { Router } from 'express';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { join, dirname, basename, resolve as pathResolve } from 'path';
import { mkdir } from 'fs/promises';
import { homedir } from 'os';
import { stat } from 'fs/promises';
import { isPathInside, checkWorkspacePath, resolveProjectDirName } from '../utils/safe-path.js';
import { gitIn } from '../services/launch-gate.js';
import { workspaceTrustGate, isWorkspaceTrusted } from '../services/workspace-trust.js';

const execFileP = promisify(execFile);
const router = Router();

// r243:路径门禁 = 按真实路径在家目录内或已登记工作区内(Windows 项目常在 D:\ 等其他盘,工作区例外照旧;工作区里指向外部的
// 链接不放行);../. 段仍拒。返回字面路径(保持 git、工作树里的路径形态);被拒抛带 status 的错误(400,超时 504)。
async function safe(p) {
  const g = await checkWorkspacePath(p, { requireCanonical: true, legacy: true, mustExist: false });
  if (!g.ok) throw Object.assign(new Error(g.message), { status: g.status });
  return g.lexical;
}

async function findGitRoot(start) {
  let cwd = start;
  for (let i = 0; i < 24 && cwd !== '/'; i++) {
    try {
      await stat(join(cwd, '.git'));
      // 命中 .git —— 主仓是目录、linked worktree 是 gitlink 文件,stat 都命中。若直接返回
      // 这层,从 worktree 目录进来会把 worktree 自己当 root:isMain 比错基准(worktree 误标
      // "主"、真主仓丢"主",#2),POST 建树 container 也会嵌套进 <worktree>-worktrees/(#1 隐患)。
      // 用 git-common-dir 归一到主工作树:worktree 的 common-dir=主仓/.git(其父=主工作树),
      // 主仓自身 common-dir=.git(父=自身,不变)。取不到(非常规布局)回落当层,不比原来更差。
      try {
        const { stdout } = await gitIn(cwd, ['rev-parse', '--git-common-dir'], { timeout: 5000 });
        return dirname(pathResolve(cwd, stdout.trim()));
      } catch { return cwd; }
    } catch {}
    cwd = dirname(cwd);
  }
  return null;
}

// Windows 上 git 输出正斜杠/盘符小写与 Node 路径不一致,统一归一后再比较。
function normPath(p) {
  const r = pathResolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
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

/** 该树的脏文件清单(porcelain -z 解析)。gitignored 文件天然不在 status 输出里,
 *  .local/.env 等私有文件不会出现在候选清单。导出供单测(tests/unit/check-worktree-git.mjs)。 */
export async function dirtyFiles(wtPath) {
  const out = await gitIn(wtPath, ['status', '--porcelain=v1', '-z'],
    { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  const tokens = out.stdout.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.length < 4) continue; // "XY <path>" 至少 4 字符
    const status = tk.slice(0, 2);
    files.push({ file: tk.slice(3), status: status.trim() });
    if (status.includes('R') || status.includes('C')) {
      // rename/copy 后跟原路径 token,必须消费掉,否则会被误读成独立条目。
      // 实测(git 2.50,复现脚本见 tests/unit/check-worktree-git.mjs):R 不止出现
      // 在 X 位('R '/'RM'/'RD'),Y 位也会出现(' R',已跟踪文件 mv 后 `git add -N`
      // 新路径),两种形态都带原路径 token;R/C 只出现在 rename/copy 条目,
      // includes 匹配不会误伤其他状态('??' 等)。
      // 只有 rename 给旧路径补 D 条目(提交勾选时新旧路径一起提交,一次干净,
      // 不给下一次留一条悬空的删除);copy 的源文件仍然存在,记 D 是错的——
      // 勾选提交会把活文件当删除处理。origin 标记供 commit 路由把它排除出
      // `git add` 参数(旧路径已不在索引/工作区,add pathspec 会 fatal;
      // 而 `git commit -- <path>` 认 HEAD,可正常带上删除)。
      i++;
      const from = tokens[i];
      if (from && status.includes('R')) files.push({ file: from, status: 'D', origin: true });
    }
  }
  return files;
}

/** base ref 白名单(导出供单测):字符集收紧 + 拒首字符 '-'(execFile 数组传参
 *  本身不走 shell,这里挡的是 `-`/`--` 开头的 git flag 注入)。 */
export const isValidBaseRef = (s) =>
  typeof s === 'string' && s.length > 0 && !s.startsWith('-') && /^[A-Za-z0-9._/-]+$/.test(s);

/** POST /api/worktree  { cwd, name?, base? } → creates a sibling worktree
 *  base(可选):分支名或 commit,新建分支从它出发;缺省保持现状(当前 HEAD)。 */
router.post('/worktree', async (req, res) => {
  try {
    const cwd = await safe(req.body?.cwd || '');
    let name = String(req.body?.name || `session-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '-');
    // 全非 ASCII 名(如中文)会整体塌缩成 '---':与输入毫无关联,且第二个中文名
    // 撞车"分支已存在"。净化后不含任何字母数字 → 回落时间戳名。
    if (!/[a-zA-Z0-9]/.test(name)) name = `session-${Date.now()}`;
    // r249a:工作区未信任 → 403,判定在任何 git 调用之前(worktree add 会检出文件,执行仓库配置里的过滤器)
    { const deny = await workspaceTrustGate(cwd); if (deny) return res.status(deny.status).json(deny.body); }
    const root = await findGitRoot(cwd);
    if (!root) return res.status(400).json({ error: 'not inside a git repo' });

    // 可选 base:白名单字符集 + rev-parse 验证确实指向一个 commit,两关都过才用。
    let base = null;
    if (req.body?.base) {
      const raw = String(req.body.base);
      if (!isValidBaseRef(raw)) return res.status(400).json({ error: `invalid base ref: ${raw}` });
      try {
        await gitIn(root, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`], { timeout: 5000 });
      } catch {
        return res.status(400).json({ error: `base not found: ${raw}` });
      }
      base = raw;
    }

    // Collect all worktrees in a single `<repo名>-worktrees/` folder beside the
    // repo, instead of scattering loose sibling dirs (which landed on Desktop
    // when the repo sat directly under it). e.g. repo `/a/b/myrepo` →
    // worktree `/a/b/myrepo-worktrees/<name>`.
    const container = pathResolve(root, '..', `${basename(root)}-worktrees`);
    // Guard: HOME 内项目仍要求容器在 $HOME 内(防 repo 直接在 /Users 下时 parent
    // 逃出 HOME);HOME 外项目(已凭工作区例外过门禁,如 D:\proj)容器随项目走。
    if (isPathInside(root, homedir()) && !isPathInside(container, homedir())) {
      return res.status(400).json({ error: 'worktree container would fall outside $HOME' });
    }
    await mkdir(container, { recursive: true });
    const target = join(container, name);
    const branch = `gui/${name}`;
    // 分支可能已存在(删除 worktree 时明确承诺"分支保留",同名重建是常规操作):
    // 存在则检出已有分支,不存在才 -b 新建 —— 否则 git 报"分支已存在"500。
    let branchExists = false;
    try {
      await gitIn(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { timeout: 5000 });
      branchExists = true;
    } catch {}
    // 复用已有分支时 base 不适用(检出的是分支现有指向),忽略之;前端已有
    // reusedBranch 提示让用户知情。
    const addArgs = branchExists
      ? ['-C', root, 'worktree', 'add', target, branch]
      : ['-C', root, 'worktree', 'add', '-b', branch, target, ...(base ? [base] : [])];
    await gitIn(root, addArgs.slice(2), { timeout: 30000 });
    // r219:新工作树的会话目录名(命令行的换算),页面进入工作树时直接用,不再自己按路径算。取真实路径超时也给按原路径
    // 算的名字(只用于页面定位,不写盘)。
    const projectHash = (await resolveProjectDirName(target)).name;
    res.json({ ok: true, path: target, branch, root, reusedBranch: branchExists, base, projectHash });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** GET /api/worktree?cwd=... → list worktrees + last commit + dirty file count
 *  r249a:未信任时仍回 200,只给工作树列表与分支下拉(trusted:false),不读提交(log、rev-list)、不跑 status —— 部分克隆仓库里
 *  读到缺失的提交会按仓库配置起取对象的程序(安全复审致命 1);与 /worktree/commits、/worktree/dirty 未信任回 403 一致。
 *  前端缺这几项时不显示。信任判定排在第一个 git 调用之前:已信任时判定结果进缓存,下面的 git 照常(不关按需取对象)。 */
router.get('/worktree', async (req, res) => {
  try {
    const cwd = await safe(String(req.query.cwd || ''));
    const trusted = await isWorkspaceTrusted(cwd);
    const root = await findGitRoot(cwd);
    if (!root) return res.status(400).json({ error: 'not inside a git repo' });
    const out = await gitIn(root, ['worktree', 'list', '--porcelain'], { timeout: 10000 });
    const trees = [];
    let cur = null;
    for (const line of out.stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        if (cur) trees.push(cur);
        cur = { path: line.slice(9), branch: null, head: null };
      } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
      else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
      // 目录已被手动删除的"幽灵"worktree:git 标 prunable,选中进去开会话 spawn 必失败,
      // 前端据此标灰/只留删除。
      else if (cur && line.startsWith('prunable')) cur.prunable = true;
    }
    if (cur) trees.push(cur);

    // resolve 归一后再比:Windows 上 git porcelain 输出正斜杠(C:/Users/…)而 root
    // 是 Node 反斜杠路径,字符串直比恒 false → 主工作区丢"主"标签、误出删除按钮。
    // pathResolve 不归一盘符大小写:CLI cwd 常以小写盘符记录(d:\proj),仍会 false →
    // 该修复要防的原症状换个形态复发;故 win32 下再 toLowerCase 比较(normPath)。
    // 先算 isMain 才能拿到主分支名,供下方 aheadCount 用作基准。
    for (const t of trees) t.isMain = normPath(t.path) === normPath(root);
    const mainBranch = trees.find((t) => t.isMain)?.branch || null;

    // Enrich each worktree with last-commit subject + timestamp + uncommitted change count.
    for (const t of trees) {
      // r219:每个工作树的会话目录名(命令行的换算),页面进入工作树时直接用,不再自己按路径算。取真实路径超时也给按原路径
      // 算的名字(只用于页面定位,不写盘)。
      t.projectHash = (await resolveProjectDirName(t.path)).name;
      if (!trusted) continue; // 未信任:到此为止
      // 已信任:先判定这棵树(已信任的结果缓存到本次运行结束,下面的 status 本来也要判),读提交的 git 因此照常按需取对象。
      // 树自己判不出已信任时(「已用过」只登记了主仓目录的链接工作树、命令行低于门槛、目录已删除等)照旧补提交信息,
      // 只是读提交时关掉按需取对象(gitIn),status 照旧被拒。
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
      // 领先计数:有 upstream 用 @{u}(口径=未推送);否则非主树相对主分支;
      // 都没有(主树无 upstream / detached 主分支)不给字段,前端不显示。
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
        // 落后计数(非主树):基准与 aheadCount 同口径,反向 rev-list。失败只丢
        // behind 字段,不影响已写入的 aheadCount。
        if (out && !t.isMain) {
          try {
            const behind = await gitIn(t.path, ['rev-list', '--count', `HEAD..${baseRef}`], { timeout: 4000 });
            t.behindCount = parseInt(behind.stdout.trim(), 10) || 0;
          } catch {}
        }
      } catch {}
    }

    // 本地分支列表(供"基于分支"新建下拉);取不到不影响主数据。
    // 过 isValidBaseRef:与 POST 侧白名单同口径,否则中文分支名、detached 时的伪条目
    // "(头指针在 xxx 分离)"会进下拉,选中必 400。
    // r249a:列分支用 for-each-ref(git branch 会读仓库配置 branch.sort,排序键可让它起签名程序;见 launch-gate 的白名单)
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

/** GET /api/worktree/commits?cwd=&path= → 相对基准领先的 commit 列表(点徽章展开时拉取)。
 *  base 解析:@{u} 存在用 upstream;否则主工作区分支;都没有退化为最近 20 条。 */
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
    const args = ['-C', wtPath, 'log', '--no-show-signature', '--format=%H%x09%ct%x09%s'];
    if (range) args.push(range, '-n', '50');
    else args.push('-n', '20');
    const out = await gitIn(wtPath, args.slice(2), { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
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
    // r249a:未信任回 403,判定在任何 git 调用之前(git status 会执行仓库配置里的 fsmonitor 与过滤器;以前在 gitIn 处被拒、回 500)
    const ctx = await requireWorktree(req, res, { needTrust: true });
    if (!ctx) return;
    res.json({ files: await dirtyFiles(ctx.wtPath) });
  } catch (err) {
    res.status(500).json({ error: err.stderr || err.message });
  }
});

// commit/merge 都要求 git 身份;环境没配时兜底,免得整个操作 fatal。
const gitIdentityEnv = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'claude-gui',
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'gui@claude',
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'claude-gui',
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'gui@claude',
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
    // 白名单:每个文件必须在该树当前 porcelain 清单内 —— 挡 `:/`、`*`、../ 等
    // 任意 pathspec 注入;gitignored 文件不在清单里,天然无法被提交(且不提供 -f)。
    const dirtyList = await dirtyFiles(wtPath);
    const dirty = new Set(dirtyList.map((f) => f.file));
    for (const f of files) {
      if (!dirty.has(f)) return res.status(400).json({ error: `file not in dirty list: ${f}` });
    }
    // rename/copy 的旧路径(origin)不进 add:已不在索引/工作区,pathspec 无匹配会 fatal;
    // 删除侧本就 staged,靠下面 commit 的 pathspec(认 HEAD)带上即可。
    const origins = new Set(dirtyList.filter((f) => f.origin).map((f) => f.file));
    const addFiles = files.filter((f) => !origins.has(f));
    // `--` 隔断防选项注入;-A 限定 pathspec,同时覆盖删除/改名。
    if (addFiles.length) await gitIn(wtPath, ['add', '-A', '--', ...addFiles], { timeout: 15000 });
    // commit 带 pathspec:只提交勾选路径,别处预先 staged 的文件不会被顺带带上。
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

/** merge 核心(导出供单测)。把 wtPath 检出的分支 merge 进主工作树当前分支:
 *  - 分支名从 `git worktree list --porcelain` 取,不信任客户端传参;
 *  - 前置:主树工作区必须干净(否则 409);该树自身脏只给 warning 不阻断
 *    (merge 只动 commit,不碰它的工作区);
 *  - 冲突/失败:先取冲突清单再无条件 `merge --abort`,绝不留半合并状态,
 *    绝不 --force,绝不自动解决冲突。 */
export async function mergeWorktreeIntoMain(root, wtPath) {
  const fail = (msg, statusCode) => { const e = new Error(msg); e.statusCode = statusCode; return e; };
  // 分支名从 porcelain 取(worktree 行之后、下一个 worktree 行之前的 branch 行)
  const list = await gitIn(root, ['worktree', 'list', '--porcelain'], { timeout: 10000 });
  let branch = null, curPath = null;
  for (const line of list.stdout.split('\n')) {
    if (line.startsWith('worktree ')) curPath = line.slice(9);
    else if (line.startsWith('branch ') && curPath && normPath(curPath) === normPath(wtPath)) {
      branch = line.slice(7).replace(/^refs\/heads\//, '');
    }
  }
  if (!branch) throw fail('该工作树处于 detached HEAD,没有可合并的分支', 400);
  // 主树当前分支(detached 时 symbolic-ref 非零退出)
  let targetBranch;
  try {
    const sym = await gitIn(root, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 4000 });
    targetBranch = sym.stdout.trim();
  } catch { throw fail('主工作树处于 detached HEAD,无法确定合并目标分支', 400); }
  if (!targetBranch) throw fail('主工作树处于 detached HEAD,无法确定合并目标分支', 400);
  // 前置:主树必须干净(merge 会动主树工作区,脏树冲突时 abort 也救不回混杂改动)
  const st = await gitIn(root, ['status', '--porcelain'], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  if (st.stdout.trim()) throw fail('主工作树有未提交改动,先提交或暂存后再合并', 409);
  // 该树自身脏 → 提示但不阻断(merge 只合 commit,未提交内容本来就不在合并范围)
  let warning = null;
  try {
    const wst = await gitIn(wtPath, ['status', '--porcelain'], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
    const n = wst.stdout.trim() ? wst.stdout.trim().split('\n').length : 0;
    if (n > 0) warning = `该工作树还有 ${n} 个未提交文件,本次合并不包含它们`;
  } catch {}
  // 摘要用:将要合入的 commit 数
  let mergedCommits = 0;
  try {
    const c = await gitIn(root, ['rev-list', '--count', `HEAD..refs/heads/${branch}`], { timeout: 10000 });
    mergedCommits = parseInt(c.stdout.trim(), 10) || 0;
  } catch {}
  try {
    // -m 定制提交消息:默认消息会把整个 ref 写进去(Merge branch 'refs/heads/gui/x');
    // 合并目标仍传全 ref(躲开与同名文件的歧义),消息里用短分支名。-m 自带免编辑器。
    await gitIn(root, ['merge', '-m', `Merge branch '${branch}' (cc-gui)`, `refs/heads/${branch}`], { timeout: 30000, env: gitIdentityEnv() });
  } catch (err) {
    // 冲突清单必须在 abort 前取(abort 后 diff-filter=U 就空了)
    let conflicts = [];
    try {
      const d = await gitIn(root, ['diff', '--name-only', '--diff-filter=U'], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
      conflicts = d.stdout.split('\n').filter(Boolean);
    } catch {}
    // 无条件 abort,不留半合并;merge 未真正开始(如 unrelated histories 直接拒)时
    // abort 会报 "no merge to abort",吞掉即可。
    try { await gitIn(root, ['merge', '--abort'], { timeout: 15000 }); } catch {}
    // abort 本身可能失败(典型:别的进程持有主树 index.lock),此时 MERGE_HEAD 残留=
    // 半合并状态,不能仍宣称"已自动取消"。用 rev-parse 验证(worktree 场景 .git 可能是
    // 文件,-C 主树 + rev-parse 比拼 .git/MERGE_HEAD 路径更稳):非零退出 = 不存在 = 已清。
    const aborted = await gitIn(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { timeout: 4000 })
      .then(() => false, () => true);
    return {
      ok: false, branch, targetBranch, conflicts,
      error: conflicts.length
        ? (aborted ? '合并冲突,已自动取消合并' : '合并冲突且自动取消失败,主工作树处于合并中状态,请手动执行 git merge --abort')
        : (err.stderr || err.message),
    };
  }
  let sha = null;
  try { sha = (await gitIn(root, ['rev-parse', 'HEAD'], { timeout: 4000 })).stdout.trim(); } catch {}
  return { ok: true, branch, targetBranch, mergedCommits, sha, warning };
}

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
    // 冲突/合并失败:409 + 冲突文件清单(已自动 abort,主树无半合并状态)
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.stderr || err.message });
  }
});

/** POST /api/worktree/reveal  { cwd, path } → 在系统文件管理器中显示该树目录。
 *  不走 Tauri command(生产 remote 上下文有 ACL 坑);手机/远程访问时作用在
 *  服务器本机上,属预期行为。 */
router.post('/worktree/reveal', async (req, res) => {
  try {
    const ctx = await requireWorktree(req, res);
    if (!ctx) return;
    // 树的路径来自仓库自己的工作树记录(.git/worktrees/<名>/gitdir),未信任的仓库可以把它改成指向仓库里的可执行文件:
    // explorer、xdg-open 打开文件会按文件关联运行它。三个平台都先确认是已存在的目录,不是就回参数错误,不起任何程序
    // (r249a 安全复审第三轮建议 1)。pathResolve:git 在 Windows 上报的是正斜杠路径,explorer 只认反斜杠。
    const target = pathResolve(ctx.wtPath);
    let isDir = false;
    try { isDir = (await stat(target)).isDirectory(); } catch { /* 不存在或读不到:按不是目录处理 */ }
    if (!isDir) return res.status(400).json({ error: 'worktree path is not a directory' });
    let cmd = 'xdg-open';
    let args = [target];
    let execOpts = { timeout: 10000 };
    if (process.platform === 'darwin') {
      // open -R:在访达里选中该目录,不「打开」它(open 一个 *.app 目录会直接启动那个应用)
      cmd = 'open'; args = ['-R', target];
    } else if (process.platform === 'win32') {
      // explorer /select,<路径>:在上级文件夹里选中该目录,不打开它。explorer 自己解析整条命令行,不按常规(CRT)引号规则:
      // `/select,` 之后按逗号分段,路径带空格或逗号时只能把路径本身括进引号,写成 /select,"<路径>"(explorer 命令行开关
      // 的通行写法)。Node 默认会把整段参数 /select,<路径> 包进一对引号,与此不同,所以用 windowsVerbatimArguments 原样
      // 拼出这一段。上面已确认路径是存在的目录,Windows 的文件名里不能有双引号,拼出的引号不会被路径提前截断。
      cmd = 'explorer'; args = [`/select,"${target}"`]; execOpts = { ...execOpts, windowsVerbatimArguments: true };
    }
    try {
      await execFileP(cmd, args, execOpts);
    } catch (err) {
      // explorer.exe 即使成功打开也常以退出码 1 结束,Win 下非零退出不当失败。
      if (process.platform !== 'win32') throw err;
    }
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
    if (wtPath === root) return res.status(400).json({ error: 'refusing to remove main worktree' });
    // 若要连分支一起删,先从 porcelain 解析该树对应分支名(删树后就查不到了;不信客户端传参,
    // 自己解析避免误删同名别的分支)。
    let branch = null;
    if (req.body?.deleteBranch === true) {
      try {
        const out = await gitIn(root, ['worktree', 'list', '--porcelain'], { timeout: 10000 });
        const target = normPath(wtPath);
        let cur = null;
        for (const line of out.stdout.split('\n')) {
          if (line.startsWith('worktree ')) cur = line.slice(9);
          else if (line.startsWith('branch ') && cur && normPath(cur) === target) { branch = line.slice(7).replace(/^refs\/heads\//, ''); break; }
        }
      } catch {}
    }
    const args = ['-C', root, 'worktree', 'remove', wtPath];
    if (req.body?.force === true) args.push('--force'); // 删带未提交修改/未跟踪文件的工作树
    await gitIn(root, args.slice(2), { timeout: 15000 });
    // 树移除后才能删分支(worktree 占用时 git 拒删)。-D 强删(允许未合并);删分支失败不算
    // 整体失败——树已删成功,把分支删除结果回给前端提示即可。
    let branchDeleted = false, branchError = null;
    if (branch) {
      try { await gitIn(root, ['branch', '-D', branch], { timeout: 10000 }); branchDeleted = true; }
      catch (e) { branchError = e.stderr || e.message; }
    }
    res.json({ ok: true, branch, branchDeleted, branchError });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

export default router;
