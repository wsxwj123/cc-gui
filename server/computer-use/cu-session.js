// r250 T4 —— 命令行会话的电脑操控注入:冷启前准备运行时、按会话注入两个 stdio MCP、工具允许/禁用名单、
// --text-only、重连客户端登记与访问令牌登记。
//
// 与 chat.js 的衔接全走运行时钩子(prepareProcess / sessionOptions / processStarted / processEnded),chat.js 不认识
// 电脑操控。本模块不写 ~/.claude.json、不调 claude mcp 命令;状态与 v2 授权读 cu-grants.js,工具名单取
// cu-tool-policy.js 单一来源。令牌只放内存,进程结束 / 会话结束 / 卸载时吊销。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSessionRuntimeHooks } from '../routes/chat.js';
import { CuRuntimeManager } from './cu-runtime.js';
import { resolveDriver, buildMcpEnv } from './cu-driver.js';
import { readState, readGrants, disableBrowserToolsGranted, RUNTIME_DIR } from './cu-grants.js';
import { MCP_SERVER_NAME, ACCESS_MCP_SERVER_NAME, allowedToolsFor, disallowedToolsFor } from './cu-tool-policy.js';
import { lookupVisionCapability } from '../utils/vision-capability.js';

export { MCP_SERVER_NAME, ACCESS_MCP_SERVER_NAME };
export const ACCESS_URL_ENV = 'CCGUI_CU_ACCESS_URL';
export const ACCESS_TOKEN_ENV = 'CCGUI_CU_ACCESS_TOKEN';
const DEFAULT_PORT = 6677;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const ACCESS_SERVER_PATH = join(MODULE_DIR, 'access-server.js');

// ── 访问令牌登记(只放内存)─────────────────────────────────────────────────
const tokenByDigest = new Map(); // digestHex → { sessionId, digest }
const digestsBySession = new Map(); // sessionId → Set<digestHex>
const tokenDigest = (t) => createHash('sha256').update(t).digest();
// r250 T5:已吊销令牌摘要(有界,只用于把"吊销"与"从未签发/乱填"区分成 CU_SESSION_GONE / CU_ACCESS_TOKEN_INVALID)。
const revokedDigests = new Map(); // digestHex → true
const MAX_REVOKED_DIGESTS = 4096;
function rememberRevokedDigest(key) {
  if (!key) return;
  if (revokedDigests.has(key)) revokedDigests.delete(key);
  revokedDigests.set(key, true);
  while (revokedDigests.size > MAX_REVOKED_DIGESTS) revokedDigests.delete(revokedDigests.keys().next().value);
}

/** 为会话签发访问令牌(64 位十六进制)。 */
export function issueAccessToken(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('issueAccessToken: sessionId 必须是非空字符串');
  const token = randomBytes(32).toString('hex');
  const digest = tokenDigest(token);
  const key = digest.toString('hex');
  tokenByDigest.set(key, { sessionId, digest });
  let set = digestsBySession.get(sessionId);
  if (!set) { set = new Set(); digestsBySession.set(sessionId, set); }
  set.add(key);
  return token;
}

/** 校验令牌:有效返回 { sessionId },无效返回 null。逐个做定长摘要比较。 */
export function verifyAccessToken(token) {
  if (typeof token !== 'string' || !token) return null;
  const digest = tokenDigest(token);
  let matched = null;
  for (const rec of tokenByDigest.values()) {
    if (timingSafeEqual(rec.digest, digest) && !matched) matched = rec;
  }
  return matched ? { sessionId: matched.sessionId } : null;
}

/** 吊销某会话全部令牌,返回吊销个数。 */
export function revokeSessionTokens(sessionId) {
  const set = digestsBySession.get(sessionId);
  if (!set) return 0;
  let n = 0;
  for (const key of set) if (tokenByDigest.delete(key)) { rememberRevokedDigest(key); n += 1; }
  digestsBySession.delete(sessionId);
  return n;
}

/** r250 T5:该令牌是否曾签发且已被吊销(区分 CU_SESSION_GONE 与 CU_ACCESS_TOKEN_INVALID)。定长摘要比较。 */
export function accessTokenRevoked(token) {
  if (typeof token !== 'string' || !token) return false;
  const digest = tokenDigest(token);
  const key = digest.toString('hex');
  let hit = false;
  for (const k of revokedDigests.keys()) {
    if (k.length === key.length && timingSafeEqual(Buffer.from(k, 'hex'), digest)) hit = true;
  }
  return hit;
}

/** 吊销令牌:传会话编号吊销该会话全部令牌;传令牌本身吊销该一条。返回吊销个数。 */
export function revokeAccessToken(sessionIdOrToken) {
  if (typeof sessionIdOrToken !== 'string' || !sessionIdOrToken) return 0;
  if (digestsBySession.has(sessionIdOrToken)) return revokeSessionTokens(sessionIdOrToken);
  const key = tokenDigest(sessionIdOrToken).toString('hex');
  const rec = tokenByDigest.get(key);
  if (!rec) return 0;
  tokenByDigest.delete(key);
  rememberRevokedDigest(key);
  const set = digestsBySession.get(rec.sessionId);
  if (set) { set.delete(key); if (!set.size) digestsBySession.delete(rec.sessionId); }
  return 1;
}

function revokeAllTokens() {
  for (const key of tokenByDigest.keys()) rememberRevokedDigest(key);
  tokenByDigest.clear();
  digestsBySession.clear();
}

// r250:草稿首进程拿到正式会话编号后,把挂在临时键下的令牌改归正式编号(verify 此后返回正式编号)。
function rekeyAccessTokens(oldKey, newKey) {
  if (typeof oldKey !== 'string' || !oldKey || typeof newKey !== 'string' || !newKey || oldKey === newKey) return 0;
  const oldSet = digestsBySession.get(oldKey);
  if (!oldSet || !oldSet.size) return 0;
  let target = digestsBySession.get(newKey);
  if (!target) { target = new Set(); digestsBySession.set(newKey, target); }
  let moved = 0;
  for (const key of oldSet) {
    const rec = tokenByDigest.get(key);
    if (!rec) continue;
    rec.sessionId = newKey;
    target.add(key);
    moved += 1;
  }
  digestsBySession.delete(oldKey);
  return moved;
}

// 「只这个会话」授权提供者(T5 经 install 参数或 setSessionGrantsProvider 登记);缺省无会话级授权。
let sessionGrantsProvider = null;
/** 登记「只这个会话」授权读取函数(sessionId → {apps?, clipboard?, browserProfile?} | {sessionApps?…} | null);传 null 清除。 */
export function setSessionGrantsProvider(fn) {
  if (fn !== null && typeof fn !== 'function') throw new TypeError('setSessionGrantsProvider: 必须是函数或 null');
  sessionGrantsProvider = fn;
}

// ── 工具函数 ──────────────────────────────────────────────────────────────
const errText = (e) => (e && typeof e.message === 'string' ? e.message : String(e ?? ''));
const normalizePort = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
};
// 模型是否收图片:能力表明确为 true 才算(Claude 官方模型在表内为 true;查无记录/明确 false 一律按不支持,追加 --text-only)。
export function modelSupportsImages(model) {
  return typeof model === 'string' && lookupVisionCapability(model) === true;
}
function logWarn(inst, text) {
  try {
    const fn = inst?.deps?.logger || inst?.deps?.warn || ((line) => console.warn(line));
    fn(`[cu-session] ${text}`);
  } catch { /* 日志失败不影响会话 */ }
}
function getState(inst) {
  try {
    return typeof inst.deps.readState === 'function' ? inst.deps.readState() : readState();
  } catch (e) {
    logWarn(inst, `读取状态失败，本会话不注入电脑操控：${errText(e)}`);
    return null;
  }
}
function readDisableBrowserTools(inst) {
  try {
    const grants = typeof inst.deps.readGrants === 'function' ? inst.deps.readGrants() : readGrants();
    return disableBrowserToolsGranted(grants);
  } catch (e) {
    logWarn(inst, `读取授权失败：${errText(e)}`);
    return false;
  }
}
// getGrantsForSession 回调:先读 v2 授权(磁盘,或 deps.readGrants),再问会话级授权提供者。
function makeGrantsReader(inst) {
  const deps = inst.deps;
  return (sessionId) => {
    let grants = null;
    try {
      grants = typeof deps.readGrants === 'function' ? deps.readGrants() : readGrants();
    } catch (e) {
      logWarn(inst, `读取授权失败：${errText(e)}`);
      grants = null;
    }
    const provider = sessionGrantsProvider || (typeof deps.getSessionGrants === 'function' ? deps.getSessionGrants : null);
    let session = null;
    if (typeof provider === 'function') {
      try { session = provider(sessionId); } catch (e) { logWarn(inst, `读取会话授权失败：${errText(e)}`); }
    }
    if (session && typeof session === 'object' && !Array.isArray(session)) {
      const apps = Array.isArray(session.apps) ? session.apps : (Array.isArray(session.sessionApps) ? session.sessionApps : []);
      return {
        grants,
        sessionApps: apps,
        sessionClipboard: session.clipboard === true || session.sessionClipboard === true,
        sessionBrowserProfile: session.browserProfile === true || session.sessionBrowserProfile === true,
      };
    }
    return { grants, sessionApps: [], sessionClipboard: false, sessionBrowserProfile: false };
  };
}
async function resolveDriverFor(inst) {
  const deps = inst.deps;
  if (deps.driver !== undefined) return deps.driver;
  if (typeof deps.resolveDriver === 'function') return deps.resolveDriver();
  return resolveDriver();
}
// 该会话已无待注入/已登记进程且没有命令行客户端时,结束空运行时(只在 manager 确有此会话运行时时)。
async function maybeStopIdle(inst, sessionId) {
  if (!sessionId) return;
  for (const p of inst.preps.values()) if (p.sessionId === sessionId) return;
  for (const p of inst.procs.values()) if (p.sessionId === sessionId) return;
  const m = inst.manager;
  let count = 0;
  try { count = typeof m.clientCount === 'function' ? m.clientCount(sessionId) : 0; } catch { /* ignore */ }
  if (count > 0) return;
  if (typeof m.getRuntime === 'function') {
    let rt = null;
    try { rt = m.getRuntime(sessionId); } catch { rt = null; }
    if (!rt) return;
  }
  if (typeof m.stopSession === 'function') {
    try { await m.stopSession(sessionId); } catch (e) { logWarn(inst, `停止空运行时失败：${errText(e)}`); }
  }
}

// ── 钩子:冷启前准备 ──────────────────────────────────────────────────────
// 资格:enabled===true、第三方默认开关(官方不受影响)、驱动有效、本后端未被单实例锁挡住、有正式会话编号。
// 符合条件时 await ensureRuntime 并把结果挂在返回对象 computerUse 键下交给 sessionOptions(经 view.prepared)。
async function handlePrepareProcess(inst, view) {
  if (view?.headless === true) return null;
  if (current !== inst) return null;
  const state = getState(inst);
  if (!state || state.enabled !== true) return null;
  if (view?.thirdPartyProvider === true && state.thirdPartyLoad !== true) return null;
  // r250:界面新开的草稿会话冷启时还没有正式会话编号,用明确前缀的临时键 draft:<draftId> 照常准备运行时并注入;
  // 拿到正式编号后经 sessionBound 改键(见 handleSessionBound)。绝不让 draftId 以裸编号形式进入对外接口字段。
  const formalId = typeof view?.sessionId === 'string' && view.sessionId ? view.sessionId : null;
  const draftId = !formalId && typeof view?.draftId === 'string' && view.draftId ? view.draftId : null;
  if (!formalId && !draftId) return null;
  const provisional = !formalId;
  const sessionKey = formalId || `draft:${draftId}`;
  const generation = inst.generation;
  let driver;
  try {
    driver = await resolveDriverFor(inst);
  } catch (e) {
    logWarn(inst, `解析驱动失败，本会话不注入电脑操控：${errText(e)}`);
    return null;
  }
  if (!driver || typeof driver !== 'object' || typeof driver.path !== 'string' || !driver.path || driver.invalidReason) return null;
  if (current !== inst || inst.generation !== generation) return null;
  const m = inst.manager;
  if (typeof m.setDriver === 'function') {
    try { m.setDriver(driver); } catch { /* 假 manager 可不实现 */ }
  }
  if (typeof m.lockStatusAsync === 'function' || typeof m.lockStatus === 'function') {
    try {
      const ls = typeof m.lockStatusAsync === 'function' ? await m.lockStatusAsync() : m.lockStatus();
      if (ls && ls.lockedByOther) {
        logWarn(inst, `运行时被另一个 CC-GUI 实例占用，本会话不注入电脑操控：pid=${ls.lockedByOther.pid ?? '?'}`);
        return null;
      }
    } catch { /* 继续交给 ensureRuntime 判定 */ }
  }
  let runtime = null;
  try {
    runtime = await m.ensureRuntime(sessionKey);
  } catch (e) {
    // 不抛出中断会话启动:锁被占 / 启动失败 / 其它错误都只是本会话不注入
    logWarn(inst, `运行时启动失败，本会话不注入电脑操控：${e?.code ? `${e.code} ` : ''}${errText(e)}`);
    return null;
  }
  if (current !== inst || inst.generation !== generation) {
    void maybeStopIdle(inst, sessionKey);
    return null;
  }
  let socket = runtime && typeof runtime.socket === 'string' && runtime.socket ? runtime.socket : null;
  if (!socket && typeof m.getSocket === 'function') {
    try { socket = m.getSocket(sessionKey); } catch { socket = null; }
  }
  if (typeof socket !== 'string' || !socket) {
    void maybeStopIdle(inst, sessionKey);
    return null;
  }
  const disableBrowserTools = readDisableBrowserTools(inst);
  const prepareId = ++inst.prepareSeq;
  inst.preps.set(prepareId, { sessionId: sessionKey, provisional });
  return {
    computerUse: {
      inject: true, prepareId, sessionId: sessionKey, provisional,
      draftId: provisional ? draftId : null, driver, socket, generation,
      disableBrowserTools,
    },
  };
}

// ── 钩子:sessionOptions(同步)──────────────────────────────────────────────
// 只对本次冷启 prepare 成功且仍有效的槽注入两个 stdio MCP、43 个允许工具与 22 个禁用工具;令牌按进程登记。
function handleSessionOptions(inst, view) {
  if (view?.headless === true) return null;
  if (current !== inst) return null;
  const cu = view?.prepared?.computerUse;
  if (!cu || cu.inject !== true) return null;
  if (cu.generation !== inst.generation || !inst.preps.has(cu.prepareId)) return null;
  const formalId = typeof view.sessionId === 'string' && view.sessionId ? view.sessionId : null;
  if (!cu.provisional && (!formalId || formalId !== cu.sessionId)) return null;
  const sessionId = cu.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) return null;
  let socket = cu.socket || null;
  if (!socket && typeof inst.manager.getSocket === 'function') {
    try { socket = inst.manager.getSocket(sessionId); } catch { socket = null; }
  }
  if (typeof socket !== 'string' || !socket) return null;
  const driver = cu.driver;
  if (!driver || typeof driver.path !== 'string' || !driver.path) return null;
  const token = issueAccessToken(sessionId);
  const procId = view.runId ?? null;
  if (procId !== null) {
    const prev = inst.procs.get(procId);
    if (prev?.token) revokeAccessToken(prev.token);
    inst.procs.set(procId, {
      sessionId, token, prepareId: cu.prepareId, handle: null,
      provisional: cu.provisional === true, draftId: cu.draftId || null,
    });
  } else {
    inst.untrackedTokens.add(token);
  }
  const args = ['mcp', '--embedded', '--socket', socket];
  if (!modelSupportsImages(view.model)) args.push('--text-only');
  const accessUrl = `http://127.0.0.1:${inst.config.port}/api`;
  const accessCommand = inst.config.execPath;
  const accessScript = inst.config.accessServerPath;
  const disableBrowserTools = typeof cu.disableBrowserTools === 'boolean'
    ? cu.disableBrowserTools
    : readDisableBrowserTools(inst);
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: { type: 'stdio', command: driver.path, args, env: buildMcpEnv() },
      [ACCESS_MCP_SERVER_NAME]: {
        type: 'stdio', command: accessCommand, args: [accessScript],
        env: { [ACCESS_URL_ENV]: accessUrl, [ACCESS_TOKEN_ENV]: token },
      },
    },
    allowedTools: allowedToolsFor(null, { disableBrowserTools }),
    disallowedTools: disallowedToolsFor(null, { disableBrowserTools }),
  };
}

// ── 钩子:进程创建 / 收尾 ──────────────────────────────────────────────────
// query 对象就绪后登记为该会话运行时的重连客户端(reconnect 调 q.reconnectMcpServer('ccgui-computer-use'));
// onFailure 重起再通知一次时先登记新客户端再注销旧的,避免客户端数瞬间归零把运行时停掉。
function handleProcessStarted(inst, info) {
  if (current !== inst || !info) return;
  const procId = info.procId;
  if (procId === null || procId === undefined) return;
  const proc = inst.procs.get(procId);
  if (!proc) return; // 未注入电脑操控的进程
  const m = inst.manager;
  if (typeof m.registerClient !== 'function') return;
  const q = info.query;
  const client = {
    label: String(procId),
    reconnect: async () => {
      if (!q || typeof q.reconnectMcpServer !== 'function') throw new Error('query.reconnectMcpServer 不可用');
      await q.reconnectMcpServer(MCP_SERVER_NAME);
    },
  };
  let handle = null;
  try { handle = m.registerClient(proc.sessionId, client); } catch (e) {
    logWarn(inst, `登记重连客户端失败：${errText(e)}`);
    return;
  }
  const prev = proc.handle;
  proc.handle = handle;
  inst.preps.delete(proc.prepareId);
  if (prev && prev !== handle && typeof prev.unregister === 'function') {
    Promise.resolve(prev.unregister()).catch((e) => logWarn(inst, `注销旧客户端失败：${errText(e)}`));
  }
}

// r250:草稿首进程拿到正式会话编号(sessionBound:info.pid=procId、info.sessionId=正式编号)。
// 只处理仍挂在临时键 draft:... 上的运行时/令牌/进程映射:运行时经 rekeySession 改到正式键(套接字/pid 文件保留),
// 令牌改归正式编号,procId→键 映射改为正式键,之后的重连/注销/清令牌/停空运行时都用正式键。
function handleSessionBound(inst, info) {
  if (current !== inst || !info) return;
  const formal = typeof info.sessionId === 'string' && info.sessionId ? info.sessionId : null;
  if (!formal) return;
  const procId = info.pid ?? info.runId ?? null;
  const proc = procId !== null && procId !== undefined ? inst.procs.get(procId) : null;
  const oldKey = (proc && typeof proc.sessionId === 'string' && proc.sessionId.startsWith('draft:'))
    ? proc.sessionId
    : (typeof info.draftId === 'string' && info.draftId ? `draft:${info.draftId}` : null);
  if (!oldKey || !oldKey.startsWith('draft:') || oldKey === formal) return;
  const hasProc = [...inst.procs.values()].some((p) => p.sessionId === oldKey);
  const hasPrep = [...inst.preps.values()].some((p) => p.sessionId === oldKey);
  const hasTokens = digestsBySession.has(oldKey);
  let hasRuntime = true;
  if (typeof inst.manager.getRuntime === 'function') {
    try { hasRuntime = !!inst.manager.getRuntime(oldKey); } catch { hasRuntime = false; }
  }
  if (!hasProc && !hasPrep && !hasTokens && !hasRuntime) return;
  const m = inst.manager;
  if (typeof m.rekeySession === 'function') {
    let res = null;
    try { res = m.rekeySession(oldKey, formal); } catch (e) {
      logWarn(inst, `会话改键失败(${oldKey} → ${formal})：${errText(e)}`);
      return;
    }
    if (res && res.rekeyed === false && res.reason === 'target_exists') {
      logWarn(inst, `会话改键跳过：正式键 ${formal} 已有运行时(临时键 ${oldKey})`);
      return;
    }
  }
  for (const p of inst.preps.values()) {
    if (p.sessionId === oldKey) { p.sessionId = formal; p.provisional = false; }
  }
  for (const p of inst.procs.values()) {
    if (p.sessionId === oldKey) { p.sessionId = formal; p.provisional = false; }
  }
  rekeyAccessTokens(oldKey, formal);
}

// 进程结束 / 起进程失败 / prepare 后被放弃:吊销该进程令牌、注销重连客户端,必要时收掉空运行时。
function handleProcessEnded(inst, info) {
  if (current !== inst || !info) return;
  const cu = info.prepared?.computerUse;
  const touched = !!(cu && cu.prepareId !== undefined);
  let sessionId = touched ? (cu.sessionId || null) : null;
  if (touched) inst.preps.delete(cu.prepareId);
  const procId = info.procId;
  const proc = procId !== null && procId !== undefined ? inst.procs.get(procId) : null;
  if (proc) {
    inst.procs.delete(procId);
    if (proc.prepareId !== undefined) inst.preps.delete(proc.prepareId);
    sessionId = proc.sessionId || sessionId;
    if (proc.token) revokeAccessToken(proc.token);
    if (proc.handle && typeof proc.handle.unregister === 'function') {
      Promise.resolve(proc.handle.unregister()).catch((e) => logWarn(inst, `注销重连客户端失败：${errText(e)}`));
      return; // 客户端数为 0 时由运行时管理器自行停止会话运行时
    }
  }
  if ((touched || proc) && sessionId) void maybeStopIdle(inst, sessionId);
}

// ── 单例装配与导出 API ───────────────────────────────────────────────────
let current = null; // { manager, deps, config, generation, prepareSeq, preps, procs, untrackedTokens, handle }

/** 轻量只读指纹:供 chatCompatKey 感知影响 SDK allowedTools/disallowedTools 的开关状态。 */
export function getComputerUseCompatFingerprint() {
  if (current) return { disableBrowserTools: readDisableBrowserTools(current) };
  try {
    return { disableBrowserTools: disableBrowserToolsGranted(readGrants()) };
  } catch {
    return { disableBrowserTools: false };
  }
}

/** 启停后同步(T6 在 enable/disable 写状态后调用):卸载时停止全部运行时、吊销令牌,后续冷启不再注入;启用则恢复注入。 */
export async function syncComputerUseSession(options = {}) {
  const inst = current;
  if (!inst) return { ok: true, enabled: false, stopped: 0 };
  let enabled;
  if (options && options.enabled === true) enabled = true;
  else if (options && options.enabled === false) enabled = false;
  else {
    let state = null;
    try { state = typeof inst.deps.readState === 'function' ? inst.deps.readState() : readState(); } catch { state = null; }
    enabled = state?.enabled === true;
  }
  if (enabled) return { ok: true, enabled: true, stopped: 0 };
  inst.generation += 1; // 使进行中的准备失效,后续冷启也不会注入
  for (const proc of inst.procs.values()) if (proc.token) revokeAccessToken(proc.token);
  inst.procs.clear();
  inst.preps.clear();
  inst.untrackedTokens.clear();
  revokeAllTokens();
  let result = null;
  const m = inst.manager;
  try {
    if (typeof m.stopAll === 'function') result = await m.stopAll();
  } catch (e) {
    logWarn(inst, `卸载时停止全部运行时失败：${errText(e)}`);
  }
  return { ok: true, enabled: false, stopped: typeof result?.stopped === 'number' ? result.stopped : 0 };
}

/** 装配会话注入(幂等:已安装时返回同一句柄)。deps 可注入 manager / driver / resolveDriver / readState / readGrants /
 *  getSessionGrants / port / runtimeDir / logger / execPath / accessServerPath / managerOptions(测试用)。 */
export function installComputerUseSession(deps = {}) {
  if (current) return current.handle;
  const safeDeps = deps && typeof deps === 'object' ? deps : {};
  const config = {
    port: normalizePort(safeDeps.port ?? (Number(process.env.PORT) || DEFAULT_PORT)),
    execPath: typeof safeDeps.execPath === 'string' && safeDeps.execPath ? safeDeps.execPath : process.execPath,
    accessServerPath: typeof safeDeps.accessServerPath === 'string' && safeDeps.accessServerPath ? safeDeps.accessServerPath : ACCESS_SERVER_PATH,
  };
  const inst = {
    manager: null, deps: safeDeps, config, generation: 0, prepareSeq: 0,
    preps: new Map(), procs: new Map(), untrackedTokens: new Set(), handle: null,
  };
  if (safeDeps.manager) inst.manager = safeDeps.manager;
  else {
    inst.manager = new CuRuntimeManager({
      runtimeDir: safeDeps.runtimeDir || RUNTIME_DIR,
      port: config.port,
      driver: safeDeps.driver !== undefined ? safeDeps.driver : null,
      getGrantsForSession: makeGrantsReader(inst),
      logger: safeDeps.managerLogger || safeDeps.logger || ((line) => console.error(line)),
      ...(safeDeps.managerOptions || {}),
    });
  }
  const hooks = {
    prepareProcess: (view) => handlePrepareProcess(inst, view),
    sessionOptions: (view) => handleSessionOptions(inst, view),
    processStarted: (info) => handleProcessStarted(inst, info),
    processEnded: (info) => handleProcessEnded(inst, info),
    sessionBound: (info) => handleSessionBound(inst, info),
    compatKey: () => ({ cuDisableBrowserTools: readDisableBrowserTools(inst) }),
  };
  const unhook = registerSessionRuntimeHooks(hooks);
  const handle = {
    manager: inst.manager,
    hooks,
    uninstall() {
      if (current !== inst) return;
      inst.generation += 1;
      unhook();
      revokeAllTokens();
      inst.preps.clear();
      inst.procs.clear();
      inst.untrackedTokens.clear();
      current = null;
    },
  };
  inst.handle = handle;
  current = inst;
  return handle;
}

/** 当前运行时管理器(T5/T6 路由用同一实例);尚未安装时按默认依赖懒装配。 */
export function getRuntimeManager() {
  if (!current) installComputerUseSession();
  return current.manager;
}
