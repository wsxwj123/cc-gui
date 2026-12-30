// r372: 输入框 AI 活人预测异步旁路服务。
// 职责：四通道判定、统一真值表、HTTPS 自定义 lookup 钉 IP 直连（防 DNS 重绑定/3xx/超限体）、
// 安全尾部读盘、globalGen + sessionCancelGen 防竞态取消、并发/冷却/LRU/半开熔断与停服清理。
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import { constants as fsConstants, readFileSync } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { homedir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';

import { broadcast } from '../broadcast.js';
import { registerShutdownTask } from '../utils/shutdown.js';
import { isBlockedIp, isStrictlyInsideDir } from '../utils/plugin-git-url.js';
import { hashProviderSecret, normalizeProviderBase } from '../utils/provider-env.js';
import { parsePrefsJson } from '../utils/prefs-json.js';
import { SESSION_UUID_RE, cliConfigDir as resolveCliConfigDir } from '../utils/safe-path.js';
import { compileSecretMatcher } from '../utils/upstream-errors.js';
import { isOfficialAnthropic, isClaudeModel } from './model-resolver.js';
import { getProxyPort, hasOpenAIUpstream, getOpenAIUpstreamMeta, getOpenAIKeyPool } from './openai-proxy.js';
import { getAnthropicProxyPort, hasAnthropicUpstream, getAnthropicUpstreamMeta, getAnthropicKeyPool } from './anthropic-proxy.js';
import { getGeminiProxyPort, hasGeminiUpstream, getGeminiUpstreamMeta, getGeminiKeyPool } from './gemini-proxy.js';
import {
  INPUT_PREDICT_MODEL_RE,
  INPUT_PREDICT_TONES,
  buildPredictMessages,
  isValidDialogueText,
  sanitizeDialogueHistory,
  sanitizePredictionOutput,
} from '../utils/input-predict-sanitize.js';

export const DEFAULT_INPUT_PREDICT_PREFS = Object.freeze({
  enhanced: true,
  tone: 'natural',
  model: '',
});

export const OFFICIAL_DEFAULT_PREDICT_MODEL = 'claude-haiku-4-5-20251001';
export const DEFAULT_PREDICT_TIMEOUT_MS = 6_000;
export const MIN_PREDICT_TIMEOUT_MS = 200;
export const MAX_PREDICT_TIMEOUT_MS = 15_000;
export const MAX_PREDICT_RESPONSE_BYTES = 32 * 1024;
export const MAX_PREDICT_CONCURRENCY = 2;
export const SESSION_COOLDOWN_MS = 5_000;
export const COOLDOWN_MAP_MAX = 512;
export const SESSION_GEN_MAP_MAX = 512;
export const LRU_CACHE_MAX = 64;
export const LRU_CACHE_TTL_MS = 5 * 60 * 1000;
export const CIRCUIT_MAP_MAX = 64;
export const CIRCUIT_FAILURE_THRESHOLD = 3;
export const CIRCUIT_OPEN_MS = 5 * 60 * 1000;
export const TAIL_READ_MAX_BYTES = 64 * 1024;
export const TAIL_READ_TIMEOUT_MS = 200;

const PLACEHOLDER_KEYS = new Set([
  'sk-openai-proxy',
  'sk-cgui-anthropic-proxy',
  'sk-gemini-proxy',
]);

const BLOCKED_DIRECT_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.goog',
  'metadata.google.internal',
  'instance-data',
]);
const BLOCKED_DIRECT_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];
const FAST_TRIP_MODEL_400_RE = /model_not_found|not a valid model|does not exist/i;

// ── 依赖反转桥接（由 routes/chat.js 顶层注入，零循环导入） ──────────────────
let runtimeBridge = {
  isSessionBusy: () => false,
  getPendingUserCardCount: () => 0,
  isSessionDeleted: () => false,
};

export function configureInputPredictBridge(bridge = {}) {
  if (typeof bridge.isSessionBusy === 'function') runtimeBridge.isSessionBusy = bridge.isSessionBusy;
  if (typeof bridge.getPendingUserCardCount === 'function') runtimeBridge.getPendingUserCardCount = bridge.getPendingUserCardCount;
  if (typeof bridge.isSessionDeleted === 'function') runtimeBridge.isSessionDeleted = bridge.isSessionDeleted;
}

// ── 运行时状态 ───────────────────────────────────────────────────────────────
let shuttingDown = false;
let globalGen = 0;
const sessionCancelGen = new Map(); // lowerSid -> number
const inflightBySid = new Map();    // lowerSid -> { ac, globalGen, sessionGen, timers: Set }
const cooldownBySid = new Map();    // lowerSid -> lastAttemptAt
const lruCache = new Map();         // cacheKey -> { suggestion, expiresAt }
const circuitByFp = new Map();      // providerFp -> { failures, openUntil, halfOpenInflight }
const recentlyDeletedBySid = new Map(); // lowerSid -> deletedAt (15s TTL, max 512)
const activeTimers = new Set();
const RECENTLY_DELETED_SERVER_TTL_MS = 15_000;
const RECENTLY_DELETED_SERVER_MAX = 512;

export function markSessionDeletedForPredict(sessionId, now = Date.now()) {
  const low = normSid(sessionId);
  if (!low) return;
  for (const [k, ts] of recentlyDeletedBySid.entries()) {
    if (now - ts > RECENTLY_DELETED_SERVER_TTL_MS) recentlyDeletedBySid.delete(k);
  }
  recentlyDeletedBySid.delete(low);
  recentlyDeletedBySid.set(low, now);
  while (recentlyDeletedBySid.size > RECENTLY_DELETED_SERVER_MAX) {
    const oldest = recentlyDeletedBySid.keys().next().value;
    if (oldest === undefined) break;
    recentlyDeletedBySid.delete(oldest);
  }
}

export function isSessionRecentlyDeletedForPredict(sessionId, now = Date.now()) {
  const low = normSid(sessionId);
  if (!low) return false;
  const ts = recentlyDeletedBySid.get(low);
  if (typeof ts !== 'number') return false;
  if (now - ts > RECENTLY_DELETED_SERVER_TTL_MS) {
    recentlyDeletedBySid.delete(low);
    return false;
  }
  return true;
}

function trackTimer(timer) {
  timer?.unref?.();
  activeTimers.add(timer);
  return timer;
}

function clearTrackedTimer(timer) {
  if (!timer) return;
  clearTimeout(timer);
  activeTimers.delete(timer);
}

function normSid(sid) {
  return typeof sid === 'string' ? sid.trim().toLowerCase() : '';
}

function sha256Hex(str) {
  return createHash('sha256').update(String(str)).digest('hex');
}

export function resolvePredictTimeoutMs(env = process.env) {
  const raw = env?.CGUI_INPUT_PREDICT_TIMEOUT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_PREDICT_TIMEOUT_MS;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < MIN_PREDICT_TIMEOUT_MS || n > MAX_PREDICT_TIMEOUT_MS) {
    return DEFAULT_PREDICT_TIMEOUT_MS;
  }
  return Math.floor(n);
}

// ── 偏好规范化与读取（动态 homedir()，不顶层固化） ───────────────────────────
export function isValidPredictModel(model) {
  return typeof model === 'string' && (model === '' || INPUT_PREDICT_MODEL_RE.test(model));
}

export function normalizeInputPredictPrefs(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enhanced = typeof obj.enhanced === 'boolean' ? obj.enhanced : DEFAULT_INPUT_PREDICT_PREFS.enhanced;
  const tone = typeof obj.tone === 'string' && INPUT_PREDICT_TONES.includes(obj.tone)
    ? obj.tone
    : DEFAULT_INPUT_PREDICT_PREFS.tone;
  const model = typeof obj.model === 'string' && isValidPredictModel(obj.model)
    ? obj.model
    : DEFAULT_INPUT_PREDICT_PREFS.model;
  return { enhanced, tone, model };
}

export function readInputPredictPrefsSync() {
  try {
    const p = join(homedir(), '.claude-gui', 'prefs.json');
    const parsed = parsePrefsJson(readFileSync(p, 'utf8'));
    return normalizeInputPredictPrefs(parsed?.inputPredict);
  } catch {
    return { ...DEFAULT_INPUT_PREDICT_PREFS };
  }
}

export function resolveUserConfigDirDynamic(env = process.env, home = homedir()) {
  const resolved = resolveCliConfigDir(env, home);
  // Fail-Closed：相对路径 CLAUDE_CONFIG_DIR（unsafe: true）直接视为不可读返回 null，绝不静默跨读 ~/.claude
  if (resolved.unsafe) return null;
  return resolved.dir;
}

function readEffectiveSettingsEnvSync(env = process.env, home = homedir()) {
  try {
    const cfgDir = resolveUserConfigDirDynamic(env, home);
    if (!cfgDir) return {};
    const settingsPath = join(cfgDir, 'settings.json');
    const raw = readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.env && typeof parsed.env === 'object'
      ? parsed.env
      : {};
  } catch {
    return {};
  }
}

function readProxyMarkerCredHash(kind, home = homedir()) {
  const fileMap = {
    openai: 'openai-active.json',
    anthropic: 'anthropic-active.json',
    gemini: 'gemini-active.json',
  };
  const fname = fileMap[kind];
  if (!fname) return '';
  try {
    const raw = readFileSync(join(home, '.claude-gui', fname), 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.credHash === 'string' && parsed.credHash) return parsed.credHash;
    if (typeof parsed?.providerId === 'string' && parsed.providerId) return hashProviderSecret(parsed.providerId);
  } catch { /* 忽略 */ }
  return '';
}

function isLoopbackHost(hostname) {
  const bare = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1';
}

function isNonLoopbackPlainHttp(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'http:') return false;
    return !isLoopbackHost(u.hostname);
  } catch {
    return true;
  }
}

/** 校验直连通道② baseURL：强制 https:，拒 userinfo/query/fragment，拒内网/保留主机名与 IP（允许 Clash TUN 198.18.0.0/15） */
export function validateDirectHttpsBaseUrl(rawBaseUrl) {
  const trimmed = String(rawBaseUrl || '').trim();
  if (!trimmed) {
    return {
      ok: true,
      baseUrl: 'https://api.anthropic.com',
      messagesUrl: 'https://api.anthropic.com/v1/messages',
      hostname: 'api.anthropic.com',
      isOfficial: true,
    };
  }
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (u.protocol !== 'https:') return { ok: false, reason: 'non_https' };
  if (u.username || u.password) return { ok: false, reason: 'userinfo_forbidden' };
  if (u.search || trimmed.includes('?')) return { ok: false, reason: 'query_forbidden' };
  if (u.hash || trimmed.includes('#')) return { ok: false, reason: 'fragment_forbidden' };

  const rawBareHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!rawBareHost) return { ok: false, reason: 'empty_host' };
  // M1: 严禁 FQDN 尾点（如 metadata.google.internal. / localhost. / foo.local.），并对剥尾点后的主机名复检黑名单
  if (rawBareHost.endsWith('.')) return { ok: false, reason: 'trailing_dot_host' };
  const bareHost = rawBareHost.replace(/\.+$/, '');
  if (!bareHost || BLOCKED_DIRECT_HOSTS.has(bareHost) || BLOCKED_DIRECT_SUFFIXES.some((sfx) => bareHost.endsWith(sfx))) {
    return { ok: false, reason: 'blocked_host' };
  }
  const ipVer = net.isIP(bareHost);
  if (ipVer === 4 || ipVer === 6) {
    if (isBlockedIp(bareHost, { allowClashFakeIp: true })) {
      return { ok: false, reason: 'blocked_ip' };
    }
  }
  const cleanPath = u.pathname.replace(/\/+$/, '');
  const normalizedBase = `${u.protocol}//${u.host}${cleanPath}`;
  const messagesPath = cleanPath.endsWith('/v1') ? `${cleanPath}/messages` : `${cleanPath}/v1/messages`;
  const messagesUrl = `${u.protocol}//${u.host}${messagesPath}`;
  return {
    ok: true,
    baseUrl: normalizedBase,
    messagesUrl,
    hostname: bareHost,
    isOfficial: isOfficialAnthropic(`${u.protocol}//${bareHost}${u.port ? `:${u.port}` : ''}${cleanPath}`),
  };
}

/**
 * 四类通道判定（proxy / direct / native / unavailable）。
 * 支持通过 deps 注入供白盒单测覆盖全部通道分支。
 */
export function resolveInputPredictChannel(deps = {}) {
  const settingsEnv = deps.settingsEnv !== undefined
    ? (deps.settingsEnv || {})
    : readEffectiveSettingsEnvSync(deps.processEnv, deps.home);
  const home = deps.home || homedir();

  const rawBase = String(settingsEnv.ANTHROPIC_BASE_URL || settingsEnv.ANTHROPIC_API_URL || '').trim();
  const apiKey = String(settingsEnv.ANTHROPIC_API_KEY || '').trim();
  const authToken = String(settingsEnv.ANTHROPIC_AUTH_TOKEN || '').trim();

  // 通道①：精确匹配本机活跃三路内置本地代理
  if (rawBase) {
    let parsed = null;
    try { parsed = new URL(rawBase); } catch { parsed = null; }
    if (
      parsed
      && parsed.protocol === 'http:'
      && !parsed.username
      && !parsed.password
      && !parsed.search
      && !parsed.hash
      && (parsed.pathname === '' || parsed.pathname === '/')
      && isLoopbackHost(parsed.hostname)
      && parsed.port
    ) {
      const port = Number(parsed.port);
      const oaPort = deps.openaiProxyPort ?? getProxyPort();
      const anPort = deps.anthropicProxyPort ?? getAnthropicProxyPort();
      const gmPort = deps.geminiProxyPort ?? getGeminiProxyPort();
      const hasOa = deps.hasOpenAIUpstream !== undefined ? deps.hasOpenAIUpstream : hasOpenAIUpstream();
      const hasAn = deps.hasAnthropicUpstream !== undefined ? deps.hasAnthropicUpstream : hasAnthropicUpstream();
      const hasGm = deps.hasGeminiUpstream !== undefined ? deps.hasGeminiUpstream : hasGeminiUpstream();

      let matchedKind = null;
      let meta = null;
      if (oaPort > 0 && port === oaPort && hasOa) {
        matchedKind = 'openai';
        meta = deps.openaiMeta !== undefined ? deps.openaiMeta : getOpenAIUpstreamMeta();
      } else if (anPort > 0 && port === anPort && hasAn) {
        matchedKind = 'anthropic';
        meta = deps.anthropicMeta !== undefined ? deps.anthropicMeta : getAnthropicUpstreamMeta();
      } else if (gmPort > 0 && port === gmPort && hasGm) {
        matchedKind = 'gemini';
        meta = deps.geminiMeta !== undefined ? deps.geminiMeta : getGeminiUpstreamMeta();
      }

      if (matchedKind && meta?.baseURL) {
        // 防明文非回环上游绕过安全约束
        if (isNonLoopbackPlainHttp(meta.baseURL)) {
          return {
            channel: 'unavailable',
            isOfficial: false,
            providerFp: sha256Hex(`unavailable\0${normalizeProviderBase(meta.baseURL).base}\0`),
            providerModels: [],
            proxyDefaultModel: '',
            settingsEnv,
          };
        }
        const upBaseNorm = normalizeProviderBase(meta.baseURL).base;
        const credHash = readProxyMarkerCredHash(matchedKind, home) || hashProviderSecret(meta.providerName || matchedKind);
        const providerFp = sha256Hex(`proxy:${matchedKind}\0${upBaseNorm}\0${credHash}`);
        return {
          channel: 'proxy',
          proxyKind: matchedKind,
          proxyPort: port,
          messagesUrl: `http://127.0.0.1:${port}/v1/messages`,
          isOfficial: false,
          providerFp,
          providerModels: Array.isArray(meta.models) ? meta.models : [],
          proxyDefaultModel: meta.defaultModel || meta.model || '',
          settingsEnv,
        };
      }
      // 未托管本机端口 → 不可用
      return {
        channel: 'unavailable',
        isOfficial: false,
        providerFp: sha256Hex(`unavailable\0${rawBase}\0`),
        providerModels: [],
        proxyDefaultModel: '',
        settingsEnv,
      };
    }
  }

  // 通道②：直连 HTTPS API Key 端点
  const realApiKey = apiKey && !PLACEHOLDER_KEYS.has(apiKey) ? apiKey : '';
  const realAuthToken = authToken && !PLACEHOLDER_KEYS.has(authToken) ? authToken : '';
  if (realApiKey || realAuthToken) {
    const directCheck = validateDirectHttpsBaseUrl(rawBase);
    if (!directCheck.ok) {
      return {
        channel: 'unavailable',
        isOfficial: false,
        providerFp: sha256Hex(`unavailable\0${normalizeProviderBase(rawBase).base}\0`),
        providerModels: [],
        proxyDefaultModel: '',
        settingsEnv,
      };
    }
    const authHeader = realApiKey
      ? { 'x-api-key': realApiKey }
      : { authorization: `Bearer ${realAuthToken}` };
    const keyHash = hashProviderSecret(realApiKey || realAuthToken);
    const providerFp = sha256Hex(`direct\0${directCheck.baseUrl}\0${keyHash}`);
    return {
      channel: 'direct',
      baseUrl: directCheck.baseUrl,
      messagesUrl: directCheck.messagesUrl,
      hostname: directCheck.hostname,
      isOfficial: directCheck.isOfficial,
      authHeader,
      secrets: [realApiKey, realAuthToken].filter(Boolean),
      providerFp,
      providerModels: [],
      proxyDefaultModel: '',
      settingsEnv,
    };
  }

  // 通道③：官方 OAuth 订阅（零越权碰 Keychain，回退既有 SDK 原生）
  if (isOfficialAnthropic(rawBase)) {
    return {
      channel: 'native',
      isOfficial: true,
      providerFp: sha256Hex('native\0official\0'),
      providerModels: [],
      proxyDefaultModel: '',
      settingsEnv,
    };
  }

  // 通道④：不可用
  return {
    channel: 'unavailable',
    isOfficial: false,
    providerFp: sha256Hex(`unavailable\0${normalizeProviderBase(rawBase).base}\0`),
    providerModels: [],
    proxyDefaultModel: '',
    settingsEnv,
  };
}

function strip1mSuffix(model) {
  return typeof model === 'string' ? model.trim().replace(/\[1m\]$/i, '') : '';
}

/**
 * 轻量模型解析（执行侧严格复检格式正则防手改 prefs.json）：
 * ① prefs.model（非空列表时须在列表内，否则回退；无列表自定义网关透传）
 * ② ANTHROPIC_SMALL_FAST_MODEL / ANTHROPIC_DEFAULT_HAIKU_MODEL（剥 [1m]）
 * ③ 代理默认模型 或 官方直连默认 claude-haiku-4-5-20251001
 */
export function resolveEffectivePredictModel(prefs, channelInfo) {
  if (!channelInfo || (channelInfo.channel !== 'proxy' && channelInfo.channel !== 'direct')) {
    return '';
  }
  const providerModels = Array.isArray(channelInfo.providerModels) ? channelInfo.providerModels : [];
  const hasList = providerModels.length > 0;
  const env = channelInfo.settingsEnv || {};

  // ① 用户显式指定
  const explicit = typeof prefs?.model === 'string' ? prefs.model.trim() : '';
  if (explicit && INPUT_PREDICT_MODEL_RE.test(explicit)) {
    if (!hasList || providerModels.includes(explicit)) {
      if (!channelInfo.isOfficial || isClaudeModel(explicit)) {
        return explicit;
      }
    }
  }

  // ② 环境变量轻量/Haiku 档（剥 [1m]）
  for (const key of ['ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL']) {
    const cand = strip1mSuffix(env[key]);
    if (!cand || !INPUT_PREDICT_MODEL_RE.test(cand)) continue;
    if (channelInfo.isOfficial && !isClaudeModel(cand)) continue;
    if (hasList && !providerModels.includes(cand)) continue;
    return cand;
  }

  // ③ 代理默认模型 / 官方直连默认
  if (channelInfo.channel === 'proxy') {
    const def = strip1mSuffix(channelInfo.proxyDefaultModel);
    if (def && INPUT_PREDICT_MODEL_RE.test(def)) return def;
    if (hasList && INPUT_PREDICT_MODEL_RE.test(providerModels[0])) return providerModels[0];
    const envModel = strip1mSuffix(env.ANTHROPIC_MODEL);
    if (envModel && INPUT_PREDICT_MODEL_RE.test(envModel)) return envModel;
    return '';
  }

  if (channelInfo.isOfficial) {
    return OFFICIAL_DEFAULT_PREDICT_MODEL;
  }
  const envModel = strip1mSuffix(env.ANTHROPIC_MODEL);
  if (envModel && INPUT_PREDICT_MODEL_RE.test(envModel)) return envModel;
  return OFFICIAL_DEFAULT_PREDICT_MODEL;
}

// ── 熔断器（按 providerFp 分桶，上限 64，半开试探） ─────────────────────────
function getOrCreateBreaker(fp) {
  let b = circuitByFp.get(fp);
  if (!b) {
    b = { failures: 0, openUntil: 0, halfOpenInflight: false };
    circuitByFp.set(fp, b);
    while (circuitByFp.size > CIRCUIT_MAP_MAX) {
      const oldest = circuitByFp.keys().next().value;
      if (oldest === undefined || oldest === fp) break;
      circuitByFp.delete(oldest);
    }
  }
  return b;
}

export function isCircuitOpen(providerFp, now = Date.now()) {
  if (!providerFp) return false;
  const b = circuitByFp.get(providerFp);
  if (!b) return false;
  return b.openUntil > now;
}

function acquireCircuitSlot(providerFp, now = Date.now()) {
  const b = circuitByFp.get(providerFp);
  if (!b || b.openUntil === 0) return { allowed: true, isProbe: false };
  if (b.openUntil > now) return { allowed: false, isProbe: false };
  // 熔断已到期 -> 半开态，仅放行 1 次试探
  if (b.halfOpenInflight) return { allowed: false, isProbe: false };
  b.halfOpenInflight = true;
  return { allowed: true, isProbe: true };
}

function recordCircuitSuccess(providerFp) {
  if (!providerFp) return;
  circuitByFp.delete(providerFp);
}

function recordCircuitFailure(providerFp, { fastTrip = false, isProbe = false, now = Date.now() } = {}) {
  if (!providerFp) return;
  const b = getOrCreateBreaker(providerFp);
  b.halfOpenInflight = false;
  if (fastTrip || isProbe) {
    b.failures = CIRCUIT_FAILURE_THRESHOLD;
    b.openUntil = now + CIRCUIT_OPEN_MS;
    return;
  }
  b.failures += 1;
  if (b.failures >= CIRCUIT_FAILURE_THRESHOLD) {
    b.openUntil = now + CIRCUIT_OPEN_MS;
  }
}

export function resetPredictCircuit() {
  circuitByFp.clear();
  lruCache.clear();
}

// ── 统一真值表（方案 §3.1 / 接口 §2.2） ─────────────────────────────────────
export function evaluatePromptSuggestTruthTable({
  promptSuggestions,
  enhanced = true,
  channel = 'unavailable',
  isOfficial = false,
  circuitOpen = false,
} = {}) {
  // 总闸关：绝对零请求
  if (promptSuggestions === false) {
    return { suggestOn: false, runSidecar: false };
  }

  const isAuto = promptSuggestions !== true;
  const isOfficialDirect = channel === 'direct' && isOfficial === true;

  if (isAuto) {
    if (channel === 'native') return { suggestOn: true, runSidecar: false };
    if (isOfficialDirect) {
      if (!enhanced) return { suggestOn: true, runSidecar: false };
      if (circuitOpen) return { suggestOn: true, runSidecar: false };
      return { suggestOn: false, runSidecar: true };
    }
    // 第三方代理 / 第三方直连 / 不可用：'auto' 严格零隐式计费
    return { suggestOn: false, runSidecar: false };
  }

  // 主开关显式为 true（开）
  if (channel === 'native') return { suggestOn: true, runSidecar: false };
  if (channel === 'unavailable') return { suggestOn: false, runSidecar: false };

  // proxy 或 direct
  if (!enhanced) return { suggestOn: true, runSidecar: false };
  if (!circuitOpen) return { suggestOn: false, runSidecar: true };
  // 熔断态：仅官方直连回退原生，第三方熔断绝不回退高成本原生
  if (isOfficialDirect) return { suggestOn: true, runSidecar: false };
  return { suggestOn: false, runSidecar: false };
}

/** 供 chat.js 同步判定本回合的 suggestOn 与旁路资格（复用同一配置入口；支持单会话 isOfficialOverride 隔离覆写） */
export function decideTurnPromptSuggest(promptSuggestions, deps = {}) {
  const prefs = deps.prefs || readInputPredictPrefsSync();
  const baseChannelInfo = deps.channelInfo || resolveInputPredictChannel(deps);
  let channelInfo = baseChannelInfo;
  if (typeof deps.isOfficialOverride === 'boolean' && deps.isOfficialOverride !== baseChannelInfo.isOfficial) {
    channelInfo = {
      ...baseChannelInfo,
      isOfficial: deps.isOfficialOverride,
      // 单会话绑定第三方时绝不借用全局官方 native 渠道误开原生预测
      channel: (!deps.isOfficialOverride && baseChannelInfo.channel === 'native')
        ? 'proxy'
        : baseChannelInfo.channel,
    };
  }
  const open = isCircuitOpen(channelInfo.providerFp, deps.now);
  const decision = evaluatePromptSuggestTruthTable({
    promptSuggestions,
    enhanced: prefs.enhanced,
    channel: channelInfo.channel,
    isOfficial: channelInfo.isOfficial,
    circuitOpen: open,
  });
  return { ...decision, prefs, channelInfo, circuitOpen: open };
}

/** 供 GET / PUT /api/prefs/input-predict 组装公开状态（含公网受限脱敏） */
export function getInputPredictStatus({ redacted = false, prefsOverride = null, deps = {} } = {}) {
  const prefs = prefsOverride ? normalizeInputPredictPrefs(prefsOverride) : readInputPredictPrefsSync();
  const channelInfo = resolveInputPredictChannel(deps);
  const effectiveModel = resolveEffectivePredictModel(prefs, channelInfo);
  const circuitOpen = isCircuitOpen(channelInfo.providerFp, deps.now);
  return {
    ok: true,
    enhanced: prefs.enhanced,
    tone: prefs.tone,
    model: redacted ? '' : prefs.model,
    runtime: {
      channel: channelInfo.channel,
      effectiveModel: redacted ? '' : effectiveModel,
      circuitOpen,
    },
  };
}

// ── 防竞态取消（globalGen + sessionCancelGen，严禁淘汰活跃条目） ────────────
function bumpSessionCancelGen(lowSid) {
  if (!lowSid) return;
  const next = (sessionCancelGen.get(lowSid) || 0) + 1;
  sessionCancelGen.delete(lowSid);
  sessionCancelGen.set(lowSid, next);
  if (sessionCancelGen.size > SESSION_GEN_MAP_MAX) {
    for (const key of sessionCancelGen.keys()) {
      if (sessionCancelGen.size <= SESSION_GEN_MAP_MAX) break;
      if (key === lowSid || inflightBySid.has(key)) continue; // 严禁淘汰活跃条目
      sessionCancelGen.delete(key);
    }
  }
}

export function cancelSessionPredict(sessionId) {
  const low = normSid(sessionId);
  if (!low) return;
  bumpSessionCancelGen(low);
  const entry = inflightBySid.get(low);
  if (entry) {
    inflightBySid.delete(low);
    for (const t of entry.timers) clearTrackedTimer(t);
    entry.timers.clear();
    try { entry.ac.abort(Object.assign(new Error('predict cancelled'), { name: 'AbortError' })); } catch {}
  }
}

export function cancelAllPredicts({ resetCircuit = false, clearCache = true } = {}) {
  globalGen += 1;
  for (const [, entry] of [...inflightBySid.entries()]) {
    for (const t of entry.timers) clearTrackedTimer(t);
    entry.timers.clear();
    try { entry.ac.abort(Object.assign(new Error('predict cancelled'), { name: 'AbortError' })); } catch {}
  }
  inflightBySid.clear();
  if (clearCache) lruCache.clear();
  if (resetCircuit) circuitByFp.clear();
}

export function shutdownInputPredict() {
  shuttingDown = true;
  cancelAllPredicts({ resetCircuit: false, clearCache: true });
  for (const t of [...activeTimers]) clearTrackedTimer(t);
  activeTimers.clear();
}

registerShutdownTask('input-predict', shutdownInputPredict, { phase: 'kill' });

// ── 纯内存 LRU 缓存（64 条 / 5 分钟，仅缓存有效非空成功建议） ────────────────
function getCachedSuggestion(cacheKey, now = Date.now()) {
  const entry = lruCache.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    lruCache.delete(cacheKey);
    return null;
  }
  // 刷新 LRU 热度
  lruCache.delete(cacheKey);
  lruCache.set(cacheKey, entry);
  return entry.suggestion;
}

function setCachedSuggestion(cacheKey, suggestion, now = Date.now()) {
  if (!cacheKey || typeof suggestion !== 'string' || !suggestion) return;
  lruCache.delete(cacheKey);
  lruCache.set(cacheKey, { suggestion, expiresAt: now + LRU_CACHE_TTL_MS });
  while (lruCache.size > LRU_CACHE_MAX) {
    const oldest = lruCache.keys().next().value;
    if (oldest === undefined) break;
    lruCache.delete(oldest);
  }
}

// ── 单会话冷却（5,000 ms，Map 上限 512） ─────────────────────────────────────
function checkAndMarkCooldown(lowSid, now = Date.now()) {
  const last = cooldownBySid.get(lowSid);
  if (typeof last === 'number' && (now - last) < SESSION_COOLDOWN_MS) {
    return false;
  }
  cooldownBySid.delete(lowSid);
  cooldownBySid.set(lowSid, now);
  while (cooldownBySid.size > COOLDOWN_MAP_MAX) {
    const oldest = cooldownBySid.keys().next().value;
    if (oldest === undefined) break;
    cooldownBySid.delete(oldest);
  }
  return true;
}

// ── 安全尾部读盘（动态 homedir、UUID 校验、逐级非软链 lstat、O_NOFOLLOW、尾 64 KiB、200ms 限时） ─
function extractPlainTextFromTranscriptRecord(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.isSidechain === true) return null;
  const type = obj.type;
  if (type !== 'user' && type !== 'assistant') return null;
  const msg = obj.message;
  if (!msg || typeof msg !== 'object') return null;
  const role = msg.role === 'user' || msg.role === 'assistant' ? msg.role : type;
  const content = msg.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    const parts = [];
    for (const blk of content) {
      if (blk && blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
        parts.push(blk.text.trim());
      }
    }
    text = parts.join('\n');
  }
  if (!isValidDialogueText(role, text)) return null;
  return {
    role,
    text: text.trim(),
    uuid: typeof obj.uuid === 'string' ? obj.uuid : null,
  };
}

/**
 * 安全尾部补读会话 .jsonl 末尾 <= 64 KiB 对话记录。
 * 严格按方案 §3.2 落实：
 * 1. isSessionIdShape (UUID) 校验 + 严格限定于 projectsRoot 下；
 * 2. 逐级对 projectsRoot / <projectHash> / <sid>.jsonl 执行 lstat 非软链校验（兼容 POSIX 软链与 Windows junction）；
 * 3. open(O_RDONLY | O_NOFOLLOW) + fd.stat().isFile() + 尾 <= 64 KiB + finally 必 fd.close()；
 * 4. 挂 200ms 限时，超时后中止并在异步句柄就绪时立即关闭防句柄泄漏；
 * 5. 非 0 偏移读取时丢弃首行残缺片段。
 */
export async function readTailDialogueSafe(sessionId, {
  configDir = undefined,
  projectsRoot = undefined,
  processEnv = process.env,
  home = undefined,
  projectHash = null,
  timeoutMs = TAIL_READ_TIMEOUT_MS,
  maxBytes = TAIL_READ_MAX_BYTES,
  fsOps = null,
} = {}) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId.trim())) {
    return [];
  }
  const sidLower = sessionId.trim().toLowerCase();
  let resolvedConfigDir = null;
  let rootDir = null;
  if (typeof projectsRoot === 'string' && projectsRoot) {
    rootDir = resolvePath(projectsRoot);
    if (typeof configDir === 'string' && configDir) {
      resolvedConfigDir = resolvePath(configDir);
    }
  } else {
    const cfgDir = typeof configDir === 'string' && configDir
      ? configDir
      : resolveUserConfigDirDynamic(processEnv, home ?? homedir());
    if (!cfgDir) return [];
    resolvedConfigDir = resolvePath(cfgDir);
    rootDir = join(resolvedConfigDir, 'projects');
  }
  const ops = {
    lstat: fsOps?.lstat || lstat,
    readdir: fsOps?.readdir || readdir,
    open: fsOps?.open || open,
  };

  let timedOut = false;
  let activeFd = null;
  let timer = null;

  const closeActiveFd = async (fh) => {
    const target = fh || activeFd;
    if (!target) return;
    if (target === activeFd) activeFd = null;
    try { await target.close(); } catch {}
  };

  const work = (async () => {
    // 0. M6: 若存在配置根目录（~/.claude 或 CLAUDE_CONFIG_DIR），先校验配置根目录本身非软链
    if (resolvedConfigDir) {
      let cfgSt;
      try {
        cfgSt = await ops.lstat(resolvedConfigDir);
      } catch {
        return [];
      }
      if (timedOut || !cfgSt || cfgSt.isSymbolicLink() || !cfgSt.isDirectory()) return [];
    }
    // 1. 校验根项目目录非软链
    let rootSt;
    try {
      rootSt = await ops.lstat(rootDir);
    } catch {
      return [];
    }
    if (timedOut || !rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];

    // 2. 定位候选项目子目录
    let candidateDirs = [];
    if (typeof projectHash === 'string' && projectHash && !projectHash.includes('/') && !projectHash.includes('\\') && projectHash !== '.' && projectHash !== '..') {
      candidateDirs = [projectHash];
    } else {
      try {
        const ents = await ops.readdir(rootDir, { withFileTypes: true });
        candidateDirs = ents
          .filter((e) => e && !e.isSymbolicLink() && e.isDirectory())
          .map((e) => e.name);
      } catch {
        return [];
      }
    }
    if (timedOut) return [];

    let targetFile = null;
    for (const dirName of candidateDirs) {
      if (timedOut) return [];
      const subDir = join(rootDir, dirName);
      if (!isStrictlyInsideDir(rootDir, subDir)) continue;
      let subSt;
      try { subSt = await ops.lstat(subDir); } catch { continue; }
      if (!subSt || subSt.isSymbolicLink() || !subSt.isDirectory()) continue;

      const filePath = join(subDir, `${sidLower}.jsonl`);
      if (!isStrictlyInsideDir(subDir, filePath)) continue;
      let fileSt;
      try { fileSt = await ops.lstat(filePath); } catch { continue; }
      if (!fileSt || fileSt.isSymbolicLink() || !fileSt.isFile()) continue;
      targetFile = filePath;
      break;
    }
    if (!targetFile || timedOut) return [];

    // 3. O_RDONLY | O_NOFOLLOW 打开并确认普通文件
    const flags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    let fh = null;
    try {
      fh = await ops.open(targetFile, flags);
      activeFd = fh;
      if (timedOut) return [];
      const st = await fh.stat();
      if (timedOut || !st || !st.isFile() || st.size <= 0) return [];
      const readLen = Math.min(st.size, maxBytes);
      const startPos = Math.max(0, st.size - readLen);
      const buf = Buffer.allocUnsafe(readLen);
      let offset = 0;
      while (offset < readLen) {
        if (timedOut) return [];
        const { bytesRead } = await fh.read(buf, offset, readLen - offset, startPos + offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      if (timedOut || offset <= 0) return [];
      let rawText = buf.subarray(0, offset).toString('utf8');
      // 从文件中间读取时，丢弃首行残缺片段
      if (startPos > 0) {
        const firstNl = rawText.indexOf('\n');
        if (firstNl === -1) return [];
        rawText = rawText.slice(firstNl + 1);
      }
      const items = [];
      for (const line of rawText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let obj = null;
        try { obj = JSON.parse(trimmed); } catch { continue; }
        const extracted = extractPlainTextFromTranscriptRecord(obj);
        if (extracted) items.push(extracted);
      }
      return items.slice(-6);
    } catch {
      return [];
    } finally {
      await closeActiveFd(fh);
    }
  })();

  work.catch(() => {});

  const timeoutPromise = new Promise((resolve) => {
    timer = trackTimer(setTimeout(() => {
      timedOut = true;
      void closeActiveFd();
      resolve([]);
    }, Math.max(10, timeoutMs)));
  });

  try {
    return await Promise.race([work, timeoutPromise]);
  } finally {
    clearTrackedTimer(timer);
  }
}

export function mergeDialogueWithDedup(tailEntries, memoryEntries) {
  const seenUuids = new Set();
  const seenFingerprints = new Set();
  const out = [];
  const push = (item) => {
    if (!item || typeof item !== 'object') return;
    const role = item.role === 'user' || item.role === 'assistant' ? item.role : '';
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!isValidDialogueText(role, text)) return;
    const uuid = typeof item.uuid === 'string' && item.uuid ? item.uuid : null;
    const fp = `${role}\0${text.slice(0, 200)}`;
    if (uuid && seenUuids.has(uuid)) return;
    if (seenFingerprints.has(fp)) return;
    if (uuid) seenUuids.add(uuid);
    seenFingerprints.add(fp);
    out.push({ role, text, uuid });
  };
  for (const e of (Array.isArray(tailEntries) ? tailEntries : [])) push(e);
  for (const e of (Array.isArray(memoryEntries) ? memoryEntries : [])) push(e);
  return out.slice(-6);
}

// ── 通道② HTTPS 钉 IP 自定义 lookup 与统一流式限量 HTTP/HTTPS 请求 ──────────
export function createPinnedPublicLookup(dnsLookupFn = dns.promises.lookup) {
  return function pinnedLookup(hostname, options, callback) {
    const opts = typeof options === 'function' ? {} : (options || {});
    const cb = typeof options === 'function' ? options : callback;
    const wantAll = Boolean(opts.all);
    const rawBare = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const bare = rawBare.replace(/\.+$/, '');

    Promise.resolve()
      .then(async () => {
        if (!rawBare || rawBare.endsWith('.') || !bare || BLOCKED_DIRECT_HOSTS.has(bare) || BLOCKED_DIRECT_SUFFIXES.some((sfx) => bare.endsWith(sfx))) {
          const err = new Error('blocked_host');
          err.code = 'PREDICT_BLOCKED_HOST';
          throw err;
        }
        const ipVer = net.isIP(bare);
        let records;
        if (ipVer === 4 || ipVer === 6) {
          records = [{ address: bare, family: ipVer }];
        } else {
          const res = await dnsLookupFn(bare, { all: true, verbatim: true });
          records = Array.isArray(res) ? res : (res ? [res] : []);
        }
        if (!records.length) {
          const err = new Error('dns_empty');
          err.code = 'PREDICT_DNS_FAILED';
          throw err;
        }
        const validated = [];
        for (const r of records) {
          const addr = typeof r === 'string' ? r : r?.address;
          if (typeof addr !== 'string' || !addr || isBlockedIp(addr, { allowClashFakeIp: true })) {
            const err = new Error('blocked_ip');
            err.code = 'PREDICT_BLOCKED_IP';
            throw err;
          }
          const fam = net.isIP(addr);
          if (fam !== 4 && fam !== 6) {
            const err = new Error('blocked_ip');
            err.code = 'PREDICT_BLOCKED_IP';
            throw err;
          }
          validated.push({ address: addr, family: fam });
        }
        if (wantAll) {
          cb(null, validated);
        } else {
          cb(null, validated[0].address, validated[0].family);
        }
      })
      .catch((err) => {
        const safeErr = new Error(err?.code || 'PREDICT_LOOKUP_FAILED');
        safeErr.code = err?.code || 'PREDICT_LOOKUP_FAILED';
        cb(safeErr);
      });
  };
}

/**
 * 发起受限 HTTP/HTTPS POST（零 3xx 跟随、32 KiB 响应体硬上限、AbortSignal 全程覆盖、通道②钉公网 IP + SNI）。
 */
export function sendBoundedPredictRequest({
  url,
  channel,
  headers,
  bodyString,
  timeoutMs = DEFAULT_PREDICT_TIMEOUT_MS,
  maxBytes = MAX_PREDICT_RESPONSE_BYTES,
  signal = null,
  dnsLookupFn = dns.promises.lookup,
  httpModule = http,
  httpsModule = https,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let resRef = null;
    let timer = null;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTrackedTimer(timer);
      timer = null;
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(outcome);
    };

    const destroyHandles = () => {
      try { resRef?.destroy(); } catch {}
      try { req?.destroy(); } catch {}
    };

    const onAbort = () => {
      destroyHandles();
      finish({ ok: false, kind: 'aborted', status: 0, body: '' });
    };

    if (signal?.aborted) {
      finish({ ok: false, kind: 'aborted', status: 0, body: '' });
      return;
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      finish({ ok: false, kind: 'invalid_url', status: 0, body: '' });
      return;
    }

    if (channel === 'direct') {
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
        finish({ ok: false, kind: 'invalid_direct_url', status: 0, body: '' });
        return;
      }
    } else if (channel === 'proxy') {
      if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) {
        finish({ ok: false, kind: 'invalid_proxy_url', status: 0, body: '' });
        return;
      }
    } else {
      finish({ ok: false, kind: 'unsupported_channel', status: 0, body: '' });
      return;
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = trackTimer(setTimeout(() => {
      destroyHandles();
      finish({ ok: false, kind: 'timeout', status: 0, body: '' });
    }, Math.max(50, timeoutMs)));

    const payloadBuf = Buffer.from(bodyString || '', 'utf8');
    const reqHeaders = {
      'content-type': 'application/json',
      'content-length': String(payloadBuf.length),
      ...headers,
    };

    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const reqOpts = {
      protocol: parsed.protocol,
      hostname: bareHost,
      port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname,
      method: 'POST',
      headers: reqHeaders,
      agent: false,
    };

    if (channel === 'direct') {
      reqOpts.lookup = createPinnedPublicLookup(dnsLookupFn);
      // RFC 6066: 仅域名设置 TLS SNI，IPv4/IPv6 字面量直连不传非法 IP SNI
      if (net.isIP(bareHost) === 0) {
        reqOpts.servername = bareHost;
      }
    }

    const transport = channel === 'direct' ? httpsModule : httpModule;
    try {
      req = transport.request(reqOpts, (res) => {
        resRef = res;
        const status = Number(res.statusCode) || 0;

        // 严格零自动跟随 3xx：立即销毁响应体并静默丢弃
        if (status >= 300 && status < 400) {
          destroyHandles();
          finish({ ok: false, kind: 'redirect', status, body: '' });
          return;
        }

        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            destroyHandles();
            finish({ ok: false, kind: 'body_too_large', status, body: '' });
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          const body = Buffer.concat(chunks, totalBytes).toString('utf8');
          if (status >= 200 && status < 300) {
            finish({ ok: true, kind: 'ok', status, body });
          } else {
            finish({ ok: false, kind: 'http_error', status, body });
          }
        });

        res.on('error', () => {
          if (settled) return;
          if (signal?.aborted) {
            finish({ ok: false, kind: 'aborted', status, body: '' });
          } else {
            finish({ ok: false, kind: 'stream_error', status, body: '' });
          }
        });
      });

      req.on('error', (err) => {
        if (settled) return;
        if (signal?.aborted) {
          finish({ ok: false, kind: 'aborted', status: 0, body: '' });
          return;
        }
        const code = String(err?.code || 'NETWORK_ERROR').replace(/[^A-Za-z0-9_-]/g, '_');
        finish({ ok: false, kind: 'network_error', code, status: 0, body: '' });
      });

      req.end(payloadBuf);
    } catch {
      destroyHandles();
      finish({ ok: false, kind: 'request_init_error', status: 0, body: '' });
    }
  });
}

function extractAssistantTextFromResponseJson(rawBody) {
  let obj = null;
  try { obj = JSON.parse(rawBody); } catch { return ''; }
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.content === 'string') return obj.content;
  if (Array.isArray(obj.content)) {
    const parts = [];
    for (const blk of obj.content) {
      if (blk && blk.type === 'text' && typeof blk.text === 'string') {
        parts.push(blk.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function isFastTripFailure(res) {
  if (!res) return false;
  if (res.status === 401 || res.status === 403) return true;
  if (res.status === 400 && FAST_TRIP_MODEL_400_RE.test(String(res.body || ''))) return true;
  return false;
}

function collectInternalChannelSecrets(channelInfo, deps = {}) {
  const out = [];
  if (Array.isArray(channelInfo?.secrets)) {
    for (const s of channelInfo.secrets) {
      if (typeof s === 'string' && s) out.push(s);
    }
  }
  if (channelInfo?.channel === 'proxy') {
    let pool = null;
    if (deps.proxyKeyPool !== undefined) {
      pool = deps.proxyKeyPool;
    } else if (channelInfo.proxyKind === 'openai') {
      pool = getOpenAIKeyPool();
    } else if (channelInfo.proxyKind === 'anthropic') {
      pool = getAnthropicKeyPool();
    } else if (channelInfo.proxyKind === 'gemini') {
      pool = getGeminiKeyPool();
    }
    const poolSecrets = pool?.getAllSecrets?.();
    if (Array.isArray(poolSecrets)) {
      for (const s of poolSecrets) {
        if (typeof s === 'string' && s) out.push(s);
      }
    }
  }
  if (Array.isArray(deps.extraSecrets)) {
    for (const s of deps.extraSecrets) {
      if (typeof s === 'string' && s) out.push(s);
    }
  }
  return out;
}

/**
 * 触发异步旁路输入预测（fire-and-forget，绝不抛出未捕获异常，绝不阻塞主对话）。
 */
export async function triggerInputPredict({
  sessionId,
  projectHash = null,
  recentDialogue = [],
  promptSuggestions = 'auto',
  headless = false,
  turnSource = 'user',
  isCompact = false,
  isError = false,
  turnStopRequested = false,
  slotClosing = false,
  deps = {},
} = {}) {
  const emit = deps.broadcast || broadcast;
  const nowFn = deps.now || Date.now;
  const lowSid = normSid(sessionId);

  if (
    shuttingDown
    || !lowSid
    || headless === true
    || turnSource === 'internal'
    || isCompact === true
    || isError === true
    || turnStopRequested === true
    || slotClosing === true
  ) {
    return { triggered: false, reason: 'excluded' };
  }

  const pendingCards = typeof deps.getPendingUserCardCount === 'function'
    ? deps.getPendingUserCardCount(sessionId)
    : runtimeBridge.getPendingUserCardCount(sessionId);
  if (pendingCards > 0) return { triggered: false, reason: 'pending_cards' };

  const decision = decideTurnPromptSuggest(promptSuggestions, { ...deps, now: nowFn() });
  if (!decision.runSidecar) {
    return { triggered: false, reason: 'truth_table_skip' };
  }

  const { prefs, channelInfo } = decision;
  const model = resolveEffectivePredictModel(prefs, channelInfo);
  if (!model) {
    return { triggered: false, reason: 'no_model' };
  }

  // 先中止同会话可能残留的旧在途预测
  cancelSessionPredict(sessionId);

  // 全局并发上限 2：满并发直接静默跳过不排队
  if (inflightBySid.size >= MAX_PREDICT_CONCURRENCY) {
    return { triggered: false, reason: 'concurrency_capped' };
  }

  const startGlobalGen = globalGen;
  const startSessionGen = sessionCancelGen.get(lowSid) || 0;
  const isStale = () => (
    shuttingDown
    || globalGen !== startGlobalGen
    || (sessionCancelGen.get(lowSid) || 0) !== startSessionGen
  );

  // 采集并脱敏对话上下文（不足 2 轮时安全尾部补读）
  let combined = Array.isArray(recentDialogue) ? recentDialogue : [];
  if (combined.length < 4) {
    const tail = await readTailDialogueSafe(sessionId, {
      configDir: deps.configDir,
      projectsRoot: deps.projectsRoot,
      processEnv: deps.processEnv,
      home: deps.home,
      projectHash,
      timeoutMs: deps.tailTimeoutMs,
      fsOps: deps.fsOps,
    });
    if (isStale()) return { triggered: false, reason: 'cancelled_during_tail_read' };
    combined = mergeDialogueWithDedup(tail, combined);
  }

  // M5: 通道①本地代理接入三路代理 Key 池全量密钥，与直连通道共用预编译 SecretMatcher 做精确脱敏与回显阻断
  const rawSecrets = collectInternalChannelSecrets(channelInfo, deps);
  const secretMatcher = rawSecrets.length > 0 ? compileSecretMatcher(rawSecrets) : [];
  const dialogue = sanitizeDialogueHistory(combined, {
    homeDir: deps.home || homedir(),
    secrets: secretMatcher,
  });
  if (dialogue.length === 0) {
    return { triggered: false, reason: 'empty_dialogue' };
  }

  const normalizedDialogueKey = dialogue.map((m) => `${m.role}:${m.text}`).join('\n');
  const cacheKey = sha256Hex(`${channelInfo.providerFp}\0${model}\0${prefs.tone}\0${normalizedDialogueKey}`);

  const canDeliverNow = () => {
    if (isStale()) return false;
    const busy = typeof deps.isSessionBusy === 'function'
      ? deps.isSessionBusy(sessionId)
      : runtimeBridge.isSessionBusy(sessionId);
    if (busy) return false;
    if (isSessionRecentlyDeletedForPredict(sessionId, nowFn())) return false;
    const deleted = typeof deps.isSessionDeleted === 'function'
      ? deps.isSessionDeleted(sessionId)
      : runtimeBridge.isSessionDeleted(sessionId);
    if (deleted) return false;
    const cards = typeof deps.getPendingUserCardCount === 'function'
      ? deps.getPendingUserCardCount(sessionId)
      : runtimeBridge.getPendingUserCardCount(sessionId);
    if (cards > 0) return false;
    return true;
  };

  // 先检查纯内存 LRU 成功缓存（命中零外发）
  const cached = getCachedSuggestion(cacheKey, nowFn());
  if (cached) {
    if (!canDeliverNow()) return { triggered: false, reason: 'stale_before_cache_deliver' };
    try {
      emit({
        type: 'prompt-suggestion-bg',
        sessionId,
        suggestion: cached,
        source: 'enhanced',
      });
    } catch {}
    return { triggered: true, cached: true, suggestion: cached };
  }

  // 单会话冷却 5,000 ms（未命中缓存才检查并占位冷却）
  if (!checkAndMarkCooldown(lowSid, nowFn())) {
    return { triggered: false, reason: 'cooldown' };
  }

  // 熔断与半开试探判定
  const circuitSlot = acquireCircuitSlot(channelInfo.providerFp, nowFn());
  if (!circuitSlot.allowed) {
    return { triggered: false, reason: 'circuit_open' };
  }

  // 再次复核并发与陈旧态后登记在途
  if (isStale() || inflightBySid.size >= MAX_PREDICT_CONCURRENCY) {
    if (circuitSlot.isProbe) {
      const b = circuitByFp.get(channelInfo.providerFp);
      if (b) b.halfOpenInflight = false;
    }
    return { triggered: false, reason: isStale() ? 'cancelled' : 'concurrency_capped' };
  }

  const ac = new AbortController();
  const entry = { ac, globalGen: startGlobalGen, sessionGen: startSessionGen, timers: new Set() };
  inflightBySid.set(lowSid, entry);

  const { system, messages } = buildPredictMessages(dialogue, { tone: prefs.tone });
  const payload = {
    model,
    max_tokens: 96,
    stream: false,
    system,
    messages,
  };
  const reqHeaders = channelInfo.channel === 'proxy'
    ? {
      'x-api-key': 'sk-cgui-internal-predict',
      'anthropic-version': '2023-06-01',
      'X-CGUI-Purpose': 'input-predict',
    }
    : {
      ...channelInfo.authHeader,
      'anthropic-version': '2023-06-01',
    };

  const timeoutMs = deps.timeoutMs ?? resolvePredictTimeoutMs(deps.processEnv);
  const requestFn = deps.requestFn || sendBoundedPredictRequest;

  let res;
  try {
    res = await requestFn({
      url: channelInfo.messagesUrl,
      channel: channelInfo.channel,
      headers: reqHeaders,
      bodyString: JSON.stringify(payload),
      timeoutMs,
      maxBytes: deps.maxBytes ?? MAX_PREDICT_RESPONSE_BYTES,
      signal: ac.signal,
      dnsLookupFn: deps.dnsLookupFn,
      httpModule: deps.httpModule,
      httpsModule: deps.httpsModule,
    });
  } catch {
    res = { ok: false, kind: ac.signal.aborted ? 'aborted' : 'request_error', status: 0, body: '' };
  } finally {
    if (inflightBySid.get(lowSid) === entry) {
      inflightBySid.delete(lowSid);
    }
    for (const t of entry.timers) clearTrackedTimer(t);
    entry.timers.clear();
  }

  // 主动取消（AbortError / aborted）绝不计入熔断
  if (res.kind === 'aborted' || ac.signal.aborted || isStale()) {
    if (circuitSlot.isProbe) {
      const b = circuitByFp.get(channelInfo.providerFp);
      if (b) b.halfOpenInflight = false;
    }
    return { triggered: false, reason: 'aborted' };
  }

  if (!res.ok) {
    recordCircuitFailure(channelInfo.providerFp, {
      fastTrip: isFastTripFailure(res),
      isProbe: circuitSlot.isProbe,
      now: nowFn(),
    });
    // 仅记脱敏错误码，绝不打印凭据或原始 error 对象
    const safeKind = String(res.kind || 'err').replace(/[^A-Za-z0-9_-]/g, '_');
    const safeStatus = Number.isInteger(res.status) ? res.status : 0;
    console.warn(`[input-predict] upstream failed kind=${safeKind} status=${safeStatus}`);
    return { triggered: false, reason: safeKind };
  }

  recordCircuitSuccess(channelInfo.providerFp);

  const rawText = extractAssistantTextFromResponseJson(res.body);
  const cleaned = sanitizePredictionOutput(rawText, { tone: prefs.tone, secrets: secretMatcher });
  if (!cleaned) {
    // 清洗为空或命中安全过滤：绝不写入 LRU 缓存
    return { triggered: false, reason: 'empty_after_sanitize' };
  }

  // 仅缓存有效非空成功建议
  setCachedSuggestion(cacheKey, cleaned, nowFn());

  // 下发 WS 前 5 项复核
  if (!canDeliverNow()) {
    return { triggered: false, reason: 'stale_before_deliver' };
  }

  try {
    emit({
      type: 'prompt-suggestion-bg',
      sessionId,
      suggestion: cleaned,
      source: 'enhanced',
    });
  } catch {}

  return { triggered: true, cached: false, suggestion: cleaned };
}

/** 仅供白盒单测检查内部状态与重置，不用于产品路径 */
export function _getInputPredictTestState() {
  return {
    shuttingDown,
    globalGen,
    inflightCount: inflightBySid.size,
    inflightKeys: [...inflightBySid.keys()],
    sessionCancelGenSize: sessionCancelGen.size,
    sessionCancelGenMap: new Map(sessionCancelGen),
    cooldownSize: cooldownBySid.size,
    lruSize: lruCache.size,
    circuitSize: circuitByFp.size,
    activeTimerCount: activeTimers.size,
  };
}

export function _resetInputPredictStateForTest() {
  shuttingDown = false;
  cancelAllPredicts({ resetCircuit: true, clearCache: true });
  sessionCancelGen.clear();
  cooldownBySid.clear();
  recentlyDeletedBySid.clear();
  for (const t of [...activeTimers]) clearTrackedTimer(t);
  activeTimers.clear();
  globalGen = 0;
}
