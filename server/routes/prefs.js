import { Router } from 'express';
import { readFile, writeFile, mkdir, rename, appendFile, unlink, open, chmod } from 'fs/promises';
import { readFileSync, statSync } from 'fs';
import { join, dirname, basename } from 'path';
import { homedir } from 'os';
import { renameSession } from '@anthropic-ai/claude-agent-sdk';
import { broadcast, broadcastLocalOnly, broadcastScoped, broadcastSessionFileChange } from '../broadcast.js';
import {
  cancelAllPredicts,
  getInputPredictStatus,
  isValidPredictModel,
  normalizeInputPredictPrefs,
} from '../services/input-predict.js';
import { INPUT_PREDICT_TONES } from '../utils/input-predict-sanitize.js';
import { hasCfMarkerHeaders, isDirectLocalReq } from '../services/auth.js';
import { isPlainObject, parseSafeJson } from '../utils/managed-browser-guard.js';
import {
  BrowserPrefsError,
  isRegisteredPreviewProxyOrigin,
  readBrowserPrefs,
  updateBrowserPrefs,
} from '../utils/browser-prefs.js';
import {
  findSessionFile,
  isSessionIdShape,
  locatePinnedSessionFile,
  resolvePinnedSessionItems,
} from '../services/session-reader.js';
import { applySessionSyncPut, normalizeSessionSync, SYNC_KINDS } from '../session-sync.js';
import { SESSION_UUID_RE } from '../utils/safe-path.js';
import { permissionClass } from '../services/xsession-policy.js';
import { ensureBackup } from '../utils/guarded-json.js';
import { parsePrefsJson, readDisableResponseCompressionSync } from '../utils/prefs-json.js';
import { atomicWriteJson } from '../utils/atomic-json.js';
import { isTunnelRestrictedRead, isTunnelRestrictedReq } from '../services/local-only-gate.js';
import {
  normalizeControlFeedPrefs,
  normalizeControlFeedState,
} from '../utils/control-feed-schema.js';

// Server-side preferences that must be SHARED across devices (phone + Mac).
// Today this is just the hidden-projects list: it used to live in each
// browser's localStorage, so a phone (empty localStorage) showed every project
// the user had hidden on the Mac. Persisting it here makes the project list
// identical on every device. Device-local prefs (font, theme, pane widths)
// intentionally stay in localStorage.
const router = Router();
const prefsPath = () => join(homedir(), '.claude-gui', 'prefs.json');

// 只读接口用:读不出 / 损坏回 {}(各 GET 回默认值)。写入路径("读 → 改 → 写")一律用 loadPrefsForWrite,
// 否则读失败当成空、写回时把其它偏好整份抹掉(r151e ②)。
export async function loadPrefs() {
  try { return parsePrefsJson(await readFile(prefsPath(), 'utf-8')); }
  catch { return {}; }
}

// r151a:第三方 provider 的「自动」档总开关(thirdPartyAuto,默认关)的同步读取。
// 同步是因为调用方都在同步路径上(cleanChildEnv、/chat 入口门控、审核状态组装)。
// 文件不存在、损坏、键缺失或值不是布尔 true → false;只读,不改写文件。
export function readThirdPartyAutoSync() {
  try { return parsePrefsJson(readFileSync(prefsPath(), 'utf-8'))?.thirdPartyAuto === true; }
  catch { return false; }
}

// r193:「发送时直接带上图片」开关 imageInline(默认开)的同步读取。/chat 与 /chat/steer 每次发送现读,改了立刻生效。
// 只有盘上明确写着布尔 false 才算关;文件不存在、损坏、键缺失或其它值 → true(默认开)。只读,不改写文件。
export function readImageInlineSync() {
  try { return parsePrefsJson(readFileSync(prefsPath(), 'utf-8'))?.imageInline !== false; }
  catch { return true; }
}

// r298:「允许联网获取同步歌词（lrclib.net）」开关 mediaLyricsEnabled(默认开)的同步读取。
// 只有盘上明确写着布尔 false 才算关;文件不存在、损坏、键缺失或其它值 → true(默认开)。只读,不改写文件。
export function readMediaLyricsEnabledSync() {
  try { return parsePrefsJson(readFileSync(prefsPath(), 'utf-8'))?.mediaLyricsEnabled !== false; }
  catch { return true; }
}

// r377: 总控推送更新偏好与防回放状态同步只读辅助（纯单向依赖 control-feed-schema.js，零循环导入）。
export function readControlFeedBundleSync() {
  try {
    const parsed = parsePrefsJson(readFileSync(prefsPath(), 'utf-8'));
    return {
      prefs: normalizeControlFeedPrefs(parsed?.controlFeed),
      state: normalizeControlFeedState(parsed?.controlFeedState),
    };
  } catch {
    return {
      prefs: normalizeControlFeedPrefs({}),
      state: normalizeControlFeedState({}),
    };
  }
}

export function readControlFeedPrefsSync() {
  return readControlFeedBundleSync().prefs;
}

export function readControlFeedStateSync() {
  return readControlFeedBundleSync().state;
}

// r312:「禁用模型响应压缩」开关的同步读取实现位于零外部依赖的 utils/prefs-json.js，此处继续 re-export 保持既有导出面。
export { readDisableResponseCompressionSync };

// r298: 联网歌词开关关闭时的进程内通知钩子（供 lyricsService 立即清 LRU 并 abort 在途上游请求，避免循环依赖）。
const mediaLyricsDisabledHooks = new Set();
export function registerMediaLyricsDisabledHook(fn) {
  if (typeof fn !== 'function') return () => {};
  mediaLyricsDisabledHooks.add(fn);
  return () => { mediaLyricsDisabledHooks.delete(fn); };
}

// r344 / r358:「派子代理前先询问我」全局总开关（subagentSpawnApproval，默认关闭 false）。
// 同步读取供 PreToolUse / canUseTool 直接判：
//   - ENOENT → 重置签名缓存为 'missing' 且确立 lastGood = false，返回默认 false；
//   - 存在且解析为纯对象 → 仅盘上显式为严格布尔 true 时返 true，其余（缺失/false/非布尔）返默认 false；
//   - 非 ENOENT 读失败或损坏 JSON → 不缓存本次异常，回退 lastGood ?? true（起步即损坏时 Fail-Closed 偏严）。
export const SUBAGENT_SPAWN_APPROVAL_DEFAULT = false;
const subagentApprovalChangedHooks = new Set();
export function registerSubagentApprovalChangedHook(fn) {
  if (typeof fn !== 'function') return () => {};
  subagentApprovalChangedHooks.add(fn);
  return () => { subagentApprovalChangedHooks.delete(fn); };
}

// r349 M7: 首页可选实时天气偏好变更钩子（供 home-weather.js 立即清缓存与冷却，避免循环导入）。
const homeWeatherChangedHooks = new Set();
export function registerHomeWeatherChangedHook(fn) {
  if (typeof fn !== 'function') return () => {};
  homeWeatherChangedHooks.add(fn);
  return () => { homeWeatherChangedHooks.delete(fn); };
}

const HOME_WEATHER_MAX_CITY_LEN = 40;
// 拦截所有 ASCII 控制字符；首尾空白在 trim 时处理（保留仅含空白与制表符的纯空白串被归为 "" 的兼容，中间或含换行/NUL/回车均拦截）。
const HOME_WEATHER_CTRL_RAW_RE = /[\u0000-\u0008\u000A-\u001F\u007F]/;
const HOME_WEATHER_CTRL_TRIMMED_RE = /[\u0000-\u001F\u007F]/;

export function normalizeHomeWeatherPrefs(raw) {
  const hw = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  // r353: 默认开启实时天气（缺失/损坏/非布尔均自愈为 true，仅严格布尔 false 视作关闭）
  const enabled = hw?.enabled !== false;
  let city = '';
  if (typeof hw?.city === 'string' && !HOME_WEATHER_CTRL_RAW_RE.test(hw.city)) {
    const t = hw.city.trim();
    if (!HOME_WEATHER_CTRL_TRIMMED_RE.test(t) && t.length <= HOME_WEATHER_MAX_CITY_LEN) {
      city = t;
    }
  }
  return { enabled, city };
}

export async function loadHomeWeatherPrefs() {
  const prefs = await loadPrefs();
  return normalizeHomeWeatherPrefs(prefs?.homeWeather);
}

// r345: 依赖反转桥接（由 services/side-branches.js 顶层注入），避免 prefs.js ↔ chat.js/side-branches.js 循环导入触发 TDZ。
let sessionSyncPermBridge = null;
export function setSessionSyncPermissionBridge(bridge) {
  sessionSyncPermBridge = bridge && typeof bridge === 'object' ? bridge : null;
}
let subagentApprovalCache = null; // { sig, value }
let subagentApprovalLastGood = null; // 最近一次成功读取或写入的值，null 表示尚未成功读过（起步即损坏时 Fail-Closed 回退 true）
let subagentApprovalLastGoodPath = null;
export function readSubagentSpawnApprovalSync() {
  const p = prefsPath();
  if (subagentApprovalLastGoodPath !== null && subagentApprovalLastGoodPath !== p) {
    subagentApprovalCache = null;
    subagentApprovalLastGood = null;
    subagentApprovalLastGoodPath = null;
  }
  try {
    const st = statSync(p, { throwIfNoEntry: false });
    if (!st) {
      subagentApprovalLastGood = SUBAGENT_SPAWN_APPROVAL_DEFAULT;
      subagentApprovalLastGoodPath = p;
      subagentApprovalCache = { sig: `${p}|missing`, value: SUBAGENT_SPAWN_APPROVAL_DEFAULT };
      return SUBAGENT_SPAWN_APPROVAL_DEFAULT;
    }
    const sig = `${p}|${st.mtimeMs}:${st.size}:${st.ino}`;
    if (subagentApprovalCache?.sig === sig) return subagentApprovalCache.value;
    const raw = readFileSync(p, 'utf-8');
    const parsed = parsePrefsJson(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      subagentApprovalCache = null;
      return subagentApprovalLastGood ?? true;
    }
    const value = parsed.subagentSpawnApproval === true;
    subagentApprovalLastGood = value;
    subagentApprovalLastGoodPath = p;
    subagentApprovalCache = { sig, value };
    return value;
  } catch (e) {
    if (e?.code === 'ENOENT') {
      subagentApprovalLastGood = SUBAGENT_SPAWN_APPROVAL_DEFAULT;
      subagentApprovalLastGoodPath = p;
      subagentApprovalCache = { sig: `${p}|missing`, value: SUBAGENT_SPAWN_APPROVAL_DEFAULT };
      return SUBAGENT_SPAWN_APPROVAL_DEFAULT;
    }
    subagentApprovalCache = null;
    return subagentApprovalLastGood ?? true;
  }
}

// r151b:跨会话消息总开关 xsEnabled(默认关,接口 X.3.5)的同步读取,同 readThirdPartyAutoSync 的口径:
// 文件不存在、损坏、键缺失或值不是布尔 true(含手写的 "true"、1)→ false;只读,不报错、不改写文件。
// 同步是因为 /api/xsession/* 的开关闸门与 /chat 入口钩子都在请求路径上直接判。
export function readXsEnabledSync() {
  try { return parsePrefsJson(readFileSync(prefsPath(), 'utf-8'))?.xsEnabled === true; }
  catch { return false; }
}

// r151k:会话常驻的空闲回收时长(keepAliveIdle,默认 1h)。'never' = 不自动回收进程。
// 同步读是因为 chat.js 的 finalize / idleReclaim 都在同步路径上现读(用户中途改设置要生效);
// 文件不存在、损坏、键缺失或值不在枚举里 → '1h';只读,不改写文件。
export const KEEP_ALIVE_IDLE_VALUES = Object.freeze(['15m', '30m', '1h', '2h', '4h', 'never']);
export const KEEP_ALIVE_IDLE_DEFAULT = '1h';
export function normalizeKeepAliveIdle(v) {
  return typeof v === 'string' && KEEP_ALIVE_IDLE_VALUES.includes(v) ? v : KEEP_ALIVE_IDLE_DEFAULT;
}
// r151s:读法同 readPrefsObjectSync(剥 BOM、读不出/坏文件写一行警告且同一种失败只写一次)。
export function readKeepAliveIdleSync() {
  return normalizeKeepAliveIdle(readPrefsObjectSync().prefs?.keepAliveIdle);
}

// r361a:「AI 运行中发送消息默认方式」(busySendMode,默认 'queue')。
// 文件不存在、损坏、键缺失或值不在枚举里 → 'queue';只读,不改写文件。
export const BUSY_SEND_MODE_VALUES = Object.freeze(['queue', 'steer']);
export const BUSY_SEND_MODE_DEFAULT = 'queue';
export function normalizeBusySendMode(v) {
  return typeof v === 'string' && BUSY_SEND_MODE_VALUES.includes(v) ? v : BUSY_SEND_MODE_DEFAULT;
}
export function readBusySendModeSync() {
  return normalizeBusySendMode(readPrefsObjectSync().prefs?.busySendMode);
}

// r151s:静默看门狗的等待时长(stallTimeout,默认 5m;'never' = 到点只提示、不结束回合,仍按 5 分钟计时,毫秒映射见 chat.js 的
// resolveStallMs)。看门狗每收到一条上游消息都重新计时并现读这个设置,所以读取带缓存:偏好文件的修改时间、大小(外加 inode)都没变
// 就复用上次结果;本模块自己写盘(savePrefs)后清掉缓存。文件不存在、损坏、键缺失或值不在枚举里 → '5m';只读,不改写文件。
export const STALL_TIMEOUT_VALUES = Object.freeze(['5m', '10m', '20m', 'never']);
export const STALL_TIMEOUT_DEFAULT = '5m';
export function normalizeStallTimeout(v) {
  return typeof v === 'string' && STALL_TIMEOUT_VALUES.includes(v) ? v : STALL_TIMEOUT_DEFAULT;
}
let stallTimeoutCache = null; // { sig, value }
let stallTimeoutLastGood = null; // r184:最近一次读成功(含文件不存在、坏 JSON)得到的值;null = 从没读成功过
let stallTimeoutLastGoodPath = null;
export function readStallTimeoutSync() {
  const p = prefsPath();
  if (stallTimeoutLastGoodPath !== null && stallTimeoutLastGoodPath !== p) {
    stallTimeoutCache = null;
    stallTimeoutLastGood = null;
    stallTimeoutLastGoodPath = null;
  }
  let sig = null; // null = 这次不缓存(stat 本身失败且不是"文件不存在",交给下面的读取去报)
  try {
    // 没设过设置时文件常年不存在:throwIfNoEntry:false 让 stat 直接回 undefined,不必每条上游消息都抛一次异常
    const st = statSync(p, { throwIfNoEntry: false });
    sig = st ? `${p}|${st.mtimeMs}:${st.size}:${st.ino}` : `${p}|missing`;
  } catch { /* 其它 stat 失败:sig 留 null */ }
  if (sig !== null && stallTimeoutCache?.sig === sig) return stallTimeoutCache.value;
  const { prefs, readFailed } = readPrefsObjectSync();
  // 读不出(文件在、却被杀软 / 同步盘 / 编辑器占着,或没权限、句柄用尽)多半是瞬时的:这次不缓存 —— 否则占用解除后
  // 文件特征没变,用户设的值会一直被无视,直到文件下次改写或重启。坏 JSON 照常缓存,免得每条上游消息都重读一遍坏文件。
  // r184:读不出的这一次返回上一次读成功的结果(用户设了 20 分钟或「从不」时,不因为文件被占用的一瞬间回到 5 分钟把回合提前结束);
  // 从没读成功过才回默认。「文件不存在」「坏 JSON」不算读不出,照旧回默认并记为最近一次结果。
  if (readFailed) {
    stallTimeoutCache = null;
    return stallTimeoutLastGood ?? STALL_TIMEOUT_DEFAULT;
  }
  const value = normalizeStallTimeout(prefs?.stallTimeout);
  stallTimeoutLastGood = value;
  stallTimeoutLastGoodPath = p;
  stallTimeoutCache = sig === null ? null : { sig, value };
  return value;
}

// r151s:「空闲回收」「静默超时」两个同步读取共用的读文件 + 解析。开头的 UTF-8 BOM 先剥掉再解析(同 parsePrefsObject:记事本 /
// PowerShell 存出的合法文件不算坏)。返回 { prefs, readFailed }:文件不存在 → prefs 为 {};读不出、或内容不是 JSON 对象 → prefs 为
// null(调用方回各自的默认值),并写一行警告;readFailed 只在"文件在、却读不出"时为真(调用方据此不缓存这次结果)。
// 警告只写失败种类,不带文件内容(JSON.parse 的报错原文会引用内容片段);同一种失败只写一次,读成功或文件消失后清零,之后再坏会重新
// 提示 —— 看门狗每条上游消息都会读,坏文件不能每次刷一行。
let lastPrefsSyncFailure = null;
function warnPrefsSyncFailure(kind, what) {
  if (lastPrefsSyncFailure === kind) return;
  lastPrefsSyncFailure = kind;
  console.warn(`[prefs] prefs.json ${what},空闲回收、静默超时按默认值处理(同样的问题不再重复提示)`);
}
function readPrefsObjectSync() {
  const p = prefsPath();
  let text;
  try { text = readFileSync(p, 'utf-8'); } catch (e) {
    if (e?.code === 'ENOENT') { lastPrefsSyncFailure = null; return { prefs: {}, readFailed: false }; }
    warnPrefsSyncFailure(`${p}|read:${e?.code || 'unknown'}`, `读取失败(${e?.code || '未知错误'})`);
    return { prefs: null, readFailed: true };
  }
  let v = null;
  try { v = parsePrefsJson(text); } catch { v = null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    warnPrefsSyncFailure(`${p}|invalid`, '不是合法的 JSON 对象');
    return { prefs: null, readFailed: false };
  }
  lastPrefsSyncFailure = null;
  return { prefs: v, readFailed: false };
}

/**
 * r151c:跨会话的全部偏好键,一次读文件(接口 X.3.5 的读取规则;读到非法值不报错、不改写文件):
 * · enabled    —— xsEnabled === true(同 readXsEnabledSync);
 * · enabledAt  —— xsEnabledAt(内部键:xsEnabled 由关变开的同一次写入里记的 ISO 时刻);不是能解析成时刻的字符串 → null
 *                 (此时所有发送档案都不认);
 * · inbound    —— xsInbound,只留键是会话 id 形状、值是 "auto" 或 "card" 的条目;不是对象 → {}。
 *                 r151k:显式 "card" 也保留(不再靠删键表示 card),这样才能区分「显式等你确认」与
 *                 「没设置(默认自动处理)」;映射见 inboundModeOf。
 * · autoPaused —— xsAutoPaused === true。
 */
export function normalizeXsPrefs(prefs) {
  const p = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
  const at = typeof p.xsEnabledAt === 'string' && !Number.isNaN(Date.parse(p.xsEnabledAt)) ? p.xsEnabledAt : null;
  const inbound = {};
  const raw = p.xsInbound;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, mode] of Object.entries(raw)) {
      if ((mode === 'auto' || mode === 'card') && isSessionIdShape(id)) inbound[id] = mode;
    }
  }
  return {
    enabled: p.xsEnabled === true, enabledAt: at, inbound, autoPaused: p.xsAutoPaused === true,
    inboundDefault: inboundDefaultOf(p),
  };
}
/**
 * r151q:没单独设置过的会话的接收设置默认值('auto' | 'card')。
 * · 偏好 xsInboundDefault 是 'auto' / 'card' → 用它;其它值按没有这个键处理;
 * · 没有时:开过总开关 → 'card',否则 → 'auto'。"开过" = 有 xsEnabledAt 键(r151c 起由关变开时写、关开关不删;
 *   键在但值不是合法时刻也算,偏保守),或总开关此刻开着(xsEnabled === true)。后者覆盖一期升级上来的用户
 *   (总开关开着、没有启用时刻):启动时的 backfillXsEnabledAt 补记完成前、或补记写盘失败时,也落在卡片 ——
 *   权限类默认值出错时要落在更严的一档。新用户第一次打开总开关时同一次写入记了 xsInboundDefault:'auto',不受影响。
 * 0.2.426 起曾把所有人的默认改成自动处理,这里让以前开过总开关的用户回到更保守的卡片;不会让任何会话从卡片变成自动。
 * 新用户:第一次打开总开关的那次写入同时写 xsInboundDefault:'auto'(见 routes/xsession.js),所以仍默认自动处理。
 */
export function inboundDefaultOf(prefs) {
  const p = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
  if (p.xsInboundDefault === 'auto' || p.xsInboundDefault === 'card') return p.xsInboundDefault;
  return p.xsEnabledAt !== undefined || p.xsEnabled === true ? 'card' : 'auto';
}
/**
 * 会话的接收设置最终值:显式 'card' / 'auto' 照用;没设置(或值不合法)→ defaultMode。
 * defaultMode 由调用方传 normalizeXsPrefs 结果里的 inboundDefault;缺省或不合法按 'card'(漏传只会更保守,不会放宽成自动)。
 * 这是跨会话入站的唯一映射口径:列表、单条、list_sessions、自动处理判定全部走这里,避免各处各写一份后漂移。
 * 会话 id 不分大小写。
 */
export function inboundModeOf(inbound, sessionId, defaultMode) {
  const fallback = defaultMode === 'auto' ? 'auto' : 'card';
  if (!inbound || typeof inbound !== 'object' || typeof sessionId !== 'string' || !sessionId) return fallback;
  const id = sessionId.toLowerCase();
  for (const [k, mode] of Object.entries(inbound)) {
    if (String(k).toLowerCase() === id) return mode === 'card' || mode === 'auto' ? mode : fallback;
  }
  return fallback;
}
export function readXsPrefsSync() {
  const { readFailed: _readFailed, ...prefs } = readXsPrefsDetailedSync();
  return prefs;
}
/**
 * r151d:发送档案写盘失败的会话(xsProfileWriteFailed,内部键;只记会话 id,不记档案内容)。读取规则同上(读到非法值不报错、
 * 不改写文件):不是数组 → [];只留会话 id 形状的字符串,转小写、去重(重复的按最后一次出现排);最多留最后
 * XS_PROFILE_WRITE_FAILED_MAX 个。写入由 services/xsession.js 经 updatePrefsStrict 做(并进盘上已有的名单;超上限时只写最近加入的)。
 */
export const XS_PROFILE_WRITE_FAILED_MAX = 256;
export function normalizeXsProfileWriteFailed(prefs) {
  const raw = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs.xsProfileWriteFailed : undefined;
  if (!Array.isArray(raw)) return [];
  const ids = new Set();
  for (const id of raw) {
    if (typeof id !== 'string' || !isSessionIdShape(id)) continue;
    const k = id.toLowerCase();
    ids.delete(k);
    ids.add(k);
  }
  return [...ids].slice(-XS_PROFILE_WRITE_FAILED_MAX);
}
/**
 * r151d 判官 R1:{ ids, readFailed }。这个键的默认值 [](没有标记)是放宽方向 —— 读不出时若当成 [],被标记的会话会按盘上那份
 * 较旧、可能更宽的档案判 —— 所以不套已有键"读不出按默认"的规则:文件不存在 → { ids: [], readFailed: false };文件在、却读不出
 * 或解析不了(Windows 上被杀毒 / 备份软件占着的 EBUSY / EPERM 等)→ { ids: [], readFailed: true },调用方在读到之前一律按没有档案判。
 * 读到的内容按上面的规则规范化(非法值不报错、不改写文件)。
 */
export function readXsProfileWriteFailedSync() {
  let prefs = null;
  let readFailed = false;
  try { prefs = parsePrefsJson(readFileSync(prefsPath(), 'utf-8')); } catch (e) { readFailed = e?.code !== 'ENOENT'; }
  return { ids: normalizeXsProfileWriteFailed(prefs), readFailed };
}
/**
 * 同 readXsPrefsSync,另给 readFailed:文件在、却读不出或解析不了时为 true(文件不存在不算,此时总开关就是关的),其余字段按默认。
 * r151c 审计 S1:发送档案的两个钩子据此区分"总开关真的关着"与"偏好读失败"(后者不能静默跳过)。
 */
export function readXsPrefsDetailedSync() {
  let prefs = null;
  let readFailed = false;
  try { prefs = parsePrefsJson(readFileSync(prefsPath(), 'utf-8')); } catch (e) { readFailed = e?.code !== 'ENOENT'; }
  const normalized = normalizeXsPrefs(prefs);
  // r151q:读不出时 normalizeXsPrefs(null) 会按"没开过总开关"给 'auto',读失败的这一会儿列表与 list_sessions 就显示成自动处理。
  // 没单独设置过的会话的默认值是权限类设置,出错时落在更严的一档:读失败一律 'card'(readXsPrefsSync 也经这里)。
  if (readFailed) normalized.inboundDefault = 'card';
  return { ...normalized, readFailed };
}
// 原子写:先写临时文件再 rename(rename 同目录原子)。此前 writeFile 直写,进程崩溃/
// 断电写一半 → JSON 损坏 → loadPrefs 回落 {} → 下一次任何 PUT 把整份 prefs 静默重置。
// r361a: 保留 prefs.json.tmp.<pid>.<seq> 临时文件名(兼容 check-r151f-saveprefs-tmp.mjs),
// 补齐动态 prefsPath()、独占 open('wx', 0o600)、fsync、Windows rename 退避重试与 POSIX 0600 权限。
const WIN_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
let tmpSeq = 0;
async function savePrefs(obj) {
  const p = prefsPath();
  await mkdir(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.tmp.${process.pid}.${tmpSeq++}`;
  let created = false;
  let fh = null;
  try {
    fh = await open(tmp, 'wx', 0o600);
    created = true;
    await fh.writeFile(JSON.stringify(obj, null, 2), 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tmp, p);
        break;
      } catch (err) {
        if (process.platform === 'win32' && WIN_RENAME_RETRY_CODES.has(err?.code) && attempt < 3) {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        throw err;
      }
    }
    if (process.platform !== 'win32') {
      await chmod(p, 0o600).catch(() => {});
    }
    stallTimeoutCache = null; // r151s:自己刚写过,不靠修改时间判断(时间精度粗的文件系统上同大小的连续两次写会被当成没变)
    subagentApprovalCache = null; // r344:同步清子代理审批开关缓存
  } catch (e) {
    if (fh) { try { await fh.close(); } catch {} fh = null; }
    // r151e 判官建议 1:仅在临时文件已创建时删除残留再把原错误抛回,目录不可写 open 失败时不触发多余 unlink。
    if (created) await unlink(tmp).catch(() => {});
    throw e;
  }
}
// 写串行化:所有 prefs 写都是 read-merge-write,并发(手机+桌面同时 PUT)会互相覆盖
// 丢一路。模块级 promise 链把「load→merge→save」整段排队,同一时刻只有一段在跑。
// ponytail: 进程内全局队列;prefs 写频率极低,不值得按 key 分锁。
let prefsQueue = Promise.resolve();
function withPrefsQueue(task) {
  const run = prefsQueue.then(task);
  prefsQueue = run.then(() => {}, () => {}); // 失败不断链
  return run;
}

// r151e ②:写入路径的严格读,只在写队列里调用(同一时刻只有一段"读 → 改 → 写"在跑):
// · 文件不存在 → {}(照旧新建);
// · 文件在、却读不出(EACCES / EBUSY / EPERM …,Windows 上被杀毒 / 备份软件占着)→ 原样抛错:整次放弃、不写盘,调用方回它已有的
//   写失败响应。之前 loadPrefs 回 {},写回时把其它偏好整份抹掉;
// · 内容不是合法的 JSON 对象(截断的 JSON、[]、null、数字…)→ 隔 PREFS_REREAD_DELAY_MS 重读一次(别的程序可能正写到一半);
//   仍然不对:rebuildCorrupt 为真时把原字节原样另存为同目录 prefs.json.corrupt-<毫秒时刻>(guarded-json 的 ensureBackup:临时文件 +
//   独占落名,同一份坏内容只备份一次),按 {} 返回(用户卡点 A 选"备份后从空白重建");备份失败按读不出抛错。rebuildCorrupt 为假时
//   抛 PREFS_UNREADABLE,不备份、不写。
// 开头的 UTF-8 BOM 先剥掉再解析(同 guarded-json r128:记事本 / PowerShell 存出的合法文件不算坏,写回时不带 BOM)。
const PREFS_REREAD_DELAY_MS = 100;
async function readPrefsBytes() {
  try { return await readFile(prefsPath()); } catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}
function parsePrefsObject(raw) {
  try {
    const v = parsePrefsJson(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}
async function loadPrefsForWrite({ rebuildCorrupt = true } = {}) {
  let raw = await readPrefsBytes();
  if (raw === null) return {};
  let prefs = parsePrefsObject(raw);
  if (prefs) return prefs;
  await new Promise((r) => setTimeout(r, PREFS_REREAD_DELAY_MS));
  raw = await readPrefsBytes();
  if (raw === null) return {};
  prefs = parsePrefsObject(raw);
  if (prefs) return prefs;
  if (!rebuildCorrupt) throw Object.assign(new Error('偏好文件的内容不是 JSON 对象'), { code: 'PREFS_UNREADABLE' });
  const backup = await ensureBackup(prefsPath(), raw);
  console.warn(`[prefs] prefs.json 不是合法的 JSON 对象:原内容已另存为 ${basename(backup)},本次写入从空白重建`);
  return {};
}

// r26-C6:prefs 共享写函数。其它 route(如 version-check 的 writeUpdateChannel)的 prefs 写
// 统一走这里 —— withPrefsQueue 串行化(与本文件所有 PUT 同一条队列,并发 read-merge-write
// 不互踩)+ savePrefs 原子写(tmp+rename)。签名契约见 PLAN C-C6:PKG-6 按 updatePrefs(mutator)
// 逐字消费。mutator 直接改传入的 prefs 对象,改完由这里统一落盘;mutator 抛错不会断队列链
// (withPrefsQueue 已兜),错误原样抛回调用方。
// r151e ②:与 r151d 的 updatePrefsStrict 合成同一个严格版本(读法见 loadPrefsForWrite):偏好文件在、却读不出时整次放弃、抛回调用方,
// 不再拿空对象整份覆盖;内容坏了先备份再从空白重建。
export async function updatePrefs(mutator, { rebuildCorrupt = true } = {}) {
  return withPrefsQueue(async () => {
    const p = await loadPrefsForWrite({ rebuildCorrupt });
    await mutator(p);
    await savePrefs(p);
  });
}
// 档案写失败名单(services/xsession.js,回合钩子里自动写)用的名字:同 updatePrefs,只是内容坏了时不重建、抛 PREFS_UNREADABLE
// (沿用 r151d:后台自动写入不替用户重建坏文件,见单测 check-r151d-xs-hardening 3e),落盘失败由调用方记日志、之后重试。
export const updatePrefsStrict = (mutator) => updatePrefs(mutator, { rebuildCorrupt: false });

// r151e ⑥:添加项目时把它的 hash 移出隐藏列表(settings.js 的 PUT /settings {_addProject})。之前那边直接 readFile + writeFile,
// 绕过写队列(与队列里的写入互相覆盖)、也不是原子写(写到一半崩溃留下坏文件)。现在同一条写队列、同一套严格读、原子写;
// 只有真的移出了条目才写盘。返回是否移出了;读不出 / 写不进时抛错(调用方只记日志,添加项目照旧成功)。
export async function unhideProjectInPrefs(hash) {
  return withPrefsQueue(async () => {
    const prefs = await loadPrefsForWrite();
    if (!Array.isArray(prefs.hiddenProjects) || !prefs.hiddenProjects.includes(hash)) return false;
    prefs.hiddenProjects = prefs.hiddenProjects.filter((h) => h !== hash);
    await savePrefs(prefs);
    return true;
  });
}

// 会话删除时的 prefs GC:清掉按 sessionId 挂的残留(1M 标记/自动标题/自定义标题/
// 置顶会话列表/会话级同步偏好/跨会话入站设置),否则 prefs.json 随删除只增不减,
// 且被删 sid 的标记会污染未来复用同 id 的水合。走 withPrefsQueue 与常规 PUT 串行;
// r363 M2: 支持批量单锁 GC，整批最多写盘 1 次且仅对真有变化的类别各广播 1 次。
export async function removeSessionsFromPrefs(sessionIds) {
  const rawList = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
  const validIds = [];
  const lowerSet = new Set();
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id) continue;
    const low = id.toLowerCase();
    if (lowerSet.has(low)) continue;
    lowerSet.add(low);
    validIds.push(id);
  }
  if (validIds.length === 0) return { changed: false, removedCount: 0 };

  let anyChanged = false;
  await withPrefsQueue(async () => {
    const prefs = await loadPrefsForWrite();
    const changed = { context1m: false, autoTitles: false, customTitles: false };
    for (const key of ['context1m', 'autoTitles', 'customTitles']) {
      const m = prefs[key];
      if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
      for (const k of Object.keys(m)) {
        if (lowerSet.has(k.toLowerCase())) {
          delete m[k];
          changed[key] = true;
        }
      }
    }
    let pinnedChanged = false;
    const p = prefs.pinned;
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      if (Array.isArray(p.sessions)) {
        const filtered = p.sessions.filter((id) => typeof id !== 'string' || !lowerSet.has(id.toLowerCase()));
        if (filtered.length !== p.sessions.length) {
          p.sessions = filtered;
          pinnedChanged = true;
        }
      }
      if (p.sessionProjects && typeof p.sessionProjects === 'object' && !Array.isArray(p.sessionProjects)) {
        const matchedKeys = Object.keys(p.sessionProjects).filter((k) => lowerSet.has(k.toLowerCase()));
        if (matchedKeys.length > 0) {
          const cleanMap = normalizeSessionProjects(p.sessionProjects, new Set(Array.isArray(p.sessions) ? p.sessions : []));
          for (const k of matchedKeys) delete cleanMap[k];
          p.sessionProjects = cleanMap;
          pinnedChanged = true;
        }
      }
    }
    // 审计批A2:会话级同步偏好(权限档/模型 pin/力度 pin)随会话删除一并 GC。
    let syncChanged = false;
    if (prefs.sessionSync && typeof prefs.sessionSync === 'object') {
      for (const mapKey of Object.values(SYNC_KINDS)) {
        const m = prefs.sessionSync[mapKey];
        if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
        for (const k of Object.keys(m)) {
          if (lowerSet.has(k.toLowerCase())) {
            delete m[k];
            syncChanged = true;
          }
        }
      }
    }
    // r151c:跨会话接收设置(xsInbound,auto / card 都记)随会话删除清掉;id 不分大小写。不广播(会话已不在)。
    let xsInboundChanged = false;
    const inbound = prefs.xsInbound;
    if (inbound && typeof inbound === 'object' && !Array.isArray(inbound)) {
      for (const k of Object.keys(inbound)) {
        if (lowerSet.has(k.toLowerCase())) {
          delete inbound[k];
          xsInboundChanged = true;
        }
      }
    }
    if (!changed.context1m && !changed.autoTitles && !changed.customTitles && !pinnedChanged && !syncChanged && !xsInboundChanged) return;
    anyChanged = true;
    await savePrefs(prefs);
    if (pinnedChanged) pinnedRevision += 1;
    // r10-11:pinned 也有广播类型了,GC 掉被删会话的置顶时同步各端。
    if (pinnedChanged) {
      broadcast({
        type: 'pinned',
        projects: Array.isArray(prefs.pinned?.projects) ? prefs.pinned.projects : [],
        sessions: Array.isArray(prefs.pinned?.sessions) ? prefs.pinned.sessions : [],
      });
    }
    if (changed.context1m) broadcast({ type: 'context-1m', sessions: prefs.context1m });
    if (changed.autoTitles) broadcast({ type: 'auto-titles', titles: prefs.autoTitles });
    if (changed.customTitles) broadcast({ type: 'custom-titles', titles: prefs.customTitles });
    if (syncChanged) broadcast({ type: 'session-sync', ...normalizeSessionSync(prefs.sessionSync) });
  });
  return { changed: anyChanged, removedCount: validIds.length };
}

export async function removeSessionFromPrefs(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  await removeSessionsFromPrefs([sessionId]);
}

// GET /api/prefs/hidden-projects → { hidden: string[] }
router.get('/prefs/hidden-projects', async (_req, res) => {
  const prefs = await loadPrefs();
  res.json({ hidden: Array.isArray(prefs.hiddenProjects) ? prefs.hiddenProjects : [] });
});

// PUT /api/prefs/hidden-projects { hidden: string[] } → persist the full list.
router.put('/prefs/hidden-projects', async (req, res) => {
  const { hidden } = req.body || {};
  if (!Array.isArray(hidden) || !hidden.every((h) => typeof h === 'string')) {
    return res.status(400).json({ error: 'hidden 必须是字符串数组' });
  }
  try {
    await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      prefs.hiddenProjects = hidden;
      await savePrefs(prefs);
    });
    // r26-I2:补 WS 广播(照 pinned 同款)——此前手机端隐藏项目后桌面端要到下次拉取
    // 才收敛。payload 契约 C-I2 逐字固定 {type:'hidden-projects', hidden},客户端
    // (PKG-2 WS reducer → store.hiddenProjects;PKG-11 只读 store)按此形状消费。
    try {
      broadcast({ type: 'hidden-projects', hidden });
    } catch {}
    res.json({ ok: true, hidden });
  } catch (e) {
    res.status(500).json({ error: '写入偏好失败：' + e.message });
  }
});

// GET /api/prefs/hidden-providers → { hidden: string[] }
// Provider IDs the user "removed" from the GUI list. cc-switch providers can't
// be deleted from cc-switch.db (read-only), so hiding is how a delete sticks:
// the id is filtered out of GET /providers on the client. Custom providers are
// truly deleted; this is only for the cc-switch-imported ones.
router.get('/prefs/hidden-providers', async (_req, res) => {
  const prefs = await loadPrefs();
  res.json({ hidden: Array.isArray(prefs.hiddenProviders) ? prefs.hiddenProviders : [] });
});

// r151a:第三方 provider 的「自动」档总开关(INTERFACE Y.3.1)。默认关:关 = 第三方下没有「自动」档、
// 服务端把 auto 请求降成逐步确认、会话进程不注入 CLAUDE_CODE_AUTO_MODE_SERVER(与改动前逐字相同)。
// 读走同步 readThirdPartyAutoSync(与服务端门控同一个读取点);写走 updatePrefs(串行 + 原子写)。
router.get('/prefs/third-party-auto', (_req, res) => {
  res.json({ enabled: readThirdPartyAutoSync() });
});
router.put('/prefs/third-party-auto', async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean') {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'enabled 必须是布尔值' });
  }
  const { enabled } = body;
  try {
    await updatePrefs((prefs) => { prefs.thirdPartyAuto = enabled; });
  } catch {
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' });
  }
  broadcast({ type: 'third-party-auto', enabled });
  res.json({ ok: true, enabled });
});

// r193:「发送时直接带上图片」开关(默认开)。关 = 发给命令行的内容与改动前逐字相同。
// 读走同步 readImageInlineSync(与发送时同一个读取点);写走 updatePrefs(串行 + 原子写)。
router.get('/prefs/image-inline', (_req, res) => {
  res.json({ enabled: readImageInlineSync() });
});
router.put('/prefs/image-inline', async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean') {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'enabled 必须是布尔值' });
  }
  const { enabled } = body;
  try {
    await updatePrefs((prefs) => { prefs.imageInline = enabled; });
  } catch {
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' });
  }
  broadcast({ type: 'image-inline', enabled });
  res.json({ ok: true, enabled });
});

// r298:「允许联网获取同步歌词（lrclib.net）」偏好开关（默认开）。
// 独立挂载时同样显式携带 no-store 防缓存头；成功持久化后广播 WS { type: 'media-lyrics', enabled }。
router.get('/prefs/media-lyrics', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.json({ enabled: readMediaLyricsEnabledSync() });
});
router.put('/prefs/media-lyrics', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean') {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'enabled 必须是布尔值' });
  }
  const { enabled } = body;
  try {
    await updatePrefs((prefs) => { prefs.mediaLyricsEnabled = enabled; });
  } catch {
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' });
  }
  if (enabled === false) {
    for (const hook of [...mediaLyricsDisabledHooks]) {
      try { hook(); } catch {}
    }
  }
  broadcast({ type: 'media-lyrics', enabled });
  res.json({ ok: true, enabled });
});

// r312:「禁用模型响应压缩」偏好开关（默认关）。
// 开启后同时作用于 CLI 环境变量（CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION=1）与两路本地代理上游请求头（Accept-Encoding: identity）。
router.get('/prefs/disable-response-compression', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.json({ enabled: readDisableResponseCompressionSync() });
});
router.put('/prefs/disable-response-compression', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean') {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'enabled 必须是布尔值' });
  }
  const { enabled } = body;
  try {
    await updatePrefs((prefs) => { prefs.disableResponseCompression = enabled; });
  } catch {
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' });
  }
  broadcast({ type: 'disable-response-compression', enabled });
  res.json({ ok: true, enabled });
});

// r344 / r358:「派子代理前先询问我」全局总开关（默认关闭 false）。
// 写入后同步更新 lastGood 并清缓存，无条件触发变更钩子（清空各会话纯内存免询问态并推进代数）与 WS 广播。
router.get('/prefs/subagent-spawn-approval', (_req, res) => {
  setNoStoreHeaders(res);
  res.json({ enabled: readSubagentSpawnApprovalSync() });
});
router.put('/prefs/subagent-spawn-approval', async (req, res) => {
  setNoStoreHeaders(res);
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean') {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'enabled 必须是布尔值' });
  }
  const { enabled } = body;
  try {
    await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      prefs.subagentSpawnApproval = enabled;
      await savePrefs(prefs);
      subagentApprovalLastGood = enabled;
      subagentApprovalLastGoodPath = prefsPath();
      subagentApprovalCache = null;
    });
  } catch {
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' });
  }
  for (const hook of [...subagentApprovalChangedHooks]) {
    try { hook(enabled); } catch {}
  }
  broadcast({ type: 'subagent-spawn-approval', enabled });
  res.json({ ok: true, enabled });
});

// r349 M7 / r353 M1: 首页实时天气偏好（默认开启 + 自动定位，公网受限档隐藏明文城市名）。
router.get('/prefs/home-weather', async (req, res) => {
  setNoStoreHeaders(res);
  const hw = await loadHomeWeatherPrefs();
  if (isTunnelRestrictedRead(req)) {
    return res.json({
      enabled: hw.enabled,
      city: '',
      cityMasked: Boolean(hw.city),
    });
  }
  return res.json({ enabled: hw.enabled, city: hw.city });
});

router.put('/prefs/home-weather', async (req, res) => {
  setNoStoreHeaders(res);
  const body = req.body;
  if (
    !body
    || typeof body !== 'object'
    || Array.isArray(body)
    || typeof body.enabled !== 'boolean'
    || typeof body.city !== 'string'
  ) {
    return res.status(400).json({
      ok: false,
      code: 'INVALID_INPUT',
      error: 'enabled 必须为布尔值且 city 必须为字符串',
    });
  }
  if (HOME_WEATHER_CTRL_RAW_RE.test(body.city)) {
    return res.status(400).json({
      ok: false,
      code: 'INVALID_INPUT',
      error: '城市名不可包含控制字符',
    });
  }
  const city = body.city.trim();
  if (HOME_WEATHER_CTRL_TRIMMED_RE.test(city) || city.length > HOME_WEATHER_MAX_CITY_LEN) {
    return res.status(400).json({
      ok: false,
      code: 'INVALID_INPUT',
      error: `城市名长度不可超过 ${HOME_WEATHER_MAX_CITY_LEN} 个字符且不可包含控制字符`,
    });
  }
  const enabled = body.enabled;
  try {
    await updatePrefs((prefs) => {
      prefs.homeWeather = { enabled, city };
    });
  } catch {
    return res.status(500).json({
      ok: false,
      code: 'STORAGE_WRITE_FAILED',
      error: '保存首页天气偏好失败，请重试',
    });
  }
  for (const hook of [...homeWeatherChangedHooks]) {
    try { hook({ enabled, city }); } catch {}
  }
  // WS 仅广播非敏感布尔状态，避免向任何已连远端泄露明文城市名。
  broadcast({ type: 'home-weather-prefs', enabled, cityMasked: Boolean(city) });
  return res.json({ ok: true, enabled, city });
});

// r151k:会话常驻的空闲回收时长(设置页「会话常驻」区)。GET 现读(默认 1h);PUT 只收枚举值,
// 非法值 400 + 稳定 code 且不改盘;成功走 updatePrefs(串行 + 原子写,与其它偏好同一条写队列)。
// 路由挂在 prefs router 里,随 /api 挂载早于 SPA 兜底(同本文件其余 /prefs 路由)。
router.get('/prefs/keep-alive-idle', (_req, res) => {
  res.json({ ok: true, value: readKeepAliveIdleSync() });
});
router.put('/prefs/keep-alive-idle', async (req, res) => {
  const body = req.body;
  const value = body && typeof body === 'object' && !Array.isArray(body) ? body.value : undefined;
  if (!KEEP_ALIVE_IDLE_VALUES.includes(value)) {
    return res.status(400).json({
      ok: false,
      code: 'KEEP_ALIVE_IDLE_INVALID',
      error: `value 必须是 ${KEEP_ALIVE_IDLE_VALUES.join(' / ')} 之一`,
    });
  }
  try {
    await updatePrefs((prefs) => { prefs.keepAliveIdle = value; });
  } catch (e) {
    // 只记错误码(如 EACCES),不记路径和文件内容;返回给前端的内容不变
    console.warn(`[prefs] 保存「空闲回收」设置失败(${typeof e?.code === 'string' ? e.code : '未知错误'})`);
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' });
  }
  res.json({ ok: true, value });
});

// r151s:静默看门狗的等待时长(设置页「会话」tab「静默超时」)。写法同 keep-alive-idle:GET 现读(默认 5m);PUT 只收枚举值,
// 非法值 400 + 稳定 code 且不改盘;成功走 updatePrefs(串行 + 原子写,与其它偏好同一条写队列)。
router.get('/prefs/stall-timeout', (_req, res) => {
  res.json({ ok: true, value: readStallTimeoutSync() });
});
router.put('/prefs/stall-timeout', async (req, res) => {
  const body = req.body;
  const value = body && typeof body === 'object' && !Array.isArray(body) ? body.value : undefined;
  if (!STALL_TIMEOUT_VALUES.includes(value)) {
    return res.status(400).json({
      ok: false,
      code: 'STALL_TIMEOUT_INVALID',
      error: `value 必须是 ${STALL_TIMEOUT_VALUES.join(' / ')} 之一`,
    });
  }
  try {
    await updatePrefs((prefs) => { prefs.stallTimeout = value; });
  } catch (e) {
    // 只记错误码(如 EACCES),不记路径和文件内容;返回给前端的内容不变
    console.warn(`[prefs] 保存「静默超时」设置失败(${typeof e?.code === 'string' ? e.code : '未知错误'})`);
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' });
  }
  res.json({ ok: true, value });
});

// r361a:「AI 运行中发送消息默认方式」(queue=排队 / steer=并入，默认 queue)。
// 公网受限模式在中间件与路由入口双检返回 403 TUNNEL_SCOPE_RESTRICTED，GET 只读放行并带 no-store 头。
router.get('/prefs/busy-send-mode', (_req, res) => {
  setNoStoreHeaders(res);
  res.json({ ok: true, value: readBusySendModeSync() });
});
router.put('/prefs/busy-send-mode', async (req, res) => {
  setNoStoreHeaders(res);
  if (isTunnelRestrictedReq(req)) {
    return res.status(403).json({
      ok: false,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式禁止修改此偏好设置',
    });
  }
  const body = req.body;
  const value = body && typeof body === 'object' && !Array.isArray(body) ? body.value : undefined;
  if (!BUSY_SEND_MODE_VALUES.includes(value)) {
    return res.status(400).json({
      ok: false,
      code: 'BUSY_SEND_MODE_INVALID',
      error: 'value 必须是 queue / steer 之一',
    });
  }
  try {
    await updatePrefs((prefs) => { prefs.busySendMode = value; });
  } catch (e) {
    console.warn(`[prefs] 保存「AI 运行中发送消息默认方式」失败(${typeof e?.code === 'string' ? e.code : '未知错误'})`);
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' });
  }
  broadcast({ type: 'busy-send-mode', value });
  res.json({ ok: true, value });
});

// P1/r335b: 关闭行为(ask|minimize|quit)。独立文件 ~/.claude-gui/close-behavior.json —
// Tauri Rust 侧在 CloseRequested 时直接读同一文件,不经 server。
// 读端剥 UTF-8 BOM + 验纯对象/枚举;写端经串行队列 + atomicWriteJson(自动建父目录 + 原子替换)。
const CLOSE_BEHAVIOR_PATH = join(homedir(), '.claude-gui', 'close-behavior.json');
const VALID_CLOSE_BEHAVIORS = new Set(['ask', 'minimize', 'quit']);
let _closeBehaviorQueue = Promise.resolve();
function withCloseBehaviorQueue(task) {
  const next = _closeBehaviorQueue.then(task, task);
  _closeBehaviorQueue = next.catch(() => {});
  return next;
}
function parseCloseBehaviorText(raw) {
  if (typeof raw !== 'string') return 'ask';
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return 'ask';
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'ask';
    return typeof parsed.behavior === 'string' && VALID_CLOSE_BEHAVIORS.has(parsed.behavior)
      ? parsed.behavior
      : 'ask';
  } catch {
    return 'ask';
  }
}
function setNoStoreHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
}
// (已删)/prefs/auto-compact-pct:「压缩触发百分比」与设置页的「自动压缩窗口」是同一件事的
// 两个入口,且 CLI 的 autoCompactWindow 本就是【窗口】、由 CLI 自己扣固定预留得到触发线,
// GUI 再乘一遍百分比等于折上折。已合并为单一入口,联动逻辑见 chat.js resolveCompactWindowSettings。

router.get('/prefs/close-behavior', async (_req, res) => {
  setNoStoreHeaders(res);
  try {
    const raw = await readFile(CLOSE_BEHAVIOR_PATH, 'utf-8');
    res.json({ behavior: parseCloseBehaviorText(raw) });
  } catch {
    res.json({ behavior: 'ask' });
  }
});
router.put('/prefs/close-behavior', async (req, res) => {
  setNoStoreHeaders(res);
  const body = req.body;
  const behavior = (body && typeof body === 'object' && !Array.isArray(body)) ? body.behavior : undefined;
  if (typeof behavior !== 'string' || !VALID_CLOSE_BEHAVIORS.has(behavior)) {
    return res.status(400).json({ error: 'behavior 必须是 ask/minimize/quit' });
  }
  try {
    await withCloseBehaviorQueue(() => atomicWriteJson(CLOSE_BEHAVIOR_PATH, { behavior }));
    res.json({ ok: true, behavior });
  } catch (e) {
    res.status(500).json({ error: e?.message || '保存关闭窗口行为失败' });
  }
});

// F1: 全局截图热键配置。独立文件 ~/.claude-gui/hotkey.json {"enabled":bool,"accelerator":str} —
// Tauri Rust 侧在启动 setup 时读同一文件注册热键(改后需重启应用生效,MVP 不做实时重注册)。
const HOTKEY_PATH = join(homedir(), '.claude-gui', 'hotkey.json');
const DEFAULT_HOTKEY = { enabled: true, accelerator: 'CmdOrCtrl+Shift+2' };
// 与 Rust read_hotkey_config 的字符集校验一致:字母数字 + '+' + 空格。
const ACCEL_RE = /^[A-Za-z0-9+ ]+$/;
router.get('/prefs/hotkey', async (_req, res) => {
  try {
    const d = JSON.parse(await readFile(HOTKEY_PATH, 'utf-8'));
    res.json({
      enabled: d.enabled !== false,
      accelerator: (typeof d.accelerator === 'string' && ACCEL_RE.test(d.accelerator)) ? d.accelerator : DEFAULT_HOTKEY.accelerator,
    });
  } catch { res.json({ ...DEFAULT_HOTKEY }); }
});
router.put('/prefs/hotkey', async (req, res) => {
  const { enabled, accelerator } = req.body || {};
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled 必须是布尔值' });
  }
  const accel = typeof accelerator === 'string' ? accelerator.trim() : '';
  if (accel && !ACCEL_RE.test(accel)) {
    return res.status(400).json({ error: 'accelerator 只允许字母、数字、+ 和空格' });
  }
  const next = { enabled, accelerator: accel || DEFAULT_HOTKEY.accelerator };
  try {
    await mkdir(join(homedir(), '.claude-gui'), { recursive: true });
    await writeFile(HOTKEY_PATH, JSON.stringify(next, null, 2));
    res.json({ ok: true, ...next });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// r17-2:「更新说明」弹窗已读到哪一版。落 prefs.json 而不是 localStorage —— localStorage
// 绑 WebView 数据目录,端口漂移/换目录会整份丢,同一版本就会反复弹。同版本只弹一次的
// 判定在前端(client/src/utils/releaseNotes.js 的 shouldShow),这里只负责持久化。
router.get('/prefs/release-notes-seen', async (_req, res) => {
  const prefs = await loadPrefs();
  res.json({ lastSeen: typeof prefs.releaseNotesSeen === 'string' ? prefs.releaseNotesSeen : null });
});
router.put('/prefs/release-notes-seen', async (req, res) => {
  const { version } = req.body || {};
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+/.test(version)) {
    return res.status(400).json({ error: 'version 必须是版本号字符串' });
  }
  try {
    await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      prefs.releaseNotesSeen = version;
      await savePrefs(prefs);
    });
    res.json({ ok: true, lastSeen: version });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/prefs/hidden-providers { hidden: string[] }
router.put('/prefs/hidden-providers', async (req, res) => {
  const { hidden } = req.body || {};
  if (!Array.isArray(hidden) || !hidden.every((h) => typeof h === 'string')) {
    return res.status(400).json({ error: 'hidden 必须是字符串数组' });
  }
  try {
    await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      prefs.hiddenProviders = hidden;
      await savePrefs(prefs);
    });
    res.json({ ok: true, hidden });
  } catch (e) {
    res.status(500).json({ error: '写入偏好失败：' + e.message });
  }
});

// Custom session titles { [sessionId]: title }. Used to live ONLY in each
// browser's localStorage, so a rename on the phone never reached the Mac (and
// vice-versa). Now server-backed + ws-broadcast so every device converges.
// GET /api/prefs/custom-titles → { titles: { [sessionId]: string } }
router.get('/prefs/custom-titles', async (_req, res) => {
  const prefs = await loadPrefs();
  const titles = (prefs.customTitles && typeof prefs.customTitles === 'object') ? prefs.customTitles : {};
  res.json({ titles });
});

// 改名同时落进会话 jsonl(SDK renameSession:纯本地追加一行 custom-title,零网络零
// 子进程),让 CLI / 其它客户端看到同一个标题。prefs 仍写:跨端广播、列表搜索、以及
// 未落盘的 draft 会话都只有它能兜住。
// 清空标题时 SDK 拒绝空 title(它没有"取消改名"的接口),自己追加一行空 customTitle
// 表达清除 —— 同一文件后写胜出,读侧把空串当作"无自定义标题"(见 takeTitleLine),
// 否则清空后 jsonl 里的旧标题会把它顶回来。
// 任何一步失败(会话未落盘/文件已删/权限)都只记日志:prefs 已经写成功,改名请求不该失败。
// r194:返回写进去的会话 jsonl 路径(调用方据此广播 file-change);没写成(会话不存在 / 写入失败)返回 null。
export async function writeJsonlTitle(sessionId, title) {
  try {
    if (title) {
      await renameSession(sessionId, title);
      // 已经写成功;取路径只为广播,取不到就不广播,不算写入失败(不记"未能写入"日志)。
      return (await findSessionFile(sessionId).catch(() => null)) || null;
    }
    const file = await findSessionFile(sessionId);
    if (!file) throw new Error('session file not found');
    await appendFile(file, JSON.stringify({ type: 'custom-title', customTitle: '', sessionId }) + '\n');
    return file;
  } catch (e) {
    console.warn(`[prefs] 标题未能写入会话 jsonl(${sessionId}):${e.message}`);
    return null;
  }
}

// PUT /api/prefs/custom-titles { sessionId, title } → per-key MERGE (not a full
// replace) so two devices renaming different sessions can't clobber each other.
// Empty/whitespace title deletes the override. Broadcasts the full map so all
// connected clients update live without a refresh.
router.put('/prefs/custom-titles', async (req, res) => {
  const { sessionId, title } = req.body || {};
  if (typeof sessionId !== 'string' || !sessionId) {
    return res.status(400).json({ error: 'sessionId 必须是非空字符串' });
  }
  if (title != null && typeof title !== 'string') {
    return res.status(400).json({ error: 'title 必须是字符串' });
  }
  try {
    const map = await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      const m = (prefs.customTitles && typeof prefs.customTitles === 'object') ? prefs.customTitles : {};
      const trimmed = (title || '').trim();
      if (trimmed) m[sessionId] = trimmed;
      else delete m[sessionId];
      prefs.customTitles = m;
      await savePrefs(prefs);
      return m;
    });
    const jsonlFile = await writeJsonlTitle(sessionId, (title || '').trim());
    broadcast({ type: 'custom-titles', titles: map });
    // r194:会话 jsonl 改了 → 自己广播 file-change(同其它改写会话记录的接口,见 broadcast.js 的说明)。
    // 打包版后端不监听会话目录,不广播的话页面的会话列表不刷新,列表项里旧的 custom-title
    // 会一直压过偏好里的新名字(侧栏、会话标题都停在旧名)。没写成(草稿 / 文件已删 / 写入失败)不广播。
    if (jsonlFile) broadcastSessionFileChange(jsonlFile);
    res.json({ ok: true, titles: map });
  } catch (e) {
    res.status(500).json({ error: '写入标题失败：' + e.message });
  }
});

// W4:AI 自动标题同 custom-titles 一样服务端共享。此前只存生成端浏览器的
// localStorage —— 标题在 A 端(如另一台设备/另一个浏览器)生成后,B 端永远只能
// 看到首条消息。GET 启动时水合,PUT 按 key 合并并广播。
router.get('/prefs/auto-titles', async (_req, res) => {
  const prefs = await loadPrefs();
  const titles = (prefs.autoTitles && typeof prefs.autoTitles === 'object') ? prefs.autoTitles : {};
  res.json({ titles });
});

router.put('/prefs/auto-titles', async (req, res) => {
  const { sessionId, title } = req.body || {};
  if (typeof sessionId !== 'string' || !sessionId) {
    return res.status(400).json({ error: 'sessionId 必须是非空字符串' });
  }
  if (title != null && typeof title !== 'string') {
    return res.status(400).json({ error: 'title 必须是字符串' });
  }
  try {
    const map = await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      const m = (prefs.autoTitles && typeof prefs.autoTitles === 'object') ? prefs.autoTitles : {};
      const trimmed = (title || '').trim();
      if (trimmed) m[sessionId] = trimmed;
      else delete m[sessionId];
      prefs.autoTitles = m;
      await savePrefs(prefs);
      return m;
    });
    broadcast({ type: 'auto-titles', titles: map });
    res.json({ ok: true, titles: map });
  } catch (e) {
    res.status(500).json({ error: '写入自动标题失败：' + e.message });
  }
});

// 1M 上下文会话标记 { [sessionId]: true }。[1m] 后缀只存在前端 localStorage 的
// 会话模型 pin 里,重装/清缓存即丢(jsonl 历史消息的 model 字段不带该后缀,无法从
// 历史恢复)→ 服务端持久化这一位,前端启动水合兜底。
// GET /api/prefs/context-1m → { sessions: { [sessionId]: true } }
router.get('/prefs/context-1m', async (_req, res) => {
  const prefs = await loadPrefs();
  const sessions = (prefs.context1m && typeof prefs.context1m === 'object') ? prefs.context1m : {};
  res.json({ sessions });
});

// PUT /api/prefs/context-1m
//   { sessionId, on:bool } → per-key MERGE(on=false 删除该 key)
//   { clear:true }         → 清空全表(切 provider 时与前端 clearModelOverrides 对齐)
// 广播全量 map 供多端收敛(同 custom-titles 模式)。
router.put('/prefs/context-1m', async (req, res) => {
  const { sessionId, on, clear } = req.body || {};
  if (!clear && (typeof sessionId !== 'string' || !sessionId)) {
    return res.status(400).json({ error: 'sessionId 必须是非空字符串(或传 clear:true)' });
  }
  try {
    const map = await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      let m = (prefs.context1m && typeof prefs.context1m === 'object') ? prefs.context1m : {};
      if (clear) m = {};
      else if (on) m[sessionId] = true;
      else delete m[sessionId];
      prefs.context1m = m;
      await savePrefs(prefs);
      return m;
    });
    broadcast({ type: 'context-1m', sessions: map });
    res.json({ ok: true, sessions: map });
  } catch (e) {
    res.status(500).json({ error: '写入 1M 标记失败：' + e.message });
  }
});

// 审计批A2:会话级偏好跨设备同步 —— 三张 per-sessionKey map(权限档/模型 pin/
// 力度 pin)。仿 custom-titles 模式:GET 水合、PUT 单键合并(后写胜出)+ 全量广播。
// 只是「下次 spawn 用哪档」的偏好层,不碰 chat.js 的 slot.guiMode 运行时链路。
// GET /api/prefs/session-sync → { permissionModes, modelPins, effortPins, defaultPermissionMode }
router.get('/prefs/session-sync', async (_req, res) => {
  const prefs = await loadPrefs();
  res.json(normalizeSessionSync(prefs.sessionSync));
});

// PUT /api/prefs/session-sync
//   { defaultPermissionMode } 更新新建会话默认权限模式（严格 6 档白名单）
//   { kind:'permissionMode'|'modelPin'|'effortPin', sessionId, value } 单键合并(value=null 删除)
//   { clear:'modelPins' } 清空整表(切 provider 与前端 clearModelOverrides 对齐)
// 幂等:同 body 重放结果一致;无变化时不写盘不广播。
router.put('/prefs/session-sync', async (req, res) => {
  try {
    // r345 R7/R8: 仅 clear 未传时才判定单键 permissionMode 写入/清除（互斥校验由 applySessionSyncPut 统一兜底返 400）
    const isPermPut = req.body?.clear == null
      && req.body?.kind === 'permissionMode'
      && typeof req.body.sessionId === 'string'
      && SESSION_UUID_RE.test(req.body.sessionId);
    const isPermSet = isPermPut && typeof req.body.value === 'string' && req.body.value !== '';
    const isPermClearOne = isPermPut && (req.body.value == null || req.body.value === '');
    const permBridge = sessionSyncPermBridge;
    if (isPermSet && permissionClass(req.body.value) && permBridge?.getSideBranchAsync) {
      let targetBranch = null;
      try {
        targetBranch = await permBridge.getSideBranchAsync(req.body.sessionId);
      } catch {
        return res.status(500).json({ error: '支线元数据读取失败', code: 'STORAGE_WRITE_FAILED' });
      }
      if (targetBranch && permBridge.checkBranchPermissionCeiling) {
        const ceil = permBridge.checkBranchPermissionCeiling(targetBranch, req.body.value);
        if (!ceil.ok) {
          return res.status(ceil.status).json({ error: ceil.error, code: ceil.code });
        }
      }
    }

    const out = await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      const clearedIds = req.body?.clear === 'permissionModes'
        ? Object.keys(normalizeSessionSync(prefs.sessionSync).permissionModes)
        : [];
      const r = applySessionSyncPut(prefs.sessionSync, req.body);
      if (r.error) return r;
      if (r.changed) {
        prefs.sessionSync = r.maps;
        await savePrefs(prefs);
      }
      return { ...r, clearedIds };
    });
    if (out.error) return res.status(400).json({ error: out.error });
    if (out.changed) broadcast({ type: 'session-sync', ...out.maps });
    // r345 R6/R7/R8: clear 整表清空优先处理；同步更新常驻权威档位并联动收紧既有子支线
    if (req.body?.clear === 'permissionModes') {
      const affected = new Set();
      for (const id of out.clearedIds || []) {
        if (typeof id === 'string' && SESSION_UUID_RE.test(id)) affected.add(id.toLowerCase());
      }
      if (permBridge?.listSideBranches) {
        try {
          const allBranches = await permBridge.listSideBranches();
          for (const br of Object.values(allBranches || {})) {
            if (br?.parentSessionId && SESSION_UUID_RE.test(br.parentSessionId)) {
              affected.add(br.parentSessionId.toLowerCase());
            }
          }
        } catch { /* 读取失败不阻断已清表的会话复位 */ }
      }
      for (const sid of affected) {
        permBridge?.recordConfirmedSessionMode?.(sid, 'default');
        await permBridge?.onSideBranchModeChange?.({ sessionId: sid, mode: 'default' });
      }
    } else if (isPermSet && permissionClass(req.body.value)) {
      permBridge?.recordConfirmedSessionMode?.(req.body.sessionId, req.body.value);
      await permBridge?.onSideBranchModeChange?.({ sessionId: req.body.sessionId, mode: req.body.value });
    } else if (isPermClearOne) {
      permBridge?.recordConfirmedSessionMode?.(req.body.sessionId, 'default');
      await permBridge?.onSideBranchModeChange?.({ sessionId: req.body.sessionId, mode: 'default' });
    }
    res.json({ ok: true, ...out.maps });
  } catch (e) {
    res.status(500).json({ error: '写入会话偏好失败：' + e.message });
  }
});

// r11-⑫:称呼(displayName)——Home 问候「下午好，{称呼}」用。≤20 字符可空,
// 存 prefs.json 多端共享(同 custom-titles 模式:GET 水合 + PUT + WS 广播收敛)。
router.get('/prefs/display-name', async (_req, res) => {
  const prefs = await loadPrefs();
  res.json({ displayName: typeof prefs.displayName === 'string' ? prefs.displayName : '' });
});

// PUT /api/prefs/display-name { displayName: string } → 去首尾空白截 20;空串=清除。
router.put('/prefs/display-name', async (req, res) => {
  const { displayName } = req.body || {};
  if (typeof displayName !== 'string') {
    return res.status(400).json({ error: 'displayName 必须是字符串' });
  }
  // r26-D12:按码点截断 —— String.prototype.slice 按 UTF-16 码元切,emoji(代理对)
  // 会从中间劈开产出孤代理(渲染为  、且与前端码点截断长度不一致)。
  const name = [...displayName.trim()].slice(0, 20).join('');
  try {
    await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      if (name) prefs.displayName = name;
      else delete prefs.displayName;
      await savePrefs(prefs);
    });
    broadcast({ type: 'display-name', displayName: name });
    res.json({ ok: true, displayName: name });
  } catch (e) {
    res.status(500).json({ error: '写入称呼失败：' + e.message });
  }
});

// r302: 置顶与侧栏视图偏好的安全校验常数、显式栈迭代原型污染检测与 singleflight 版本计数
export const MAX_PINNED_PROJECTS = 100;
export const MAX_PINNED_SESSIONS = 100;
export const MAX_PROJECT_HASH_LEN = 256;
export const MAX_SIDEBAR_PROJECT_ORDER = 1000;
export const MAX_POLLUTION_CHECK_DEPTH = 32;
export const MAX_POLLUTION_CHECK_NODES = 10000;

const PREFS_POISON_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);
const PREFS_POISON_KEY_SET = new Set(PREFS_POISON_KEYS);

function hasControlChar(s) {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

export function hasPrototypePollution(
  value,
  { maxDepth = MAX_POLLUTION_CHECK_DEPTH, maxNodes = MAX_POLLUTION_CHECK_NODES } = {},
) {
  if (!value || typeof value !== 'object') return false;
  const seen = new Set();
  const stack = [{ node: value, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (depth > maxDepth) return true;
    if (!node || typeof node !== 'object') continue;
    if (seen.has(node)) continue;
    seen.add(node);
    visited += 1;
    if (visited > maxNodes) return true;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visited += 1;
        if (visited > maxNodes) return true;
        const item = node[i];
        if (typeof item === 'string' && PREFS_POISON_KEY_SET.has(item)) return true;
        if (item && typeof item === 'object') {
          if (depth + 1 > maxDepth) return true;
          stack.push({ node: item, depth: depth + 1 });
        }
      }
    } else {
      for (const k of PREFS_POISON_KEYS) {
        if (Object.hasOwn(node, k)) return true;
      }
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) {
        visited += 1;
        if (visited > maxNodes) return true;
        const child = node[keys[i]];
        if (child && typeof child === 'object') {
          if (depth + 1 > maxDepth) return true;
          stack.push({ node: child, depth: depth + 1 });
        }
      }
    }
  }
  return false;
}

export function isValidProjectHash(val) {
  if (typeof val !== 'string' || val.length < 1 || val.length > MAX_PROJECT_HASH_LEN) return false;
  if (val === '.' || PREFS_POISON_KEY_SET.has(val)) return false;
  if (val.includes('/') || val.includes('\\') || val.includes('..') || val.includes(':') || hasControlChar(val)) return false;
  return true;
}

export function normalizeSessionProjects(raw, validSessionsSet = null) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const sid of Object.keys(raw)) {
    if (!Object.hasOwn(raw, sid)) continue;
    if (PREFS_POISON_KEY_SET.has(sid) || !isSessionIdShape(sid)) continue;
    if (validSessionsSet && !validSessionsSet.has(sid)) continue;
    const hash = raw[sid];
    if (!isValidProjectHash(hash)) continue;
    out[sid] = hash;
  }
  return out;
}

let pinnedRevision = 0;
const pinnedMetaInFlight = new Map();
export function getPinnedRevision() {
  return pinnedRevision;
}

// r13-②:侧栏分组/排序视图偏好(多端共享;展开态刻意留 localStorage per-device)。
// { groupMode:'project'|'single', sortMode:'recent'|'manual', projectOrder:string[], showAutomationSessions:boolean }
const GROUP_MODES = ['project', 'single'];
const SORT_MODES = ['recent', 'manual'];
export function normalizeSidebarView(v) {
  const o = (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  return {
    groupMode: GROUP_MODES.includes(o.groupMode) ? o.groupMode : 'project',
    sortMode: SORT_MODES.includes(o.sortMode) ? o.sortMode : 'recent',
    projectOrder: Array.isArray(o.projectOrder)
      ? o.projectOrder.filter((h) => isValidProjectHash(h)).slice(0, MAX_SIDEBAR_PROJECT_ORDER)
      : [],
    showAutomationSessions: typeof o.showAutomationSessions === 'boolean' ? o.showAutomationSessions : true,
  };
}
router.get('/prefs/sidebar-view', async (_req, res) => {
  try {
    const prefs = await loadPrefs();
    res.json(normalizeSidebarView(prefs.sidebarView));
  } catch (e) {
    console.warn(`[prefs] 读取侧栏视图偏好失败(${String(e?.code || e?.name || 'ERR').slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '?')})`);
    res.status(500).json({ error: '读取侧栏视图偏好失败，请重试' });
  }
});
// PUT:部分字段合并(只传要改的键);幂等,广播全量。
router.put('/prefs/sidebar-view', async (req, res) => {
  try {
    const patch = req.body;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || hasPrototypePollution(patch)) {
      return res.status(400).json({ error: '请求体必须为合法 JSON 对象' });
    }
    if (patch.groupMode != null && !GROUP_MODES.includes(patch.groupMode)) return res.status(400).json({ error: 'groupMode 必须是 project/single' });
    if (patch.sortMode != null && !SORT_MODES.includes(patch.sortMode)) return res.status(400).json({ error: 'sortMode 必须是 recent/manual' });
    if (
      patch.projectOrder != null
      && !(
        Array.isArray(patch.projectOrder)
        && patch.projectOrder.length <= MAX_SIDEBAR_PROJECT_ORDER
        && patch.projectOrder.every((h) => isValidProjectHash(h))
      )
    ) {
      return res.status(400).json({ error: `projectOrder 必须是合法项目标识数组且不超过 ${MAX_SIDEBAR_PROJECT_ORDER} 项` });
    }
    if (Object.hasOwn(patch, 'showAutomationSessions') && patch.showAutomationSessions !== undefined && typeof patch.showAutomationSessions !== 'boolean') {
      return res.status(400).json({ error: 'showAutomationSessions 必须是布尔值' });
    }
    const view = await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      const base = normalizeSidebarView(prefs.sidebarView);
      const merged = { ...base };
      if (patch.groupMode != null) merged.groupMode = patch.groupMode;
      if (patch.sortMode != null) merged.sortMode = patch.sortMode;
      if (patch.projectOrder != null) merged.projectOrder = patch.projectOrder;
      if (typeof patch.showAutomationSessions === 'boolean') merged.showAutomationSessions = patch.showAutomationSessions;
      const next = normalizeSidebarView(merged);
      prefs.sidebarView = next;
      await savePrefs(prefs);
      return next;
    });
    broadcast({ type: 'sidebar-view', ...view });
    res.json({ ok: true, ...view });
  } catch (e) {
    console.warn(`[prefs] 写入侧栏视图偏好失败(${String(e?.code || e?.name || 'ERR').slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '?')})`);
    res.status(500).json({ error: '写入侧栏视图偏好失败，请重试' });
  }
});

// 置顶(pin):项目 + 会话各一份 id 列表,服务端共享(同 hidden-projects 跨设备一致)。
// 按 kind 单键合并,避免「置顶项目」的 PUT 覆盖掉「置顶会话」列表(反之亦然)。
router.get('/prefs/pinned', async (req, res) => {
  try {
    if (req.query?.includeMeta !== '1') {
      const prefs = await loadPrefs();
      const p = (prefs.pinned && typeof prefs.pinned === 'object' && !Array.isArray(prefs.pinned)) ? prefs.pinned : {};
      return res.json({
        projects: Array.isArray(p.projects) ? p.projects.filter((x) => isValidProjectHash(x)) : [],
        sessions: Array.isArray(p.sessions) ? p.sessions.filter((x) => typeof x === 'string' && isSessionIdShape(x)) : [],
      });
    }

    const rawProjectHash = req.query?.projectHash;
    let targetHash = '';
    if (rawProjectHash !== undefined && rawProjectHash !== '') {
      if (typeof rawProjectHash !== 'string' || !isValidProjectHash(rawProjectHash)) {
        return res.status(400).json({ error: 'projectHash 参数不合法' });
      }
      targetHash = rawProjectHash;
    }

    // r302: 在 loadPrefs() 之前同步读取 pinnedRevision 并占位 singleflight，确保写盘自增版本号后立即可见最新快照。
    const rev = pinnedRevision;
    const sfKey = `${rev}:${targetHash || '*'}`;
    let inflight = pinnedMetaInFlight.get(sfKey);
    if (!inflight) {
      inflight = (async () => {
        const prefs = await loadPrefs();
        const p = (prefs.pinned && typeof prefs.pinned === 'object' && !Array.isArray(prefs.pinned)) ? prefs.pinned : {};
        const projects = Array.isArray(p.projects) ? p.projects.filter((x) => isValidProjectHash(x)) : [];
        const sessions = Array.isArray(p.sessions) ? p.sessions.filter((x) => typeof x === 'string' && isSessionIdShape(x)) : [];
        const sessionProjects = normalizeSessionProjects(p.sessionProjects, new Set(sessions));
        const sessionItems = await resolvePinnedSessionItems(sessions, sessionProjects, {
          projectHash: targetHash,
          limit: MAX_PINNED_SESSIONS,
        });
        return { projects, sessions, sessionItems };
      })().finally(() => {
        if (pinnedMetaInFlight.get(sfKey) === inflight) pinnedMetaInFlight.delete(sfKey);
      });
      pinnedMetaInFlight.set(sfKey, inflight);
    }
    const payload = await inflight;
    return res.json(payload);
  } catch (e) {
    console.warn(`[prefs] 读取置顶会话信息失败(${String(e?.code || e?.name || 'ERR').slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '?')})`);
    return res.status(500).json({ error: '读取置顶会话信息失败' });
  }
});

// PUT /api/prefs/pinned { kind:'project'|'session', id, pinned:bool, projectHash?:string }
router.put('/prefs/pinned', async (req, res) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || hasPrototypePollution(body)) {
      return res.status(400).json({ error: '请求体必须为合法 JSON 对象' });
    }
    const { kind, id, pinned, projectHash } = body;
    if (kind !== 'project' && kind !== 'session') {
      return res.status(400).json({ error: 'kind 必须是 project 或 session' });
    }
    if (typeof pinned !== 'boolean') {
      return res.status(400).json({ error: 'pinned 必须是布尔值' });
    }
    if (kind === 'project') {
      if (!isValidProjectHash(id)) {
        return res.status(400).json({ error: '项目 id 格式不合法' });
      }
      if (projectHash !== undefined) {
        return res.status(400).json({ error: '置顶工作区不允许携带 projectHash 参数' });
      }
    } else {
      if (typeof id !== 'string' || !isSessionIdShape(id)) {
        return res.status(400).json({ error: '会话 id 必须为标准 UUID 格式' });
      }
      if (projectHash !== undefined && !isValidProjectHash(projectHash)) {
        return res.status(400).json({ error: 'projectHash 参数不合法' });
      }
    }

    const result = await withPrefsQueue(async () => {
      const prefs = await loadPrefsForWrite();
      const rawCur = (prefs.pinned && typeof prefs.pinned === 'object' && !Array.isArray(prefs.pinned)) ? prefs.pinned : {};
      const curProjects = Array.isArray(rawCur.projects) ? rawCur.projects.filter((x) => isValidProjectHash(x)) : [];
      const curSessions = Array.isArray(rawCur.sessions) ? rawCur.sessions.filter((x) => typeof x === 'string' && isSessionIdShape(x)) : [];
      const sessionProjects = normalizeSessionProjects(rawCur.sessionProjects, new Set(curSessions));

      if (kind === 'project') {
        const set = new Set(curProjects);
        if (pinned && !set.has(id) && set.size >= MAX_PINNED_PROJECTS) {
          return { limitExceeded: true };
        }
        if (pinned) set.add(id); else set.delete(id);
        prefs.pinned = {
          projects: [...set],
          sessions: curSessions,
          sessionProjects,
        };
      } else {
        const set = new Set(curSessions);
        const projectsDir = join(homedir(), '.claude', 'projects');
        if (pinned && !set.has(id) && set.size >= MAX_PINNED_SESSIONS) {
          const sharedDirs = { loaded: false, dirs: [], denied: false };
          for (const existingSid of [...set]) {
            const hinted = Object.hasOwn(sessionProjects, existingSid) ? sessionProjects[existingSid] : '';
            const loc = await locatePinnedSessionFile(existingSid, hinted, projectsDir, sharedDirs);
            if (loc.status === 'missing') {
              set.delete(existingSid);
              delete sessionProjects[existingSid];
            }
          }
          if (set.size >= MAX_PINNED_SESSIONS) {
            return { limitExceeded: true };
          }
        }
        if (pinned) {
          set.add(id);
          if (projectHash !== undefined) {
            sessionProjects[id] = projectHash;
          } else if (!Object.hasOwn(sessionProjects, id)) {
            const loc = await locatePinnedSessionFile(id, '', projectsDir);
            if (loc.status === 'found' && isValidProjectHash(loc.projectHash)) {
              sessionProjects[id] = loc.projectHash;
            }
          }
        } else {
          set.delete(id);
          delete sessionProjects[id];
        }
        prefs.pinned = {
          projects: curProjects,
          sessions: [...set],
          sessionProjects: normalizeSessionProjects(sessionProjects, set),
        };
      }

      await savePrefs(prefs);
      pinnedRevision += 1;
      return {
        limitExceeded: false,
        projects: prefs.pinned.projects,
        sessions: prefs.pinned.sessions,
      };
    });

    if (result.limitExceeded) {
      return res.status(400).json({ error: '置顶数量已达上限（最多 100 项）', code: 'PINNED_LIMIT_EXCEEDED' });
    }
    try {
      broadcast({
        type: 'pinned',
        projects: result.projects,
        sessions: result.sessions,
      });
    } catch {}
    res.json({
      ok: true,
      projects: result.projects,
      sessions: result.sessions,
    });
  } catch (e) {
    console.warn(`[prefs] 写入置顶失败(${String(e?.code || e?.name || 'ERR').slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '?')})`);
    res.status(500).json({ error: '写入置顶失败，请重试' });
  }
});

// r362: 浏览器偏好读写（GET/PUT /api/prefs/browser）—— 绝对 LOCAL_ONLY 双检 + 8 KiB 严格 JSON + 本机专属 WS 通知。
const BROWSER_PREFS_BODY_LIMIT = 8 * 1024;
const browserPrefsUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

function isBrowserPrefsJsonMediaType(contentType) {
  if (typeof contentType !== 'string' || !contentType.trim()) return false;
  return contentType.split(';')[0].trim().toLowerCase() === 'application/json';
}

function requireBrowserPrefsLocalOnly(req, res, next) {
  setNoStoreHeaders(res);
  if (req.headers?.origin && isRegisteredPreviewProxyOrigin(req.headers.origin)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '浏览器偏好接口拒绝来自本地预览隔离代理源的访问',
    });
  }
  const rawSfs = req.headers?.['sec-fetch-site'];
  if (rawSfs !== undefined) {
    const sfs = typeof rawSfs === 'string' ? rawSfs.trim().toLowerCase() : '';
    if (sfs !== 'same-origin' && sfs !== 'none') {
      return res.status(403).json({
        ok: false,
        code: 'LOCAL_ONLY',
        error: '浏览器偏好接口拒绝跨站请求',
      });
    }
  }
  if (!isDirectLocalReq(req) || hasCfMarkerHeaders(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '浏览器偏好仅限电脑本机操作，远程访问已拦截',
    });
  }
  return next();
}

function readStrictBrowserPrefsJsonBody(req, res, next) {
  setNoStoreHeaders(res);
  const contentType = req.headers?.['content-type'];
  if (!isBrowserPrefsJsonMediaType(contentType)) {
    res.setHeader('Connection', 'close');
    return res.status(415).json({
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: 'Content-Type 必须为 application/json',
    });
  }
  const rawCe = req.headers?.['content-encoding'];
  if (rawCe !== undefined && rawCe !== null) {
    const ce = String(rawCe).trim().toLowerCase();
    if (ce !== '' && ce !== 'identity') {
      res.setHeader('Connection', 'close');
      return res.status(415).json({
        ok: false,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        error: '不支持压缩请求体',
      });
    }
  }
  const declaredLen = req.headers?.['content-length'] !== undefined ? Number(req.headers['content-length']) : Number.NaN;
  if (Number.isFinite(declaredLen) && declaredLen > BROWSER_PREFS_BODY_LIMIT) {
    res.setHeader('Connection', 'close');
    return res.status(413).json({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      error: `请求体超过 ${BROWSER_PREFS_BODY_LIMIT} 字节上限`,
    });
  }

  const chunks = [];
  let total = 0;
  let finished = false;

  req.on('data', (chunk) => {
    if (finished) return;
    total += chunk.length;
    if (total > BROWSER_PREFS_BODY_LIMIT) {
      finished = true;
      req.pause();
      res.setHeader('Connection', 'close');
      res.status(413).json({
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: `请求体超过 ${BROWSER_PREFS_BODY_LIMIT} 字节上限`,
      });
      return;
    }
    chunks.push(chunk);
  });

  req.on('error', () => {
    if (finished || res.headersSent) return;
    finished = true;
    res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '读取请求体失败' });
  });

  req.on('end', () => {
    if (finished || res.headersSent) return;
    finished = true;
    if (total === 0) {
      return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '请求体不能为空' });
    }
    let text;
    try {
      text = browserPrefsUtf8Decoder.decode(Buffer.concat(chunks));
    } catch {
      return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '请求体必须为合法 UTF-8 编码' });
    }
    let parsed;
    try {
      parsed = parseSafeJson(text);
    } catch {
      return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '请求体 JSON 格式无效' });
    }
    if (!isPlainObject(parsed)) {
      return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '请求体必须为 JSON 纯对象' });
    }
    req.body = parsed;
    return next();
  });
}

function collectBrowserPrefsExtraPorts(req) {
  const ports = [];
  const push = (v) => {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) ports.push(n);
  };
  push(process.env.PORT);
  push(process.env.CGUI_PORT);
  push(req.socket?.localPort);
  return ports;
}

router.get('/prefs/browser', requireBrowserPrefsLocalOnly, async (req, res) => {
  const extraProtectedPorts = collectBrowserPrefsExtraPorts(req);
  const prefs = await readBrowserPrefs({
    appPort: req.socket?.localPort || process.env.PORT || null,
    extraProtectedPorts,
  });
  return res.json({ ok: true, ...prefs });
});

router.put('/prefs/browser', requireBrowserPrefsLocalOnly, readStrictBrowserPrefsJsonBody, async (req, res) => {
  try {
    const extraProtectedPorts = collectBrowserPrefsExtraPorts(req);
    const saved = await updateBrowserPrefs(req.body, {
      appPort: req.socket?.localPort || process.env.PORT || null,
      extraProtectedPorts,
    });
    try {
      broadcastLocalOnly({ type: 'browser-prefs-changed' });
    } catch {}
    return res.json({ ok: true, ...saved });
  } catch (err) {
    if (err instanceof BrowserPrefsError) {
      return res.status(err.status).json({ ok: false, code: err.code, error: err.error });
    }
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存浏览器偏好失败，请重试' });
  }
});

// r372: 输入框 AI 活人预测增强偏好（GET/PUT /api/prefs/input-predict）
// 全部响应带 Cache-Control: no-store；公网受限全档位 GET 脱敏 model/effectiveModel、PUT 双检返 403 TUNNEL_SCOPE_RESTRICTED。
const INPUT_PREDICT_ALLOWED_KEYS = new Set(['enhanced', 'tone', 'model']);

router.get('/prefs/input-predict', (_req, res) => {
  setNoStoreHeaders(res);
  const redacted = isTunnelRestrictedRead(_req);
  return res.json(getInputPredictStatus({ redacted }));
});

router.put('/prefs/input-predict', async (req, res) => {
  setNoStoreHeaders(res);
  if (isTunnelRestrictedReq(req)) {
    return res.status(403).json({
      ok: false,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式禁止修改输入预测增强配置',
    });
  }
  const ct = req.headers?.['content-type'];
  if (!isBrowserPrefsJsonMediaType(ct)) {
    return res.status(400).json({
      ok: false,
      code: 'INPUT_PREDICT_INVALID',
      error: 'Content-Type 必须为 application/json',
    });
  }
  const body = req.body;
  if (!isPlainObject(body) || hasPrototypePollution(body)) {
    return res.status(400).json({
      ok: false,
      code: 'INPUT_PREDICT_INVALID',
      error: '请求体必须为非空纯 JSON 对象',
    });
  }
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((k) => !INPUT_PREDICT_ALLOWED_KEYS.has(k))) {
    return res.status(400).json({
      ok: false,
      code: 'INPUT_PREDICT_INVALID',
      error: '请求体须至少包含 enhanced / tone / model 之一且不允许未知字段',
    });
  }
  if (Object.hasOwn(body, 'enhanced') && typeof body.enhanced !== 'boolean') {
    return res.status(400).json({
      ok: false,
      code: 'INPUT_PREDICT_INVALID',
      error: 'enhanced 必须为布尔值',
    });
  }
  if (Object.hasOwn(body, 'tone') && (typeof body.tone !== 'string' || !INPUT_PREDICT_TONES.includes(body.tone))) {
    return res.status(400).json({
      ok: false,
      code: 'INPUT_PREDICT_INVALID',
      error: 'tone 必须为 natural 或 concise',
    });
  }
  if (Object.hasOwn(body, 'model') && !isValidPredictModel(body.model)) {
    return res.status(400).json({
      ok: false,
      code: 'INPUT_PREDICT_INVALID',
      error: 'model 须为空串或 1–128 位以字母数字开头且仅含 [A-Za-z0-9._:/@-] 的合法模型标识',
    });
  }

  let savedNext = null;
  let modelChanged = false;
  try {
    await updatePrefs((prefs) => {
      const cur = normalizeInputPredictPrefs(prefs.inputPredict);
      const next = {
        enhanced: Object.hasOwn(body, 'enhanced') ? body.enhanced : cur.enhanced,
        tone: Object.hasOwn(body, 'tone') ? body.tone : cur.tone,
        model: Object.hasOwn(body, 'model') ? body.model : cur.model,
      };
      modelChanged = Object.hasOwn(body, 'model') && next.model !== cur.model;
      prefs.inputPredict = next;
      savedNext = next;
    });
  } catch {
    return res.status(500).json({
      ok: false,
      code: 'STORAGE_WRITE_FAILED',
      error: '保存失败，请重试',
    });
  }

  try {
    cancelAllPredicts({ resetCircuit: modelChanged, clearCache: true });
  } catch {}

  try {
    broadcastScoped(
      { type: 'input-predict-prefs', enhanced: savedNext.enhanced, tone: savedNext.tone, model: savedNext.model },
      { type: 'input-predict-prefs', enhanced: savedNext.enhanced, tone: savedNext.tone, model: '' },
    );
  } catch {}

  return res.json(getInputPredictStatus({ redacted: false, prefsOverride: savedNext }));
});

export default router;
