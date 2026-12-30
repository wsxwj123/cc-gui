// r250 T5 —— 电脑操控确认卡通道与会话级授权(纯逻辑,依赖可注入便于单测)。
//
// 职责:
//   - 会话级授权内存存储(「只这个会话」):addSessionGrant / listSessionGrants / revokeSessionGrant /
//     listAllSessionGrants / clearAllSessionGrants / getSessionGrantSummary;
//   - POST /computer-use/access/request 的申请校验、应用匹配、权限档拒绝、冷却、同会话排队(无本地超时)、
//     容量防耗尽与显式终态取消收尾;
//   - 页面作答(respond)后的授权写入、运行时重启、返回文本与审计日志;WS 事件 cu:access-request / cu:access-resolved。
// 不在本模块:HTTP 路由与令牌来源(见 routes/computer-use-access.js)、运行时管理器(cu-runtime.js)。
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { join } from 'node:path';
import { broadcast } from '../broadcast.js';
import { forbiddenAppReason } from './forbidden-apps.js';
import { grantTokenMatches } from './grant-token.js';
import { readGrants, readState, writeGrants, effectiveGrants, effectiveForeground } from './cu-grants.js';
import { GRANT_FORBIDDEN_MESSAGE, normalizeAppId, sanitizeDisplayText } from './cu-common.js';
import { listInstalledAppsAsync, resolveMacAppInput, resolveWindowsAppInput, formatAppCandidates } from './cu-apps.js';

export const ACCESS_COOLDOWN_MS = 30_000;
export const MAX_CU_ACCESS_QUEUE_PER_SESSION = 16;
export const MAX_CU_ACCESS_PENDING_GLOBAL = 64;
export const ACCESS_EVENT_REQUEST = 'cu:access-request';
export const ACCESS_EVENT_RESOLVED = 'cu:access-resolved';
export const CLIPBOARD_ITEM = Object.freeze({ kind: 'clipboard', id: 'clipboard', name: '读写剪贴板' });
export const BROWSER_ITEM = Object.freeze({
  kind: 'browserProfile', id: 'browser-profile', name: '使用已登录的浏览器（会带上你的登录状态）',
});
export const ACCESS_ERRORS = Object.freeze({
  TOKEN_INVALID: '访问令牌无效。',
  NO_ITEMS: '至少要申请一个应用、剪贴板或浏览器。',
  BAD_REASON: 'reason 必须是不超过 500 字的文本。',
  SESSION_GONE: '会话已结束。',
  DISABLED: '电脑操控已停用。',
  NOT_FOUND: '这条申请已结束或不存在。',
  BAD_DECISION: 'decision 必须是 session、always 或 deny。',
  GRANT_NOT_FOUND: '这条授权已失效或不存在。',
  QUEUE_FULL: '当前待处理的电脑操控授权申请过多，请先处理现有卡片后再试。',
});

// r358: 电脑操控授权卡人工结算（session/always/deny）依赖反转钩子，由 chat.js 顶层注册，刷新看门狗完整窗口。
const cuAccessSettledHooks = new Set();
export function registerCuAccessSettledHook(fn) {
  if (typeof fn !== 'function') return () => {};
  cuAccessSettledHooks.add(fn);
  return () => { cuAccessSettledHooks.delete(fn); };
}
function notifyCuAccessSettled(info) {
  for (const fn of [...cuAccessSettledHooks]) {
    try { fn(info); } catch {}
  }
}

export function normalizeCuSessionKey(sessionId) {
  if (typeof sessionId !== 'string') return '';
  return sessionId.trim().toLowerCase();
}

export class CuAccessError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'CuAccessError';
    this.status = status;
    this.code = code;
    this.error = message;
  }
}

export function cuShortSessionId(sessionId) {
  return createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 12);
}

const sanitizeLogText = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200);
const logItemsText = (items) => (Array.isArray(items) && items.length
  ? items.map((it) => `${sanitizeLogText(it.kind)}:${sanitizeLogText(it.id)}`).join(',')
  : '-');
const itemKey = (it) => `${it.kind}:${it.id}`;

function readTailText(file, maxBytes = 65536) {
  const size = statSync(file).size;
  const len = Math.min(size, maxBytes);
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** 会话标题回退链:prefs.customTitles → prefs.autoTitles → 会话 jsonl 的 custom-title/ai-title → sessionId。 */
export function defaultGetSessionTitle(sessionId, home = null) {
  if (typeof sessionId !== 'string' || !sessionId) return '';
  const base = home || (() => { try { return osHomedir(); } catch { return osHomedir(); } })();
  try {
    const prefs = JSON.parse(readFileSync(join(base, '.claude-gui', 'prefs.json'), 'utf8'));
    for (const key of ['customTitles', 'autoTitles']) {
      const map = prefs && typeof prefs[key] === 'object' && !Array.isArray(prefs[key]) ? prefs[key] : null;
      const title = map && typeof map[sessionId] === 'string' ? map[sessionId].trim() : '';
      if (title) return title;
    }
  } catch { /* prefs 不存在或损坏:继续找会话记录 */ }
  if (/^[0-9a-fA-F-]{8,64}$/.test(sessionId)) {
    try {
      const projects = join(base, '.claude', 'projects');
      for (const dir of readdirSync(projects)) {
        const file = join(projects, dir, `${sessionId}.jsonl`);
        if (!existsSync(file)) continue;
        const lines = readTailText(file).split('\n').reverse();
        for (const line of lines) {
          if (!line.includes('title')) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          const title = typeof obj?.customTitle === 'string' ? obj.customTitle.trim()
            : (typeof obj?.aiTitle === 'string' ? obj.aiTitle.trim() : '');
          if (title) return title;
        }
      }
    } catch { /* 会话目录不可读 */ }
  }
  return sessionId;
}

export function createCuAccessService(provided = {}) {
  const options = provided && typeof provided === 'object' ? provided : {};
  const homedirFn = options.homedir || (() => { try { return osHomedir(); } catch { return osHomedir(); } });
  const deps = {
    platform: options.platform || process.platform,
    now: options.now || (() => Date.now()),
    setTimer: options.setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (typeof t.unref === 'function') t.unref(); return t; }),
    clearTimer: options.clearTimer || ((t) => { try { clearTimeout(t); } catch { /* ignore */ } }),
    broadcast: options.broadcast || broadcast,
    readState: options.readState || readState,
    readGrants: options.readGrants || (() => readGrants({ platformName: deps.platform, now: deps.now() })),
    writeGrants: options.writeGrants || ((next) => writeGrants(next, { platformName: deps.platform, now: deps.now() })),
    listInstalledApps: options.listInstalledApps || (() => listInstalledAppsAsync({
      platform: deps.platform,
      homedir: homedirFn,
      fileExists: options.fileExists,
      realpath: options.realpath,
      execFile: options.execFile,
    })),
    verifyToken: options.verifyToken || (() => null),
    isTokenRevoked: options.isTokenRevoked || (() => false),
    grantTokenMatches: options.grantTokenMatches || grantTokenMatches,
    triggerRestart: options.triggerRestart || (async () => ({ restarted: false })),
    restartAll: options.restartAll || (async () => ({ ok: true, restarted: 0 })),
    getSessionMode: options.getSessionMode || (() => 'default'),
    getSessionTitle: options.getSessionTitle || ((sid) => defaultGetSessionTitle(sid, homedirFn())),
    log: options.log || ((line) => { try { console.warn(line); } catch { /* ignore */ } }),
    generateId: options.generateId || randomUUID,
    fileExists: options.fileExists || null,
    realpath: options.realpath || null,
  };

  const sessionGrants = new Map(); // sidKey → { sessionId, items: Map<itemId, {itemId, kind, id, name}> }
  const titleCache = new Map(); // sidKey → title
  const cooldowns = new Map(); // sidKey → Map<key, untilMs>
  const queues = new Map(); // sidKey → { activeId, waiting: [] }
  const requests = new Map(); // id → req(含 waiting/active/resolving)
  const activeRequests = new Map(); // id → req(已广播待作答/作答中; resolving 保留占位)

  // r358: 全局单调世代计数器 + 扫描前在途预占计数，杜绝删键世代复用与并发扫描超发。
  let nextEpoch = 0;
  let disableEpoch = 0;
  const sessionCancelEpoch = new Map(); // sidKey → number
  let inflightScansGlobal = 0;
  const inflightScansBySession = new Map(); // sidKey → number
  const endedSessionsWithInflight = new Set(); // sidKey

  const logAccess = (decision, sessionId, items) => {
    try { deps.log(`[cu-access] session=${cuShortSessionId(sessionId)} decision=${decision} items=${logItemsText(items)}`); } catch { /* 日志失败不影响流程 */ }
  };
  const resolveTitle = (sessionId) => {
    const sid = String(sessionId ?? '');
    const sidKey = normalizeCuSessionKey(sid);
    if (sidKey && titleCache.has(sidKey)) return titleCache.get(sidKey);
    let title = '';
    try { title = deps.getSessionTitle(sid); } catch { title = ''; }
    const text = typeof title === 'string' && title.trim() ? title.trim() : sid;
    if (sidKey) titleCache.set(sidKey, text);
    return text;
  };
  const rememberTitle = (sessionId, title) => {
    const sidKey = normalizeCuSessionKey(sessionId);
    const text = typeof title === 'string' && title.trim() ? title.trim() : '';
    if (sidKey && text) titleCache.set(sidKey, text);
  };
  const normalizeGrantItem = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const kind = raw.kind === 'app' || raw.kind === 'clipboard' || raw.kind === 'browserProfile' ? raw.kind : null;
    if (kind === 'clipboard') return { ...CLIPBOARD_ITEM, itemId: CLIPBOARD_ITEM.id };
    if (kind === 'browserProfile') return { ...BROWSER_ITEM, itemId: BROWSER_ITEM.id };
    if (kind !== 'app') return null;
    const id = typeof raw.id === 'string' ? raw.id : (typeof raw.bundleId === 'string' ? raw.bundleId : '');
    if (!id || forbiddenAppReason(id, deps.platform)) return null;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : id;
    const itemId = typeof raw.itemId === 'string' && raw.itemId ? raw.itemId : id;
    return { itemId, kind: 'app', id, name };
  };
  const mapForSession = (sessionId, create = false) => {
    const sidKey = normalizeCuSessionKey(sessionId);
    if (!sidKey) return null;
    let entry = sessionGrants.get(sidKey);
    if (!entry && create) {
      entry = { sessionId: String(sessionId).trim(), items: new Map() };
      sessionGrants.set(sidKey, entry);
    }
    return entry ? entry.items : null;
  };
  /** 写「只这个会话」授权(内存)。item 可为单条或数组;禁止项与非法条目忽略。返回生效条目列表。 */
  function addSessionGrant(sessionId, itemOrItems) {
    const sidKey = normalizeCuSessionKey(sessionId);
    if (!sidKey) return [];
    const list = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
    const map = mapForSession(sessionId, true);
    const added = [];
    for (const raw of list) {
      const it = normalizeGrantItem(raw);
      if (!it) continue;
      map.set(it.itemId, it);
      added.push({ itemId: it.itemId, kind: it.kind, id: it.id, name: it.name });
    }
    if (!map.size) sessionGrants.delete(sidKey);
    return added;
  }
  /** 某会话的会话级授权条目 [{itemId, kind, id, name}](副本)。 */
  function listSessionGrants(sessionId) {
    const map = mapForSession(sessionId);
    if (!map) return [];
    return [...map.values()].map((it) => ({ itemId: it.itemId, kind: it.kind, id: it.id, name: it.name }));
  }
  /** 撤销一条会话级授权;返回被移除的条目(副本)或 null。 */
  function revokeSessionGrant(sessionId, itemId) {
    const sidKey = normalizeCuSessionKey(sessionId);
    const map = mapForSession(sessionId);
    if (!sidKey || !map) return null;
    const key = String(itemId ?? '');
    let foundKey = map.has(key) ? key : null;
    if (foundKey === null) {
      for (const k of map.keys()) { if (k === key || decodeURIComponentSafe(k) === key) { foundKey = k; break; } }
    }
    if (foundKey === null) return null;
    const removed = map.get(foundKey);
    map.delete(foundKey);
    if (!map.size) sessionGrants.delete(sidKey);
    return { itemId: removed.itemId, kind: removed.kind, id: removed.id, name: removed.name };
  }
  const decodeURIComponentSafe = (value) => { try { return decodeURIComponent(value); } catch { return value; } };
  /** 撤销并重启该会话运行时(reason=session-grant);未找到返回 null。 */
  async function revokeSessionGrantAndRestart(sessionId, itemId) {
    const removed = revokeSessionGrant(sessionId, itemId);
    if (!removed) return null;
    try { await deps.triggerRestart(sessionId, { reason: 'session-grant' }); } catch { /* 撤销已生效,重启失败不挡响应 */ }
    return removed;
  }
  /** 全部会话级授权(GET /grants 的 sessionGrants 形状)。 */
  function listAllSessionGrants() {
    const out = [];
    for (const entry of sessionGrants.values()) {
      if (!entry || !entry.items || !entry.items.size) continue;
      out.push({
        sessionId: entry.sessionId,
        sessionTitle: resolveTitle(entry.sessionId),
        items: [...entry.items.values()].map((it) => ({ itemId: it.itemId, kind: it.kind, id: it.id, name: it.name })),
      });
    }
    return out;
  }
  function clearSessionGrants(sessionId) {
    const sidKey = normalizeCuSessionKey(sessionId);
    if (sidKey) sessionGrants.delete(sidKey);
  }
  function clearAllSessionGrants() { sessionGrants.clear(); }
  /** 给 T4 setSessionGrantsProvider 的摘要(该会话的「只这个会话」授权)。 */
  function getSessionGrantSummary(sessionId) {
    const map = mapForSession(sessionId);
    const apps = [];
    let clipboard = false;
    let browserProfile = false;
    if (map) {
      for (const it of map.values()) {
        if (it.kind === 'app') apps.push({ id: it.id, name: it.name });
        else if (it.kind === 'clipboard') clipboard = true;
        else if (it.kind === 'browserProfile') browserProfile = true;
      }
    }
    return { apps, clipboard, browserProfile };
  }

  const readGrantsSafe = () => {
    try { const g = deps.readGrants(); return g && typeof g === 'object' ? g : {}; } catch { return {}; }
  };
  const readEnabled = () => {
    try { return deps.readState()?.enabled === true; } catch { return false; }
  };
  const sameApp = (a, b) => {
    const na = normalizeAppId(a, deps.platform);
    return na !== '' && na === normalizeAppId(b, deps.platform);
  };
  const alwaysAppEntry = (grants, id) => {
    const apps = grants && grants.apps && typeof grants.apps === 'object' ? grants.apps : {};
    if (Object.prototype.hasOwnProperty.call(apps, id)) return apps[id] || null;
    for (const [k, v] of Object.entries(apps)) if (sameApp(k, id)) return v || null;
    return null;
  };
  const sessionAppItem = (sessionId, id) => {
    const map = mapForSession(sessionId);
    if (!map) return null;
    for (const it of map.values()) if (it.kind === 'app' && sameApp(it.id, id)) return it;
    return null;
  };
  /** 该会话当前生效授权(以后都允许 ∪ 只这个会话,不含禁止项)+ screenScope/foreground。 */
  function getEffectiveGrants(sessionId) {
    const raw = readGrantsSafe();
    let eff;
    try { eff = effectiveGrants(raw, deps.platform); } catch { eff = raw; }
    const apps = [];
    const seen = new Map();
    const addApp = (id, name, scope) => {
      if (!id || forbiddenAppReason(id, deps.platform)) return;
      const key = normalizeAppId(id, deps.platform);
      if (seen.has(key)) return;
      seen.set(key, true);
      apps.push({ kind: 'app', id, name: name || id, scope });
    };
    for (const [id, entry] of Object.entries(eff.apps || {})) addApp(id, entry && entry.name, 'always');
    const map = mapForSession(sessionId);
    if (map) for (const it of map.values()) if (it.kind === 'app') addApp(it.id, it.name, 'session');
    const sessionClipboard = Boolean(map && [...map.values()].some((it) => it.kind === 'clipboard'));
    const sessionBrowser = Boolean(map && [...map.values()].some((it) => it.kind === 'browserProfile'));
    let fg = { granted: false, expiresAt: null };
    try { fg = effectiveForeground(eff, deps.now()); } catch { fg = { granted: false, expiresAt: null }; }
    const disableBrowserTools = Boolean(eff.disableBrowserTools && eff.disableBrowserTools.granted === true);
    return {
      apps,
      allApps: Boolean(eff.allApps && eff.allApps.granted === true),
      clipboard: Boolean(eff.clipboard && eff.clipboard.granted === true) || sessionClipboard,
      browserProfile: disableBrowserTools
        ? false
        : (Boolean(eff.browserProfile && eff.browserProfile.granted === true) || sessionBrowser),
      disableBrowserTools,
      screenScope: Boolean(eff.screenScope && eff.screenScope.granted === true),
      foreground: { granted: fg.granted === true, expiresAt: fg.granted === true ? fg.expiresAt : null },
    };
  }
  const pendingPayload = (req) => ({
    id: req.id,
    sessionId: req.sessionId,
    sessionTitle: req.sessionTitle,
    reason: sanitizeDisplayText(req.reason, 500),
    items: req.cardItems.map((it) => ({
      ...it,
      name: sanitizeDisplayText(it.name, 200),
      id: sanitizeDisplayText(it.id, 200),
      forbidden: it.forbidden ? { ...it.forbidden } : null,
    })),
    expiresAt: null,
  });
  function listPending(sessionId = '') {
    const list = [...activeRequests.values()].filter((r) => r.state === 'active' && !r.settled);
    const sidKey = normalizeCuSessionKey(sessionId);
    return (sidKey ? list.filter((r) => (r.sidKey || normalizeCuSessionKey(r.sessionId)) === sidKey) : list).map((r) => pendingPayload(r));
  }
  function countPendingForSession(sessionId) {
    const sidKey = normalizeCuSessionKey(sessionId);
    if (!sidKey) return 0;
    let n = 0;
    for (const r of requests.values()) {
      if (!r || r.settled) continue;
      if ((r.sidKey || normalizeCuSessionKey(r.sessionId)) === sidKey) n += 1;
    }
    return n;
  }
  function countAllPending() {
    let n = 0;
    for (const r of requests.values()) {
      if (r && !r.settled) n += 1;
    }
    return n;
  }
  const cooldownFor = (sessionId) => {
    const sidKey = normalizeCuSessionKey(sessionId);
    return sidKey ? (cooldowns.get(sidKey) || null) : null;
  };
  function setCooldown(sessionId, key, nowMs) {
    const sidKey = normalizeCuSessionKey(sessionId);
    if (!sidKey || !key) return;
    let m = cooldowns.get(sidKey);
    if (!m) { m = new Map(); cooldowns.set(sidKey, m); }
    m.set(key, nowMs + ACCESS_COOLDOWN_MS);
  }
  function isCooling(sessionId, key, nowMs) {
    const sidKey = normalizeCuSessionKey(sessionId);
    const m = cooldownFor(sessionId);
    if (!sidKey || !m || !key) return false;
    for (const [k, until] of [...m.entries()]) {
      if (until <= nowMs) { m.delete(k); continue; }
      if (k === key) return true;
    }
    if (!m.size) cooldowns.delete(sidKey);
    return false;
  }
  const clearCooldown = (sessionId) => {
    const sidKey = normalizeCuSessionKey(sessionId);
    if (sidKey) cooldowns.delete(sidKey);
  };

  function validateRequestBody(body) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    let apps = [];
    if (b.apps !== undefined) {
      if (!Array.isArray(b.apps) || b.apps.length > 200 || b.apps.some((a) => typeof a !== 'string')) {
        throw new CuAccessError(400, 'CU_INVALID_ARGUMENT', ACCESS_ERRORS.NO_ITEMS);
      }
      apps = [...new Set(b.apps.map((s) => s.trim()).filter(Boolean))];
    }
    const clipboard = b.clipboard === true;
    const browserProfile = b.browserProfile === true;
    if (!apps.length && !clipboard && !browserProfile) {
      throw new CuAccessError(400, 'CU_INVALID_ARGUMENT', ACCESS_ERRORS.NO_ITEMS);
    }
    const reason = b.reason;
    const chars = typeof reason === 'string' ? Array.from(reason).length : -1;
    if (typeof reason !== 'string' || !reason.trim() || chars < 1 || chars > 500) {
      throw new CuAccessError(400, 'CU_INVALID_ARGUMENT', ACCESS_ERRORS.BAD_REASON);
    }
    return { apps, clipboard, browserProfile, reason };
  }

  function resolveRequestApps(appsInput, installedApps) {
    const resolved = [];
    const notFound = [];
    for (const input of appsInput) {
      if (deps.platform === 'win32') {
        const r = resolveWindowsAppInput(input, installedApps, { fileExists: deps.fileExists, realpath: deps.realpath });
        if (!r.matches.length) notFound.push({ input, ambiguous: false, candidates: [] });
        else if (r.matches.length > 1) notFound.push({ input, ambiguous: true, candidates: r.matches });
        else resolved.push(r.matches[0]);
      } else {
        const r = resolveMacAppInput(input, installedApps);
        if (!r.matches.length) notFound.push({ input, ambiguous: false, candidates: [] });
        else if (r.matches.length > 1) notFound.push({ input, ambiguous: true, candidates: r.matches });
        else resolved.push(r.matches[0]);
      }
    }
    const seen = new Set();
    const unique = [];
    for (const app of resolved) {
      const key = normalizeAppId(app.id, deps.platform);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const cleanName = sanitizeDisplayText(typeof app.name === 'string' ? app.name : '', 200);
      unique.push(cleanName === app.name ? app : { ...app, name: cleanName });
    }
    return { resolved: unique, notFound };
  }

  function analyzeRequest(sessionId, body, installedApps) {
    const input = validateRequestBody(body);
    const grants = readGrantsSafe();
    const map = mapForSession(sessionId);
    const { resolved, notFound } = resolveRequestApps(input.apps, installedApps);
    const installedKeySet = new Set();
    for (const entry of Array.isArray(installedApps) ? installedApps : []) {
      if (!entry || typeof entry !== 'object') continue;
      const eid = typeof entry.id === 'string' ? entry.id : (typeof entry.bundleId === 'string' ? entry.bundleId : '');
      const k = normalizeAppId(eid, deps.platform);
      if (k) installedKeySet.add(k);
    }
    const pendingItems = [];
    const forbiddenItems = [];
    const alreadyItems = [];
    const cardItems = [];
    const orderKeys = [];
    for (const app of resolved) {
      const key = `app:${app.id}`;
      orderKeys.push(key);
      const forb = forbiddenAppReason(app.id, deps.platform);
      if (forb) {
        forbiddenItems.push({ kind: 'app', id: app.id, name: app.name, forbidden: forb });
        cardItems.push({ kind: 'app', id: app.id, name: app.name, forbidden: { category: forb.category, label: forb.label } });
        continue;
      }
      const always = alwaysAppEntry(grants, app.id);
      if (always) { alreadyItems.push({ kind: 'app', id: app.id, name: always.name || app.name, scope: 'always' }); continue; }
      const sessIt = sessionAppItem(sessionId, app.id);
      if (sessIt) { alreadyItems.push({ kind: 'app', id: app.id, name: sessIt.name || app.name, scope: 'session' }); continue; }
      // 仅当目标应用确实落在当前已安装扫描清单中(运行时 manifest 已覆盖)时才短路;
      // 清单外的绿色便携软件完整路径继续走正常授权写入 grants.apps 并重启运行时,避免死锁。
      if (grants.allApps && grants.allApps.granted === true && installedKeySet.has(normalizeAppId(app.id, deps.platform))) {
        alreadyItems.push({ kind: 'app', id: app.id, name: app.name, scope: 'always' });
        continue;
      }
      pendingItems.push({ kind: 'app', id: app.id, name: app.name });
      cardItems.push({ kind: 'app', id: app.id, name: app.name, forbidden: null });
    }
    if (input.clipboard) {
      orderKeys.push(`clipboard:${CLIPBOARD_ITEM.id}`);
      const always = Boolean(grants.clipboard && grants.clipboard.granted === true);
      const sess = Boolean(map && [...map.values()].some((it) => it.kind === 'clipboard'));
      if (always) alreadyItems.push({ ...CLIPBOARD_ITEM, scope: 'always' });
      else if (sess) alreadyItems.push({ ...CLIPBOARD_ITEM, scope: 'session' });
      else {
        pendingItems.push({ ...CLIPBOARD_ITEM });
        cardItems.push({ ...CLIPBOARD_ITEM, forbidden: null });
      }
    }
    const browserDisabledEntries = [];
    if (input.browserProfile) {
      orderKeys.push(`browserProfile:${BROWSER_ITEM.id}`);
      if (grants.disableBrowserTools && grants.disableBrowserTools.granted === true) {
        browserDisabledEntries.push({
          denied: { kind: 'browserProfile', id: BROWSER_ITEM.id, name: BROWSER_ITEM.name, reason: 'disabled' },
          text: '用户已开启「禁用内置浏览器工具」，当前无法申请使用已登录的浏览器。',
        });
      } else {
        const always = Boolean(grants.browserProfile && grants.browserProfile.granted === true);
        const sess = Boolean(map && [...map.values()].some((it) => it.kind === 'browserProfile'));
        if (always) alreadyItems.push({ ...BROWSER_ITEM, scope: 'always' });
        else if (sess) alreadyItems.push({ ...BROWSER_ITEM, scope: 'session' });
        else {
          pendingItems.push({ ...BROWSER_ITEM });
          cardItems.push({ ...BROWSER_ITEM, forbidden: null });
        }
      }
    }
    const notFoundEntries = notFound.map((nf) => {
      const text = nf.ambiguous
        ? `找到多个名为「${nf.input}」的应用，请改用 bundle id（macOS）或可执行文件完整路径（Windows）指定：${formatAppCandidates(nf.candidates)}。`
        : `找不到名为「${nf.input}」的应用。请改用 bundle id（macOS）或可执行文件完整路径（Windows）重新申请。`;
      return { denied: { kind: 'app', id: nf.input, name: nf.input, reason: 'not_found' }, text, ambiguous: nf.ambiguous };
    });
    const forbiddenEntries = forbiddenItems.map((it) => ({
      denied: { kind: 'app', id: it.id, name: it.name, reason: 'forbidden' },
      text: `${it.name} 属于禁止操控的类别（${it.forbidden.label}），无法申请。`,
    }));
    return {
      sessionId, reason: sanitizeDisplayText(input.reason, 500), pendingItems, forbiddenItems, alreadyItems, cardItems,
      orderKeys, notFoundEntries, forbiddenEntries, browserDisabledEntries,
      cardKey: cardItems.length ? cardItems.map(itemKey).sort().join('|') : '',
    };
  }

  function orderedItems(items, orderKeys) {
    const idx = new Map((Array.isArray(orderKeys) ? orderKeys : []).map((k, i) => [k, i]));
    return items.map((it, i) => ({ it, i })).sort((a, b) => {
      const ia = idx.has(itemKey(a.it)) ? idx.get(itemKey(a.it)) : 1e9;
      const ib = idx.has(itemKey(b.it)) ? idx.get(itemKey(b.it)) : 1e9;
      return ia - ib || a.i - b.i;
    }).map((x) => x.it);
  }
  const namesOf = (items) => (Array.isArray(items) ? items : []).map((it) => it.name).join('、');
  const alreadyLine = (items) => `这些项目已获准，无需申请：${namesOf(items)}。`;
  const formatRestartReason = (e) => String(e?.reason || e?.message || e || '未知原因')
    .replace(/^电脑操控运行时启动失败：/, '').replace(/。$/, '');

  function buildImmediateResult(analysis, { extraDenied = [], extraTexts = [] } = {}) {
    const granted = orderedItems(analysis.alreadyItems, analysis.orderKeys)
      .map(({ kind, id, name, scope }) => ({ kind, id, name, scope }));
    const denied = orderedItems([
      ...analysis.forbiddenEntries.map((e) => e.denied),
      ...analysis.notFoundEntries.map((e) => e.denied),
      ...analysis.browserDisabledEntries.map((e) => e.denied),
      ...extraDenied,
    ], analysis.orderKeys).map(({ kind, id, name, reason }) => ({ kind, id, name, reason }));
    const segs = [];
    for (const e of analysis.forbiddenEntries) segs.push(e.text);
    for (const e of analysis.notFoundEntries.filter((x) => !x.ambiguous)) segs.push(e.text);
    for (const e of analysis.notFoundEntries.filter((x) => x.ambiguous)) segs.push(e.text);
    for (const e of analysis.browserDisabledEntries) segs.push(e.text);
    for (const t of extraTexts) if (t) segs.push(t);
    if (analysis.alreadyItems.length) segs.push(alreadyLine(analysis.alreadyItems));
    return { ok: true, granted, denied, text: segs.join('\n') };
  }

  function modeDenial(mode, sessionId) {
    if (mode === 'dontAsk') {
      let view = null;
      try { view = getEffectiveGrants(sessionId); } catch { view = null; }
      const list = [];
      if (view) {
        if (view.allApps) list.push('全部普通桌面应用');
        for (const a of view.apps || []) list.push(a.name || a.id);
        if (view.clipboard) list.push(CLIPBOARD_ITEM.name);
        if (view.browserProfile) list.push(BROWSER_ITEM.name);
      }
      return `当前为「不打扰」模式，不能申请新的授权。已获准的项目：${list.length ? list.join('、') : '无'}。如需操控其他应用，请告诉用户切换权限模式后再试。`;
    }
    if (mode === 'plan') return '当前为「规划」模式，不能申请新的授权。请在规划中写明需要操控的应用。';
    return null;
  }

  function buildImmediateCancelled(analysis) {
    const granted = orderedItems(analysis.alreadyItems, analysis.orderKeys)
      .map(({ kind, id, name, scope }) => ({ kind, id, name, scope }));
    const deniedPending = analysis.pendingItems.map((p) => ({ kind: p.kind, id: p.id, name: p.name, reason: 'cancelled' }));
    const denied = orderedItems([
      ...analysis.forbiddenEntries.map((e) => e.denied),
      ...analysis.notFoundEntries.map((e) => e.denied),
      ...(analysis.browserDisabledEntries || []).map((e) => e.denied),
      ...deniedPending,
    ], analysis.orderKeys).map(({ kind, id, name, reason }) => ({ kind, id, name, reason }));
    if (
      !analysis.forbiddenEntries.length
      && !analysis.notFoundEntries.length
      && !(analysis.browserDisabledEntries && analysis.browserDisabledEntries.length)
      && !analysis.alreadyItems.length
    ) {
      return { ok: true, granted, denied, text: '本次申请已取消。' };
    }
    const segs = [];
    for (const e of analysis.forbiddenEntries) segs.push(e.text);
    for (const e of analysis.notFoundEntries.filter((x) => !x.ambiguous)) segs.push(e.text);
    for (const e of analysis.notFoundEntries.filter((x) => x.ambiguous)) segs.push(e.text);
    for (const e of (analysis.browserDisabledEntries || [])) segs.push(e.text);
    segs.push('本次申请已取消。');
    if (analysis.alreadyItems.length) segs.push(alreadyLine(analysis.alreadyItems));
    return { ok: true, granted, denied, text: segs.join('\n') };
  }

  function buildCardResult(req, outcome, extra = {}) {
    const pending = req.pendingItems;
    const grantedNew = (outcome === 'session' || outcome === 'always')
      ? pending.map((p) => ({ kind: p.kind, id: p.id, name: p.name, scope: outcome })) : [];
    const granted = orderedItems([...req.alreadyItems, ...grantedNew], req.orderKeys)
      .map(({ kind, id, name, scope }) => ({ kind, id, name, scope }));
    let deniedPending = [];
    let pendingText = '';
    if (outcome === 'deny') {
      deniedPending = pending.map((p) => ({ kind: p.kind, id: p.id, name: p.name, reason: 'user' }));
      pendingText = `用户拒绝了：${namesOf(pending)}。不要再次申请这些项目，也不要换用其他工具绕过；请告诉用户你需要什么，或改用不需要这些项目的做法。`;
    } else if (outcome === 'cancelled') {
      deniedPending = pending.map((p) => ({ kind: p.kind, id: p.id, name: p.name, reason: 'cancelled' }));
      pendingText = '本次申请已取消。';
    }
    const denied = orderedItems([
      ...req.forbiddenEntries.map((e) => e.denied),
      ...req.notFoundEntries.map((e) => e.denied),
      ...(req.browserDisabledEntries || []).map((e) => e.denied),
      ...deniedPending,
    ], req.orderKeys).map(({ kind, id, name, reason }) => ({ kind, id, name, reason }));
    const segs = [];
    if (grantedNew.length) {
      const scopeLabel = outcome === 'session' ? '只这个会话' : '以后都允许';
      segs.push(`已获准：${namesOf(grantedNew)}（范围：${scopeLabel}）。电脑操控运行时已按新授权重启，之前的 snapshot_id 与 element_token 已失效，请先重新读取窗口状态再操作。`);
    }
    if (outcome === 'deny') segs.push(pendingText);
    for (const e of req.forbiddenEntries) segs.push(e.text);
    for (const e of req.notFoundEntries.filter((x) => !x.ambiguous)) segs.push(e.text);
    for (const e of req.notFoundEntries.filter((x) => x.ambiguous)) segs.push(e.text);
    for (const e of (req.browserDisabledEntries || [])) segs.push(e.text);
    if (outcome === 'cancelled') segs.push(pendingText);
    if (req.alreadyItems.length) segs.push(alreadyLine(req.alreadyItems));
    if (extra.restartErr) {
      const failText = `授权已保存，但电脑操控运行时重启失败：${formatRestartReason(extra.restartErr)}。请告诉用户到电脑操控面板点「重新检测」。`;
      return { ok: true, granted, denied, text: failText, isError: true };
    }
    if (outcome === 'cancelled' && !req.forbiddenEntries.length && !req.notFoundEntries.length
      && !(req.browserDisabledEntries && req.browserDisabledEntries.length) && !req.alreadyItems.length) {
      return { ok: true, granted, denied, text: pendingText };
    }
    return { ok: true, granted, denied, text: segs.join('\n') };
  }

  function getQueue(sessionId) {
    const sidKey = normalizeCuSessionKey(sessionId);
    let q = queues.get(sidKey);
    if (!q) { q = { activeId: null, waiting: [] }; queues.set(sidKey, q); }
    return q;
  }
  function activateNext(sessionId) {
    const sidKey = normalizeCuSessionKey(sessionId);
    const q = queues.get(sidKey);
    if (!q || q.activeId) return;
    while (q.waiting.length) {
      const id = q.waiting.shift();
      const req = requests.get(id);
      if (!req || req.state !== 'waiting' || req.settled) continue;
      if (req.signal?.aborted) {
        settleRequest(req, 'cancelled');
        return;
      }
      q.activeId = id;
      req.state = 'active';
      activeRequests.set(id, req);
      try { deps.broadcast({ type: ACCESS_EVENT_REQUEST, payload: pendingPayload(req) }); } catch { /* 广播失败不影响等待 */ }
      return;
    }
    if (!q.activeId && !q.waiting.length) queues.delete(sidKey);
  }
  function settleRequest(req, outcome, opts = {}) {
    if (!req || req.settled) return;
    const { skipActivateNext = false, ...extra } = opts || {};
    req.settled = true;
    if (req.signal && req.abortListener) {
      try { req.signal.removeEventListener('abort', req.abortListener); } catch { /* ignore */ }
      req.abortListener = null;
    }
    activeRequests.delete(req.id);
    const sidKey = req.sidKey || normalizeCuSessionKey(req.sessionId);
    const q = queues.get(sidKey);
    if (q) {
      const wi = q.waiting.indexOf(req.id);
      if (wi >= 0) q.waiting.splice(wi, 1);
      if (q.activeId === req.id) q.activeId = null;
    }
    const result = buildCardResult(req, outcome, extra);
    // r358: 30s 冷却仅用户主动 deny 时触发，cancelled 不触发冷却。
    if (outcome === 'deny') {
      if (req.cardKey) setCooldown(req.sessionId, req.cardKey, deps.now());
    }
    const logSource = [
      ...req.pendingItems,
      ...req.forbiddenItems,
      ...req.notFoundEntries.map((e) => e.denied),
      ...(req.browserDisabledEntries || []).map((e) => e.denied),
    ];
    try { deps.broadcast({ type: ACCESS_EVENT_RESOLVED, payload: { id: req.id, decision: outcome } }); } catch { /* ignore */ }
    logAccess(outcome, req.sessionId, logSource);
    req.state = 'done';
    requests.delete(req.id);
    if (outcome === 'session' || outcome === 'always' || outcome === 'deny') {
      const settledInfo = { id: req.id, sessionId: req.sessionId, decision: outcome };
      if (typeof options.onSettled === 'function') {
        try { options.onSettled(settledInfo); } catch { /* ignore */ }
      }
      notifyCuAccessSettled(settledInfo);
    }
    const resolve = req.resolve;
    req.resolve = null;
    if (typeof resolve === 'function') { try { resolve(result); } catch { /* ignore */ } }
    if (!skipActivateNext) {
      const q2 = queues.get(sidKey);
      if (q2 && !q2.activeId) activateNext(req.sessionId);
    }
    const q3 = queues.get(sidKey);
    if (q3 && !q3.activeId && !q3.waiting.length) queues.delete(sidKey);
  }

  function requireToken(token) {
    const tok = typeof token === 'string' ? token : '';
    let info = null;
    try { info = deps.verifyToken(tok); } catch { info = null; }
    if (info && typeof info.sessionId === 'string' && info.sessionId) return info.sessionId;
    let revoked = false;
    try { revoked = deps.isTokenRevoked(tok) === true; } catch { revoked = false; }
    if (revoked) throw new CuAccessError(409, 'CU_SESSION_GONE', ACCESS_ERRORS.SESSION_GONE);
    throw new CuAccessError(401, 'CU_ACCESS_TOKEN_INVALID', ACCESS_ERRORS.TOKEN_INVALID);
  }

  /** 模型侧 request_access:返回 {ok:true, granted, denied, text, isError?} 或抛 CuAccessError(HTTP 映射)。 */
  async function handleRequest({ token, body, signal } = {}) {
    if (!readEnabled()) throw new CuAccessError(409, 'CU_ACCESS_DISABLED', ACCESS_ERRORS.DISABLED);
    const sessionId = requireToken(token);
    validateRequestBody(body); // 先于枚举应用/读目录,非法参数立即 400
    if (signal?.aborted) {
      return { ok: true, granted: [], denied: [], text: '本次申请已取消。' };
    }
    const sidKey = normalizeCuSessionKey(sessionId);
    const sessionInflight = inflightScansBySession.get(sidKey) || 0;
    if (
      (requests.size + inflightScansGlobal) >= MAX_CU_ACCESS_PENDING_GLOBAL
      || (countPendingForSession(sessionId) + sessionInflight) >= MAX_CU_ACCESS_QUEUE_PER_SESSION
    ) {
      throw new CuAccessError(429, 'CU_ACCESS_QUEUE_FULL', ACCESS_ERRORS.QUEUE_FULL);
    }
    const entryDisableEpoch = disableEpoch;
    const entrySessionEpoch = sessionCancelEpoch.get(sidKey) || 0;
    endedSessionsWithInflight.delete(sidKey);
    inflightScansGlobal += 1;
    inflightScansBySession.set(sidKey, sessionInflight + 1);
    let waitPromise = null;
    try {
      let installed = [];
      try { installed = await deps.listInstalledApps(); } catch { installed = []; }
      let mode = 'default';
      try {
        const rawMode = deps.getSessionMode(sessionId);
        mode = rawMode && typeof rawMode.then === 'function' ? await rawMode : rawMode;
      } catch { mode = 'default'; }

      // ── 以下至同步入队结束严格纯同步、零 await ──
      const analysis = analyzeRequest(sessionId, body, Array.isArray(installed) ? installed : []);
      // ① 复检 signal?.aborted
      if (signal?.aborted) {
        return buildImmediateCancelled(analysis);
      }
      // ② 复检 !readEnabled() → 409 CU_ACCESS_DISABLED
      if (!readEnabled()) {
        throw new CuAccessError(409, 'CU_ACCESS_DISABLED', ACCESS_ERRORS.DISABLED);
      }
      // ③ 复检双世代号变化（扫描窗口内被停用或单会话取消）→ 返回取消，不入队不广播
      if (disableEpoch !== entryDisableEpoch || (sessionCancelEpoch.get(sidKey) || 0) !== entrySessionEpoch) {
        return buildImmediateCancelled(analysis);
      }
      // ④ 复检 requireToken(token) → 吊销则 409 CU_SESSION_GONE
      requireToken(token);

      if (!analysis.pendingItems.length) {
        const refused = [
          ...analysis.forbiddenItems,
          ...analysis.notFoundEntries.map((e) => e.denied),
          ...analysis.browserDisabledEntries.map((e) => e.denied),
        ];
        if (refused.length) logAccess('deny', sessionId, refused);
        return buildImmediateResult(analysis);
      }
      const modeText = modeDenial(mode, sessionId);
      if (modeText) {
        const extraDenied = analysis.pendingItems.map((p) => ({ kind: p.kind, id: p.id, name: p.name, reason: 'mode' }));
        logAccess('deny', sessionId, [
          ...analysis.pendingItems,
          ...analysis.forbiddenItems,
          ...analysis.notFoundEntries.map((e) => e.denied),
          ...analysis.browserDisabledEntries.map((e) => e.denied),
        ]);
        return buildImmediateResult(analysis, { extraDenied, extraTexts: [modeText] });
      }
      const nowMs = deps.now();
      if (analysis.cardKey && isCooling(sessionId, analysis.cardKey, nowMs)) {
        const extraDenied = analysis.pendingItems.map((p) => ({ kind: p.kind, id: p.id, name: p.name, reason: 'user' }));
        logAccess('deny', sessionId, [
          ...analysis.pendingItems,
          ...analysis.forbiddenItems,
          ...analysis.notFoundEntries.map((e) => e.denied),
          ...analysis.browserDisabledEntries.map((e) => e.denied),
        ]);
        return buildImmediateResult(analysis, { extraDenied, extraTexts: ['刚刚已拒绝过相同申请，请勿在 30 秒内重复申请。'] });
      }
      // 最终容量复检（同步临界区，基于当前 requests 计数）
      if (
        requests.size >= MAX_CU_ACCESS_PENDING_GLOBAL
        || countPendingForSession(sessionId) >= MAX_CU_ACCESS_QUEUE_PER_SESSION
      ) {
        throw new CuAccessError(429, 'CU_ACCESS_QUEUE_FULL', ACCESS_ERRORS.QUEUE_FULL);
      }
      const q = getQueue(sessionId);
      const id = deps.generateId();
      const req = {
        id,
        sessionId,
        sidKey,
        sessionTitle: resolveTitle(sessionId),
        reason: analysis.reason,
        enqueuedAtMs: nowMs,
        entryDisableEpoch,
        entrySessionEpoch,
        signal: signal || null,
        abortListener: null,
        isTokenStillValid: () => {
          try {
            const info = deps.verifyToken(typeof token === 'string' ? token : '');
            return Boolean(info && typeof info.sessionId === 'string' && info.sessionId);
          } catch { return false; }
        },
        pendingItems: analysis.pendingItems,
        forbiddenItems: analysis.forbiddenItems,
        alreadyItems: analysis.alreadyItems,
        cardItems: analysis.cardItems,
        orderKeys: analysis.orderKeys,
        notFoundEntries: analysis.notFoundEntries,
        forbiddenEntries: analysis.forbiddenEntries,
        browserDisabledEntries: analysis.browserDisabledEntries,
        cardKey: analysis.cardKey,
        state: 'waiting',
        settled: false,
        resolve: null,
      };
      waitPromise = new Promise((resolve) => { req.resolve = resolve; });
      requests.set(id, req);
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => {
          const cur = requests.get(id);
          if (!cur || cur.settled) return;
          settleRequest(cur, 'cancelled');
        };
        req.abortListener = onAbort;
        try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ }
      }
      if (!q.activeId) {
        q.activeId = id;
        req.state = 'active';
        activeRequests.set(id, req);
        try { deps.broadcast({ type: ACCESS_EVENT_REQUEST, payload: pendingPayload(req) }); } catch { /* 页面断线由 pending 补拉兜底 */ }
      } else {
        q.waiting.push(id);
      }
      if (signal?.aborted && !req.settled) {
        settleRequest(req, 'cancelled');
      }
    } finally {
      inflightScansGlobal = Math.max(0, inflightScansGlobal - 1);
      const curInflight = (inflightScansBySession.get(sidKey) || 1) - 1;
      if (curInflight <= 0) {
        inflightScansBySession.delete(sidKey);
        if (endedSessionsWithInflight.delete(sidKey)) {
          sessionCancelEpoch.delete(sidKey);
        }
      } else {
        inflightScansBySession.set(sidKey, curInflight);
      }
    }
    return waitPromise;
  }

  /** 模型侧 list_granted 的内部读接口:校验与 request 同口径,返回该会话生效授权。 */
  async function handleListGrants({ token } = {}) {
    if (!readEnabled()) throw new CuAccessError(409, 'CU_ACCESS_DISABLED', ACCESS_ERRORS.DISABLED);
    const sessionId = requireToken(token);
    return getEffectiveGrants(sessionId);
  }

  /** 页面作答:decision ∈ session|always|deny;session/always 需面板凭证。批准时等重启完成再返回。 */
  async function respond(id, decision, { grantToken } = {}) {
    if (decision !== 'session' && decision !== 'always' && decision !== 'deny') {
      throw new CuAccessError(400, 'CU_INVALID_ARGUMENT', ACCESS_ERRORS.BAD_DECISION);
    }
    if (!readEnabled()) throw new CuAccessError(409, 'CU_ACCESS_DISABLED', ACCESS_ERRORS.DISABLED);
    const req = activeRequests.get(typeof id === 'string' ? id : '');
    if (!req || req.state !== 'active' || req.settled) {
      throw new CuAccessError(404, 'CU_ACCESS_NOT_FOUND', ACCESS_ERRORS.NOT_FOUND);
    }
    if (decision !== 'deny') {
      let ok = false;
      try { ok = deps.grantTokenMatches(typeof grantToken === 'string' ? grantToken : '') === true; } catch { ok = false; }
      if (!ok) throw new CuAccessError(403, 'CU_GRANT_FORBIDDEN', GRANT_FORBIDDEN_MESSAGE);
    }
    if (decision === 'deny') {
      settleRequest(req, 'deny');
      return { ok: true };
    }
    // r358: 进入 resolving 时保留 activeRequests 占位；写盘失败时执行五重复检。
    const restoreActive = () => {
      // ① 已结算直接退出
      if (req.settled) return;
      const sidKey = req.sidKey || normalizeCuSessionKey(req.sessionId);
      // ② 停用或双世代变化（批量取消/停用）→ skipActivateNext: true，不误弹队头
      if (
        !readEnabled()
        || disableEpoch !== req.entryDisableEpoch
        || (sessionCancelEpoch.get(sidKey) || 0) !== req.entrySessionEpoch
      ) {
        settleRequest(req, 'cancelled', { skipActivateNext: true });
        return;
      }
      // ③ 单卡 signal 已中止或会话令牌已吊销 → 取消当前卡并激活队头下一条
      if (req.signal?.aborted || (typeof req.isTokenStillValid === 'function' && !req.isTokenStillValid())) {
        settleRequest(req, 'cancelled');
        return;
      }
      req.state = 'active';
      activeRequests.set(req.id, req);
    };
    req.state = 'resolving';
    // 批准前实时复核 disableBrowserTools:防止挂起确认卡期间用户已开启禁用开关,仍将 browserProfile 写入会话或磁盘授权。
    const latestGrants = readGrantsSafe();
    const browserDisabledNow = Boolean(latestGrants.disableBrowserTools && latestGrants.disableBrowserTools.granted === true);
    const approvedItems = browserDisabledNow
      ? req.pendingItems.filter((p) => p.kind !== 'browserProfile')
      : req.pendingItems;
    const blockedBrowserItems = browserDisabledNow
      ? req.pendingItems.filter((p) => p.kind === 'browserProfile')
      : [];
    try {
      if (approvedItems.length > 0) {
        if (decision === 'session') {
          addSessionGrant(req.sessionId, approvedItems.map((p) => ({ kind: p.kind, id: p.id, name: p.name })));
        } else {
          const next = {
            ...latestGrants,
            apps: { ...(latestGrants.apps || {}) },
            clipboard: { ...(latestGrants.clipboard || {}) },
            browserProfile: { ...(latestGrants.browserProfile || {}) },
          };
          const nowIso = new Date(deps.now()).toISOString();
          for (const p of approvedItems) {
            if (p.kind === 'app') next.apps[p.id] = { name: p.name, grantedAt: nowIso };
            else if (p.kind === 'clipboard') next.clipboard = { granted: true, grantedAt: nowIso };
            else if (p.kind === 'browserProfile') next.browserProfile = { granted: true, grantedAt: nowIso };
          }
          deps.writeGrants(next);
        }
      }
    } catch {
      restoreActive();
      throw new CuAccessError(500, 'CU_WRITE_FAILED', '写授权文件失败。');
    }
    if (blockedBrowserItems.length > 0) {
      req.pendingItems = approvedItems;
      req.browserDisabledEntries = [
        ...(req.browserDisabledEntries || []),
        ...blockedBrowserItems.map((p) => ({
          denied: { kind: p.kind, id: p.id, name: p.name, reason: 'disabled' },
          text: '内置浏览器工具已被禁用，无法授予已登录浏览器权限。',
        })),
      ];
    }
    let restartErr = null;
    if (approvedItems.length > 0) {
      try {
        if (decision === 'session') await deps.triggerRestart(req.sessionId, { reason: 'session-grant' });
        else await deps.restartAll({ reason: 'grant' });
      } catch (e) { restartErr = e; }
    }
    if (req.settled) {
      throw new CuAccessError(404, 'CU_ACCESS_NOT_FOUND', ACCESS_ERRORS.NOT_FOUND);
    }
    req.state = 'active';
    settleRequest(req, decision, { restartErr });
    return { ok: true };
  }

  function cancelRequestsForSession(sessionId, opts = {}) {
    const sidKey = normalizeCuSessionKey(sessionId);
    if (!sidKey) return;
    sessionCancelEpoch.set(sidKey, ++nextEpoch);
    queues.delete(sidKey);
    const list = [...requests.values()].filter((r) => !r.settled && (r.sidKey || normalizeCuSessionKey(r.sessionId)) === sidKey);
    for (const req of list) settleRequest(req, 'cancelled', { skipActivateNext: true });
    if (opts.clearGrants) clearSessionGrants(sessionId);
    if (opts.clearCooldown) clearCooldown(sessionId);
    if (opts.clearGrants) titleCache.delete(sidKey);
  }
  function cancelAllAccessRequests() {
    disableEpoch = ++nextEpoch;
    queues.clear();
    sessionCancelEpoch.clear();
    endedSessionsWithInflight.clear();
    const list = [...requests.values()].filter((r) => !r.settled);
    for (const req of list) settleRequest(req, 'cancelled', { skipActivateNext: true });
    activeRequests.clear();
    requests.clear();
  }
  function onComputerUseDisabled() {
    cancelAllAccessRequests();
    clearAllSessionGrants();
    cooldowns.clear();
    titleCache.clear();
  }
  function handleSessionEnded(sessionId) {
    const sidKey = normalizeCuSessionKey(sessionId);
    cancelRequestsForSession(sessionId, { clearGrants: true, clearCooldown: true });
    if (sidKey) {
      if ((inflightScansBySession.get(sidKey) || 0) === 0) {
        sessionCancelEpoch.delete(sidKey);
      } else {
        endedSessionsWithInflight.add(sidKey);
      }
    }
  }
  function handleTurnStopped(sessionId) {
    cancelRequestsForSession(sessionId);
  }

  return {
    handleRequest, handleListGrants, respond, listPending, countPendingForSession, countAllPending, getEffectiveGrants,
    addSessionGrant, listSessionGrants, revokeSessionGrant, revokeSessionGrantAndRestart,
    listAllSessionGrants, clearSessionGrants, clearAllSessionGrants, getSessionGrantSummary,
    cancelRequestsForSession, cancelAllAccessRequests, onComputerUseDisabled,
    handleSessionEnded, handleTurnStopped,
  };
}

// ── 默认单例与运行时装配(路由/启动时经 configureCuAccessRuntime 注入会话与运行时)──
let runtimeDeps = {};
let singleton = null;

function buildDefaultService() {
  return createCuAccessService({
    verifyToken: (token) => (typeof runtimeDeps.verifyToken === 'function' ? runtimeDeps.verifyToken(token) : null),
    isTokenRevoked: (token) => (typeof runtimeDeps.isTokenRevoked === 'function' ? runtimeDeps.isTokenRevoked(token) === true : false),
    triggerRestart: (sessionId, opts) => (typeof runtimeDeps.triggerRestart === 'function'
      ? runtimeDeps.triggerRestart(sessionId, opts) : Promise.resolve({ restarted: false })),
    restartAll: (opts) => (typeof runtimeDeps.restartAll === 'function'
      ? runtimeDeps.restartAll(opts) : Promise.resolve({ ok: true, restarted: 0 })),
    getSessionMode: (sessionId) => (typeof runtimeDeps.getSessionMode === 'function' ? runtimeDeps.getSessionMode(sessionId) : 'default'),
    grantTokenMatches: (token) => (typeof runtimeDeps.grantTokenMatches === 'function'
      ? runtimeDeps.grantTokenMatches(token) === true : grantTokenMatches(token)),
  });
}

/** 注入会话/运行时依赖(路由模块加载时调一次);可多次调用合并。 */
export function configureCuAccessRuntime(next = {}) {
  runtimeDeps = { ...runtimeDeps, ...(next && typeof next === 'object' ? next : {}) };
  if (!singleton) singleton = buildDefaultService();
}

/** 模块级单例(T6 路由、启动钩子共用同一份会话级授权与未决申请)。 */
export function getCuAccessService() {
  if (!singleton) singleton = buildDefaultService();
  return singleton;
}

/** 仅供单测替换默认单例。 */
export function setCuAccessServiceForTests(service) {
  singleton = service || null;
}

export const addSessionGrant = (sessionId, item) => getCuAccessService().addSessionGrant(sessionId, item);
export const listSessionGrants = (sessionId) => getCuAccessService().listSessionGrants(sessionId);
export const revokeSessionGrant = (sessionId, itemId) => getCuAccessService().revokeSessionGrant(sessionId, itemId);
export const revokeSessionGrantAndRestart = (sessionId, itemId) => getCuAccessService().revokeSessionGrantAndRestart(sessionId, itemId);
export const listAllSessionGrants = () => getCuAccessService().listAllSessionGrants();
export const clearAllSessionGrants = () => getCuAccessService().clearAllSessionGrants();
export const clearSessionGrants = (sessionId) => getCuAccessService().clearSessionGrants(sessionId);
export const getSessionGrantSummary = (sessionId) => getCuAccessService().getSessionGrantSummary(sessionId);
export const getEffectiveAccessGrants = (sessionId) => getCuAccessService().getEffectiveGrants(sessionId);
export const listPendingAccessRequests = () => getCuAccessService().listPending();
// 模块级 cancelAllAccessRequests 按卸载语义做完整停用收尾(未决卡 cancelled + 清空会话级授权与冷却);
// 只要取消未决申请时用单例的 cancelAllAccessRequests()。
export const cancelAllAccessRequests = () => getCuAccessService().onComputerUseDisabled();
export const cancelRequestsForSession = (sessionId, opts) => getCuAccessService().cancelRequestsForSession(sessionId, opts);
export const onComputerUseDisabled = () => getCuAccessService().onComputerUseDisabled();
export const handleSessionEnded = (sessionId) => getCuAccessService().handleSessionEnded(sessionId);
export const handleTurnStopped = (sessionId) => getCuAccessService().handleTurnStopped(sessionId);

// r358: 零惰性初始化查询/停服/删会话兜底接口（!singleton 时零副作用直返，绝不拉起默认单例）。
export function pendingCuAccessCount(sessionId) {
  if (!singleton) return 0;
  return singleton.countPendingForSession(sessionId);
}
export function shutdownCuAccessSync() {
  if (!singleton) return 0;
  const count = singleton.countAllPending();
  singleton.onComputerUseDisabled();
  return count;
}
export function cleanupCuAccessForSession(sessionId) {
  if (!singleton) return;
  singleton.handleSessionEnded(sessionId);
}
export function cancelCuAccessForTurn(sessionId) {
  if (!singleton) return;
  singleton.handleTurnStopped(sessionId);
}
