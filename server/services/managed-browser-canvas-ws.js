// r338: 受管浏览器实时互动画布 WebSocket 服务（/ws/managed-browser）
// 职责：一次性 64-hex 高熵票据池（Origin 绑定 + 15s TTL + FIFO 16）、Upgrade 5 重门禁、
// 3000ms 首帧原子认证、单活跃连接 4409 无竞态顶替、24B CGBF 二进制帧流 + inFlightMap 1000ms 兜底、
// 超 2 MiB 75→55→35 防重入降质、独立 frame_ack 桶 + 分层限流、12 项 key.commands 白名单与停服清理。
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ManagedBrowserError,
  assertProfileId,
  isPlainObject,
  parseSafeJson,
} from '../utils/managed-browser-guard.js';
import {
  getActiveInstanceForProfile,
  getProfileOpSnapshot,
  registerCanvasEventBridge,
} from './managed-browser-controller.js';

export const CANVAS_TICKET_TTL_MS = 15_000;
export const CANVAS_TICKET_MAX = 16;
export const CANVAS_WS_PATH = '/ws/managed-browser';
export const CANVAS_AUTH_TIMEOUT_MS = 3_000;
export const CANVAS_MAX_PENDING_AUTH = 4;
export const CANVAS_MAX_PAYLOAD_BYTES = 16 * 1024;
export const CANVAS_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const CANVAS_BACKPRESSURE_DROP_BYTES = 512 * 1024;
export const CANVAS_BACKPRESSURE_CLOSE_BYTES = 2 * 1024 * 1024;
export const CANVAS_MAX_IN_FLIGHT = 2;
export const CANVAS_ACK_TIMEOUT_MS = 1_000;
export const CANVAS_DELAYED_ACK_MS = 100;
export const CANVAS_MAX_WIDTH = 2560;
export const CANVAS_MAX_HEIGHT = 2000;
export const CANVAS_MIN_WIDTH = 320;
export const CANVAS_MIN_HEIGHT = 240;

const FORBIDDEN_QUERY_KEYS = new Set(['ticket', 'token', 'wt', 'grant']);
const TICKET_HEX_RE = /^[0-9a-f]{64}$/;
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);

export const ALLOWED_KEY_COMMANDS = Object.freeze([
  'SelectAll',
  'Copy',
  'Cut',
  'Paste',
  'Undo',
  'Redo',
  'DeleteBackward',
  'DeleteForward',
  'MoveLeft',
  'MoveRight',
  'MoveUp',
  'MoveDown',
]);
const ALLOWED_KEY_COMMAND_SET = new Set(ALLOWED_KEY_COMMANDS);
const ALLOWED_MOUSE_ACTIONS = new Set(['move', 'down', 'up', 'wheel']);
const ALLOWED_MOUSE_BUTTONS = new Set(['none', 'left', 'middle', 'right']);

// ── 24 字节 CGBF 定长二进制帧头编码（纯函数，便于单元测试）──────────────────────

export function encodeCgbfFrame({
  seq,
  deviceWidth,
  deviceHeight,
  scrollOffsetX = 0,
  scrollOffsetY = 0,
  pageScaleFactor = 1,
  jpegBuf,
}) {
  const header = Buffer.allocUnsafe(24);
  header[0] = 0x43; // 'C'
  header[1] = 0x47; // 'G'
  header[2] = 0x42; // 'B'
  header[3] = 0x46; // 'F'
  header.writeUInt32LE((Number(seq) >>> 0), 4);
  const w = Math.max(0, Math.min(65535, Math.round(Number(deviceWidth) || 0)));
  const h = Math.max(0, Math.min(65535, Math.round(Number(deviceHeight) || 0)));
  header.writeUInt16LE(w, 8);
  header.writeUInt16LE(h, 10);
  header.writeFloatLE(Number.isFinite(Number(scrollOffsetX)) ? Number(scrollOffsetX) : 0, 12);
  header.writeFloatLE(Number.isFinite(Number(scrollOffsetY)) ? Number(scrollOffsetY) : 0, 16);
  const psf = Number(pageScaleFactor);
  header.writeFloatLE(Number.isFinite(psf) && psf > 0 ? psf : 1, 20);
  return Buffer.concat([header, Buffer.isBuffer(jpegBuf) ? jpegBuf : Buffer.from(jpegBuf || [])]);
}

// ── 一次性 64-hex 高熵票据池（纯内存仅存 SHA-256 摘要，Origin 强绑定）──────────

const ticketStore = new Map(); // sha256Hex -> { profileId, origin, expiresAt }

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function pruneExpiredTickets(now = Date.now()) {
  for (const [k, rec] of [...ticketStore.entries()]) {
    if (rec.expiresAt <= now) ticketStore.delete(k);
  }
}

export function clearCanvasTicketsForProfile(profileId) {
  for (const [k, rec] of [...ticketStore.entries()]) {
    if (!profileId || rec.profileId === profileId) {
      ticketStore.delete(k);
    }
  }
}

export function clearAllCanvasTickets() {
  ticketStore.clear();
}

export function issueCanvasTicket({ profileId: rawProfileId = 'default', origin = '' } = {}) {
  const profileId = assertProfileId(rawProfileId);
  // 校验目标实例必须处于 running 态（未运行返 409 MB_BROWSER_NOT_RUNNING，launching/switching 返各自 409）
  getActiveInstanceForProfile(profileId);

  const now = Date.now();
  pruneExpiredTickets(now);
  while (ticketStore.size >= CANVAS_TICKET_MAX) {
    const oldestKey = ticketStore.keys().next().value;
    if (!oldestKey) break;
    ticketStore.delete(oldestKey);
  }

  const ticket = crypto.randomBytes(32).toString('hex');
  const hash = sha256Hex(ticket);
  ticketStore.set(hash, {
    profileId,
    origin: typeof origin === 'string' ? origin : '',
    expiresAt: now + CANVAS_TICKET_TTL_MS,
  });

  return {
    ok: true,
    ticket,
    expiresInMs: CANVAS_TICKET_TTL_MS,
    wsPath: CANVAS_WS_PATH,
  };
}

// ── 单活跃连接状态、inFlightMap 背压、降质防重入与限流桶 ────────────────────────

const pendingAuthSockets = new Set();
let activeCanvasWs = null;
let activeCanvasProfileId = null;
let paused = false;
let frameSeq = 0;
let currentQuality = 75;
let isAdjustingQuality = false;
let currentViewport = { width: 800, height: 600, dpr: 2, mobile: false };
let screencastTabId = null;
let screencastSessionId = null;

// seq -> { tabId, cdpSessionId, frameSessionId, ackTimer }
const inFlightMap = new Map();
const delayedAckTimers = new Set();

// 单飞合并与尾缘合并状态
let inspectInFlight = false;
let pendingInspectReq = null;
let viewportInFlight = false;
let pendingViewportReq = null;

function createRateLimiter(limitPerSec, windowMs = 1000) {
  const stamps = [];
  return {
    allow(now = Date.now()) {
      const cutoff = now - windowMs;
      while (stamps.length > 0 && stamps[0] <= cutoff) stamps.shift();
      if (stamps.length >= limitPerSec) return false;
      stamps.push(now);
      return true;
    },
    reset() {
      stamps.length = 0;
    },
  };
}

const ackLimiter = createRateLimiter(120);
const totalCtrlLimiter = createRateLimiter(150);
const inputCtrlLimiter = createRateLimiter(120);
const inspectLimiter = createRateLimiter(20);
const viewportLimiter = createRateLimiter(5);

function resetLimiters() {
  ackLimiter.reset();
  totalCtrlLimiter.reset();
  inputCtrlLimiter.reset();
  inspectLimiter.reset();
  viewportLimiter.reset();
}

function sendJson(ws, obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch { /* ignore */ }
}

function sendError(ws, code, error) {
  sendJson(ws, { type: 'error', code, error });
}

let screencastOpChain = Promise.resolve();

function enqueueScreencastOp(fn) {
  const next = screencastOpChain.then(() => fn(), () => fn());
  screencastOpChain = next.catch(() => {});
  return next;
}

function clearInFlightAndDelayedAcks(inst = null, { flushAcks = false } = {}) {
  for (const rec of inFlightMap.values()) {
    if (rec.ackTimer) clearTimeout(rec.ackTimer);
    if (flushAcks && inst && !inst.closed && rec.cdpSessionId && typeof rec.frameSessionId === 'number') {
      void inst.sendCdp('Page.screencastFrameAck', { sessionId: rec.frameSessionId }, rec.cdpSessionId, 2000).catch(() => {});
    }
  }
  inFlightMap.clear();
  for (const t of delayedAckTimers) {
    clearTimeout(t);
  }
  delayedAckTimers.clear();
}

function scheduleDelayedAck(inst, cdpSessionId, frameSessionId) {
  const timer = setTimeout(() => {
    delayedAckTimers.delete(timer);
    if (!inst || inst.closed) return;
    void inst.sendCdp('Page.screencastFrameAck', { sessionId: frameSessionId }, cdpSessionId, 2000).catch(() => {});
  }, CANVAS_DELAYED_ACK_MS);
  timer.unref?.();
  delayedAckTimers.add(timer);
}

function stopActiveScreencast(inst) {
  return enqueueScreencastOp(async () => {
    const sid = screencastSessionId;
    screencastTabId = null;
    screencastSessionId = null;
    clearInFlightAndDelayedAcks(inst, { flushAcks: true });
    if (inst && !inst.closed && sid) {
      await inst.sendCdp('Page.stopScreencast', {}, sid, 2000).catch(() => {});
    }
  });
}

async function applyViewportToTab(inst, tab, vp) {
  if (!inst || inst.closed || !tab?.sessionId) return;
  await inst.sendCdp('Emulation.setDeviceMetricsOverride', {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: vp.dpr,
    mobile: Boolean(vp.mobile),
    screenWidth: vp.width,
    screenHeight: vp.height,
  }, tab.sessionId, 3000).catch(() => {});
}

function startScreencastOnActiveTab(inst, { applyViewport = true, forceRestart = true } = {}) {
  return enqueueScreencastOp(async () => {
    if (!inst || inst.closed || inst.displayMode !== 'embedded' || paused) return;
    if (!activeCanvasWs || activeCanvasWs.readyState !== WebSocket.OPEN) return;
    let tab;
    try {
      tab = inst.resolveTab(null);
    } catch {
      return;
    }
    if (!tab?.sessionId) return;

    const prevSid = screencastSessionId;
    clearInFlightAndDelayedAcks(inst, { flushAcks: true });

    // 同 session 顶替/重连或恢复时也须先 stopScreencast，避免 Chrome 沿用旧未 ack 状态或静止帧缓存而不推送首帧
    if (prevSid && (prevSid !== tab.sessionId || forceRestart)) {
      screencastTabId = null;
      screencastSessionId = null;
      await inst.sendCdp('Page.stopScreencast', {}, prevSid, 2000).catch(() => {});
    }

    // 二次状态复核：stop 期间可能已 pause / 关闭 / 切走
    if (!inst || inst.closed || inst.displayMode !== 'embedded' || paused) return;
    if (!activeCanvasWs || activeCanvasWs.readyState !== WebSocket.OPEN) return;

    if (applyViewport) {
      await applyViewportToTab(inst, tab, currentViewport);
    }

    screencastTabId = tab.tabId;
    screencastSessionId = tab.sessionId;
    const maxWidth = Math.min(CANVAS_MAX_WIDTH, Math.max(CANVAS_MIN_WIDTH, Math.round(currentViewport.width * currentViewport.dpr)));
    const maxHeight = Math.min(CANVAS_MAX_HEIGHT, Math.max(CANVAS_MIN_HEIGHT, Math.round(currentViewport.height * currentViewport.dpr)));
    await inst.sendCdp('Page.startScreencast', {
      format: 'jpeg',
      quality: currentQuality,
      maxWidth,
      maxHeight,
      everyNthFrame: 1,
    }, tab.sessionId, 3000).catch(() => {});
  });
}

// ── 下行 Screencast 帧推送与背压 / 降质防重入 ───────────────────────────────────

function handleScreencastFrame(inst, cdpSessionId, params) {
  const frameSessionId = params?.sessionId;
  if (typeof frameSessionId !== 'number') return;

  const ws = activeCanvasWs;
  const snap = getProfileOpSnapshot();
  if (
    !ws
    || ws.readyState !== WebSocket.OPEN
    || activeCanvasProfileId !== inst.profileId
    || snap.state !== 'running'
    || inst.displayMode !== 'embedded'
    || paused
  ) {
    void inst.sendCdp('Page.screencastFrameAck', { sessionId: frameSessionId }, cdpSessionId, 2000).catch(() => {});
    return;
  }

  // 非当前活跃标签页的迟到帧：静默补 ack 丢弃
  const activeTab = inst.activeTabId ? inst.tabs.get(inst.activeTabId) : null;
  if (!activeTab || activeTab.sessionId !== cdpSessionId) {
    void inst.sendCdp('Page.screencastFrameAck', { sessionId: frameSessionId }, cdpSessionId, 2000).catch(() => {});
    return;
  }

  // 慢消费端缓冲超过 2 MiB：4408 断开保护内存，并附 1000ms 兜底 terminate 与状态复位
  if (ws.bufferedAmount > CANVAS_BACKPRESSURE_CLOSE_BYTES) {
    void stopActiveScreencast(inst);
    const deadWs = activeCanvasWs;
    activeCanvasWs = null;
    activeCanvasProfileId = null;
    paused = false;
    pendingInspectReq = null;
    pendingViewportReq = null;
    clearInFlightAndDelayedAcks(inst, { flushAcks: true });
    try { deadWs?.close(4408, 'Canvas slow consumer backpressure limit exceeded'); } catch { /* ignore */ }
    if (deadWs) {
      const killTimer = setTimeout(() => {
        try {
          if (deadWs.readyState !== WebSocket.CLOSED) deadWs.terminate();
        } catch { /* ignore */ }
      }, 1000);
      killTimer.unref?.();
    }
    return;
  }

  // 满载背压（bufferedAmount > 512 KiB 或在途未确认帧 >= 2）：丢帧并延迟 100ms 补 ack
  if (ws.bufferedAmount > CANVAS_BACKPRESSURE_DROP_BYTES || inFlightMap.size >= CANVAS_MAX_IN_FLIGHT) {
    scheduleDelayedAck(inst, cdpSessionId, frameSessionId);
    return;
  }

  const jpegBuf = Buffer.from(String(params?.data || ''), 'base64');
  // 载荷非法或超 2 MiB：丢帧延迟补 ack，并按 75 → 55 → 35 防重入降质
  if (jpegBuf.length < 2 || (24 + jpegBuf.length) > CANVAS_MAX_FRAME_BYTES) {
    scheduleDelayedAck(inst, cdpSessionId, frameSessionId);
    if ((24 + jpegBuf.length) > CANVAS_MAX_FRAME_BYTES && !isAdjustingQuality && currentQuality > 35) {
      isAdjustingQuality = true;
      currentQuality = currentQuality > 55 ? 55 : 35;
      void (async () => {
        try {
          if (!inst.closed && activeCanvasWs === ws && inst.displayMode === 'embedded' && !paused) {
            await inst.sendCdp('Page.stopScreencast', {}, cdpSessionId, 2000).catch(() => {});
            await startScreencastOnActiveTab(inst, { applyViewport: false });
          }
        } finally {
          isAdjustingQuality = false;
        }
      })();
    }
    return;
  }

  const meta = params?.metadata || {};
  const devW = Math.min(CANVAS_MAX_WIDTH, Math.max(1, Math.round(Number(meta.deviceWidth) || currentViewport.width)));
  const devH = Math.min(CANVAS_MAX_HEIGHT, Math.max(1, Math.round(Number(meta.deviceHeight) || currentViewport.height)));
  const scrollX = Number.isFinite(Number(meta.scrollOffsetX)) ? Number(meta.scrollOffsetX) : 0;
  const scrollY = Number.isFinite(Number(meta.scrollOffsetY)) ? Number(meta.scrollOffsetY) : 0;
  const psf = Number.isFinite(Number(meta.pageScaleFactor)) && Number(meta.pageScaleFactor) > 0
    ? Number(meta.pageScaleFactor)
    : 1;

  const seq = ++frameSeq;
  const tabIdAtSend = activeTab.tabId;

  const ackTimer = setTimeout(() => {
    const rec = inFlightMap.get(seq);
    if (!rec) return;
    inFlightMap.delete(seq);
    if (!inst.closed) {
      void inst.sendCdp('Page.screencastFrameAck', { sessionId: rec.frameSessionId }, rec.cdpSessionId, 2000).catch(() => {});
    }
  }, CANVAS_ACK_TIMEOUT_MS);
  ackTimer.unref?.();

  inFlightMap.set(seq, {
    tabId: tabIdAtSend,
    cdpSessionId,
    frameSessionId,
    ackTimer,
  });

  const packet = encodeCgbfFrame({
    seq,
    deviceWidth: devW,
    deviceHeight: devH,
    scrollOffsetX: scrollX,
    scrollOffsetY: scrollY,
    pageScaleFactor: psf,
    jpegBuf,
  });

  try {
    ws.send(packet, { binary: true });
  } catch {
    const rec = inFlightMap.get(seq);
    if (rec) {
      clearTimeout(rec.ackTimer);
      inFlightMap.delete(seq);
    }
  }
}

// ── 上行指令校验与执行 ────────────────────────────────────────────────────────

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

async function processViewportQueue(ws, inst) {
  if (viewportInFlight) return;
  viewportInFlight = true;
  try {
    while (pendingViewportReq && activeCanvasWs === ws && !inst.closed && inst.displayMode === 'embedded') {
      const nextVp = pendingViewportReq;
      pendingViewportReq = null;
      currentViewport = nextVp;
      currentQuality = 75;
      isAdjustingQuality = false;
      const tab = inst.resolveTab(null);
      await applyViewportToTab(inst, tab, currentViewport);
      if (!paused && activeCanvasWs === ws && inst.displayMode === 'embedded') {
        await inst.sendCdp('Page.stopScreencast', {}, tab.sessionId, 2000).catch(() => {});
        await startScreencastOnActiveTab(inst, { applyViewport: false });
      }
    }
  } catch { /* ignore */ } finally {
    viewportInFlight = false;
  }
}

async function processInspectQueue(ws, inst) {
  if (inspectInFlight) return;
  inspectInFlight = true;
  try {
    while (pendingInspectReq && activeCanvasWs === ws && !inst.closed && inst.displayMode === 'embedded') {
      const req = pendingInspectReq;
      pendingInspectReq = null;
      let res;
      if (req.type === 'inspect') {
        res = await inst.inspectElementAt(req.x, req.y);
      } else {
        res = await inst.inspectSelection();
      }
      if (activeCanvasWs === ws && ws.readyState === WebSocket.OPEN) {
        sendJson(ws, {
          type: 'inspect_result',
          seq: req.seq,
          kind: res.kind,
          hit: res.hit,
        });
      }
    }
  } catch { /* ignore */ } finally {
    inspectInFlight = false;
  }
}

async function handleAuthenticatedMessage(ws, rawData, isBinary) {
  // 单活跃连接无竞态守卫：被 4409 顶替的旧连接一切在途消息一律丢弃
  if (activeCanvasWs !== ws) return;

  if (isBinary) {
    sendError(ws, 'MB_INVALID_INPUT', '画布上行通道不接受二进制消息');
    return;
  }

  let msg;
  try {
    msg = parseSafeJson(Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData));
  } catch {
    sendError(ws, 'MB_INVALID_INPUT', '画布消息 JSON 格式无效');
    return;
  }
  if (!isPlainObject(msg) || typeof msg.type !== 'string') {
    sendError(ws, 'MB_INVALID_INPUT', '画布消息必须为包含 type 字段的纯对象');
    return;
  }

  const type = msg.type;

  // 1) 独立 frame_ack 通道（不计入控制限流桶，≤ 120 ack/s 超限静默丢弃，switching/window 态同样放行）
  if (type === 'frame_ack') {
    if (!ackLimiter.allow()) return;
    if (!Number.isInteger(msg.seq) || msg.seq <= 0) {
      sendError(ws, 'MB_INVALID_INPUT', 'frame_ack.seq 必须为正整数');
      return;
    }
    const rec = inFlightMap.get(msg.seq);
    if (!rec) return;
    let inst = null;
    try { inst = getActiveInstanceForProfile(activeCanvasProfileId); } catch { inst = null; }
    // 旧页迟到 ack 静默丢弃（避免跨页误确认）
    if (!inst || rec.tabId !== inst.activeTabId) return;
    clearTimeout(rec.ackTimer);
    inFlightMap.delete(msg.seq);
    void inst.sendCdp('Page.screencastFrameAck', { sessionId: rec.frameSessionId }, rec.cdpSessionId, 2000).catch(() => {});
    return;
  }

  // 2) pause（在 switching / window / running 均放行）
  if (type === 'pause') {
    if (!totalCtrlLimiter.allow()) {
      sendError(ws, 'MB_RATE_LIMITED', '画布控制请求频率过高');
      return;
    }
    paused = true;
    try {
      const inst = getActiveInstanceForProfile(activeCanvasProfileId);
      await stopActiveScreencast(inst);
    } catch {
      clearInFlightAndDelayedAcks();
    }
    return;
  }

  // 3) 在线状态与模式上行门禁（switching → MB_MODE_SWITCH_IN_PROGRESS；window → MB_MODE_MISMATCH）
  const snap = getProfileOpSnapshot();
  if (snap.state === 'switching') {
    sendError(ws, 'MB_MODE_SWITCH_IN_PROGRESS', '浏览器正在切换显示模式，暂不接受画布控制指令');
    return;
  }
  if (snap.state !== 'running' || snap.profileId !== activeCanvasProfileId) {
    sendError(ws, 'MB_BROWSER_NOT_RUNNING', '受管浏览器未处于运行状态');
    return;
  }
  let inst;
  try {
    inst = getActiveInstanceForProfile(activeCanvasProfileId);
  } catch (err) {
    sendError(ws, err?.code || 'MB_BROWSER_NOT_RUNNING', err?.message || '受管浏览器未就绪');
    return;
  }
  if (inst.displayMode === 'window') {
    sendError(ws, 'MB_MODE_MISMATCH', '当前处于独立可见窗口模式，画布控制指令已拒绝');
    return;
  }

  // 4) 分层控制限流
  const isMouseMove = type === 'mouse' && msg.action === 'move';
  if (!totalCtrlLimiter.allow()) {
    if (!isMouseMove) sendError(ws, 'MB_RATE_LIMITED', '画布控制消息频率超限 (150/s)');
    return;
  }

  if (type === 'resume') {
    paused = false;
    await startScreencastOnActiveTab(inst, { applyViewport: true });
    return;
  }

  if (type === 'viewport') {
    if (
      !isFiniteNum(msg.width)
      || !isFiniteNum(msg.height)
      || !isFiniteNum(msg.dpr)
      || typeof msg.mobile !== 'boolean'
    ) {
      sendError(ws, 'MB_INVALID_INPUT', 'viewport 参数无效（width/height/dpr 须为有限数字且 mobile 为布尔值）');
      return;
    }
    if (!viewportLimiter.allow()) {
      sendError(ws, 'MB_RATE_LIMITED', '视口调整频率超限 (5/s)');
      return;
    }
    pendingViewportReq = {
      width: Math.round(clamp(msg.width, CANVAS_MIN_WIDTH, CANVAS_MAX_WIDTH)),
      height: Math.round(clamp(msg.height, CANVAS_MIN_HEIGHT, CANVAS_MAX_HEIGHT)),
      dpr: clamp(msg.dpr, 1, 2),
      mobile: msg.mobile,
    };
    void processViewportQueue(ws, inst);
    return;
  }

  if (type === 'mouse') {
    if (!ALLOWED_MOUSE_ACTIONS.has(msg.action) || !isFiniteNum(msg.x) || !isFiniteNum(msg.y)) {
      sendError(ws, 'MB_INVALID_INPUT', 'mouse 事件 action/x/y 参数无效');
      return;
    }
    if (msg.button !== undefined && !ALLOWED_MOUSE_BUTTONS.has(msg.button)) {
      sendError(ws, 'MB_INVALID_INPUT', 'mouse.button 参数无效');
      return;
    }
    if (msg.clickCount !== undefined && (!Number.isInteger(msg.clickCount) || msg.clickCount < 0 || msg.clickCount > 3)) {
      sendError(ws, 'MB_INVALID_INPUT', 'mouse.clickCount 须为 0..3 整数');
      return;
    }
    if (msg.modifiers !== undefined && (!Number.isInteger(msg.modifiers) || msg.modifiers < 0 || msg.modifiers > 15)) {
      sendError(ws, 'MB_INVALID_INPUT', 'mouse.modifiers 须为 0..15 整数');
      return;
    }
    if (msg.action === 'wheel') {
      const dx = msg.deltaX === undefined ? 0 : msg.deltaX;
      const dy = msg.deltaY === undefined ? 0 : msg.deltaY;
      if (!isFiniteNum(dx) || !isFiniteNum(dy) || dx < -2000 || dx > 2000 || dy < -2000 || dy > 2000) {
        sendError(ws, 'MB_INVALID_INPUT', 'mouse wheel deltaX/deltaY 须在 -2000..2000 之间');
        return;
      }
    }
    if (!inputCtrlLimiter.allow()) {
      if (!isMouseMove) sendError(ws, 'MB_RATE_LIMITED', '键鼠事件频率超限 (120/s)');
      return;
    }

    let tab;
    try { tab = inst.resolveTab(null); } catch { return; }
    const cdpType = msg.action === 'move'
      ? 'mouseMoved'
      : msg.action === 'down'
        ? 'mousePressed'
        : msg.action === 'up'
          ? 'mouseReleased'
          : 'mouseWheel';
    const button = msg.button || (msg.action === 'down' || msg.action === 'up' ? 'left' : 'none');
    const cdpParams = {
      type: cdpType,
      x: clamp(msg.x, -4000, 10000),
      y: clamp(msg.y, -4000, 10000),
      button,
      modifiers: msg.modifiers || 0,
      ...(msg.action === 'down' || msg.action === 'up' ? { clickCount: Math.max(1, msg.clickCount || 1) } : {}),
      ...(msg.action === 'wheel' ? { deltaX: msg.deltaX || 0, deltaY: msg.deltaY || 0 } : {}),
    };
    await inst.sendCdp('Input.dispatchMouseEvent', cdpParams, tab.sessionId, 3000).catch(() => {});
    return;
  }

  if (type === 'key') {
    if (msg.action !== 'down' && msg.action !== 'up') {
      sendError(ws, 'MB_INVALID_INPUT', 'key.action 须为 down 或 up');
      return;
    }
    if (typeof msg.key !== 'string' || msg.key.length < 1 || msg.key.length > 32) {
      sendError(ws, 'MB_INVALID_INPUT', 'key.key 须为 1..32 字符字符串');
      return;
    }
    if (msg.code !== undefined && (typeof msg.code !== 'string' || msg.code.length > 32)) {
      sendError(ws, 'MB_INVALID_INPUT', 'key.code 须为 0..32 字符字符串');
      return;
    }
    if (msg.text !== undefined && (typeof msg.text !== 'string' || msg.text.length > 16)) {
      sendError(ws, 'MB_INVALID_INPUT', 'key.text 须为 0..16 字符字符串');
      return;
    }
    if (msg.keyCode !== undefined && (!isFiniteNum(msg.keyCode) || !Number.isInteger(msg.keyCode) || msg.keyCode < 0 || msg.keyCode > 255)) {
      sendError(ws, 'MB_INVALID_INPUT', 'key.keyCode 须为 0..255 整数');
      return;
    }
    if (msg.modifiers !== undefined && (!Number.isInteger(msg.modifiers) || msg.modifiers < 0 || msg.modifiers > 15)) {
      sendError(ws, 'MB_INVALID_INPUT', 'key.modifiers 须为 0..15 整数');
      return;
    }
    if (msg.commands !== undefined) {
      if (
        !Array.isArray(msg.commands)
        || msg.commands.length > 4
        || msg.commands.some((cmd) => typeof cmd !== 'string' || !ALLOWED_KEY_COMMAND_SET.has(cmd))
      ) {
        sendError(ws, 'MB_INVALID_INPUT', 'key.commands 超出数量上限或包含未授权编辑命令');
        return;
      }
    }
    if (!inputCtrlLimiter.allow()) {
      sendError(ws, 'MB_RATE_LIMITED', '键鼠事件频率超限 (120/s)');
      return;
    }

    let tab;
    try { tab = inst.resolveTab(null); } catch { return; }
    const hasText = typeof msg.text === 'string' && msg.text.length > 0;
    const cdpType = msg.action === 'up' ? 'keyUp' : (hasText ? 'keyDown' : 'rawKeyDown');
    const cdpParams = {
      type: cdpType,
      key: msg.key,
      ...(msg.code ? { code: msg.code } : {}),
      ...(msg.keyCode !== undefined ? { windowsVirtualKeyCode: msg.keyCode, nativeVirtualKeyCode: msg.keyCode } : {}),
      ...(msg.modifiers ? { modifiers: msg.modifiers } : {}),
      ...(hasText && msg.action === 'down' ? { text: msg.text, unmodifiedText: msg.text } : {}),
      ...(Array.isArray(msg.commands) && msg.commands.length > 0 ? { commands: msg.commands } : {}),
    };
    await inst.sendCdp('Input.dispatchKeyEvent', cdpParams, tab.sessionId, 3000).catch(() => {});
    return;
  }

  if (type === 'text') {
    if (typeof msg.text !== 'string') {
      sendError(ws, 'MB_INVALID_INPUT', 'text.text 必须为字符串');
      return;
    }
    const charLen = Array.from(msg.text).length;
    if (charLen < 1 || charLen > 2000) {
      sendError(ws, 'MB_INVALID_INPUT', 'text.text 长度须在 1..2000 字符之间');
      return;
    }
    if (!inputCtrlLimiter.allow()) {
      sendError(ws, 'MB_RATE_LIMITED', '文本输入频率超限 (120/s)');
      return;
    }
    let tab;
    try { tab = inst.resolveTab(null); } catch { return; }
    await inst.sendCdp('Input.insertText', { text: msg.text }, tab.sessionId, 3000).catch(() => {});
    return;
  }

  if (type === 'inspect') {
    if (!Number.isInteger(msg.seq) || msg.seq <= 0 || !isFiniteNum(msg.x) || !isFiniteNum(msg.y)) {
      sendError(ws, 'MB_INVALID_INPUT', 'inspect 参数 seq/x/y 无效');
      return;
    }
    if (!inspectLimiter.allow()) {
      sendError(ws, 'MB_RATE_LIMITED', '元素探测频率超限 (20/s)');
      return;
    }
    pendingInspectReq = { type: 'inspect', seq: msg.seq, x: msg.x, y: msg.y };
    void processInspectQueue(ws, inst);
    return;
  }

  if (type === 'inspect_selection') {
    if (!Number.isInteger(msg.seq) || msg.seq <= 0) {
      sendError(ws, 'MB_INVALID_INPUT', 'inspect_selection.seq 必须为正整数');
      return;
    }
    if (!inspectLimiter.allow()) {
      sendError(ws, 'MB_RATE_LIMITED', '划选探测频率超限 (20/s)');
      return;
    }
    pendingInspectReq = { type: 'inspect_selection', seq: msg.seq };
    void processInspectQueue(ws, inst);
    return;
  }

  if (type === 'capture_annotated_base') {
    if (!Number.isInteger(msg.seq) || msg.seq <= 0) {
      sendError(ws, 'MB_INVALID_INPUT', 'capture_annotated_base.seq 必须为正整数');
      return;
    }
    if (!inspectLimiter.allow()) {
      sendError(ws, 'MB_RATE_LIMITED', '同帧截帧请求频率超限 (20/s)');
      return;
    }
    const seq = msg.seq;
    const reqDpr = currentViewport?.dpr || 1;
    void inst.captureAnnotatedBase(null, { dpr: reqDpr }).then((result) => {
      if (activeCanvasWs === ws && ws.readyState === WebSocket.OPEN) {
        sendJson(ws, {
          type: 'capture_annotated_base_result',
          seq,
          ...result,
        });
      }
    }).catch(() => {
      if (activeCanvasWs === ws && ws.readyState === WebSocket.OPEN) {
        sendJson(ws, {
          type: 'capture_annotated_base_result',
          seq,
          failClosedAll: true,
          mimeType: '',
          imageBase64: '',
          viewportWidth: 0,
          viewportHeight: 0,
          dpr: reqDpr,
          bitmapWidth: 0,
          bitmapHeight: 0,
          sensitiveRects: [],
        });
      }
    });
    return;
  }

  sendError(ws, 'MB_INVALID_INPUT', `不支持的画布消息类型: ${type}`);
}

// ── WebSocketServer 实例与首帧认证生命周期 ────────────────────────────────────

const mbCanvasWss = new WebSocketServer({
  noServer: true,
  maxPayload: CANVAS_MAX_PAYLOAD_BYTES,
  perMessageDeflate: false,
});

mbCanvasWss.on('error', () => {});

mbCanvasWss.on('connection', (ws, req) => {
  const wsOrigin = typeof req.headers?.origin === 'string' ? req.headers.origin : '';
  let authenticated = false;
  pendingAuthSockets.add(ws);

  const failAuth = () => {
    pendingAuthSockets.delete(ws);
    if (authTimer) { clearTimeout(authTimer); authTimer = null; }
    if (ws.readyState === WebSocket.OPEN) {
      sendError(ws, 'MB_CANVAS_UNAUTHORIZED', '画布会话鉴权失败或票据已失效');
      try { ws.close(4401, 'Unauthorized'); } catch { /* ignore */ }
    } else {
      try { ws.terminate(); } catch { /* ignore */ }
    }
  };

  let authTimer = setTimeout(failAuth, CANVAS_AUTH_TIMEOUT_MS);
  authTimer.unref?.();

  const onPendingCloseOrErr = () => {
    pendingAuthSockets.delete(ws);
    if (authTimer) { clearTimeout(authTimer); authTimer = null; }
  };
  ws.once('close', onPendingCloseOrErr);
  ws.once('error', onPendingCloseOrErr);

  const onFirstMessage = (rawData, isBinary) => {
    if (authenticated) return;
    pendingAuthSockets.delete(ws);
    if (authTimer) { clearTimeout(authTimer); authTimer = null; }
    ws.removeListener('close', onPendingCloseOrErr);
    ws.removeListener('error', onPendingCloseOrErr);

    if (isBinary) {
      failAuth();
      return;
    }
    let msg;
    try {
      msg = parseSafeJson(Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData));
    } catch {
      failAuth();
      return;
    }
    if (!isPlainObject(msg) || msg.type !== 'auth' || typeof msg.ticket !== 'string' || !TICKET_HEX_RE.test(msg.ticket)) {
      failAuth();
      return;
    }

    const now = Date.now();
    pruneExpiredTickets(now);
    const hash = sha256Hex(msg.ticket);
    const ticketRec = ticketStore.get(hash);
    if (!ticketRec) {
      failAuth();
      return;
    }
    // 原子单次消费：验签前先从池中移除，绝不允许多次重放
    ticketStore.delete(hash);

    if (ticketRec.expiresAt <= now) {
      failAuth();
      return;
    }
    // 强校验签发 Origin 与 WS Upgrade Origin 完全一致
    if ((ticketRec.origin ?? '') !== (wsOrigin ?? '')) {
      failAuth();
      return;
    }

    // 认证时必须仍处于 running 态（若已进入 switching / closing / idle 一律拒认）
    const snap = getProfileOpSnapshot();
    if (snap.state !== 'running' || snap.profileId !== ticketRec.profileId) {
      failAuth();
      return;
    }
    let inst;
    try {
      inst = getActiveInstanceForProfile(ticketRec.profileId);
    } catch {
      failAuth();
      return;
    }

    authenticated = true;

    // 单活跃连接无竞态顶替：先切 activeCanvasWs 引用并清旧在途，再以 4409 关闭旧连接
    const wsOld = activeCanvasWs;
    activeCanvasWs = ws;
    activeCanvasProfileId = inst.profileId;
    paused = false;
    currentQuality = 75;
    isAdjustingQuality = false;
    pendingInspectReq = null;
    pendingViewportReq = null;
    resetLimiters();
    clearInFlightAndDelayedAcks(inst, { flushAcks: true });
    if (wsOld && wsOld !== ws) {
      try { wsOld.close(4409, 'Replaced by new canvas session'); } catch { /* ignore */ }
    }

    // 已认证三处监听器首行均强检 activeCanvasWs !== ws，彻底隔离被 4409 顶替的旧连接
    ws.on('message', (data, bin) => {
      if (activeCanvasWs !== ws) return;
      void handleAuthenticatedMessage(ws, data, bin);
    });
    ws.on('close', () => {
      if (activeCanvasWs !== ws) return;
      activeCanvasWs = null;
      activeCanvasProfileId = null;
      paused = false;
      pendingInspectReq = null;
      pendingViewportReq = null;
      clearInFlightAndDelayedAcks();
      try {
        const curInst = getActiveInstanceForProfile(inst.profileId);
        void stopActiveScreencast(curInst);
      } catch {
        screencastTabId = null;
        screencastSessionId = null;
      }
    });
    ws.on('error', () => {
      if (activeCanvasWs !== ws) return;
      clearInFlightAndDelayedAcks();
    });

    sendJson(ws, {
      type: 'ready',
      profileId: inst.profileId,
      tabId: inst.activeTabId,
      mode: inst.displayMode,
      viewport: { ...currentViewport },
    });

    if (inst.displayMode === 'embedded') {
      void startScreencastOnActiveTab(inst, { applyViewport: true });
    }
  };

  ws.once('message', onFirstMessage);
});

// ── Upgrade 5 重安全门禁（挂载在 server/index.js 单一 upgrade 路由器中）──────────

function rejectUpgrade(socket, status, reason) {
  try {
    if (!socket.destroyed) {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n`);
    }
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

function extractHostBareName(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return '';
  const raw = hostHeader.trim().toLowerCase();
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(1, end) : '';
  }
  const idx = raw.lastIndexOf(':');
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

export function handleManagedBrowserCanvasUpgrade(req, socket, head, {
  parsedUrl,
  isAllowedHost,
  isLocalReq,
  checkOriginSafe,
  isActivePreviewProxyOrigin,
} = {}) {
  // 1) URL 查询参数严禁携带 ticket / token / wt / grant 任一键 → HTTP 400
  if (parsedUrl) {
    for (const key of parsedUrl.searchParams.keys()) {
      if (FORBIDDEN_QUERY_KEYS.has(String(key).toLowerCase())) {
        rejectUpgrade(socket, 400, 'Bad Request');
        return;
      }
    }
  }

  // 2) 本机回环连接、禁边缘代理标记头与回环 Host 校验 → HTTP 403
  const headers = req.headers || {};
  if (
    headers['x-forwarded-for'] !== undefined
    || headers['x-real-ip'] !== undefined
    || headers.forwarded !== undefined
    || headers['cf-connecting-ip'] !== undefined
    || headers['cf-ray'] !== undefined
    || headers['cf-visitor'] !== undefined
    || headers['cf-ipcountry'] !== undefined
  ) {
    rejectUpgrade(socket, 403, 'Forbidden');
    return;
  }
  if (typeof isLocalReq === 'function' && !isLocalReq(req)) {
    rejectUpgrade(socket, 403, 'Forbidden');
    return;
  }
  if (typeof isAllowedHost === 'function' && !isAllowedHost(req)) {
    rejectUpgrade(socket, 403, 'Forbidden');
    return;
  }
  const rawHost = req.headers?.host;
  if (rawHost !== undefined) {
    const bareHost = extractHostBareName(String(rawHost));
    if (!LOOPBACK_HOSTNAMES.has(bareHost)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
  }

  // 3) Sec-Fetch-Site 校验（存在时仅允许 same-origin 或 none）→ HTTP 403
  const rawSfs = req.headers?.['sec-fetch-site'];
  if (rawSfs !== undefined) {
    const sfs = typeof rawSfs === 'string' ? rawSfs.trim().toLowerCase() : '';
    if (sfs !== 'same-origin' && sfs !== 'none') {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
  }

  // 4) Origin 校验（存在时须同站同端口且非活跃本地预览隔离代理源）→ HTTP 403
  const rawOrigin = req.headers?.origin;
  if (rawOrigin !== undefined) {
    if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (typeof isActivePreviewProxyOrigin === 'function' && isActivePreviewProxyOrigin(rawOrigin)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (typeof checkOriginSafe === 'function') {
      const verdict = checkOriginSafe(rawOrigin, req);
      if (!verdict?.ok) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }
    }
    // 进一步确认 Origin 主机为本机回环
    try {
      const ou = new URL(rawOrigin);
      const oHost = ou.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (!LOOPBACK_HOSTNAMES.has(oHost)) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }
    } catch {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
  }

  // 5) 未认证并发连接上限 4 → HTTP 429
  if (pendingAuthSockets.size >= CANVAS_MAX_PENDING_AUTH) {
    rejectUpgrade(socket, 429, 'Too Many Requests');
    return;
  }

  mbCanvasWss.handleUpgrade(req, socket, head, (ws) => {
    mbCanvasWss.emit('connection', ws, req);
  });
}

// ── 控制器事件桥接注册 ────────────────────────────────────────────────────────

registerCanvasEventBridge({
  onClearProfileTickets: (profileId) => {
    clearCanvasTicketsForProfile(profileId);
  },
  onScreencastFrame: (inst, cdpSessionId, params) => {
    handleScreencastFrame(inst, cdpSessionId, params);
  },
  onActiveTabChanged: (inst, tab) => {
    const ws = activeCanvasWs;
    if (!ws || ws.readyState !== WebSocket.OPEN || activeCanvasProfileId !== inst.profileId) return;
    currentQuality = 75;
    isAdjustingQuality = false;
    pendingInspectReq = null;
    sendJson(ws, {
      type: 'tab_switched',
      tabId: tab.tabId,
      url: tab.url || 'about:blank',
      title: tab.title || '',
    });
    if (inst.displayMode === 'embedded' && !paused) {
      void startScreencastOnActiveTab(inst, { applyViewport: true });
    }
  },
  onNavigation: (inst, tab) => {
    const ws = activeCanvasWs;
    if (!ws || ws.readyState !== WebSocket.OPEN || activeCanvasProfileId !== inst.profileId) return;
    sendJson(ws, {
      type: 'navigation',
      tabId: tab.tabId,
      url: tab.url || 'about:blank',
      title: tab.title || '',
    });
  },
  onModeSwitching: (profileId, targetMode) => {
    const ws = activeCanvasWs;
    if (!ws || ws.readyState !== WebSocket.OPEN || activeCanvasProfileId !== profileId) return;
    clearInFlightAndDelayedAcks();
    screencastTabId = null;
    screencastSessionId = null;
    pendingInspectReq = null;
    pendingViewportReq = null;
    sendJson(ws, { type: 'mode_switching', targetMode });
  },
  onModeSwitched: (profileId, payload) => {
    const ws = activeCanvasWs;
    if (!ws || ws.readyState !== WebSocket.OPEN || activeCanvasProfileId !== profileId) return;
    clearInFlightAndDelayedAcks();
    currentQuality = 75;
    isAdjustingQuality = false;
    sendJson(ws, {
      type: 'mode_switched',
      mode: payload.mode,
      tabId: payload.tabId,
      tabIdMap: payload.tabIdMap || {},
      tabs: payload.tabs || [],
    });
    if (payload.mode === 'embedded' && !paused) {
      try {
        const inst = getActiveInstanceForProfile(profileId);
        void startScreencastOnActiveTab(inst, { applyViewport: true });
      } catch { /* ignore */ }
    }
  },
  onModeSwitchFailed: (profileId, payload) => {
    const ws = activeCanvasWs;
    if (!ws || ws.readyState !== WebSocket.OPEN || activeCanvasProfileId !== profileId) return;
    sendJson(ws, {
      type: 'mode_switch_failed',
      targetMode: payload.targetMode,
      code: payload.code || 'MB_MODE_SWITCH_FAILED',
      error: payload.error || '切换浏览器显示模式失败',
    });
  },
  onInstanceClosed: (profileId) => {
    clearCanvasTicketsForProfile(profileId);
    const ws = activeCanvasWs;
    if (ws && (!profileId || activeCanvasProfileId === profileId)) {
      activeCanvasWs = null;
      activeCanvasProfileId = null;
      paused = false;
      screencastTabId = null;
      screencastSessionId = null;
      clearInFlightAndDelayedAcks();
      try { ws.close(4410, 'Managed browser instance closed'); } catch { /* ignore */ }
    }
  },
});

/** 优雅停服或 relisten 时彻底清理票据池、待认证/活跃画布连接与定时资源。 */
export function shutdownManagedBrowserCanvasWs() {
  clearAllCanvasTickets();
  clearInFlightAndDelayedAcks();
  const prev = activeCanvasWs;
  activeCanvasWs = null;
  activeCanvasProfileId = null;
  paused = false;
  screencastTabId = null;
  screencastSessionId = null;
  if (prev) {
    try { prev.terminate(); } catch { /* ignore */ }
  }
  for (const s of [...pendingAuthSockets]) {
    pendingAuthSockets.delete(s);
    try { s.terminate(); } catch { /* ignore */ }
  }
  for (const c of mbCanvasWss.clients) {
    try { c.terminate(); } catch { /* ignore */ }
  }
}

export function getCanvasWsDebugSnapshotForTests() {
  return {
    pendingAuthCount: pendingAuthSockets.size,
    ticketCount: ticketStore.size,
    hasActiveCanvas: Boolean(activeCanvasWs && activeCanvasWs.readyState === WebSocket.OPEN),
    inFlightCount: inFlightMap.size,
    delayedAckCount: delayedAckTimers.size,
    currentQuality,
  };
}
