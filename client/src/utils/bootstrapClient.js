// r398 M2: 前端首屏引导客户端（纯 in-flight single-flight + 单调序号防乱序 + 有限指数退避重试 + 统一状态复位）。
// 设计约束：
//   - 仅做 in-flight Promise 单飞去重，结算即清除，绝不做 3s 静态结果缓存；
//   - 仅网络异常与 HTTP 5xx 执行最多 3 次指数退避重试（300ms -> 900ms -> 1800ms）；4xx/畸形响应立即落错误态；
//   - 唯一业务解锁判据：data?.ok === true && data.authed === true；
//   - resetAuthSessionState() 原子清空全部内存缓存与 store，用于无刷新登录、登出、401 与 WS 4001/session_revoked。
import { useStore } from '../stores/sessionStore.js';
import { resetSwrCache } from './swrCache.js';
import { resetAgentsActivePoller } from './agentsActivePoller.js';
import { useStreamProgressStore } from '../stores/streamProgressStore.js';
import { useAutomationStore } from '../stores/automationStore.js';
import { useOnboardingStore } from '../stores/onboardingStore.js';
import { useUpdateStore } from '../stores/updateStore.js';
import { resetXsessionState } from './xsession.js';
import { resetProviderListFetch } from './providerListFetch.js';
import { resetReattachSnapshots } from './reattach.js';
import { resetCompletionTracker } from './sessionDots.js';

export const DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS = Object.freeze([300, 900, 1800]);

let bootReqSeq = 0;
let inFlight = null; // { seq, controller, promise } | null
const registeredResetCleanups = new Set();

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** 校验 /api/bootstrap 响应体结构合法性（防畸形 JSON / 非对象 / 缺关键契约字段）。 */
export function isValidBootstrapPayload(data) {
  if (!isPlainObject(data)) return false;
  if (data.ok !== true) return false;
  if (typeof data.authed !== 'boolean') return false;
  if (!isPlainObject(data.auth)) return false;
  if (!isPlainObject(data.health)) return false;
  return true;
}

/** 唯一业务解锁判据：必须同时满足 ok === true 且 authed === true。 */
export function isBootstrapAuthed(data) {
  return isValidBootstrapPayload(data) && data.authed === true;
}

/** 桌面宿主本机无窗凭证受限提示判据。 */
export function isBootstrapWindowRestricted(data) {
  return isValidBootstrapPayload(data) && data.authed === false && data.windowRestricted === true;
}

/** 从 /api/bootstrap 载荷提取标准化 remoteAuth 域信息。 */
export function extractRemoteAuthFromBootstrap(data) {
  const auth = isPlainObject(data?.auth) ? data.auth : {};
  const authed = isBootstrapAuthed(data);
  const accessProfile = authed && typeof auth.accessProfile === 'string' && auth.accessProfile
    ? auth.accessProfile
    : null;
  return {
    resolved: true,
    authed: Boolean(authed),
    isLocal: auth.isLocal === true,
    viaTunnel: Boolean(auth.viaTunnel),
    required: Boolean(auth.required),
    accessProfile,
  };
}

function defaultSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve();
    };
    const timer = setTimeout(done, ms);
    const onAbort = () => {
      clearTimeout(timer);
      done();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function getBootstrapSeq() {
  return bootReqSeq;
}

export function isBootstrapResponseCurrent(seq) {
  return Number.isInteger(seq) && seq === bootReqSeq;
}

/** 中止当前在飞的 /api/bootstrap 请求并推进单调序号，拦截所有旧请求乱序回写。 */
export function abortBootstrapInFlight() {
  bootReqSeq += 1;
  const cur = inFlight;
  inFlight = null;
  if (cur?.controller) {
    try { cur.controller.abort(); } catch {}
  }
  return bootReqSeq;
}

/**
 * 发起 GET /api/bootstrap（纯 in-flight single-flight，无静态结果缓存）。
 * - 网络异常或 HTTP >= 500：执行最多 retryDelays.length 次指数退避重试（默认 300ms -> 900ms -> 1800ms）；
 * - 非预期 4xx 或畸形 JSON：不重试，直接返回结构化失败结果供错误屏展示；
 * - 结算立即释放 inFlight 句柄，后续调用必定发起新鲜请求。
 */
export function fetchBootstrap({
  forceNew = false,
  retryDelays = DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS,
  fetchImpl = (...args) => globalThis.fetch(...args),
  sleepImpl = defaultSleep,
} = {}) {
  if (!forceNew && inFlight) {
    return inFlight.promise;
  }
  const seq = abortBootstrapInFlight();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const signal = controller?.signal;
  const delays = Array.isArray(retryDelays) ? retryDelays : DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS;
  const maxAttempts = 1 + delays.length;

  const entry = { seq, controller, promise: null };

  const run = (async () => {
    let attempts = 0;
    let lastError = '无法连接服务，请稍后重试';
    let lastStatus = 0;
    let lastKind = 'network_error';

    for (let i = 0; i < maxAttempts; i += 1) {
      if (signal?.aborted || seq !== bootReqSeq) {
        return { ok: false, aborted: true, seq, attempts };
      }
      attempts += 1;
      try {
        const res = await fetchImpl('/api/bootstrap', { cache: 'no-store', signal });
        if (signal?.aborted || seq !== bootReqSeq) {
          return { ok: false, aborted: true, seq, attempts };
        }
        const status = Number(res?.status) || 0;
        if (status >= 500) {
          lastStatus = status;
          lastKind = 'server_error';
          lastError = `服务暂时不可用（HTTP ${status}），请重试`;
          if (i < delays.length) {
            await sleepImpl(delays[i], signal);
            continue;
          }
          return { ok: false, kind: lastKind, status: lastStatus, error: lastError, seq, attempts };
        }
        if (status !== 200) {
          let errMsg = `引导请求失败（HTTP ${status}），请重试`;
          try {
            const body = await res.json();
            if (typeof body?.error === 'string' && body.error.trim()) errMsg = body.error.trim();
          } catch {}
          return { ok: false, kind: 'http_error', status, error: errMsg, seq, attempts };
        }
        let data = null;
        try {
          data = await res.json();
        } catch {
          return {
            ok: false,
            kind: 'invalid_payload',
            status: 200,
            error: '服务端返回了无法解析的引导数据，请重试',
            seq,
            attempts,
          };
        }
        if (signal?.aborted || seq !== bootReqSeq) {
          return { ok: false, aborted: true, seq, attempts };
        }
        if (!isValidBootstrapPayload(data)) {
          return {
            ok: false,
            kind: 'invalid_payload',
            status: 200,
            error: '服务端返回的引导数据结构异常，请重试',
            seq,
            attempts,
          };
        }
        return { ok: true, status: 200, data, seq, attempts };
      } catch (err) {
        if (signal?.aborted || seq !== bootReqSeq || err?.name === 'AbortError') {
          return { ok: false, aborted: true, seq, attempts };
        }
        lastStatus = 0;
        lastKind = 'network_error';
        lastError = '网络连接失败，请检查网络或服务状态后重试';
        if (i < delays.length) {
          await sleepImpl(delays[i], signal);
          continue;
        }
        return { ok: false, kind: lastKind, status: 0, error: lastError, seq, attempts };
      }
    }
    return { ok: false, kind: lastKind, status: lastStatus, error: lastError, seq, attempts };
  })().finally(() => {
    if (inFlight === entry) inFlight = null;
  });

  entry.promise = run;
  inFlight = entry;
  return run;
}

/**
 * 注册随认证切域/登出同步执行的清理回调（供 App.jsx 清理组件外缓存与面板，以及 M3 清理 toolPayloadStore）。
 */
export function registerAuthResetCleanup(fn) {
  if (typeof fn !== 'function') return () => {};
  registeredResetCleanups.add(fn);
  return () => { registeredResetCleanups.delete(fn); };
}

/**
 * 统一认证态全量复位（登录切域前、主动登出、401、WS 4001/session_revoked 共用）：
 * 1. 中止在飞 bootstrap / SWR / agentsActivePoller / 6 窗格历史请求并推进代次；
 * 2. 清空全部独立模块缓存与 Zustand store；
 * 3. 执行全部已注册的扩展清理（如关闭所有抽屉/右侧面板、清窗口解析缓存等）。
 */
export function resetAuthSessionState({ keepRemoteAuth = false, extraCleanup = null } = {}) {
  abortBootstrapInFlight();
  try { resetSwrCache(); } catch {}
  try { resetAgentsActivePoller(); } catch {}
  try { useStreamProgressStore.getState().resetAll?.(); } catch {}
  try { useAutomationStore.getState().reset?.(); } catch {}
  try { useOnboardingStore.getState().reset?.(); } catch {}
  try { useUpdateStore.getState().reset?.(); } catch {}
  try { resetXsessionState(); } catch {}
  try { resetProviderListFetch(); } catch {}
  try { resetReattachSnapshots(); } catch {}
  try { resetCompletionTracker(); } catch {}
  try { useStore.getState().resetAuthSessionState?.({ keepRemoteAuth }); } catch {}
  for (const fn of [...registeredResetCleanups]) {
    try { fn(); } catch {}
  }
  if (typeof extraCleanup === 'function') {
    try { extraCleanup(); } catch {}
  }
}
