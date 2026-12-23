// 授权表 v2 与启用状态(state.json)的存储层(INTERFACE §5)。
//
// 为什么单独成模块:旧的 cu-common.js 仍被未改写的路由与旧引擎单测使用(v1 语义),T6 改写路由时整体
// 切到本模块的 v2 存储;身份规范化、凭证与禁止名单仍留在 cu-common.js / forbidden-apps.js / grant-token.js。
//
// 落盘约定:目录 ~/.claude-gui/cu-runtime 权限 0700,文件 0600,一律写同目录临时文件后 rename 原子替换。
//   - 读到 v1:只在内存迁移(应用与 screenScope 保留,每应用 foreground 丢弃,禁止项剔除),不写盘;
//     首次写回前把原文件逐字节拷为 grants.v1.bak.json(已存在不覆盖);备份失败则中止写回,原文件不动。
//   - 前台到期恢复:granted=true 且 expiresAt 可解析未到期 → 保留原 expiresAt(不延长);
//     已到期或无法解析 → 写回 {granted:false,grantedAt:null,expiresAt:null};写回前把原文件备份为
//     grants.bak.json(每次覆盖为最近一次清理前的状态,不碰 grants.v1.bak.json)。
import {
  chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fsyncSync,
  lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'fs';
import { dirname, join } from 'path';
import { forbiddenAppReason } from './forbidden-apps.js';
import {
  APP_NAME_MAX_LENGTH, GRANTS_FILE, RUNTIME_DIR, ensureSafeDir, normalizeAppIdForGrant, sanitizeDisplayText,
} from './cu-common.js';

export { APP_NAME_MAX_LENGTH, GRANTS_FILE, RUNTIME_DIR };

export const GRANTS_V1_BACKUP_FILE = join(RUNTIME_DIR, 'grants.v1.bak.json');
export const GRANTS_BACKUP_FILE = join(RUNTIME_DIR, 'grants.bak.json');
export const STATE_FILE = join(RUNTIME_DIR, 'state.json');
export const LEGACY_MIGRATION_SOURCE = 'mcp-user-registration';

// r250 安全修复(第 2 轮建议 7):授权里的应用名可能是手改 grants.json 或应用元数据带入的,展示前与确认卡同口径清洗
// (剔除非空白控制符/格式符(含 bidi、零宽)/行段分隔符、折叠空白、trim);截断口径仍为最多 200 个码点(不追加省略号)。
function normalizeGrantName(name, fallbackId) {
  const raw = typeof name === 'string' ? name : (typeof fallbackId === 'string' ? fallbackId : '');
  const cleaned = sanitizeDisplayText(raw, APP_NAME_MAX_LENGTH);
  const chars = Array.from(cleaned);
  return chars.length > APP_NAME_MAX_LENGTH ? chars.slice(0, APP_NAME_MAX_LENGTH).join('') : cleaned;
}

function toggleField(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.granted === true) {
    return { granted: true, grantedAt: typeof raw.grantedAt === 'string' ? raw.grantedAt : null };
  }
  return { granted: false, grantedAt: null };
}

/** 空 v2 授权(每次返回新对象,调用方可安全修改)。 */
export function emptyGrants() {
  return {
    version: 2,
    allApps: { granted: false, grantedAt: null },
    screenScope: { granted: false, grantedAt: null },
    clipboard: { granted: false, grantedAt: null },
    browserProfile: { granted: false, grantedAt: null },
    disableBrowserTools: { granted: false, grantedAt: null },
    foreground: { granted: false, grantedAt: null, expiresAt: null },
    apps: {},
  };
}

/**
 * 规范化 v2 授权对象(读取与写入共用)。字段顺序固定:version, allApps, screenScope, clipboard, browserProfile,
 * disableBrowserTools, foreground, apps。应用键按 normalizeAppIdForGrant 校验(保留名/逗号/控制符/平台字符集),丢弃非法键;
 * 命中 forbiddenAppReason 的禁止项一律剔除(与 migrateV1Grants 同口径);应用条目只保留 { name, grantedAt }
 * (每应用 foreground 等旧字段丢弃);name 截到上限。不按时间清前台,到期判定交给
 * effectiveForeground / readGrants。
 */
export function normalizeGrants(raw, platformName = process.platform) {
  const out = emptyGrants();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  out.allApps = toggleField(raw.allApps);
  out.screenScope = toggleField(raw.screenScope);
  out.clipboard = toggleField(raw.clipboard);
  out.browserProfile = toggleField(raw.browserProfile);
  out.disableBrowserTools = toggleField(raw.disableBrowserTools);
  const rawFg = raw.foreground;
  if (rawFg && typeof rawFg === 'object' && !Array.isArray(rawFg) && rawFg.granted === true) {
    out.foreground = {
      granted: true,
      grantedAt: typeof rawFg.grantedAt === 'string' ? rawFg.grantedAt : null,
      expiresAt: typeof rawFg.expiresAt === 'string' ? rawFg.expiresAt : null,
    };
  }
  const rawApps = raw.apps && typeof raw.apps === 'object' && !Array.isArray(raw.apps) ? raw.apps : {};
  for (const [rawKey, entry] of Object.entries(rawApps)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const checked = normalizeAppIdForGrant(rawKey, platformName);
    if (!checked.ok) continue;
    if (forbiddenAppReason(checked.id, platformName)) continue;
    out.apps[checked.id] = {
      name: normalizeGrantName(entry.name, checked.id),
      grantedAt: typeof entry.grantedAt === 'string' ? entry.grantedAt : null,
    };
  }
  return out;
}

/**
 * v1 → v2 纯函数迁移(内存,不写盘):应用条目与 screenScope 保留;各应用的 foreground 丢弃;
 * 再按 forbiddenAppReason 剔除禁止项(pruneForbiddenGrants 语义);剪贴板/浏览器/整体前台初始关闭。
 */
export function migrateV1Grants(rawV1, platformName = process.platform) {
  const out = emptyGrants();
  if (!rawV1 || typeof rawV1 !== 'object' || Array.isArray(rawV1)) return out;
  out.screenScope = toggleField(rawV1.screenScope);
  const rawApps = rawV1.apps && typeof rawV1.apps === 'object' && !Array.isArray(rawV1.apps) ? rawV1.apps : {};
  for (const [rawKey, entry] of Object.entries(rawApps)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const checked = normalizeAppIdForGrant(rawKey, platformName);
    if (!checked.ok) continue;
    if (forbiddenAppReason(checked.id, platformName)) continue;
    out.apps[checked.id] = {
      name: normalizeGrantName(entry.name, checked.id),
      grantedAt: typeof entry.grantedAt === 'string' ? entry.grantedAt : null,
    };
  }
  return out;
}

/**
 * 把注入的 now 规范为毫秒数:只接受有限数字或合法 Date(取 getTime);其它一律返回 null(调用方 fail-closed)。
 */
function normalizeNow(now) {
  if (typeof now === 'number') return Number.isFinite(now) ? now : null;
  if (now instanceof Date || Object.prototype.toString.call(now) === '[object Date]') {
    const ms = now.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * 读时实算的前台状态:granted=true 且 expiresAt 可解析且晚于 now 才算开启;否则 {granted:false, expiresAt:null}。
 * now 非法(非有限数字且非合法 Date)按前台未开启处理。纯函数,now 可注入便于单测。
 */
export function effectiveForeground(grants, now = Date.now()) {
  const at = normalizeNow(now);
  if (at === null) return { granted: false, expiresAt: null };
  const fg = grants && typeof grants === 'object' ? grants.foreground : null;
  if (!fg || typeof fg !== 'object' || fg.granted !== true || typeof fg.expiresAt !== 'string') {
    return { granted: false, expiresAt: null };
  }
  const expires = Date.parse(fg.expiresAt);
  if (!Number.isFinite(expires) || expires <= at) return { granted: false, expiresAt: null };
  return { granted: true, expiresAt: fg.expiresAt };
}

export function foregroundGranted(grants, now = Date.now()) {
  return effectiveForeground(grants, now).granted;
}

/** 前台剩余毫秒;未开启、已过期或 now 非法返回 0。供 T6 设到期定时器。 */
export function foregroundRemainingMs(grants, now = Date.now()) {
  const at = normalizeNow(now);
  if (at === null) return 0;
  const eff = effectiveForeground(grants, at);
  if (!eff.granted) return 0;
  return Math.max(0, Date.parse(eff.expiresAt) - at);
}

function applyEffectiveForeground(grants, now) {
  const eff = effectiveForeground(grants, now);
  if (eff.granted) {
    return {
      ...grants,
      foreground: {
        granted: true,
        grantedAt: grants.foreground && typeof grants.foreground.grantedAt === 'string'
          ? grants.foreground.grantedAt : null,
        expiresAt: eff.expiresAt,
      },
    };
  }
  return { ...grants, foreground: { granted: false, grantedAt: null, expiresAt: null } };
}

function loadGrantsFile() {
  if (!existsSync(GRANTS_FILE)) return { exists: false, format: 'none', text: null, parsed: null };
  let text;
  try {
    text = readFileSync(GRANTS_FILE, 'utf8');
  } catch {
    return { exists: true, format: 'unreadable', text: null, parsed: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { exists: true, format: 'invalid', text, parsed: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, format: 'invalid', text, parsed: null };
  }
  if (parsed.version === 2) return { exists: true, format: 'v2', text, parsed };
  if (parsed.version === 1) return { exists: true, format: 'v1', text, parsed };
  return { exists: true, format: 'unknown', text, parsed };
}

/**
 * 读授权(内存视图,不写盘):
 * - v2:规范化 + 读时实算前台(过期/非法回 granted:false, expiresAt:null);
 * - v1:内存迁移(禁止项剔除、各应用 foreground 丢弃;磁盘保持 v1);
 * - 缺失/损坏/版本不认识:空 v2 授权(不回退读备份、不删文件)。
 */
export function readGrants({ now = Date.now(), platformName = process.platform } = {}) {
  const file = loadGrantsFile();
  if (file.format === 'v2') return applyEffectiveForeground(normalizeGrants(file.parsed, platformName), now);
  if (file.format === 'v1') return migrateV1Grants(file.parsed, platformName);
  return emptyGrants();
}

function ensureRuntimeDir(dir) {
  ensureSafeDir(dir, 0o700);
}

/** 写临时文件(0600)+ fsync + rename 原子替换;目标文件从不被直接写入。 */
function writeJsonAtomic(target, value) {
  ensureRuntimeDir(dirname(target));
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch { /* 见 ensureRuntimeDir */ }
    const fd = openSync(tmp, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch { /* 可能尚未创建 */ }
    throw e;
  }
}

/**
 * 首次 v2 写回前把 v1 原文件逐字节拷为 grants.v1.bak.json;已存在不覆盖。
 * 返回 true 表示本次新建了备份。任何失败都抛出,调用方据此中止写回。
 */
function ensureV1Backup() {
  let existing = null;
  try {
    existing = lstatSync(GRANTS_V1_BACKUP_FILE);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  if (existing) {
    // 已存在普通文件:不覆盖;存在但不是普通文件(目录/符号链接等):不能当它是旧备份,中止写回。
    if (!existing.isFile()) {
      throw new Error('grants.v1.bak.json 已存在但不是普通文件,无法确认旧备份安全,已中止写回。');
    }
    return false;
  }
  ensureRuntimeDir(RUNTIME_DIR);
  try {
    copyFileSync(GRANTS_FILE, GRANTS_V1_BACKUP_FILE, fsConstants.COPYFILE_EXCL);
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    try {
      unlinkSync(GRANTS_V1_BACKUP_FILE);
    } catch { /* 未创建或已不存在 */ }
    throw e;
  }
  try {
    chmodSync(GRANTS_V1_BACKUP_FILE, 0o600);
  } catch { /* 见 ensureRuntimeDir */ }
  return true;
}

/** 到期清理写回前备份当前 grants.json 为 grants.bak.json(原子,不碰 v1 备份)。 */
function backupBeforeClear() {
  ensureRuntimeDir(RUNTIME_DIR);
  const tmp = `${GRANTS_BACKUP_FILE}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    copyFileSync(GRANTS_FILE, tmp);
    try {
      chmodSync(tmp, 0o600);
    } catch { /* 见 ensureRuntimeDir */ }
    renameSync(tmp, GRANTS_BACKUP_FILE);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch { /* 未创建 */ }
    throw e;
  }
}

/**
 * 写 v2 授权(规范化后原子落盘,0600/0700)。若磁盘上存在 grants.json 且格式不是确认的 v2
 * (v1、unknown、invalid、unreadable),先建 grants.v1.bak.json 再写;无法读取或备份失败直接抛出
 * 且不写目标文件(原文件保持原样)。磁盘上不存在或已是 v2 时不备份。返回写后读取的视图。
 */
export function writeGrants(next, { platformName = process.platform, backupV1 = true, now = Date.now() } = {}) {
  const normalized = normalizeGrants(next, platformName);
  if (backupV1) {
    const current = loadGrantsFile();
    if (current.exists && current.format !== 'v2') {
      if (current.format === 'unreadable') {
        throw new Error('grants.json 无法读取，无法建立安全备份，已中止写回。');
      }
      ensureV1Backup();
    }
  }
  writeJsonAtomic(GRANTS_FILE, normalized);
  return readGrants({ now, platformName });
}

/**
 * 启动时前台到期恢复(纯逻辑 + 必要的写回):
 * - v2 且 foreground.granted=true 且 expiresAt 可解析未到期:保留原 expiresAt 不延长,不写盘;
 * - v2 且 granted=true 但已到期或 expiresAt 无法解析:先把原文件备份为 grants.bak.json,
 *   再原子写回 {granted:false, grantedAt:null, expiresAt:null} 的 v2(其他字段保留);
 * - v1/缺失/损坏:只在内存迁移或返回空授权,不写盘。
 * 返回 { grants, active, expiresAt, cleared, backupPath, remainingMs }。
 */
export function restoreForegroundOnStartup({ now = Date.now(), platformName = process.platform } = {}) {
  const file = loadGrantsFile();
  if (file.format === 'v2') {
    const stored = normalizeGrants(file.parsed, platformName);
    const nowMs = normalizeNow(now);
    if (nowMs === null) {
      // now 非法:按前台未开启返回,不当作已到期去改写磁盘,不延长授权,也不抛异常。
      return {
        grants: applyEffectiveForeground(stored, now),
        active: false,
        expiresAt: null,
        cleared: false,
        backupPath: null,
        remainingMs: 0,
      };
    }
    const eff = effectiveForeground(stored, nowMs);
    if (stored.foreground.granted === true && !eff.granted) {
      backupBeforeClear();
      const cleared = {
        ...stored,
        foreground: { granted: false, grantedAt: null, expiresAt: null },
      };
      writeJsonAtomic(GRANTS_FILE, cleared);
      return {
        grants: applyEffectiveForeground(normalizeGrants(cleared, platformName), now),
        active: false,
        expiresAt: null,
        cleared: true,
        backupPath: GRANTS_BACKUP_FILE,
        remainingMs: 0,
      };
    }
    const grants = applyEffectiveForeground(stored, now);
    return {
      grants,
      active: eff.granted,
      expiresAt: eff.granted ? eff.expiresAt : null,
      cleared: false,
      backupPath: null,
      remainingMs: eff.granted ? Math.max(0, Date.parse(eff.expiresAt) - nowMs) : 0,
    };
  }
  if (file.format === 'v1') {
    return {
      grants: migrateV1Grants(file.parsed, platformName),
      active: false,
      expiresAt: null,
      cleared: false,
      backupPath: null,
      remainingMs: 0,
    };
  }
  return {
    grants: emptyGrants(),
    active: false,
    expiresAt: null,
    cleared: false,
    backupPath: null,
    remainingMs: 0,
  };
}

/** 有效授权:去掉禁止类别后的副本(授权表的统一读取出口)。不改原对象、不碰原型。 */
export function effectiveGrants(grants, platformName = process.platform) {
  const normalized = normalizeGrants(grants, platformName);
  const apps = normalized.apps;
  const kept = {};
  for (const [id, entry] of Object.entries(apps)) {
    if (!forbiddenAppReason(id, platformName)) kept[id] = { ...entry };
  }
  return { ...normalized, apps: kept };
}

/** 有效授权的 [id, entry] 列表。 */
export function effectiveAppEntries(grants, platformName = process.platform) {
  const apps = effectiveGrants(grants, platformName).apps;
  return Object.entries(apps);
}

export function allAppsGranted(grants) {
  return Boolean(grants && grants.allApps && grants.allApps.granted === true);
}

export function screenScopeGranted(grants) {
  return Boolean(grants && grants.screenScope && grants.screenScope.granted === true);
}

export function disableBrowserToolsGranted(grants) {
  return Boolean(grants && grants.disableBrowserTools && grants.disableBrowserTools.granted === true);
}

/**
 * 清理授权表里的禁止类别条目,返回被移除的 id 列表。
 * - v2:命中则原位置原子写回 v2(不写 v1 备份);
 * - v1:只在内存迁移里剔除(磁盘保持 v1,符合「仅读取不写盘」),返回将被剔除的 id。
 */
export function pruneForbiddenGrants({ platformName = process.platform } = {}) {
  const file = loadGrantsFile();
  if (file.format === 'v1') {
    const rawApps = file.parsed && file.parsed.apps && typeof file.parsed.apps === 'object'
      && !Array.isArray(file.parsed.apps) ? file.parsed.apps : {};
    const removed = [];
    for (const rawKey of Object.keys(rawApps)) {
      const checked = normalizeAppIdForGrant(rawKey, platformName);
      if (!checked.ok) continue;
      if (forbiddenAppReason(checked.id, platformName) && !removed.includes(checked.id)) removed.push(checked.id);
    }
    return removed;
  }
  if (file.format !== 'v2') return [];
  // normalizeGrants 已在读取时剔除禁止项;这里按磁盘原始键核算「将被/已从视图剔除的 id」,
  // 有命中时写回规范化后的 v2(不含禁止项),保持清理入口的对外返回值与落盘效果。
  const rawApps = file.parsed && file.parsed.apps && typeof file.parsed.apps === 'object'
    && !Array.isArray(file.parsed.apps) ? file.parsed.apps : {};
  const removed = [];
  for (const [rawKey, entry] of Object.entries(rawApps)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const checked = normalizeAppIdForGrant(rawKey, platformName);
    if (!checked.ok) continue;
    if (forbiddenAppReason(checked.id, platformName) && !removed.includes(checked.id)) removed.push(checked.id);
  }
  if (removed.length) writeJsonAtomic(GRANTS_FILE, normalizeGrants(file.parsed, platformName));
  return removed;
}

// ── state.json ──────────────────────────────────────────────────────────
// { enabled, thirdPartyLoad(默认 true), migratedFrom: null | "mcp-user-registration" }

/** 默认状态:未启用、第三方会话也加载(默认开)、未迁移。 */
export function defaultState() {
  return { enabled: false, thirdPartyLoad: true, migratedFrom: null };
}

export function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultState();
  return {
    enabled: raw.enabled === true,
    thirdPartyLoad: raw.thirdPartyLoad === false ? false : true,
    migratedFrom: raw.migratedFrom === LEGACY_MIGRATION_SOURCE ? LEGACY_MIGRATION_SOURCE : null,
  };
}

/** 读 state.json;缺失或损坏返回默认值(thirdPartyLoad 默认 true)。 */
export function readState() {
  try {
    return normalizeState(JSON.parse(readFileSync(STATE_FILE, 'utf8')));
  } catch {
    return defaultState();
  }
}

/** 整份写 state.json(规范化后原子落盘,0600/0700)。 */
export function writeState(next) {
  const state = normalizeState(next);
  writeJsonAtomic(STATE_FILE, state);
  return state;
}

/** 局部更新 state.json(读当前值合并补丁后整份写回)。 */
export function updateState(patch = {}) {
  const current = readState();
  const merged = { ...current, ...(patch && typeof patch === 'object' ? patch : {}) };
  return writeState(merged);
}

/** 旧用户级登记迁移的判定辅助:仅 claude mcp remove 退出码为 0 才记 migratedFrom。 */
export function migratedFromForRemoveExit(exitCode) {
  return exitCode === 0 ? LEGACY_MIGRATION_SOURCE : null;
}
