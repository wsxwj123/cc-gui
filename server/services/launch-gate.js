// r249a 起命令行与起 git 的统一入口(方案 1.2 与主会话定稿补充第 1 条)。
// · 命令行:开发包会话(cliQuery)、子进程(cliSpawnOptions,由 chat.js 的 claudeSpawn 调)、伪终端(assertCliCwd)一律要求工作目录
//   已信任或属 CC-GUI 自有目录,不分设置来源与 strictMcpConfig(主会话定稿补充第 1 条:标记实验没覆盖 git 过滤器,未信任目录里
//   一律不起);不给工作目录的一律放到 CC-GUI 自有空目录起,不在后端当前目录或家目录起。唯一例外是信任探测子命令
//   `workspace-trust --json`,由 workspace-trust.js 直接起(2.1.341 起它不执行目录里的东西)。
// · 这里的检查是同步的,只认本次运行已判定过的结果(isTrustedSync)。要在工作区里起内部进程的调用方(回退校验、文件还原的续接
//   进程)先 await workspaceTrustGate(cwd):未信任时回 403,已信任时顺带把判定写进缓存,同步检查随之放行。
// · git:gitIn(cwd, args)。不执行仓库配置(fsmonitor、过滤器、diff 驱动)的只读子命令随时可跑,其余要求工作区已信任;
//   本次运行未判定为已信任时,放行的子命令在关掉部分克隆按需取对象的环境里跑(见 gitIn)。
// tests/unit/check-r249a-launch-gate-scan.mjs 扫描绕过这两个入口的直接调用。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { isTrustedSync, isWorkspaceTrusted, notTrustedBody, noLazyFetchEnv } from './workspace-trust.js';
import { ownEmptyDir } from '../utils/own-empty-dir.js';
import { killTreeByPidAsync } from '../utils/process-tree.js';
import { stripWin32LongPrefix, realpathNative } from '../utils/safe-path.js';

const execFileP = promisify(execFile);

/**
 * r366 M7: 受控硬超时 Git 子进程执行器：使用 spawn 并在超时或 AbortSignal 触发时经 killTreeByPidAsync 强杀整棵进程树，
 * 避免 Windows 或 Git 钩子派生孙进程残留并长时间占用 .git/index.lock。
 */
function runGitSpawnWithTreeKill(fullArgs, execOpts = {}) {
  const {
    timeout = 0,
    signal = null,
    env = process.env,
    maxBuffer = 10 * 1024 * 1024,
    windowsHide = true,
  } = execOpts;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Git command aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      reject(err);
      return;
    }

    const child = spawn('git', fullArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide,
      env,
      detached: process.platform !== 'win32',
    });

    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let overflowed = false;
    let timer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };

    const terminateTree = () => {
      if (child.pid) {
        void killTreeByPidAsync(child.pid, { escalateMs: 3000 }).catch(() => {});
      } else {
        try { child.kill('SIGKILL'); } catch {}
      }
    };

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      aborted = true;
      terminateTree();
      const err = new Error('Git command aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      err.killed = true;
      err.stdout = Buffer.concat(outChunks, outLen).toString('utf8');
      err.stderr = Buffer.concat(errChunks, errLen).toString('utf8');
      finishError(err);
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(timeout) && timeout > 0) {
      timer = setTimeout(() => {
        timer = null;
        timedOut = true;
        terminateTree();
        const err = new Error(`Git command timed out after ${timeout}ms`);
        err.code = 'ETIMEDOUT';
        err.killed = true;
        err.signal = 'SIGTERM';
        err.stdout = Buffer.concat(outChunks, outLen).toString('utf8');
        err.stderr = Buffer.concat(errChunks, errLen).toString('utf8');
        finishError(err);
      }, timeout);
      timer.unref?.();
    }

    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      outLen += chunk.length;
      if (outLen > maxBuffer) {
        overflowed = true;
        terminateTree();
        const err = new Error('stdout maxBuffer length exceeded');
        err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        finishError(err);
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk) => {
      if (settled) return;
      errLen += chunk.length;
      if (errLen > maxBuffer) {
        overflowed = true;
        terminateTree();
        const err = new Error('stderr maxBuffer length exceeded');
        err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        finishError(err);
        return;
      }
      errChunks.push(chunk);
    });

    child.on('error', (err) => {
      finishError(err);
    });

    child.on('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(outChunks, outLen).toString('utf8');
      const stderr = Buffer.concat(errChunks, errLen).toString('utf8');
      if (code === 0 && !timedOut && !aborted && !overflowed) {
        resolve({ stdout, stderr });
        return;
      }
      const err = new Error(stderr.trim() || `git exited with code ${code ?? sig ?? 'unknown'}`);
      err.code = timedOut ? 'ETIMEDOUT' : (aborted ? 'ABORT_ERR' : code);
      err.signal = sig || null;
      err.killed = timedOut || aborted || Boolean(sig);
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });
  });
}

/** 未信任时抛出的错误:code = WORKSPACE_NOT_TRUSTED,status 403,body 为统一返回体。 */
export function notTrustedError(cwd) {
  const body = notTrustedBody(null, { directory: typeof cwd === 'string' ? cwd : null });
  return Object.assign(new Error(body.error), { code: 'WORKSPACE_NOT_TRUSTED', status: 403, body });
}

// CC-GUI 自有空目录(~/.claude-gui/native-catalog,0700、不是链接、属主是本人;与清单进程的中立目录同一个)。实现在
// utils/own-empty-dir.js(底层模块直接导入它,避免循环导入),这里转出,路由与单测照旧从统一入口取。
export { ownEmptyDir };

const realOrNull = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};
// CC-GUI 自己建、并在里面起命令行的目录 ~/.claude-gui/<名>(都经 utils/own-empty-dir.js 建好并校验),各自的调用点:
// · native-catalog:自有空目录 ownEmptyDir()(不带工作区的命令行调用、开发包会话没给 cwd 时);原生清单的中立目录
//   (native-catalog.js 的 prepareNeutralDir)也是它;
// · compact:整理摘要,每次调用在它下面建 <pid>-<uuid> 子目录再起命令行(routes/session-history.js);
// · official-query:官方能力查询(utils/cli-official.js);
// · side-branch-summary:支线会话一次性安全摘要(routes/side-branches.js),每次调用在它下面建 sum-<uuid> 空子目录再起命令行。
// 新加的自有目录要同步列进来;没列进来的按未信任处理(拒绝,方向安全)。
const OWN_DIR_NAMES = ['native-catalog', 'compact', 'official-query', 'side-branch-summary'];
/**
 * 属 CC-GUI 自有目录:OWN_DIR_NAMES 里的目录本身或其子目录(整理摘要的每次调用目录在 compact 之下),按真实路径比较。
 * ~/.claude-gui 本身与其下别的目录不算:皮肤包 skins/<名> 是第三方压缩包解出来的,里面的 .claude/settings.json 钩子不能
 * 因为放在 ~/.claude-gui 下就被执行(r249a 安全复审第三轮建议 2)。系统临时目录里的固定名字也不算:多人共用的 /tmp 里别的
 * 本机用户可以预先建好(安全复审建议 2)。自有目录本身被换成链接时,链接目标不在「~/.claude-gui 的真实路径/<名>」之下,也不算。
 */
export function isOwnDir(cwd) {
  const real = typeof cwd === 'string' && cwd ? realOrNull(cwd) : null;
  if (!real) return false;
  const base = realOrNull(path.join(os.homedir(), '.claude-gui'));
  return !!base && OWN_DIR_NAMES.some((name) => inside(real, path.join(base, name)));
}

/** 起命令行前的同步检查:工作目录已信任(本次运行已判定过)或属 CC-GUI 自有目录,否则抛 WORKSPACE_NOT_TRUSTED。 */
export function assertCliCwd(cwd) {
  if (isOwnDir(cwd) || isTrustedSync(cwd)) return;
  throw notTrustedError(cwd);
}

/** 开发包会话的统一入口:没给 cwd 时放到 CC-GUI 自有空目录;工作目录未信任且不属 CC-GUI 自有目录时抛 WORKSPACE_NOT_TRUSTED。 */
export function cliQuery(params, queryImpl = sdkQuery) {
  const options = { ...(params?.options || {}) };
  if (!options.cwd) options.cwd = ownEmptyDir();
  assertCliCwd(options.cwd);
  return queryImpl({ ...params, options });
}

/** 子进程方式起命令行的选项检查(chat.js 的 claudeSpawn 第一步调用):没给 cwd 时放到 CC-GUI 自有空目录。 */
export function cliSpawnOptions(opts) {
  const o = { ...(opts || {}) };
  if (!o.cwd) o.cwd = ownEmptyDir();
  assertCliCwd(o.cwd);
  return o;
}

// 未信任时也放行的 git 参数形态(args 不含 -C <目录>),按完整形态逐条列出,每条对应本仓库的调用点。按子命令名放行不够:
// 仓库配置 log.showSignature + gpg.program 会让 `git log` 起签名程序,branch.sort=signature 会让列分支的 `git branch` 也起
// (r249a 安全审查致命 1,本机 git 2.50 实测;命令行上再加 --sort 也挡不住)。只收实测不执行仓库配置里程序的只读形态:
// 不读索引(fsmonitor)、不出补丁(外部 diff / textconv)、不改引用(引用事务钩子;branch -D、两个参数的 symbolic-ref 不收);
// 读提交内容的 log 一律带 --no-show-signature,列分支改用不读 branch.sort 的 for-each-ref。不再接受前置的 `-c 键=值`。
// 部分克隆仓库里读到缺失的提交会按需取对象并起程序,按形态挡不住,由 gitIn 给子进程的环境关掉(安全复审致命 1)。
const COMMIT_LINE_FORMAT = '--format=%H%x09%ct%x09%s';
// refs/heads/<分支名>:分支名可含中文;不收空白、修订语法字符与 `..`(范围由 isRange 拆开再判)
const isBranchRef = (s) => typeof s === 'string' && s.length > 11 && s.startsWith('refs/heads/')
  && !s.includes('..') && !/[\s~^:?*[\\]/.test(s);
// POST /worktree 的 base:与 worktree.js 的 isValidBaseRef 同口径,后接 ^{commit}
const isCommitPeel = (s) => typeof s === 'string' && /^(?!-)[A-Za-z0-9._/-]+\^\{commit\}$/.test(s);
const isRangeSide = (s) => s === 'HEAD' || s === '@{u}' || isBranchRef(s);
const isRange = (s) => {
  if (typeof s !== 'string') return false;
  const sides = s.split('..');
  return sides.length === 2 && sides.every(isRangeSide);
};
const UNTRUSTED_GIT_SHAPES = [
  ['rev-parse', '--show-toplevel'], // git.js
  ['rev-parse', '--is-inside-work-tree'], // settings.js probeGitState
  ['rev-parse', '--git-common-dir'], // worktree.js findGitRoot
  ['rev-parse', 'HEAD'],
  ['rev-parse', '--verify', '--quiet', isCommitPeel], // POST /worktree 的 base
  ['rev-parse', '--verify', '--quiet', isBranchRef], // POST /worktree 新分支是否已存在
  ['rev-parse', '--verify', '--quiet', '@{u}'], // /worktree/commits
  ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], // 合并失败后的核对
  ['branch', '--show-current'],
  ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], // GET /worktree 的分支下拉
  ['symbolic-ref', '--short', '-q', 'HEAD'], // 只读;带两个参数的写法会改引用
  ['worktree', 'list', '--porcelain'],
  ['rev-list', '--count', isRange], // 领先 / 落后计数
  ['log', '-1', '--no-show-signature', COMMIT_LINE_FORMAT], // GET /worktree 每棵树的最近一次提交
  ['log', '--no-show-signature', COMMIT_LINE_FORMAT, isRange, '-n', '50'], // /worktree/commits
  ['log', '--no-show-signature', COMMIT_LINE_FORMAT, '-n', '20'],
];
const matchShape = (shape, args) => shape.length === args.length
  && shape.every((p, i) => (typeof p === 'function' ? p(args[i]) : p === args[i]));
/** args(不含 -C <目录>)是否与 UNTRUSTED_GIT_SHAPES 里的某一条形态完全一致(逐个参数、个数相同)。 */
export function isSafeGitArgs(args) {
  if (!Array.isArray(args)) return false;
  return UNTRUSTED_GIT_SHAPES.some((shape) => matchShape(shape, args));
}

/**
 * git 的统一入口:git -C <cwd> <args>,返回 { stdout, stderr }。
 * · 本次运行已判定 cwd 已信任(isTrustedSync,不起探测):照常跑。
 * · 否则形态在白名单(UNTRUSTED_GIT_SHAPES)里的照样放行,但子进程环境关掉部分克隆的按需取对象(noLazyFetchEnv):白名单里读提交
 *   的形态(rev-parse X^{commit}、rev-list --count、三种 log)遇到缺失的提交会自动从 promisor 远端取,经仓库配置的
 *   remote.<名>.uploadpack 或 core.sshCommand 起程序(r249a 安全复审致命 1)。读提交的路由先判定信任(GET /worktree 与
 *   requireWorktree),已信任的调用因此照常按需取对象。
 * · 其余形态要求 cwd 已信任,否则抛 WORKSPACE_NOT_TRUSTED。
 */
export async function gitIn(cwd, args, opts = {}) {
  const { killTreeOnTimeout = false, ...restOpts } = opts || {};
  const execOpts = { windowsHide: true, ...restOpts };
  const run = (o) => (killTreeOnTimeout
    ? runGitSpawnWithTreeKill(['-C', cwd, ...args], o)
    : execFileP('git', ['-C', cwd, ...args], o));
  if (isTrustedSync(cwd)) return run(execOpts);
  if (isSafeGitArgs(args)) return run({ ...execOpts, env: noLazyFetchEnv(restOpts.env || process.env) });
  if (!(await isWorkspaceTrusted(cwd))) throw notTrustedError(cwd);
  return run(execOpts);
}

/**
 * r249b:读 git 全局配置的一项(`git config --global --get <key>`),不带工作区:在 CC-GUI 自有空目录起,GIT_CEILING_DIRECTORIES
 * 设为它的上级,git 不往上找仓库、不读任何仓库配置;同样关掉按需取对象。值原样返回(不展开 ~);没设(git 退出码 1)→ null;
 * git 不可用、超时等其余错误抛出,由调用方决定怎么处理。
 */
export async function gitGlobalConfigGet(key, { env = process.env, timeoutMs = 5000 } = {}) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9.-]+$/.test(key)) throw new TypeError('gitGlobalConfigGet:key 不合规');
  const cwd = ownEmptyDir();
  const childEnv = { ...noLazyFetchEnv(env), GIT_CEILING_DIRECTORIES: path.dirname(cwd) };
  try {
    const { stdout } = await execFileP('git', ['config', '--global', '--get', key], { cwd, env: childEnv, timeout: timeoutMs, windowsHide: true, encoding: 'utf8' });
    const v = String(stdout).replace(/\r?\n$/, '');
    return v === '' ? null : v;
  } catch (e) {
    if (e?.code === 1) return null;
    throw e;
  }
}

/**
 * 构造空目录初始化专用的隔离环境变量：
 * - 关掉部分克隆按需取对象（noLazyFetchEnv）；
 * - 按大小写不敏感剔除所有异写旧键（如 Windows 下的 `git_ceiling_directories`）；
 * - Windows 下剥离 `\\?\` 长路径前缀后将 `GIT_CEILING_DIRECTORIES` 钉在父目录，截断上层仓库查找。
 */
export function buildGitInitEmptyDirEnv(realDir, { env = process.env, platform = process.platform } = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const cleanReal = platform === 'win32' ? stripWin32LongPrefix(realDir) : realDir;
  const base = noLazyFetchEnv(env);
  const childEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (k.toUpperCase() !== 'GIT_CEILING_DIRECTORIES') childEnv[k] = v;
  }
  childEnv.GIT_CEILING_DIRECTORIES = pathApi.dirname(cleanReal);
  return childEnv;
}

/**
 * r329c: 仅针对本次新建的全新空目录执行 `git init` 的受控异步专用出口。
 * 强校验：目标必须存在、非符号链接、是目录、严格为空目录且非文件系统根；
 * Windows 下剥离 `\\?\` 长路径前缀，子进程使用 noLazyFetchEnv 与清洗后的 GIT_CEILING_DIRECTORIES，
 * 并经参数数组 `['-C', real, 'init']` 执行。
 */
export async function gitInitNewEmptyDir(dir, { timeout = 8000, env = process.env, platform = process.platform } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw Object.assign(new Error('目标路径无效'), { code: 'EINVAL' });
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const lst = await fsp.lstat(dir);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw Object.assign(new Error('目标路径不是普通目录'), { code: 'ENOTDIR' });
  }
  const entries = await fsp.readdir(dir);
  if (entries.length !== 0) {
    throw Object.assign(new Error('目标目录非空，拒绝通过空目录专用通道初始化'), { code: 'ENOTEMPTY' });
  }
  const rawReal = await realpathNative(dir);
  const real = platform === 'win32' ? stripWin32LongPrefix(rawReal) : rawReal;
  if (pathApi.parse(real).root === real) {
    throw Object.assign(new Error('禁止在文件系统根目录初始化仓库'), { code: 'EPERM' });
  }
  const childEnv = buildGitInitEmptyDirEnv(real, { env, platform });
  return execFileP('git', ['-C', real, 'init'], { timeout, windowsHide: true, env: childEnv });
}
