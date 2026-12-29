// r331: 网页预览纯内存会话态、历史栈与单页评论单缓存（上限 20 条，绝不落 localStorage / sessionStorage）。
// 切至其他右侧面板保活；关闭右侧面板、重置或窗口 pagehide 时按所持 sessionId 安全销毁，避免误杀其他标签页新会话。

function createInitialState() {
  return {
    session: null, // { sessionId, proxyOrigin, entryUrl, pickerNonce, controlNonce, targetOrigin, targetUrl, initialPath }
    currentPath: '/',
    inputUrl: '',
    history: [], // 路径栈（如 ['/', '/dashboard?tab=2#metrics']）
    historyIndex: -1,
    viewport: 'auto', // 'auto' | 'desktop' | 'tablet' | 'mobile'
    pickerEnabled: false,
    annotations: [], // 纯内存评论单（上限 20 条）
    staleNotice: null, // 原会话失效提示
    navNotice: null, // 被动跳离页面提示
  };
}

let state = createInitialState();
const listeners = new Set();

function emit() {
  for (const fn of listeners) {
    try { fn(); } catch {}
  }
}

export function subscribeWebPreviewState(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getWebPreviewState() {
  return state;
}

export function updateWebPreviewState(updater) {
  const next = typeof updater === 'function' ? updater(state) : { ...state, ...updater };
  if (next === state) return state;
  state = next;
  emit();
  return state;
}

export function hasPendingPreviewAnnotations() {
  return Array.isArray(state.annotations) && state.annotations.length > 0;
}

export function hasActivePreviewSession() {
  return Boolean(state.session && state.session.sessionId);
}

export function resetWebPreviewMemoryState({ preserveInputUrl = false } = {}) {
  const prevUrl = preserveInputUrl ? state.inputUrl : '';
  state = {
    ...createInitialState(),
    inputUrl: prevUrl,
  };
  emit();
  return state;
}

/**
 * r352 M2: 判断给定 URL 是否属于空白/新标签页占位 URL（统一大小写归一化，兼容 about:blank、chrome://newtab*、edge://newtab*）。
 */
export function isBlankUrl(rawUrl) {
  if (rawUrl == null) return true;
  const s = String(rawUrl).trim().toLowerCase();
  if (!s) return true;
  if (s === 'about:blank' || s.startsWith('about:blank#') || s.startsWith('about:blank?')) return true;
  if (s.startsWith('chrome://newtab')) return true;
  if (s.startsWith('edge://newtab')) return true;
  return false;
}

/**
 * r352 M2: 内置浏览器舞台状态单一真源纯函数（裸 node 可直接单测）。
 * 返回值 { stage, mountManagedCanvas, overlay } 严格按以下 6 层优先级唯一决定舞台呈现，彻底消除逻辑真空与空白卡死：
 *   1. activeEngine === 'local-direct'                       -> local-direct
 *   2. busyAction === 'launch'                               -> starting
 *   3. (launchError || crashed) && !isManagedRunning         -> launch-error
 *   4. isManagedRunning && instMode === 'window'             -> managed-window
 *   5. isManagedRunning (embedded 或未初始化过渡态)          -> managed-canvas (常驻挂载 WS + overlay 优先级: start-guide > navigating > nav-error > blank start-guide > null)
 *   6. 兜底空闲态                                             -> idle (展示统一非空白起始引导页)
 */
export function deriveBrowserStageState({
  activeEngine = 'idle',
  isManagedRunning = false,
  instMode = null,
  busyAction = '',
  launchError = '',
  crashed = false,
  isNavigating = false,
  navError = '',
  currentTabUrl = '',
  forceStartGuide = false,
} = {}) {
  if (activeEngine === 'local-direct') {
    return { stage: 'local-direct', mountManagedCanvas: false, overlay: null };
  }
  if (busyAction === 'launch') {
    return { stage: 'starting', mountManagedCanvas: false, overlay: null };
  }
  if ((Boolean(launchError) || Boolean(crashed)) && !isManagedRunning) {
    return { stage: 'launch-error', mountManagedCanvas: false, overlay: null };
  }
  if (isManagedRunning === true && instMode === 'window') {
    return { stage: 'managed-window', mountManagedCanvas: false, overlay: null };
  }
  if (isManagedRunning === true) {
    let overlay = null;
    if (forceStartGuide === true) {
      overlay = 'start-guide';
    } else if (isNavigating === true) {
      overlay = 'navigating';
    } else if (Boolean(navError)) {
      overlay = 'nav-error';
    } else if (isBlankUrl(currentTabUrl)) {
      overlay = 'start-guide';
    }
    return { stage: 'managed-canvas', mountManagedCanvas: true, overlay };
  }
  return { stage: 'idle', mountManagedCanvas: false, overlay: null };
}

/**
 * 携带当前所持 sessionId 销毁后端预览代理并清空纯内存状态（不误杀其他标签页的新会话）。
 */
export async function destroyActivePreviewSession({ keepalive = false, clearMemory = true } = {}) {
  const sid = state.session?.sessionId || null;
  if (clearMemory) {
    resetWebPreviewMemoryState();
  }
  if (!sid) return { ok: true, cleared: false };
  try {
    const res = await fetch('/api/web-preview/session', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sid }),
      keepalive,
    });
    if (keepalive) return { ok: true, cleared: true };
    return await res.json().catch(() => ({ ok: res.ok, cleared: res.ok }));
  } catch {
    return { ok: false, cleared: false };
  }
}

// 窗口卸载/关闭时按当前 sessionId 兜底释放隔离代理端口（仅注册一次）
if (typeof window !== 'undefined' && !window.__cguiWebPreviewPagehideBound) {
  window.__cguiWebPreviewPagehideBound = true;
  const cleanupOnExit = () => {
    const sid = state.session?.sessionId;
    if (!sid) return;
    try {
      void fetch('/api/web-preview/session', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid }),
        keepalive: true,
      });
    } catch {}
  };
  window.addEventListener('pagehide', cleanupOnExit);
}
