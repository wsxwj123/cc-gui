// computer use 的共享配置层:运行时目录路径常量、应用身份规范化与凭证提示。
//
// 为什么 runtime 目录不直接用 os.homedir():GUI 后端与驱动常由不同 launcher 启动,
// 两者的 $HOME 可能不同(打包后 tauri 启动的后端、终端里的 CLI)。授权/运行时/状态目录
// 必须落在同一个用户级位置,否则"面板里授权了、会话里却说不允许"。所以优先用
// os.userInfo().homedir(登录用户在 /etc/passwd 里的家目录,不受 $HOME 影响)。
//
// r250 起旧引擎(mcp-server/cu_helper)已移除:旧版运行时/venv/能力表/前授权读写不再留在这里。
// 授权 v2 存储见 cu-grants.js;禁止名单见 forbidden-apps.js;面板凭证见 grant-token.js。
import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from 'fs';
import { homedir, userInfo } from 'os';
import { dirname, isAbsolute, join, relative, sep } from 'path';
export { isManagedBrowserProtectedPath, managedBrowserProtectedCandidates } from '../utils/managed-browser-guard.js';

export const RUNTIME_DIR = cuRuntimeDir();
export const GRANTS_FILE = join(RUNTIME_DIR, 'grants.json');
export const APP_NAME_MAX_LENGTH = 200;

// r250 安全修复:电脑操控运行时目录含面板凭证 panel-token、授权文件 grants.json、单实例锁与运行时描述。
// 整棵子树不经通用文件接口列出/读取/写入/删除——否则任何同源页面(含模型浏览器打开的本机页面)请求
// /api/files/read?path=…/panel-token 即可读出凭证,把"凭证只给原生外壳"的防线绕开。
// 基准直接取写入凭证/授权的同源常量 cu-common.RUNTIME_DIR(按 os.userInfo().homedir 定,不受 HOME 环境
// 变量影响),并附带 HOME 派生的同名目录作双保险;每个候选按字面与 realpath 两种形态参与比较。
// 判定以目录身份(dev+ino,沿目标真实路径向上逐级 stat)为主:不依赖平台大小写推断,大小写变体、挂载别名
// 都按同一目录身份认;路径前缀比较仅在目录身份取不到时兜底。任何一步无法确认安全按拒绝处理(fail closed)。
// 本函数同时供 files.js 与 file-changes/file-rewind 路由复用(第 2 轮复审建议 6)。
const CUA_RUNTIME_RELPATH = join('.claude-gui', 'cu-runtime');
const FS_CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';

export function cuaRuntimeCandidates() {
  const list = [];
  for (const cand of [RUNTIME_DIR, join(homedir(), CUA_RUNTIME_RELPATH)]) {
    if (typeof cand !== 'string' || !cand) continue;
    if (!list.includes(cand)) list.push(cand);
    try {
      const r = realpathSync(cand);
      if (r && !list.includes(r)) list.push(r);
    } catch { /* 目录尚不存在:无凭证可保护,字面候选仍参与前缀兜底 */ }
  }
  return list;
}

export function isCuaRuntimePath(real) {
  if (typeof real !== 'string' || !real) return false;
  const dirs = cuaRuntimeCandidates();
  // ① 目录身份:保护目录存在时取 dev+ino,沿目标真实路径逐级向上 stat 比对。
  const ids = new Set();
  for (const d of dirs) {
    try {
      const st = statSync(d);
      if (st && st.isDirectory()) ids.add(`${st.dev}:${st.ino}`);
    } catch { /* 目录不存在或无法查询:不进 ids */ }
  }
  if (ids.size > 0) {
    let cur = real;
    for (let i = 0; i < 64; i += 1) {
      let st = null;
      try {
        st = statSync(cur);
      } catch (e) {
        // 目标(或其祖先)不存在:继续向上找存在的祖先再比对;权限等其它错误无法证明安全,按拒绝处理。
        if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) return true;
      }
      if (st) {
        if (ids.has(`${st.dev}:${st.ino}`)) return true;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  // ② 前缀兜底(目录身份取不到时):与各候选目录按路径前缀比。
  const norm = (s) => (FS_CASE_INSENSITIVE ? String(s).toLowerCase() : String(s));
  const target = norm(real);
  for (const d of dirs) {
    const base = norm(d);
    if (target === base) return true;
    const rel = relative(base, target);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) continue;
    return true;
  }
  return false;
}

function cuRuntimeDir() {
  let home = null;
  try {
    home = userInfo().homedir;
  } catch {
    home = null;
  }
  return join(home || homedir(), '.claude-gui', 'cu-runtime');
}

export const GRANT_FORBIDDEN_MESSAGE = '新增授权需要来自 CC-GUI「桌面操控」面板的确认凭证。请让用户在面板里操作。';

/**
 * 目录安全校验：目录必须是真实目录（非符号链接）、属主为当前用户（POSIX），权限收紧到 mode。
 * 父目录（dirname(dir)，例如 ~/.claude-gui）同样校验：存在时须是真实目录、非符号链接、属主本人，
 * 权限位含 group/other 时收紧到 0700（失败抛错）。Windows 跳过属主与权限位检查。
 * 任何不满足都抛普通 Error，调用方按各自错误契约包装（如 CU_WRITE_FAILED）。
 */
export function ensureSafeDir(dir, mode = 0o700) {
  if (typeof dir !== 'string' || !dir) throw new Error('运行目录路径无效。');
  const parent = dirname(dir);
  if (parent && parent !== dir) ensureOneDir(parent, 0o700);
  ensureOneDir(dir, mode);
}

function ensureOneDir(dir, mode) {
  let st = null;
  try {
    st = lstatSync(dir);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  if (!st) {
    mkdirSync(dir, { recursive: true, mode });
    st = lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`运行目录不是真实目录：${dir}`);
  }
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`运行目录不属于当前用户：${dir}`);
    }
    // 权限位有 group/other 位时收紧（chmod 失败直接抛错，不继续写入）。
    if ((st.mode & 0o077) !== 0) chmodSync(dir, mode);
  }
}

/**
 * 确认卡展示文本清洗：剔除非空白控制符、格式符（含 bidi、零宽）、行/段分隔符；
 * 空白控制符与连续空白折叠为单个空格后 trim；按码点截断到 maxChars（超出加 …）。
 */
export function sanitizeDisplayText(raw, maxChars = 200) {
  if (typeof raw !== 'string') return '';
  const max = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 200;
  let text = raw
    .replace(/[\t\n\v\f\r\u0085]/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(text);
  if (chars.length > max) text = `${chars.slice(0, max).join('')}…`;
  return text;
}

/**
 * 应用身份的规范形态(仅用于**比较/查表**,不改写用户看到的原文)。
 * Windows 的应用身份是 exe 路径:`C:\\Windows\\System32\\notepad.exe` 与
 * `c:/windows/system32/notepad.exe` 是同一个应用(文件系统本就大小写不敏感、正斜杠合法),
 * 不归一化就会出现"面板说已授权、动作却永远被拒"。macOS 的 bundleId 大小写敏感 ⇒ 原样返回。
 */
export function normalizeAppId(id, platformName = process.platform) {
  if (typeof id !== 'string') return '';
  if (platformName !== 'win32') return id;
  let text = id.trim().normalize('NFC');
  if (!text) return '';
  text = text.replace(/\//g, '\\');
  text = text.startsWith('\\\\')
    ? `\\\\${text.replace(/^\\+/, '').replace(/\\+/g, '\\')}`
    : text.replace(/\\+/g, '\\');
  if (/^\\\\\?\\[A-Za-z]:\\/.test(text)) {
    text = text.slice(4);
  }
  while (text.length > 0) {
    const trimmed = text.replace(/\s+$/u, '');
    if (trimmed !== text) { text = trimmed; continue; }
    if (text !== '\\\\' && (text.endsWith('\\') || text.endsWith('.'))) {
      text = text.slice(0, -1);
      continue;
    }
    break;
  }
  return text.toLowerCase();
}

/** 兼容函数 `(msg) => void` 与日志对象 `{ warn?, debug?, log? }` 的安全日志输出辅助。 */
export function emitLog(logger, level, msg) {
  if (!logger) return;
  try {
    if (typeof logger === 'function') {
      logger(msg);
    } else if (typeof logger === 'object') {
      const fn = typeof logger[level] === 'function'
        ? logger[level]
        : (typeof logger.log === 'function' ? logger.log : null);
      if (fn) fn.call(logger, msg);
    }
  } catch { /* 日志异常不干扰主流程 */ }
}

export const APP_ID_MAX_LENGTH = 200;

/**
 * 授权 id 写入前的校验 + 规范化 → { ok:true, id } | { ok:false, error }。
 * 为什么要严:控制符 / 零宽 / 格式字符(Unicode Cc、Cf、行段分隔符)能让一个 id 看起来和名单里
 * 的不一样、从而躲过禁止名单比较;保留名(constructor / __proto__ 等)会和普通对象原型链混淆。
 * macOS 的 bundleId 另有字符集白名单;Windows 是 exe 路径,不套字符集(路径里合法有空格、括号、非 ASCII)。
 */
export function normalizeAppIdForGrant(id, platformName = process.platform) {
  if (typeof id !== 'string') return { ok: false, error: 'bundleId 必须是非空字符串。' };
  const text = id.trim().normalize('NFC');
  if (!text) return { ok: false, error: 'bundleId 必须是非空字符串。' };
  if (text.length > APP_ID_MAX_LENGTH) return { ok: false, error: `bundleId 不能超过 ${APP_ID_MAX_LENGTH} 个字符。` };
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) {
    return { ok: false, error: 'bundleId 不能含控制符、零宽或格式字符。' };
  }
  if (text.includes(',')) return { ok: false, error: 'bundleId 不能含逗号。' };
  if (platformName !== 'win32' && !/^[A-Za-z0-9._-]+$/.test(text)) {
    return { ok: false, error: 'bundleId 只能含字母、数字、点、下划线和连字符。' };
  }
  if (RESERVED_APP_IDS.has(text)) return { ok: false, error: 'bundleId 不能使用保留名称。' };
  return { ok: true, id: text };
}

/**
 * 保留名:Object.prototype 上的全部属性名(constructor、toString、__proto__ …)。授权表是普通对象,
 * 用这些名字当键会和原型链混淆(`apps.constructor` 恒为真值、`apps.__proto__ = x` 换原型),两平台都拒。
 */
export const RESERVED_APP_IDS = new Set(Object.getOwnPropertyNames(Object.prototype));

/** 两个应用身份是不是同一个(平台口径见 normalizeAppId)。 */
export function sameAppId(a, b, platformName = process.platform) {
  const na = normalizeAppId(a, platformName);
  return na !== '' && na === normalizeAppId(b, platformName);
}
