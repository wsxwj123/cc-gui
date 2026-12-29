// r338: cgui:open-in-browser 原子队列与订阅回调 + 受管画布未填评论关闭确认共享查询。
// 面板未挂载、首次加载中或受管实例处于 launching/switching/closing 过渡态期间的请求一律保序排队，绝不丢事件。
import { hasPendingPreviewAnnotations } from './webPreviewSessionState.js';

const MAX_QUEUE_LEN = 32;

const pendingQueue = [];
const subscribers = new Set();
let pendingErrorBanner = null;
let managedPendingAnnotationsCount = 0;

export function enqueueBrowserOpenRequest(item) {
  if (!item || typeof item !== 'object') return;
  if (pendingQueue.length >= MAX_QUEUE_LEN) {
    pendingQueue.shift();
  }
  pendingQueue.push(item);
  for (const fn of subscribers) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function setPendingBrowserErrorBanner(msg) {
  pendingErrorBanner = typeof msg === 'string' && msg ? msg : null;
  for (const fn of subscribers) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function consumePendingBrowserErrorBanner() {
  const msg = pendingErrorBanner;
  pendingErrorBanner = null;
  return msg;
}

export function peekBrowserOpenQueueLength() {
  return pendingQueue.length;
}

export function shiftBrowserOpenRequest() {
  return pendingQueue.length > 0 ? pendingQueue.shift() : null;
}

export function subscribeBrowserOpenQueue(listener) {
  if (typeof listener !== 'function') return () => {};
  subscribers.add(listener);
  if (pendingQueue.length > 0 || pendingErrorBanner) {
    try { listener(); } catch { /* ignore */ }
  }
  return () => {
    subscribers.delete(listener);
  };
}

export function clearPendingBrowserOpenQueue() {
  pendingQueue.length = 0;
  pendingErrorBanner = null;
}

export function clearBrowserOpenQueueForTests() {
  pendingQueue.length = 0;
  pendingErrorBanner = null;
  managedPendingAnnotationsCount = 0;
}

/** 受管画布模式纯内存 1A 评论单数量同步（供 App.jsx 统一关闭右侧面板确认守卫查询）。 */
export function setManagedCanvasPendingAnnotationsCount(count) {
  const n = Number(count);
  managedPendingAnnotationsCount = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function hasPendingManagedCanvasAnnotations() {
  return managedPendingAnnotationsCount > 0;
}

export function hasAnyPendingBrowserAnnotations() {
  return hasPendingPreviewAnnotations() || hasPendingManagedCanvasAnnotations();
}
