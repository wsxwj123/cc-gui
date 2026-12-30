// r328b: 原生 Gemini 对话协议本地转换代理（默认 127.0.0.1:8790）。
// 仅绑定本机回环地址；上游 API Key 严禁拼入 URL 查询参数；输出给客户端的 thinking 形态
// 与 openai-proxy.js 完全一致（流式不发 signature_delta、非流式省略 signature 键）。

import http from 'node:http';
import { fetch as undiciFetch } from 'undici';
import {
  inspectProxyRequest,
  writeProxyRejection,
  safeUpstreamFetch,
  registerProxyLifecycle,
  isProxyRegistryShuttingDown,
} from './proxy-route-registry.js';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ApiKeyPool } from '../utils/api-key-pool.js';
import { atomicWriteText } from '../utils/atomic-json.js';
import {
  COUNT_TOKENS_UPSTREAM_TIMEOUT_MS,
  estimateInputTokens,
  isCountTokensRequest,
  recordCountTokensOutcome,
} from '../utils/context-tokens.js';
import {
  applyModelTurnSignatures,
  buildGeminiEndpointURL,
  buildGeminiRequestHeaders,
  classifyGemini400Degrade,
  computeOriginHash,
  computePrevUserDigest,
  createGeminiUsageAccumulator,
  extractGeminiUpstreamError,
  finalizeGeminiAnthropicUsage,
  GEMINI_SAFETY_FINISH_REASONS,
  GEMINI_TOOL_ERROR_FINISH_REASONS,
  generateGeminiToolUseId,
  getGeminiAuthCacheKey,
  getGeminiOrigin,
  hasQueryOrHashInBaseURL,
  isOfficialGeminiHost,
  mapGeminiFinishReason,
  MAX_REQUEST_BODY_BYTES,
  MAX_SIG_STORE_DISK_BYTES,
  MAX_SIG_STORE_WRITE_BYTES,
  measureAndCheckInlineData,
  ThoughtSignatureStore,
  anthropicToGeminiRequest,
  updateGeminiUsageAccumulator,
  validateGeminiBareModel,
} from '../utils/gemini-compat.js';
import { resolveUpstreamModel, noteModelFallback } from '../utils/model-fallback.js';
import { repairToolArgumentsJson } from '../utils/openai-compat.js';
import { readDisableResponseCompressionSync } from '../utils/prefs-json.js';
import { fetchFollowSameOriginOnce } from '../utils/probe-fetch.js';
import {
  abortProxyTiming,
  finishProxyTiming,
  recordProxyTimingStart,
  updateProxyTimingFirstContent,
} from '../utils/proxy-timing.js';
import {
  buildDiagHeaders,
  DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
  diagnoseUpstreamError,
  ERROR_BODY_MAX_BYTES,
  fetchFailureKind,
  fetchFailureNoRetry,
  formatUpstreamHeadersTimeoutMessage,
  isPlainObject,
  isUpstreamHeadersTimeoutError,
  PARSE_FAIL_MAX,
  readCapped,
  resolveUpstreamHeadersTimeoutMs,
  sendNotReplyError,
  sendUpstreamError,
  SUMMARY_NO_DATA_LINES,
  UNREC_MAX_UNITS,
} from '../utils/upstream-errors.js';
import { recordUsageIssue } from './usage-issue-log.js';
import { requestTraceStore } from '../utils/request-trace.js';

function extractGeminiTraceUsage(acc) {
  if (!acc) return null;
  const hasPrompt = typeof acc.promptTokenCount === 'number' && Number.isFinite(acc.promptTokenCount) && acc.promptTokenCount >= 0;
  const hasCached = typeof acc.cachedContentTokenCount === 'number' && Number.isFinite(acc.cachedContentTokenCount) && acc.cachedContentTokenCount >= 0;
  const hasCand = typeof acc.candidatesTokenCount === 'number' && Number.isFinite(acc.candidatesTokenCount) && acc.candidatesTokenCount >= 0;
  const hasThought = typeof acc.thoughtsTokenCount === 'number' && Number.isFinite(acc.thoughtsTokenCount) && acc.thoughtsTokenCount >= 0;
  if (!hasPrompt && !hasCached && !hasCand && !hasThought) return null;
  const cached = hasCached ? Math.floor(acc.cachedContentTokenCount) : null;
  const prompt = hasPrompt ? Math.floor(acc.promptTokenCount) : null;
  const inputTokens = prompt !== null ? Math.max(0, prompt - (cached ?? 0)) : null;
  const outputTokens = (hasCand || hasThought)
    ? ((hasCand ? Math.floor(acc.candidatesTokenCount) : 0) + (hasThought ? Math.floor(acc.thoughtsTokenCount) : 0))
    : null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: cached,
    cacheCreationTokens: null,
  };
}

export { DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, resolveUpstreamHeadersTimeoutMs };

export const DEFAULT_GEMINI_PROXY_PORT = 8790;
const RESERVED_GEMINI_PROXY_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const MAX_TOTAL_UPSTREAM_ATTEMPTS = 6;
const MAX_DISTINCT_KEYS_PER_REQ = 5;
const FAILOVER_BUDGET_MS = 30_000;
const STREAM_LINE_MAX_UNITS = 4 * 1024 * 1024;
const EVENT_DATA_MAX_UNITS = 4 * 1024 * 1024;
const OK_BODY_MAX_BYTES = 16 * 1024 * 1024;

const AUTH_CACHE_TTL_MS = 60 * 60 * 1000;
const AUTH_CACHE_MAX_ENTRIES = 256;
const COUNT_TOKENS_BREAKER_TTL_MS = 10 * 60 * 1000;
const COUNT_TOKENS_BREAKER_MAX_ENTRIES = 256;
const MODEL_CAPS_TTL_MS = 30 * 60 * 1000;
const MODEL_CAPS_MAX_ENTRIES = 256;
const SIG_PERSIST_DEBOUNCE_MS = 1500;

const READ_PAGES_RE = /^(\d+|\d+\s*-\s*\d+)(\s*,\s*(\d+|\d+\s*-\s*\d+))*$/;

function parseValidPort(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null;
}

export function resolveConfiguredGeminiProxyPort() {
  const n = parseValidPort(process.env.CGUI_GEMINI_PROXY_PORT || process.env.GEMINI_PROXY_PORT);
  if (n === null || RESERVED_GEMINI_PROXY_PORTS.has(n)) return null;
  const ownPort = parseValidPort(process.env.PORT);
  if (ownPort !== null && n === ownPort) return null;
  const cguiPort = parseValidPort(process.env.CGUI_PORT);
  if (cguiPort !== null && n === cguiPort) return null;
  return n;
}

function resolveEffectiveDefaultPort() {
  const configured = resolveConfiguredGeminiProxyPort();
  if (configured !== null) return configured;
  const ownPort = parseValidPort(process.env.PORT);
  const cguiPort = parseValidPort(process.env.CGUI_PORT);
  if (
    (ownPort !== null && DEFAULT_GEMINI_PROXY_PORT === ownPort)
    || (cguiPort !== null && DEFAULT_GEMINI_PROXY_PORT === cguiPort)
  ) {
    return 0;
  }
  return DEFAULT_GEMINI_PROXY_PORT;
}

// ── 进程内有界状态容器（上限 256 项，LRU）──────────────────────────────────

const authModeCache = new Map();       // origin+pathPrefix -> { mode, at }
const countTokensBreaker = new Map();  // origin -> blockedUntil
const modelCapsCache = new Map();      // originHash + '\0' + bareModel -> { caps, at }

function setBoundedMap(map, key, val, maxEntries) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function getCachedAuthMode(baseURL, now = Date.now()) {
  if (isOfficialGeminiHost(baseURL)) return { mode: 'x-goog-api-key', fromCache: false };
  const key = getGeminiAuthCacheKey(baseURL);
  const entry = authModeCache.get(key);
  if (!entry) return { mode: 'x-goog-api-key', fromCache: false };
  if (now - entry.at > AUTH_CACHE_TTL_MS) {
    authModeCache.delete(key);
    return { mode: 'x-goog-api-key', fromCache: false };
  }
  authModeCache.delete(key);
  authModeCache.set(key, entry);
  return { mode: entry.mode, fromCache: true };
}

function rememberAuthMode(baseURL, mode, now = Date.now()) {
  if (isOfficialGeminiHost(baseURL)) return;
  const key = getGeminiAuthCacheKey(baseURL);
  setBoundedMap(authModeCache, key, { mode, at: now }, AUTH_CACHE_MAX_ENTRIES);
}

export function invalidateGeminiAuthCache(baseURL) {
  if (!baseURL) {
    authModeCache.clear();
    return;
  }
  authModeCache.delete(getGeminiAuthCacheKey(baseURL));
}

function isCountTokensBroken(origin, now = Date.now()) {
  const until = countTokensBreaker.get(origin);
  if (!until) return false;
  if (now >= until) {
    countTokensBreaker.delete(origin);
    return false;
  }
  return true;
}

function tripCountTokensBreaker(origin, now = Date.now()) {
  setBoundedMap(countTokensBreaker, origin, now + COUNT_TOKENS_BREAKER_TTL_MS, COUNT_TOKENS_BREAKER_MAX_ENTRIES);
}

function getModelCaps(originHash, bareModel, now = Date.now()) {
  const key = `${originHash}\0${bareModel}`;
  const entry = modelCapsCache.get(key);
  if (!entry) return {};
  if (now - entry.at > MODEL_CAPS_TTL_MS) {
    modelCapsCache.delete(key);
    return {};
  }
  modelCapsCache.delete(key);
  modelCapsCache.set(key, entry);
  return { ...entry.caps };
}

function saveModelCap(originHash, bareModel, flag, now = Date.now()) {
  const key = `${originHash}\0${bareModel}`;
  const prev = getModelCaps(originHash, bareModel, now);
  prev[flag] = true;
  setBoundedMap(modelCapsCache, key, { caps: prev, at: now }, MODEL_CAPS_MAX_ENTRIES);
}

// ── ThoughtSignatureStore 持久化（0600、1500ms 防抖、读盘 stat <= 4 MiB）────

const sigStore = new ThoughtSignatureStore();
let sigLoadedForHome = null;
let sigLoadPromise = null;
let sigPersistTimer = null;
let sigWriteQueue = Promise.resolve();

function getSigStorePath() {
  return join(homedir(), '.claude-gui', 'gemini-thought-sigs.json');
}

async function ensureSigStoreLoaded() {
  const curHome = homedir();
  if (sigLoadedForHome === curHome) return sigStore;
  if (sigLoadPromise) return sigLoadPromise;
  const p = (async () => {
    const filePath = getSigStorePath();
    let fh = null;
    try {
      const lst = await lstat(filePath);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_SIG_STORE_DISK_BYTES) {
        sigStore.clear();
      } else {
        const openFlags = process.platform === 'win32'
          ? 'r'
          : (fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
        fh = await open(filePath, openFlags);
        const st = await fh.stat();
        if (!st.isFile() || st.size > MAX_SIG_STORE_DISK_BYTES) {
          sigStore.clear();
        } else {
          const cap = Math.min(st.size + 1, MAX_SIG_STORE_DISK_BYTES + 1);
          const buf = Buffer.alloc(cap);
          let totalRead = 0;
          while (totalRead < cap) {
            const { bytesRead } = await fh.read(buf, totalRead, cap - totalRead, totalRead);
            if (bytesRead <= 0) break;
            totalRead += bytesRead;
          }
          if (totalRead > MAX_SIG_STORE_DISK_BYTES) {
            sigStore.clear();
          } else {
            const parsed = JSON.parse(buf.subarray(0, totalRead).toString('utf8'));
            sigStore.loadFromObject(parsed);
          }
        }
      }
    } catch {
      sigStore.clear();
    } finally {
      try { await fh?.close(); } catch {}
    }
    sigLoadedForHome = curHome;
    return sigStore;
  })().finally(() => {
    if (sigLoadPromise === p) sigLoadPromise = null;
  });
  sigLoadPromise = p;
  return p;
}

export function flushGeminiThoughtSignatures() {
  if (sigPersistTimer) {
    clearTimeout(sigPersistTimer);
    sigPersistTimer = null;
  }
  if (!sigStore.dirty) return sigWriteQueue;
  sigStore.dirty = false;
  const target = getSigStorePath();
  let serialized;
  try {
    serialized = sigStore.serialize(MAX_SIG_STORE_WRITE_BYTES);
  } catch {
    return sigWriteQueue;
  }
  sigWriteQueue = sigWriteQueue
    .catch(() => {})
    .then(() => atomicWriteText(target, serialized, { mode: 0o600 }))
    .catch(() => {});
  return sigWriteQueue;
}

function scheduleSigStorePersist() {
  if (!sigStore.dirty || sigPersistTimer) return;
  sigPersistTimer = setTimeout(() => {
    sigPersistTimer = null;
    flushGeminiThoughtSignatures().catch(() => {});
  }, SIG_PERSIST_DEBOUNCE_MS);
  sigPersistTimer.unref?.();
}

// ── 共享非官方中转鉴权回退 helper（代理 / fetch-models / test 统一复用）──────

function buildHeadersWithAuth(baseHeaders, authMode, apiKey) {
  const out = {};
  for (const [k, v] of Object.entries(baseHeaders || {})) {
    const kl = k.toLowerCase();
    if (kl === 'x-goog-api-key' || kl === 'authorization' || kl === 'x-cgui-purpose') continue;
    out[k] = v;
  }
  if (apiKey) {
    if (authMode === 'bearer') out.Authorization = `Bearer ${apiKey}`;
    else out['x-goog-api-key'] = apiKey;
  }
  return out;
}

async function execSingleRequest({
  url,
  method = 'POST',
  headers,
  body,
  timeoutMs,
  followSameOrigin = false,
  fetchImpl = fetch,
  beforeHop = null,
  externalSignal = null,
  onAbortController = null,
  routeEntry = null,
}) {
  const ac = new AbortController();
  onAbortController?.(ac);
  let timedOut = false;
  let extAbortListener = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      ac.abort();
    } else {
      extAbortListener = () => ac.abort();
      externalSignal.addEventListener('abort', extAbortListener, { once: true });
    }
  }
  const timer = timeoutMs > 0
    ? setTimeout(() => {
      if (ac.signal.aborted) return;
      timedOut = true;
      ac.abort();
    }, timeoutMs)
    : null;
  try {
    const init = { method, headers, signal: ac.signal, redirect: 'manual' };
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body;
    // 仅在非隔离探测路径且显式 followSameOrigin=true 时走单跳探测；全部代理转发路径强制 redirect: 'manual' 且零 3xx 跟随
    if (followSameOrigin && !routeEntry) {
      const got = await fetchFollowSameOriginOnce(url, init, { fetchImpl, beforeHop });
      if (got.refused) return { refused: got.refused, redirectBlocked: false, response: null, timedOut: false };
      return { refused: null, redirectBlocked: false, response: got.response, timedOut: false };
    }
    const effectiveFetch = fetchImpl === fetch ? undiciFetch : fetchImpl;
    const out = await safeUpstreamFetch(
      url,
      { method, headers, ...(init.body !== undefined ? { body: init.body } : {}) },
      { routeEntry, externalSignal: ac.signal, fetchImpl: effectiveFetch },
    );
    if (out.redirectBlocked) {
      return { refused: null, redirectBlocked: true, redirectStatus: out.status, response: null, timedOut: false };
    }
    return { refused: null, redirectBlocked: false, response: out.response, timedOut: false };
  } catch (err) {
    if (timedOut || isUpstreamHeadersTimeoutError(err)) {
      const timeoutErr = new Error(formatUpstreamHeadersTimeoutMessage(timeoutMs), { cause: err });
      timeoutErr.name = 'TimeoutError';
      timeoutErr.upstreamHeadersTimeoutMs = timeoutMs;
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (extAbortListener && externalSignal) {
      externalSignal.removeEventListener('abort', extAbortListener);
    }
  }
}

export async function fetchGeminiWithAuthFallback({
  url,
  method = 'POST',
  headers = {},
  body,
  baseURL,
  apiKey = '',
  timeoutMs = DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
  deadlineAt = null,
  maxAttemptsRemaining = 2,
  followSameOrigin = false,
  fetchImpl = fetch,
  beforeHop = null,
  isClientGone = null,
  onAbortController = null,
  maxErrorBytes = ERROR_BODY_MAX_BYTES,
  routeEntry = null,
}) {
  const isOfficial = isOfficialGeminiHost(baseURL);
  const { mode: firstMode, fromCache } = getCachedAuthMode(baseURL);
  const computeTimeout = () => {
    if (deadlineAt === null) return timeoutMs;
    const rem = deadlineAt - Date.now();
    return Math.max(50, Math.min(timeoutMs, rem));
  };

  let firstRes;
  try {
    firstRes = await execSingleRequest({
      url,
      method,
      headers: buildHeadersWithAuth(headers, firstMode, apiKey),
      body,
      timeoutMs: computeTimeout(),
      followSameOrigin: routeEntry ? false : followSameOrigin,
      fetchImpl,
      beforeHop,
      onAbortController,
      routeEntry,
    });
  } catch (err) {
    return {
      networkError: err,
      authMode: firstMode,
      attemptsUsed: 1,
      retriedFallback: false,
      refused: null,
      redirectBlocked: false,
      response: null,
      failure: null,
      primaryFailure: null,
    };
  }

  if (firstRes.redirectBlocked) {
    return {
      redirectBlocked: true,
      redirectStatus: firstRes.redirectStatus,
      authMode: firstMode,
      attemptsUsed: 1,
      retriedFallback: false,
      refused: null,
      response: null,
      failure: null,
      primaryFailure: null,
    };
  }

  if (firstRes.refused) {
    return {
      refused: firstRes.refused,
      redirectBlocked: false,
      authMode: firstMode,
      attemptsUsed: 1,
      retriedFallback: false,
      response: null,
      failure: null,
      primaryFailure: null,
    };
  }

  if (firstRes.response.ok) {
    return {
      response: firstRes.response,
      authMode: firstMode,
      attemptsUsed: 1,
      retriedFallback: false,
      refused: null,
      failure: null,
      primaryFailure: null,
    };
  }

  // 非 2xx：读取错误体并计算归一后 effectiveStatus
  const firstCap = await readCapped(firstRes.response.body, maxErrorBytes);
  const firstText = firstCap.buf.toString('utf8');
  const firstParsed = extractGeminiUpstreamError(firstText, firstRes.response.status);
  const primaryFailure = {
    status: firstRes.response.status,
    contentType: firstRes.response.headers.get('content-type') || '',
    headers: firstRes.response.headers,
    buf: firstCap.buf,
    overflow: firstCap.overflow,
    errText: firstText,
    parsed: firstParsed,
    authMode: firstMode,
  };

  const isAuthErr = firstParsed.effectiveStatus === 401 || firstParsed.effectiveStatus === 403;
  const remBudget = deadlineAt === null ? timeoutMs : (deadlineAt - Date.now());
  const canFallback = !isOfficial
    && isAuthErr
    && Boolean(apiKey)
    && maxAttemptsRemaining >= 2
    && !(isClientGone?.())
    && remBudget > 50;

  if (!canFallback) {
    if (isAuthErr && fromCache) invalidateGeminiAuthCache(baseURL);
    return {
      response: firstRes.response,
      failure: primaryFailure,
      primaryFailure,
      authMode: firstMode,
      attemptsUsed: 1,
      retriedFallback: false,
      bothAuthFailed: false,
      refused: null,
    };
  }

  const altMode = firstMode === 'x-goog-api-key' ? 'bearer' : 'x-goog-api-key';
  let fbRes;
  try {
    fbRes = await execSingleRequest({
      url,
      method,
      headers: buildHeadersWithAuth(headers, altMode, apiKey),
      body,
      timeoutMs: computeTimeout(),
      followSameOrigin: routeEntry ? false : followSameOrigin,
      fetchImpl,
      beforeHop,
      onAbortController,
      routeEntry,
    });
  } catch (err) {
    // 回退遇网络错误或超时：绝不写入/覆写认证缓存
    return {
      fallbackNetworkError: err,
      primaryFailure,
      failure: primaryFailure,
      authMode: firstMode,
      attemptsUsed: 2,
      retriedFallback: true,
      refused: null,
      redirectBlocked: false,
      response: null,
    };
  }

  if (fbRes.redirectBlocked) {
    return {
      redirectBlocked: true,
      redirectStatus: fbRes.redirectStatus,
      primaryFailure,
      failure: primaryFailure,
      authMode: firstMode,
      attemptsUsed: 2,
      retriedFallback: true,
      refused: null,
      response: null,
    };
  }

  if (fbRes.refused) {
    return {
      refused: fbRes.refused,
      primaryFailure,
      failure: primaryFailure,
      authMode: firstMode,
      attemptsUsed: 2,
      retriedFallback: true,
      response: null,
    };
  }

  if (fbRes.response.ok) {
    rememberAuthMode(baseURL, altMode);
    return {
      response: fbRes.response,
      authMode: altMode,
      attemptsUsed: 2,
      retriedFallback: true,
      refused: null,
      failure: null,
      primaryFailure,
    };
  }

  const fbCap = await readCapped(fbRes.response.body, maxErrorBytes);
  const fbText = fbCap.buf.toString('utf8');
  const fbParsed = extractGeminiUpstreamError(fbText, fbRes.response.status);
  const fbFailure = {
    status: fbRes.response.status,
    contentType: fbRes.response.headers.get('content-type') || '',
    headers: fbRes.response.headers,
    buf: fbCap.buf,
    overflow: fbCap.overflow,
    errText: fbText,
    parsed: fbParsed,
    authMode: altMode,
  };

  if (fbParsed.effectiveStatus !== 401 && fbParsed.effectiveStatus !== 403) {
    // 回退已通过鉴权（仅业务/配额/参数错误）→ 写入有效鉴权缓存
    rememberAuthMode(baseURL, altMode);
    return {
      response: fbRes.response,
      failure: fbFailure,
      primaryFailure,
      authMode: altMode,
      attemptsUsed: 2,
      retriedFallback: true,
      bothAuthFailed: false,
      refused: null,
    };
  }

  // 回退仍鉴权失败：不写缓存（若原命中旧缓存则失效），以首试响应单次记账
  if (fromCache) invalidateGeminiAuthCache(baseURL);
  return {
    response: firstRes.response,
    failure: primaryFailure,
    fallbackFailure: fbFailure,
    primaryFailure,
    authMode: firstMode,
    attemptsUsed: 2,
    retriedFallback: true,
    bothAuthFailed: true,
    refused: null,
  };
}

// ── 代理生命周期与上游状态 ──────────────────────────────────────────────────

let upstream = null;
let server = null;
let boundPort = 0;
let startPromise = null;
let closingPromise = null;
let cancelStart = null;
let lifecycleGen = 0;

function closeServerSafe(s) {
  return new Promise((resolve) => {
    try { s.closeAllConnections?.(); } catch {}
    try { s.close(() => resolve()); } catch { resolve(); }
  });
}

export function setGeminiUpstream(next) {
  if (!next || !next.baseURL) {
    upstream = null;
    // R4 盲审建议：清空上游配置时顺带清理进程内认证方式探测缓存
    invalidateGeminiAuthCache();
    return upstream;
  }
  const apiKey = next.apiKey ? String(next.apiKey) : '';
  const apiKeys = Array.isArray(next.apiKeys) ? next.apiKeys : [];
  const keyPoolStrategy = next.keyPoolStrategy === 'round_robin' ? 'round_robin' : 'failover';
  const pool = next.pool instanceof ApiKeyPool
    ? next.pool
    : new ApiKeyPool({ primaryKey: apiKey, apiKeys, strategy: keyPoolStrategy });
  const model = next.model
    ? String(next.model)
    : (next.defaultModel ? String(next.defaultModel) : '');
  const defaultModel = next.defaultModel ? String(next.defaultModel) : model;
  const modelWindows = (next.modelWindows && typeof next.modelWindows === 'object' && !Array.isArray(next.modelWindows))
    ? { ...next.modelWindows }
    : null;
  const contextWindow = (next.contextWindow !== undefined && next.contextWindow !== null && Number.isFinite(Number(next.contextWindow)) && Number(next.contextWindow) > 0)
    ? Math.floor(Number(next.contextWindow))
    : null;

  upstream = {
    baseURL: String(next.baseURL).replace(/\/+$/, ''),
    providerName: typeof next.providerName === 'string' && next.providerName.trim()
      ? next.providerName.trim()
      : 'Gemini 原生代理',
    apiKey,
    apiKeys,
    keyPoolStrategy,
    contextWindow,
    modelWindows,
    pool,
    model,
    defaultModel,
    models: Array.isArray(next.models)
      ? next.models.filter((m) => typeof m === 'string' && m.length > 0)
      : [],
  };
  return upstream;
}

requestTraceStore.registerSecretProvider('gemini', () => {
  if (!upstream) return [];
  const list = upstream.pool?.getAllSecrets?.() || [];
  return list.length ? list : (upstream.apiKey ? [upstream.apiKey] : []);
});

export function getGeminiKeyPool() {
  return upstream?.pool || null;
}

export function hasGeminiUpstream() {
  return Boolean(upstream && upstream.baseURL);
}

/** 只读非敏感上游元数据快照（零明文密钥），供旁路预测计算通道/模型列表/指纹。 */
export function getGeminiUpstreamMeta() {
  if (!upstream || !upstream.baseURL) return null;
  return {
    baseURL: upstream.baseURL,
    providerName: upstream.providerName || '',
    model: upstream.model || '',
    defaultModel: upstream.defaultModel || '',
    models: Array.isArray(upstream.models) ? [...upstream.models] : [],
  };
}

export function getGeminiUpstreamForTest() {
  return upstream ? { ...upstream, models: [...upstream.models], apiKeys: [...upstream.apiKeys] } : null;
}

export function getGeminiProxyPort() {
  return boundPort;
}

export function startGeminiProxy(port = resolveEffectiveDefaultPort()) {
  if (isProxyRegistryShuttingDown()) return Promise.resolve(0);
  if (server && boundPort > 0) return boundPort;
  if (startPromise) return startPromise;

  const gen = ++lifecycleGen;
  let cancelled = false;
  let settled = false;
  let resolveStart = null;
  let p = null;

  const cancelCurrent = () => {
    cancelled = true;
    settle(0);
  };

  const settle = (result) => {
    if (settled) return;
    settled = true;
    if (cancelStart === cancelCurrent) cancelStart = null;
    if (startPromise === p) startPromise = null;
    resolveStart(result);
  };

  p = new Promise((resolve) => { resolveStart = resolve; });
  cancelStart = cancelCurrent;
  startPromise = p;

  (async () => {
    if (closingPromise) await closingPromise;
    if (cancelled || gen !== lifecycleGen) { settle(0); return; }

    const s = http.createServer((req, res) => {
      handle(req, res).catch(() => { try { res.end(); } catch {} });
    });
    s.keepAliveTimeout = 65_000;
    s.headersTimeout = 70_000;
    s.requestTimeout = 0;
    server = s;
    boundPort = 0;
    let retriedEphemeral = false;

    const cleanupCancelledServer = () => {
      s.removeListener('error', onErr);
      s.removeListener('listening', onListening);
      s.on('error', () => {});
      if (server === s) { server = null; boundPort = 0; }
      closeServerSafe(s);
    };

    const onListening = () => {
      if (cancelled || gen !== lifecycleGen || server !== s) {
        cleanupCancelledServer();
        settle(0);
        return;
      }
      s.removeListener('error', onErr);
      const addr = s.address();
      boundPort = addr && typeof addr === 'object' ? addr.port : 0;
      settle(boundPort);
    };

    const onErr = (err) => {
      if (cancelled || gen !== lifecycleGen || server !== s) {
        cleanupCancelledServer();
        settle(0);
        return;
      }
      if (err && err.code === 'EADDRINUSE' && port !== 0 && !retriedEphemeral) {
        retriedEphemeral = true;
        try { s.listen(0, '127.0.0.1'); } catch { cleanupCancelledServer(); settle(0); }
        return;
      }
      cleanupCancelledServer();
      settle(0);
    };

    s.on('error', onErr);
    s.on('listening', onListening);
    try { s.listen(port, '127.0.0.1'); } catch { cleanupCancelledServer(); settle(0); }
  })();

  return p;
}

export function stopGeminiProxy() {
  lifecycleGen += 1;
  const cancel = cancelStart;
  if (cancel) { cancelStart = null; cancel(); }
  const flushP = flushGeminiThoughtSignatures().catch(() => {});
  const s = server;
  if (!s) {
    return Promise.all([closingPromise || Promise.resolve(), flushP]).then(() => {});
  }
  server = null;
  boundPort = 0;
  if (!s.listening) {
    s.on('error', () => {});
    s.once('listening', () => { closeServerSafe(s); });
  }
  const p = Promise.all([closeServerSafe(s), flushP])
    .then(() => {})
    .finally(() => { if (closingPromise === p) closingPromise = null; });
  closingPromise = p;
  return p;
}

registerProxyLifecycle('gemini', {
  start: startGeminiProxy,
  stop: stopGeminiProxy,
  getPort: getGeminiProxyPort,
});

// ── 工具函数与响应写出口辅助 ────────────────────────────────────────────────

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sanitizeToolInput(name, input) {
  if (!isPlainObject(input)) return {};
  const next = { ...input };
  if (name === 'Read' && 'pages' in next) {
    if (typeof next.pages !== 'string' || !READ_PAGES_RE.test(next.pages.trim())) {
      delete next.pages;
    } else {
      next.pages = next.pages.trim().replace(/\s+/g, '');
    }
  }
  return next;
}

function formatInvalidToolArgsMessage(toolName, reasonCode) {
  const safeName = typeof toolName === 'string' && toolName.trim() ? toolName.trim().slice(0, 64) : '未知工具';
  const reasonMap = {
    tool_args_truncated: '上游截断或流异常中断导致工具参数不完整',
    tool_args_too_large: '工具参数超过 256 KiB 安全上限',
    tool_args_empty_after_unwrap: '工具参数解包后为空',
    tool_args_unwrap_limit: '工具参数嵌套编码超过解包上限',
    tool_args_not_object: '工具参数不是合法对象',
    tool_args_invalid_json: '工具参数 JSON 格式损坏且无法安全修复',
    MALFORMED_FUNCTION_CALL: '上游返回 MALFORMED_FUNCTION_CALL 工具调用格式错误',
    UNEXPECTED_TOOL_CALL: '上游返回 UNEXPECTED_TOOL_CALL 异常工具调用',
    TOO_MANY_TOOL_CALLS: '上游返回 TOO_MANY_TOOL_CALLS 工具调用数量超限',
  };
  const desc = reasonMap[reasonCode] || '工具参数格式异常且无法安全修复';
  return `${desc}（工具：${safeName}，原因：${reasonCode || 'invalid_tool_args'}）`;
}

function sendInvalidToolArgsError(res, toolName, reasonCode, ctx) {
  const headers = buildDiagHeaders({ category: 'invalid_tool_args' }, ctx?.failoverTried || 0);
  sendUpstreamError(res, {
    status: 502,
    type: 'api_error',
    message: formatInvalidToolArgsMessage(toolName, reasonCode),
    noRetry: true,
    secrets: ctx.secrets,
    headers,
  });
}

function sendContentSafetyError(res, reason, ctx) {
  const headers = buildDiagHeaders({ category: 'content_safety' }, ctx?.failoverTried || 0);
  sendUpstreamError(res, {
    status: 400,
    type: 'invalid_request_error',
    message: `上游安全策略拦截了本次请求（原因：${String(reason || 'SAFETY').slice(0, 64)}）`,
    noRetry: true,
    secrets: ctx.secrets,
    headers,
  });
}

function noteUsageIssues(messageId, model, usage) {
  const codes = Array.isArray(usage?.ccgui_usage?.codes) ? usage.ccgui_usage.codes : [];
  if (!messageId || !codes.length) return;
  try {
    recordUsageIssue({
      messageId,
      model: model || null,
      codes,
      raw: usage.ccgui_usage?.raw || null,
      sent: {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
      },
    });
  } catch {}
}

function readBodyCapped(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAbort);
      req.removeListener('close', onClose);
      chunks.length = 0;
    };
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        cleanup();
        req.on('error', () => {});
        try { req.pause(); } catch {}
        finish({ tooLarge: true, aborted: false, buf: null });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      const buf = Buffer.concat(chunks);
      cleanup();
      finish({ tooLarge: false, aborted: false, buf });
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      if (settled) return;
      cleanup();
      finish({ tooLarge: false, aborted: true, buf: null });
    };
    const onClose = () => {
      if (settled || req.complete) return;
      cleanup();
      finish({ tooLarge: false, aborted: true, buf: null });
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAbort);
    req.on('close', onClose);
  });
}

function getTurnPrevUserDigest(geminiReq) {
  const contents = geminiReq?.contents;
  if (!Array.isArray(contents)) return '';
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    if (contents[i]?.role === 'user') return computePrevUserDigest(contents[i]);
  }
  return '';
}

function extractPartSig(part) {
  if (!part || typeof part !== 'object') return '';
  if (typeof part.thoughtSignature === 'string' && part.thoughtSignature) return part.thoughtSignature;
  if (typeof part.thought_signature === 'string' && part.thought_signature) return part.thought_signature;
  return '';
}

function diagnoseGeminiFailure(failure, startedAt) {
  const parsed = failure.parsed || extractGeminiUpstreamError(failure.errText, failure.status);
  const diag = diagnoseUpstreamError({
    status: parsed.effectiveStatus,
    message: parsed.message,
    codes: parsed.codes,
    contentType: failure.contentType || '',
    headers: failure.headers || null,
    retryAfterHeader: parsed.retryAfterSec !== null ? String(parsed.retryAfterSec) : null,
    startedAt,
  });
  return { diag, parsed };
}

function sendBadRequest(res, message, secrets) {
  sendUpstreamError(res, {
    status: 400,
    type: 'invalid_request_error',
    message,
    noRetry: true,
    secrets,
    headers: buildDiagHeaders({ category: 'bad_request' }, 0),
  });
}

function sendTooLarge(res, message, secrets) {
  try {
    res.once('finish', () => {
      try { res.socket?.destroy(); } catch {}
    });
  } catch {}
  sendUpstreamError(res, {
    status: 413,
    type: 'request_too_large',
    message,
    noRetry: true,
    secrets,
    headers: { Connection: 'close' },
  });
}

// ── 流式与非流式响应翻译 ────────────────────────────────────────────────────

async function respondGeminiStream({
  upstreamResp,
  clientRes,
  clientModel,
  ctx,
  originHash,
  prevUserDigest,
}) {
  const msgId = `msg_g_${randomBytes(12).toString('hex')}`;
  const timingEntry = recordProxyTimingStart(msgId, { source: 'gemini-proxy' });
  const usageAcc = createGeminiUsageAccumulator();

  let started = false;
  let blockIdx = 0;
  let openKind = null; // null | 'thinking' | 'text'
  let currentThinking = null; // { text, sig }
  let currentText = null;     // { text, sig }
  let pendingThoughtWs = '';
  let hasToolUse = false;
  let finishReason = null;
  let blockReason = null;
  let parseFails = 0;
  let unrecUnits = 0;
  let aborted = false;
  let limitError = null;
  let preStreamError = null;
  let safetyErr = null;
  let toolErr = null;
  let rawSample = '';

  const turnMeta = {
    prevUserDigest,
    thinkingBlocks: [],
    textBlocks: [],
    toolCalls: [],
    trailingSigs: [],
  };

  const ensureMessageStart = () => {
    if (started) return;
    started = true;
    const now = Date.now();
    updateProxyTimingFirstContent(timingEntry);
    ctx?.trace?.markFirstContent?.(now);
    clientRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...(ctx?.failoverTried > 0 ? { 'x-cgui-key-failover-tried': String(ctx.failoverTried) } : {}),
    });
    sse(clientRes, 'message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: clientModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: finalizeGeminiAnthropicUsage(usageAcc, { outputZero: true }),
      },
    });
  };

  const closeOpenBlock = () => {
    if (!openKind) return;
    sse(clientRes, 'content_block_stop', { type: 'content_block_stop', index: blockIdx });
    blockIdx += 1;
    if (openKind === 'thinking' && currentThinking) {
      turnMeta.thinkingBlocks.push({ text: currentThinking.text, sig: currentThinking.sig });
      currentThinking = null;
    } else if (openKind === 'text' && currentText) {
      turnMeta.textBlocks.push({ text: currentText.text, sig: currentText.sig });
      currentText = null;
    }
    openKind = null;
  };

  const openThinkingBlock = (initialText, sig) => {
    ensureMessageStart();
    if (openKind && openKind !== 'thinking') closeOpenBlock();
    if (openKind !== 'thinking') {
      openKind = 'thinking';
      currentThinking = { text: '', sig: '' };
      sse(clientRes, 'content_block_start', {
        type: 'content_block_start',
        index: blockIdx,
        content_block: { type: 'thinking', thinking: '' },
      });
    }
    if (initialText) {
      currentThinking.text += initialText;
      sse(clientRes, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIdx,
        delta: { type: 'thinking_delta', thinking: initialText },
      });
    }
    if (sig) currentThinking.sig = sig;
  };

  const openTextBlock = (chunkText, sig) => {
    // 收到首个非空 text 立即闭合 thinking 块，绝不缓冲阻塞正文
    if (openKind === 'thinking') closeOpenBlock();
    pendingThoughtWs = '';
    ensureMessageStart();
    if (openKind !== 'text') {
      openKind = 'text';
      currentText = { text: '', sig: '' };
      sse(clientRes, 'content_block_start', {
        type: 'content_block_start',
        index: blockIdx,
        content_block: { type: 'text', text: '' },
      });
    }
    if (chunkText) {
      currentText.text += chunkText;
      sse(clientRes, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIdx,
        delta: { type: 'text_delta', text: chunkText },
      });
    }
    if (sig) currentText.sig = sig;
  };

  const emitToolCall = (name, argsObj, sig) => {
    closeOpenBlock();
    pendingThoughtWs = '';
    ensureMessageStart();
    const id = generateGeminiToolUseId();
    hasToolUse = true;
    const cleanInput = sanitizeToolInput(name, argsObj);
    sse(clientRes, 'content_block_start', {
      type: 'content_block_start',
      index: blockIdx,
      content_block: { type: 'tool_use', id, name, input: {} },
    });
    sse(clientRes, 'content_block_delta', {
      type: 'content_block_delta',
      index: blockIdx,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(cleanInput) },
    });
    sse(clientRes, 'content_block_stop', { type: 'content_block_stop', index: blockIdx });
    blockIdx += 1;
    turnMeta.toolCalls.push({ id, sig: sig || '' });
  };

  const handleDataPayload = (rawData) => {
    if (aborted) return;
    if (rawData === '[DONE]') return;
    if (rawSample.length < 65536) rawSample += rawData.slice(0, 65536 - rawSample.length);
    let parsed;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      parseFails += 1;
      if (parseFails >= PARSE_FAIL_MAX) {
        limitError = '上游 SSE JSON 解析失败次数超限';
        aborted = true;
      }
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      unrecUnits += rawData.length;
      if (unrecUnits >= UNREC_MAX_UNITS) {
        limitError = '上游 SSE 无法识别数据超限';
        aborted = true;
      }
      return;
    }

    if (parsed.error) {
      if (!started) {
        preStreamError = parsed;
        aborted = true;
        return;
      }
      aborted = true;
      abortProxyTiming(timingEntry);
      const pe = extractGeminiUpstreamError(parsed, null);
      const errMsg = pe.message || '上游流式返回错误';
      const diag = diagnoseUpstreamError({
        status: 200,
        codeStatus: pe.embeddedCode === null ? null : pe.effectiveStatus,
        message: errMsg,
        codes: pe.codes,
        contentType: 'application/json',
        startedAt: ctx?.startedAt,
      });
      ctx?.trace?.finish?.({
        status: 'error',
        httpStatus: diag.status,
        errorCategory: diag.category,
        errorSubKind: diag.subKind,
        errorSummary: errMsg,
      });
      sendUpstreamError(clientRes, {
        status: pe.effectiveStatus || 502,
        type: 'api_error',
        message: errMsg,
        noRetry: true,
        secrets: ctx.secrets,
      });
      return;
    }

    if (parsed.usageMetadata) {
      updateGeminiUsageAccumulator(usageAcc, parsed.usageMetadata);
    }
    if (parsed.promptFeedback?.blockReason) {
      blockReason = String(parsed.promptFeedback.blockReason);
    }

    const cand = Array.isArray(parsed.candidates) ? parsed.candidates[0] : null;
    if (!cand) return;

    if (typeof cand.finishReason === 'string' && cand.finishReason) {
      finishReason = cand.finishReason;
    }

    const parts = Array.isArray(cand.content?.parts) ? cand.content.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const sig = extractPartSig(part);

      // 安全忽略扩展片段
      if (part.executableCode !== undefined || part.codeExecutionResult !== undefined || part.inlineData !== undefined) {
        continue;
      }

      if (part.thought === true) {
        const text = typeof part.text === 'string' ? part.text : '';
        if (!text && sig) {
          turnMeta.trailingSigs.push(sig);
          continue;
        }
        if (openKind === 'thinking') {
          openThinkingBlock(text, sig);
        } else if (text.trim().length > 0) {
          pendingThoughtWs = '';
          openThinkingBlock(text, sig);
        } else if (sig) {
          turnMeta.trailingSigs.push(sig);
        }
        continue;
      }

      if (part.functionCall && typeof part.functionCall === 'object') {
        const fcName = typeof part.functionCall.name === 'string' ? part.functionCall.name : '';
        if (!fcName.trim()) {
          toolErr = { toolName: '未知工具', reasonCode: 'MALFORMED_FUNCTION_CALL' };
          aborted = true;
          return;
        }
        const rep = repairToolArgumentsJson(part.functionCall.args, {
          finishReason,
          streamAborted: false,
        });
        if (!rep.ok) {
          toolErr = { toolName: fcName, reasonCode: rep.error || 'tool_args_invalid_json' };
          aborted = true;
          return;
        }
        emitToolCall(fcName, rep.value, sig);
        continue;
      }

      if (typeof part.text === 'string') {
        if (part.text.length === 0) {
          if (sig) turnMeta.trailingSigs.push(sig);
          continue;
        }
        openTextBlock(part.text, sig);
      }
    }

    if (finishReason && GEMINI_TOOL_ERROR_FINISH_REASONS.has(finishReason)) {
      toolErr = { toolName: '未知工具', reasonCode: finishReason };
      aborted = true;
      return;
    }
    if (!started && finishReason && GEMINI_SAFETY_FINISH_REASONS.has(finishReason)) {
      safetyErr = finishReason;
    }
  };

  // SSE 逐块 UTF-8 解码与换行规范化（兼容 \r\n / \r / \n 跨分片、多行 data:、EOF 冲刷残余）
  const decoder = new TextDecoder('utf-8');
  let lineBuf = '';
  let dataLines = [];
  let eventDataUnits = 0;
  let sawTrailingCr = false;

  const clearSseBuffers = () => {
    lineBuf = '';
    dataLines.length = 0;
    eventDataUnits = 0;
  };

  const dispatchEvent = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    eventDataUnits = 0;
    handleDataPayload(payload);
  };

  const processLine = (line) => {
    if (aborted) return;
    if (line === '') {
      dispatchEvent();
      return;
    }
    if (line.startsWith(':')) return; // 心跳注释
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let val = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (val.startsWith(' ')) val = val.slice(1);
    if (field === 'data') {
      eventDataUnits += val.length + (dataLines.length > 0 ? 1 : 0);
      if (eventDataUnits > EVENT_DATA_MAX_UNITS) {
        clearSseBuffers();
        limitError = '上游单个 SSE 事件超过 4 MiB 上限';
        aborted = true;
        return;
      }
      dataLines.push(val);
    } else if (field === 'event' || field === 'id' || field === 'retry') {
      // 忽略
    } else {
      unrecUnits += line.length;
      if (unrecUnits >= UNREC_MAX_UNITS) {
        clearSseBuffers();
        limitError = '上游 SSE 无法识别内容超限';
        aborted = true;
      }
    }
  };

  const feedText = (chunkText, isEof = false) => {
    let i = 0;
    while (i < chunkText.length && !aborted) {
      if (sawTrailingCr) {
        sawTrailingCr = false;
        if (chunkText[i] === '\n') {
          i += 1;
          continue;
        }
      }
      const ch = chunkText[i];
      if (ch === '\r') {
        const line = lineBuf;
        lineBuf = '';
        processLine(line);
        if (i + 1 < chunkText.length) {
          if (chunkText[i + 1] === '\n') i += 2;
          else i += 1;
        } else {
          sawTrailingCr = true;
          i += 1;
        }
      } else if (ch === '\n') {
        const line = lineBuf;
        lineBuf = '';
        processLine(line);
        i += 1;
      } else {
        lineBuf += ch;
        if (lineBuf.length > STREAM_LINE_MAX_UNITS) {
          clearSseBuffers();
          limitError = '上游 SSE 单行超过 4 MiB 上限';
          aborted = true;
          return;
        }
        i += 1;
      }
    }
    if (isEof && !aborted) {
      if (lineBuf.length > 0) {
        const tail = lineBuf;
        lineBuf = '';
        processLine(tail);
      }
      dispatchEvent();
    }
  };

  const reader = upstreamResp.body ? upstreamResp.body.getReader() : null;
  let streamError = null;
  let readDone = false;
  ctx.setOnClientClose(() => {
    aborted = true;
    if (reader && !readDone) { try { reader.cancel().catch(() => {}); } catch {} }
  });

  if (reader) {
    try {
      for (;;) {
        if (aborted) break;
        const { done, value } = await reader.read();
        if (done) { readDone = true; break; }
        feedText(decoder.decode(value, { stream: true }), false);
      }
      if (!aborted) {
        feedText(decoder.decode(), true);
      }
    } catch (err) {
      streamError = err;
    } finally {
      ctx.setOnClientClose(null);
      if (!readDone) { try { await Promise.resolve(reader.cancel()).catch(() => {}); } catch {} }
      try { reader.releaseLock(); } catch {}
    }
  }

  if (clientRes.destroyed || clientRes.writableEnded) {
    abortProxyTiming(timingEntry);
    return { done: true };
  }

  if (preStreamError && !started) {
    abortProxyTiming(timingEntry);
    return { preStreamError };
  }

  if (toolErr) {
    abortProxyTiming(timingEntry);
    ctx?.trace?.finish?.({
      status: 'error',
      httpStatus: 502,
      errorCategory: 'invalid_tool_args',
      errorSummary: formatInvalidToolArgsMessage(toolErr.toolName, toolErr.reasonCode),
    });
    if (!started) {
      sendInvalidToolArgsError(clientRes, toolErr.toolName, toolErr.reasonCode, ctx);
    } else {
      sendUpstreamError(clientRes, {
        status: 502,
        type: 'api_error',
        message: formatInvalidToolArgsMessage(toolErr.toolName, toolErr.reasonCode),
        noRetry: true,
        secrets: ctx.secrets,
      });
    }
    return { done: true };
  }

  if (limitError) {
    abortProxyTiming(timingEntry);
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: limitError });
    if (!started) {
      sendNotReplyError(clientRes, '', ctx, limitError);
    } else {
      sendUpstreamError(clientRes, {
        status: 502,
        type: 'api_error',
        message: limitError,
        noRetry: true,
        secrets: ctx.secrets,
      });
    }
    return { done: true };
  }

  if (streamError) {
    abortProxyTiming(timingEntry);
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'network_non_retryable', errorSummary: 'upstream stream read failed' });
    if (!started) {
      sendUpstreamError(clientRes, {
        status: 502,
        type: 'api_error',
        message: 'upstream stream read failed',
        noRetry: true,
        secrets: ctx.secrets,
        headers: buildDiagHeaders({ category: 'network_non_retryable' }, ctx?.failoverTried || 0),
      });
    } else {
      sendUpstreamError(clientRes, {
        status: 502,
        type: 'api_error',
        message: '上游流异常中断',
        noRetry: true,
        secrets: ctx.secrets,
      });
    }
    return { done: true };
  }

  if (!started) {
    abortProxyTiming(timingEntry);
    if (blockReason || safetyErr) {
      ctx?.trace?.finish?.({ status: 'error', httpStatus: 400, errorCategory: 'content_safety', errorSummary: String(blockReason || safetyErr) });
      sendContentSafetyError(clientRes, blockReason || safetyErr, ctx);
      return { done: true };
    }
    if (finishReason && GEMINI_TOOL_ERROR_FINISH_REASONS.has(finishReason)) {
      ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'invalid_tool_args', errorSummary: formatInvalidToolArgsMessage('未知工具', finishReason) });
      sendInvalidToolArgsError(clientRes, '未知工具', finishReason, ctx);
      return { done: true };
    }
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: rawSample || SUMMARY_NO_DATA_LINES });
    sendNotReplyError(
      clientRes,
      rawSample || '',
      ctx,
      rawSample ? undefined : SUMMARY_NO_DATA_LINES,
    );
    return { done: true };
  }

  ctx.onSuccess?.();
  closeOpenBlock();
  if (applyModelTurnSignatures(turnMeta, sigStore, originHash) > 0) {
    scheduleSigStorePersist();
  }
  const finalUsage = finalizeGeminiAnthropicUsage(usageAcc, { outputZero: false });
  noteUsageIssues(msgId, clientModel, finalUsage);
  const stopReason = mapGeminiFinishReason(finishReason, hasToolUse);
  const { ccgui_usage: _ignored, ...wireUsage } = finalUsage;
  sse(clientRes, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: wireUsage,
  });
  sse(clientRes, 'message_stop', { type: 'message_stop' });
  finishProxyTiming(timingEntry);
  ctx?.trace?.finish?.({
    status: 'ok',
    httpStatus: 200,
    stopReason,
    usage: extractGeminiTraceUsage(usageAcc),
  });
  clientRes.end();
  return { done: true };
}

async function respondGeminiNonStream({
  upstreamResp,
  clientRes,
  clientModel,
  ctx,
  originHash,
  prevUserDigest,
}) {
  const msgId = `msg_g_${randomBytes(12).toString('hex')}`;
  const timingEntry = recordProxyTimingStart(msgId, { source: 'gemini-proxy', nonStreaming: true });
  const { buf, overflow } = await readCapped(upstreamResp.body, OK_BODY_MAX_BYTES);
  if (clientRes.destroyed || clientRes.writableEnded) {
    abortProxyTiming(timingEntry);
    return { done: true };
  }
  if (overflow) {
    abortProxyTiming(timingEntry);
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: '上游响应超过 16 MiB 上限' });
    sendUpstreamError(clientRes, {
      status: 502,
      type: 'api_error',
      message: '上游响应超过 16 MiB 上限',
      noRetry: true,
      secrets: ctx.secrets,
    });
    return { done: true };
  }
  const text = buf.toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    abortProxyTiming(timingEntry);
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: text || '上游返回非 JSON 响应' });
    sendNotReplyError(clientRes, text, ctx);
    return { done: true };
  }
  if (!isPlainObject(parsed)) {
    abortProxyTiming(timingEntry);
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: text || '上游返回非法响应结构' });
    sendNotReplyError(clientRes, text, ctx);
    return { done: true };
  }
  if (parsed.error) {
    abortProxyTiming(timingEntry);
    return { preStreamError: parsed };
  }

  const usageAcc = createGeminiUsageAccumulator();
  if (parsed.usageMetadata) updateGeminiUsageAccumulator(usageAcc, parsed.usageMetadata);
  const blockReason = parsed.promptFeedback?.blockReason ? String(parsed.promptFeedback.blockReason) : null;
  const cand = Array.isArray(parsed.candidates) ? parsed.candidates[0] : null;
  const finishReason = typeof cand?.finishReason === 'string' ? cand.finishReason : null;
  const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];

  if (finishReason && GEMINI_TOOL_ERROR_FINISH_REASONS.has(finishReason)) {
    abortProxyTiming(timingEntry);
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'invalid_tool_args', errorSummary: formatInvalidToolArgsMessage('未知工具', finishReason) });
    sendInvalidToolArgsError(clientRes, '未知工具', finishReason, ctx);
    return { done: true };
  }

  const content = [];
  const turnMeta = {
    prevUserDigest,
    thinkingBlocks: [],
    textBlocks: [],
    toolCalls: [],
    trailingSigs: [],
  };
  let hasToolUse = false;
  let thinkingBuf = '';
  let thinkingSig = '';

  const flushThinking = () => {
    if (thinkingBuf.trim().length > 0) {
      content.push({ type: 'thinking', thinking: thinkingBuf });
      turnMeta.thinkingBlocks.push({ text: thinkingBuf, sig: thinkingSig });
    } else if (thinkingSig) {
      turnMeta.trailingSigs.push(thinkingSig);
    }
    thinkingBuf = '';
    thinkingSig = '';
  };

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const sig = extractPartSig(part);
    if (part.executableCode !== undefined || part.codeExecutionResult !== undefined || part.inlineData !== undefined) {
      continue;
    }
    if (part.thought === true) {
      const t = typeof part.text === 'string' ? part.text : '';
      if (!t && sig) {
        turnMeta.trailingSigs.push(sig);
        continue;
      }
      // 尚未累积任何有效思考内容前，丢弃纯空白思考 part（不拼入后续有效思考块）
      if (thinkingBuf.length === 0 && t.trim().length === 0) {
        if (sig) turnMeta.trailingSigs.push(sig);
        continue;
      }
      thinkingBuf += t;
      if (sig) thinkingSig = sig;
      continue;
    }
    flushThinking();
    if (part.functionCall && typeof part.functionCall === 'object') {
      const fcName = typeof part.functionCall.name === 'string' ? part.functionCall.name : '';
      if (!fcName.trim()) {
        abortProxyTiming(timingEntry);
        ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'invalid_tool_args', errorSummary: formatInvalidToolArgsMessage('未知工具', 'MALFORMED_FUNCTION_CALL') });
        sendInvalidToolArgsError(clientRes, '未知工具', 'MALFORMED_FUNCTION_CALL', ctx);
        return { done: true };
      }
      const rep = repairToolArgumentsJson(part.functionCall.args, {
        finishReason,
        streamAborted: false,
      });
      if (!rep.ok) {
        abortProxyTiming(timingEntry);
        ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'invalid_tool_args', errorSummary: formatInvalidToolArgsMessage(fcName, rep.error || 'tool_args_invalid_json') });
        sendInvalidToolArgsError(clientRes, fcName, rep.error || 'tool_args_invalid_json', ctx);
        return { done: true };
      }
      const id = generateGeminiToolUseId();
      hasToolUse = true;
      content.push({ type: 'tool_use', id, name: fcName, input: sanitizeToolInput(fcName, rep.value) });
      turnMeta.toolCalls.push({ id, sig: sig || '' });
      continue;
    }
    if (typeof part.text === 'string') {
      if (part.text.length === 0) {
        if (sig) turnMeta.trailingSigs.push(sig);
        continue;
      }
      const last = content[content.length - 1];
      if (last && last.type === 'text') {
        last.text += part.text;
        const lastMeta = turnMeta.textBlocks[turnMeta.textBlocks.length - 1];
        if (lastMeta) {
          lastMeta.text += part.text;
          if (sig) lastMeta.sig = sig;
        }
      } else {
        content.push({ type: 'text', text: part.text });
        turnMeta.textBlocks.push({ text: part.text, sig: sig || '' });
      }
    }
  }
  flushThinking();

  if (content.length === 0) {
    abortProxyTiming(timingEntry);
    if (blockReason || (finishReason && GEMINI_SAFETY_FINISH_REASONS.has(finishReason))) {
      ctx?.trace?.finish?.({ status: 'error', httpStatus: 400, errorCategory: 'content_safety', errorSummary: String(blockReason || finishReason) });
      sendContentSafetyError(clientRes, blockReason || finishReason, ctx);
      return { done: true };
    }
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: text || '上游返回空响应' });
    sendNotReplyError(clientRes, text, ctx);
    return { done: true };
  }

  ctx.onSuccess?.();
  if (applyModelTurnSignatures(turnMeta, sigStore, originHash) > 0) {
    scheduleSigStorePersist();
  }
  const finalUsage = finalizeGeminiAnthropicUsage(usageAcc, { outputZero: false });
  noteUsageIssues(msgId, clientModel, finalUsage);
  const { ccgui_usage: _ignored, ...wireUsage } = finalUsage;
  const stopReason = mapGeminiFinishReason(finishReason, hasToolUse);
  finishProxyTiming(timingEntry);
  ctx?.trace?.finish?.({
    status: 'ok',
    httpStatus: 200,
    stopReason,
    usage: extractGeminiTraceUsage(usageAcc),
  });
  clientRes.writeHead(200, {
    'Content-Type': 'application/json',
    ...(ctx?.failoverTried > 0 ? { 'x-cgui-key-failover-tried': String(ctx.failoverTried) } : {}),
  });
  clientRes.end(JSON.stringify({
    id: msgId,
    type: 'message',
    role: 'assistant',
    model: clientModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: wireUsage,
  }));
  return { done: true };
}

// ── HTTP 请求主入口 ─────────────────────────────────────────────────────────

async function handleCountTokens(req, clientRes, up, { routeEntry = null, providerFp = '' } = {}) {
  const read = await readBodyCapped(req, MAX_REQUEST_BODY_BYTES);
  if (read.aborted) return;
  if (read.tooLarge) {
    sendTooLarge(clientRes, '请求体超过 32 MiB 上限', []);
    return;
  }
  let parsedBody;
  try {
    parsedBody = JSON.parse(read.buf.toString('utf8'));
    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) throw new Error('not object');
  } catch {
    sendBadRequest(clientRes, '请求体不是合法 JSON', []);
    return;
  }

  const returnEstimated = () => {
    const estimatedBody = { ...estimateInputTokens(parsedBody), estimated: true };
    recordCountTokensOutcome({ providerFp, model: parsedBody.model, estimated: true, inputTokens: estimatedBody.input_tokens });
    if (!clientRes.headersSent && !clientRes.writableEnded) {
      clientRes.writeHead(200, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify(estimatedBody));
    }
  };

  if (parsedBody.model !== undefined && parsedBody.model !== null && parsedBody.model !== '') {
    const mv = validateGeminiBareModel(parsedBody.model);
    if (!mv.ok) {
      sendBadRequest(clientRes, mv.error, []);
      return;
    }
  }

  // 上游未配置时也先检查内联数据硬上限，保持 413 行为一致
  const inlineErr = measureAndCheckInlineData(parsedBody.messages);
  if (inlineErr) {
    sendTooLarge(clientRes, inlineErr.message, []);
    return;
  }

  // 上游未配置直接本地估算（绝不返回 503）
  if (!up) {
    returnEstimated();
    return;
  }

  const requestedModel = parsedBody.model;
  const effectiveModel = resolveUpstreamModel(requestedModel, up);
  const mv = validateGeminiBareModel(effectiveModel || up.defaultModel || up.model || '');
  if (!mv.ok) {
    sendBadRequest(clientRes, mv.error, []);
    return;
  }
  const bareModel = mv.bareModel;
  const origin = getGeminiOrigin(up.baseURL);
  const originHash = computeOriginHash(up.baseURL);

  const built = anthropicToGeminiRequest(parsedBody, {
    bareModel,
    originHash,
    sigStore: null,
    includeGenerationConfig: false,
  });
  if (built.error === 'INLINE_DATA_TOO_LARGE') {
    sendTooLarge(clientRes, built.message, []);
    return;
  }
  if (built.error === 'EMPTY_CONTENTS') {
    returnEstimated();
    return;
  }

  if (isCountTokensBroken(origin)) {
    returnEstimated();
    return;
  }

  const pool = up.pool instanceof ApiKeyPool
    ? up.pool
    : new ApiKeyPool({ primaryKey: up.apiKey, apiKeys: up.apiKeys, strategy: up.keyPoolStrategy });
  const enabledSlots = pool.getEnabledSlots();
  const ctKey = enabledSlots.find((s) => s.isPrimary)?.key || enabledSlots[0]?.key || up.apiKey || '';

  const ctReqBody = {
    generateContentRequest: {
      model: `models/${bareModel}`,
      contents: built.request.contents,
      ...(built.request.systemInstruction ? { systemInstruction: built.request.systemInstruction } : {}),
      ...(built.request.tools ? { tools: built.request.tools } : {}),
    },
  };

  const incomingAe = typeof req.headers['accept-encoding'] === 'string'
    ? req.headers['accept-encoding'].trim().toLowerCase()
    : '';
  const disableCompression = readDisableResponseCompressionSync() || incomingAe === 'identity';
  const deadlineAt = Date.now() + COUNT_TOKENS_UPSTREAM_TIMEOUT_MS;
  const targetUrl = buildGeminiEndpointURL(up.baseURL, bareModel, 'countTokens');

  let clientGone = Boolean(clientRes.destroyed && !clientRes.writableEnded);
  let activeAc = null;
  const onClose = () => {
    if (clientRes.writableEnded) return;
    clientGone = true;
    activeAc?.abort();
  };
  clientRes.on('close', onClose);
  if (clientGone) {
    clientRes.removeListener('close', onClose);
    return;
  }

  try {
    const res = await fetchGeminiWithAuthFallback({
      url: targetUrl,
      method: 'POST',
      headers: {
        ...(routeEntry?.customHeaders || null),
        ...buildGeminiRequestHeaders({ stream: false, authMode: 'x-goog-api-key', apiKey: ctKey, disableCompression }),
      },
      body: JSON.stringify(ctReqBody),
      baseURL: up.baseURL,
      apiKey: ctKey,
      timeoutMs: COUNT_TOKENS_UPSTREAM_TIMEOUT_MS,
      deadlineAt,
      maxAttemptsRemaining: 2,
      followSameOrigin: false,
      isClientGone: () => clientGone,
      onAbortController: (ac) => { activeAc = ac; },
      routeEntry,
    });
    if (clientGone || clientRes.destroyed || clientRes.writableEnded) return;

    if (!res.redirectBlocked && res.response && res.response.ok) {
      try {
        const cap = await readCapped(res.response.body, 64 * 1024);
        const data = JSON.parse(cap.buf.toString('utf8'));
        if (typeof data?.totalTokens === 'number' && Number.isFinite(data.totalTokens) && data.totalTokens >= 0) {
          const inputTokens = Math.floor(data.totalTokens);
          recordCountTokensOutcome({ providerFp, model: requestedModel, estimated: false, inputTokens });
          clientRes.writeHead(200, { 'Content-Type': 'application/json' });
          clientRes.end(JSON.stringify({ input_tokens: inputTokens }));
          return;
        }
      } catch {}
    } else if (res.failure && (res.failure.status === 404 || res.failure.status === 405 || res.failure.status === 501)) {
      tripCountTokensBreaker(origin);
    }

    returnEstimated();
  } finally {
    clientRes.removeListener('close', onClose);
  }
}

async function handle(req, clientRes) {
  const startedAt = Date.now();
  const gate = inspectProxyRequest(req, { protocol: 'gemini', boundPort });
  if (gate.action === 'reject') {
    writeProxyRejection(clientRes, gate);
    return;
  }
  const routeEntry = gate.action === 'isolated' ? gate.entry : null;
  const effectiveUrl = routeEntry ? gate.strippedUrl : req.url;
  const effectivePathname = routeEntry ? gate.strippedPathname : gate.rawPathname;
  const providerFp = routeEntry ? routeEntry.providerFp : '';
  const up = routeEntry ? routeEntry.upstream : upstream;

  if (isCountTokensRequest(req.method, effectiveUrl)) {
    await handleCountTokens(req, clientRes, up, { routeEntry, providerFp });
    return;
  }

  if (req.method !== 'POST' || effectivePathname !== '/v1/messages') {
    clientRes.writeHead(404);
    clientRes.end('not found');
    return;
  }

  if (!up) {
    const tr = requestTraceStore.beginRequestTrace({
      protocol: 'gemini',
      transport: 'gemini_native',
      providerName: 'Gemini 原生代理',
      upstreamUrl: '',
      bodyBytes: 0,
      startedAt,
    });
    tr.finish({
      status: 'error',
      httpStatus: 503,
      errorCategory: 'upstream_unconfigured',
      errorSummary: 'Gemini upstream not configured',
    });
    clientRes.writeHead(503, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Gemini upstream not configured' } }));
    return;
  }

  const pool = up.pool instanceof ApiKeyPool
    ? up.pool
    : new ApiKeyPool({ primaryKey: up.apiKey, apiKeys: up.apiKeys, strategy: up.keyPoolStrategy });
  const allSecrets = pool.getAllSecrets();
  const baseSecrets = allSecrets.length ? allSecrets : [up.apiKey].filter(Boolean);
  const secrets = routeEntry
    ? [...new Set([...baseSecrets, routeEntry.capToken, routeEntry.reqSecret].filter(Boolean))]
    : baseSecrets;

  const read = await readBodyCapped(req, MAX_REQUEST_BODY_BYTES);
  if (read.aborted) {
    const tr = requestTraceStore.beginRequestTrace({
      protocol: 'gemini',
      transport: 'gemini_native',
      providerName: up.providerName || 'Gemini 原生代理',
      upstreamUrl: up.baseURL,
      bodyBytes: read.buf?.length || 0,
      startedAt,
      secrets,
    });
    tr.finish({ status: 'aborted' });
    return;
  }
  const rawBodyBytes = read.totalBytes ?? read.buf?.length ?? 0;
  if (read.tooLarge) {
    const tr = requestTraceStore.beginRequestTrace({
      protocol: 'gemini',
      transport: 'gemini_native',
      providerName: up.providerName || 'Gemini 原生代理',
      upstreamUrl: up.baseURL,
      bodyBytes: rawBodyBytes,
      startedAt,
      secrets,
    });
    tr.finish({ status: 'error', httpStatus: 413, errorCategory: 'request_too_large', errorSummary: '请求体超过 32 MiB 上限' });
    sendTooLarge(clientRes, '请求体超过 32 MiB 上限', []);
    return;
  }

  let body;
  try {
    body = JSON.parse(read.buf.toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not object');
  } catch {
    const tr = requestTraceStore.beginRequestTrace({
      protocol: 'gemini',
      transport: 'gemini_native',
      providerName: up.providerName || 'Gemini 原生代理',
      upstreamUrl: up.baseURL,
      bodyBytes: rawBodyBytes,
      startedAt,
      secrets,
    });
    tr.finish({ status: 'error', httpStatus: 400, errorCategory: 'bad_request', errorSummary: '请求体不是合法 JSON' });
    sendBadRequest(clientRes, '请求体不是合法 JSON', []);
    return;
  }

  const trace = requestTraceStore.beginRequestTrace({
    protocol: 'gemini',
    transport: 'gemini_native',
    providerName: up.providerName || 'Gemini 原生代理',
    upstreamUrl: up.baseURL,
    requestedModel: typeof body.model === 'string' ? body.model : null,
    effectiveModel: null,
    requestBody: body,
    bodyBytes: rawBodyBytes,
    startedAt,
    secrets,
  });

  if (typeof body.model !== 'string') {
    trace.finish({ status: 'error', httpStatus: 400, errorCategory: 'bad_request', errorSummary: '模型名必须是字符串' });
    sendBadRequest(clientRes, '模型名必须是字符串', secrets);
    return;
  }
  const reqModelCheck = validateGeminiBareModel(body.model);
  if (!reqModelCheck.ok) {
    trace.finish({ status: 'error', httpStatus: 400, errorCategory: 'bad_request', errorSummary: reqModelCheck.error });
    sendBadRequest(clientRes, reqModelCheck.error, secrets);
    return;
  }

  const requestedModel = body.model;
  const effectiveModel = resolveUpstreamModel(requestedModel, up);
  if (effectiveModel !== requestedModel) {
    noteModelFallback(requestedModel, effectiveModel);
  }
  trace.setMeta({ requestedModel, effectiveModel });
  const effCheck = validateGeminiBareModel(effectiveModel);
  if (!effCheck.ok) {
    trace.finish({ status: 'error', httpStatus: 400, errorCategory: 'bad_request', errorSummary: effCheck.error });
    sendBadRequest(clientRes, effCheck.error, secrets);
    return;
  }
  const bareModel = effCheck.bareModel;

  await ensureSigStoreLoaded();
  const originHash = computeOriginHash(up.baseURL);
  const wantStream = body.stream === true;
  const incomingAe = typeof req.headers['accept-encoding'] === 'string'
    ? req.headers['accept-encoding'].trim().toLowerCase()
    : '';
  const shouldDisableCompression = () => readDisableResponseCompressionSync() || incomingAe === 'identity';

  // 先做空内容与内联体积预检（零上游请求消耗）
  const activeCaps = getModelCaps(originHash, bareModel);
  const prebuilt = anthropicToGeminiRequest(body, {
    bareModel,
    originHash,
    sigStore,
    stripFunctionCallId: Boolean(activeCaps.stripFunctionCallId),
    stripThoughtSignature: Boolean(activeCaps.stripThoughtSignature),
    thinkingCaps: activeCaps,
    includeGenerationConfig: true,
  });
  if (prebuilt.error === 'INLINE_DATA_TOO_LARGE') {
    trace.finish({ status: 'error', httpStatus: 413, errorCategory: 'request_too_large', errorSummary: prebuilt.message });
    sendTooLarge(clientRes, prebuilt.message, secrets);
    return;
  }
  if (prebuilt.error === 'EMPTY_CONTENTS') {
    trace.finish({ status: 'error', httpStatus: 400, errorCategory: 'bad_request', errorSummary: prebuilt.message });
    sendBadRequest(clientRes, prebuilt.message, secrets);
    return;
  }

  const singleKeyMode = pool.isSingleKeyMode();
  const maxDistinctKeys = singleKeyMode ? 1 : Math.min(pool.getEnabledCount(), MAX_DISTINCT_KEYS_PER_REQ);

  let activeAc = null;
  let onClientClose = null;
  let clientGone = Boolean(clientRes.destroyed && !clientRes.writableEnded);
  const ctx = {
    secrets,
    startedAt,
    failoverTried: 0,
    trace,
    setOnClientClose: (fn) => {
      onClientClose = fn;
      if (clientGone && fn) { try { fn(); } catch {} }
    },
  };
  clientRes.once('finish', () => {
    const code = Number.isInteger(clientRes.statusCode) ? clientRes.statusCode : 200;
    if (code >= 400) {
      trace.finish({ status: 'error', httpStatus: code, errorCategory: 'unknown', errorSummary: `HTTP ${code}` });
    } else {
      trace.finish({ status: 'ok', httpStatus: code });
    }
  });
  clientRes.on('close', () => {
    if (clientRes.writableEnded) return;
    clientGone = true;
    activeAc?.abort();
    if (onClientClose) { try { onClientClose(); } catch {} }
    trace.finish({ status: 'aborted' });
  });
  if (clientGone) {
    trace.finish({ status: 'aborted' });
    return;
  }

  let slot = null;
  if (!singleKeyMode) {
    slot = pool.pick();
    if (!slot) {
      const exh = pool.getExhaustedResponse();
      if (exh) {
        trace.finish({ status: 'error', httpStatus: exh.status, errorCategory: exh.category, errorSummary: exh.message });
        const eh = { 'x-cgui-error-category': exh.category };
        if (exh.retryAfterSec) eh['Retry-After'] = String(exh.retryAfterSec);
        sendUpstreamError(clientRes, {
          status: exh.status,
          message: exh.message,
          noRetry: exh.noRetry,
          secrets,
          headers: eh,
        });
        return;
      }
      slot = { id: 'primary', key: up.apiKey, epoch: 0, index: 0 };
    }
  } else {
    slot = pool.pick() || { id: 'primary', key: up.apiKey, epoch: 0, index: 0 };
  }

  const breakerWasOpen = !singleKeyMode && pool.isForbiddenBreakerOpen();
  const triedKeyIds = new Set();
  const attemptedDegrades = new Set();
  const pendingCaps = [];
  const reqCaps = { ...activeCaps };
  let totalAttempts = 0;
  let failoverTried = 0;
  let lastErrorPayload = null;
  const targetUrl = buildGeminiEndpointURL(up.baseURL, bareModel, wantStream ? 'streamGenerateContent' : 'generateContent');

  const canTryNextKey = (diag) => {
    if (clientGone || singleKeyMode || !diag.failoverable) return false;
    if (totalAttempts >= MAX_TOTAL_UPSTREAM_ATTEMPTS) return false;
    if (triedKeyIds.size >= maxDistinctKeys) return false;
    if (breakerWasOpen && diag.category === 'auth_forbidden' && !diag.isAccountSuspended) return false;
    if (pool.isForbiddenBreakerOpen() && diag.category === 'auth_forbidden' && !diag.isAccountSuspended) return false;
    if (FAILOVER_BUDGET_MS - (Date.now() - startedAt) <= 1000) return false;
    return true;
  };

  for (;;) {
    if (clientGone) return;
    if (totalAttempts >= MAX_TOTAL_UPSTREAM_ATTEMPTS) break;

    const baseHeadersTimeout = resolveUpstreamHeadersTimeoutMs();
    const remBudget = FAILOVER_BUDGET_MS - (Date.now() - startedAt);
    if (failoverTried > 0 && remBudget <= 0) break;
    const timeoutMs = failoverTried > 0
      ? Math.max(100, Math.min(baseHeadersTimeout, remBudget))
      : baseHeadersTimeout;
    const deadlineAt = failoverTried > 0 ? startedAt + FAILOVER_BUDGET_MS : null;

    const built = anthropicToGeminiRequest(body, {
      bareModel,
      originHash,
      sigStore,
      stripFunctionCallId: Boolean(reqCaps.stripFunctionCallId),
      stripThoughtSignature: Boolean(reqCaps.stripThoughtSignature),
      thinkingCaps: reqCaps,
      includeGenerationConfig: true,
    });
    if (built.error) {
      if (built.error === 'INLINE_DATA_TOO_LARGE') {
        trace.finish({ status: 'error', httpStatus: 413, errorCategory: 'request_too_large', errorSummary: built.message });
        sendTooLarge(clientRes, built.message, secrets);
      } else {
        trace.finish({ status: 'error', httpStatus: 400, errorCategory: 'bad_request', errorSummary: built.message });
        sendBadRequest(clientRes, built.message, secrets);
      }
      return;
    }

    triedKeyIds.add(slot.id);
    ctx.failoverTried = failoverTried;
    const pickedSlot = slot;
    ctx.onSuccess = () => { pool.markSuccess(pickedSlot.id, pickedSlot.epoch); };
    trace.recordAttempt({
      slotIndex: pickedSlot.index,
      hasKey: Boolean(pickedSlot.key),
      upstreamUrl: targetUrl,
      transport: 'gemini_native',
    });

    const maxAttemptsRemaining = MAX_TOTAL_UPSTREAM_ATTEMPTS - totalAttempts;
    const res = await fetchGeminiWithAuthFallback({
      url: targetUrl,
      method: 'POST',
      headers: {
        ...(routeEntry?.customHeaders || null),
        ...buildGeminiRequestHeaders({
          stream: wantStream,
          authMode: 'x-goog-api-key',
          apiKey: pickedSlot.key,
          disableCompression: shouldDisableCompression(),
        }),
      },
      body: JSON.stringify(built.request),
      baseURL: up.baseURL,
      apiKey: pickedSlot.key,
      timeoutMs,
      deadlineAt,
      maxAttemptsRemaining,
      followSameOrigin: false,
      isClientGone: () => clientGone,
      onAbortController: (ac) => { activeAc = ac; },
      routeEntry,
    });
    totalAttempts += res.attemptsUsed;
    for (let extra = 1; extra < (res.attemptsUsed || 1); extra += 1) {
      trace.recordAttempt({
        slotIndex: pickedSlot.index,
        hasKey: Boolean(pickedSlot.key),
        upstreamUrl: targetUrl,
        transport: 'gemini_native',
      });
    }

    if (clientGone) return;

    if (routeEntry?.revoked || res.networkError?.code === 'ERR_ROUTE_REVOKED') {
      trace.finish({ status: 'error', httpStatus: 403, errorCategory: 'route_revoked', errorSummary: 'session route revoked' });
      writeProxyRejection(clientRes, { status: 403, message: 'Forbidden session route' });
      return;
    }

    if (res.redirectBlocked) {
      const msg = `上游返回重定向（HTTP ${res.redirectStatus}），代理已拒绝跟随`;
      trace.finish({ status: 'error', httpStatus: 502, errorCategory: 'upstream_redirect_blocked', errorSummary: msg });
      sendUpstreamError(clientRes, {
        status: 502,
        type: 'api_error',
        message: msg,
        noRetry: true,
        secrets,
        headers: buildDiagHeaders({ category: 'upstream_redirect_blocked' }, failoverTried),
      });
      return;
    }

    // 首试网络/超时错误（若处于 400 降级二次重试中，按方案落回原 400 响应）
    if (res.networkError) {
      if (attemptedDegrades.size > 0 && lastErrorPayload) {
        trace.finish({
          status: 'error',
          httpStatus: lastErrorPayload.status,
          errorCategory: lastErrorPayload.category || 'bad_request',
          errorSubKind: lastErrorPayload.subKind || null,
          errorSummary: lastErrorPayload.message,
        });
        sendUpstreamError(clientRes, { ...lastErrorPayload, secrets });
        return;
      }
      const err = res.networkError;
      if (typeof err?.upstreamHeadersTimeoutMs === 'number') {
        const msg = formatUpstreamHeadersTimeoutMessage(err.upstreamHeadersTimeoutMs);
        trace.finish({ status: 'error', httpStatus: 502, errorCategory: 'headers_timeout', errorSummary: msg });
        sendUpstreamError(clientRes, {
          status: 502,
          message: msg,
          noRetry: true,
          secrets,
          headers: buildDiagHeaders({ category: 'headers_timeout' }, failoverTried),
        });
        return;
      }
      const kind = fetchFailureKind(err);
      const diag = diagnoseUpstreamError({ status: 502, fetchKind: kind, startedAt });
      const msg = 'upstream fetch failed: ' + (err?.message || '');
      trace.finish({ status: 'error', httpStatus: 502, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: msg });
      sendUpstreamError(clientRes, {
        status: 502,
        message: msg,
        noRetry: fetchFailureNoRetry(kind) || diag.noRetry,
        secrets,
        headers: buildDiagHeaders(diag, failoverTried),
      });
      return;
    }

    // 回退遇网络错误或超时：绝不写缓存；自身超时按 headers_timeout 收口，普通网络错误以首试单次统一记账
    if (res.fallbackNetworkError) {
      const fbErr = res.fallbackNetworkError;
      if (typeof fbErr?.upstreamHeadersTimeoutMs === 'number') {
        const msg = formatUpstreamHeadersTimeoutMessage(fbErr.upstreamHeadersTimeoutMs);
        trace.finish({ status: 'error', httpStatus: 502, errorCategory: 'headers_timeout', errorSummary: msg });
        sendUpstreamError(clientRes, {
          status: 502,
          message: msg,
          noRetry: true,
          secrets,
          headers: buildDiagHeaders({ category: 'headers_timeout' }, failoverTried),
        });
        return;
      }
      const { diag, parsed } = diagnoseGeminiFailure(res.primaryFailure, startedAt);
      pool.markFailure(pickedSlot.id, {
        category: diag.category,
        keyStateHint: diag.keyStateHint,
        retryAfterMs: diag.retryAfterMs,
        isAccountSuspended: diag.isAccountSuspended,
      });
      const outHeaders = buildDiagHeaders(diag, failoverTried);
      if (diag.category === 'rate_limited' && diag.retryAfterMs) {
        outHeaders['Retry-After'] = String(Math.max(1, Math.ceil(diag.retryAfterMs / 1000)));
      }
      trace.finish({ status: 'error', httpStatus: diag.status, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: parsed.message });
      sendUpstreamError(clientRes, {
        status: diag.status,
        message: parsed.message,
        noRetry: diag.noRetry,
        secrets,
        headers: outHeaders,
      });
      return;
    }

    trace.markHeaders();

    // 2xx 响应
    if (res.response && res.response.ok) {
      // 仅在降级后真正获得 2xx 时才固化能力位缓存
      for (const flag of pendingCaps) saveModelCap(originHash, bareModel, flag);
      const prevUserDigest = getTurnPrevUserDigest(built.request);
      const outcome = wantStream
        ? await respondGeminiStream({ upstreamResp: res.response, clientRes, clientModel: requestedModel, ctx, originHash, prevUserDigest })
        : await respondGeminiNonStream({ upstreamResp: res.response, clientRes, clientModel: requestedModel, ctx, originHash, prevUserDigest });
      if (outcome?.preStreamError) {
        const pe = extractGeminiUpstreamError(outcome.preStreamError, null);
        const diag = diagnoseUpstreamError({
          status: 200,
          codeStatus: pe.embeddedCode === null ? null : pe.effectiveStatus,
          message: pe.message,
          codes: pe.codes,
          contentType: 'application/json',
          retryAfterHeader: pe.retryAfterSec !== null ? String(pe.retryAfterSec) : null,
          startedAt,
        });
        pool.markFailure(pickedSlot.id, {
          category: diag.category,
          keyStateHint: diag.keyStateHint,
          retryAfterMs: diag.retryAfterMs,
          isAccountSuspended: diag.isAccountSuspended,
        });
        const outHeaders = buildDiagHeaders(diag, failoverTried);
        if (diag.category === 'rate_limited' && diag.retryAfterMs) {
          outHeaders['Retry-After'] = String(Math.max(1, Math.ceil(diag.retryAfterMs / 1000)));
        }
        lastErrorPayload = { status: diag.status, message: pe.message, noRetry: diag.noRetry, headers: outHeaders, category: diag.category, subKind: diag.subKind };
        if (canTryNextKey(diag)) {
          const next = pool.pick({ excludeIds: triedKeyIds });
          if (next) { slot = next; failoverTried += 1; continue; }
        }
        trace.finish({ status: 'error', httpStatus: diag.status, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: pe.message });
        sendUpstreamError(clientRes, {
          status: diag.status,
          message: pe.message,
          noRetry: diag.noRetry,
          secrets,
          headers: outHeaders,
        });
      }
      return;
    }

    // 非 2xx 响应（严禁跟随或直接透传 3xx 重定向）
    const failure = res.failure || res.primaryFailure;
    if (failure.status >= 300 && failure.status < 400) {
      const msg = `上游返回重定向（HTTP ${failure.status}），代理已拒绝跟随`;
      trace.finish({ status: 'error', httpStatus: 502, errorCategory: 'network_non_retryable', errorSummary: msg });
      sendUpstreamError(clientRes, {
        status: 502,
        type: 'api_error',
        message: msg,
        noRetry: true,
        secrets,
        headers: buildDiagHeaders({ category: 'network_non_retryable' }, failoverTried),
      });
      return;
    }
    const { diag, parsed } = diagnoseGeminiFailure(failure, startedAt);

    // 5 能力位细粒度 400 降级（同 Key 原地重试，不标 Key 故障）
    if (failure.status === 400 && parsed.effectiveStatus === 400 && totalAttempts < MAX_TOTAL_UPSTREAM_ATTEMPTS) {
      const degradeFlag = classifyGemini400Degrade(failure.errText, built.sentFeatures, reqCaps);
      const remForDegrade = FAILOVER_BUDGET_MS - (Date.now() - startedAt);
      if (degradeFlag && !attemptedDegrades.has(degradeFlag) && (failoverTried === 0 || remForDegrade > 1000)) {
        attemptedDegrades.add(degradeFlag);
        pendingCaps.push(degradeFlag);
        reqCaps[degradeFlag] = true;
        // 若后续降级超时/失败，保留最初的 400 报错作为兜底返回
        if (!lastErrorPayload) {
          lastErrorPayload = {
            status: diag.status,
            message: parsed.message,
            noRetry: diag.noRetry,
            headers: buildDiagHeaders(diag, failoverTried),
            category: diag.category,
            subKind: diag.subKind,
          };
        }
        continue;
      }
    }

    const outHeaders = buildDiagHeaders(diag, failoverTried);
    if (diag.category === 'rate_limited' && diag.retryAfterMs) {
      outHeaders['Retry-After'] = String(Math.max(1, Math.ceil(diag.retryAfterMs / 1000)));
    }
    lastErrorPayload = { status: diag.status, message: parsed.message, noRetry: diag.noRetry, headers: outHeaders, category: diag.category, subKind: diag.subKind };

    pool.markFailure(pickedSlot.id, {
      category: diag.category,
      keyStateHint: diag.keyStateHint,
      retryAfterMs: diag.retryAfterMs,
      isAccountSuspended: diag.isAccountSuspended,
    });

    if (canTryNextKey(diag)) {
      const next = pool.pick({ excludeIds: triedKeyIds });
      if (next) { slot = next; failoverTried += 1; continue; }
    }

    trace.finish({ status: 'error', httpStatus: diag.status, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: parsed.message });
    sendUpstreamError(clientRes, {
      status: diag.status,
      message: parsed.message,
      noRetry: diag.noRetry,
      secrets,
      headers: outHeaders,
    });
    return;
  }

  if (!clientGone && !clientRes.writableEnded) {
    if (lastErrorPayload) {
      trace.finish({
        status: 'error',
        httpStatus: lastErrorPayload.status,
        errorCategory: lastErrorPayload.category || 'unknown',
        errorSubKind: lastErrorPayload.subKind || null,
        errorSummary: lastErrorPayload.message,
      });
      sendUpstreamError(clientRes, { ...lastErrorPayload, secrets });
    } else {
      trace.finish({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: 'upstream retry attempts exhausted' });
      sendUpstreamError(clientRes, {
        status: 502,
        message: 'upstream retry attempts exhausted',
        noRetry: true,
        secrets,
        headers: buildDiagHeaders({ category: 'unknown' }, failoverTried),
      });
    }
  }
}
