import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { broadcast } from '../broadcast.js';
import { isDirectLocalReq } from '../services/auth.js';
import { checkPermissionRespondScopeBody, checkSubagentReadonlyReasonScope, shouldClampPlanExitToDefault } from '../services/local-only-gate.js';
import { isNarrowConfirmCommand, normalizeSubagentModelChoice, sanitizeSubagentDisplayText } from '../utils/perm-shared.js';
import {
  getAutoDenialSessionGen,
  normalizeSessionKey,
  revokeAllAutoDenialState,
  revokeAutoAllowByDenialId,
} from '../services/auto-denial.js';

const router = Router();

// r358: 独立三池配额，彻底隔离外部挂起连接、非阻塞事后拦截卡与主会话阻塞授权卡，杜绝自我饿死 DoS。
export const MAX_EXTERNAL_PERMISSION_REQUESTS = 64;
export const MAX_AUTO_DENIALS_PER_SESSION = 16;
export const MAX_AUTO_DENIALS_GLOBAL = 64;
export const MAX_INTERNAL_BLOCKING_PERMISSIONS = 256;

/**
 * In-memory registry of pending permission requests.
 * 两类 slot 共用一张表,区别只在"怎么把决定送回去":
 *   - res-backed     { request, res }      旧 hook bridge 走 HTTP,挂起 res 直到 respond
 *   - resolve-backed { request, resolve }  SDK canUseTool 进程内 await 一个 Promise
 * respond / dropPendingForSession / dropAllPending 均统一处理全部类型。
 */
const pending = new Map();
// r316: 同会话事后拦截卡 allow 异步处理互斥集合，防止并发双写配置或双续跑。
const resolvingAutoDenialSessions = new Set();

// r358: 阻塞授权卡人工结算/切档重裁通知钩子（由 chat.js 顶层注册，用于刷新静默看门狗完整窗口）。
const permissionSettledHooks = new Set();
export function registerPermissionSettledHook(fn) {
  if (typeof fn !== 'function') return () => {};
  permissionSettledHooks.add(fn);
  return () => { permissionSettledHooks.delete(fn); };
}
function notifyPermissionSettled(info) {
  for (const fn of [...permissionSettledHooks]) {
    try { fn(info); } catch {}
  }
}

function countExternalPending() {
  let n = 0;
  for (const slot of pending.values()) {
    if (slot && !slot.settled && slot.res) n += 1;
  }
  return n;
}

function countInternalBlockingPending() {
  let n = 0;
  for (const slot of pending.values()) {
    if (!slot || slot.settled) continue;
    if (slot.res) continue;
    if (slot.request?.kind === 'auto_denial') continue;
    n += 1;
  }
  return n;
}

function countAutoDenials(sidKey = null) {
  let n = 0;
  for (const slot of pending.values()) {
    if (!slot || slot.settled) continue;
    if (slot.request?.kind !== 'auto_denial') continue;
    if (sidKey !== null && normalizeSessionKey(slot.request?.sessionId) !== sidKey) continue;
    n += 1;
  }
  return n;
}

function evictOldestAutoDenial(predicate) {
  for (const [id, slot] of pending.entries()) {
    if (!slot || slot.settled) continue;
    if (slot.request?.kind !== 'auto_denial') continue;
    if (slot.resolving === true) continue;
    if (typeof predicate === 'function' && !predicate(slot)) continue;
    pending.delete(id);
    const denialId = slot.denialId || slot.request?.denialId || null;
    if (denialId && slot.request?.sessionId) {
      try { revokeAutoAllowByDenialId(slot.request.sessionId, denialId); } catch {}
    }
    if (settle(slot, { decision: 'superseded', reason: '事后拦截卡已达上限，已淘汰最旧记录' })) {
      broadcast({ type: 'permission:resolved', id, decision: 'superseded' });
    }
    return true;
  }
  return false;
}

/**
 * r26-H1:respond 一次性 nonce(防仿冒授权)。
 * 修前本机免密 + respond 无凭证 + pending 可枚举 = 同机任意进程/跨域网页都能
 * POST /respond {decision:'allow'} 仿冒用户授权。现在每个 slot 创建时生成
 * crypto.randomUUID() nonce,只经两条通道下发:
 *   ① permission:request 的 WS broadcast(broadcast 副本带 nonce,slot.request 本体不带);
 *   ② GET /pending 对所有【已认证】请求的回补(WS 断连重连/刷新补拉用;不区分 loopback/LAN)。
 * respond 必须携带与 slot 逐字一致的 nonce(body.nonce 或 X-CGUI-Nonce 头,头优先)。
 * X-CGUI-Nonce 自定义头的附加价值:浏览器跨域 fetch 带自定义头必触发 preflight,
 * 服务端不配 CORS 即天然拒绝 —— 网页仿冒这条面彻底封死。
 * nonce 不单次作废:同一 pending 允许重试(网络抖动),slot 关闭即自然失效。
 *
 * 威胁模型声明(边界):本设计防【盲打】——跨域网页 CSRF、不知道 nonce 的本机脚本、
 * 端口扫描式攻击。【不防】主动连 WS 监听 broadcast 的本机恶意进程(WS 本机默认可连,
 * nonce 会推给它)——该进程已能读 ~/.claude 下一切文件,超出本防线责任面。
 * r31:GET /pending 不再用 isLocalReq 对非本机剥离 nonce —— 该接口上游经 authMiddleware,
 * 能到这里就已认证;而 broadcast 早已把 nonce 推给所有已认证连接。剥离不增加任何安全性
 * (能连上已认证 WS 的进程本就看得见 nonce),只会打坏 LAN 客户端刷新后的合法补拉
 * (卡片无 nonce → 该端 respond 必 403 → 前端 403 终态撤卡 → 25s 对账又把卡补回 → 死循环)。
 */
function mintNonce() {
  return randomUUID();
}

// 把决定送回等待方(HTTP res 或进程内 resolve 皆可),并从表里移除。
// settled 原子标志:res close(挂起的 hook 连接断开)与 respond 几乎同时到达时,
// 两边都可能拿到 slot —— 只允许先到的 settle 生效,第二次直接 noop,否则卡片会
// 闪"已超时"后又被 allow 覆盖(双播 resolved)。返回是否真正完成了 settle。
function settle(slot, payload) {
  if (slot.settled) return false;
  slot.settled = true;
  if (typeof slot.cleanup === 'function') {
    const fn = slot.cleanup;
    slot.cleanup = null;
    try { fn(); } catch {}
  }
  if (slot.res) { try { slot.res.json(payload); } catch {} }
  else if (slot.resolve) { try { slot.resolve(payload); } catch {} }
  return true;
}

/**
 * 「kind 卡」:elicitation(MCP 服务器要用户填表)与 dialog(CLI 要宿主弹阻塞对话框)。
 * 两者都不是工具授权,但生命周期与授权卡完全一致 —— 等人回答、会话停了要撤、多端可见、
 * 断线要能补拉。共用这张挂起表,dropPendingForSession / 对账 / 送达重试 / 刷新补拉全部
 * 自动生效,不必各建一条通道。差别只在「决定怎么翻译回等待方」:授权卡回 {decision},
 * elicitation 回 MCP 的 {action, content},dialog 回 CLI 的 {behavior, result}。
 * 翻译函数随请求一起挂在 slot 上,所以清卡侧(dropPendingForSession)不需要认识这两类,
 * 一行都不用改:它照旧 settle 一个 deny payload,翻译函数把它变成正确的「未作答」终态。
 * 授权路径靠 toolName 判定(危险命令/白名单/切档重裁),kind 卡一律不带 toolName,
 * 因此天然不会被那些路径误判。
 */
function requestCard(fields, { signal, translate }) {
  if (signal?.aborted) {
    return Promise.resolve(translate({ decision: 'deny', reason: '请求已被发起方取消' }));
  }
  if (countInternalBlockingPending() >= MAX_INTERNAL_BLOCKING_PERMISSIONS) {
    console.warn(`[permissions] 进程内阻塞权限池已达上限(${MAX_INTERNAL_BLOCKING_PERMISSIONS})，Fail-Closed 拒绝新请求(${fields?.kind || 'card'})`);
    return Promise.resolve(translate({ decision: 'deny', reason: '挂起授权请求已达上限，请先处理现有卡片' }));
  }
  return new Promise((resolve) => {
    const id = randomUUID();
    const request = { id, createdAt: Date.now(), ...fields };
    // 撤单权在上游(MCP 服务器默认 60s、CLI 的 park deadline),本地不自设超时。上游撤单
    // 经 signal 到达:此时必须把卡从表里删掉并撤下界面,否则用户对着一张已作废的卡填表。
    const onAbort = () => {
      const slot = pending.get(id);
      if (!slot) return;
      pending.delete(id);
      if (settle(slot, { decision: 'deny', reason: '请求已被发起方取消' })) {
        broadcast({ type: 'permission:resolved', id, decision: 'timeout' });
      }
    };
    pending.set(id, {
      request,
      nonce: mintNonce(),
      resolve: (payload) => {
        try { signal?.removeEventListener('abort', onAbort); } catch {}
        resolve(translate(payload || {}));
      },
    });
    const slot = pending.get(id);
    // nonce 只进 broadcast 副本,不进 slot.request —— GET /pending 对已认证请求一律带。
    broadcast({ type: 'permission:request', request: { ...request, nonce: slot.nonce } });
    if (signal?.aborted) onAbort();
    else { try { signal?.addEventListener('abort', onAbort, { once: true }); } catch {} }
  });
}

// 应答 → MCP ElicitResult。byUser 是「用户在界面上按了拒绝」的标记(由 respond 端点打):
// 没有它就是系统清卡(停止 / 进程退出 / 上游撤单),MCP 语义里那是 cancel(未作答),
// 不是 decline(明确拒绝)——服务器据此决定要不要重试,翻错会让它以为用户拒绝了。
export function elicitationResultFrom(payload = {}) {
  if (payload.decision === 'allow') {
    const content = (payload.content && typeof payload.content === 'object' && !Array.isArray(payload.content))
      ? payload.content : {};
    return { action: 'accept', content };
  }
  return payload.byUser ? { action: 'decline' } : { action: 'cancel' };
}

// 应答 → CLI UserDialogResult。result 取值只认这两个(界面按钮产生),其余一律 cancelled:
// 局域网客户端也能 POST /respond,不能让任意字符串直达 CLI。cancelled 也是清卡的终态 ——
// 停止/切会话时发 cancelled 而不是不应答,CLI 收到后走该对话框的默认行为,不必等到 park 超时。
const DIALOG_RESULTS = new Set(['retry_fallback', 'edit_prompt']);
export function userDialogResultFrom(payload = {}) {
  const result = payload.content?.result;
  if (payload.byUser && payload.decision === 'allow' && DIALOG_RESULTS.has(result)) {
    return { behavior: 'completed', result };
  }
  return { behavior: 'cancelled' };
}

/** MCP elicitation(SDK onElicitation)。只有外部 stdio/http server 会发,进程内 SDK server 不支持。 */
export function requestElicitation({ serverName, message, requestedSchema, title, displayName, description, sessionId, cwd, procId, signal }) {
  return requestCard({
    kind: 'elicitation',
    serverName: serverName || 'MCP',
    message: typeof message === 'string' ? message : '',
    requestedSchema: (requestedSchema && typeof requestedSchema === 'object') ? requestedSchema : {},
    ...(title ? { title } : {}),
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    ...(procId ? { procId } : {}),
    sessionId: sessionId || null,
    cwd: cwd || null,
  }, { signal, translate: elicitationResultFrom });
}

/** CLI request_user_dialog(SDK onUserDialog)。当前只声明 refusal_fallback_prompt 一种。 */
export function requestUserDialog({ dialogKind, payload, toolUseID, sessionId, cwd, procId, signal }) {
  return requestCard({
    kind: 'dialog',
    dialogKind: String(dialogKind || ''),
    payload: (payload && typeof payload === 'object') ? payload : {},
    ...(toolUseID ? { toolUseID } : {}),
    ...(procId ? { procId } : {}),
    sessionId: sessionId || null,
    cwd: cwd || null,
  }, { signal, translate: userDialogResultFrom });
}

/**
 * 进程内权限请求(SDK canUseTool 用)。建 pending 项 + 广播弹窗,返回一个 Promise,
 * 用户在界面点击后由 /respond 端点 resolve。
 * resolve 值: { decision:'allow'|'deny', reason?, updatedInput?, always?, authorizeDir? }
 * blockedPath:SDK canUseTool 第三参透传的沙箱越界路径 → 前端渲染"越界访问"卡。
 */
export function requestPermission({
  toolName, toolInput, sessionId, cwd, blockedPath, insideWorkspace, decisionReason, toolUseID, procId,
  mustPrompt, forcedConfirm, noAlways, noAlwaysReason, noSession, decisionReasonType, authDirs, authDirRefused, alwaysRules,
  suppressAlwaysAllowRule, autoModeUnchecked, defaultToNo, nonBlocking, decisionReasonCode, requireUserConfirmed,
  kind, allowSessionBypass, subagentMeta, signal,
}) {
  if (signal?.aborted) {
    return Promise.resolve({ decision: 'deny', reason: '请求已被发起方取消' });
  }
  if (countInternalBlockingPending() >= MAX_INTERNAL_BLOCKING_PERMISSIONS) {
    console.warn(`[permissions] 进程内阻塞权限池已达上限(${MAX_INTERNAL_BLOCKING_PERMISSIONS})，Fail-Closed 拒绝新请求(${toolName || 'unknown'})`);
    return Promise.resolve({ decision: 'deny', reason: '挂起授权请求已达上限，请先处理现有卡片' });
  }
  return new Promise((resolve) => {
    const id = randomUUID();
    const effectiveNoAlways = noAlways === true || forcedConfirm === true || suppressAlwaysAllowRule === true || autoModeUnchecked === true;
    const request = {
      id,
      ...(typeof kind === 'string' && kind ? { kind } : {}),
      toolName: toolName || 'unknown',
      toolInput: toolInput || {},
      sessionId: sessionId || null,
      cwd: cwd || null,
      hookEvent: 'canUseTool',
      createdAt: Date.now(),
      ...(procId ? { procId } : {}),
      ...(blockedPath ? { blockedPath } : {}),
      // r241(R225-1):卡片样式标记 —— blockedPath 落在命令行当前的工作目录集合内(工作区、额外目录、本会话授权过的目录),
      // 前端画普通确认卡样式(「记住」只有「仅此次」);仍带 blockedPath,照旧不吃会话白名单。只在为真且带 blockedPath 时出现。
      ...(blockedPath && insideWorkspace === true ? { insideWorkspace: true } : {}),
      ...(decisionReason ? { decisionReason } : {}),
      ...(toolUseID ? { toolUseID } : {}),
      // r151a 审查 M1:第三方「自动」档上交的调用必须弹卡 —— 前端"本会话永远允许"白名单遇到它不代为放行。
      // 只在为真时出现这个键(其余请求的形状与改动前相同);实时广播与 /permissions/pending 用的是同一个对象。
      ...(mustPrompt === true ? { mustPrompt: true } : {}),
      // r225:强制确认(「接受编辑」档的删除 / 危险命令):卡上没有「始终允许」,会话白名单不代答,应答接口只认带 userConfirmed 的应答。
      // noAlways:卡上不给「始终允许」(服务端同样忽略 always)。decisionReasonType:命令行为什么问(切档重裁用)。同样只在有值时出现。
      ...(forcedConfirm === true ? { forcedConfirm: true } : {}),
      ...(effectiveNoAlways ? { noAlways: true } : {}),
      ...(effectiveNoAlways && typeof noAlwaysReason === 'string' && noAlwaysReason ? { noAlwaysReason } : {}),
      ...(noSession === true ? { noSession: true } : {}),
      ...(typeof decisionReasonType === 'string' && decisionReasonType ? { decisionReasonType } : {}),
      ...(suppressAlwaysAllowRule === true ? { suppressAlwaysAllowRule: true } : {}),
      ...(autoModeUnchecked === true ? { autoModeUnchecked: true } : {}),
      ...(defaultToNo === true ? { defaultToNo: true } : {}),
      ...(nonBlocking === true ? { nonBlocking: true } : {}),
      ...(typeof decisionReasonCode === 'string' && decisionReasonCode ? { decisionReasonCode } : {}),
      ...(requireUserConfirmed === true ? { requireUserConfirmed: true } : {}),
      ...(typeof allowSessionBypass === 'boolean' ? { allowSessionBypass } : {}),
      ...(subagentMeta && typeof subagentMeta === 'object' ? { subagentMeta } : {}),
      // r225 安全修复三:工作区外路径卡上「授权此目录」实际要授权的目录(服务端算好,前端只显示);authDirRefused=根目录或家目录,不允许整体授权。
      ...(Array.isArray(authDirs) && authDirs.length ? { authDirs: [...authDirs] } : {}),
      ...(authDirRefused === true ? { authDirRefused: true } : {}),
      // r225 第 20c 条:「始终允许」将写入的规则(服务端算好的显示写法;「记住」下拉选中「始终允许」时卡片显示)。
      ...(Array.isArray(alwaysRules) && alwaysRules.length && !effectiveNoAlways ? { alwaysRules: alwaysRules.filter((r) => typeof r === 'string' && r) } : {}),
    };
    let cleanupSignal = null;
    const onAbort = () => {
      const slot = pending.get(id);
      if (!slot) return;
      pending.delete(id);
      if (settle(slot, { decision: 'timeout', reason: '请求已被发起方取消' })) {
        broadcast({ type: 'permission:resolved', id, decision: 'timeout' });
      }
    };
    const wrappedResolve = (payload) => {
      if (cleanupSignal) {
        cleanupSignal();
        cleanupSignal = null;
      }
      resolve(payload);
    };
    if (signal && typeof signal.addEventListener === 'function') {
      try {
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupSignal = () => { try { signal.removeEventListener('abort', onAbort); } catch {} };
      } catch {}
    }
    const nonce = mintNonce();
    pending.set(id, { request, nonce, resolve: wrappedResolve });
    broadcast({ type: 'permission:request', request: { ...request, nonce } });
    if (signal?.aborted) onAbort();
  });
}

/**
 * r316: 自动模式事后显式拦截操作卡（kind: 'auto_denial'，非阻塞）。
 * 复用 pending 表、同源 nonce 与 permission:request 广播，由 onRespond 异步结算放行/写盘/续跑票据。
 */
export function requestAutoDenialCard(
  {
    sessionId, cwd, toolName, toolInput, toolUseID, decisionReason,
    noAlways = false, noAlwaysReason = null, alwaysRules = [], suppressAlwaysAllowRule = false, procId = null,
  },
  { onRespond } = {},
) {
  // r358: 池 2 独立配额（单会话 16 / 全局 64），空/非法 sessionId 不计入单会话池、直接计入全局池；
  // 先按单会话 FIFO 淘汰本会话最旧非 resolving 卡（绝不误删他会话），再按全局 FIFO 淘汰最旧非 resolving 卡。
  const sidKey = normalizeSessionKey(sessionId);
  if (sidKey) {
    while (countAutoDenials(sidKey) >= MAX_AUTO_DENIALS_PER_SESSION) {
      if (!evictOldestAutoDenial((s) => normalizeSessionKey(s.request?.sessionId) === sidKey)) {
        console.warn(`[permissions] 会话 ${sidKey.slice(0, 8)} 的 auto_denial 卡全部处于处理中且达上限(${MAX_AUTO_DENIALS_PER_SESSION})，丢弃新卡`);
        return { id: null, request: null, dropped: true };
      }
    }
  }
  while (countAutoDenials(null) >= MAX_AUTO_DENIALS_GLOBAL) {
    if (!evictOldestAutoDenial(null)) {
      console.warn(`[permissions] 全局 auto_denial 卡全部处于处理中且达上限(${MAX_AUTO_DENIALS_GLOBAL})，丢弃新卡`);
      return { id: null, request: null, dropped: true };
    }
  }
  const id = randomUUID();
  const isNoAlways = noAlways === true || suppressAlwaysAllowRule === true;
  const cleanRules = !isNoAlways && Array.isArray(alwaysRules)
    ? alwaysRules.filter((r) => typeof r === 'string' && r)
    : [];
  const request = {
    id,
    kind: 'auto_denial',
    toolName: toolName || 'unknown',
    toolInput: toolInput || {},
    sessionId: sessionId || null,
    cwd: cwd || null,
    createdAt: Date.now(),
    defaultToNo: true,
    requireUserConfirmed: true,
    noAlways: isNoAlways,
    ...(procId ? { procId } : {}),
    ...(toolUseID ? { toolUseID } : {}),
    ...(decisionReason ? { decisionReason } : {}),
    ...(suppressAlwaysAllowRule === true ? { suppressAlwaysAllowRule: true } : {}),
    ...(isNoAlways && typeof noAlwaysReason === 'string' && noAlwaysReason ? { noAlwaysReason } : {}),
    ...(cleanRules.length ? { alwaysRules: cleanRules } : {}),
  };
  const nonce = mintNonce();
  pending.set(id, { request, nonce, onRespond, resolving: false });
  broadcast({ type: 'permission:request', request: { ...request, nonce } });
  return { id, request };
}

/**
 * r151k:统计某会话还有多少张「等用户回答」的卡(权限卡 / AskUserQuestion / ExitPlanMode /
 * elicitation / dialog 都在同一张 pending 表里,所以不按 toolName 挑,整表按会话数)。
 * 纯函数单独导出,供单测注入假表;看门狗用它决定「卡还挂着 = 用户在答,不是上游卡死」。
 * 会话 id 不分大小写(与列表接口同口径);没 settle 的才算(表里正常只有未 settle 的条目,
 * 这里仍显式判,防 settle 与 delete 之间的窗口)。
 */
export function countPendingForSession(pendingMap, sessionId) {
  if (!(pendingMap instanceof Map) || typeof sessionId !== 'string' || !sessionId) return 0;
  const id = sessionId.toLowerCase();
  let n = 0;
  for (const slot of pendingMap.values()) {
    if (!slot || slot.settled) continue;
    // r316: 事后显式拦截卡为非阻塞卡，不参与活跃回合看门狗的「阻塞等用户」计数。
    if (slot.request?.kind === 'auto_denial') continue;
    const sid = slot.request?.sessionId;
    if (typeof sid === 'string' && sid.toLowerCase() === id) n += 1;
  }
  return n;
}

/** 真实 pending 表上的 r151k 计数(chat.js 看门狗用;表是模块内部,外部只能读这个结果)。 */
export function pendingUserCardCount(sessionId) {
  return countPendingForSession(pending, sessionId);
}

/**
 * POST /api/permissions/request   (called by the hook bridge)
 * Body: { toolName, toolInput, sessionId, cwd, hookEvent, bgAgent?, toolUseID? }
 * Response (held open): { decision: 'allow'|'deny', reason? }
 *
 * r358: 服务端彻底无本地超时，长挂起响应仅在用户裁决、会话停止/删除、切档重裁、客户端断连或停服时释放。
 */
router.post('/permissions/request', (req, res) => {
  // 安全:此端点只给本机 hook bridge 用(走 loopback)。拒绝非本机来源,否则已认证的
  // 局域网客户端/同机恶意进程可伪造任意 toolName/toolInput 的授权弹窗诱导用户点"允许"
  // (opus 审计 P2)。hook 永远命中 127.0.0.1,本限制不影响正常流程。
  if (!isDirectLocalReq(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: 'permission requests must originate locally' });
  }
  req.setTimeout(0);
  res.setTimeout(0);
  try { req.socket?.setKeepAlive?.(true, 30_000); } catch {}
  const isDisconnected = () => Boolean(
    res.closed || res.destroyed || res.writableEnded || (req.socket ? req.socket.destroyed : false),
  );
  if (isDisconnected()) return;
  if (countExternalPending() >= MAX_EXTERNAL_PERMISSION_REQUESTS) {
    return res.status(429).json({
      ok: false,
      code: 'PENDING_LIMIT_EXCEEDED',
      error: '外部挂起授权请求过多，请先处理现有卡片后再试',
    });
  }

  const id = randomUUID();
  const toolName = req.body?.toolName || 'unknown';
  const toolInput = req.body?.toolInput || {};
  // r241:卡片的强制确认由服务端按 hookEvent 判,不采信请求体。来自 PreToolUse(后台代理「接受编辑」档执行前检查拦下的命令)
  // 一律强制确认;来自 PermissionRequest(命令行原生询问)按窄判据重判。认不出的 hookEvent 按 PreToolUse 处理:
  // 伪造成 PreToolUse 只会让卡更严,伪造成 PermissionRequest 得到的是同一份重判结果。
  const hookEvent = req.body?.hookEvent === 'PermissionRequest' ? 'PermissionRequest' : 'PreToolUse';
  const forcedConfirm = hookEvent === 'PreToolUse' || isNarrowConfirmCommand(toolName, toolInput);
  const toolUseID = typeof req.body?.toolUseID === 'string' ? req.body.toolUseID.slice(0, 200) : '';
  const request = {
    id,
    toolName,
    toolInput,
    sessionId: req.body?.sessionId || null,
    cwd: req.body?.cwd || null,
    hookEvent,
    createdAt: Date.now(),
    ...(toolUseID ? { toolUseID } : {}),
    // 强制确认:卡上没有「始终允许」,会话白名单不代答,应答接口只认带 userConfirmed 的应答(与 requestPermission 同一个字段)。
    ...(forcedConfirm ? { forcedConfirm: true } : {}),
    // 与 requestPermission 保持同构:越界路径透传给前端渲染越界卡。
    ...(typeof req.body?.blockedPath === 'string' && req.body.blockedPath ? { blockedPath: req.body.blockedPath } : {}),
    // bgAgent:请求来自后台代理(claude --bg 的 PermissionRequest hook)。前端据此
    // ①把卡片标成"后台代理" ②让它在当前窗格可见 —— 后台代理的会话通常没开在任何
    // 窗格,按会话归属过滤会把卡片整个藏掉,用户永远看不到、代理永远等不到答复。
    ...(req.body?.bgAgent === true ? { bgAgent: true } : {}),
  };

  const onClose = () => {
    try { res.off('close', onClose); } catch {}
    if (res.writableEnded) return;
    const slot = pending.get(id);
    if (slot) {
      // 删除与置 settled 合并为原子段(单线程内不交出控制权):respond 若随后
      // 到达,settle 见 settled 直接 noop,不会双播 resolved。
      pending.delete(id);
      slot.cleanup = null;
      slot.settled = true;
      broadcast({ type: 'permission:resolved', id, decision: 'timeout' });
    }
  };

  res.on('close', onClose);
  if (isDisconnected()) {
    try { res.off('close', onClose); } catch {}
    return;
  }

  const nonce = mintNonce();
  const cleanup = () => { try { res.off('close', onClose); } catch {} };
  const slot = { request, nonce, res, cleanup };
  try {
    pending.set(id, slot);
    // Push to all clients so the GUI can render a popup.
    broadcast({ type: 'permission:request', request: { ...request, nonce } });
    if (isDisconnected() && pending.get(id) === slot) {
      onClose();
    }
  } catch (err) {
    cleanup();
    if (pending.get(id) === slot) pending.delete(id);
    throw err;
  }
});

/**
 * POST /api/permissions/respond/:id
 * Body: { decision: 'allow'|'deny', reason?, updatedInput?, always?, authorizeDir? }
 * 把用户的决定送回等待方:旧 hook 走 HTTP res,SDK canUseTool 走进程内 resolve。
 * updatedInput:AskUserQuestion 的 {questions, answers}、或被用户改过的工具入参,
 * canUseTool 据此返回 {behavior:'allow', updatedInput}。
 * always=true:"始终允许" → canUseTool 经 updatedPermissions 写 settings.json 规则。
 * authorizeDir='session'|'permanent':越界卡"授权此目录" → addDirectories。
 */
router.post('/permissions/respond/:id', async (req, res) => {
  if (!checkPermissionRespondScopeBody(req, res)) return;
  const id = req.params.id;
  const slot = pending.get(id);
  // Already-resolved (or never-existed) slot: a permission decision is idempotent
  // and repeat requests are safe, so return ok:true instead of 404. Fixes the
  // double-click / two-instance case where the second respond hit a deleted slot
  // and the frontend treated the 404 as a failure. Already-resolved vs.
  // never-existed are indistinguishable here; unify to a harmless idempotent ok.
  if (!slot) return res.json({ ok: true, alreadyResolved: true, autoContinue: false });
  // ① 凭证校验（403）首位拦截：绝不泄露卡类型、处理中状态或正确凭证。
  const presented = req.get('X-CGUI-Nonce') || req.body?.nonce;
  if (typeof presented !== 'string' || presented !== slot.nonce) {
    return res.status(403).json({ error: 'nonce 无效或请求已过期' });
  }
  const isSubagentSpawn = slot.request?.kind === 'subagent_spawn';
  // r344: 子代理审批卡在 nonce 校验通过后拦截公网 readonly-approve 非空/非字符串 reason，零影响其他类型卡片。
  if (isSubagentSpawn && !checkSubagentReadonlyReasonScope(req, res)) return;
  const decision = req.body?.decision === 'allow' ? 'allow' : 'deny';
  const isAutoDenial = slot.request?.kind === 'auto_denial';
  const sidKey = isAutoDenial ? normalizeSessionKey(slot.request?.sessionId) : null;
  // ② 处理中互斥锁（409）：阻止同卡并发重入及同会话多张事后拦截卡并发放行。
  if (slot.resolving === true || (isAutoDenial && decision === 'allow' && sidKey && resolvingAutoDenialSessions.has(sidKey))) {
    return res.status(409).json({ ok: false, code: 'DENIAL_RESOLVING', error: isSubagentSpawn ? '该审批操作正在处理中，请稍候' : '该会话已有拦截操作正在处理中，请稍候' });
  }
  // ③ 人工点击确认（409）：强制确认卡、未检查回退卡、连拦卡、子代理审批卡及事后拦截卡必须带 userConfirmed: true。
  if ((slot.request?.forcedConfirm === true || slot.request?.requireUserConfirmed === true || isAutoDenial || isSubagentSpawn) && req.body?.userConfirmed !== true) {
    console.warn(`[r225] 强制确认卡收到不带 userConfirmed 的应答,已拒收(${slot.request.toolName})`);
    return res.status(409).json({ ok: false, code: 'USER_CONFIRM_REQUIRED', error: '这条请求需要在界面上点卡片确认' });
  }

  if (isSubagentSpawn) {
    const rawDecision = req.body?.decision;
    if (rawDecision !== 'allow' && rawDecision !== 'deny') {
      return res.status(400).json({ ok: false, code: 'INVALID_DECISION', error: 'decision 必须是 allow 或 deny' });
    }
    if (rawDecision === 'allow') {
      const modelChoice = normalizeSubagentModelChoice(req.body?.subagentModel);
      if (!modelChoice.ok) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_SUBAGENT_MODEL',
          error: '无效的子代理模型选项，仅支持跟随默认或 sonnet / opus / haiku / fable',
        });
      }
      const wantBypass = req.body?.sessionBypassSubagent === true;
      if (wantBypass && slot.request.allowSessionBypass !== true) {
        return res.status(409).json({
          ok: false,
          code: 'SESSION_BYPASS_NOT_ALLOWED',
          error: '当前请求受权限规则约束，不支持本会话免询问',
        });
      }
      pending.delete(id);
      if (settle(slot, {
        decision: 'allow',
        subagentModelChoice: modelChoice,
        sessionBypassSubagent: wantBypass,
        byUser: true,
      })) {
        broadcast({ type: 'permission:resolved', id, decision: 'allow' });
        notifyPermissionSettled({ id, sessionId: slot.request.sessionId, decision: 'allow', kind: 'subagent_spawn', source: 'user' });
      }
      if (wantBypass) {
        const rawSid = typeof slot.request.sessionId === 'string' ? slot.request.sessionId.trim() : '';
        const bypassSidKey = rawSid ? normalizeSessionKey(rawSid) : null;
        const bypassProcId = (!bypassSidKey && typeof slot.request.procId === 'string' && slot.request.procId.trim())
          ? slot.request.procId.trim()
          : null;
        if (bypassSidKey || bypassProcId) {
          for (const [otherId, otherSlot] of [...pending.entries()]) {
            if (otherId === id || otherSlot.resolving || otherSlot.settled) continue;
            if (otherSlot.request?.kind !== 'subagent_spawn' || otherSlot.request?.allowSessionBypass !== true) continue;
            const matched = bypassSidKey
              ? (typeof otherSlot.request.sessionId === 'string'
                && otherSlot.request.sessionId.trim().length > 0
                && normalizeSessionKey(otherSlot.request.sessionId.trim()) === bypassSidKey)
              : (typeof otherSlot.request.procId === 'string' && otherSlot.request.procId.trim() === bypassProcId);
            if (!matched) continue;
            pending.delete(otherId);
            if (settle(otherSlot, {
              decision: 'allow',
              subagentModelChoice: { ok: true, mode: 'keep' },
              sessionBypassSubagent: false,
              byUser: true,
            })) {
              broadcast({ type: 'permission:resolved', id: otherId, decision: 'allow' });
              notifyPermissionSettled({ id: otherId, sessionId: otherSlot.request.sessionId, decision: 'allow', kind: 'subagent_spawn', source: 'user' });
            }
          }
        }
      }
      return res.json({ ok: true });
    }
    let cleanReason;
    if (typeof req.body?.reason === 'string') {
      const trimmed = sanitizeSubagentDisplayText(req.body.reason, { preserveNewlines: true, maxChars: 2000 }).text.trim();
      if (trimmed) cleanReason = trimmed;
    }
    pending.delete(id);
    if (settle(slot, { decision: 'deny', ...(cleanReason ? { reason: cleanReason } : {}), byUser: true })) {
      broadcast({ type: 'permission:resolved', id, decision: 'deny' });
      notifyPermissionSettled({ id, sessionId: slot.request.sessionId, decision: 'deny', kind: 'subagent_spawn', source: 'user' });
    }
    return res.json({ ok: true });
  }

  if (isAutoDenial) {
    const wantAlways = req.body?.always === true;
    // ④ 事后拦截卡禁止持久化校验（409）：明确拒写盘并保留卡片。
    if (decision === 'allow' && wantAlways && (slot.request.noAlways === true || slot.request.suppressAlwaysAllowRule === true)) {
      return res.status(409).json({
        ok: false,
        code: 'ALWAYS_ALLOW_SUPPRESSED',
        error: slot.request.noAlwaysReason || '该操作禁止写入永久放行规则，仅支持本次放行',
      });
    }
    const entryGen = getAutoDenialSessionGen(slot.request.sessionId);
    const isStillActive = () => pending.get(id) === slot
      && !slot.settled
      && getAutoDenialSessionGen(slot.request.sessionId) === entryGen;
    slot.resolving = true;
    if (decision === 'allow' && sidKey) resolvingAutoDenialSessions.add(sidKey);
    let outcome;
    try {
      outcome = typeof slot.onRespond === 'function'
        ? await slot.onRespond({ decision, always: wantAlways, reason: req.body?.reason || null, isStillActive })
        : { autoContinue: false };
    } catch (err) {
      slot.resolving = false;
      const status = Number.isInteger(err?.status) ? err.status : 500;
      return res.status(status).json({
        ok: false,
        ...(err?.code ? { code: err.code } : {}),
        error: err?.message || '处理自动模式拦截操作失败',
      });
    } finally {
      if (decision === 'allow' && sidKey) resolvingAutoDenialSessions.delete(sidKey);
    }
    // 异步窗口内卡片已被并发撤除或会话已清场：中止结算，若卡片仍滞留 pending 表则立刻清理并广播终态，幂等返回不续跑。
    if (outcome?.stale === true || !isStillActive()) {
      slot.resolving = false;
      if (pending.get(id) === slot) {
        pending.delete(id);
        if (settle(slot, { decision: 'deny', reason: '状态已变更' })) {
          broadcast({ type: 'permission:resolved', id, decision: 'deny' });
        }
      }
      return res.json({ ok: true, alreadyResolved: true, autoContinue: false });
    }
    pending.delete(id);
    if (settle(slot, { decision, reason: req.body?.reason || null, always: wantAlways, byUser: true })) {
      broadcast({ type: 'permission:resolved', id, decision });
    }
    if (outcome?.autoContinue === true) {
      supersedeOtherAutoDenialsForSession(slot.request.sessionId, id);
    }
    return res.json({ ok: true, decision, ...outcome });
  }

  const reason = req.body?.reason || null;
  const updatedInput = req.body?.updatedInput;
  // 阻塞式卡命中强制确认 / noAlways / suppressAlwaysAllowRule / autoModeUnchecked / permissions.ask 规则时强制剥离 always，按仅本次放行处理。
  const always = req.body?.always === true
    && slot.request?.forcedConfirm !== true
    && slot.request?.noAlways !== true
    && slot.request?.suppressAlwaysAllowRule !== true
    && slot.request?.autoModeUnchecked !== true
    && slot.request?.decisionReasonType !== 'rule';
  const authorizeDir = ['session', 'permanent'].includes(req.body?.authorizeDir) ? req.body.authorizeDir : undefined;
  // content:kind 卡的结构化作答 —— elicitation 的表单值 / dialog 的 {result}。
  // byUser:标记这个终态来自用户界面(而非停止清卡/上游撤单)。kind 卡的翻译函数据此
  // 区分「明确拒绝」与「未作答」,两者对 MCP 服务器和 CLI 是不同语义。授权卡忽略这两个字段。
  const content = (req.body?.content && typeof req.body.content === 'object') ? req.body.content : undefined;
  const clampPlanExitToDefault = shouldClampPlanExitToDefault(req);
  pending.delete(id);
  // settle 返回 false = res close 抢先广播过 timeout:不再补播 allow,保持单一终态。
  if (settle(slot, { decision, reason, updatedInput, always, authorizeDir, content, byUser: true, clampPlanExitToDefault })) {
    broadcast({ type: 'permission:resolved', id, decision });
    notifyPermissionSettled({ id, sessionId: slot.request.sessionId, decision, kind: slot.request.kind || 'permission', source: 'user' });
  }
  res.json({ ok: true });
});

/**
 * GET /api/permissions/pending — for a freshly-loaded client that missed the
 * WS broadcast (refresh while a permission was waiting).
 * r31:对所有已认证请求一律带 nonce(见文件头威胁模型)。旧实现用 isLocalReq 对非本机
 * 剥离,导致 LAN 客户端刷新补拉后卡片无 nonce → respond 403 → 撤卡 → 对账补回 → 死循环。
 * r316:阻塞式确认卡始终排在非阻塞事后拦截卡（kind: 'auto_denial'）之前，同类保持原到达顺序。
 */
router.get('/permissions/pending', (req, res) => {
  const list = [];
  for (const slot of pending.values()) {
    list.push({ ...slot.request, nonce: slot.nonce });
  }
  list.sort((a, b) => Number(a.kind === 'auto_denial') - Number(b.kind === 'auto_denial'));
  res.json({ items: list });
});

/**
 * Internal helper used by chat.js when a CLI process exits — drop any pending
 * requests for that session so the hook bridge times out cleanly instead of
 * hanging forever.
 */
/**
 * A1 切档重裁:用户中途切权限档位后,按新档对该会话已 pending 的请求重新自动裁决
 * (chat.js POST /chat/permission-mode 调用,decide = autoDecide 按新档柯里化)。
 * decide(request) 返回 { decision:'allow'|'deny', reason?, authorizeDir? } 或 null(留卡等人)。
 * 非 null 走既有 pending.delete + settle + broadcast 路径 —— 与用户手答完全同构,天然幂等:
 * 用户在途手答先到的话条目已不在表里,重裁不会二次 settle(先答先赢)。
 */
export function resolvePendingForSession(sessionId, decide, { allowedProcIds = null } = {}) {
  const procFilter = allowedProcIds instanceof Set ? allowedProcIds : null;
  const sidKey = normalizeSessionKey(sessionId);
  for (const [id, slot] of pending.entries()) {
    const slotSid = slot.request.sessionId;
    const match = sidKey ? normalizeSessionKey(slotSid) === sidKey : slotSid === sessionId;
    if (!match) continue;
    if (procFilter && slot.request.procId && !procFilter.has(slot.request.procId)) continue;
    // 切档只重裁工具授权与子代理审批卡。其余 kind 卡(MCP 表单 / CLI 对话框 / auto_denial)不经 decide。
    if (slot.request.kind && slot.request.kind !== 'subagent_spawn') continue;
    let verdict = null;
    try { verdict = decide(slot.request); } catch { verdict = null; }
    if (!verdict || !verdict.decision) continue;
    const decision = verdict.decision === 'allow' ? 'allow' : 'deny';
    pending.delete(id);
    // 与 respond 端点一致:settle 返回 false = res close 已抢先播过终态,不再补播,保持单一终态。
    if (settle(slot, {
      decision,
      reason: verdict.reason || null,
      ...(verdict.authorizeDir ? { authorizeDir: verdict.authorizeDir } : {}),
    })) {
      broadcast({ type: 'permission:resolved', id, decision });
      notifyPermissionSettled({ id, sessionId: slot.request.sessionId, decision, kind: slot.request.kind || 'permission', source: 'mode_switch' });
    }
  }
}

export function dropPendingForProc(procId, reason = '进程已中止', { skipAutoDenial = false } = {}) {
  if (!procId) return 0;
  let dropped = 0;
  for (const [id, slot] of pending.entries()) {
    if (slot.request?.procId === procId) {
      if (skipAutoDenial && slot.request?.kind === 'auto_denial') continue;
      pending.delete(id);
      dropped += 1;
      if (settle(slot, { decision: 'deny', reason })) {
        broadcast({ type: 'permission:resolved', id, decision: 'deny' });
      }
    }
  }
  return dropped;
}

export function dropPendingForSession(sessionId, { onlyUnowned = false, skipAutoDenial = false, reason = 'CLI 进程已退出' } = {}) {
  const sidKey = normalizeSessionKey(sessionId);
  for (const [id, slot] of pending.entries()) {
    const slotSid = slot.request.sessionId;
    const match = sidKey ? normalizeSessionKey(slotSid) === sidKey : slotSid === sessionId;
    if (!match) continue;
    if (onlyUnowned && slot.request.procId) continue;
    if (skipAutoDenial && slot.request.kind === 'auto_denial') continue;
    pending.delete(id);
    if (settle(slot, { decision: 'deny', reason })) {
      broadcast({ type: 'permission:resolved', id, decision: 'deny' });
    }
  }
}

/** r316: 撤除某会话所有挂起的 auto_denial 事后拦截操作卡。 */
export function dropAutoDenialsForSession(sessionId, reason = '已取消') {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return 0;
  let dropped = 0;
  for (const [id, slot] of pending.entries()) {
    if (slot.request?.kind !== 'auto_denial') continue;
    if (normalizeSessionKey(slot.request?.sessionId) !== sidKey) continue;
    pending.delete(id);
    dropped += 1;
    if (settle(slot, { decision: 'deny', reason })) {
      broadcast({ type: 'permission:resolved', id, decision: 'deny' });
    }
  }
  return dropped;
}

/** r316: 撤除同会话除 keepId 外其余仍未决的 auto_denial 卡，广播 decision: 'superseded'。 */
export function supersedeOtherAutoDenialsForSession(sessionId, keepId) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return 0;
  let dropped = 0;
  for (const [id, slot] of pending.entries()) {
    if (id === keepId || slot.request?.kind !== 'auto_denial') continue;
    if (normalizeSessionKey(slot.request?.sessionId) !== sidKey) continue;
    pending.delete(id);
    dropped += 1;
    if (settle(slot, { decision: 'superseded', reason: '同会话另一项拦截已放行续跑' })) {
      broadcast({ type: 'permission:resolved', id, decision: 'superseded' });
    }
  }
  return dropped;
}

/** r316: 全局撤除全部挂起的 auto_denial 事后拦截卡（如切换 provider）。 */
export function dropAllAutoDenials(reason = '服务商已切换') {
  let dropped = 0;
  for (const [id, slot] of pending.entries()) {
    if (slot.request?.kind !== 'auto_denial') continue;
    pending.delete(id);
    dropped += 1;
    if (settle(slot, { decision: 'deny', reason })) {
      broadcast({ type: 'permission:resolved', id, decision: 'deny' });
    }
  }
  return dropped;
}

/** r358: 停服统一释放全部未决授权卡片（含挂起 HTTP 响应与 Promise）及全部自动模式事后拦截状态，逐条容错。 */
export function dropAllPending(reason = '服务正在关闭') {
  let dropped = 0;
  for (const [id, slot] of [...pending.entries()]) {
    try {
      pending.delete(id);
      dropped += 1;
      if (settle(slot, { decision: 'deny', reason })) {
        broadcast({ type: 'permission:resolved', id, decision: 'deny' });
      }
    } catch {}
  }
  try { revokeAllAutoDenialState(); } catch {}
  return dropped;
}

export default router;
