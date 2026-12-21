// r223:排队改用命令行自带的消息队列 —— 页面侧的四个接口请求封装(接口 3.1–3.4,另含沿用的 /api/chat/steer)与纯决策函数
// (接口 3.9.7、3.9.10、3.11)。请求封装只发请求、不改任何状态;决策函数是纯函数,状态库(stores/sessionStore.js)按结论改写条目。
// 单独成文件:App.jsx 已近 1.5 万行,决策要能单测(tests/unit/check-r223-native-queue-pure.mjs)。
import { newMessageUuid } from './messageAnchor.js';
import { isDelivered } from './steerQueue.js';

// 接口 3.9.10 的超时(毫秒)。
export const QUEUE_TIMEOUTS = Object.freeze({ deliver: 4000, withdraw: 4000, promote: 6000, status: 8000, steer: 4000 });
// 接口 3.9.7:待核对条目保持时 5000 毫秒后再查;除 busyBy:'cli' 外连续 12 次仍保持 → 转人工复核;
// r223-1:单条目总等待时长达到 10 分钟时,无论 busyBy 为何(含 'cli'/'backend')一律转人工复核,防止旧版 CLI 永久挂死。
export const RECONCILE_RETRY_MS = 5000;
export const RECONCILE_HOLD_LIMIT = 12;
export const RECONCILE_MAX_WAIT_MS = 10 * 60 * 1000;
// 接口 3.2 / 3.4:一次最多 64 个编号。
export const QUEUE_UUIDS_MAX = 64;

// 页面写出的提示文字(接口 3.9.4、3.9.7、3.9.10,逐字)。
export const QUEUE_NOTICE = Object.freeze({
  // 第二批第 25 条:带 fromReconcile 的本地待发条目点 ⚡ / Cmd+Enter,再核结论既不是可发也不是已处理时(逐字,没有句号)。
  reconcilePending: '这条消息正在核对是否已经发出，核对完成前不能并入',
  steerNoTurn: '当前没有可并入的回合，消息仍在队列中。',
  started: '这条消息命令行已经开始处理，不能再取回。',
  withdrawUnconfirmed: '没能确认取回结果，正在核对。',
  promoteRejected: '并入请求被拒绝，消息仍在队列中。',
  reconcileDeleteConfirm: '这条消息可能已经交给命令行。删除只去掉排队栏里的副本，命令行仍可能处理它。',
  reconcileDeleteStarted: '这条消息命令行已经开始处理。',
  reviewUnconfirmed: '这条消息交给命令行后没能确认是否已经处理；请先查看会话记录，再决定重发或删除。',
});

// 新交付编号:小写第 4 版 UUID(接口 3.0 MSG_UUID)。不用 crypto.randomUUID —— 局域网 http 访问不是安全上下文,没有它,
// 而 createQueueId 在那时退回的「前缀-时刻-随机串」不合 MSG_UUID,交付会被 400。
export const newDeliveryUuid = () => newMessageUuid();

// 条目的全部交付编号:当前编号在前,其后是还没确认撤回的旧编号(接口 3.9.4「全部编号(uuid 与 prev)」),去重。
export function deliveryUuids(item) {
  if (!isDelivered(item)) return [];
  const prev = Array.isArray(item.delivery.prev) ? item.delivery.prev.filter((id) => typeof id === 'string' && id) : [];
  return [...new Set([item.delivery.uuid, ...prev])];
}

// 人工复核条目「刷新核对」拿去比对会话记录的编号(第二批第 26 条):旧版并入编号(steerId)、当前交付编号与 prev、去掉 delivery 时
// 记下的旧编号(formerDeliveryUuids,第 15 条),转小写去重(会话记录一侧 persistedSteerKeys 也是小写)。
export function reviewEvidenceUuids(item) {
  if (!item || typeof item !== 'object') return [];
  const former = Array.isArray(item.formerDeliveryUuids) ? item.formerDeliveryUuids : [];
  const ids = [item.steerId ? String(item.steerId) : null, ...deliveryUuids(item), ...former];
  return [...new Set(ids.filter((id) => typeof id === 'string' && id).map((id) => id.toLowerCase()))];
}

// 统一的请求形态:{ status, body, networkError }。网络错误与超时(AbortSignal.timeout 覆盖到读完应答体)都是 networkError。
async function postJson(url, payload, timeoutMs) {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await r.json().catch(() => null);
    return { status: r.status, body, networkError: false };
  } catch {
    return { status: 0, body: null, networkError: true };
  }
}

const withOptionalEffort = (payload, effort) => (typeof effort === 'string' && effort ? { ...payload, effort } : payload);

export const requestDeliver = ({ sessionId, uuid, content, effort }) => postJson('/api/chat/queue', withOptionalEffort({ sessionId, uuid, content }, effort), QUEUE_TIMEOUTS.deliver);
export const requestWithdraw = ({ sessionId, uuids }) => postJson('/api/chat/queue/withdraw', { sessionId, uuids }, QUEUE_TIMEOUTS.withdraw);
export const requestPromote = ({ sessionId, uuid, newUuid, content, effort }) => postJson('/api/chat/queue/promote', withOptionalEffort({ sessionId, uuid, newUuid, content }, effort), QUEUE_TIMEOUTS.promote);
export const requestStatus = ({ sessionId, cwd, since, uuids }) => postJson('/api/chat/queue/status', { sessionId, cwd, since, uuids }, QUEUE_TIMEOUTS.status);
// Cmd/Ctrl+Enter 与本地待发队首的 ⚡ 沿用 /api/chat/steer(请求与应答不变,接口 3.12)。
export const requestSteer = ({ sessionId, uuid, content, effort }) => postJson('/api/chat/steer', withOptionalEffort({ sessionId, content, uuid }, effort), QUEUE_TIMEOUTS.steer);

// 3.2 的应答 → decideAfterWithdraw 的入参:只有 200 且 ok 的应答体算数,其余(500、网络错误、超时)为 null。
export const withdrawResultOf = (res) => (res && !res.networkError && res.status === 200 && res.body?.ok === true ? res.body : null);

const codeOf = (body) => (body && typeof body.code === 'string' ? body.code : '');

// 3.1(sending,mode:'later')的应答:200 → queued;409 no-active-turn / internal-turn / native-queue-unsupported(旧版命令行,
// 第二批第 24 条;按进程不再交付由状态库的交付器按应答里的 pid 记)→ local(本地待发);400 / 413 → review
// (转人工复核,delivery-rejected);其余(含 409 CHAT_MESSAGE_WITHDRAWN / queue-id-conflict、500、网络错误、超时,以及表里没写的
// 状态码)→ ambiguous(结果不明,核对撤回)。没有证据证明命令行没收到时一律按结果不明处理。
export function decideAfterDeliver({ status, body, networkError } = {}) {
  if (networkError) return 'ambiguous';
  if (status === 200) return body?.ok === true && body.accepted === true ? 'queued' : 'ambiguous';
  const code = codeOf(body);
  if (status === 409 && (code === 'no-active-turn' || code === 'internal-turn' || code === 'native-queue-unsupported')) return 'local';
  if (status === 400 || status === 413) return 'review';
  return 'ambiguous';
}

// /api/chat/steer(sending,mode:'now'):200 → steering;409 no-active-turn / steer-id-conflict、400、413 → local;
// 409 CHAT_MESSAGE_WITHDRAWN 与其余 → ambiguous。
export function decideAfterSteer({ status, body, networkError } = {}) {
  if (networkError) return 'ambiguous';
  if (status === 200) return body?.ok === true && body.accepted === true ? 'steering' : 'ambiguous';
  const code = codeOf(body);
  if (status === 409 && (code === 'no-active-turn' || code === 'steer-id-conflict')) return 'local';
  if (status === 400 || status === 413) return 'local';
  return 'ambiguous';
}

// 3.3 ⚡(withdrawing,uuid:U2、prev 含 U):200 → steering;409 queue-item-started → started;409 queue-withdraw-unconfirmed /
// queue-item-unknown → reconcile;409 no-active-turn → local;409 queue-id-conflict、400、413 → restore;其余 → ambiguous。
export function decideAfterPromote({ status, body, networkError } = {}) {
  if (networkError) return 'ambiguous';
  if (status === 200) return body?.ok === true && body.promoted === true ? 'steering' : 'ambiguous';
  const code = codeOf(body);
  if (status === 409) {
    if (code === 'queue-item-started') return 'started';
    if (code === 'queue-withdraw-unconfirmed' || code === 'queue-item-unknown') return 'reconcile';
    if (code === 'no-active-turn') return 'local';
    if (code === 'queue-id-conflict') return 'restore';
    return 'ambiguous';
  }
  if (status === 400 || status === 413) return 'restore';
  return 'ambiguous';
}

// 3.2 的结果(200 应答体;请求失败为 null):任一 started → started;全部 beforeHandoff 或 cancelled → withdrawn;
// 其余(有 unknown、应答体不全、请求失败)→ unknown。
export function decideAfterWithdraw(result) {
  if (!result || result.ok !== true) return 'unknown';
  const count = (k) => (Array.isArray(result[k]) ? result[k].length : 0);
  if (count('started') > 0) return 'started';
  if (count('unknown') > 0) return 'unknown';
  return count('beforeHandoff') + count('cancelled') > 0 ? 'withdrawn' : 'unknown';
}

const PROCESSED_VERDICTS = new Set(['started', 'completed', 'processed']);
const verdictsOf = (items) => (Array.isArray(items) ? items.filter((x) => x && typeof x.uuid === 'string') : []);

// 3.9.7:一个待核对条目按它自己各编号的结论合并,命中即止。items = 这个条目全部编号的 { uuid, verdict }(请求失败时为 null);
//   1. 任一 started / completed / processed → remove;
//   2. 任一 queued → queued(uuid 取该编号,其余编号由调用方放进 prev);
//   3. 任一 unknown(或认不出的结论),或有 absent 且会话不安静 → wait;
//   4. 全部 cancelled → local;
//   5. 其余(只有 cancelled 与 absent,会话安静)→ local-recheck,recheckUuids = 结论为 absent 的编号(记进 fromReconcile)。
// countsTowardLimit:只有 wait 计次数;最近一次 busyBy 为 'cli'(有命令行进程在为这个会话干活)或 'backend'(后端自己的回合
// 在跑)时不计 —— 否则后端的回合跑超过 60 秒,待核对条目就会仅因此转人工复核(主会话裁定①);请求失败计。
const holdCounts = (busyBy) => busyBy !== 'cli' && busyBy !== 'backend';
export function decideAfterStatus(items, { sessionQuiet, busyBy } = {}) {
  const list = verdictsOf(items);
  if (!list.length) return { action: 'wait', countsTowardLimit: true };
  if (list.some((x) => PROCESSED_VERDICTS.has(x.verdict))) return { action: 'remove', countsTowardLimit: false };
  const queued = list.find((x) => x.verdict === 'queued');
  if (queued) return { action: 'queued', uuid: queued.uuid, countsTowardLimit: false };
  const settled = list.every((x) => x.verdict === 'cancelled' || x.verdict === 'absent');
  if (!settled || (list.some((x) => x.verdict === 'absent') && sessionQuiet !== true)) {
    return { action: 'wait', countsTowardLimit: holdCounts(busyBy) };
  }
  if (list.every((x) => x.verdict === 'cancelled')) return { action: 'local', countsTowardLimit: false };
  return { action: 'local-recheck', recheckUuids: list.filter((x) => x.verdict === 'absent').map((x) => x.uuid), countsTowardLimit: false };
}

// 3.9.7 最后一段:带 fromReconcile 的本地待发条目发出或交付之前再核一次。结论全部是 absent 或 cancelled 且会话安静 → go;
// 任一 started / completed / processed → remove;其余 → wait(次数规则同 decideAfterStatus)。
export function decideRecheck(items, { sessionQuiet, busyBy } = {}) {
  const list = verdictsOf(items);
  if (!list.length) return { action: 'wait', countsTowardLimit: true };
  if (list.some((x) => PROCESSED_VERDICTS.has(x.verdict))) return { action: 'remove', countsTowardLimit: false };
  if (sessionQuiet === true && list.every((x) => x.verdict === 'absent' || x.verdict === 'cancelled')) {
    return { action: 'go', countsTowardLimit: false };
  }
  return { action: 'wait', countsTowardLimit: holdCounts(busyBy) };
}
