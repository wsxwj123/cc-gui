import { homedir, tmpdir } from 'os';
import nodePath, { isAbsolute, relative, resolve, join, dirname, basename } from 'path';
import { readdirSync, realpathSync, realpath as fsRealpath } from 'fs';
import { realpath as realpathPromise } from 'fs/promises';

/**
 * r26-B4:cwd 归一化比对(/context 409 归属判定用)。收敛不放宽:
 *   1. 去首尾空白、去尾部分隔符(/ \\ 都剥,保留根 '/')——'/tmp' 与 '/tmp/' 同一目录;
 *   2. realpathSync.native 解 symlink(mac /tmp→/private/tmp、/var→/private/var);
 *      ENOENT/权限不足等失败回落原串(不抛),此时大小写/尾斜杠归一仍生效;
 *   3. win32:分隔符统一 '\\' + toLowerCase(Windows 路径大小写不敏感,红线要求归一)。
 * 不放宽论证:realpath 对已存在目录是单射——两个不同项目不可能归一到同一路径;
 * 唯一"变宽"情形是 symlink 别名指向同一真实目录,而那本来就是同一个项目。
 * realpath 是 µs 级 syscall,请求侧每次算即可,不需要缓存。
 * @param {string} p 待归一化路径
 * @param {string} [platform] 仅供测试注入;默认 process.platform。
 */
export function canonicalCwd(p, platform = process.platform) {
  let s = String(p ?? '').trim();
  if (!s) return '';
  const stripped = s.replace(/[/\\]+$/, '');
  s = stripped || (s.startsWith('\\') ? '\\' : '/'); // 全部分隔符 = 根,保留根
  try { s = realpathSync.native(s); } catch { /* 不存在/无权限 → 回落归一化后的原串 */ }
  if (platform === 'win32') s = s.replace(/\//g, '\\').toLowerCase();
  return s;
}

// ── r219:工作目录 → ~/.claude/projects 下的会话目录名,与命令行一致 ──────────────────────────────
// 命令行 2.1.331 在 macOS 上实测 7 种情形,与开发包 sdk.mjs 的 No / Ye / nl / ju / aRe / yb 逐字相同:
//   1. 取真实路径(fs/promises 的 realpath:解开符号链接,大小写换成磁盘写法);取不到(不存在、无权限)用原路径;
//   2. macOS 上 normalize('NFC')(realpath 对合成形式的输入返回磁盘上的分解形式,所以取完真实路径还要做);
//   3. 非字母数字逐个换成 -;
//   4. 第 3 步的结果超过 200 个字符时取前 200 个,接 - 与第 2 步结果的 32 位字符串哈希(36 进制)。
// Windows 本轮整体保持现状(不取真实路径、只做第 3 步、不截断):Windows 上没实测过,实测对上命令行之前不改。
export const PROJECT_DIR_NAME_MAX = 200;

// 改前的规则(只做第 3 步)。Windows、非字符串、相对路径沿用它,与改前逐字相同。
const legacyProjectDirName = (s) => s.replace(/[^A-Za-z0-9]/g, '-');

// 开发包 yb:h = (h << 5) - h + charCode | 0,按 UTF-16 码元逐个算(命令行实测同此;Bun.hash 对不上)。
function projectDirNameChecksum(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h << 5) - h + s.charCodeAt(i) | 0;
  return Math.abs(h).toString(36);
}

/**
 * 已取过真实路径的工作目录 → 会话目录名(上面第 2–4 步)。同步、纯字符串,不碰磁盘。
 * win32 只做替换、不截断(同改前);其余系统都截断,只有 darwin 做 NFC(同开发包 Ye)。platform 仅供单测注入。
 */
export function projectDirNameOf(canonicalPath, platform = process.platform) {
  const s = String(canonicalPath ?? '');
  if (platform === 'win32') return legacyProjectDirName(s);
  const normalized = platform === 'darwin' ? s.normalize('NFC') : s;
  const name = legacyProjectDirName(normalized);
  if (name.length <= PROJECT_DIR_NAME_MAX) return name;
  return `${name.slice(0, PROJECT_DIR_NAME_MAX)}-${projectDirNameChecksum(normalized)}`;
}

// 目录名比较的口径:macOS、Windows 的盘默认不分大小写,其余(Linux)区分。
function projectDirNameKey(name, platform) {
  return platform === 'darwin' || platform === 'win32' ? name.toLowerCase() : name;
}

/** 两个会话目录名指不指同一个目录(目录名比较的唯一入口)。不是非空字符串时 false。 */
export function sameProjectDirName(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return projectDirNameKey(a, platform) === projectDirNameKey(b, platform);
}

// 限时取真实路径(r217 写在 session-reader.js,r219 搬来共用)。cwd 在卡住的网络盘上(断开但没卸载的 SMB / NFS、
// Windows 离线共享)时 realpath 可能一直不返回,到点按超时处理。只用异步版:不冻住事件循环。
export const REALPATH_TIMEOUT_MS = 500;
// 同一路径上一次 realpath 还没返回时复用它,不另起:卡住的 realpath 一直占着 libuv 线程池的一个线程(默认共 4 个,占满后
// 整个后端的异步文件操作都要排队),每次都新起一个的话,几次就占满。按解析函数分开存,单测注入的桩互不影响。
const pendingRealpaths = new WeakMap();

function sharedRealpath(realpathOf, p) {
  let byPath = pendingRealpaths.get(realpathOf);
  if (!byPath) pendingRealpaths.set(realpathOf, (byPath = new Map()));
  let pending = byPath.get(p);
  if (!pending) {
    pending = (async () => realpathOf(p))().finally(() => byPath.delete(p));
    byPath.set(p, pending);
  }
  return pending;
}

export const REALPATH_TIMED_OUT = Symbol('realpath-timed-out');

// p 的真实路径;解析出错(被拒绝)或解析出的不是非空字符串时 null,timeoutMs 内没返回时 REALPATH_TIMED_OUT。
export async function realpathWithinLimit(realpathOf, p, timeoutMs = REALPATH_TIMEOUT_MS) {
  let timer;
  const timedOut = new Promise((done) => { timer = setTimeout(done, timeoutMs, REALPATH_TIMED_OUT); });
  try {
    const resolved = sharedRealpath(realpathOf, p).then((real) => (typeof real === 'string' && real ? real : null), () => null);
    return await Promise.race([resolved, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 工作目录 → 会话目录名:按命令行的规则(上面 1–4 步)换算,再换成 projects 下已有目录在磁盘上的拼写。
 * 返回 { name, canonical, timedOut };canonical 是换算用的路径(取到真实路径时就是真实路径,macOS 上为 NFC 形式)。
 *   - 不是字符串、不是绝对路径、win32:不取真实路径,name 只做替换、canonical 为原串,与改前逐字相同
 *     (相对路径若去取真实路径,会按后端进程的当前目录解析)。
 *   - 取真实路径出错(不存在、无权限)时用原路径(去掉末尾的 /)。
 *   - timeoutMs 内没取完:timedOut = true,name 按原路径换算。这个结果调用方不得缓存;写盘的入口返回 504。
 *   - 磁盘拼写:projects/<name> 的真实路径就在 projects 目录下、且与 name 只差大小写时,用磁盘上的拼写(不分大小写的盘上,
 *     旧版按输入写法建过的目录);projects/<name> 是指向别处的符号链接等其余情形,一律用算出的 name。
 * platform、realpathOf、projectsDir 仅供单测注入。
 */
export async function resolveProjectDirName(cwd, {
  platform = process.platform,
  realpathOf = realpathPromise,
  timeoutMs = REALPATH_TIMEOUT_MS,
  projectsDir = join(homedir(), '.claude', 'projects'),
} = {}) {
  if (typeof cwd !== 'string' || platform === 'win32' || !nodePath.posix.isAbsolute(cwd)) {
    const s = String(cwd ?? '');
    return { name: legacyProjectDirName(s), canonical: s, timedOut: false };
  }
  // 三次取真实路径(工作目录、projects 目录、projects/<name>)共用一个期限。
  const deadline = Date.now() + timeoutMs;
  const realpathBeforeDeadline = (p) => {
    const left = deadline - Date.now();
    return left > 0 ? realpathWithinLimit(realpathOf, p, left) : Promise.resolve(REALPATH_TIMED_OUT);
  };
  const trimmed = cwd.replace(/\/+$/, '') || '/';
  const real = await realpathBeforeDeadline(trimmed);
  if (real === REALPATH_TIMED_OUT) return { name: projectDirNameOf(trimmed, platform), canonical: trimmed, timedOut: true };
  const resolved = real ?? trimmed;
  const canonical = platform === 'darwin' ? resolved.normalize('NFC') : resolved;
  const name = projectDirNameOf(canonical, platform);
  const projectsReal = await realpathBeforeDeadline(projectsDir);
  if (projectsReal === REALPATH_TIMED_OUT) return { name, canonical, timedOut: true };
  if (!projectsReal) return { name, canonical, timedOut: false };
  const existing = await realpathBeforeDeadline(join(projectsReal, name));
  if (existing === REALPATH_TIMED_OUT) return { name, canonical, timedOut: true };
  const onDisk = existing ? basename(existing) : '';
  const caseOnly = !!existing && dirname(existing) === projectsReal && onDisk !== name && onDisk.toLowerCase() === name.toLowerCase();
  return { name: caseOnly ? onDisk : name, canonical, timedOut: false };
}

/**
 * 两个路径是不是同一个目录(会话列表、工作区计数按 .cgui-meta.json 的登记 cwd 过滤时用)。
 * 字符串相同直接算同一个(快路径,不取真实路径);win32 只按字符串比(同改前);其余两边各取真实路径(限时,出错或超时用
 * 原串)、macOS 上再做 NFC,结果相同才算。不转小写:区分大小写的卷上 /V/Proj 与 /V/proj 是两个目录,realpath 各回各的;
 * 不分大小写的盘上同一个目录的两种写法 realpath 都回磁盘写法。撞名的另一个目录已删除时 realpath 出错、用原串,仍不相同。
 * cache:本次调用内按路径字符串存的 Promise(同一个登记 cwd 只取一次),调用方每次列表 / 计数新建一个。
 * 不是非空字符串时 false(记录里没有 cwd 的会话留不留由调用方定)。platform、realpathOf 仅供单测注入。
 */
export async function sameDirectoryPath(a, b, {
  platform = process.platform,
  cache = new Map(),
  realpathOf = realpathPromise,
  timeoutMs = REALPATH_TIMEOUT_MS,
} = {}) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  if (a === b) return true;
  if (platform === 'win32') return false;
  const canonicalOf = (p) => {
    let pending = cache.get(p);
    if (!pending) {
      pending = realpathWithinLimit(realpathOf, p, timeoutMs).then((real) => {
        const s = typeof real === 'string' ? real : p;
        return platform === 'darwin' ? s.normalize('NFC') : s;
      });
      cache.set(p, pending);
    }
    return pending;
  };
  const [ca, cb] = await Promise.all([canonicalOf(a), canonicalOf(b)]);
  return ca === cb;
}

export function isPathInside(child, parent) {
  return isPathInsideWith(nodePath, child, parent);
}

// 同 isPathInside,路径模块可注入(单测在 macOS 上用 path.win32 模拟 Windows;
// win32 的 path.relative 比较本来就不区分大小写,另一个盘上的路径得到绝对路径 → 判为不在)。
export function isPathInsideWith(pathModule, child, parent) {
  const base = pathModule.resolve(parent);
  const target = pathModule.resolve(child);
  const rel = pathModule.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !pathModule.isAbsolute(rel));
}

// r193:上传附件目录(与 upload.js / screenshot.js 同一个)。
export const UPLOAD_DIR = join(tmpdir(), 'cgui-attachments');

// 真实路径:用 fs.realpath.native(Windows 上会展开 8.3 短名;fs.realpath 的 JS 实现不展开)。
// 上传目录与被判定的路径必须用同一个函数取,两边形态才一致。
export function realpathNative(p) {
  return new Promise((resolvePromise, reject) => {
    fsRealpath.native(p, (err, real) => (err ? reject(err) : resolvePromise(real)));
  });
}

/**
 * r193:真实路径 realTarget 是否在上传目录内。上传目录的两种写法都认,按顺序比:
 *   1. 先和上传目录的原写法比,中了就算在内。调用方取目标真实路径的函数不一定和这里相同:
 *      files.js 的 safePath 用 fs/promises 的 realpath(JS 实现,Windows 上不展开 8.3 短名),
 *      临时目录是短名时目标仍是短名,只能和原写法对上(R08 修过的「刷新后图片不可用」)。
 *   2. 不中再和上传目录的真实路径(realpathFn 取)比:macOS 的 /var 是 /private/var 的符号链接,
 *      Windows 上 realpath.native 会把短名展开成长名。上传目录取不到真实路径(还不存在等)时只认第 1 步。
 * 比较走 path.relative 而不是字符串前缀(win32 不区分大小写)。
 */
export async function isInsideUploadDir(realTarget, {
  uploadDir = UPLOAD_DIR,
  pathModule = nodePath,
  realpathFn = realpathNative,
} = {}) {
  if (typeof realTarget !== 'string' || !realTarget) return false;
  if (isPathInsideWith(pathModule, realTarget, uploadDir)) return true;
  const uploadReal = await Promise.resolve().then(() => realpathFn(uploadDir)).catch(() => null);
  return !!uploadReal && isPathInsideWith(pathModule, realTarget, uploadReal);
}

// "已知 claude 工作区"判定:给定路径(或其任一祖先)按命令行的规则换算出的会话目录名(projectDirNameOf),
// 在 ~/.claude/projects/ 下有完整同名的目录 = 用户显式在该目录用过 claude 的工作区(projects 下的目录由命令行、
// 添加工作区、写记忆接口建)。用途:Windows 项目常在 $HOME 之外(D:\ 等其他盘、C:\projects),纯 $HOME 门禁会把
// 合法项目整片 403(用户实报文件浏览器 outside $HOME);工作区是用户自选的项目目录,放行它们不等于放开整盘。
// 权限代码(r219):只认完整同名,绝不按前缀匹配(超长名的前 200 字符相同不算);同步、纯字符串,不对上级逐级取
// 真实路径(调用方自己把 realpath 前后的形态都传进来,files.js 另要求真实路径本身命中)。名字比较走
// sameProjectDirName 的口径:macOS / Windows 不分大小写(Windows 盘符 / 路径大小写随来源漂移),Linux 区分。
// 已知局限:换算是多对一的(/a/b-c 与 /a/b/c 同名),超长名的校验码只有 32 位、第 200 个字符之后可人为构造同名。
// 可传多个候选(realpath 前后的形态都试,防 OneDrive/junction 解析改写路径致目录名对不上)。
export function isKnownClaudeWorkspace(...paths) {
  return isKnownClaudeWorkspaceWith({}, ...paths);
}

// 同 isKnownClaudeWorkspace,平台与 projects 目录可注入(单测在 macOS 上模拟 Linux / Windows);
// 路径模块按平台取(win32 用 path.win32),默认与本机 path 模块相同。
export function isKnownClaudeWorkspaceWith({ platform = process.platform, projectsDir = join(homedir(), '.claude', 'projects') } = {}, ...paths) {
  const pathModule = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  let knownNames;
  try {
    knownNames = new Set(readdirSync(projectsDir).map((n) => projectDirNameKey(n, platform)));
  } catch { return false; }
  for (const p of paths) {
    if (typeof p !== 'string' || !p) continue;
    let cur = pathModule.resolve(p);
    for (;;) {
      const parent = pathModule.dirname(cur);
      // 文件系统根(/ 或盘符根)不作为工作区匹配:历史上以 `/` 为 cwd 跑过一次 claude
      // 就会留下 hash 条目 `-`,若认它等于放行整盘(实测抓到:/etc 都过) —— 门禁失效。
      if (parent === cur) break;
      if (knownNames.has(projectDirNameKey(projectDirNameOf(cur, platform), platform))) return true;
      cur = parent;
    }
  }
  return false;
}

export function resolveUnderHome(input, { label = 'path', requireCanonical = false } = {}) {
  if (typeof input !== 'string' || !isAbsolute(input)) {
    throw new Error(`invalid ${label}`);
  }
  const resolved = resolve(input);
  // requireCanonical 防止用户传 `..` / `.` 段绕过 $HOME 校验。
  // 原实现 `resolved !== input` 在 Windows 上把分隔符差异 (`/` vs `\`) 也判成
  // 非 canonical → worktree 创建报 "invalid path"。但 normalize(both) 又会消除
  // `..` 段使两边相等漏放攻击。正确做法:显式检查 input 是否含 `..` / `.` 段。
  if (requireCanonical) {
    const segs = input.split(/[\\/]+/);
    if (segs.some((s) => s === '.' || s === '..')) {
      throw new Error(`invalid ${label}`);
    }
  }
  if (!isPathInside(resolved, homedir())) {
    throw new Error(`${label} outside $HOME`);
  }
  return resolved;
}

/**
 * resolveUnderHome + "已知 claude 工作区"例外:$HOME 外但属于用户显式用过 claude 的
 * 项目目录(或其子路径)时放行——Windows 项目常在 D:\ 等其他盘、mac 会话可能改过
 * /tmp 下文件,纯 $HOME 门禁会让审查回滚/恢复整片报 "path outside $HOME"(用户实报)。
 * requireCanonical 语义保留:含 ./.. 段无论在哪都拒。realpath 前后两种形态都试
 * (mac /tmp → /private/tmp symlink、Windows junction 会让 hash 对不上)。
 */
export function resolveWorkspacePath(input, opts = {}) {
  try {
    return resolveUnderHome(input, opts);
  } catch (e) {
    if (typeof input !== 'string' || !isAbsolute(input)) throw e;
    if (opts.requireCanonical) {
      const segs = input.split(/[\\/]+/);
      if (segs.some((s) => s === '.' || s === '..')) throw e;
    }
    const resolved = resolve(input);
    // realpath best-effort:目标可能不存在(恢复"已被删除的文件"),往上找最近
    // 存在的祖先做 realpath 再把剩余段拼回(mac /tmp→/private/tmp 靠这步解开)。
    let real = resolved;
    {
      let cur = resolved; const tail = [];
      for (;;) {
        try { real = tail.length ? join(realpathSync(cur), ...tail) : realpathSync(cur); break; }
        catch {}
        const parent = dirname(cur);
        if (parent === cur) break;
        tail.unshift(basename(cur));
        cur = parent;
      }
    }
    if (isKnownClaudeWorkspace(real, resolved)) {
      // symlink 逃逸防护:realpath 改写过路径(如 /tmp/evil-link → /etc)时,实际
      // 落点必须自身可信(在 $HOME 内或自己命中工作区),否则共享目录(/tmp)里
      // 预埋的 symlink 能把"工作区例外"引到任意外部路径。mac 正常场景不受影响:
      // /tmp/x → /private/tmp/x,real 自身命中 -private-tmp。
      if (real !== resolved && !isPathInside(real, homedir()) && !isKnownClaudeWorkspace(real)) {
        throw e;
      }
      return real;
    }
    throw e;
  }
}

// ── r220:会话编号的 UUID 形态(8-4-4-4-12 位十六进制,不分大小写)─────────────────────────────────
// 原是 routes/fork.js 的本地常量,r220 挪来共用(删除会话时的附属目录也按它判定),正则逐字不变;
// 与开发包 @anthropic-ai/claude-agent-sdk 0.3.318 的 deleteSession 校验编号用的正则相同。
export const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 是否 UUID 形态的会话编号;非字符串一律不是(不做类型转换,拼路径前用它判定)。 */
export function isSessionUuid(s) {
  return typeof s === 'string' && SESSION_UUID_RE.test(s);
}
