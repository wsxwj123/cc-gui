// r216:消息编号(messageUuid)的页面侧共用件 —— 发送(App.jsx handleSend)、回滚(handleRollback)、回到检查点
// (restoreCheckpoint)、后台发送(backgroundDrain.js)四处共用。页面为每次带气泡的发送生成一个编号,命令行把它原样写成
// 这条消息提问行的 uuid;回滚、回到检查点、挑文件快照都按编号定位,不再拿发送设备的时间与会话记录里的时间比。
// 格式与服务端 server/utils/message-anchor.js 同一份约定(接口文件 3.0)。
import { isInterruptMarker } from './localNotice.js';

const REF_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const isRefId = (v) => typeof v === 'string' && REF_ID_RE.test(v);
const isLocalUuid = (uuid) => typeof uuid === 'string' && uuid.startsWith('chat-');

/**
 * 新的消息编号:小写第 4 版 UUID。用 crypto.getRandomValues 拼 —— crypto.randomUUID 只在安全上下文里有,局域网
 * http://<地址>:端口 访问时没有它(utils/xsession.js 的界面实例标识同样的写法)。不读时钟,设备时钟偏差影响不到它。
 */
export function newMessageUuid() {
  const bytes = new Uint8Array(16);
  try { globalThis.crypto.getRandomValues(bytes); } catch { for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256); }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // 版本 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // 变体 10xx
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 这条消息在会话记录里的编号:uuid 不以 chat- 开头时取 uuid(已写进记录的编号优先);否则取 messageUuid;都没有为 null。
 */
export function recordUuidOf(msg) {
  const uuid = msg?.uuid;
  if (typeof uuid === 'string' && uuid && !isLocalUuid(uuid)) return uuid;
  const messageUuid = msg?.messageUuid;
  return typeof messageUuid === 'string' && messageUuid ? messageUuid : null;
}

/**
 * 回滚的裁剪锚点:uuid 不以 chat- 开头 → { uuid };否则有 messageUuid → { uuid: messageUuid };都没有 → null(调用方不发裁剪
 * 请求,按「找不到这条消息」失败处理)。任何情形都不发 fromTimestamp。r217:不再带 prevPromptUuid(「本来就不在」改由服务端的
 * 交付账本判定)。
 */
export function trimAnchorForMessage(msg) {
  const uuid = msg?.uuid;
  if (typeof uuid === 'string' && uuid && !isLocalUuid(uuid)) return { uuid };
  const messageUuid = msg?.messageUuid;
  if (typeof messageUuid !== 'string' || !messageUuid) return null;
  return { uuid: messageUuid };
}

/**
 * 回到检查点的裁剪锚点:条目有 messageUuid(r216 起新存的)→ { uuid };否则有 entry.ts(旧条目、手动快照)→ { fromTimestamp };
 * 都没有(或时间不合法)→ null,不裁剪。r217:不再带 prevPromptUuid。
 */
export function trimAnchorForCheckpoint(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.messageUuid === 'string' && entry.messageUuid) return { uuid: entry.messageUuid };
  if (entry.ts) {
    const t = new Date(entry.ts);
    if (Number.isFinite(t.getTime())) return { fromTimestamp: t.toISOString() };
  }
  return null;
}

// r217:回退时页面告诉服务端两件事(接口 3.2):seenUuids = 页面显示过的、目标及其后的用户消息编号(服务端据此拒绝回退
// 页面还没显示的新内容);withdrawUuids = 目标及其后、本页面发出还没写进记录的气泡编号(停回合时先撤回)。
export const SEEN_UUIDS_MAX = 500;
export const WITHDRAW_UUIDS_MAX = 64;
const MSG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const SENTINEL_MSG_IDS = new Set(['reattach-tail', 'streaming']);
const STREAMING_SENTINEL_RE = /^streaming-\d+$/;
function collectNormIds(obj) {
  const out = new Set();
  if (!obj || typeof obj !== 'object') return out;
  for (const raw of [obj.uuid, obj.messageUuid, obj.steerUuid]) {
    if (typeof raw !== 'string') continue;
    const k = raw.trim().toLowerCase();
    if (!k || SENTINEL_MSG_IDS.has(k) || STREAMING_SENTINEL_RE.test(k)) continue;
    out.add(k);
  }
  return out;
}

/** m 是不是 target 这条消息:同一个对象,或 uuid/messageUuid/steerUuid 归一化非空集合存在全等交集(排除渲染哨兵)。 */
export function isSameMessage(m, target) {
  if (!m || !target) return false;
  if (m === target) return true;
  const a = collectNormIds(m);
  if (a.size === 0) return false;
  const b = collectNormIds(target);
  if (b.size === 0) return false;
  for (const id of a) {
    if (b.has(id)) return true;
  }
  return false;
}

/** 目标(steered 的并入气泡)在 steers 里的下标:按它的 uuid 或 steerUuid 与条目的 steerId 比(不分大小写);不是并入气泡或找不到 → -1。 */
function liveSteerIndex(targetMsg, steers) {
  if (targetMsg?.steered !== true) return -1;
  const targetIds = [targetMsg.uuid, targetMsg.steerUuid]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim().toLowerCase());
  if (!targetIds.length) return -1;
  return steers.findIndex((s) => typeof s?.steerId === 'string' && targetIds.includes(s.steerId.trim().toLowerCase()));
}

/**
 * seenUuids:目标及其后、本窗格显示的每条用户消息的编号(读历史得到的用 uuid;在途气泡用 messageUuid;并入气泡的 uuid 就是交给
 * 命令行时的编号 —— 都是 recordUuidOf),按显示顺序(先已载入的历史、再本地消息)去重。目标在历史里 → 从它起的历史加全部本地消息;
 * 只在本地消息里 → 从它起的本地消息;两处都找不到 → null。不符合 1–128 位字母、数字、_、- 的编号不带(服务端对它整个回 400);
 * 一个都没有、或超过 500 个 → null(不给)。
 * r217(接口 3.2):liveSteers(可省略)与 withdrawUuidsFrom 的第三个参数是同一份(已被并入接口接受、读历史里还没有的并入条目
 * { steerId },按显示顺序)。这类气泡画在正在跑的那一轮里,排在全部本地消息之后:目标在历史或本地列表里 → 上面的结果之后接上
 * 全部并入编号;两处都找不到、而目标是其中一条并入气泡(steered)→ 它及其后的并入编号;否则仍为 null。合计照样按显示顺序去重、
 * 超过 500 个不给。不传 liveSteers 时结果与改动前相同。
 */
export function seenUuidsFrom(targetMsg, localMessages, persistedMessages, liveSteers) {
  const local = Array.isArray(localMessages) ? localMessages : [];
  const persisted = Array.isArray(persistedMessages) ? persistedMessages : [];
  if (!targetMsg) return null;
  const steers = Array.isArray(liveSteers) ? liveSteers : [];
  // 并入气泡的 uuid 就是并入编号(交给命令行时的编号),与 App.jsx renderSteerBubble 画气泡时同一个取法。
  const steerBubblesFrom = (from) => steers.slice(from).map((s) => ({ type: 'user', uuid: s?.steerId }));
  let shown;
  const pi = persisted.findIndex((m) => isSameMessage(m, targetMsg));
  if (pi !== -1) shown = [...persisted.slice(pi), ...local, ...steerBubblesFrom(0)];
  else {
    const li = local.findIndex((m) => isSameMessage(m, targetMsg));
    if (li !== -1) shown = [...local.slice(li), ...steerBubblesFrom(0)];
    else {
      const si = liveSteerIndex(targetMsg, steers);
      if (si === -1) return null;
      shown = steerBubblesFrom(si);
    }
  }
  const ids = [];
  const seenLower = new Set();
  for (const m of shown) {
    if (m?.type !== 'user') continue;
    const id = recordUuidOf(m);
    const low = typeof id === 'string' ? id.toLowerCase() : '';
    if (isRefId(id) && !seenLower.has(low)) {
      seenLower.add(low);
      ids.push(id);
    }
  }
  return ids.length === 0 || ids.length > SEEN_UUIDS_MAX ? null : ids;
}

/**
 * withdrawUuids:目标及其后、本页面发出、uuid 仍以 chat- 开头且有 messageUuid 的用户气泡的 messageUuid(服务端只收小写第 4 版
 * 编号,别的不带),按顺序去重,最多 64 个;一个都没有 → null。目标在本地消息里 → 从它起;不在本地消息里:目标是已写进记录的消息
 * (本地消息都排在它之后)→ 全部本地消息;目标本身是在途气泡(本地列表里已找不到它)→ 只看它自己。
 * r217(接口 3.2):另加目标及其后、已被并入接口接受而读历史里还没有的并入气泡的并入编号。liveSteers 为这类并入条目
 * ({ steerId },按显示顺序;可省略)—— 它们画在正在跑的那一轮里,排在全部本地消息之后:目标就是其中一条 → 只取它及其后的
 * 并入(本地消息都在它之前,不带);否则全部带上。两部分合计最多 64 个。
 */
export function withdrawUuidsFrom(targetMsg, localMessages, liveSteers) {
  const local = Array.isArray(localMessages) ? localMessages : [];
  const steers = Array.isArray(liveSteers) ? liveSteers : [];
  if (!targetMsg) return null;
  const si = liveSteerIndex(targetMsg, steers);
  let candidates = [];
  if (si === -1) {
    const li = local.findIndex((m) => isSameMessage(m, targetMsg));
    candidates = li !== -1 ? local.slice(li) : (isLocalUuid(targetMsg.uuid) ? [targetMsg] : local);
  }
  const ids = [];
  for (const m of candidates) {
    if (m?.type !== 'user' || !isLocalUuid(m.uuid) || !MSG_UUID_RE.test(m.messageUuid || '')) continue;
    if (!ids.includes(m.messageUuid)) ids.push(m.messageUuid);
    if (ids.length >= WITHDRAW_UUIDS_MAX) break;
  }
  for (const s of steers.slice(Math.max(si, 0))) {
    if (ids.length >= WITHDRAW_UUIDS_MAX) break;
    const id = s?.steerId;
    if (MSG_UUID_RE.test(id || '') && !ids.includes(id)) ids.push(id);
  }
  return ids.length ? ids : null;
}

// ── 交付登记 ──────────────────────────────────────────────────────────────────────
// 每次带气泡的发送登记一条;回退在途气泡时先撤回(withdrawDelivery),还停在 POST /api/chat 之前的那次发送在交付门
// (waitDeliveryGate)前等裁剪结果:裁剪成功 → 不发;裁剪失败 → 照常发出。已经发出 POST 的由服务端撤回登记兜住。
// 页面级(所有窗格共用一份):分屏两格开着同一会话时,另一格的回到检查点也能拦下这一格还没发出的那次发送。
const deliveries = new Map(); // messageUuid → { pending: 未 settle 的撤回数, withdrawn: 是否已有一次裁剪成功, waiters: [{ resolve, timer }] }

// r265(R216-3):交付门兜底超时(避免远端回退请求异常挂起时发送门永不释放)。
export const DELIVERY_GATE_TIMEOUT_MS = 30_000;

function releaseWaiters(entry) {
  const go = !entry.withdrawn;
  for (const w of entry.waiters.splice(0)) {
    if (w.timer) clearTimeout(w.timer);
    w.resolve(go);
  }
}

/** 登记一次交付(生成编号时调)。 */
export function trackDelivery(uuid) {
  if (!uuid) return;
  deliveries.set(uuid, { pending: 0, withdrawn: false, waiters: [] });
}

/** 只读查询:这条消息是否已被本页面主动撤回(裁剪成功)。 */
export function isLocallyWithdrawn(uuid) {
  return Boolean(uuid && deliveries.get(uuid)?.withdrawn);
}

/** 只读查询:这条消息是否已在本页面发起或完成撤回(含裁剪进行中的 pending 态,避免 409 竞态误报「已在别处回退」)。 */
export function hasLocalWithdrawal(uuid) {
  const entry = uuid ? deliveries.get(uuid) : null;
  return Boolean(entry && (entry.withdrawn === true || entry.pending > 0));
}

/**
 * 交付门:发出 POST /api/chat 之前 await 它。返回 true = 照常发出;false = 已被回退撤回或兜底超时,不发。
 * 没登记过(或已注销)的编号立即返回 true;有撤回在等裁剪结果时等到 settle 或 timeoutMs 到期。
 */
export function waitDeliveryGate(uuid, { timeoutMs = DELIVERY_GATE_TIMEOUT_MS } = {}) {
  const entry = uuid ? deliveries.get(uuid) : null;
  if (!entry) return Promise.resolve(true);
  if (entry.withdrawn) return Promise.resolve(false);
  if (entry.pending === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const waiter = { resolve, timer: null };
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        waiter.timer = null;
        const idx = entry.waiters.indexOf(waiter);
        if (idx !== -1) entry.waiters.splice(idx, 1);
        resolve(false);
      }, timeoutMs);
    }
    entry.waiters.push(waiter);
  });
}

/**
 * 撤回还没交付的发送(回退 / 回到检查点在停回合之前调)。返回 { settle(withdrawn) }:裁剪结束后 settle(true)(裁剪成功,
 * 含「本来就不在」)或 settle(false)(裁剪失败或没有发裁剪请求)。只认第一次 settle;没登记过的编号 settle 什么都不做。
 * 有一次 settle(true) 就不再放行;同一编号同时有几次撤回时,全都 settle(false) 才放行。
 */
export function withdrawDelivery(uuid) {
  const entry = uuid ? deliveries.get(uuid) : null;
  if (!entry) return { settle() {} };
  entry.pending += 1;
  let settled = false;
  return {
    settle(withdrawn) {
      if (settled) return;
      settled = true;
      entry.pending -= 1;
      if (withdrawn === true) entry.withdrawn = true;
      if (entry.withdrawn || entry.pending === 0) releaseWaiters(entry);
    },
  };
}

/** 注销(发送结束,含任何出口)。之后的 waitDeliveryGate 立即放行,withdrawDelivery 不再登记。 */
export function untrackDelivery(uuid) {
  if (uuid) deliveries.delete(uuid);
}

/**
 * r352 M13: 判断一条消息是否为可作为重做/本轮提问锚点的有效真实用户提问。
 * 跳过打断标记（[Request interrupted...）、合成元记录（isMeta/isCompactSummary/localNotice）、
 * 纯 tool_result 记录及既无非空文本也无非空附件的空行；保留合法 steered 并入提问。
 */
export function isValidRetryUserMessage(m) {
  if (!m || typeof m !== 'object' || m.type !== 'user') return false;
  if (isInterruptMarker(m)) return false;
  if (m.isMeta === true || m.isCompactSummary === true || m.localNotice != null) return false;

  const hasAttachments = Array.isArray(m.attachments) && m.attachments.length > 0;

  let textStr = '';
  if (Array.isArray(m.text)) {
    textStr = m.text.filter((t) => typeof t === 'string').join('').trim();
  } else if (typeof m.text === 'string') {
    textStr = m.text.trim();
  }

  if (Array.isArray(m.content)) {
    const allToolResult = m.content.length > 0
      && m.content.every((b) => b && typeof b === 'object' && b.type === 'tool_result');
    if (allToolResult && !textStr && !hasAttachments) return false;
    if (!textStr) {
      textStr = m.content
        .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('')
        .trim();
    }
  } else if (!textStr && typeof m.content === 'string') {
    textStr = m.content.trim();
  }

  if (m.toolUseResult && !textStr && !hasAttachments) return false;
  if (!textStr && !hasAttachments) return false;
  return true;
}

/**
 * r352 M13: 从消息列表中为指定 AI 回复 turnUuid 向前查找最近一条有效且具备非空锚点的真实用户提问。
 * 兼容 m.uuid || m.messageUuid；入口无效或找不到时返回 null。
 */
export function findRetryUserMessage(allMessages, turnUuid) {
  if (!Array.isArray(allMessages) || typeof turnUuid !== 'string' || !turnUuid.trim()) {
    return null;
  }
  const turnIdx = allMessages.findIndex((m) => m && m.uuid === turnUuid);
  if (turnIdx === -1) return null;
  for (let i = turnIdx - 1; i >= 0; i -= 1) {
    const cand = allMessages[i];
    if (!isValidRetryUserMessage(cand)) continue;
    const anchor = (typeof cand.uuid === 'string' && cand.uuid.trim())
      || (typeof cand.messageUuid === 'string' && cand.messageUuid.trim())
      || '';
    if (anchor) return cand;
  }
  return null;
}
