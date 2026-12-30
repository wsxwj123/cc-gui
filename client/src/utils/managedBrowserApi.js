// r331b: 受管工作浏览器前端 API 封装（仅向 /api/managed-browser/* 及显式声明的授权写端点附带 X-CGUI-Grant-Token 请求头，绝不放 URL 查询参数）。
import { getCuGrantToken, loadCuGrantTokenFromTauri } from './cuGrantToken.js';

function isManagedBrowserApiUrl(url) {
  return typeof url === 'string' && url.startsWith('/api/managed-browser/');
}

async function resolveGrantHeaders(extra = {}, { includeGrant = true } = {}) {
  const headers = { ...extra };
  if (!includeGrant) return headers;
  let token = getCuGrantToken();
  if (!token) {
    try { token = await loadCuGrantTokenFromTauri(); } catch { token = ''; }
  }
  if (token) headers['X-CGUI-Grant-Token'] = token;
  return headers;
}

async function requestJson(url, { method = 'GET', body, signal, withGrant } = {}) {
  const baseHeaders = body !== undefined ? { 'Content-Type': 'application/json' } : {};
  const includeGrant = typeof withGrant === 'boolean' ? withGrant : isManagedBrowserApiUrl(url);
  const headers = await resolveGrantHeaders(baseHeaders, { includeGrant });
  const res = await fetch(url, {
    method,
    headers,
    signal,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error(data?.error || `请求失败 (HTTP ${res.status})`);
    err.status = res.status;
    err.code = data?.code || 'MB_REQUEST_FAILED';
    err.data = data;
    throw err;
  }
  return data;
}

export function normalizeAddressBarUrl(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return '';
  if (s === 'about:blank') return 'about:blank';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return s;
  return `https://${s}`;
}

export const mbGetStatus = (profileId = 'default') => requestJson(`/api/managed-browser/status?profileId=${encodeURIComponent(profileId)}`);
export const mbGetBrowsers = () => requestJson('/api/managed-browser/browsers');
export const mbGetSettings = () => requestJson('/api/managed-browser/settings');
export const mbPostSettings = (patch) => requestJson('/api/managed-browser/settings', { method: 'POST', body: patch });
export const mbGetBrowserPrefs = () => requestJson('/api/prefs/browser');
export const mbPutBrowserPrefs = (patch) => requestJson('/api/prefs/browser', { method: 'PUT', body: patch });
export const mbGetDevServers = () => requestJson('/api/web-preview/dev-servers');
export const mbClearBrowsingData = ({ profileId = 'default', scopes } = {}) => requestJson('/api/managed-browser/data/clear', {
  method: 'POST',
  body: { profileId, ...(scopes !== undefined ? { scopes } : {}) },
});
export const mbOpenExternalUrl = (url) => requestJson('/api/open-url', { method: 'POST', body: { url } });

export const mbStartDownload = (source = 'auto') => requestJson('/api/managed-browser/runtime/download', { method: 'POST', body: { source } });
export const mbGetProgress = () => requestJson('/api/managed-browser/runtime/progress');
export const mbCancelDownload = () => requestJson('/api/managed-browser/runtime/cancel', { method: 'POST', body: {} });
export const mbDeleteRuntime = () => requestJson('/api/managed-browser/runtime', { method: 'DELETE' });

export const mbGetImportSources = () => requestJson('/api/managed-browser/import/sources');
export const mbPreviewImport = (sourceId, profileId = 'default') => requestJson('/api/managed-browser/import/preview', { method: 'POST', body: { sourceId, profileId } });
export const mbApplyImport = (payload) => requestJson('/api/managed-browser/import/apply', { method: 'POST', body: payload });
export const mbGetImported = (profileId = 'default') => requestJson(`/api/managed-browser/imported?profileId=${encodeURIComponent(profileId)}`);
export const mbDeleteImported = (kind = 'all', profileId = 'default') => requestJson(`/api/managed-browser/imported?profileId=${encodeURIComponent(profileId)}&kind=${encodeURIComponent(kind)}`, { method: 'DELETE' });

export const mbLaunch = (payload = { profileId: 'default' }) => requestJson('/api/managed-browser/launch', { method: 'POST', body: payload });
export const mbSwitchMode = (mode, profileId = 'default') => requestJson('/api/managed-browser/switch-mode', { method: 'POST', body: { profileId, mode } });
export const mbCreateCanvasTicket = (profileId = 'default') => requestJson('/api/managed-browser/canvas/ticket', { method: 'POST', body: { profileId } });
export const mbFocus = (profileId = 'default') => requestJson('/api/managed-browser/focus', { method: 'POST', body: { profileId } });
export const mbClose = (profileId = 'default') => requestJson('/api/managed-browser/close', { method: 'POST', body: { profileId } });
export const mbGetTabs = (profileId = 'default') => requestJson(`/api/managed-browser/tabs?profileId=${encodeURIComponent(profileId)}`);
export const mbNewTab = (url = 'about:blank', profileId = 'default') => requestJson('/api/managed-browser/tabs/new', { method: 'POST', body: { profileId, url } });
export const mbActivateTab = (tabId, profileId = 'default') => requestJson('/api/managed-browser/tabs/activate', { method: 'POST', body: { profileId, tabId } });
export const mbCloseTab = (tabId, profileId = 'default') => requestJson('/api/managed-browser/tabs/close', { method: 'POST', body: { profileId, tabId } });
export const mbBackTab = (tabId, profileId = 'default') => requestJson('/api/managed-browser/tabs/back', { method: 'POST', body: { profileId, ...(tabId ? { tabId } : {}) } });
export const mbForwardTab = (tabId, profileId = 'default') => requestJson('/api/managed-browser/tabs/forward', { method: 'POST', body: { profileId, ...(tabId ? { tabId } : {}) } });
export const mbReloadTab = (tabId, profileId = 'default') => requestJson('/api/managed-browser/tabs/reload', { method: 'POST', body: { profileId, ...(tabId ? { tabId } : {}) } });
export const mbNavigate = (url, tabId, profileId = 'default') => requestJson('/api/managed-browser/navigate', { method: 'POST', body: { profileId, ...(tabId ? { tabId } : {}), url } });

export const mbGetAnnotations = (tabId, profileId = 'default') => {
  const qs = new URLSearchParams({ profileId });
  if (tabId) qs.set('tabId', tabId);
  return requestJson(`/api/managed-browser/annotations?${qs.toString()}`);
};
export const mbAddAnnotation = (payload) => requestJson('/api/managed-browser/annotations', { method: 'POST', body: payload });
export const mbPatchAnnotation = (id, comment, tabId, profileId = 'default') => requestJson(`/api/managed-browser/annotations/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: { profileId, ...(tabId ? { tabId } : {}), comment },
});
export const mbDeleteAnnotation = (id, tabId, profileId = 'default') => {
  const qs = new URLSearchParams({ profileId });
  if (tabId) qs.set('tabId', tabId);
  return requestJson(`/api/managed-browser/annotations/${encodeURIComponent(id)}?${qs.toString()}`, { method: 'DELETE' });
};
export const mbClearAnnotations = (tabId, profileId = 'default') => {
  const qs = new URLSearchParams({ profileId });
  if (tabId) qs.set('tabId', tabId);
  return requestJson(`/api/managed-browser/annotations?${qs.toString()}`, { method: 'DELETE' });
};
export const mbSetAnnotationMode = (active, tabId, profileId = 'default') => requestJson('/api/managed-browser/annotations/mode', {
  method: 'POST',
  body: { profileId, ...(tabId ? { tabId } : {}), active: Boolean(active) },
});
export const mbCaptureAnnotation = (mode, tabId, profileId = 'default') => requestJson('/api/managed-browser/annotations/capture', {
  method: 'POST',
  body: { profileId, ...(tabId ? { tabId } : {}), mode },
});
export const mbFormatAnnotations = (items, headerNote) => requestJson('/api/managed-browser/annotations/format', {
  method: 'POST',
  body: { items, ...(headerNote ? { headerNote } : {}) },
});
export const mbHandoff = (payload) => requestJson('/api/managed-browser/handoff', { method: 'POST', body: payload });

/** 通过公开电脑操控授权端点开启或撤销接管已登录浏览器权限（Tauri 下扩权需携带桌面管理凭证头）。 */
export const mbSetTakeoverGrant = (browserProfile) => requestJson('/api/computer-use/grants', {
  method: 'POST',
  body: { browserProfile: Boolean(browserProfile) },
  withGrant: true,
});

/** 带管理凭证头拉取缩略图二进制并转为临时 blob: 对象地址（严禁把凭证放入 URL 查询参数）。 */
export async function mbFetchScreenshotObjectUrl({ profileId = 'default', tabId, maxWidth = 640, signal } = {}) {
  const qs = new URLSearchParams({ profileId, maxWidth: String(maxWidth) });
  if (tabId) qs.set('tabId', tabId);
  const headers = await resolveGrantHeaders();
  const res = await fetch(`/api/managed-browser/screenshot?${qs.toString()}`, {
    method: 'GET',
    headers,
    signal,
    cache: 'no-store',
  });
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    const err = new Error(data?.error || `截图拉取失败 (HTTP ${res.status})`);
    err.code = data?.code || 'MB_SCREENSHOT_FAILED';
    throw err;
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

/** 经带头 fetch 流式读取 SSE（仅对 /api/managed-browser/* 附带管理凭证头，严禁 URL 查询参数带凭证）。 */
export async function subscribeFetchSse(url, { onEvent, onError, signal } = {}) {
  const headers = await resolveGrantHeaders(
    { Accept: 'text/event-stream' },
    { includeGrant: isManagedBrowserApiUrl(url) },
  );
  const res = await fetch(url, {
    method: 'GET',
    headers,
    signal,
    cache: 'no-store',
  });
  if (!res.ok || !res.body) {
    const err = new Error(`SSE 订阅失败 (HTTP ${res.status})`);
    err.status = res.status;
    onError?.(err);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        if (!frame.trim() || frame.trim().startsWith(':')) continue;
        let eventName = 'message';
        const dataLines = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        const raw = dataLines.join('\n');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* ignore */ }
        onEvent?.({ event: eventName, data: raw, json });
      }
    }
  } catch (err) {
    if (!signal?.aborted) onError?.(err);
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}
