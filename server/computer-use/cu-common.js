// computer use 的共享配置层:运行时目录路径常量、应用身份规范化与凭证提示。
//
// 为什么 runtime 目录不直接用 os.homedir():GUI 后端与驱动常由不同 launcher 启动,
// 两者的 $HOME 可能不同(打包后 tauri 启动的后端、终端里的 CLI)。授权/运行时/状态目录
// 必须落在同一个用户级位置,否则"面板里授权了、会话里却说不允许"。所以优先用
// os.userInfo().homedir(登录用户在 /etc/passwd 里的家目录,不受 $HOME 影响)。
//
// r250 起旧引擎(mcp-server/cu_helper)已移除:旧版运行时/venv/能力表/前授权读写不再留在这里。
// 授权 v2 存储见 cu-grants.js;禁止名单见 forbidden-apps.js;面板凭证见 grant-token.js。
import { homedir, userInfo } from 'os';
import { join } from 'path';

export const RUNTIME_DIR = cuRuntimeDir();
export const GRANTS_FILE = join(RUNTIME_DIR, 'grants.json');
export const APP_NAME_MAX_LENGTH = 200;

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
 * 应用身份的规范形态(仅用于**比较/查表**,不改写用户看到的原文)。
 * Windows 的应用身份是 exe 路径:`C:\\Windows\\System32\\notepad.exe` 与
 * `c:/windows/system32/notepad.exe` 是同一个应用(文件系统本就大小写不敏感、正斜杠合法),
 * 不归一化就会出现"面板说已授权、动作却永远被拒"。macOS 的 bundleId 大小写敏感 ⇒ 原样返回。
 */
export function normalizeAppId(id, platformName = process.platform) {
  if (typeof id !== 'string' || !id) return '';
  if (platformName !== 'win32') return id;
  let text = id.replace(/\//g, '\\').replace(/\\+/g, '\\');
  while (text.endsWith('\\')) text = text.slice(0, -1);
  return text.toLowerCase();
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
