// r216:消息编号(messageUuid)的页面侧共用件 —— 发送(App.jsx handleSend)、回滚(handleRollback)、回到检查点
// (restoreCheckpoint)、后台发送(backgroundDrain.js)四处共用。页面为每次带气泡的发送生成一个编号,命令行把它原样写成
// 这条消息提问行的 uuid;回滚、回到检查点、挑文件快照都按编号定位,不再拿发送设备的时间与会话记录里的时间比。
// 格式与服务端 server/utils/message-anchor.js 同一份约定(接口文件 3.0)。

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
 * 发送这条消息之前离它最近的一条用户消息的记录编号(回滚时证明「这条本来就不在会话记录里」用)。在推入本条气泡之前调用:
 * 先在本窗格本地消息里从后往前、再在已载入的历史消息里从后往前,找第一条 type === 'user' 的消息,取 recordUuidOf。
 * 草稿(还没有 sessionId)由调用方直接记 null,不调这里。
 * 取到的编号不符合 1–128 位字母、数字、_、- 时也为 null:服务端对这种值一律回 400(快照请求会因此拍不成),不如不带。
 */
export function prevPromptUuidOf(localMessages, persistedMessages) {
  for (const list of [localMessages, persistedMessages]) {
    if (!Array.isArray(list)) continue;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (m && m.type === 'user') {
        const id = recordUuidOf(m);
        return isRefId(id) ? id : null;
      }
    }
  }
  return null;
}

/**
 * 回滚的裁剪锚点:uuid 不以 chat- 开头 → { uuid };否则有 messageUuid → { uuid: messageUuid }(有 prevPromptUuid 时一并带);
 * 都没有 → null(调用方不发裁剪请求,按「找不到这条消息」失败处理)。任何情形都不发 fromTimestamp。
 */
export function trimAnchorForMessage(msg) {
  const uuid = msg?.uuid;
  if (typeof uuid === 'string' && uuid && !isLocalUuid(uuid)) return { uuid };
  const messageUuid = msg?.messageUuid;
  if (typeof messageUuid !== 'string' || !messageUuid) return null;
  return msg.prevPromptUuid ? { uuid: messageUuid, prevPromptUuid: msg.prevPromptUuid } : { uuid: messageUuid };
}

/**
 * 回到检查点的裁剪锚点:条目有 messageUuid(修复后新存的)→ { uuid }(有 prevPromptUuid 时一并带);否则有 entry.ts
 * (旧条目、手动快照)→ { fromTimestamp },与修复前相同;都没有(或时间不合法)→ null,不裁剪。
 */
export function trimAnchorForCheckpoint(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.messageUuid === 'string' && entry.messageUuid) {
    return entry.prevPromptUuid ? { uuid: entry.messageUuid, prevPromptUuid: entry.prevPromptUuid } : { uuid: entry.messageUuid };
  }
  if (entry.ts) {
    const t = new Date(entry.ts);
    if (Number.isFinite(t.getTime())) return { fromTimestamp: t.toISOString() };
  }
  return null;
}

/**
 * 挑文件快照(GET /api/checkpoints/:sid/resolve)的查询参数:uuid = recordUuidOf(msg)、text、before=true;只有 uuid 不以
 * chat- 开头时才带 timestamp(此时它是会话记录里的时间;在途气泡的时间是发送设备的时钟,不带)。
 * 记录编号不符合 1–128 位字母、数字、_、- 时不带 uuid(服务端对这种值回 400,带上只会挑不到快照)。
 */
export function checkpointResolveParams(msg) {
  const params = new URLSearchParams();
  const uuid = recordUuidOf(msg);
  if (isRefId(uuid)) params.set('uuid', uuid);
  const persisted = typeof msg?.uuid === 'string' && msg.uuid && !isLocalUuid(msg.uuid);
  if (persisted && msg.timestamp) params.set('timestamp', msg.timestamp);
  if (msg?.text) params.set('text', msg.text);
  // before=true:回滚语义是「回到这条消息之前」,不能选到它之后的快照。
  params.set('before', 'true');
  return params;
}

// ── 交付登记 ──────────────────────────────────────────────────────────────────────
// 每次带气泡的发送登记一条;回退在途气泡时先撤回(withdrawDelivery),还停在 POST /api/chat 之前的那次发送在交付门
// (waitDeliveryGate)前等裁剪结果:裁剪成功 → 不发;裁剪失败 → 照常发出。已经发出 POST 的由服务端撤回登记兜住。
// 页面级(所有窗格共用一份):分屏两格开着同一会话时,另一格的回到检查点也能拦下这一格还没发出的那次发送。
const deliveries = new Map(); // messageUuid → { pending: 未 settle 的撤回数, withdrawn: 是否已有一次裁剪成功, waiters: [] }

function releaseWaiters(entry) {
  const go = !entry.withdrawn;
  for (const resolve of entry.waiters.splice(0)) resolve(go);
}

/** 登记一次交付(生成编号时调)。 */
export function trackDelivery(uuid) {
  if (!uuid) return;
  deliveries.set(uuid, { pending: 0, withdrawn: false, waiters: [] });
}

/**
 * 交付门:发出 POST /api/chat 之前 await 它。返回 true = 照常发出;false = 已被回退撤回,不发。
 * 没登记过(或已注销)的编号立即返回 true;有撤回在等裁剪结果时等到 settle。
 */
export function waitDeliveryGate(uuid) {
  const entry = uuid ? deliveries.get(uuid) : null;
  if (!entry) return Promise.resolve(true);
  if (entry.withdrawn) return Promise.resolve(false);
  if (entry.pending === 0) return Promise.resolve(true);
  return new Promise((resolve) => { entry.waiters.push(resolve); });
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
