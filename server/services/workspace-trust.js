// r249a 信任此工作区:判定(trustOf)、写入(trustWorkspace)、快照(ensureTrustInit,只在后端启动入口调用)。
// 信任记在命令行配置 .claude.json 的 projects[根].hasTrustDialogAccepted;根 = 命令行 `workspace-trust --json` 报的 root(git 内,
// 主仓根)或 directory(git 外)。命令行低于 2.1.341 或取不到版本时不调子命令,只认、只写 CC-GUI 自己的记录(根按 directory 算)。
// CC-GUI 自己的记录在 ~/.claude-gui/workspace-trust.json:legacy = 升级后首次启动时侧栏已有的工作区(按 directory),
// ccGui = 用户在 CC-GUI 里点过信任、命令行不认或版本低时记下的根;家目录只在本次运行内有效(sessionRun,不落盘)。
// 快照与落盘只在后端启动入口(server/index.js 在 listen 之前 await ensureTrustInit())执行一次;判定路径只读记录文件,文件不在按空表,
// 不拍快照、不写文件 —— 载入本模块做判定的单测与脚本不会在当前家目录的数据目录里写出记录文件。
// 后端写 .claude.json 一律走 updateClaudeConfig:与命令行同一把目录锁(配置路径.lock,不解析链接)、锁内重读、临时文件 + rename。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveClaude, claudeExecSpec, parseCliVersion, versionAtLeast as versionAtLeastTuple } from '../utils/claude-resolver.js';
import { cleanChildEnv } from '../utils/child-env.js';
import { registeredCwdOnDisk, isWindowsNetworkPath, checkWorkspacePath, isPathInsideWith, stripWin32LongPrefix } from '../utils/safe-path.js';
import { ownEmptyDir } from '../utils/own-empty-dir.js';
import { readRegularFileCapped } from '../utils/read-capped.js';
import { atomicWriteText } from '../utils/atomic-json.js';

export const TRUST_MIN_CLI = [2, 1, 341];
const PROBE_TIMEOUT_MS = 2000;
const VERSION_TIMEOUT_MS = 5000;
export const VERSION_TTL_MS = 60_000;
// 取不到版本(超时、出错、输出认不出)多半是一时的:Windows 首次运行时杀毒软件扫描超过 5 秒、命令行正被升级替换。这种结果
// 只缓存 5 秒(r249a 裁判建议 2):紧挨着的一批判定(侧栏一次载入几个工作区、弹框前的查询)共用这一次结果,不各起一个可能要
// 等满 5 秒超时的进程;过后就重取,不会一整分钟都按「版本未知」只认、只写 CC-GUI 自己的记录(那期间点「信任」不写命令行配置,
// 根也按目录本身算)。取 5 秒与单次取版本的限时相同:一直取不到时,每次重取之间至少隔开一次取版本可能花掉的时间。
export const VERSION_FAIL_TTL_MS = 5_000;
export const LOCK_RETRY_MS = 50;
export const LOCK_WAIT_MS = 5000;
export const LOCK_STALE_MS = 10_000;
const realpathNative = promisify(fs.realpath.native);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TrustError extends Error {
  constructor(code, status, message) { super(message); this.code = code; this.status = status; }
}
const MESSAGES = {
  CONFIG_LOCKED: '命令行配置正被占用(5 秒内没拿到锁),请稍后重试。',
  CONFIG_UNREADABLE: '命令行配置不是可读的 JSON 对象,未写入。',
  WRITE_FAILED: '写入信任记录失败,原文件未改动。',
  TRUST_SCOPE_CHANGED: '信任范围已变化,请重新确认。',
  NOT_TRUSTED: '此工作区未信任，需先确认信任后再使用。',
};

/** 路径比较键:macOS / Linux 原样,Windows 剥离 \\?\ 长路径前缀并转小写(盘符、大小写不敏感)。 */
export function trustKey(p, platform = process.platform) {
  const s = String(p);
  return platform === 'win32' ? stripWin32LongPrefix(s).toLowerCase() : s;
}
/** 命令行配置文件:$CLAUDE_CONFIG_DIR/.claude.json,没设时 ~/.claude.json。 */
export function claudeConfigPath(env = process.env, home = os.homedir()) {
  const dir = env.CLAUDE_CONFIG_DIR;
  return typeof dir === 'string' && dir && path.isAbsolute(dir) ? path.join(dir, '.claude.json') : path.join(home, '.claude.json');
}
const recordPath = () => path.join(os.homedir(), '.claude-gui', 'workspace-trust.json');

/** 「2.1.341 (Claude Code)」→ [2,1,341];认不出 null(复用 claude-resolver.js 唯一实现)。 */
export { parseCliVersion };
export function versionAtLeast(v, min = TRUST_MIN_CLI) {
  return versionAtLeastTuple(v, min);
}

// ── 运行期状态 ───────────────────────────────────────────────────────────────────────────────
const trustedCache = new Map(); // trustKey(directory) → 已信任的判定结果(缓存到本次运行结束)
const managedWorktreeInternal = new Map(); // trustKey(wtReal) → trustKey(mainRootReal)，仅限内部自动化受控 4 条件核验写入，绝不给外部 HTTP 放行
const inflight = new Map();
const sessionRun = new Set(); // 本次运行里点过信任的家目录
let records = { legacy: new Set(), ccGui: new Set(), snapshotAt: null };
let initPromise = null; // 启动入口 ensureTrustInit:读记录,不存在时拍快照并落盘
let loadPromise = null; // 判定路径 loadTrustRecords:只读
let versionCache = { bin: null, at: 0, value: null };

function execOut(spec, opts) {
  return new Promise((resolve) => {
    execFile(spec.file, spec.args, { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024, ...opts, ...spec.opts },
      (err, stdout) => resolve(err ? null : String(stdout || '')));
  });
}
/** 当前解析到的命令行版本:取到的 60 秒内复用;取不到返回 null,只复用 VERSION_FAIL_TTL_MS(5 秒)。 */
export async function cliVersion() {
  const bin = resolveClaude()?.path || null;
  if (!bin) return null;
  const ttl = versionCache.value ? VERSION_TTL_MS : VERSION_FAIL_TTL_MS;
  if (versionCache.bin === bin && Date.now() - versionCache.at < ttl) return versionCache.value;
  let out = null;
  // `--version` 不读任何设置;仍在 CC-GUI 自有空目录起,不在家目录或后端当前目录起。自有空目录不可用 → 按取不到版本
  try { out = await execOut(claudeExecSpec(bin, ['--version']), { timeout: VERSION_TIMEOUT_MS, env: cleanChildEnv(), cwd: ownEmptyDir() }); } catch { /* 同上 */ }
  versionCache = { bin, at: Date.now(), value: parseCliVersion(out) };
  return versionCache.value;
}
// 未信任目录里起的进程(信任探测、gitIn 放行的只读形态)关掉部分克隆的按需取对象(r249a 安全复审致命 1):仓库配置
// extensions.partialClone 指向 promisor 远端时,git 读到缺失的对象会自动去取,经 remote.<名>.uploadpack 或 core.sshCommand
// 起任意程序。GIT_NO_LAZY_FETCH=1(git 2.44 起认)不取;GIT_ALLOW_PROTOCOL=none 禁用全部传输协议,旧版 git 也认,且压过
// 仓库配置的 protocol.*.allow。不用 --no-lazy-fetch 参数:旧版 git 不认这个选项,整条命令报错。
// Windows 的环境变量名不分大小写:先去掉任意大小写写法的同名旧值,子进程只拿到这里的取值。返回新对象,不改 base。
const NO_LAZY_FETCH_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
export function noLazyFetchEnv(base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base || {})) {
    if (!Object.hasOwn(NO_LAZY_FETCH_ENV, k.toUpperCase())) env[k] = v;
  }
  return { ...env, ...NO_LAZY_FETCH_ENV };
}
/**
 * 原生读法:以 directory 为工作目录跑 `claude workspace-trust --json`(2 秒限时、干净环境)。2.1.341 起它不执行目录里的东西
 * (钩子、apiKeyHelper、.mcp.json、fsmonitor 实测都无标记),是唯一允许在未信任目录起的命令行进程。超时、非零退出、输出非 JSON → null。
 */
async function probeNative(directory) {
  const bin = resolveClaude()?.path || null;
  if (!bin) return null;
  // Windows:探测以未信任目录为工作目录,cmd.exe(.cmd 垫片里按裸名找 node)与命令行自己按裸名找程序时默认先查当前目录,
  // 带上这个变量让它们跳过当前目录(r249a 安全审查重要 3;其它平台上没有作用)。命令行在目录里跑的 git 同样不按需取对象(复审致命 1)
  const env = { ...noLazyFetchEnv(cleanChildEnv()), NoDefaultCurrentDirectoryInExePath: '1' };
  const out = await execOut(claudeExecSpec(bin, ['workspace-trust', '--json']), { cwd: directory, timeout: PROBE_TIMEOUT_MS, env });
  if (out === null) return null;
  try {
    const j = JSON.parse(out.trim());
    return j && typeof j === 'object' && !Array.isArray(j) && typeof j.trusted === 'boolean' ? j : null;
  } catch { return null; }
}

async function realHome() { try { return await realpathNative(os.homedir()); } catch { return os.homedir(); } }

async function compute(directory) {
  const home = await realHome();
  const gateOn = versionAtLeast(await cliVersion());
  let root = directory;
  let nativeTrusted = false;
  let inGit = false;
  let nativeCheck = gateOn ? 'failed' : 'skipped';
  if (gateOn) {
    const out = await probeNative(directory);
    if (out) {
      nativeCheck = 'ok';
      nativeTrusted = out.trusted === true;
      inGit = typeof out.root === 'string';
      if (typeof out.root === 'string' && path.isAbsolute(out.root)) root = out.root;
    }
  }
  const k = trustKey(directory);
  const isHome = k === trustKey(home);
  const rootIsHome = !isHome && trustKey(root) === trustKey(home);
  let source = null;
  if (nativeTrusted) source = 'native';
  else if (isHome && sessionRun.has(k)) source = 'session-run';
  else if (!isHome && records.legacy.has(k)) source = 'legacy';
  else if (!isHome && records.ccGui.has(trustKey(root))) source = 'cc-gui';
  return { trusted: !!source, source, directory, root, isHome, rootIsHome, inGit, configPath: claudeConfigPath(), nativeCheck };
}

// Windows 网络共享形态(\\主机\共享、//主机/共享、\\?\UNC\…)的工作目录:判定一律按未信任,不 stat、不取真实路径、不起探测
// 进程 —— 这三样都会连到路径里的主机。判定标准与各入口现用的 isWindowsNetworkPath 相同;入口漏判时由这里兜住。
// 非绝对路径(含空串、非字符串)同样直接按未信任返回:相对路径会按后端进程的工作目录解析,在任意目录 stat、起探测
// (r249a 安全审查建议 1;远程控制等入口的信任判定排在路径门禁之前,由这里挡住)。Windows 只认带盘符的绝对路径。
// platform 可注入只为单测在非 Windows 上覆盖这条路。
const untrustedWithoutProbe = (cwd) => ({
  trusted: false, source: null, directory: String(cwd), root: String(cwd), isHome: false, rootIsHome: false, inGit: false,
  configPath: claudeConfigPath(), nativeCheck: 'failed',
});
const skipJudgment = (cwd, platform) => typeof cwd !== 'string' || isWindowsNetworkPath(cwd, platform)
  || !(platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(cwd) : cwd.startsWith('/'));

/**
 * 判定一个工作目录是否已信任。返回 { trusted, source, directory, root, isHome, rootIsHome, configPath, nativeCheck };
 * source:native | legacy | cc-gui | session-run | null。已信任的结果缓存到本次运行结束(fresh:true 重算)。
 * Windows 网络共享形态直接返回未信任(nativeCheck 'failed',不碰盘、不起进程);
 * 其余 cwd 取不到真实路径或不是目录时抛错(调用方按未信任处理)。
 */
export async function trustOf(cwd, { fresh = false, platform = process.platform } = {}) {
  if (skipJudgment(cwd, platform)) return untrustedWithoutProbe(cwd);
  await loadTrustRecords();
  const directory = await realpathNative(String(cwd));
  if (!(await fsp.stat(directory)).isDirectory()) throw new Error('not a directory');
  const k = trustKey(directory);
  if (!fresh && trustedCache.has(k)) return trustedCache.get(k);
  if (!fresh && inflight.has(k)) return inflight.get(k);
  const p = compute(directory).then((info) => {
    if (info.trusted) trustedCache.set(k, info);
    else {
      trustedCache.delete(k);
      for (const [wtK, mainK] of managedWorktreeInternal.entries()) {
        if (mainK === k) managedWorktreeInternal.delete(wtK);
      }
    }
    return info;
  }).finally(() => { if (inflight.get(k) === p) inflight.delete(k); });
  if (!fresh) inflight.set(k, p);
  return p;
}

/** 已信任 → true;未信任、Windows 网络共享形态或判定出错 → false。 */
export async function isWorkspaceTrusted(cwd, { platform = process.platform } = {}) {
  if (skipJudgment(cwd, platform)) return false;
  try { return (await trustOf(cwd, { platform })).trusted; } catch { return false; }
}

/**
 * r333: 校验目录本身（或其目录祖先，绝不经 .git 指针跳转至兄弟主仓）是否被显式登记为已信任。
 * 用于非受管外部 Worktree 的双信任核验，纯只读 FS + 内存表，零 git / claude 子进程派生。
 */
export async function isDirectoryDirectlyTrusted(cwd, { platform = process.platform, configPath = claudeConfigPath() } = {}) {
  if (skipJudgment(cwd, platform)) return false;
  await loadTrustRecords();
  let directory;
  try {
    const raw = await realpathNative(String(cwd));
    directory = platform === 'win32' ? stripWin32LongPrefix(raw) : raw;
    if (!(await fsp.stat(directory)).isDirectory()) return false;
  } catch {
    return false;
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const home = await realHome();
  const homeKey = trustKey(home, platform);

  // 检查 CC-GUI 内存与落盘记录（legacy / ccGui / sessionRun）
  const selfKey = trustKey(directory, platform);
  if (selfKey === homeKey && sessionRun.has(selfKey)) return true;
  if (selfKey !== homeKey) {
    for (let d = directory; ;) {
      const dk = trustKey(d, platform);
      if (dk !== homeKey && (records.legacy.has(dk) || records.ccGui.has(dk))) return true;
      const parent = pathMod.dirname(d);
      if (parent === d) break;
      d = parent;
    }
  }

  // 检查命令行配置 .claude.json 的 projects[dir].hasTrustDialogAccepted === true（仅沿目录祖先向上，不跟 .git 指针跳主仓）
  try {
    const target = await configTarget(configPath);
    const { obj } = await readConfigObject(target);
    const projects = isPlainObject(obj?.projects) ? obj.projects : null;
    if (projects) {
      const trustedKeys = new Set();
      for (const [k, v] of Object.entries(projects)) {
        if (v && typeof v === 'object' && v.hasTrustDialogAccepted === true) {
          trustedKeys.add(trustKey(k, platform));
        }
      }
      if (selfKey !== homeKey) {
        for (let d = directory; ;) {
          const dk = trustKey(d, platform);
          if (dk !== homeKey && trustedKeys.has(dk)) return true;
          const parent = pathMod.dirname(d);
          if (parent === d) break;
          d = parent;
        }
      }
    }
  } catch { /* 读取失败按未直接信任 */ }
  return false;
}

/**
 * r333: 仅限通过纯 FS 双向互指与主仓已信任核验的受管 Worktree 调用，写入进程内托管映射表，
 * 供 launch-gate 的 isTrustedSync 放行对该受管工作树执行 git status / 启动会话。
 * 绝不写盘、绝不给未信任主仓或伪造路径放行。
 */
export function recordTrustedManagedWorktree(wtReal, mainRootReal, platform = process.platform) {
  if (typeof wtReal !== 'string' || !wtReal || typeof mainRootReal !== 'string' || !mainRootReal) return false;
  const wtKey = trustKey(wtReal, platform);
  const mainKey = trustKey(mainRootReal, platform);
  if (!wtKey || !mainKey) return false;
  managedWorktreeInternal.set(wtKey, mainKey);
  return true;
}

/**
 * r366 / r373: 幂等撤销单个派生受管 Worktree 的进程内托管信任（同时清理词法与 realpath 键，绝不撤销主仓根，绝不写盘）。
 */
export function revokeTrustedManagedWorktree(wtReal, { mainRootReal = null, platform = process.platform } = {}) {
  if (typeof wtReal !== 'string' || !wtReal) return false;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const collectKeys = (p) => {
    const keys = new Set();
    if (typeof p !== 'string' || !p) return keys;
    const rawKey = trustKey(p, platform);
    if (rawKey) keys.add(rawKey);
    try {
      const resolvedKey = trustKey(pathMod.resolve(stripWin32LongPrefix(p)), platform);
      if (resolvedKey) keys.add(resolvedKey);
    } catch {}
    if (!skipJudgment(p, platform)) {
      try {
        const real = fs.realpathSync.native(p);
        const realKey = trustKey(real, platform);
        if (realKey) keys.add(realKey);
      } catch {}
    }
    return keys;
  };
  const mainKeys = collectKeys(mainRootReal);
  const wtKeys = collectKeys(wtReal);
  let removed = false;
  for (const k of wtKeys) {
    if (mainKeys.has(k)) continue;
    if (managedWorktreeInternal.delete(k)) removed = true;
  }
  return removed;
}

/** 同步版(只看本次运行已知的结果:缓存、快照、家目录本次运行),给起进程的统一入口兜底用;不起子命令。 */
export function isTrustedSync(cwd, { platform = process.platform, realpathSyncFn = fs.realpathSync.native } = {}) {
  if (skipJudgment(cwd, platform)) return false; // 网络共享形态与非绝对路径:不取真实路径
  let directory;
  try {
    const raw = realpathSyncFn(String(cwd));
    directory = platform === 'win32' ? stripWin32LongPrefix(raw) : raw;
  } catch { return false; }
  const k = trustKey(directory, platform);
  if (trustedCache.has(k) || records.legacy.has(k) || sessionRun.has(k)) return true;
  const isMainTrusted = (mk) => !!mk && (trustedCache.has(mk) || records.legacy.has(mk) || sessionRun.has(mk));
  if (isMainTrusted(managedWorktreeInternal.get(k))) return true;
  // r333: 支持已登记受管 Worktree 及其严格子目录（按 pathMod.dirname 逐级上溯，防同前缀 wt-1 误中 wt-10）
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let cur = directory;
  for (;;) {
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
    cur = parent;
    if (isMainTrusted(managedWorktreeInternal.get(trustKey(cur, platform)))) return true;
  }
  return false;
}

/**
 * r300 (F5): 内部受控 4 条件托管 Worktree 信任核验（仅限 chat.js INTERNAL_TURN 自动化上下文及内部 Worktree 状态读取调用）。
 * 外部 HTTP 路由不可触发此放行（trustOf / workspaceTrustGate / isWorkspaceTrusted 绝不读 managedWorktreeInternal）。
 * 4 条件全部同时满足才放行：
 *   1. 真实路径前缀封闭：wtReal 严格位于 `<mainRootReal父>/<mainRootReal名>-worktrees/auto-*` 直接子目录下（防仓外软链逃逸）；
 *   2. 标准路径门禁：checkWorkspacePath(wtPath, { requireCanonical: true, legacy: true, mustExist: true }) 通过
 *      （若主仓位于 $HOME 之外且已登记，$HOME 外兄弟容器目录且无链接重定向时按同口径校验 mainRootReal）；
 *   3. Git 注册清单命中：wtReal 位于 mainRootReal 的 `worktree list --porcelain` 非 prunable 条目中；
 *   4. 主仓已信任：mainRootReal 通过 workspaceTrustGate(mainRootReal)。
 */
export async function isManagedWorktreeTrustedForInternal({
  mainCwd,
  wtPath,
  platform = process.platform,
  findGitRootFn,
  listWorktreesFn,
  trustGateFn = workspaceTrustGate,
  checkPathFn = checkWorkspacePath,
  realpathFn = realpathNative,
  statFn = fsp.stat,
  home = os.homedir(),
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const norm = (p) => {
    const s = String(p ?? '');
    if (!s) return '';
    return platform === 'win32'
      ? path.win32.resolve(stripWin32LongPrefix(s).replace(/\//g, '\\')).toLowerCase()
      : path.posix.resolve(s.replace(/\\/g, '/'));
  };
  if (skipJudgment(mainCwd, platform) || skipJudgment(wtPath, platform)) {
    return { trusted: false, reason: 'invalid_path' };
  }

  let ops = null;
  const ensureOps = async () => {
    if (!ops) ops = await import('./worktree-ops.js');
    return ops;
  };

  let mainRoot;
  try {
    const finder = findGitRootFn || (await ensureOps()).findGitRoot;
    mainRoot = await finder(mainCwd);
  } catch {
    return { trusted: false, reason: 'git_root_error' };
  }
  if (!mainRoot) return { trusted: false, reason: 'not_git_repo' };

  const cleanReal = (r) => (platform === 'win32' ? stripWin32LongPrefix(r) : r);
  let mainRootReal;
  let wtReal;
  try {
    mainRootReal = cleanReal(await realpathFn(mainRoot));
    wtReal = cleanReal(await realpathFn(wtPath));
    if (!(await statFn(mainRootReal)).isDirectory()) return { trusted: false, reason: 'main_not_dir' };
    if (!(await statFn(wtReal)).isDirectory()) return { trusted: false, reason: 'wt_not_dir' };
  } catch {
    return { trusted: false, reason: 'realpath_failed' };
  }

  const wtKey = trustKey(wtReal, platform);
  const reject = (reason) => {
    managedWorktreeInternal.delete(wtKey);
    return { trusted: false, reason };
  };

  // 条件 1：真实路径前缀封闭（防软链逃逸 & 防多层目录穿越；同时兼容自动化 auto- 与子会话提案受管 sub- 前缀）
  const container = pathMod.resolve(mainRootReal, '..', `${pathMod.basename(mainRootReal)}-worktrees`);
  const allowedPrefixes = ['auto-', 'sub-'].map((p) => norm(pathMod.join(container, p)));
  const normWtReal = norm(wtReal);
  const normContainer = norm(container);
  const normWtParent = norm(pathMod.dirname(wtReal));
  if (normWtParent !== normContainer || !allowedPrefixes.some((p) => normWtReal.startsWith(p))) {
    return reject('prefix_mismatch');
  }

  // 条件 2：标准路径门禁（必须先过形态、网络路径、存在性与无符号链接越界）
  const pathCheck = await checkPathFn(wtPath, {
    requireCanonical: true,
    legacy: true,
    mustExist: true,
    platform,
    home,
  });
  if (!pathCheck?.ok) {
    // 若仓库本身位于 $HOME 之外（例如 Windows 其他盘 D:\proj 或外置盘，经条件 4 主仓已显式信任），
    // 其兄弟 `<repo>-worktrees/auto-*` 在尚未建会话记录时 checkWorkspacePath 返回 OUTSIDE
    // （绝非 LINK_OUTSIDE / INVALID / NETWORK / NOT_FOUND / UNRESOLVED）：
    // 仅当 wtPath 无链接重定向且主仓根不在 $HOME 内时继续进入条件 3/4 严格校验。
    const lexicalSameAsReal = norm(wtPath) === normWtReal;
    let homeReal = cleanReal(home);
    try { homeReal = cleanReal(await realpathFn(home)); } catch {}
    const mainInsideHome = isPathInsideWith(pathMod, mainRootReal, cleanReal(home))
      || isPathInsideWith(pathMod, mainRootReal, homeReal);
    if (pathCheck?.code !== 'OUTSIDE' || !lexicalSameAsReal || mainInsideHome) {
      return reject(`path_gate:${pathCheck?.code || 'failed'}`);
    }
  }

  // 条件 3：Git 注册清单命中
  let trees;
  try {
    const lister = listWorktreesFn || (await ensureOps()).listWorktrees;
    trees = await lister(mainRootReal, { platform });
  } catch {
    return reject('worktree_list_failed');
  }
  const isUnsafeWinNet = platform === 'win32' ? (await ensureOps()).isUnsafeWinNetworkPath : null;
  let registered = false;
  for (const t of Array.isArray(trees) ? trees : []) {
    if (!t || t.prunable || typeof t.path !== 'string') continue;
    if (isUnsafeWinNet?.(t.path, platform)) continue;
    let entryNorm = norm(t.path);
    if (entryNorm !== normWtReal) {
      try { entryNorm = norm(cleanReal(await realpathFn(t.path))); } catch {}
    }
    if (entryNorm === normWtReal) {
      registered = true;
      break;
    }
  }
  if (!registered) return reject('not_registered_worktree');

  // 条件 4：主仓已信任（实时 fresh 校验防 TOCTOU）
  let deny = null;
  try {
    deny = await trustGateFn(mainRootReal, { fresh: true });
  } catch {
    return reject('trust_gate_error');
  }
  if (deny) return reject('main_not_trusted');

  managedWorktreeInternal.set(wtKey, trustKey(mainRootReal, platform));
  return { trusted: true, mainRootReal, wtReal };
}

/** 未信任时的统一 403 返回体。 */
export function notTrustedBody(info, { nativeRequired = false, directory = null, canTrustInPlace } = {}) {
  const dir = info?.directory || directory || null;
  const trust = {
    directory: dir,
    root: info?.root || dir,
    isHome: !!info?.isHome,
    rootIsHome: !!info?.rootIsHome,
    nativeRequired: !!nativeRequired,
  };
  if (typeof canTrustInPlace === 'boolean') trust.canTrustInPlace = canTrustInPlace;
  return {
    ok: false, code: 'WORKSPACE_NOT_TRUSTED', error: MESSAGES.NOT_TRUSTED,
    trust,
  };
}
/** 路由用的门禁:已信任 → null;否则 { status:403, body }。nativeRequired:只认命令行里的记录(远程控制)。 */
export async function workspaceTrustGate(cwd, { nativeRequired = false, fresh = false } = {}) {
  let info = null;
  try { info = await trustOf(cwd, { fresh: nativeRequired || fresh }); } catch { /* 按未信任 */ }
  if (info && info.trusted && (!nativeRequired || info.source === 'native')) return null;
  return { status: 403, body: notTrustedBody(info, { nativeRequired, directory: typeof cwd === 'string' ? cwd : null }) };
}

// ── CC-GUI 自己的记录与快照 ─────────────────────────────────────────────────────────────────
async function atomicWrite(target, text, mode) {
  await atomicWriteText(target, text, { mode });
}
async function persistRecords() {
  const file = recordPath();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const body = { version: 1, snapshotAt: records.snapshotAt, legacy: [...records.legacy], ccGui: [...records.ccGui] };
  await atomicWrite(file, `${JSON.stringify(body, null, 2)}\n`, 0o600);
}
// r249d:快照在后端监听端口之前跑完,整次共用一个期限。会话记录里的命名管道、设备文件已在读取处跳过(safe-path.js 的
// registeredRecordOnDisk);期限兜住其余读不动的情况(卡住的网络盘等)。到期即停:已读完的目录照收,没读到的不收(按未信任,
// 不因读不出而放行);照常落盘,之后启动不重拍(「首次启动之后才出现的会话记录不算」)。卡住的那次读取留在后台,结果不再采用。
export const SNAPSHOT_TIMEOUT_MS = 10_000;
const SNAPSHOT_TIMED_OUT = Symbol('snapshot-timed-out');
/**
 * 升级后首次启动的快照:~/.claude/projects 下已登记目录的登记 cwd 取真实路径;家目录不收(命令行对家目录从不保存信任)。
 * 整次限时 timeoutMs(见 SNAPSHOT_TIMEOUT_MS),到期返回已收的部分。cwdOf 仅供单测注入(默认 registeredCwdOnDisk)。
 */
export async function snapshotLegacy({
  home = os.homedir(), projectsDir = path.join(home, '.claude', 'projects'), platform = process.platform,
  timeoutMs = SNAPSHOT_TIMEOUT_MS, cwdOf = registeredCwdOnDisk,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  // 限时做一步:结果 | null(出错)| SNAPSHOT_TIMED_OUT(到期;已到期的不再开始)
  const step = (fn) => {
    const left = deadline - Date.now();
    if (!(left > 0)) return Promise.resolve(SNAPSHOT_TIMED_OUT);
    let timer;
    const expire = new Promise((done) => { timer = setTimeout(done, left, SNAPSHOT_TIMED_OUT); });
    return Promise.race([Promise.resolve().then(fn).catch(() => null), expire]).finally(() => clearTimeout(timer));
  };
  const out = new Set();
  const partial = () => {
    console.warn(`[workspace-trust] 快照超过 ${timeoutMs} 毫秒未完成,只收已读完的 ${out.size} 个工作区,其余按未信任`);
    return [...out];
  };
  const ents = await step(() => fsp.readdir(projectsDir, { withFileTypes: true }));
  if (ents === SNAPSHOT_TIMED_OUT) return partial();
  if (!Array.isArray(ents)) return [];
  const homeReal = await step(() => realpathNative(home));
  if (homeReal === SNAPSHOT_TIMED_OUT) return partial();
  const homeKey = trustKey(typeof homeReal === 'string' ? homeReal : home, platform); // 取不到真实路径用字面
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const cwd = await step(() => cwdOf(path.join(projectsDir, ent.name))); // 读不出跳过
    if (cwd === SNAPSHOT_TIMED_OUT) return partial();
    if (typeof cwd !== 'string' || !cwd || !path.isAbsolute(cwd)) continue;
    const real = await step(() => realpathNative(cwd));
    if (real === SNAPSHOT_TIMED_OUT) return partial();
    if (typeof real !== 'string') continue;
    if (trustKey(real, platform) === homeKey) continue;
    out.add(trustKey(real, platform));
  }
  return [...out];
}
// 记录文件的读取上限:只存工作区路径,上万个也远小于它;超过按读不出处理(空表)。
const RECORD_MAX_BYTES = 16 * 1024 * 1024;
/** 读记录文件:不存在 → null;读不出或内容坏 → 空表(全部按未信任)。只读普通文件、限量读(r249d:命名管道等不会卡住启动)。 */
async function readRecordFile() {
  let text = null;
  try { text = await readRegularFileCapped(recordPath(), RECORD_MAX_BYTES); } catch (e) { if (e?.code !== 'ENOENT') text = ''; }
  if (text === null) return null;
  let j = null;
  try { j = JSON.parse(text); } catch { /* 坏 */ }
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
  return { legacy: new Set(list(j?.legacy)), ccGui: new Set(list(j?.ccGui)), snapshotAt: typeof j?.snapshotAt === 'string' ? j.snapshotAt : null };
}
/**
 * 判定路径用的载入(只读):启动入口调过就沿用它的结果;否则读记录文件,文件不在按空表 —— 不拍快照、不写文件。
 * 显式写入(POST 信任 → addCcGuiRecord)照旧落盘。
 */
function loadTrustRecords() {
  if (initPromise) return initPromise;
  if (!loadPromise) loadPromise = readRecordFile().then((r) => { if (r && !initPromise) records = r; });
  return loadPromise;
}
/**
 * 后端启动入口(只由 server/index.js 在 listen 之前 await 一次):读记录文件;不存在时拍快照并原子写入,写不了只用内存(下次启动重拍)。
 * 文件已存在不重拍,内容坏当空表。
 */
export function ensureTrustInit() {
  if (!initPromise) {
    initPromise = (async () => {
      const r = await readRecordFile();
      if (r) { records = r; return; }
      records = { legacy: new Set(await snapshotLegacy()), ccGui: new Set(), snapshotAt: new Date().toISOString() };
      try { await persistRecords(); } catch (e) { console.warn(`[workspace-trust] 快照写不进数据目录,本次只用内存 err=${e?.code || 'Error'}`); }
    })();
  }
  return initPromise;
}
async function addCcGuiRecord(root) {
  const k = trustKey(root);
  const added = !records.ccGui.has(k);
  records.ccGui.add(k);
  try { await persistRecords(); } catch {
    // 落盘失败:先撤掉这一次加进内存的记录再报错,否则回了 500 之后这个根在本次运行里仍按已信任处理(r249a 裁判建议 1)。
    // 调用之前就有的记录(来自记录文件或之前已落盘的写入)不撤
    if (added) records.ccGui.delete(k);
    throw new TrustError('WRITE_FAILED', 500, MESSAGES.WRITE_FAILED);
  }
}

// ── 写命令行配置 ────────────────────────────────────────────────────────────────────────────
async function acquireConfigLock(lockPath) {
  const t0 = Date.now();
  for (;;) {
    try { await fsp.mkdir(lockPath); return; } catch (e) {
      // 上级目录(CLAUDE_CONFIG_DIR)不存在:建好后同样落到下面的超时判断与等待,不直接重试 —— 上级目录反复被删时不空转、
      // 不无限挂起(r249a 安全复审建议 3)
      if (e?.code === 'ENOENT') await fsp.mkdir(path.dirname(lockPath), { recursive: true });
      else if (e?.code !== 'EEXIST') throw new TrustError('WRITE_FAILED', 500, MESSAGES.WRITE_FAILED);
    }
    // 每轮没拿到锁都先过超时判断、再等一会儿:旧锁清不掉(普通文件、非空目录、没权限、Windows 上被占用)时不空转、不无限挂起
    await clearStaleLock(lockPath);
    if (Date.now() - t0 >= LOCK_WAIT_MS) throw new TrustError('CONFIG_LOCKED', 423, MESSAGES.CONFIG_LOCKED);
    await sleep(LOCK_RETRY_MS);
  }
}
/**
 * 清掉修改时间超过 LOCK_STALE_MS 的旧锁。只清空目录(双方的锁都是空目录);普通文件、非空目录与删不掉的都不动,交给上面的
 * 等待与超时。删之前再取一次状态,与判陈旧时是同一个目录(inode、修改时间都没变)才删:两个清理方前后脚时,后一方不会删掉
 * 前一方刚建的新锁(前一方清完先等 LOCK_RETRY_MS 才建锁,后一方的复核落在这段间隔里)。
 */
async function clearStaleLock(lockPath) {
  let st;
  try { st = await fsp.lstat(lockPath); } catch { return; } // 刚被放掉
  if (!st.isDirectory() || Date.now() - st.mtimeMs <= LOCK_STALE_MS) return;
  let again;
  try { again = await fsp.lstat(lockPath); } catch { return; }
  if (again.ino !== st.ino || again.mtimeMs !== st.mtimeMs) return;
  try { await fsp.rmdir(lockPath); } catch { /* 非空、没权限、被占用或别人先清了:不动 */ }
}
/** 配置路径是链接时取它指向的文件(链接本身保留);悬空链接取链接目标;不是链接取自身。 */
async function configTarget(configPath) {
  try { return await realpathNative(configPath); } catch { /* 不存在或悬空 */ }
  try { return path.resolve(path.dirname(configPath), await fsp.readlink(configPath)); } catch { return configPath; }
}
/** 读配置:不存在或为空当 {};不是 JSON 对象 → CONFIG_UNREADABLE。返回 { obj, mode }。 */
async function readConfigObject(target) {
  let text;
  let mode = 0o600;
  try {
    text = await fsp.readFile(target, 'utf8');
    try { mode = (await fsp.stat(target)).mode & 0o777; } catch { /* 用默认 */ }
  } catch (e) {
    if (e?.code === 'ENOENT') return { obj: {}, mode };
    throw new TrustError('CONFIG_UNREADABLE', 409, MESSAGES.CONFIG_UNREADABLE);
  }
  const t = text.replace(/^\uFEFF/, '');
  if (!t.trim()) return { obj: {}, mode };
  let obj;
  try { obj = JSON.parse(t); } catch { throw new TrustError('CONFIG_UNREADABLE', 409, MESSAGES.CONFIG_UNREADABLE); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new TrustError('CONFIG_UNREADABLE', 409, MESSAGES.CONFIG_UNREADABLE);
  return { obj, mode };
}
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * 后端改命令行配置 .claude.json 的唯一入口:取「配置路径.lock」目录锁(50 毫秒重试、最多 5 秒,修改时间超过 10 秒按陈旧清掉),
 * 锁内重读 → mutate(obj)(返回 false 表示不用写;可抛 TrustError)→ 同目录临时文件 + fsync + rename,放锁。链接保留。
 */
export async function updateClaudeConfig(mutate, { configPath = claudeConfigPath() } = {}) {
  const lockPath = `${configPath}.lock`;
  await acquireConfigLock(lockPath);
  try {
    const target = await configTarget(configPath);
    const { obj, mode } = await readConfigObject(target);
    if ((await mutate(obj)) === false) return false;
    // 目标(链接时为链接目标)已存在却不可写:用户设的写保护,不能靠临时文件 + 改名绕过去(所在目录可写时改名照样成功)
    try { await fsp.access(target, fs.constants.W_OK); } catch (e) {
      if (e?.code !== 'ENOENT') throw new TrustError('WRITE_FAILED', 500, MESSAGES.WRITE_FAILED);
    }
    try { await atomicWrite(target, `${JSON.stringify(obj, null, 2)}\n`, mode); } catch (e) {
      if (e instanceof TrustError) throw e;
      throw new TrustError('WRITE_FAILED', 500, MESSAGES.WRITE_FAILED);
    }
    return true;
  } finally {
    try { await fsp.rmdir(lockPath); } catch { /* 已不在 */ }
  }
}
/** 只设 projects[root].hasTrustDialogAccepted=true;projects 或条目不是对象 → CONFIG_UNREADABLE、不写。 */
export function setTrustEntry(obj, root) {
  if (obj.projects !== undefined && !isPlainObject(obj.projects)) throw new TrustError('CONFIG_UNREADABLE', 409, MESSAGES.CONFIG_UNREADABLE);
  const projects = obj.projects || (obj.projects = {});
  if (projects[root] !== undefined && !isPlainObject(projects[root])) throw new TrustError('CONFIG_UNREADABLE', 409, MESSAGES.CONFIG_UNREADABLE);
  if (projects[root]?.hasTrustDialogAccepted === true) return false;
  projects[root] = { ...(projects[root] || {}), hasTrustDialogAccepted: true };
  return true;
}

/**
 * 信任一个工作区。expectRoot = 弹框里显示的根,与重算的不同 → TRUST_SCOPE_CHANGED。
 * 已原生信任:不写;家目录:只记本次运行;版本低或子命令读不出:只记 CC-GUI 记录;其余写配置后再跑子命令核对,
 * 命令行仍不认 → 条目保留、另记 CC-GUI 记录、nativeVerified:false。
 */
export async function trustWorkspace(cwd, expectRoot, { configPath = claudeConfigPath() } = {}) {
  // Windows 网络共享形态:判定按未信任返回(不碰盘),这里不能接着把它记成 CC-GUI 的信任;路由的路径门禁已先拒绝,此处兜底
  if (skipJudgment(cwd, process.platform)) throw new TrustError('UNRESOLVED', 400, '路径无法解析');
  // 先看配置读不读得出:读不出时不跑子命令(命令行遇到坏配置可能自行改写它),直接拒绝
  await readConfigObject(await configTarget(configPath)).then((r) => {
    if (r.obj.projects !== undefined && !isPlainObject(r.obj.projects)) throw new TrustError('CONFIG_UNREADABLE', 409, MESSAGES.CONFIG_UNREADABLE);
  });
  const info = await trustOf(cwd, { fresh: true });
  if (typeof expectRoot !== 'string' || trustKey(expectRoot) !== trustKey(info.root)) {
    throw new TrustError('TRUST_SCOPE_CHANGED', 409, MESSAGES.TRUST_SCOPE_CHANGED);
  }
  const k = trustKey(info.directory);
  const done = (patch) => { const r = { ...info, trusted: true, ...patch }; trustedCache.set(k, r); return r; };
  if (info.source === 'native') return { ...info, written: false };
  if (info.isHome) { sessionRun.add(k); return done({ source: 'session-run', written: false }); }
  if (info.nativeCheck !== 'ok') { await addCcGuiRecord(info.root); return done({ source: 'cc-gui', written: false, nativeVerified: false }); }
  await updateClaudeConfig((obj) => setTrustEntry(obj, info.root), { configPath });
  const after = await probeNative(info.directory);
  if (after?.trusted === true) return done({ source: 'native', written: true, nativeVerified: true });
  await addCcGuiRecord(info.root);
  return done({ source: 'cc-gui', written: true, nativeVerified: false });
}

/** 仅供单测:清空运行期状态。 */
export function _resetTrustStateForTest() {
  trustedCache.clear(); managedWorktreeInternal.clear(); inflight.clear(); sessionRun.clear();
  records = { legacy: new Set(), ccGui: new Set(), snapshotAt: null };
  initPromise = null; loadPromise = null; versionCache = { bin: null, at: 0, value: null };
}
