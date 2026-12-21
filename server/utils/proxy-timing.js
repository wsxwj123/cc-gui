// 进程内代理计时 FIFO 队列桥（零外部依赖）。
// 同进程内 openai-proxy / anthropic-proxy 在转发上游请求时通过三段式 API 登记
// requestStartMs / firstContentMs / finishedMs，消息泵在收到对应 message.id 时按 FIFO
// 认领并持有条目引用，从而剥离惰性 message_start 与纯 tool_use 攒包造成的计时失真。
// 当本机使用独立常驻代理进程或官方直连时，队列为空，消息泵自动回退事件锚点。

export const MAX_PROXY_TIMING_ENTRIES = 512;
export const PROXY_TIMING_TTL_MS = 600_000;
const PROXY_TIMING_FUTURE_TOLERANCE_MS = 5_000;

/** @type {Map<string, Array<object>>} */
const byMsgId = new Map();
/** @type {Set<object>} 插入顺序即全局 FIFO 顺序 */
const liveOrder = new Set();

function removeFromQueue(entry) {
  liveOrder.delete(entry);
  const queue = byMsgId.get(entry.msgId);
  if (!queue) return;
  const idx = queue.indexOf(entry);
  if (idx !== -1) queue.splice(idx, 1);
  if (queue.length === 0) byMsgId.delete(entry.msgId);
}

function isExpiredEntry(entry, now) {
  if (!entry || entry.aborted) return true;
  if (!Number.isFinite(entry.requestStartMs)) return true;
  if (now - entry.requestStartMs > PROXY_TIMING_TTL_MS) return true;
  if (entry.requestStartMs > now + PROXY_TIMING_FUTURE_TOLERANCE_MS) return true;
  if (Number.isFinite(entry.createdAt) && now - entry.createdAt > PROXY_TIMING_TTL_MS) return true;
  return false;
}

function pruneExpiredAndCap(now) {
  for (const entry of liveOrder) {
    if (isExpiredEntry(entry, now)) {
      removeFromQueue(entry);
    }
  }
  while (liveOrder.size >= MAX_PROXY_TIMING_ENTRIES) {
    const oldest = liveOrder.values().next().value;
    if (!oldest) break;
    removeFromQueue(oldest);
  }
}

/**
 * 代理侧发出 message_start（或非流式响应）前登记请求起点。
 * 同一 msgId 多次出现时追加到 FIFO 队尾，不覆盖较早未认领条目。
 */
export function recordProxyTimingStart(msgId, {
  requestStartMs,
  firstContentMs = null,
  bufferedReplay = false,
  nonStreaming = false,
  finishedMs = null,
  source = null,
} = {}) {
  if (typeof msgId !== 'string' || !msgId) return null;
  const now = Date.now();
  pruneExpiredAndCap(now);
  const isBuffered = Boolean(bufferedReplay);
  const entry = {
    msgId,
    requestStartMs: Number.isFinite(requestStartMs) ? requestStartMs : now,
    firstContentMs: (!isBuffered && Number.isFinite(firstContentMs)) ? firstContentMs : null,
    finishedMs: Number.isFinite(finishedMs) ? finishedMs : null,
    bufferedReplay: isBuffered,
    nonStreaming: Boolean(nonStreaming),
    source: typeof source === 'string' ? source : null,
    aborted: false,
    createdAt: now,
  };
  let queue = byMsgId.get(msgId);
  if (!queue) {
    queue = [];
    byMsgId.set(msgId, queue);
  }
  queue.push(entry);
  liveOrder.add(entry);
  return entry;
}

/**
 * 流式首个有效内容块到达时原地补记 firstContentMs（只写一次，bufferedReplay 不写）。
 */
export function updateProxyTimingFirstContent(entry, ts = Date.now()) {
  if (!entry || entry.aborted || entry.bufferedReplay || entry.firstContentMs != null) return;
  if (Number.isFinite(ts)) entry.firstContentMs = ts;
}

/**
 * 代理发出 message_stop 前原地结算 finishedMs。
 */
export function finishProxyTiming(entry, { finishedMs = Date.now() } = {}) {
  if (!entry || entry.aborted) return;
  if (Number.isFinite(finishedMs)) entry.finishedMs = finishedMs;
}

/**
 * 上游出错或中止时作废该句柄并从队列移除。
 */
export function abortProxyTiming(entry) {
  if (!entry) return;
  entry.aborted = true;
  removeFromQueue(entry);
}

/**
 * 消息泵按 msgId 以 FIFO 认领最早一条未过期、未作废的句柄引用。
 * 返回句柄后，调用方可在 message_stop 时直接读取句柄上的最新终值。
 */
export function claimProxyTiming(msgId, now = Date.now()) {
  if (typeof msgId !== 'string' || !msgId) return null;
  const queue = byMsgId.get(msgId);
  if (!queue || queue.length === 0) return null;
  while (queue.length > 0) {
    const entry = queue.shift();
    liveOrder.delete(entry);
    if (queue.length === 0) byMsgId.delete(msgId);
    if (entry.aborted) continue;
    if (!Number.isFinite(entry.requestStartMs)) continue;
    if (now - entry.requestStartMs > PROXY_TIMING_TTL_MS) continue;
    if (entry.requestStartMs > now + PROXY_TIMING_FUTURE_TOLERANCE_MS) continue;
    return entry;
  }
  byMsgId.delete(msgId);
  return null;
}

/** 仅供单元测试重置与检查容量。 */
export function resetProxyTimingForTest() {
  byMsgId.clear();
  liveOrder.clear();
}

export function proxyTimingCountForTest() {
  return liveOrder.size;
}
