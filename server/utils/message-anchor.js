// r216:消息编号(messageUuid)的共用件 —— 格式、错误文案、交给命令行的用户消息对象、撤回登记。
// 发送(routes/chat.js)、对话回退与按分支读取(utils/session-branch.js、services/session-reader.js 等)、文件还原
// (routes/file-rewind.js 等)共用,正则与文案只此一份。
// 放在 utils 而不放进某个路由:session-history.js 已导入 chat.js,撤回登记若放进其中之一会形成循环导入。

// 页面为每次带气泡的发送新生成的编号:小写第 4 版 UUID。命令行(2.1.331)把它原样写成这条消息提问行的 uuid。
export const MESSAGE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// 引用一条已有记录的编号(prevPromptUuid、挑快照的 uuid 查询参数):会话记录里的编号形态不止 UUID,只限字符集与长度。
export const REF_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const MESSAGE_UUID_FORMAT_ERROR = 'messageUuid 必须是小写的第 4 版标准 UUID';
export const PREV_PROMPT_UUID_FORMAT_ERROR = 'prevPromptUuid 必须是 1 到 128 位字母、数字、_ 或 -';
export const PREV_PROMPT_UUID_WITH_TIMESTAMP_ERROR = 'prevPromptUuid 只能与 uuid 一起给';
export const ANCHOR_AMBIGUOUS_CODE = 'SESSION_ANCHOR_AMBIGUOUS';
export const ANCHOR_AMBIGUOUS_ERROR = '会话里有多条记录用了这个编号,为免截错没有裁剪';
export const MESSAGE_WITHDRAWN_CODE = 'CHAT_MESSAGE_WITHDRAWN';
export const MESSAGE_WITHDRAWN_ERROR = '这条消息已经回退，没有交给命令行';

/** 「不给」= undefined 或 null;其余任何值(含空字符串)都要过格式校验。 */
export function isGiven(value) {
  return value !== undefined && value !== null;
}

/** 给了且符合 MESSAGE_UUID_RE。 */
export function isMessageUuid(value) {
  return typeof value === 'string' && MESSAGE_UUID_RE.test(value);
}

/** 给了且符合 REF_ID_RE。 */
export function isRefId(value) {
  return typeof value === 'string' && REF_ID_RE.test(value);
}

/**
 * 交给命令行的用户消息对象(冷启动与复用常驻进程两处推入共用)。
 * 带合法编号时多一个 uuid 字段,命令行用它作提问行编号;humanOrigin=true 时附加
 * origin:{ kind:'human' }(自动续跑用);均不带时与改动前逐字相同。
 */
export function userTurnMessage(content, messageUuid, { humanOrigin = false } = {}) {
  const message = { type: 'user', message: { role: 'user', content } };
  if (isMessageUuid(messageUuid)) message.uuid = messageUuid;
  if (humanOrigin === true) message.origin = { kind: 'human' };
  return message;
}

// ── 撤回登记 ────────────────────────────────────────────────────────────────
// 一次回退判定某条消息「本来就不在会话记录里」后登记它的编号;之后用这个编号的发送一律 409、不交给命令行。
// 只在内存里(服务端重启即清空:那之前发出的旧请求带旧服务实例标识,会被 TURN_SERVER_CHANGED 拦下)。
// 最多留 2000 条、24 小时过期。Map 按登记顺序排列,重复登记先删后插,所以最早过期的总在最前面。
const WITHDRAWN_MAX = 2000;
const WITHDRAWN_TTL_MS = 24 * 60 * 60 * 1000;
const withdrawnAt = new Map(); // messageUuid → 登记时刻(毫秒)

function pruneWithdrawn(now) {
  for (const [uuid, at] of withdrawnAt) {
    if (now - at < WITHDRAWN_TTL_MS) break;
    withdrawnAt.delete(uuid);
  }
  while (withdrawnAt.size > WITHDRAWN_MAX) withdrawnAt.delete(withdrawnAt.keys().next().value);
}

/**
 * 登记撤回。只收符合 MESSAGE_UUID_RE 的编号:发送接口只接受这种格式,别的值登记了也永远查不到,
 * 只会占内存(裁剪锚点的 uuid 没有长度上限)。返回是否登记。now 只供单测注入时刻。
 */
export function markMessageWithdrawn(uuid, now = Date.now()) {
  if (!isMessageUuid(uuid)) return false;
  withdrawnAt.delete(uuid);
  withdrawnAt.set(uuid, now);
  pruneWithdrawn(now);
  return true;
}

/** 这个编号是否已登记撤回且未过期。now 只供单测注入时刻。 */
export function isMessageWithdrawn(uuid, now = Date.now()) {
  if (!isMessageUuid(uuid)) return false;
  const at = withdrawnAt.get(uuid);
  if (at === undefined) return false;
  if (now - at >= WITHDRAWN_TTL_MS) {
    withdrawnAt.delete(uuid);
    return false;
  }
  return true;
}

/** 409 CHAT_MESSAGE_WITHDRAWN 的应答体(只有这三个字段)。 */
export function messageWithdrawnBody() {
  return { ok: false, code: MESSAGE_WITHDRAWN_CODE, error: MESSAGE_WITHDRAWN_ERROR };
}

// 单测用:清空撤回登记、读当前条数(不给产品路径用)。
export function __resetMessageWithdrawals() {
  withdrawnAt.clear();
}
export function __messageWithdrawalCount() {
  return withdrawnAt.size;
}
