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
