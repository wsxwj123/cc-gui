// r217:交付账本与原生撤回(接口 3.0.2、3.4 用到的部分、3.7)。服务端内存,重启清空。
// 记的是「哪条消息编号在什么时候交给了哪个命令行进程、命令行随后报了哪些生命周期状态」:
//   routes/chat.js 在三处推入点「查撤回登记 → beginHandoff → 推入」(同一段同步代码),推入抛错 abortHandoff;
//   消息泵收到 command_lifecycle 时 noteLifecycle;泵结束时 noteSlotEnded;每个进程 registerSlot 登记自己的撤回函数。
// 裁剪路由与停回合路由只调本模块,路由之间不互相依赖。撤回登记(交给命令行之前拦下)仍在 utils/message-anchor.js。
import { isRefId, isMessageWithdrawn, markMessageWithdrawn } from '../utils/message-anchor.js';

const LEDGER_MAX = 2000;
const LEDGER_TTL_MS = 24 * 60 * 60 * 1000;
const WAIT_MS = 1500;

// 编号 → { uuid, sessionId, procId, priority, states:[], at, cancelConfirmed, endedAt, endedByAbort, noLifecycle, waiters:Set }
// priority:推入时带的优先级('later' 等),不带时为 null(r223)。
// noLifecycle:这条 later 编号是进程输出 system/init 之前收下的,init 随后表明命令行不发消息生命周期事件(r223 第三批第 27 条,
//   见 markLaterWithoutLifecycle):它不会有终态。
// Map 按登记顺序排列,重新登记先删后插,所以最早过期的总在最前面(与撤回登记同一做法)。
const records = new Map();
// 进程 → { sessionId, cancel, interruptCancelQueued, endedAt, endedByAbort }
const slots = new Map();

const key = (procId) => String(procId);

function prune(now) {
  for (const [uuid, rec] of records) {
    if (now - rec.at < LEDGER_TTL_MS) break;
    records.delete(uuid);
  }
  while (records.size > LEDGER_MAX) records.delete(records.keys().next().value);
}

function markWithdrawnCompat(uuid) {
  if (typeof uuid !== 'string' || !uuid) return false;
  if (markMessageWithdrawn(uuid)) return true;
  const low = uuid.trim().toLowerCase();
  return low !== uuid ? markMessageWithdrawn(low) : false;
}

function isWithdrawnCompat(uuid) {
  if (typeof uuid !== 'string' || !uuid) return false;
  if (isMessageWithdrawn(uuid)) return true;
  const low = uuid.trim().toLowerCase();
  return low !== uuid ? isMessageWithdrawn(low) : false;
}

function liveRecord(uuid, now = Date.now()) {
  if (typeof uuid !== 'string' || !uuid) return null;
  let rec = records.get(uuid);
  if (!rec) {
    const want = uuid.trim().toLowerCase();
    if (!want) return null;
    for (const [k, v] of records) {
      if (k.toLowerCase() === want) { rec = v; break; }
    }
  }
  if (!rec) return null;
  if (now - rec.at >= LEDGER_TTL_MS) { records.delete(rec.uuid); return null; }
  return rec;
}

const sessionOf = (rec) => rec.sessionId ?? slots.get(rec.procId)?.sessionId ?? null;
const slotAlive = (rec) => { const s = slots.get(rec.procId); return !!s && s.endedAt === null; };

// 撤回成功 = 第一个终态信号是 cancelled(它之前没有 started),或 cancelAsyncMessage 返回过 true;已开始 = 先出现 started。
function verdictOf(rec) {
  for (const st of rec.states) {
    if (st === 'started') return 'started';
    if (st === 'cancelled') return 'cancelled';
  }
  return rec.cancelConfirmed ? 'cancelled' : null;
}

function wake(rec) {
  for (const w of [...rec.waiters]) { try { w(); } catch {} }
}

/** 推入之前登记。这个编号已登记撤回 → 返回 false、不记(调用方回 409 CHAT_MESSAGE_WITHDRAWN、不推入)。priority 为推入消息带的优先级,不带传 null。 */
export function beginHandoff(uuid, { sessionId = null, procId, priority = null } = {}) {
  if (isWithdrawnCompat(uuid)) return false;
  if (!isRefId(uuid)) return true; // 记不了的编号(命令行也认不出)不进账本,推入照常
  const now = Date.now();
  const prev = liveRecord(uuid, now);
  if (prev) records.delete(prev.uuid);
  records.delete(uuid);
  records.set(uuid, {
    uuid, sessionId: sessionId || null, procId: key(procId), priority: typeof priority === 'string' && priority ? priority : null, states: [], at: now,
    cancelConfirmed: false, endedAt: null, endedByAbort: false, noLifecycle: false, waiters: new Set(),
  });
  prune(now);
  return true;
}

/**
 * r223 第三批第 27 条:进程的 system/init 表明命令行不发消息生命周期事件(能力表不含 msg_lifecycle_v1)时调用。这个进程此前收下的
 * later 编号(init 之前交付的;init 之后的交付已被拒)不会有终态:记下 noLifecycle。判「会话忙」、挡新回合与核对判 queued 的
 * 读取方经 pendingHandoffs 的 excludeNoLifecycle 排除它们(核对接口因此按会话文件判)。返回标记的条数。
 */
export function markLaterWithoutLifecycle(procId) {
  const k = key(procId);
  let n = 0;
  for (const rec of records.values()) {
    if (rec.procId !== k || rec.priority !== 'later' || rec.noLifecycle) continue;
    rec.noLifecycle = true;
    n += 1;
  }
  return n;
}

/** 推入抛错(消息没交给命令行):删掉这条账本记录。 */
export function abortHandoff(uuid) {
  if (typeof uuid !== 'string' || !uuid) return;
  if (records.delete(uuid)) return;
  const want = uuid.trim().toLowerCase();
  for (const k of records.keys()) {
    if (k.toLowerCase() === want) { records.delete(k); return; }
  }
}

/**
 * 命令行的 { type:'command_lifecycle', command_uuid, state } → 追加到这条编号的状态序列,返回更新后的记录(副本:
 * { uuid, sessionId, procId, priority, states },改它不影响账本;消息泵据此推 queue-lifecycle,r223 接口 3.6)。
 * 不认识的编号(没登记、已过期、已撤销)与不是生命周期的消息 → 返回 null、不记。
 */
export function noteLifecycle(message) {
  if (!message || message.type !== 'command_lifecycle' || typeof message.state !== 'string') return null;
  const rec = liveRecord(message.command_uuid);
  if (!rec) return null;
  rec.states.push(message.state);
  if (!rec.sessionId && typeof message.session_id === 'string' && message.session_id) rec.sessionId = message.session_id;
  wake(rec);
  return { uuid: rec.uuid, sessionId: sessionOf(rec), procId: rec.procId, priority: rec.priority, states: [...rec.states] };
}

/** 进程的消息泵结束:记 endedAt(服务端时钟)与是否经过中止;属于它的记录一并记下,正在等终态的立刻收尾。 */
export function noteSlotEnded(procId, { aborted = false, at = Date.now() } = {}) {
  const k = key(procId);
  const slot = slots.get(k);
  if (slot && slot.endedAt === null) { slot.endedAt = at; slot.endedByAbort = !!aborted; }
  else if (!slot) slots.set(k, { sessionId: null, cancel: null, interruptCancelQueued: null, endedAt: at, endedByAbort: !!aborted });
  for (const rec of records.values()) {
    if (rec.procId !== k || rec.endedAt !== null) continue;
    rec.endedAt = at;
    rec.endedByAbort = !!aborted;
    wake(rec);
  }
}

/** 登记(或更新)一个进程的撤回函数。同一进程再次登记时合并:会话编号后来才知道(新会话在 system/init 时)也能补上。 */
export function registerSlot(procId, { sessionId = null, cancel = null, interruptCancelQueued = null } = {}) {
  const k = key(procId);
  const prev = slots.get(k);
  const sid = sessionId || prev?.sessionId || null;
  slots.set(k, {
    sessionId: sid,
    cancel: typeof cancel === 'function' ? cancel : (prev?.cancel ?? null),
    interruptCancelQueued: typeof interruptCancelQueued === 'function' ? interruptCancelQueued : (prev?.interruptCancelQueued ?? null),
    endedAt: prev?.endedAt ?? null,
    endedByAbort: prev?.endedByAbort ?? false,
  });
  if (sid) for (const rec of records.values()) if (rec.procId === k && !rec.sessionId) rec.sessionId = sid;
}

/**
 * 经这个进程登记的 interruptCancelQueued 发带 cancel_queued 的中断(停回合,接口 3.4),返回回执的 Promise。
 * 进程没登记、泵已结束或没登记这个函数 → 同步抛错;登记的函数同步抛错照样抛出(调用方据此补发普通中断)。
 */
export function interruptCancelQueuedOfSlot(procId) {
  const slot = slots.get(key(procId));
  if (!slot || slot.endedAt !== null || typeof slot.interruptCancelQueued !== 'function') {
    throw new Error('这个进程没有可用的带 cancel_queued 的中断');
  }
  return Promise.resolve(slot.interruptCancelQueued());
}

/** 进程移出(收尾或没起来):撤回函数作废;属于它的记录留着(会话编号先补进记录,endedAt 等不受影响)。 */
export function unregisterSlot(procId) {
  const k = key(procId);
  const slot = slots.get(k);
  if (!slot) return;
  if (slot.sessionId) for (const rec of records.values()) if (rec.procId === k && !rec.sessionId) rec.sessionId = slot.sessionId;
  slots.delete(k);
}

/** 一条编号在账本里的状态。不认识(没登记、已过期、已撤销)时 known:false。 */
export function handoffStateOf(uuid) {
  const rec = liveRecord(uuid);
  if (!rec) return { known: false, sessionId: null, states: [], slotAlive: false, endedAt: null, endedByAbort: false };
  return { known: true, sessionId: sessionOf(rec), states: [...rec.states], slotAlive: slotAlive(rec), endedAt: rec.endedAt, endedByAbort: rec.endedByAbort };
}

/**
 * 按接口 3.0.2 判出的结论:'cancelled' 撤回成功 / 'started' 已开始 / null 无终态或不认识。
 * cancelAsyncMessage 返回过 true 也算撤回成功(这一点只看 handoffStateOf 的 states 看不出来)。
 */
export function handoffVerdictOf(uuid) {
  const rec = liveRecord(uuid);
  return rec ? verdictOf(rec) : null;
}

/**
 * 无终态、所在进程还活着的编号(按登记先后),可按会话、进程、优先级筛(不传 = 不筛;priority 传 null 只要不带优先级的):
 * 回退提交撤回本会话剩余的排队消息(接口 3.1.3 第 6c 步)、r223 找持有无终态 later 编号的进程。
 * excludeNoLifecycle:true → 不含标了 noLifecycle 的(不会有终态,第三批第 27 条):核对接口判 queued 与「本后端在忙」、POST /api/chat 判
 * 「有排队的消息等着」时传;撤回、关进程前撤回、收尾为排队消息保持空闲等读取方不传,照旧看得到它们。
 */
export function pendingHandoffs({ sessionId = undefined, procId = undefined, priority = undefined, excludeNoLifecycle = false } = {}) {
  const out = [];
  const now = Date.now();
  for (const rec of [...records.values()]) {
    if (!liveRecord(rec.uuid, now) || verdictOf(rec) || !slotAlive(rec)) continue;
    if (excludeNoLifecycle && rec.noLifecycle) continue;
    if (sessionId !== undefined && sessionOf(rec) !== (sessionId || null)) continue;
    if (procId !== undefined && rec.procId !== key(procId)) continue;
    if (priority !== undefined && rec.priority !== (priority || null)) continue;
    out.push(rec.uuid);
  }
  return out;
}

// 调原生撤回并等终态(接口 3.0.2):调用之后最多等 waitMs;返回 true 即撤回成功;看到 started → 已开始、看到 cancelled → 撤回成功;
// 调用抛错 → 未确认;调用本身迟迟不应答、或到点都没有终态 → 未确认。进程中途结束 → 按当时的状态收尾。
function cancelAndWait(rec, slot, waitMs) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (verdict) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rec.waiters.delete(onChange);
      resolve(verdict);
    };
    const onChange = () => {
      const v = verdictOf(rec);
      if (v) finish(v);
      else if (rec.endedAt !== null) finish('unknown');
    };
    rec.waiters.add(onChange);
    timer = setTimeout(() => finish(verdictOf(rec) || 'unknown'), Math.max(0, Number(waitMs) || 0));
    let ret;
    try {
      ret = slot.cancel(rec.uuid);
    } catch {
      finish('unknown');
      return;
    }
    Promise.resolve(ret).then((cancelled) => {
      if (cancelled === true) { rec.cancelConfirmed = true; finish('cancelled'); }
    }, () => finish('unknown'));
  });
}

/**
 * 撤回一组编号(返回 Promise)。同步段先处理:账本里没有的立刻登记撤回(beforeHandoff);已判出终态的直接归类;
 * 属于本会话、无终态、所在进程还活着的并行调原生撤回并等终态;其余(别的会话的、进程已结束的)归 unknown。
 * 撤回成功的同时登记撤回,之后用这个编号的发送一律 409、不再交给命令行。
 */
export function withdrawUuids(sessionId, uuids, { waitMs = WAIT_MS } = {}) {
  const wanted = sessionId || null;
  return withdrawOwned(uuids, (rec) => sessionOf(rec) === wanted, waitMs);
}

/**
 * 同 withdrawUuids,只是「属于」按进程认(停回合只作用于 pid 指定的进程,接口 3.4):账本里交给了别的进程的编号归 unknown、不撤。
 * 返回 Promise;同步段的处理(账本没有的立刻登记撤回)与 withdrawUuids 相同。
 */
export function withdrawUuidsOfSlot(procId, uuids, { waitMs = WAIT_MS } = {}) {
  const k = key(procId);
  return withdrawOwned(uuids, (rec) => rec.procId === k, waitMs);
}

// 两个撤回入口的共用实现;belongs 判定账本记录是否属于这次请求的范围。同步段里处理完所有不用等的编号再进第一个 await。
async function withdrawOwned(uuids, belongs, waitMs) {
  const out = { beforeHandoff: [], cancelled: [], started: [], unknown: [] };
  const list = [];
  const seenLow = new Set();
  for (const u of (Array.isArray(uuids) ? uuids : [])) {
    if (typeof u !== 'string' || !u) continue;
    const low = u.trim().toLowerCase();
    if (!low || seenLow.has(low)) continue;
    seenLow.add(low);
    list.push(u);
  }
  prune(Date.now());
  const pending = [];
  for (const uuid of list) {
    const rec = liveRecord(uuid);
    if (!rec) { markWithdrawnCompat(uuid); out.beforeHandoff.push(uuid); continue; }
    if (!belongs(rec)) { out.unknown.push(uuid); continue; }
    const verdict = verdictOf(rec);
    if (verdict === 'cancelled') { markWithdrawnCompat(rec.uuid); out.cancelled.push(uuid); continue; }
    if (verdict === 'started') { out.started.push(uuid); continue; }
    const slot = slots.get(rec.procId);
    if (!slotAlive(rec) || typeof slot?.cancel !== 'function') { out.unknown.push(uuid); continue; }
    pending.push(cancelAndWait(rec, slot, waitMs).then((v) => [uuid, rec.uuid, v]));
  }
  for (const [uuid, recUuid, verdict] of await Promise.all(pending)) {
    if (verdict === 'cancelled') { markWithdrawnCompat(recUuid); out.cancelled.push(uuid); }
    else if (verdict === 'started') out.started.push(uuid);
    else out.unknown.push(uuid);
  }
  return out;
}

// 等一个 Promise 最多 ms 毫秒:兑现 → { ok:true, value };被拒或到点 → { ok:false }。
function settleWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false }), ms);
    promise.then((value) => { clearTimeout(timer); resolve({ ok: true, value }); }, () => { clearTimeout(timer); resolve({ ok: false }); });
  });
}

/**
 * r223(接口 3.7):关进程之前撤回这个进程全部无终态的编号(hard 停回合、POST /api/chat 等待段中止旧进程之前)。
 * 返回 Promise { cancelled, started, unknown }(按登记先后),不会拒绝;没有无终态编号时立即返回三个空数组、什么都不调。
 * useInterrupt:true → 经本进程登记的 interruptCancelQueued 发一次带 cancel_queued 的中断。它同时停下在跑的回合,所以只在
 *   关进程前用,调用方只在能力表含 interrupt_cancel_queued_v1 时传 true。回执 cancelled 列出的编号算撤回成功;其余还没有
 *   终态的(回执的 still_queued、回执没列的)再逐条撤回。中断函数没登记、同步抛错、被拒或到点没回执 → 同样逐条撤回。
 * useInterrupt:false → 逐条 cancelAsyncMessage(并行)。
 * 整体最多 waitMs(默认 1500 毫秒),到点还没有终态的归 unknown。撤回成功的同时登记撤回(之后用这些编号发送一律 409)。
 */
export async function withdrawPendingOfSlot(procId, { useInterrupt = false, waitMs = WAIT_MS } = {}) {
  const k = key(procId);
  const pending = pendingHandoffs({ procId: k });
  const out = { cancelled: [], started: [], unknown: [] };
  if (!pending.length) return out;
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  const left = () => Math.max(0, deadline - Date.now());
  const slot = slots.get(k);
  if (useInterrupt === true && typeof slot?.interruptCancelQueued === 'function') {
    let sent = null;
    try { sent = Promise.resolve(slot.interruptCancelQueued()); } catch { sent = null; }
    const got = sent ? await settleWithin(sent, left()) : { ok: false };
    const listed = got.ok && Array.isArray(got.value?.cancelled)
      ? new Set(got.value.cancelled.filter((u) => typeof u === 'string' && u).map((u) => u.trim().toLowerCase()))
      : new Set();
    for (const uuid of pending) {
      const rec = liveRecord(uuid);
      if (rec && listed.has(rec.uuid.trim().toLowerCase())) { rec.cancelConfirmed = true; wake(rec); }
    }
  }
  // 还没有终态的逐条撤回(用剩下的时间;到点时 waitMs 为 0,撤回请求照发,结论按当时的状态)。
  const rest = pending.filter((uuid) => { const rec = liveRecord(uuid); return rec && !verdictOf(rec); });
  if (rest.length) await withdrawUuidsOfSlot(k, rest, { waitMs: left() });
  for (const uuid of pending) {
    const rec = liveRecord(uuid);
    const verdict = rec ? verdictOf(rec) : null;
    if (verdict === 'cancelled') { markWithdrawnCompat(rec ? rec.uuid : uuid); out.cancelled.push(uuid); }
    else if (verdict === 'started') out.started.push(uuid);
    else out.unknown.push(uuid);
  }
  return out;
}

/**
 * r223(接口 3.4 核对用):一个会话在账本里的全部编号(按登记先后,含已有终态的),[{ uuid, states, slotAlive, priority }]。
 * slotAlive = 所在进程的消息泵还没结束。cancelAsyncMessage 返回 true 而生命周期 cancelled 还没到的,states 里看不出来,
 * 要结论时另用 handoffVerdictOf。sessionId 不是非空字符串 → 空数组。
 */
export function sessionHandoffs(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return [];
  const out = [];
  const now = Date.now();
  for (const rec of [...records.values()]) {
    if (!liveRecord(rec.uuid, now) || sessionOf(rec) !== sessionId) continue;
    out.push({ uuid: rec.uuid, states: [...rec.states], slotAlive: slotAlive(rec), priority: rec.priority });
  }
  return out;
}

// 单测用:清空账本与进程表、读条数(不给产品路径用)。
export function __resetHandoffLedger() {
  records.clear();
  slots.clear();
}
export function __handoffCount() {
  return records.size;
}
