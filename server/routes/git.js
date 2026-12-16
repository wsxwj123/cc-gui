import { Router } from 'express';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { stat } from 'fs/promises';
import { checkWorkspacePath } from '../utils/safe-path.js';
import { gitIn } from '../services/launch-gate.js';
import { workspaceTrustGate, isWorkspaceTrusted } from '../services/workspace-trust.js';
import { ACCESS_DENIED_RE, isAccessDenied, accessDeniedHint, canOpenAccessSettings } from '../utils/access-hint.js';

const execFileP = promisify(execFile);
const router = Router();

async function safeCwd(p) {
  // Normalize harmless `//+` / trailing slash inputs, but keep the HOME boundary
  // exact (`/Users/me2` must not pass for `/Users/me`).
  // 工作区例外版(fable 审计):Windows 项目常在 D:\ 等其他盘,严格 $HOME 门禁让
  // git status 400 → GitInitBanner 静默失效、git init 必炸(与 purge 同类)。
  // git -C 按文件系统身份工作,realpath 归一化形态无害。
  // r243:经路径门禁按真实路径判定(工作区里指向外部的链接 400 cwd outside $HOME),返回字面路径;被拒抛带 status 的错误。
  // 取真实路径因权限失败被拒(门禁结果带 errorKind:'ACCESS_DENIED')时另标 accessDenied,由 status / init 回分叉点那份
  // no-disk-access 响应(授权提示 +「打开设置」),不回「路径无法解析」。
  const g = await checkWorkspacePath(p, { label: 'cwd', legacy: true, mustExist: false });
  if (!g.ok) throw Object.assign(new Error(g.message), { status: g.status, accessDenied: g.errorKind === 'ACCESS_DENIED' });
  return g.lexical;
}

// r243:门禁因权限失败拒绝时交给下面两个分类器的错误形态,得到分叉点 8549e65a0 上 stat / git init 碰到系统拒绝时的同一份
// 响应体(classifyStatError → 403;classifyGitInitError → 400)。门禁不回系统错误原文,git init 响应的 detail 因此为空串。
const GATE_ACCESS_DENIED = Object.freeze({ code: 'EACCES' });

/**
 * r17-8:`git init` 失败形态判定(纯函数,输入是 execFile 的错误对象)。
 * /git/status 早就把「超时 / git 没装 / 系统拒绝访问」分开报了,/git/init 却只把
 * err.message 原样丢回前端 —— 实测这三种失败的 message 都是同一句
 * "Command failed: git -C <path> init",killed 标志与 stderr 里的真正原因全被丢掉。
 * 用户实测(另一台 Mac):点初始化转十几秒、没有任何能照着做的提示;刷新后横幅依旧
 * 让他初始化(被掐断的 git init 留下半成品 .git,rev-parse 就说 not a git repository),
 * 于是无限循环。这里按形态给出能照着做的下一步。
 */
export function classifyGitInitError(err) {
  if (err?.code === 'ENOENT') {
    return { code: 'git-missing', error: '未检测到 git，无法初始化仓库。', hint: '在 通用 → 环境 里安装 git，或到 git-scm.com 下载后重试。' };
  }
  const stderr = String(err?.stderr || '').split('\n')[0].slice(0, 200);
  // r26-E6:主判据(code)+辅判据(文本)统一走 isAccessDenied;显式
  // ACCESS_DENIED_RE.test(stderr) 保留为接线锚(check-git-init-error 钉着这句)。
  if (isAccessDenied(err) || ACCESS_DENIED_RE.test(stderr)) {
    return {
      code: 'no-disk-access',
      error: '初始化 git 仓库失败：系统拒绝访问该文件夹。',
      hint: accessDeniedHint(),
      canOpenSettings: canOpenAccessSettings(),
      detail: stderr,
    };
  }
  if (err?.killed) {
    // 超时不断言就是权限问题(也可能是网络盘/外接盘没连上),所以措辞是"最常见的原因是",
    // 后面跟平台对应的排查步骤。
    return {
      code: 'git-init-timeout',
      error: 'git init 超时（8 秒内未完成）。',
      hint: '最常见的原因是 git 进程被系统或安全软件挡住。' + accessDeniedHint(),
      canOpenSettings: canOpenAccessSettings(),
    };
  }
  return { code: 'git-init-failed', error: 'git init 失败：' + (stderr || err?.message || '未知错误') };
}

/**
 * r26-E1:/git/status 探测失败的形态判定(纯函数,输入是 execFile 的错误对象)。
 * 修前 norepo/missing/killed 之外的【一切】错误都报 permissionDenied ——
 * dubious ownership、.git 损坏、磁盘满全被误诊成「系统拒绝访问」,引导用户去开
 * 完全磁盘访问(方向完全错)。现在只有 isAccessDenied 命中才走权限分支,其余落
 * 'unknown'(对应响应的 gitError 分支,不再指去开权限)。
 * kind 与路由响应分支一一对应,路由只是薄壳。
 */
export function classifyGitStatusError(err) {
  const msg = String(err?.stderr || err?.message || '');
  if (/not a git repository|不是.*git\s*仓库/i.test(msg)) return { kind: 'norepo' };
  if (err?.code === 'ENOENT') return { kind: 'missing' };
  // r65:全新 macOS 的 /usr/bin/git 是 Xcode CLT 的 shim —— 文件存在(不走 ENOENT),
  // 执行时向 stderr 报 "xcode-select: note: No developer tools were found..."。
  // 修前落 'unknown',前端把这句系统输出原样贴给用户。判定放在 killed/denied 之前:
  // 命中该文本时根因必是 CLT 未装(即便进程恰好同时超时,归因也应是它)。
  if (/xcode-select|No developer tools/i.test(msg)) return { kind: 'no-devtools' };
  if (err?.killed) return { kind: 'killed' };
  if (isAccessDenied(err)) return { kind: 'denied' };
  return { kind: 'unknown', detail: msg.split('\n')[0].slice(0, 200) };
}

/**
 * r26-E4:stat(cwd) 失败按码分类(纯函数)。修前一切失败都 404「不存在」,
 * EACCES/EPERM(系统拒绝访问)被误报成目录不存在 —— 用户去查路径拼写,
 * 真正该做的只是授权限,方向完全相反。
 * 403 body 形状是跨包契约 C-E4,逐字固定,PKG-2 的 GitInitBanner 按此放行读 body。
 */
export function classifyStatError(err) {
  if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
    return { status: 404, body: { error: 'cwd does not exist' } };
  }
  if (isAccessDenied(err)) {
    return { status: 403, body: { code: 'no-disk-access', hint: accessDeniedHint(), canOpenSettings: canOpenAccessSettings() } };
  }
  return { status: 500, body: { error: String(err?.message || err) } };
}

/**
 * GET /api/git/status?cwd=... → { isRepo, root, branch, hasChanges, hasCommit }
 * `root` = 仓库根(`rev-parse --show-toplevel`)。cwd 是子文件夹时它与 cwd 不同,
 * 前端据此告诉用户"这个零提交仓库其实在上层哪个目录"。
 */
router.get('/git/status', async (req, res) => {
  try {
    const cwd = await safeCwd(String(req.query.cwd || ''));
    try { await stat(cwd); } catch (e) {
      // r26-E4:按码分类,不再一切 404(拒访被误报成「不存在」)。
      const { status, body } = classifyStatError(e);
      return res.status(status).json(body);
    }
    try {
      const top = await gitIn(cwd, ['rev-parse', '--show-toplevel'], { timeout: 4000 });
      const root = top.stdout.trim();
      let branch = '';
      try {
        const b = await gitIn(cwd, ['branch', '--show-current'], { timeout: 4000 });
        branch = b.stdout.trim();
      } catch {}
      // r249a:未信任的工作区不跑 status(会执行仓库配置里的 fsmonitor 与过滤器),dirty 为 null。
      const trusted = await isWorkspaceTrusted(cwd);
      let hasChanges = trusted ? false : null;
      if (trusted) {
        try {
          const s = await gitIn(cwd, ['status', '--porcelain'], { timeout: 4000 });
          hasChanges = s.stdout.trim().length > 0;
        } catch {}
      }
      // 在仓库里但一个提交都没有(git init 过、从没 commit):worktree 与基于 git 的
      // 回滚都要求至少一个提交,前端据此给「创建基线提交」按钮。此前这一态只在
      // 导入响应里出现一次,存量项目选中时横幅拿不到 → 没提示也没入口(Bug7)。
      // 这里已确认在仓库内(--show-toplevel 成功),HEAD 失败即无提交,不必再细分形态。
      let hasCommit = true;
      try {
        await gitIn(cwd, ['rev-parse', 'HEAD'], { timeout: 4000 });
      } catch { hasCommit = false; }
      res.json({ isRepo: true, root, branch, hasChanges, hasCommit, trusted, dirty: trusted ? hasChanges : null });
    } catch (e) {
      // T3: 只有 git 明确说 "not a git repository" 才算 norepo。其他失败形态
      // (macOS TCC 拒 Desktop 等受保护目录:有时 stderr 带 "Operation not
      // permitted",有时进程被直接掐死 stderr 全空)一律不能误报成"不是 repo"——
      // 那会引导用户去 init(同因失败,且对已是 repo 的目录是误导)。
      const cls = classifyGitStatusError(e);
      if (cls.kind === 'norepo') {
        return res.json({ isRepo: false });
      }
      if (cls.kind === 'missing') {
        // git 没装:之前静默(前端不挂横幅)→ 用户报"没装 git 时看不到任何 git 初始化提示"。
        // 改成显式上报 gitMissing,前端弹引导横幅(装了才能 init / 回滚)。
        return res.json({ isRepo: null, gitMissing: true });
      }
      if (cls.kind === 'no-devtools') {
        // r65:命令行开发者工具未装 —— 带类别与修复命令,前端渲染人话横幅,
        // 不再把原始 stderr 贴给用户。
        return res.json({ isRepo: null, gitNoDevtools: true, fixCommand: 'xcode-select --install' });
      }
      if (cls.kind === 'killed') {
        // 超时:信息不足,静默。
        return res.json({ isRepo: null });
      }
      if (cls.kind === 'denied') {
        // r20:文案由服务端给(它才知道 process.platform);前端横幅只负责渲染,
        // 不再把 macOS 的「完全磁盘访问」路径硬编码在 App.jsx 里。
        return res.json({ isRepo: null, permissionDenied: true, hint: accessDeniedHint(), canOpenSettings: canOpenAccessSettings() });
      }
      // r26-E1:非权限类失败(dubious ownership / .git 损坏 / 磁盘满…)不再误诊成
      // 「系统拒绝访问」。跨包契约 C-E1:{isRepo:null, gitError:true, error, detail}
      // 与 permissionDenied 分支互斥,PKG-2 的 GitInitBanner 按此加 gitError 映射。
      return res.json({ isRepo: null, gitError: true, error: 'git 探测失败', detail: cls.detail });
    }
  } catch (err) {
    // r243:门禁因权限失败拒绝 → 分叉点那份 403 no-disk-access(契约 C-E4),不回 400「路径无法解析」。
    if (err.accessDenied) { const { status, body } = classifyStatError(GATE_ACCESS_DENIED); return res.status(status).json(body); }
    res.status(err.status || 400).json({ error: err.message });
  }
});

/**
 * POST /api/git/init { cwd, commit?: true, message? }
 * Runs `git init`, optionally followed by `git add -A && git commit`.
 * If the dir is already a repo this is a no-op (idempotent).
 */
router.post('/git/init', async (req, res) => {
  try {
    const cwd = await safeCwd(req.body?.cwd || '');
    // r249a:工作区未信任 → 403(git init、add、commit 会执行仓库配置)
    { const deny = await workspaceTrustGate(cwd); if (deny) return res.status(deny.status).json(deny.body); }
    const commit = req.body?.commit !== false;
    const message = String(req.body?.message || 'chore: initial commit (via cc-gui)');

    // Already a repo? No-op for init.
    let already = false;
    try {
      await gitIn(cwd, ['rev-parse', '--show-toplevel'], { timeout: 4000 });
      already = true;
    } catch {}

    if (!already) {
      try {
        await gitIn(cwd, ['init'], { timeout: 8000 });
      } catch (err) {
        return res.status(400).json(classifyGitInitError(err));
      }
    }

    // Baseline commit phase. `add` may fail when the working tree contains
    // embedded git repos with no commits, or other corner cases. In that
    // scenario the user STILL has a usable git repo (init succeeded) — only
    // the baseline snapshot is missing. We surface a warning instead of a
    // 500 so the GUI stops nagging "not a git repo" forever.
    let committed = false, sha = null;
    let baselineWarning = null;
    const digest = (err) => (err?.killed ? '(超时)' : '') +
      String(err?.stderr || err?.message || '').split('\n')[0].slice(0, 200);
    if (commit) {
      try {
        // `-- .` 限定到 cwd 这棵子树。git ≥2.0 的 `add -A` 不带 pathspec = **整个工作树**:
        // 项目是巨型仓库的子文件夹时(兄弟项目 / node_modules / 嵌套仓库)会扫全树 →
        // 超时 → 基线永远建不出来(用户实测:按钮转几十秒后无效回弹),而且会把兄弟
        // 项目的文件一并提交进去。限定后提交只含项目文件夹自身内容。
        await gitIn(cwd, ['add', '-A', '--', '.'], { timeout: 45000 });
      } catch (err) {
        baselineWarning = 'add 失败(目录可能过大,或含嵌入式 git 仓库):' + digest(err);
      }
    }
    if (commit && !baselineWarning) {
      try {
        let staged = false;
        try {
          await gitIn(cwd, ['diff', '--cached', '--quiet'], { timeout: 4000 });
        } catch { staged = true; }
        let hasHead = true;
        try {
          await gitIn(cwd, ['rev-parse', 'HEAD'], { timeout: 4000 });
        } catch { hasHead = false; }
        // 没东西可提交(空文件夹 / 内容全被 .gitignore 挡掉)且仓库还没有 HEAD 时建空提交:
        // 基线的唯一要求是 HEAD 存在(worktree 与回滚探测都只看 HEAD)。此前这种情况直接
        // 静默返回 ok,HEAD 永远不出现 → 横幅永久循环(用户实测:空项目文件夹 + 上层零
        // 提交仓库)。已经有 HEAD 的仓库不造空提交,免得往正常历史里塞噪音。
        if (staged || !hasHead) {
          await gitIn(cwd, ['commit', ...(staged ? [] : ['--allow-empty']), '-m', message], {
            timeout: 30000,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'claude-gui',
              GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'gui@claude',
              GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'claude-gui',
              GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'gui@claude',
            },
          });
          committed = true;
          const rev = await gitIn(cwd, ['rev-parse', 'HEAD'], { timeout: 4000 });
          sha = rev.stdout.trim();
        }
      } catch (err) {
        baselineWarning = 'commit 失败:' + digest(err);
      }
    }

    res.json({ ok: true, already, committed, sha, baselineWarning });
  } catch (err) {
    // r243:门禁因权限失败拒绝 → 分叉点上 git init 被系统拒绝时那份 400 no-disk-access。
    if (err.accessDenied) return res.status(400).json(classifyGitInitError(GATE_ACCESS_DENIED));
    res.status(err.status || 400).json({ error: err.message });
  }
});

export default router;
