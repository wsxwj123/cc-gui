// r293: 单窗格消息流显示宽度（--content-max）的持久化、夹紧与对称拖拽计算纯函数。
// 脱离 DOM 依赖运行，可在浏览器启动预载、组件拖拽及 Node 单元测试中直接复用。

export const STORAGE_KEY_CHAT_CONTENT_WIDTH = 'cgui-chat-content-width';
export const MIN_CHAT_CONTENT_WIDTH = 480;
export const MAX_CHAT_CONTENT_WIDTH = 1600;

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

export function applyChatContentWidth(px, root = defaultRoot()) {
  if (!root || !root.style) return null;
  if (px === null || px === undefined) {
    try {
      root.style.removeProperty('--content-max');
    } catch {}
    return null;
  }
  const clamped = clampChatContentWidth(px);
  if (clamped === null) return null;
  try {
    root.style.setProperty('--content-max', `${clamped}px`);
  } catch {}
  return clamped;
}

export function computeResizedChatWidth({ side, startWidth, deltaPx, paneWidth }) {
  const base = Number(startWidth);
  const delta = Number(deltaPx);
  if (!Number.isFinite(base) || base <= 0 || !Number.isFinite(delta)) return null;
  const maxAllowed = Number.isFinite(paneWidth) && paneWidth > 0
    ? Math.min(MAX_CHAT_CONTENT_WIDTH, Math.max(MIN_CHAT_CONTENT_WIDTH, paneWidth - 32))
    : MAX_CHAT_CONTENT_WIDTH;
  const raw = side === 'left' ? base - delta * 2 : base + delta * 2;
  return clampChatContentWidth(raw, maxAllowed);
}
