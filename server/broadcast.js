// 已连接的 WebSocket 客户端集合 + 广播。独立成模块的原因:route(chat/prefs/permissions)
// 需要 broadcast,若从入口 index.js 反向 import 会形成循环依赖 —— 直接/孤立 import 任一
// route(如测试单独 import sessions.js)时,index.js 顶层 `app.use('/api', sessionRoutes)`
// 会在 sessionRoutes 尚未初始化时引用它,抛 TDZ(Cannot access 'sessionRoutes' before
// initialization)。把 broadcast 放这个无反向依赖的纯模块里,环即断开。
import { extractSessionIdFromJsonlPath, markGuiManagedSessionWrite } from './utils/gui-session-writes.js';

export const clients = new Set();

export const NORMAL_WATERMARK_BYTES = 256 * 1024;
export const HIGH_WATERMARK_BYTES = 4 * 1024 * 1024;
export const HARD_BACKPRESSURE_LIMIT_BYTES = 8 * 1024 * 1024;
export const MAX_NORMAL_QUEUE_ITEMS = 256;
export const MAX_NORMAL_QUEUE_BYTES = 2 * 1024 * 1024;
export const MICROBATCH_MAX_ITEMS = 8;
export const MICROBATCH_MAX_BYTES = 64 * 1024;
export const BACKPRESSURE_RECHECK_MS = 16;

// 高优先级事件：实时交互、审批、令牌、会话状态与强因果对（provider-change 与 model 同级）
const HIGH_PRIORITY_EXACT = new Set([
  'pong',
  'auth:ok',
  'permission:request',
  'permission:resolved',
  'cu:grant-token',
  'subsession-proposals:token',
  'subsession-proposals:delta',
  'turn-complete',
  'session-state',
  'task-notification-bg',
  'repair-hint',
  'ws-error',
  'model',
  'provider-change',
  'queue-lifecycle',
]);

// 携带鉴权令牌或一次性审批凭证的敏感帧：全路径单帧禁压缩（RSV1=0），防压缩侧信道泄漏
const NO_COMPRESS_TYPES = new Set([
  'cu:grant-token',
  'subsession-proposals:token',
  'auth:ok',
  'permission:request',
]);

// 幂等快照类 normal 帧：队列内按 type 尾覆写去重，不计入溢出淘汰
const COALESCE_NORMAL_TYPES = new Set([
  'usage-updated',
  'automation:summary',
  'mcp-synced',
  'plugins-available-synced',
]);

export function getEventPriority(type) {
  if (typeof type !== 'string' || !type) return 'normal';
  if (HIGH_PRIORITY_EXACT.has(type)) return 'high';
  if (type.startsWith('xs:') || type.startsWith('queue:')) return 'high';
  return 'normal';
}

export function shouldCompressEvent(type) {
  return !NO_COMPRESS_TYPES.has(type);
}

const clientStates = new WeakMap();

function isUnauthedTauriWs(client) {
  const ctx = client?.__cguiCtx;
  return Boolean(ctx && (ctx.pendingTauriAuth === true || ctx.tauriAuthLockedOut === true));
}

function getBufferedAmount(client) {
  const n = Number(client?.bufferedAmount);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function unbindCleanupListeners(client, state) {
  if (!state?.onGone) return;
  const fn = state.onGone;
  state.onGone = null;
  try {
    if (typeof client?.off === 'function') {
      client.off('close', fn);
      client.off('error', fn);
    } else if (typeof client?.removeListener === 'function') {
      client.removeListener('close', fn);
      client.removeListener('error', fn);
    }
  } catch { /* ignore */ }
}

export function cleanupClientQueueState(client) {
  const state = clientStates.get(client);
  if (!state) return;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.yieldTimer) {
    clearTimeout(state.yieldTimer);
    state.yieldTimer = null;
  }
  state.high.length = 0;
  state.highBytes = 0;
  state.normal.length = 0;
  state.normalBytes = 0;
  state.resyncPending = false;
  state.scheduled = false;
  state.normalBurstCount = 0;
  state.normalBurstBytes = 0;
  state.burstResetScheduled = false;
  unbindCleanupListeners(client, state);
  clientStates.delete(client);
}

function getOrCreateState(client) {
  let state = clientStates.get(client);
  if (state) return state;
  state = {
    high: [],
    highBytes: 0,
    normal: [],
    normalBytes: 0,
    resyncPending: false,
    scheduled: false,
    yieldTimer: null,
    timer: null,
    normalBurstCount: 0,
    normalBurstBytes: 0,
    burstResetScheduled: false,
    onGone: null,
  };
  clientStates.set(client, state);
  if (typeof client?.once === 'function') {
    const onGone = () => cleanupClientQueueState(client);
    state.onGone = onGone;
    try {
      client.once('close', onGone);
      client.once('error', onGone);
    } catch {
      state.onGone = null;
    }
  }
  return state;
}

function terminateForBackpressure(client) {
  cleanupClientQueueState(client);
  clients.delete(client);
  try {
    if (typeof client?.terminate === 'function') {
      client.terminate();
    } else if (typeof client?.close === 'function') {
      client.close(1008, 'backpressure');
    }
  } catch { /* ignore */ }
}

function checkHardBackpressure(client, state, extraHighBytes = 0) {
  if (getBufferedAmount(client) + state.highBytes + extraHighBytes > HARD_BACKPRESSURE_LIMIT_BYTES) {
    terminateForBackpressure(client);
    return true;
  }
  return false;
}

// 单个坏客户端不能中断循环,否则排在其后的客户端全部收不到本条广播。
// 但 send 同步抛异常≠死连接:buffer 满/短暂 IO 错也会抛。以广播连续性优先 ——
// 抛错后 readyState 仍 OPEN 的保留(下条广播自愈),真已非 OPEN 的才删;
// 宁留一个慢客户端多试几次,不误删一个活连接致其永久失联。
function sendFrame(client, payload, compress) {
  try {
    if (compress === false) {
      client.send(payload, { compress: false });
    } else {
      client.send(payload);
    }
    return true;
  } catch {
    if (client.readyState !== 1) {
      cleanupClientQueueState(client);
      clients.delete(client);
    }
    return false;
  }
}

function scheduleBackpressureRecheck(client, state) {
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    drainClient(client);
  }, BACKPRESSURE_RECHECK_MS);
  state.timer.unref?.();
}

function scheduleYieldDrain(client, state) {
  if (state.yieldTimer) return;
  state.yieldTimer = setTimeout(() => {
    state.yieldTimer = null;
    drainClient(client);
  }, 0);
  state.yieldTimer.unref?.();
}

function scheduleMicrotaskDrain(client, state) {
  if (state.scheduled) return;
  state.scheduled = true;
  queueMicrotask(() => drainClient(client));
}

function scheduleBurstReset(state) {
  if (state.burstResetScheduled) return;
  state.burstResetScheduled = true;
  queueMicrotask(() => {
    state.burstResetScheduled = false;
    state.normalBurstCount = 0;
    state.normalBurstBytes = 0;
  });
}

function drainClient(client) {
  const state = clientStates.get(client);
  if (!state) return;
  state.scheduled = false;

  if (client.readyState !== 1 || !clients.has(client)) {
    cleanupClientQueueState(client);
    if (client.readyState !== 1) clients.delete(client);
    return;
  }
  if (checkHardBackpressure(client, state, 0)) return;

  // 1) 优先排空 high 队列（受 4 MiB 水位 2 保护，高水位挂统一 16ms 复查定时器防止卡死）
  while (state.high.length > 0) {
    if (checkHardBackpressure(client, state, 0)) return;
    if (getBufferedAmount(client) >= HIGH_WATERMARK_BYTES) {
      scheduleBackpressureRecheck(client, state);
      return;
    }
    const item = state.high.shift();
    state.highBytes = Math.max(0, state.highBytes - item.bytes);
    const ok = sendFrame(client, item.payload, item.compress);
    if (!ok) {
      if (client.readyState === 1 && clients.has(client)) {
        scheduleBackpressureRecheck(client, state);
      }
      return;
    }
    if (checkHardBackpressure(client, state, 0)) return;
  }

  // 2) high 为空：受水位 1（256 KiB）约束微批排空 normal（最多 8 条 / 64 KiB）
  if (state.normal.length > 0) {
    if (getBufferedAmount(client) >= NORMAL_WATERMARK_BYTES) {
      scheduleBackpressureRecheck(client, state);
      return;
    }
    let sentCount = 0;
    let sentBytes = 0;
    while (state.normal.length > 0) {
      if (checkHardBackpressure(client, state, 0)) return;
      if (getBufferedAmount(client) >= NORMAL_WATERMARK_BYTES) {
        scheduleBackpressureRecheck(client, state);
        return;
      }
      const next = state.normal[0];
      if (sentCount > 0 && (sentCount >= MICROBATCH_MAX_ITEMS || sentBytes + next.bytes > MICROBATCH_MAX_BYTES)) {
        break;
      }
      state.normal.shift();
      state.normalBytes = Math.max(0, state.normalBytes - next.bytes);
      const ok = sendFrame(client, next.payload, next.compress);
      if (!ok) {
        if (client.readyState === 1 && clients.has(client)) {
          scheduleBackpressureRecheck(client, state);
        }
        return;
      }
      sentCount += 1;
      sentBytes += next.bytes;
    }
    if (state.normal.length > 0) {
      scheduleYieldDrain(client, state);
      return;
    }
  }

  // 3) 微批排空末尾不得因 normal.length === 0 跳过 resyncPending 检查：
  //    normal 全部排空且 bufferedAmount < 256 KiB 时确定性发送单条 resync-required；
  //    若此时仍受水位 1 约束则挂 16ms 复查定时器等待排空后补发。
  if (state.resyncPending && state.normal.length === 0) {
    if (getBufferedAmount(client) >= NORMAL_WATERMARK_BYTES) {
      scheduleBackpressureRecheck(client, state);
      return;
    }
    const resyncPayload = JSON.stringify({
      type: 'resync-required',
      reason: 'queue_overflow',
      at: Date.now(),
    });
    const ok = sendFrame(client, resyncPayload, true);
    if (!ok) {
      if (client.readyState === 1 && clients.has(client)) {
        scheduleBackpressureRecheck(client, state);
      }
      return;
    }
    state.resyncPending = false;
  }
}

function enqueueForClient(client, type, payload, bytes, priority, compress) {
  if (!client || client.readyState !== 1) return;
  if (isUnauthedTauriWs(client)) return;

  const state = getOrCreateState(client);

  if (priority === 'high') {
    if (checkHardBackpressure(client, state, bytes)) return;
    // 无积压 high 且未触及 4 MiB 水位 2：直接插队优先发送，保持严格 FIFO 且零额外延迟
    if (state.high.length === 0 && getBufferedAmount(client) < HIGH_WATERMARK_BYTES) {
      const ok = sendFrame(client, payload, compress);
      if (ok) checkHardBackpressure(client, state, 0);
      return;
    }
    state.high.push({ type, payload, bytes, compress });
    state.highBytes += bytes;
    if (getBufferedAmount(client) >= HIGH_WATERMARK_BYTES) {
      scheduleBackpressureRecheck(client, state);
    } else {
      scheduleMicrotaskDrain(client, state);
    }
    return;
  }

  // normal 优先级
  if (checkHardBackpressure(client, state, 0)) return;

  const buffered = getBufferedAmount(client);
  const canSyncFastPath = (
    state.high.length === 0
    && state.normal.length === 0
    && !state.resyncPending
    && !state.scheduled
    && !state.yieldTimer
    && !state.timer
    && buffered < NORMAL_WATERMARK_BYTES
    && state.normalBurstCount < MICROBATCH_MAX_ITEMS
    && state.normalBurstBytes + bytes <= MICROBATCH_MAX_BYTES
  );
  if (canSyncFastPath) {
    const ok = sendFrame(client, payload, compress);
    if (ok) {
      state.normalBurstCount += 1;
      state.normalBurstBytes += bytes;
      scheduleBurstReset(state);
      checkHardBackpressure(client, state, 0);
    }
    return;
  }

  // 幂等快照类 normal 按 type 尾覆写去重
  if (COALESCE_NORMAL_TYPES.has(type) && state.normal.length > 0) {
    for (let i = state.normal.length - 1; i >= 0; i -= 1) {
      if (state.normal[i].type === type) {
        state.normalBytes = Math.max(0, state.normalBytes - state.normal[i].bytes);
        state.normal.splice(i, 1);
        break;
      }
    }
  }

  state.normal.push({ type, payload, bytes, compress });
  state.normalBytes += bytes;

  // normal 有界队列（256 条 / 2 MiB）：超限淘汰最旧帧并置 resyncPending
  while (state.normal.length > MAX_NORMAL_QUEUE_ITEMS || state.normalBytes > MAX_NORMAL_QUEUE_BYTES) {
    const dropped = state.normal.shift();
    if (!dropped) break;
    state.normalBytes = Math.max(0, state.normalBytes - dropped.bytes);
    state.resyncPending = true;
  }

  if (buffered >= NORMAL_WATERMARK_BYTES) {
    scheduleBackpressureRecheck(client, state);
  } else if (state.normalBurstCount >= MICROBATCH_MAX_ITEMS || state.normalBurstBytes + bytes > MICROBATCH_MAX_BYTES) {
    // 同步突发超出单轮微批预算：让出事件循环，确保后续新插入的 high 帧抢占先达
    scheduleYieldDrain(client, state);
  } else {
    scheduleMicrotaskDrain(client, state);
  }
}

function parseTypeFromRawPayload(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed?.type === 'string' ? parsed.type : '';
  } catch {
    return '';
  }
}

function prepareBroadcastEntry(data) {
  if (typeof data === 'string') {
    const type = parseTypeFromRawPayload(data);
    return {
      type,
      payload: data,
      bytes: Buffer.byteLength(data, 'utf8'),
      priority: getEventPriority(type),
      compress: shouldCompressEvent(type),
    };
  }
  const type = typeof data?.type === 'string' ? data.type : '';
  const payload = JSON.stringify(data);
  return {
    type,
    payload,
    bytes: Buffer.byteLength(payload, 'utf8'),
    priority: getEventPriority(type),
    compress: shouldCompressEvent(type),
  };
}

/** 向单个已连接客户端按高/普通优先级队列、敏感帧禁压缩与 4 MiB / 8 MiB 背压断连门禁发送帧（如应用层 pong）。 */
export function sendToClient(client, data) {
  if (!client || client.readyState !== 1) return;
  const entry = prepareBroadcastEntry(data);
  enqueueForClient(client, entry.type, entry.payload, entry.bytes, entry.priority, entry.compress);
}

export function broadcast(data) {
  const entry = prepareBroadcastEntry(data);
  for (const client of [...clients]) {
    enqueueForClient(client, entry.type, entry.payload, entry.bytes, entry.priority, entry.compress);
  }
}

/** 仅向本机回环直连的 WebSocket 客户端广播（绝不向公网隧道/局域网暴露本机控制状态）。 */
export function broadcastLocalOnly(data) {
  const entry = prepareBroadcastEntry(data);
  for (const client of [...clients]) {
    if (client.__cguiCtx?.isLocal !== true) continue;
    enqueueForClient(client, entry.type, entry.payload, entry.bytes, entry.priority, entry.compress);
  }
}

/** 按连接是否公网受限分流广播（默认 Fail-Closed：仅显式标记 isTunnelRestricted === false 的连接发 fullData，其余均发脱敏 restrictedData）。 */
export function broadcastScoped(fullData, restrictedData) {
  const fullEntry = prepareBroadcastEntry(fullData);
  const restrictedEntry = prepareBroadcastEntry(restrictedData);
  for (const client of [...clients]) {
    const isRestricted = client.__cguiCtx?.isTunnelRestricted !== false;
    const entry = isRestricted ? restrictedEntry : fullEntry;
    enqueueForClient(client, entry.type, entry.payload, entry.bytes, entry.priority, entry.compress);
  }
}

/** 按连接上下文精准分流广播：builder(client) 返回非空对象时发送，null/undefined 跳过。 */
export function broadcastFiltered(builder) {
  if (typeof builder !== 'function') return;
  for (const client of [...clients]) {
    if (client.readyState !== 1) continue;
    if (isUnauthedTauriWs(client)) continue;
    let payload = null;
    try { payload = builder(client); } catch { payload = null; }
    if (!payload) continue;
    const entry = prepareBroadcastEntry(payload);
    enqueueForClient(client, entry.type, entry.payload, entry.bytes, entry.priority, entry.compress);
  }
}

// 打包版 Tauri 后端禁用 chokidar watcher(CGUI_DISABLE_FILE_WATCHER=1)→ 改写 jsonl
// 的端点自身不广播的话,其他客户端(手机/电脑多端)永远收不到"会话变了"的通知,停在
// 旧画面。修法:写入点自己合成与原 watcher 同型的 file-change 广播(0ms,快于 watcher
// 2.5s 轮询,且 dev/打包两形态都覆盖)。客户端判据只看字符串形态,不读文件——所以
// DELETE/archive 后文件不存在也照发原 jsonl 路径。反斜杠统一成正斜杠:useWebSocket
// 兼容 `\projects\`,但 SessionDetail 的 endsWith(`/${sid}.jsonl`) 只认正斜杠,原生
// watcher 在 Windows 发反斜杠命中不了(既有缺陷),合成广播不复刻它。
// r185:本体从 routes/sessions.js 原样搬来(那边原样转出,老调用方不变)。chat.js 也要用它,
// 而 sessions.js 本身 import 了 chat.js,从 sessions.js 引会成环;放在这个无反向依赖的模块里就没有环。
export function broadcastSessionFileChange(file, eventType = 'change') {
  try {
    const normPath = String(file).replace(/\\/g, '/');
    const sid = extractSessionIdFromJsonlPath(normPath);
    if (sid) markGuiManagedSessionWrite(sid);
    broadcast({ type: 'file-change', eventType, path: normPath, guiManaged: true });
  } catch {}
}

/** 仅供白盒测试观测内部队列状态，不暴露修改接口。 */
export function _getClientQueueStatsForTest(client) {
  const s = clientStates.get(client);
  if (!s) return null;
  return {
    highCount: s.high.length,
    highBytes: s.highBytes,
    normalCount: s.normal.length,
    normalBytes: s.normalBytes,
    resyncPending: s.resyncPending,
    hasTimer: Boolean(s.timer),
    hasYieldTimer: Boolean(s.yieldTimer),
  };
}
