// r293: 单窗格消息流显示宽度（--cgui-single-pane-content-max）的持久化、夹紧与对称拖拽计算纯函数。
// 脱离 DOM 依赖运行，可在浏览器启动预载、组件拖拽及 Node 单元测试中直接复用。

export const STORAGE_KEY_CHAT_CONTENT_WIDTH = 'cgui-chat-content-width';
export const CSS_VAR_SINGLE_PANE_CONTENT_MAX = '--cgui-single-pane-content-max';
export const MIN_CHAT_CONTENT_WIDTH = 480;
export const MAX_CHAT_CONTENT_WIDTH = 1600;
// 对齐消息气泡外层 `px-6`（左右各 24px，合计 48px），消除拉满时的死区与读数跳变。
export const DEFAULT_PANE_PAD_PX = 48;
// 单侧外挂拖柄宽度（纯内容列外侧，0px 内侵）与右侧 TurnScrubber 占用的安全留白。
export const CHAT_WIDTH_HANDLE_OUTSET_PX = 12;
export const TURN_SCRUBBER_SAFE_PX = 24;
export const TURN_SCRUBBER_RESERVE_PX = (TURN_SCRUBBER_SAFE_PX + CHAT_WIDTH_HANDLE_OUTSET_PX) * 2; // 72px
export const ADAPTIVE_BREATHING_MARGIN_PX = 88;
export const ADAPTIVE_MID_FLOOR_PX = 560;
export const CHAT_WIDTH_DRAG_THRESHOLD_PX = 3;

function defaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function defaultRoot() {
  try {
    return typeof document !== 'undefined' ? document.documentElement : null;
  } catch {
    return null;
  }
}

export function clampChatContentWidth(px, maxAllowed = MAX_CHAT_CONTENT_WIDTH) {
  if (px === null || px === undefined || px === '') return null;
  if (typeof px === 'boolean') return null;
  const num = typeof px === 'string' ? Number(px.trim()) : Number(px);
  if (!Number.isFinite(num) || num <= 0) return null;
  const upperBound = Number.isFinite(maxAllowed) && maxAllowed > 0
    ? Math.min(MAX_CHAT_CONTENT_WIDTH, Math.max(MIN_CHAT_CONTENT_WIDTH, maxAllowed))
    : MAX_CHAT_CONTENT_WIDTH;
  return Math.round(Math.min(upperBound, Math.max(MIN_CHAT_CONTENT_WIDTH, num)));
}

export function getEffectivePadPx(hasScrubber = false, panePadPx = DEFAULT_PANE_PAD_PX) {
  const pad = Number.isFinite(panePadPx) && panePadPx >= 0 ? panePadPx : DEFAULT_PANE_PAD_PX;
  return hasScrubber ? Math.max(pad, TURN_SCRUBBER_RESERVE_PX) : pad;
}

/**
 * 与 index.css `[data-cgui-single-chat="1"]` 的 `--cgui-chat-adaptive-cap` 公式严格同源：
 *   cap = min(paneW - effectivePad, max(min(paneW - effectivePad, 560), paneW - 88))
 */
export function getAdaptiveChatWidthCap(paneWidth, { hasScrubber = false, panePadPx = DEFAULT_PANE_PAD_PX } = {}) {
  if (paneWidth === null || paneWidth === undefined) return MAX_CHAT_CONTENT_WIDTH;
  const pw = Number(paneWidth);
  if (!Number.isFinite(pw) || pw <= 0) return MAX_CHAT_CONTENT_WIDTH;
  const effectivePad = getEffectivePadPx(hasScrubber, panePadPx);
  const avail = pw - effectivePad;
  const cap = Math.min(avail, Math.max(Math.min(avail, ADAPTIVE_MID_FLOOR_PX), pw - ADAPTIVE_BREATHING_MARGIN_PX));
  return Math.floor(cap);
}

/**
 * 返回当前单窗格容器允许拖拽的最大列宽；
 * 当自适应上限 <= MIN_CHAT_CONTENT_WIDTH (480px) 时返回 null（隐藏/禁用拖柄，避免 min >= max 与覆盖大屏偏好）。
 */
export function getEffectiveMaxChatWidth(paneWidth, { hasScrubber = false, panePadPx = DEFAULT_PANE_PAD_PX } = {}) {
  if (paneWidth === null || paneWidth === undefined) return MAX_CHAT_CONTENT_WIDTH;
  const pw = Number(paneWidth);
  if (!Number.isFinite(pw) || pw <= 0) return MAX_CHAT_CONTENT_WIDTH;
  const cap = getAdaptiveChatWidthCap(pw, { hasScrubber, panePadPx });
  if (!Number.isFinite(cap) || cap <= MIN_CHAT_CONTENT_WIDTH) return null;
  return Math.min(MAX_CHAT_CONTENT_WIDTH, cap);
}

export function getMaxAllowedChatWidth(paneWidth, panePadPx = DEFAULT_PANE_PAD_PX) {
  if (paneWidth === null || paneWidth === undefined) return MAX_CHAT_CONTENT_WIDTH;
  const pw = Number(paneWidth);
  if (!Number.isFinite(pw) || pw <= 0) return MAX_CHAT_CONTENT_WIDTH;
  const pad = Number.isFinite(panePadPx) && panePadPx >= 0 ? panePadPx : DEFAULT_PANE_PAD_PX;
  const available = pw - pad;
  // 极窄视口下可用列宽本身小于最小宽度 480px：禁止拖拽，保护大屏已持久化的用户宽度不被覆盖。
  if (available < MIN_CHAT_CONTENT_WIDTH) return null;
  return Math.round(Math.min(MAX_CHAT_CONTENT_WIDTH, available));
}

export function readChatContentWidth(storage = defaultStorage()) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  let raw;
  try {
    raw = storage.getItem(STORAGE_KEY_CHAT_CONTENT_WIDTH);
  } catch {
    return null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return clampChatContentWidth(raw);
}

export function writeChatContentWidth(px, storage = defaultStorage()) {
  const clamped = clampChatContentWidth(px);
  if (clamped === null) return null;
  if (storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(STORAGE_KEY_CHAT_CONTENT_WIDTH, String(clamped));
    } catch {}
  }
  return clamped;
}

export function clearChatContentWidth(storage = defaultStorage()) {
  if (!storage || typeof storage.removeItem !== 'function') return;
  try {
    storage.removeItem(STORAGE_KEY_CHAT_CONTENT_WIDTH);
  } catch {}
}

export function applyChatContentWidth(px, root = defaultRoot(), priority = '') {
  if (!root || !root.style) return null;
  if (px === null || px === undefined) {
    try {
      root.style.removeProperty(CSS_VAR_SINGLE_PANE_CONTENT_MAX);
    } catch {}
    return null;
  }
  const clamped = clampChatContentWidth(px);
  if (clamped === null) return null;
  const prio = priority === 'important' ? 'important' : '';
  try {
    root.style.setProperty(CSS_VAR_SINGLE_PANE_CONTENT_MAX, `${clamped}px`, prio);
  } catch {}
  return clamped;
}

// r385 E1: 分屏窗格按窗格作用域覆写 --content-max（写在所属窗格壳元素上，只影响该窗格子树），
// 不触碰全局 --cgui-single-pane-content-max 与本地存储。
export const CSS_VAR_PANE_SCOPED_CONTENT_MAX = '--content-max';

export function applyScopedChatContentWidth(el, px, priority = '') {
  if (!el || !el.style) return null;
  const clamped = clampChatContentWidth(px);
  if (clamped === null) return null;
  const prio = priority === 'important' ? 'important' : '';
  try {
    el.style.setProperty(CSS_VAR_PANE_SCOPED_CONTENT_MAX, `${clamped}px`, prio);
  } catch {}
  return clamped;
}

export function restoreScopedChatContentWidth(el, value, priority = '') {
  if (!el || !el.style) return;
  try {
    if (value) el.style.setProperty(CSS_VAR_PANE_SCOPED_CONTENT_MAX, value, priority);
    else el.style.removeProperty(CSS_VAR_PANE_SCOPED_CONTENT_MAX);
  } catch {}
}

export function clearScopedChatContentWidth(el) {
  if (!el || !el.style) return;
  try {
    el.style.removeProperty(CSS_VAR_PANE_SCOPED_CONTENT_MAX);
  } catch {}
}

export function computeResizedChatWidth({
  side,
  startWidth,
  deltaPx,
  paneWidth,
  panePadPx = DEFAULT_PANE_PAD_PX,
  hasScrubber = false,
}) {
  const base = Number(startWidth);
  const delta = Number(deltaPx);
  if (!Number.isFinite(base) || base <= 0 || !Number.isFinite(delta)) return null;
  const effectiveMax = getEffectiveMaxChatWidth(paneWidth, { hasScrubber, panePadPx });
  if (effectiveMax === null || effectiveMax <= MIN_CHAT_CONTENT_WIDTH) return null;
  const raw = side === 'left' ? base - delta * 2 : base + delta * 2;
  return clampChatContentWidth(raw, effectiveMax);
}
