// r250:电脑操控「面板凭证」与桌面窗口凭证。非 Tauri 宿主(开发/测试/旧验收自起后端)在 WS 握手通过后对该连接
// 单发 {type:'cu:grant-token', token};原生 Tauri 外壳宿主(r250 安全修复起)不经 WS 下发,由后端写入
// ~/.claude-gui/cu-runtime/panel-token,页面经原生命令 cu_grant_token() 读取(见 loadCuGrantTokenFromTauri)。
// 原生窗口拿到凭证后同时写入仅同源路径 Cookie cgui_wt 并包装 window.fetch(同源 /api 请求先等凭证就绪再补
// 请求头),覆盖 <img>/<audio>/<video>/CSS/WebSocket 等不经过 fetch 的同源请求;普通浏览器页面没有
// __TAURI_INTERNALS__,不取凭证、不写 Cookie、不包装 fetch。
// 凭证只放内存(模块级变量):不写 localStorage / sessionStorage —— 凭证落到持久存储,
// 任何能读浏览器存储的东西都能拿去盲打授权接口。服务重启后 WS 重连或外壳重新读取会覆盖。

let grantToken = '';
let proposalToken = '';
let tokenLoadPromise = null;
let fetchGateInstalled = false;

export function setCuGrantToken(token) {
  if (typeof token !== 'string' || !token) return; // 非字符串 / 空串忽略,不清掉已有值
  grantToken = token;
}

export function getCuGrantToken() {
  return grantToken;
}

/** r366 M5: 非 Tauri 非本机非受限浏览器（如 LAN）专用的内存级提案访问令牌，与电脑操控 grantToken 完全隔离。 */
export function setProposalToken(token) {
  if (typeof token !== 'string' || !token) return;
  proposalToken = token;
}

export function getProposalToken() {
  return proposalToken;
}

export function isTauriWindow() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const TAURI_CROSS_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

/** 判断当前页面是否运行在 Tauri 跨源桌面协议下（须使用 credentials: 'omit' + 原生令牌）。 */
export function isTauriCrossOriginPage() {
  try {
    return typeof window !== 'undefined' && TAURI_CROSS_ORIGINS.has(window.location?.origin || '');
  } catch {
    return false;
  }
}

/** 构造子会话提案 HTTP 请求选项：Tauri 跨源显式 credentials: 'omit'，并附原生/WS 内存令牌。 */
export function buildProposalFetchOptions(methodOrInit = {}, extraInit = {}) {
  const init = typeof methodOrInit === 'string'
    ? { ...(extraInit || {}), method: methodOrInit }
    : (methodOrInit && typeof methodOrInit === 'object' ? { ...methodOrInit } : {});
  const headers = new Headers(init.headers || undefined);
  const tok = getCuGrantToken() || getProposalToken();
  if (tok && !headers.has('X-CGUI-Grant-Token')) {
    headers.set('X-CGUI-Grant-Token', tok);
  }
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const crossOriginTauri = isTauriCrossOriginPage();
  return {
    cache: 'no-store',
    ...init,
    headers,
    ...(crossOriginTauri ? { credentials: 'omit' } : {}),
  };
}

function applyWindowCookie(token) {
  try {
    if (typeof document !== 'undefined') document.cookie = `cgui_wt=${token}; Path=/; SameSite=Strict`;
  } catch { /* 无 document(非浏览器环境) */ }
}

function announceTokenReady() {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('cgui:cu-grant-token', { detail: { ok: true } }));
    }
  } catch { /* 事件派发失败不影响凭证使用 */ }
}

async function readGrantTokenFromTauri() {
  if (!isTauriWindow()) return '';
  try {
    // 不静态 import @tauri-apps/api/core:旧单测在 node 里直接 import 本模块,无 window 时不会走到这里。
    const core = await import('@tauri-apps/api/core');
    const token = await core.invoke('cu_grant_token');
    if (typeof token === 'string' && /^[0-9a-fA-F]{64}$/.test(token)) {
      setCuGrantToken(token);
      applyWindowCookie(token);
      announceTokenReady();
      return token;
    }
  } catch { /* 非 Tauri 环境或原生命令失败:静默 */ }
  return '';
}

// 缓存 Promise:挂载与每个 fetch 复用一次 invoke;失败后清缓存允许下次重试。
// 缓存成功时每次调用再写一次同值 Cookie(幂等),避免会话期间 Cookie 被清掉后取不到。
export async function loadCuGrantTokenFromTauri() {
  if (!isTauriWindow()) return '';
  if (!tokenLoadPromise) {
    const p = readGrantTokenFromTauri().then((token) => {
      if (!token && tokenLoadPromise === p) tokenLoadPromise = null;
      return token;
    }).catch(() => {
      if (tokenLoadPromise === p) tokenLoadPromise = null;
      return '';
    });
    tokenLoadPromise = p;
  }
  const token = await tokenLoadPromise;
  if (token) applyWindowCookie(token);
  return token;
}

// 强制重新读取窗口凭证:后端进程重启后面板凭证会换新,缓存里的旧值会让 Cookie 与请求头持续被窗口凭证门拒绝。
// 丢弃缓存(含已成功缓存的值)后走一次 invoke,成功后同时更新内存凭证、Cookie 并派发就绪事件;失败时缓存为空,下次可重试。
export async function refreshCuGrantTokenFromTauri() {
  tokenLoadPromise = null;
  return loadCuGrantTokenFromTauri();
}

function sameOriginApiUrl(input) {
  try {
    const raw = typeof input === 'string' ? input
      : (input && typeof input.url === 'string' ? input.url : '');
    if (!raw) return false;
    const base = (typeof window !== 'undefined' && window.location && typeof window.location.href === 'string' && window.location.href)
      || 'http://localhost/';
    const target = new URL(raw, base);
    const origin = new URL(base).origin;
    if (target.origin !== origin) return false;
    const p = target.pathname.toLowerCase();
    return p === '/api' || p.startsWith('/api/');
  } catch {
    return false;
  }
}

/**
 * 原生 Tauri 窗口内包装 window.fetch(幂等,只包一次):同源 /api/ 请求先 await 凭证就绪(保证 Cookie 已设;
 * 失败不阻止请求,由服务端拒绝),拿到 token 且调用方未显式带 X-CGUI-Grant-Token 时补上该请求头。
 * 非 Tauri 页面不包装任何东西。
 */
export function installTauriFetchGate() {
  if (fetchGateInstalled) return;
  if (!isTauriWindow() || typeof window.fetch !== 'function') return;
  const origFetch = window.fetch;
  window.fetch = async function tauriWindowFetch(input, init) {
    let token = '';
    const isRequestObj = typeof Request !== 'undefined' && input instanceof Request;
    const rawUrl = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
    if (sameOriginApiUrl(rawUrl)) {
      try { token = await loadCuGrantTokenFromTauri(); } catch { token = ''; }
    }
    if (token) {
      if (isRequestObj) {
        if (!input.headers.has('X-CGUI-Grant-Token')) {
          const headers = new Headers(input.headers);
          headers.set('X-CGUI-Grant-Token', token);
          input = new Request(input, { headers });
        }
      } else {
        const headers = new Headers((init && init.headers) || undefined);
        if (!headers.has('X-CGUI-Grant-Token')) {
          headers.set('X-CGUI-Grant-Token', token);
          init = { ...(init || {}), headers };
        }
      }
    }
    return origFetch.call(window, input, init);
  };
  fetchGateInstalled = true;
}

// 模块加载即尝试安装(非 Tauri / 无 window 时什么都不做,旧单测在 node 里直接 import 不受影响)。
installTauriFetchGate();
