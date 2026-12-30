import { homedir, tmpdir } from 'os';
import nodePath, { join, dirname, basename } from 'path';
import { constants as fsConstants, readdirSync, realpathSync, realpath as fsRealpath } from 'fs';
import {
  realpath as realpathPromise, lstat as lstatPromise, readdir as readdirPromise, stat as statPromise, open as openPromise,
} from 'fs/promises';
import { parseJsonl } from './jsonl-parser.js';
import { readRegularFileCapped } from './read-capped.js';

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
// r243:同步(内部 realpathSync),仅供 chat.js 的同步比对使用,待 R217-3 剩余部分换成异步门禁(checkWorkspacePath)。
export function canonicalCwd(p, platform = process.platform) {
  const t = trimCwdText(p);
  if (!t.text) return '';
  let s = t.text;
  // r243(审计后定案第 1 条):Windows 网络共享形态不取真实路径(会连到路径里的主机并交出当前用户的网络凭据),只按字面归一。
  if (!isWindowsNetworkPath(t.trimmed, platform)) {
    try { s = realpathSync.native(s); } catch { /* 不存在/无权限 → 回落归一化后的原串 */ }
  }
  return finalCwdForm(s, platform);
}

// canonicalCwd 的限时异步版(r243 审计后定案第 5 条):口径与 canonicalCwd 一致,取真实路径改走 realpathOutcome(限时、同路径在途合并、按卷熔断;
// Node.js 的 fs/promises.realpath 与 realpathSync.native 同走底层 binding.realpath,在 Windows 上均展开 8.3 短名)。返回 { canonical } | { timedOut: true }。
export async function canonicalCwdWithin(p, { platform = process.platform, timeoutMs = REALPATH_TIMEOUT_MS, realpathOf = realpathPromise } = {}) {
  const t = trimCwdText(p);
  if (!t.text) return { canonical: '' };
  let s = t.text;
  if (!isWindowsNetworkPath(t.trimmed, platform)) {
    const r = await realpathOutcome(s, { timeoutMs, platform, realpathOf });
    if (r.timedOut) return { timedOut: true };
    if (r.real) s = r.real;
  }
  return { canonical: finalCwdForm(s, platform) };
}

// 两者共用的字面归一:去首尾空白(trimmed),再去尾部分隔符(text;全是分隔符 = 根,保留根)。
function trimCwdText(p) {
  const trimmed = String(p ?? '').trim();
  return { trimmed, text: trimmed && (trimmed.replace(/[/\\]+$/, '') || (trimmed.startsWith('\\') ? '\\' : '/')) };
}
// 两者共用的末步:win32 分隔符统一为反斜杠并小写(Windows 路径大小写不敏感)。
function finalCwdForm(s, platform) {
  return platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s;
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
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !pathModule.isAbsolute(rel));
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
  let knownNames;
  try {
    knownNames = new Set(readdirSync(projectsDir).map((n) => projectDirNameKey(n, platform)));
  } catch { return false; }
  return paths.some((p) => typeof p === 'string' && !!p && hasRegisteredAncestor(knownNames, p, platform));
}

// p 本身或它的某个上级按 projectDirNameOf 换算出的目录名在 knownNames(已按 projectDirNameKey 归一)里。纯字符串。
function hasRegisteredAncestor(knownNames, p, platform) {
  const pathModule = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  let cur = pathModule.resolve(p);
  for (;;) {
    const parent = pathModule.dirname(cur);
    // 文件系统根(/ 或盘符根)不作为工作区匹配:历史上以 `/` 为 cwd 跑过一次 claude
    // 就会留下 hash 条目 `-`,若认它等于放行整盘(实测抓到:/etc 都过) —— 门禁失效。
    if (parent === cur) return false;
    if (knownNames.has(projectDirNameKey(projectDirNameOf(cur, platform), platform))) return true;
    cur = parent;
  }
}

// ── r243:路径门禁 ────────────────────────────────────────────────────────────────────────────────────
// 收工作目录或文件路径的接口一律经 checkWorkspacePath(取代 resolveUnderHome / resolveWorkspacePath,旧名已删,漏改的调用点在
// 加载时报错)。只按真实路径(解开全部符号链接)放行:在家目录内,或在已登记工作区内(以链接为根、按链接路径登记的工作区按
// 链接指向的真实目录算)。门禁不抛异常,返回 { ok:true, real, lexical } 或 { ok:false, status, code, message };调用方只用 real
// 或 lexical(lexical = path.resolve 之后的形态),不再把原始输入交给文件系统或子进程(`lnk/..` 按系统语义解析到链接目标的
// 上一级,与 path.resolve 不同)。漏写 await 时 g.ok、g.lexical 都是 undefined,落到拒绝分支或路径函数抛错。
// 错误文案都是固定常量,不带路径与系统错误原文;原始错误只写服务日志。
export const PATH_GATE_MESSAGES = Object.freeze({
  outside: '路径不在家目录、也不在任何打开过的工作区目录内',
  link: '路径经符号链接指向工作区外,已拒绝',
  network: '不支持网络共享路径,已拒绝',
  unresolved: '路径无法解析,已拒绝',
  timeout: '读取工作区路径超时,请稍后重试',
  unregistered: '该目录还没有登记为工作区',
});
export const PATH_GATE_TIMEOUT_MS = 5000;

/**
 * Windows 上以两个分隔符开头的路径(`\\主机\共享`、`//主机/共享`、`\\?\…`、`\\.\…`,斜杠方向任意组合):取真实路径、stat 都会
 * 先连到路径里的主机并交出当前用户的网络凭据,一律在任何文件系统调用之前拒绝。只看字符串;其余平台恒 false。
 */
export function isWindowsNetworkPath(p, platform = process.platform) {
  return platform === 'win32' && typeof p === 'string' && /^[\\/]{2}/.test(p);
}

/** Windows 长路径前缀:`\\?\UNC\主机\共享` → `\\主机\共享`,`\\?\C:\x` → `C:\x`;其余原样。 */
export function stripWin32LongPrefix(p) {
  if (typeof p !== 'string') return p;
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

/**
 * 列目录时子项链接要不要跟随(取类型与大小):Windows 上链接目标是网络形态(去掉长路径前缀后以两个分隔符开头)不跟随,
 * 该项按链接项返回;其余照旧跟随。只看 readlink 得到的字符串。
 */
export function shouldFollowListedLink(linkTarget, platform = process.platform) {
  return !isWindowsNetworkPath(stripWin32LongPrefix(String(linkTarget ?? '')), platform);
}

// 按卷熔断的卷键:Windows 取盘符;其余系统 /Volumes、/net、/Network、/mnt、/media 下取前两段;其余路径不熔断(null)。
const MOUNT_PREFIXES = new Set(['Volumes', 'net', 'Network', 'mnt', 'media']);
export function volumeKeyOf(p, platform = process.platform) {
  if (typeof p !== 'string') return null;
  if (platform === 'win32') {
    const m = /^([A-Za-z]):/.exec(p);
    return m ? `${m[1].toUpperCase()}:` : null;
  }
  const segs = p.split('/');
  return segs[0] === '' && MOUNT_PREFIXES.has(segs[1]) && segs[2] ? `/${segs[1]}/${segs[2]}` : null;
}

// 某卷上一次取真实路径超时后记为「卡住」,直到那次底层调用返回才清除;期间同卷的解析直接按超时处理、不再发起调用,一个
// 卡住的卷最多占线程池的一个线程(超时只是不再等,底层调用仍占着线程)。按解析函数分开存,单测注入的桩互不影响。
// r243 审计后定案第 4 条:标记按来源分开记。'gate' = 门禁(5 秒期限)超时打下的;'probe' = 其余限时探测(列工作区每项 500 毫秒、
// 斜杠命令清单找配置键等)超时打下的。门禁只认 'gate':冷盘或杀毒扫描让某次 500 毫秒的探测超时时,不至于整个盘(Windows 上按盘符)
// 的门禁请求都直接 504;探测两种都认(门禁等满 5 秒的卷确实卡住)。
// 生产默认 FS(fs/promises.realpath 与 fs/promises.stat)共享同一个按卷熔断桶,
// 慢卷被任一原语触发熔断后,另一原语的同卷请求立即短路不再占满 4 线程 libuv 线程池;
// 单测注入的自定义桩仍按函数引用各自隔离。
const DEFAULT_VOLUME_FS = Object.freeze({ defaultFs: true });
function volumeFsKeyOf(fsFn) {
  return (fsFn === realpathPromise || fsFn === statPromise) ? DEFAULT_VOLUME_FS : fsFn;
}

const stuckVolumes = new WeakMap();
function stuckMapOf(fsFn, kind) {
  const bucketKey = volumeFsKeyOf(fsFn);
  let byKind = stuckVolumes.get(bucketKey);
  if (!byKind) stuckVolumes.set(bucketKey, (byKind = { gate: new Map(), probe: new Map() }));
  return byKind[kind === 'gate' ? 'gate' : 'probe'];
}
function markVolumeStuck(fsFn, kind, key, pending) {
  const m = stuckMapOf(fsFn, kind);
  m.set(key, pending);
  const clear = () => { if (m.get(key) === pending) m.delete(key); };
  pending.then(clear, clear);
}
// kind 为 'gate' 时只看门禁的标记,其余两种都看。
function volumeStuckFor(fsFn, kind, key) {
  return stuckMapOf(fsFn, 'gate').has(key) || (kind !== 'gate' && stuckMapOf(fsFn, 'probe').has(key));
}
/** 该路径所在的卷当前是否标为卡住(kind:'gate' 只看门禁超时打下的标记;缺省两种都看)。 */
export function isVolumeStuck(p, { platform = process.platform, realpathOf = realpathPromise, kind = 'probe' } = {}) {
  const key = volumeKeyOf(p, platform);
  return !!key && volumeStuckFor(realpathOf, kind, key);
}

/**
 * 限时取真实路径(同路径在途合并 + 按卷熔断)。返回 { real } | { error }(原始错误,调用方只看 code、只写日志)
 * | { timedOut: true }(本次超时;卷已标为卡住时另带 stuck: true,且没有发起调用)。
 * stuckKind:'gate' 只供门禁(checkWorkspacePath、checkFileInsideDir)用;缺省 'probe'(见上方按来源分开记的说明)。
 */
export async function realpathOutcome(p, {
  timeoutMs = REALPATH_TIMEOUT_MS, platform = process.platform, realpathOf = realpathPromise, stuckKind = 'probe',
} = {}) {
  const key = volumeKeyOf(p, platform);
  if (key && volumeStuckFor(realpathOf, stuckKind, key)) return { timedOut: true, stuck: true };
  if (!(timeoutMs > 0)) return { timedOut: true };
  const pending = sharedRealpath(realpathOf, p);
  let timer;
  const timedOut = new Promise((done) => { timer = setTimeout(done, timeoutMs, REALPATH_TIMED_OUT); });
  try {
    const r = await Promise.race([pending.then((real) => ({ real }), (error) => ({ error })), timedOut]);
    if (r === REALPATH_TIMED_OUT) {
      if (key) markVolumeStuck(realpathOf, stuckKind, key, pending);
      return { timedOut: true };
    }
    if ('real' in r && (typeof r.real !== 'string' || !r.real)) {
      return { error: Object.assign(new Error('realpath returned no path'), { code: 'EINVAL' }) };
    }
    return r;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 列工作区用:目录是否还在。Windows 网络形态不碰盘、按存在处理;每项限时(默认 500 毫秒)并走按卷熔断,超时或卷卡住按存在
 * 处理(网络盘慢时工作区照常显示,用户 2026-12-16 定);取不到真实路径(不存在、无权限)按不存在,与改前的 existsSync 相同。
 */
export async function workspaceDirPresent(p, { timeoutMs = REALPATH_TIMEOUT_MS, platform = process.platform, realpathOf = realpathPromise } = {}) {
  if (typeof p !== 'string' || !p) return false;
  if (isWindowsNetworkPath(p, platform)) return true;
  const r = await realpathOutcome(p, { timeoutMs, platform, realpathOf });
  return r.timedOut ? true : !!r.real;
}

// 同一路径上一次 stat 还没返回时复用它(按 statOf 分开存),避免卡住的网络盘反复占满 libuv 线程池。
const pendingStats = new WeakMap();

function sharedStat(statOf, p) {
  let byPath = pendingStats.get(statOf);
  if (!byPath) pendingStats.set(statOf, (byPath = new Map()));
  let pending = byPath.get(p);
  if (!pending) {
    pending = Promise.resolve().then(() => statOf(p));
    // 同步绑定双态回调:既在落定后清理在途表,又吞掉超时后的滞后 reject 防止 unhandledRejection。
    const clear = () => { if (byPath.get(p) === pending) byPath.delete(p); };
    pending.then(clear, clear);
    byPath.set(p, pending);
  }
  return pending;
}

/**
 * 跨平台异步限时 stat(同路径在途去重 + 按卷熔断,Windows 网络共享路径零碰盘,超时吞掉滞后 reject)。
 * 返回 { stat } | { error } | { timedOut: true[, stuck: true] }。
 */
export async function statWithin(p, {
  timeoutMs = REALPATH_TIMEOUT_MS,
  statOf = statPromise,
  platform = process.platform,
  stuckKind = 'probe',
} = {}) {
  if (typeof p !== 'string' || !p.trim()) {
    return { error: Object.assign(new Error('invalid path'), { code: 'EINVAL' }) };
  }
  const trimmed = p.trim();
  if (isWindowsNetworkPath(trimmed, platform)) {
    return { error: Object.assign(new Error('network path'), { code: 'ENETUNREACH' }) };
  }
  const volKey = volumeKeyOf(trimmed, platform);
  if (volKey && volumeStuckFor(statOf, stuckKind, volKey)) {
    return { timedOut: true, stuck: true };
  }
  if (!(timeoutMs > 0)) return { timedOut: true };
  const pending = sharedStat(statOf, p);
  let timer;
  const timedOut = new Promise((done) => { timer = setTimeout(done, timeoutMs, REALPATH_TIMED_OUT); });
  try {
    const r = await Promise.race([
      pending.then((stat) => ({ stat }), (error) => ({ error })),
      timedOut,
    ]);
    if (r === REALPATH_TIMED_OUT) {
      if (volKey) markVolumeStuck(statOf, stuckKind, volKey, pending);
      return { timedOut: true };
    }
    return r;
  } finally {
    clearTimeout(timer);
  }
}

// 限时等一个异步操作:结果 | null(出错或结果为空)| REALPATH_TIMED_OUT。
async function settleWithin(fn, ms) {
  if (!(ms > 0)) return REALPATH_TIMED_OUT;
  let timer;
  const t = new Promise((done) => { timer = setTimeout(done, ms, REALPATH_TIMED_OUT); });
  try {
    return await Promise.race([Promise.resolve().then(fn).then((v) => v || null, () => null), t]);
  } finally {
    clearTimeout(timer);
  }
}

// 限时 lstat:Stats | null(取不到)| REALPATH_TIMED_OUT。
function lstatWithin(lstatOf, p, ms) {
  return settleWithin(() => lstatOf(p), ms);
}

function logGateError(label, err) {
  console.warn(`[path-gate] ${label}: ${err?.code || 'ERR'} ${err?.message || err}`);
}

// 取真实路径的权限类失败(系统拒绝访问;macOS 上未授权的桌面、文稿目录是 EPERM)。只看错误码:fs 的错误总带 code,
// 不按错误文本判断(路径里恰好带「permission denied」字样时会误判)。
const ACCESS_DENIED_CODES = new Set(['EACCES', 'EPERM']);

// 共用期限内取 lexical 的真实路径。只有 ENOENT 按 mustExist 处理:必须存在 → NOT_FOUND;允许不存在 → 往上找最近存在的上级
// 取真实路径再拼回余下各段(途中某段自身有目录项却取不到真实路径 = 悬空链接,拒绝:写入会跟着链接落到别处)。
// 其余错误(ELOOP、ENOTDIR、EACCES、EPERM、ENAMETOOLONG 等)→ UNRESOLVED,其中 EACCES、EPERM 另带 accessDenied:true;
// 超时 → TIMEOUT。返回 { real } | { fail[, accessDenied] }。
async function resolveRealWithin(lexical, { pathModule, mustExist, left, platform, realpathOf, lstatOf, label }) {
  let cur = lexical;
  const tail = [];
  for (;;) {
    const r = await realpathOutcome(cur, { timeoutMs: left(), platform, realpathOf, stuckKind: 'gate' });
    if (r.timedOut) return { fail: 'TIMEOUT' };
    if (r.real) {
      const base = platform === 'win32' ? stripWin32LongPrefix(r.real) : r.real;
      return { real: tail.length ? pathModule.join(base, ...tail) : base };
    }
    if (r.error?.code !== 'ENOENT') {
      logGateError(label, r.error);
      return { fail: 'UNRESOLVED', accessDenied: ACCESS_DENIED_CODES.has(r.error?.code) };
    }
    if (mustExist) return { fail: 'NOT_FOUND' };
    const own = await lstatWithin(lstatOf, cur, left());
    if (own === REALPATH_TIMED_OUT) return { fail: 'TIMEOUT' };
    if (own) return { fail: 'UNRESOLVED' };
    const parent = pathModule.dirname(cur);
    if (parent === cur) return { fail: 'UNRESOLVED' };
    tail.unshift(pathModule.basename(cur));
    cur = parent;
  }
}

// 字面上是不是同一个路径(越界时决定用哪条文案):macOS、Windows 不分大小写。
function samePathText(a, b, platform) {
  return platform === 'darwin' || platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// 已登记的目录名:按 projectDirNameKey 归一的键 → projects 下的原名(不分大小写的盘上同一个键可能有几种拼写)。
async function registeredNames(projectsDir, platform) {
  const byKey = new Map();
  try {
    for (const n of await readdirPromise(projectsDir)) {
      const k = projectDirNameKey(n, platform);
      const list = byKey.get(k);
      if (list) list.push(n); else byKey.set(k, [n]);
    }
  } catch { /* 没有 projects 目录 = 没有登记 */ }
  return byKey;
}

// ── 工作区登记的完整路径(列工作区 listProjects 与门禁共用;r243 审计后定案第 2 条)──────────────────────────────────────
// 添加工作区写的 .cgui-meta.json 的 cwd 优先(非 ASCII 路径的唯一可靠来源:目录名换算单向、有损);没有时按修改时间新 → 旧逐个取
// 会话记录开头的 cwd(前 10 条可解析记录里第一条带 cwd 的),最多看 REGISTERED_CWD_PROBE_MAX 个文件、取到为止(r146c:最新的那个
// 可能被回退裁得只剩摘要行)。都取不到时 null:列工作区另按目录名有损回落,门禁不认。
export const REGISTERED_CWD_PROBE_MAX = 10;

// 创建时间(毫秒,门禁第 ④ 条用):birthtimeMs;取不到(0 或不是有限数,Linux 上部分文件系统如此)时用 ctimeMs;都取不到 null。
function createdAtMs(st) {
  if (Number.isFinite(st?.birthtimeMs) && st.birthtimeMs > 0) return st.birthtimeMs;
  return Number.isFinite(st?.ctimeMs) && st.ctimeMs > 0 ? st.ctimeMs : null;
}

// projects/<目录名>/.cgui-meta.json 的登记 { cwd, addedAt }:cwd 没有、读不了、不是非空字符串时整份 null;
// addedAt 是添加工作区时写入的毫秒时间戳(settings.js 写 Date.now()),不是有限数时 null。
// r249d/r373: 前置 lstat 拒软链（兼容 Windows）+ POSIX O_NOFOLLOW|O_NONBLOCK 打开后 fh.stat() 二次复核常规文件与上限，
// 剥前导 UTF-8 BOM 并校验解析结果为普通对象且 cwd 为非空字符串。
const SIDECAR_MAX_BYTES = 1024 * 1024;
const SIDECAR_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0);
async function readSidecarMeta(projectDir) {
  const metaPath = join(projectDir, '.cgui-meta.json');
  let fh = null;
  try {
    const preSt = await lstatPromise(metaPath);
    if (preSt.isSymbolicLink() || !preSt.isFile() || preSt.size > SIDECAR_MAX_BYTES) return null;
    fh = await openPromise(metaPath, SIDECAR_OPEN_FLAGS);
    const st = await fh.stat();
    if (!st.isFile() || st.size > SIDECAR_MAX_BYTES) return null;
    const chunks = [];
    let total = 0;
    for (let want = st.size + 1; total <= SIDECAR_MAX_BYTES; want = 64 * 1024) {
      const buf = Buffer.allocUnsafe(Math.min(want, SIDECAR_MAX_BYTES + 1 - total));
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      chunks.push(buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > SIDECAR_MAX_BYTES) return null;
    const rawText = Buffer.concat(chunks, total).toString('utf8').replace(/^\uFEFF/, '');
    const meta = JSON.parse(rawText);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || Object.getPrototypeOf(meta) !== Object.prototype) {
      return null;
    }
    if (typeof meta.cwd !== 'string' || !meta.cwd.trim()) return null;
    return { cwd: meta.cwd, addedAt: Number.isFinite(meta.addedAt) ? meta.addedAt : null };
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** projects/<目录名>/.cgui-meta.json 里登记的 cwd;没有、读不了、不是非空字符串时 null。 */
export async function readSidecarCwd(projectDir) {
  return (await readSidecarMeta(projectDir))?.cwd ?? null;
}

/**
 * 登记的完整路径。newestSessionFiles():按修改时间新 → 旧排好的会话文件名(只在没有 .cgui-meta.json 时调用);
 * cwdOfSession(文件名):该会话记录开头的 cwd(取不到为 null,出错按取不到)。
 * 返回 { cwd, sidecarCwd, addedAt }:sidecarCwd、addedAt 只在登记来自 .cgui-meta.json 时非空(addedAt 见 readSidecarMeta)。
 */
export async function registeredCwdOf(projectDir, { newestSessionFiles, cwdOfSession }) {
  const sidecar = await readSidecarMeta(projectDir);
  if (sidecar) return { cwd: sidecar.cwd, sidecarCwd: sidecar.cwd, addedAt: sidecar.addedAt };
  for (const f of (await newestSessionFiles()).slice(0, REGISTERED_CWD_PROBE_MAX)) {
    let cwd = null;
    try { cwd = await cwdOfSession(f); } catch { /* 读不了的记录跳过 */ }
    if (typeof cwd === 'string' && cwd) return { cwd, sidecarCwd: null, addedAt: null };
  }
  return { cwd: null, sidecarCwd: null, addedAt: null };
}

// 登记目录(projects/<目录名>)本身的创建时间(门禁第 ④ 条,按会话记录登记时用):只认 lstat 的 birthtimeMs;取不到(0、不是有限数、
// lstat 失败)时 null、不放行,不退用 ctimeMs:目录的 ctime 每次增删会话文件都会变(开发交回后定案第 1 条)。
async function registeredDirCreatedAtMs(projectDir, lstatOf) {
  try {
    const st = await lstatOf(projectDir);
    return Number.isFinite(st?.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : null;
  } catch {
    return null;
  }
}

// R243-5: registeredRecordOnDisk 进程内有界 LRU 缓存。
// 无 .cgui-meta.json 的历史登记目录每次校验都要 readdir + 串行 stat + 读 jsonl 文件头,会话多或慢盘时显著拖慢门禁。
// 命中前核对目录 + sidecar(或追踪的 .jsonl 集合)的纳秒级 BigInt stat 指纹,确保原地覆写、增删文件立即失效;
// jsonl 两档分层:常规 .jsonl <= 16 时追踪全部常规文件(任意既有文件原地改写 0ms 失效);> 16 时追踪探查链上全部前导文件
// 与命中文件并附带 2s 绝对 TTL(兼顾大目录性能与旧文件原地跃迁的陈旧窗口上限)。仅在默认 lstatPromise 下启用,
// 保留单测注入自定义 lstatOf 的零副作用行为;空/无效结果绝不缓存。
const REGISTERED_RECORD_CACHE_MAX = 512;
const REGISTERED_RECORD_TRACK_ALL_JSONL_MAX = 16;
const REGISTERED_RECORD_LARGE_JSONL_TTL_MS = 2000;
const registeredRecordCache = new Map();
let registeredRecordCacheHits = 0;
let registeredRecordCacheMisses = 0;

/** 归一化登记目录缓存键:win32 去 \\?\ 长路径前缀、词法 resolve 并小写;其余平台按 path.resolve。 */
export function registeredRecordCacheKey(projectDir, platform = process.platform) {
  if (platform === 'win32') {
    return nodePath.win32.resolve(stripWin32LongPrefix(projectDir)).toLowerCase();
  }
  return nodePath.resolve(projectDir);
}

/** 清空路径门禁的登记记录进程内缓存并重置统计计数。 */
export function clearRegisteredRecordCache() {
  registeredRecordCache.clear();
  registeredRecordCacheHits = 0;
  registeredRecordCacheMisses = 0;
}

/** 返回路径门禁登记记录缓存统计快照({ hits, misses, size, maxSize })。 */
export function getRegisteredRecordCacheStats() {
  return {
    hits: registeredRecordCacheHits,
    misses: registeredRecordCacheMisses,
    size: registeredRecordCache.size,
    maxSize: REGISTERED_RECORD_CACHE_MAX,
  };
}

// 统一 BigInt stat 指纹:与同文件 entryIdOf 统一用 { bigint: true },避免 Windows NTFS 64 位 ino 丢精度并达到纳秒级防碰撞。
function statFingerprint(st) {
  return `${st.dev ?? 0n}:${st.ino ?? 0n}:${st.mode ?? 0n}:${st.mtimeNs}:${st.ctimeNs}:${st.birthtimeNs ?? 0n}:${st.size}`;
}

// 登记目录指纹:真实目录一次 lstat 即拿到目录元数据;若目录本身是符号链接再跟一层 stat 同时感知链接替换与目标变更。
async function dirFingerprintOf(projectDir) {
  try {
    const lst = await lstatPromise(projectDir, { bigint: true });
    if (lst.isDirectory()) return `D:${statFingerprint(lst)}`;
    if (lst.isSymbolicLink()) {
      const tst = await statPromise(projectDir, { bigint: true });
      return tst.isDirectory() ? `L:${statFingerprint(lst)}|D:${statFingerprint(tst)}` : null;
    }
    return null;
  } catch {
    return null;
  }
}

// 普通文件指纹(.cgui-meta.json 或追踪的 .jsonl):缺失/不可 stat 记 'ENOENT',普通文件记 'F:<sig>',非普通文件记 'N:<sig>'。
async function fileFingerprintOf(filePath) {
  try {
    const st = await statPromise(filePath, { bigint: true });
    return st.isFile() ? `F:${statFingerprint(st)}` : `N:${statFingerprint(st)}`;
  } catch {
    return 'ENOENT';
  }
}

function touchRegisteredRecordCache(key, entry) {
  registeredRecordCache.delete(key);
  registeredRecordCache.set(key, entry);
  while (registeredRecordCache.size > REGISTERED_RECORD_CACHE_MAX) {
    registeredRecordCache.delete(registeredRecordCache.keys().next().value);
  }
}

function isCacheableRegisteredRecord(rec) {
  return typeof rec?.cwd === 'string' && rec.cwd.length > 0
    && typeof rec?.registeredAtMs === 'number' && Number.isFinite(rec.registeredAtMs);
}

async function readRegisteredRecordOnDiskRaw(projectDir, lstatOf) {
  const sessionFileSigs = new Map();
  let orderedSessionFiles = [];
  const probedSessionFiles = [];
  let hitSessionFile = null;
  const { cwd, sidecarCwd, addedAt } = await registeredCwdOf(projectDir, {
    newestSessionFiles: async () => {
      let names = [];
      try { names = (await readdirPromise(projectDir)).filter((f) => f.endsWith('.jsonl')); } catch { /* 读不了按没有会话 */ }
      const timed = [];
      for (const f of names) {
        try {
          const st = await statPromise(join(projectDir, f), { bigint: true });
          if (st.isFile()) {
            sessionFileSigs.set(f, `F:${statFingerprint(st)}`);
            timed.push({ f, t: st.mtimeNs });
          }
        } catch { /* 跳过 */ }
      }
      orderedSessionFiles = timed.sort((a, b) => (b.t > a.t ? 1 : b.t < a.t ? -1 : 0)).map((x) => x.f);
      return orderedSessionFiles;
    },
    cwdOfSession: async (f) => {
      probedSessionFiles.push(f);
      const found = (await parseJsonl(join(projectDir, f), { limit: 10, regularOnly: true }))
        .find((r) => typeof r?.cwd === 'string' && r.cwd)?.cwd || null;
      if (typeof found === 'string' && found) hitSessionFile = f;
      return found;
    },
  });
  if (sidecarCwd) {
    return { cwd, registeredAtMs: addedAt, source: 'sidecar', jsonlCount: 0, trackedFiles: [] };
  }
  const registeredAtMs = cwd ? await registeredDirCreatedAtMs(projectDir, lstatOf) : null;
  const jsonlCount = orderedSessionFiles.length;
  const trackedNames = hitSessionFile
    ? (jsonlCount <= REGISTERED_RECORD_TRACK_ALL_JSONL_MAX ? orderedSessionFiles : probedSessionFiles)
    : [];
  const trackedFiles = trackedNames.map((f) => [f, sessionFileSigs.get(f) ?? '']);
  return {
    cwd,
    registeredAtMs,
    source: hitSessionFile ? 'jsonl' : null,
    jsonlCount,
    trackedFiles,
  };
}

// 门禁用:读盘取登记的完整路径与登记时间 { cwd, registeredAtMs }(默认 lstatPromise 下走有界指纹缓存)。
// 登记时间:来自 .cgui-meta.json 的取它的 addedAt;来自会话记录的取登记目录本身的创建时间(registeredDirCreatedAtMs),
// 不取会话文件的:换成链接之后在该路径新起的会话会成为修改时间最新、提供 cwd 的那份,而登记目录不晚于其中任何会话文件创建,
// 也不受「只看最新 REGISTERED_CWD_PROBE_MAX 个」的限制。取不到 null。lstatOf 同门禁(单测可注入)。
// r249d:会话记录只读普通文件(信任快照与门禁共用这里):名字以 .jsonl 结尾、却是命名管道、设备文件、目录的不算会话,不占
// 「最新 REGISTERED_CWD_PROBE_MAX 个」的名额;读的时候再在打开的句柄上核一次(parseJsonl 的 regularOnly),两次之间被换掉的同样不读。
async function registeredRecordOnDisk(projectDir, lstatOf) {
  if (typeof projectDir !== 'string' || !projectDir) return { cwd: null, registeredAtMs: null };
  if (lstatOf !== lstatPromise) {
    const raw = await readRegisteredRecordOnDiskRaw(projectDir, lstatOf);
    return { cwd: raw.cwd, registeredAtMs: raw.registeredAtMs };
  }

  const cacheKey = registeredRecordCacheKey(projectDir);
  const metaPath = join(projectDir, '.cgui-meta.json');
  const [dirSigBefore, metaSigBefore] = await Promise.all([
    dirFingerprintOf(projectDir),
    fileFingerprintOf(metaPath),
  ]);

  const cached = registeredRecordCache.get(cacheKey);
  if (cached && dirSigBefore !== null && dirSigBefore === cached.dirSig) {
    if (cached.source === 'sidecar') {
      if (metaSigBefore !== 'ENOENT' && metaSigBefore === cached.metaSig) {
        registeredRecordCacheHits += 1;
        touchRegisteredRecordCache(cacheKey, cached);
        return { cwd: cached.cwd, registeredAtMs: cached.registeredAtMs };
      }
    } else if (
      cached.source === 'jsonl'
      && metaSigBefore === 'ENOENT'
      && (cached.expiresAt === null || Date.now() < cached.expiresAt)
      && Array.isArray(cached.trackedFiles)
      && cached.trackedFiles.length > 0
    ) {
      const curSigs = await Promise.all(
        cached.trackedFiles.map(([f]) => fileFingerprintOf(join(projectDir, f))),
      );
      if (curSigs.every((sig, i) => sig !== 'ENOENT' && sig === cached.trackedFiles[i][1])) {
        registeredRecordCacheHits += 1;
        touchRegisteredRecordCache(cacheKey, cached);
        return { cwd: cached.cwd, registeredAtMs: cached.registeredAtMs };
      }
    }
  }

  if (cached && registeredRecordCache.get(cacheKey) === cached) {
    registeredRecordCache.delete(cacheKey);
  }
  registeredRecordCacheMisses += 1;
  if (dirSigBefore === null) {
    registeredRecordCache.delete(cacheKey);
    return { cwd: null, registeredAtMs: null };
  }

  const raw = await readRegisteredRecordOnDiskRaw(projectDir, lstatOf);
  const result = { cwd: raw.cwd, registeredAtMs: raw.registeredAtMs };
  if (!isCacheableRegisteredRecord(result)) {
    registeredRecordCache.delete(cacheKey);
    return result;
  }

  // 写入缓存前复核指纹:若读盘瞬间目录/sidecar/追踪源文件集合被替换,跳过写入避免脏条目。
  const [dirSigAfter, metaSigAfter] = await Promise.all([
    dirFingerprintOf(projectDir),
    fileFingerprintOf(metaPath),
  ]);
  if (dirSigAfter === null || dirSigAfter !== dirSigBefore) return result;

  if (raw.source === 'sidecar') {
    if (metaSigBefore.startsWith('F:') && metaSigAfter === metaSigBefore) {
      touchRegisteredRecordCache(cacheKey, {
        source: 'sidecar',
        dirSig: dirSigAfter,
        metaSig: metaSigAfter,
        trackedFiles: null,
        expiresAt: null,
        cwd: result.cwd,
        registeredAtMs: result.registeredAtMs,
      });
    }
  } else if (raw.source === 'jsonl' && raw.trackedFiles.length > 0) {
    if (metaSigBefore === 'ENOENT' && metaSigAfter === 'ENOENT') {
      const afterSigs = await Promise.all(
        raw.trackedFiles.map(([f]) => fileFingerprintOf(join(projectDir, f))),
      );
      const allStable = afterSigs.every((sig, i) => sig.startsWith('F:') && sig === raw.trackedFiles[i][1]);
      if (allStable) {
        touchRegisteredRecordCache(cacheKey, {
          source: 'jsonl',
          dirSig: dirSigAfter,
          metaSig: 'ENOENT',
          trackedFiles: raw.trackedFiles,
          expiresAt: raw.jsonlCount > REGISTERED_RECORD_TRACK_ALL_JSONL_MAX
            ? Date.now() + REGISTERED_RECORD_LARGE_JSONL_TTL_MS
            : null,
          cwd: result.cwd,
          registeredAtMs: result.registeredAtMs,
        });
      }
    }
  }
  return result;
}

/**
 * 路径门禁。opts:
 *   label            字段名(不合法与旧口径越界的文案里用);
 *   mustExist        true(默认):不存在 → 404 not found;false:往上找最近存在的上级取真实路径再拼回(新建文件、撤回已删文件);
 *   allowUploadDir   上传附件目录内也放行(文件接口);
 *   homeOnly         只认家目录(局域网来源的会话导出);
 *   requireCanonical 拒 `.` / `..` 段;
 *   legacy           原 resolveUnderHome / resolveWorkspacePath 调用点的口径:越界与链接越界 400 `<label> outside $HOME`,网络形态 400;
 *   timeoutMs        整次判定共用的期限(默认 5 秒),超时 504。
 *   platform、realpathOf、lstatOf、home、projectsDir、uploadDir 仅供单测注入。
 * 放行条件只看真实路径 real:在家目录或家目录的真实路径内;或(allowUploadDir)在上传目录内;或 real 本身或其某个上级的目录名
 * 命中 ~/.claude/projects 下的已登记目录名、且该真实路径与某条登记记录的完整路径一致(读不到完整路径的登记不认);或字面
 * 路径的某个已登记上级(由近及远)本身是链接或联接点、完整路径与登记记录一致(文本只差大小写或 Unicode 归一时须是同一目录项)、
 * 链接本身不晚于登记时创建、真实路径包含 real 且不是根、不涉及家目录与 projects 目录(以链接为根、按链接路径登记的工作区,
 * 见函数末尾的说明;lstatOf 在比对目录项时另收 { bigint: true })。「已登记」= 按命令行规则换算的目录名在 ~/.claude/projects 下存在
 * (命中登记目录名后还要按登记记录核对完整路径,读不到不认);macOS 与 Windows 不分大小写;文件系统根不算。
 * 取真实路径因权限失败(EACCES、EPERM)被拒时照样是 400 UNRESOLVED「路径无法解析」,结果另带 errorKind:'ACCESS_DENIED'(错误类别,
 * 不含系统错误原文)。分叉点 8549e65a0 上对这类失败回 no-disk-access(授权提示 +「打开设置」)的 git 状态与 git 初始化据此回原来
 * 那份响应;其余调用方不看它,按错误契约回 400。
 */
export async function checkWorkspacePath(input, {
  label = 'path',
  mustExist = true,
  allowUploadDir = false,
  homeOnly = false,
  requireCanonical = false,
  legacy = false,
  timeoutMs = PATH_GATE_TIMEOUT_MS,
  platform = process.platform,
  realpathOf = realpathPromise,
  lstatOf = lstatPromise,
  home = homedir(),
  projectsDir = join(home, '.claude', 'projects'),
  uploadDir = UPLOAD_DIR,
} = {}) {
  const pathModule = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const deny = (code, status, message) => ({ ok: false, status, code, message });
  // 1. 形态
  if (typeof input !== 'string' || !input || input.includes('\0') || !pathModule.isAbsolute(input)
    || (requireCanonical && input.split(/[\\/]+/).some((s) => s === '.' || s === '..'))) {
    return deny('INVALID', 400, `invalid ${label}`);
  }
  // 2. Windows 网络形态:此前零文件系统调用
  const network = () => deny('NETWORK', legacy ? 400 : 403, PATH_GATE_MESSAGES.network);
  if (isWindowsNetworkPath(input, platform)) return network();
  const lexical = pathModule.resolve(input);
  if (isWindowsNetworkPath(lexical, platform)) return network();
  // 3–4. 限时取真实路径(整次共用期限、按卷熔断)
  const deadline = Date.now() + timeoutMs;
  const left = () => deadline - Date.now();
  const failed = (code) => (code === 'TIMEOUT' ? deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout)
    : code === 'NOT_FOUND' ? deny('NOT_FOUND', 404, 'not found')
      : deny('UNRESOLVED', 400, PATH_GATE_MESSAGES.unresolved));
  const resolved = await resolveRealWithin(lexical, { pathModule, mustExist, left, platform, realpathOf, lstatOf, label });
  // 权限类失败照样按无法解析拒绝,结果另带错误类别(见函数说明)。
  if (resolved.fail) return resolved.accessDenied ? { ...failed(resolved.fail), errorKind: 'ACCESS_DENIED' } : failed(resolved.fail);
  const { real } = resolved;
  const pass = () => ({ ok: true, real, lexical });
  const inside = (child, parent) => isPathInsideWith(pathModule, child, parent);
  const realOf = (r) => (platform === 'win32' ? stripWin32LongPrefix(r) : r);
  const outside = () => {
    const viaLink = !samePathText(real, lexical, platform);
    if (legacy) return deny(viaLink ? 'LINK_OUTSIDE' : 'OUTSIDE', 400, `${label} outside $HOME`);
    return viaLink ? deny('LINK_OUTSIDE', 403, PATH_GATE_MESSAGES.link) : deny('OUTSIDE', 403, PATH_GATE_MESSAGES.outside);
  };
  // 5. 放行条件
  if (inside(real, home)) return pass();
  const homeReal = await realpathOutcome(pathModule.resolve(home), { timeoutMs: left(), platform, realpathOf, stuckKind: 'gate' });
  if (homeReal.timedOut) return failed('TIMEOUT');
  if (homeReal.real && inside(real, realOf(homeReal.real))) return pass();
  if (homeOnly) return outside();
  if (allowUploadDir) {
    const realpathFn = realpathOf === realpathPromise ? realpathNative : realpathOf;
    if (await isInsideUploadDir(real, { uploadDir, pathModule, realpathFn })) return pass();
  }
  const known = await registeredNames(projectsDir, platform);
  if (!known.size) return outside();
  // 字面路径的已登记上级(由近及远):以链接为根、按链接路径登记的工作区(旧版登记、Windows 联接点)按链接指向的真实目录算。
  // 目录名换算有损,撞名的链接能借这一支让门禁对它指向的任意目录放行(审计重要 1),目录名命中之后还要同时满足(按代价由低到高判):
  //   ① 上级本身是符号链接或联接点(lstat);
  //   ③ 它的真实路径包含 real,且不是文件系统根或盘符根,不等于也不包含家目录(含家目录的真实路径),不包含 projects 目录(含真实路径);
  //   ② 它的完整路径与登记记录一致(registeredCwdOf:.cgui-meta.json 或会话记录开头的 cwd;macOS、Windows 不分大小写)。两边文本
  //      不完全相同(只差大小写或 Unicode 归一)时,再对两个路径各 lstat 一次,设备号与 inode 都相同才算对上:区分大小写或区分归一的卷上,
  //      与登记目录只差写法的兄弟链接是另一个目录项,不能冒用登记(复审建议 1);
  //   ④ 链接本身的创建时间(lstat 的 birthtimeMs,取不到用 ctimeMs)不晚于登记时间(.cgui-meta.json 的 addedAt;按会话记录登记的取
  //      登记目录 projects/<目录名> 本身的创建时间,只认 birthtimeMs、取不到不放行,见 registeredDirCreatedAtMs),按毫秒比:
  //      挡住「先登记真实目录、之后仓库把它换成链接」(复审重要 1;git 不保留时间戳,拉取下来的链接总是新建的)。已知局限:能保留
  //      创建时间的解包方式可把链接时间往前拨;合法的「先登记、后把目录搬走换成链接」也被拒(同本轮之前,403)。
  const exactForm = (p) => pathModule.resolve(platform === 'win32' ? stripWin32LongPrefix(p) : p);
  const foldForm = (s) => (platform === 'darwin' ? s.normalize('NFC') : s);
  // 目录项身份「设备号:inode」;按 bigint 读,免得 Windows 上 64 位的文件号转成数字丢精度;inode 为 0(文件系统不提供)按取不到。
  const entryIdOf = (st) => (st && st.dev != null && st.ino != null && String(st.ino) !== '0' ? `${st.dev}:${st.ino}` : null);
  const sameRegisteredPath = async (registered, cur) => {
    const a = exactForm(registered); const b = exactForm(cur);
    if (a === b) return true;
    if (!samePathText(foldForm(a), foldForm(b), platform)) return false;
    const sa = await settleWithin(() => lstatOf(a, { bigint: true }), left());
    if (sa === REALPATH_TIMED_OUT) return 'TIMEOUT';
    const sb = await settleWithin(() => lstatOf(b, { bigint: true }), left());
    if (sb === REALPATH_TIMED_OUT) return 'TIMEOUT';
    const id = entryIdOf(sa);
    return id !== null && id === entryIdOf(sb);
  };
  let projectsReal; // 惰性取一次:undefined 未取 | null 取不到 | 字符串
  const linkRootVerdict = async (cur, names) => {
    const own = await lstatWithin(lstatOf, cur, left());
    if (own === REALPATH_TIMED_OUT) return 'TIMEOUT';
    if (!own?.isSymbolicLink?.()) return 'SKIP';
    const r = await realpathOutcome(cur, { timeoutMs: left(), platform, realpathOf, stuckKind: 'gate' });
    if (r.timedOut) return 'TIMEOUT';
    if (!r.real) return 'SKIP';
    const rootReal = realOf(r.real);
    if (!inside(real, rootReal) || pathModule.dirname(rootReal) === rootReal) return 'SKIP';
    if (inside(home, rootReal) || (homeReal.real && inside(realOf(homeReal.real), rootReal))) return 'SKIP';
    if (inside(projectsDir, rootReal)) return 'SKIP';
    if (projectsReal === undefined) {
      const pr = await realpathOutcome(pathModule.resolve(projectsDir), { timeoutMs: left(), platform, realpathOf, stuckKind: 'gate' });
      if (pr.timedOut) return 'TIMEOUT';
      projectsReal = pr.real ? realOf(pr.real) : null;
    }
    if (projectsReal && inside(projectsReal, rootReal)) return 'SKIP';
    const linkCreatedAt = createdAtMs(own);
    if (linkCreatedAt === null) return 'SKIP';
    for (const name of names) {
      const rec = await settleWithin(() => registeredRecordOnDisk(join(projectsDir, name), lstatOf), left());
      if (rec === REALPATH_TIMED_OUT) return 'TIMEOUT';
      if (typeof rec?.cwd !== 'string' || !pathModule.isAbsolute(rec.cwd)) continue;
      const same = await sameRegisteredPath(rec.cwd, cur);
      if (same === 'TIMEOUT') return 'TIMEOUT';
      if (same && Number.isFinite(rec.registeredAtMs) && Math.floor(linkCreatedAt) <= Math.floor(rec.registeredAtMs)) return 'PASS';
    }
    return 'SKIP';
  };
  // R243-2:目录名换算有损(非字母数字字符换成 -, 中文只看字数),命中已登记目录名后还要按登记记录
  // (.cgui-meta.json 或会话记录开头的 cwd)核对完整路径:real 本身或其某个上级与某条登记记录的完整路径一致才放行;
  // 读不到完整路径的登记(无记录、记录是相对路径)不认;文件系统根不参与判定(与 hasRegisteredAncestor 同口径);
  // 读记录限时,超时按 504 拒绝。链接根一支(linkRootVerdict)不变。
  const registeredRealVerdict = async () => {
    for (let cur = real; ;) {
      const parent = pathModule.dirname(cur);
      if (parent === cur) return 'SKIP';
      const hit = known.get(projectDirNameKey(projectDirNameOf(cur, platform), platform));
      if (hit) {
        for (const name of hit) {
          const rec = await settleWithin(() => registeredRecordOnDisk(join(projectsDir, name), lstatOf), left());
          if (rec === REALPATH_TIMED_OUT) return 'TIMEOUT';
          if (typeof rec?.cwd !== 'string' || !pathModule.isAbsolute(rec.cwd)) continue;
          const same = await sameRegisteredPath(rec.cwd, cur);
          if (same === 'TIMEOUT') return 'TIMEOUT';
          if (same) return 'PASS';
        }
      }
      cur = parent;
    }
  };
  const regVerdict = await registeredRealVerdict();
  if (regVerdict === 'TIMEOUT') return failed('TIMEOUT');
  if (regVerdict === 'PASS') return pass();
  for (let cur = lexical; ;) {
    const parent = pathModule.dirname(cur);
    if (parent === cur) break;
    const names = known.get(projectDirNameKey(projectDirNameOf(cur, platform), platform));
    if (names) {
      const verdict = await linkRootVerdict(cur, names);
      if (verdict === 'TIMEOUT') return failed('TIMEOUT');
      if (verdict === 'PASS') return pass();
    }
    cur = parent;
  }
  return outside();
}

/**
 * 拼出的文件再查一次:记忆的 CLAUDE.md / .claude/CLAUDE.md / CLAUDE.local.md、项目钩子的 .claude/settings.json,在工作目录过门禁
 * 之后,按「允许不存在」取真实路径,必须落在工作目录的真实路径 dirReal 之内(比「在家目录内」严:挡住仓库里 `CLAUDE.md → ~/.zshrc`
 * 这类指向家目录其他文件的链接);读写按返回的 real 进行。工作区内部的链接(`CLAUDE.md → AGENTS.md`)照常可用。
 * 返回 { ok:true, real } 或 { ok:false, status, code, message };越界 403(legacy 时 400)+ 链接越界文案。
 */
export async function checkFileInsideDir(filePath, dirReal, {
  legacy = false,
  timeoutMs = PATH_GATE_TIMEOUT_MS,
  platform = process.platform,
  realpathOf = realpathPromise,
  lstatOf = lstatPromise,
} = {}) {
  const pathModule = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const deny = (code, status, message) => ({ ok: false, status, code, message });
  if (typeof filePath !== 'string' || typeof dirReal !== 'string' || !pathModule.isAbsolute(filePath) || !pathModule.isAbsolute(dirReal)) {
    return deny('INVALID', 400, 'invalid path');
  }
  const deadline = Date.now() + timeoutMs;
  const resolved = await resolveRealWithin(pathModule.resolve(filePath), {
    pathModule, mustExist: false, left: () => deadline - Date.now(), platform, realpathOf, lstatOf, label: 'file',
  });
  if (resolved.fail === 'TIMEOUT') return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
  if (resolved.fail) return deny('UNRESOLVED', 400, PATH_GATE_MESSAGES.unresolved);
  if (!isPathInsideWith(pathModule, resolved.real, dirReal)) return deny('LINK_OUTSIDE', legacy ? 400 : 403, PATH_GATE_MESSAGES.link);
  return { ok: true, real: resolved.real };
}

// ── r220:会话编号的 UUID 形态(8-4-4-4-12 位十六进制,不分大小写)─────────────────────────────────
// 原是 routes/fork.js 的本地常量,r220 挪来共用(删除会话时的附属目录也按它判定),正则逐字不变;
// 与开发包 @anthropic-ai/claude-agent-sdk 0.3.318 的 deleteSession 校验编号用的正则相同。
export const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 是否 UUID 形态的会话编号;非字符串一律不是(不做类型转换,拼路径前用它判定)。 */
export function isSessionUuid(s) {
  return typeof s === 'string' && SESSION_UUID_RE.test(s);
}

/**
 * 命令行的配置目录（从 services/native-catalog.js 下沉至零上游依赖纯工具，消除 ESM 静态循环导入）：
 *   非空绝对路径 → { dir, settingsFile: <dir>/settings.json, globalConfigFile: <dir>/.claude.json };
 *   非空相对路径 → { unsafe: true };
 *   没有或为空   → { dir: <home>/.claude, settingsFile: <home>/.claude/settings.json, globalConfigFile: <home>/.claude.json }。
 */
export function cliConfigDir(env, home = homedir()) {
  const raw = env && typeof env === 'object' ? env.CLAUDE_CONFIG_DIR : undefined;
  if (typeof raw === 'string' && raw !== '') {
    if (!nodePath.isAbsolute(raw)) return { unsafe: true };
    return {
      dir: raw,
      settingsFile: join(raw, 'settings.json'),
      globalConfigFile: join(raw, '.claude.json'),
    };
  }
  const dir = join(home, '.claude');
  return {
    dir,
    settingsFile: join(dir, 'settings.json'),
    globalConfigFile: join(home, '.claude.json'),
  };
}

/** r249a 信任快照用:projects/<目录名> 登记的工作目录(.cgui-meta.json 优先,否则最新会话记录开头的 cwd);取不到 null。 */
export async function registeredCwdOnDisk(projectDir) {
  return (await registeredRecordOnDisk(projectDir, lstatPromise)).cwd;
}

function expandDarwinRootAliases(normPath, platform) {
  if (!normPath) return [];
  const out = [normPath];
  if (platform !== 'darwin') return out;
  const low = normPath.toLowerCase();
  if (low === '/private/var' || low.startsWith('/private/var/')) out.push(normPath.slice('/private'.length));
  else if (low === '/var' || low.startsWith('/var/')) out.push(`/private${normPath}`);
  else if (low === '/private/tmp' || low.startsWith('/private/tmp/')) out.push(normPath.slice('/private'.length));
  else if (low === '/tmp' || low.startsWith('/tmp/')) out.push(`/private${normPath}`);
  return out;
}

function expandDarwinExactCaseAliases(rawPath, platform) {
  if (!rawPath) return [];
  const s = rawPath.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const out = [s];
  if (platform !== 'darwin') return out;
  if (s === '/private/var' || s.startsWith('/private/var/')) out.push(s.slice('/private'.length));
  else if (s === '/var' || s.startsWith('/var/')) out.push(`/private${s}`);
  else if (s === '/private/tmp' || s.startsWith('/private/tmp/')) out.push(s.slice('/private'.length));
  else if (s === '/tmp' || s.startsWith('/tmp/')) out.push(`/private${s}`);
  return out;
}

function isExactDarwinRootAlias(a, b, platform) {
  if (!a || !b) return false;
  const ea = expandDarwinExactCaseAliases(a, platform);
  const eb = new Set(expandDarwinExactCaseAliases(b, platform));
  return ea.some((x) => eb.has(x));
}

function isSameRootAlias(a, b, platform) {
  if (!a || !b) return false;
  const norm = (p) => {
    const s = p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    return platform === 'linux' ? s : s.toLowerCase();
  };
  const na = expandDarwinRootAliases(norm(a), platform);
  const nb = new Set(expandDarwinRootAliases(norm(b), platform));
  return na.some((x) => nb.has(x));
}

/**
 * r343: 严格核验 `input` 是否属于 `~/.claude/projects` 已登记工作区或当前进程活跃会话工作区（`activeWorkspaces`）。
 * - 绝不走 `$HOME` 宽放行；
 * - 硬拒文件系统根（`/`、`X:\`）与 `$HOME`/`homeReal` 本身（返 403 FORBIDDEN）；
 * - 优先判定是否命中已登记/活跃工作区（未命中一律返 403 FORBIDDEN，不以 400 泄露未登记目录存在性）；
 * - 仅已命中已知工作区但磁盘目录已删除或非目录时返 400 INVALID；超时返 504 TIMEOUT。
 * 返回 `{ ok: true, real, lexical, workspaceReal }` | `{ ok: false, status, code, message }`。
 */
export async function checkRegisteredWorkspaceRoot(input, {
  activeWorkspaces = [],
  timeoutMs = PATH_GATE_TIMEOUT_MS,
  platform = process.platform,
  realpathOf = realpathPromise,
  lstatOf = lstatPromise,
  statOf = statPromise,
  home = homedir(),
  projectsDir = join(home, '.claude', 'projects'),
} = {}) {
  const pathModule = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const deny = (code, status, message) => ({ ok: false, status, code, message });
  if (typeof input !== 'string' || !input || input.includes('\0') || !pathModule.isAbsolute(input)) {
    return deny('INVALID', 400, 'invalid within');
  }
  if (isWindowsNetworkPath(input, platform)) {
    return deny('FORBIDDEN', 403, PATH_GATE_MESSAGES.network);
  }
  const lexical = pathModule.resolve(input);
  if (isWindowsNetworkPath(lexical, platform)) {
    return deny('FORBIDDEN', 403, PATH_GATE_MESSAGES.network);
  }

  const deadline = Date.now() + timeoutMs;
  const left = () => deadline - Date.now();
  const realOf = (r) => (platform === 'win32' ? stripWin32LongPrefix(r) : r);
  const inside = (child, parent) => isPathInsideWith(pathModule, child, parent);
  const isFsRoot = (p) => pathModule.dirname(pathModule.resolve(p)) === pathModule.resolve(p);

  const homeLex = pathModule.resolve(realOf(home));
  const homeRealRes = await realpathOutcome(homeLex, { timeoutMs: left(), platform, realpathOf, stuckKind: 'gate' });
  if (homeRealRes.timedOut) return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
  const homeReal = homeRealRes.real ? pathModule.resolve(realOf(homeRealRes.real)) : null;

  const isAncestorOrSameOf = (descendant, candidate) => {
    const norm = (s) => {
      const u = pathModule.resolve(realOf(s)).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
      const cleaned = platform === 'win32'
        ? u.split('/').map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : seg.replace(/[. ]+$/g, ''))).join('/')
        : u;
      return platform === 'linux' ? cleaned : cleaned.toLowerCase();
    };
    const descs = expandDarwinRootAliases(norm(descendant), platform);
    const cands = expandDarwinRootAliases(norm(candidate), platform);
    for (const d of descs) {
      for (const c of cands) {
        if (d === c || c === '/' || d.startsWith(`${c}/`)) return true;
      }
    }
    return false;
  };

  const isDisallowedRoot = (p) => {
    const resolved = pathModule.resolve(realOf(p));
    if (isFsRoot(resolved)) return true;
    if (isAncestorOrSameOf(homeLex, resolved)) return true;
    if (homeReal && isAncestorOrSameOf(homeReal, resolved)) return true;
    return false;
  };

  if (isDisallowedRoot(lexical)) {
    return deny('FORBIDDEN', 403, PATH_GATE_MESSAGES.unregistered);
  }

  const exactForm = (p) => pathModule.resolve(realOf(p));
  const foldForm = (s) => (platform === 'darwin' ? s.normalize('NFC') : s);
  const entryIdOf = (st) => (st && st.dev != null && st.ino != null && String(st.ino) !== '0' ? `${st.dev}:${st.ino}` : null);
  const sameRegisteredPath = async (registered, cur) => {
    const a = exactForm(registered);
    const b = exactForm(cur);
    if (a === b) return true;
    // 仅 macOS `/var`↔`/private/var`、`/tmp`↔`/private/tmp` 精确大小写前缀直通；
    // 其余一切大小写或 NFC/NFD 差异必须经 `lstatOf(..., { bigint: true })` 核对 `dev:ino` 一致，防止区分大小写卷冒用。
    if (isExactDarwinRootAlias(a, b, platform)) return true;
    const textCompatible = samePathText(foldForm(a), foldForm(b), platform)
      || isSameRootAlias(foldForm(a), foldForm(b), platform);
    if (!textCompatible) return false;
    const sa = await settleWithin(() => lstatOf(a, { bigint: true }), left());
    if (sa === REALPATH_TIMED_OUT) return 'TIMEOUT';
    const sb = await settleWithin(() => lstatOf(b, { bigint: true }), left());
    if (sb === REALPATH_TIMED_OUT) return 'TIMEOUT';
    const id = entryIdOf(sa);
    return id !== null && id === entryIdOf(sb);
  };

  // 先解析当前目标的真实路径（不立即暴露不存在给未登记目录）
  const targetRealRes = await realpathOutcome(lexical, { timeoutMs: left(), platform, realpathOf, stuckKind: 'gate' });
  if (targetRealRes.timedOut) return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
  const targetReal = targetRealRes.real ? pathModule.resolve(realOf(targetRealRes.real)) : null;

  if (targetReal && isDisallowedRoot(targetReal)) {
    return deny('FORBIDDEN', 403, PATH_GATE_MESSAGES.unregistered);
  }

  const known = await registeredNames(projectsDir, platform);

  let matchedWorkspaceReal = null;

  // 1) 优先校验 ~/.claude/projects 已登记工作区（真实路径祖先链 + macOS /var↔/private/var & /tmp↔/private/tmp 别名 + 链接根工作区链）
  const lookupKnownNames = (curPath) => {
    const aliases = expandDarwinRootAliases(curPath, platform);
    const out = [];
    const seen = new Set();
    for (const cand of aliases) {
      const hit = known.get(projectDirNameKey(projectDirNameOf(cand, platform), platform));
      if (!hit) continue;
      for (const n of hit) {
        if (!seen.has(n)) {
          seen.add(n);
          out.push(n);
        }
      }
    }
    return out;
  };

  if (known.size > 0) {
    if (targetReal) {
      // 1a) targetReal 及其祖先匹配已登记记录
      for (let cur = targetReal; ;) {
        const parent = pathModule.dirname(cur);
        if (parent === cur) break;
        if (!isDisallowedRoot(cur)) {
          const hit = lookupKnownNames(cur);
          if (hit.length > 0) {
            for (const name of hit) {
              const rec = await settleWithin(() => registeredRecordOnDisk(join(projectsDir, name), lstatOf), left());
              if (rec === REALPATH_TIMED_OUT) return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
              if (typeof rec?.cwd !== 'string' || !pathModule.isAbsolute(rec.cwd)) continue;
              if (isDisallowedRoot(rec.cwd)) continue;
              const same = await sameRegisteredPath(rec.cwd, cur);
              if (same === 'TIMEOUT') return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
              if (same) {
                matchedWorkspaceReal = cur;
                break;
              }
            }
          }
        }
        if (matchedWorkspaceReal) break;
        cur = parent;
      }

      // 1b) 链接为根的已登记工作区（完整复用 checkWorkspacePath 的 4 条防伪规则）
      if (!matchedWorkspaceReal) {
        let projectsReal;
        for (let cur = lexical; ;) {
          const parent = pathModule.dirname(cur);
          if (parent === cur) break;
          const names = lookupKnownNames(cur);
          if (names.length > 0) {
            const own = await lstatWithin(lstatOf, cur, left());
            if (own === REALPATH_TIMED_OUT) return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
            if (own?.isSymbolicLink?.()) {
              const r = await realpathOutcome(cur, { timeoutMs: left(), platform, realpathOf, stuckKind: 'gate' });
              if (r.timedOut) return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
              if (r.real) {
                const rootReal = pathModule.resolve(realOf(r.real));
                const rootAllowed = inside(targetReal, rootReal)
                  && !isDisallowedRoot(rootReal)
                  && !inside(homeLex, rootReal)
                  && !(homeReal && inside(homeReal, rootReal))
                  && !inside(projectsDir, rootReal);
                let projectsOk = rootAllowed;
                if (projectsOk) {
                  if (projectsReal === undefined) {
                    const pr = await realpathOutcome(pathModule.resolve(projectsDir), { timeoutMs: left(), platform, realpathOf, stuckKind: 'gate' });
                    if (pr.timedOut) return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
                    projectsReal = pr.real ? pathModule.resolve(realOf(pr.real)) : null;
                  }
                  if (projectsReal && inside(projectsReal, rootReal)) projectsOk = false;
                }
                const linkCreatedAt = projectsOk ? createdAtMs(own) : null;
                if (projectsOk && linkCreatedAt !== null) {
                  for (const name of names) {
                    const rec = await settleWithin(() => registeredRecordOnDisk(join(projectsDir, name), lstatOf), left());
                    if (rec === REALPATH_TIMED_OUT) return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
                    if (typeof rec?.cwd !== 'string' || !pathModule.isAbsolute(rec.cwd)) continue;
                    if (isDisallowedRoot(rec.cwd)) continue;
                    const same = await sameRegisteredPath(rec.cwd, cur);
                    if (same === 'TIMEOUT') return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
                    if (same && Number.isFinite(rec.registeredAtMs) && Math.floor(linkCreatedAt) <= Math.floor(rec.registeredAtMs)) {
                      matchedWorkspaceReal = rootReal;
                      break;
                    }
                  }
                }
              }
            }
          }
          if (matchedWorkspaceReal) break;
          cur = parent;
        }
      }
    } else {
      // 磁盘不存在目标：仅按词法祖先核验是否属于已登记工作区，未命中一律 403 防存在性探测
      for (let cur = lexical; ;) {
        const parent = pathModule.dirname(cur);
        if (parent === cur) break;
        if (!isDisallowedRoot(cur)) {
          const hit = lookupKnownNames(cur);
          if (hit.length > 0) {
            for (const name of hit) {
              const rec = await settleWithin(() => registeredRecordOnDisk(join(projectsDir, name), lstatOf), left());
              if (rec === REALPATH_TIMED_OUT) return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
              if (typeof rec?.cwd !== 'string' || !pathModule.isAbsolute(rec.cwd)) continue;
              if (isDisallowedRoot(rec.cwd)) continue;
              const same = await sameRegisteredPath(rec.cwd, cur);
              if (same === 'TIMEOUT') return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
              if (same) {
                matchedWorkspaceReal = cur;
                break;
              }
            }
          }
        }
        if (matchedWorkspaceReal) break;
        cur = parent;
      }
    }
  }

  // 2) 未命中已登记工作区时，再校验活跃会话工作区（覆盖新会话首轮未落盘窗口）；
  // 单条慢盘超时仅记录并继续检查其余根，避免单条断连盘拖垮其余合法工作区。
  let hadActiveTimeout = false;
  if (!matchedWorkspaceReal && Array.isArray(activeWorkspaces) && activeWorkspaces.length > 0) {
    const perItemBudget = Math.max(50, Math.min(2000, Math.floor(timeoutMs / Math.max(1, activeWorkspaces.length))));
    for (const rawWs of activeWorkspaces) {
      if (left() <= 0) {
        hadActiveTimeout = true;
        break;
      }
      if (typeof rawWs !== 'string' || !rawWs || !pathModule.isAbsolute(rawWs) || isWindowsNetworkPath(rawWs, platform)) {
        continue;
      }
      const wsLex = pathModule.resolve(rawWs);
      if (isDisallowedRoot(wsLex)) continue;
      const wsRealRes = await realpathOutcome(wsLex, {
        timeoutMs: Math.min(Math.max(left(), 1), perItemBudget),
        platform,
        realpathOf,
        stuckKind: 'gate',
      });
      if (wsRealRes.timedOut) {
        hadActiveTimeout = true;
        continue;
      }
      const wsReal = wsRealRes.real ? pathModule.resolve(realOf(wsRealRes.real)) : null;
      if (wsReal && isDisallowedRoot(wsReal)) continue;
      if (targetReal && wsReal && inside(targetReal, wsReal)) {
        matchedWorkspaceReal = wsReal;
        break;
      }
      if (!targetReal && inside(lexical, wsLex)) {
        matchedWorkspaceReal = wsReal || wsLex;
        break;
      }
    }
  }

  // 未命中任何已知工作区：若有慢盘超时返 504，否则统一 403 FORBIDDEN（不泄存在性）
  if (!matchedWorkspaceReal) {
    if (hadActiveTimeout) {
      return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
    }
    return deny('FORBIDDEN', 403, PATH_GATE_MESSAGES.unregistered);
  }

  // 已命中已知工作区，但磁盘上不存在或不是目录 → 400 INVALID
  if (!targetReal) {
    return deny('INVALID', 400, 'within directory not found');
  }
  const stRes = await statWithin(targetReal, {
    statOf,
    timeoutMs: left(),
    platform,
    stuckKind: 'gate',
  });
  if (stRes.timedOut) return deny('TIMEOUT', 504, PATH_GATE_MESSAGES.timeout);
  if (stRes.error || !stRes.stat || !stRes.stat.isDirectory()) {
    return deny('INVALID', 400, 'within must be an existing directory');
  }

  return { ok: true, real: targetReal, lexical, workspaceReal: matchedWorkspaceReal };
}

/** 剥离 Windows 扩展长路径前缀（`\\?\UNC\` / `\\?\`），供跨平台根包含校验共用。 */
export function stripWinExtendedPrefix(p) {
  if (p.startsWith('\\\\?\\UNC\\') || p.startsWith('\\\\?\\unc\\')) {
    return `\\\\${p.slice(8)}`;
  }
  if (p.startsWith('\\\\?\\')) {
    return p.slice(4);
  }
  return p;
}

/** 跨平台校验 `realTarget` 是否位于 `realRoot` 之下（允许相等），Windows 下先剥离长路径前缀并忽略大小写。 */
export function isPathWithinRoot(realRoot, realTarget, platform = process.platform) {
  const isWin = platform === 'win32';
  const rootNorm = isWin ? stripWinExtendedPrefix(String(realRoot)).toLowerCase() : String(realRoot);
  const targetNorm = isWin ? stripWinExtendedPrefix(String(realTarget)).toLowerCase() : String(realTarget);
  if (rootNorm === targetNorm) return true;
  const pathMod = isWin ? nodePath.win32 : nodePath;
  const rel = pathMod.relative(rootNorm, targetNorm);
  return rel !== '' && !rel.startsWith('..') && !pathMod.isAbsolute(rel);
}

/**
 * r373: 跨平台严格子路径校验（不允许相等，强制分隔符边界，防同前缀逃逸）。
 * 先剥离 Windows 长路径前缀（含 `\\?\UNC\`）并按平台规范化（Windows 统一 `\` 转小写，macOS 做 NFC）。
 */
export function isStrictChildPath(target, baseDir, platform = process.platform) {
  if (typeof target !== 'string' || typeof baseDir !== 'string' || !target || !baseDir) return false;
  if (target.includes('\0') || baseDir.includes('\0')) return false;
  const isWin = platform === 'win32';
  const sepChar = isWin ? '\\' : '/';
  const normalize = (p) => {
    const stripped = stripWin32LongPrefix(p);
    if (isWin) {
      return nodePath.win32.resolve(stripped.replace(/\//g, '\\')).toLowerCase();
    }
    const resolved = nodePath.posix.resolve(stripped.replace(/\\/g, '/'));
    return platform === 'darwin' ? resolved.normalize('NFC') : resolved;
  };
  const normBase = normalize(baseDir);
  const normTarget = normalize(target);
  if (!normBase || !normTarget || normTarget === normBase) return false;
  const prefix = normBase.endsWith(sepChar) ? normBase : `${normBase}${sepChar}`;
  return normTarget.startsWith(prefix);
}
