// r16-2 / r353: 第三方 provider 余额/额度路由。
// - 支持 ?force=1（2s 仅成功防抖、全局单调防 ABA 双代际、并发强刷合并、冷读复用强刷）
// - 支持 ?providerId=<id> 隔离查询（未知 ID 404 PROVIDER_NOT_FOUND、非法形态 400 INVALID_INPUT）
// - 公网受限态带任意非空 Query 一律 403 LOCAL_ONLY；无参按分类零外联（需外联冷未命中返 reason:'local-only' 不置 degraded）
// - 5 张槽位 Map 统一 maxEntries=128 LRU，2 张代际 Map maxEntries=256，单次多跳共享单一 8s 总超时
// 严禁在本文件输出任何日志或将密钥写入响应体/错误文本。

import { Router } from 'express';
import { createHash } from 'node:crypto';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import {
  readCustomProviders,
  readActiveProviderId,
  assertPublicBaseURL,
  assertQuotaPublicURL,
  registerCustomProviderChangedHook,
} from './settings.js';
import { readCapped } from '../utils/read-capped.js';
import { parsePrefsJson } from '../utils/prefs-json.js';
import {
  classifyProviderQuota,
  pickCandidates,
  authHeaders,
  probeQuota,
  computeAlert,
  normalizeThresholds,
  reasonNote,
  probeCodexQuota,
  noEndpointNote,
  customCandidateOf,
  customNote,
  parseQuota,
  checkQuotaConfig,
  pathHintsFor,
  sameQuotaURL,
  sameHostURL,
} from '../services/provider-quota.js';
import { readCodexRateLimits, findCodexBin } from '../services/codex-quota.js';
import { isTunnelRestrictedRead, hasAnyQueryParam } from '../services/local-only-gate.js';

const router = Router();

const TIMEOUT_MS = 8000;
const CACHE_MS = 60_000;
const FORCE_DEBOUNCE_MS = 2000;
export const MAX_SLOT_ENTRIES = 128;
export const MAX_EPOCH_ENTRIES = 256;
const PROVIDER_ID_CTRL_RE = /[\u0000-\u001F\u007F]/;

// 模块级全局单调递增代际计数器（从 1 起算，彻底杜绝条目被淘汰回落 0 引发 ABA 冲突）
let globalQuotaEpoch = 0;
function nextQuotaEpoch() {
  globalQuotaEpoch += 1;
  return globalQuotaEpoch;
}

function setBounded(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function touchBounded(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

// 全部 5 张槽位 Map（maxEntries = 128 LRU）
const cacheBySlot = new Map();                 // slotKey -> { at, keyTag, data }
const cooldownBySlot = new Map();              // slotKey -> { keyTag, until, reason, note }
const endpointMemo = new Map();                // slotKey -> vendor
const alertBySlot = new Map();                 // slotKey -> boolean
const lastForceSucceededAtBySlot = new Map();  // slotKey -> timestampMs

// 双代际 Map（maxEntries = 256）
const slotEpochBySlot = new Map();             // slotKey -> epoch
const epochByProvider = new Map();             // providerId -> epoch

// 在途探测表（按槽位隔离普通与强刷）
const inflightBySlot = new Map();              // slotKey -> { promise, slotEpoch, providerEpoch }
const forceInflightBySlot = new Map();         // slotKey -> { promise, slotEpoch, providerEpoch }

function keyTagOf(provider) {
  const k = String(provider?.quotaKey || provider?.apiKey || '');
  if (!k) return 'none';
  return (provider?.quotaKey ? 'q:' : 'a:') + createHash('sha256').update(k).digest('hex').slice(0, 8);
}

function urlTagOf(provider) {
  return createHash('sha1').update(String(provider?.baseURL || '')).digest('hex').slice(0, 8);
}

// 对完整自定义额度子对象规范化 JSON 取哈希（覆盖 URL/Path/Auth/Currency 全部四键）
function quotaTagOf(provider) {
  const url = typeof provider?.quotaURL === 'string' ? provider.quotaURL.trim() : '';
  if (!url) return '';
  const canonical = JSON.stringify({
    quotaURL: url,
    quotaPath: typeof provider?.quotaPath === 'string' ? provider.quotaPath.trim() : '',
    quotaAuth: provider?.quotaAuth === 'raw' || provider?.quotaAuth === 'none' ? provider.quotaAuth : 'bearer',
    quotaCurrency: provider?.quotaCurrency === 'CNY' || provider?.quotaCurrency === 'USD' ? provider.quotaCurrency : null,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 10);
}

export function slotKeyOf(provider) {
  const pid = String(provider?.id || '');
  const q = quotaTagOf(provider);
  const kt = keyTagOf(provider);
  return q ? `${pid}|${urlTagOf(provider)}|${q}|${kt}` : `${pid}|${urlTagOf(provider)}|${kt}`;
}

/** Provider 配置变更或删除时递增 providerEpoch 并同步清理关联槽位与在途指针。 */
export function invalidateProviderQuotaForId(providerId) {
  if (typeof providerId !== 'string' || !providerId) return;
  setBounded(epochByProvider, providerId, nextQuotaEpoch(), MAX_EPOCH_ENTRIES);
  const prefix = `${providerId}|`;
  for (const map of [
    cacheBySlot,
    cooldownBySlot,
    endpointMemo,
    alertBySlot,
    lastForceSucceededAtBySlot,
    slotEpochBySlot,
    inflightBySlot,
    forceInflightBySlot,
  ]) {
    for (const k of [...map.keys()]) {
      if (k.startsWith(prefix)) map.delete(k);
    }
  }
}

export function clearAllProviderQuotaState() {
  cacheBySlot.clear();
  cooldownBySlot.clear();
  endpointMemo.clear();
  alertBySlot.clear();
  lastForceSucceededAtBySlot.clear();
  slotEpochBySlot.clear();
  epochByProvider.clear();
  inflightBySlot.clear();
  forceInflightBySlot.clear();
}

export function _inspectQuotaMaps() {
  return {
    cacheBySlot: cacheBySlot.size,
    cooldownBySlot: cooldownBySlot.size,
    endpointMemo: endpointMemo.size,
    alertBySlot: alertBySlot.size,
    lastForceSucceededAtBySlot: lastForceSucceededAtBySlot.size,
    slotEpochBySlot: slotEpochBySlot.size,
    epochByProvider: epochByProvider.size,
    inflightBySlot: inflightBySlot.size,
    forceInflightBySlot: forceInflightBySlot.size,
  };
}

registerCustomProviderChangedHook((providerId) => {
  invalidateProviderQuotaForId(providerId);
});

async function isOfficial() {
  try {
    const s = JSON.parse(await readFile(join(homedir(), '.claude', 'settings.json'), 'utf-8'));
    const base = String(s?.env?.ANTHROPIC_BASE_URL || '');
    return !base || /api\.anthropic\.com/.test(base);
  } catch { return true; }
}

export async function readThresholds() {
  try {
    const p = parsePrefsJson(await readFile(join(homedir(), '.claude-gui', 'prefs.json'), 'utf-8'));
    return normalizeThresholds(p?.quotaThresholds);
  } catch { return normalizeThresholds(null); }
}

const MAX_BODY = 1_000_000;
const readBody = (res) => readCapped(res, MAX_BODY);

function resolveCandidateKey(provider, custom, candidate) {
  if (candidate?.keySource === 'quotaKey') {
    return String(provider?.quotaKey || '');
  }
  if (candidate?.keySource === 'apiKey') {
    return String(provider?.apiKey || '');
  }
  return quotaKeyFor(provider, custom);
}

/**
 * 构造出站 fetcher。
 * - 支持传入单字符串 apiKey（兼容既有单测）或 { provider, custom, signal } 共享整轮 8s 单一总超时。
 * - 禁 3xx 重定向（redirect: 'manual'），响应体上限 1 MB，错误信息绝不带任何 key。
 */
export function makeFetcher(apiKeyOrOpts, extra = {}) {
  const isLegacyKey = typeof apiKeyOrOpts === 'string' || apiKeyOrOpts == null;
  const sharedSignal = isLegacyKey ? (extra?.signal || null) : (apiKeyOrOpts?.signal || null);
  return async (url, candidate) => {
    const key = isLegacyKey
      ? String(apiKeyOrOpts || '')
      : resolveCandidateKey(apiKeyOrOpts.provider, apiKeyOrOpts.custom, candidate);
    const signal = sharedSignal || AbortSignal.timeout(TIMEOUT_MS);
    const r = await fetch(url, {
      headers: { ...authHeaders(candidate?.auth, key), Accept: 'application/json' },
      signal,
      redirect: 'manual',
    });
    let body = null;
    try { body = JSON.parse(await readBody(r)); } catch { body = null; }
    return { status: r.status, body };
  };
}

function noteFor(reason, custom) {
  return custom ? customNote(reason, custom) : reasonNote(reason);
}

function quotaKeyFor(provider, custom) {
  if (provider?.quotaKey) return provider.quotaKey;
  if (custom && !sameHostURL(provider?.baseURL, provider?.quotaURL)) return '';
  return provider?.apiKey || '';
}

function epochsMatch(providerId, slotKey, reqProviderEpoch, reqSlotEpoch) {
  const curP = epochByProvider.get(providerId) || 0;
  const curS = slotEpochBySlot.get(slotKey) || 0;
  return curP === reqProviderEpoch && curS === reqSlotEpoch;
}

// GET /api/provider-quota[?force=1][&providerId=<id>]
router.get('/provider-quota', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const restricted = isTunnelRestrictedRead(req);

  // 公网受限态拒绝任意非空查询参数（统一门禁外二次兜底）
  if (restricted && hasAnyQueryParam(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，公网受限访问已拦截',
    });
  }

  // 查询参数严格形态校验（杜绝重复参数数组 / 控制字符）
  const q = req.query && typeof req.query === 'object' ? req.query : {};
  let force = false;
  if (Object.hasOwn(q, 'force')) {
    if (typeof q.force !== 'string') {
      return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'force 参数格式非法' });
    }
    force = q.force === '1' || q.force === 'true';
  }

  let requestedProviderId = null;
  if (Object.hasOwn(q, 'providerId')) {
    const raw = q.providerId;
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 128 || PROVIDER_ID_CTRL_RE.test(raw)) {
      return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'providerId 参数格式非法' });
    }
    requestedProviderId = raw.trim();
  }

  const allProviders = await readCustomProviders();
  let provider = null;
  if (requestedProviderId) {
    provider = allProviders.find((p) => p && p.id === requestedProviderId) || null;
    if (!provider) {
      return res.status(404).json({
        ok: false,
        code: 'PROVIDER_NOT_FOUND',
        error: '未找到指定 Provider 配置',
      });
    }
  } else {
    const activeId = await readActiveProviderId();
    provider = activeId ? (allProviders.find((p) => p && p.id === activeId) || null) : null;
  }

  if (!provider) {
    if (await isOfficial()) return res.json({ official: true });
    return res.json({
      ok: false,
      official: false,
      category: 'relay',
      reason: 'no-endpoint',
      note: '未找到当前 provider 的配置（额度查询只支持在 GUI 里管理的 provider）',
    });
  }

  const cls = classifyProviderQuota(provider);
  const head = {
    official: false,
    providerId: provider.id,
    providerName: provider.name || provider.id,
    category: cls.category,
    ...(cls.consoleUrl ? { consoleUrl: cls.consoleUrl } : {}),
    ...(cls.consoleLabel ? { consoleLabel: cls.consoleLabel } : {}),
  };

  // ② 类本机本地模型 & ③ 类官方控制台专属：零外网请求（本机与公网受限态均一致）
  if (cls.category === 'local') {
    return res.json({
      ...head,
      ok: false,
      reason: 'no-endpoint',
      note: '本机本地模型无在线余额概念',
    });
  }
  if (cls.category === 'console-only') {
    return res.json({
      ...head,
      ok: false,
      reason: 'no-endpoint',
      note: noEndpointNote(provider),
    });
  }

  const now = Date.now();
  const keyTag = keyTagOf(provider);
  const slotKey = slotKeyOf(provider);
  const cached = touchBounded(cacheBySlot, slotKey);
  const cacheHit = cached && cached.keyTag === keyTag ? cached : null;

  // 公网受限态（无参）需外联类别：有效缓存返缓存，冷未命中或过期零外联直接返 reason:'local-only'（不置 degraded）
  if (restricted) {
    if (cacheHit && now - cacheHit.at < CACHE_MS) {
      return res.json({ ...head, ...cacheHit.data });
    }
    return res.json({
      ...head,
      ok: false,
      reason: 'local-only',
      note: '公网受限模式仅读取已有余额缓存，不触发宿主机外联探测',
    });
  }

  const curProviderEpoch = epochByProvider.get(provider.id) || 0;
  let curSlotEpoch = slotEpochBySlot.get(slotKey) || 0;

  if (force) {
    // ① 同槽位已存在最新双代际的活跃强刷：直接合并复用不互杀
    const existingForce = forceInflightBySlot.get(slotKey);
    if (
      existingForce
      && existingForce.slotEpoch === curSlotEpoch
      && existingForce.providerEpoch === curProviderEpoch
    ) {
      const out = await existingForce.promise;
      if (out.data) return res.json(out.data);
      const note = out.note || noteFor(out.reason, customCandidateOf(provider));
      if (cacheHit) return res.json({ ...head, ...cacheHit.data, degraded: true, note });
      return res.json({ ...head, ok: false, reason: out.reason, note });
    }

    // ② 仅当上次强刷成功落缓存且在 2s 窗口内存在有效成功缓存时返 debounced: true
    const lastOkAt = lastForceSucceededAtBySlot.get(slotKey) || 0;
    if (cacheHit && lastOkAt > 0 && (now - lastOkAt) < FORCE_DEBOUNCE_MS) {
      return res.json({ ...head, ...cacheHit.data, debounced: true });
    }
  } else {
    // 普通请求：有效缓存直接返回
    if (cacheHit && now - cacheHit.at < CACHE_MS) {
      return res.json({ ...head, ...cacheHit.data });
    }
    // 活跃双代际匹配强刷在途时，冷读普通请求直接合并复用该 forceInflight
    const activeForce = forceInflightBySlot.get(slotKey);
    if (
      activeForce
      && activeForce.slotEpoch === curSlotEpoch
      && activeForce.providerEpoch === curProviderEpoch
    ) {
      const out = await activeForce.promise;
      if (out.data) return res.json(out.data);
      const note = out.note || noteFor(out.reason, customCandidateOf(provider));
      if (cacheHit) return res.json({ ...head, ...cacheHit.data, degraded: true, note });
      return res.json({ ...head, ok: false, reason: out.reason, note });
    }
    // 失败冷却中：直接回放并标 degraded
    const cd = touchBounded(cooldownBySlot, slotKey);
    if (cd && cd.keyTag === keyTag && now < cd.until) {
      if (cacheHit) return res.json({ ...head, ...cacheHit.data, degraded: true, note: cd.note });
      return res.json({ ...head, ok: false, degraded: true, reason: cd.reason || 'no-endpoint', note: cd.note });
    }
  }

  // 出站公网 SSRF 守卫（禁止指向回环、私网、链路本地与云元数据；本机本地模型已在上方 local 短路 0 请求）
  const custom = customCandidateOf(provider);
  if (custom) {
    try {
      await assertQuotaPublicURL(custom.urls[0], { allowLoopback: false });
    } catch {
      const note = customNote('blocked', custom);
      lastForceSucceededAtBySlot.delete(slotKey);
      setBounded(cooldownBySlot, slotKey, { keyTag, until: Date.now() + CACHE_MS, reason: 'blocked', note }, MAX_SLOT_ENTRIES);
      return res.json({ ...head, ok: false, reason: 'blocked', note });
    }
  } else {
    try {
      await assertPublicBaseURL(provider.baseURL, { allowLoopback: false });
    } catch {
      const note = reasonNote('blocked');
      lastForceSucceededAtBySlot.delete(slotKey);
      setBounded(cooldownBySlot, slotKey, { keyTag, until: Date.now() + CACHE_MS, reason: 'blocked', note }, MAX_SLOT_ENTRIES);
      return res.json({ ...head, ok: false, reason: 'blocked', note });
    }
  }

  const all = pickCandidates(provider);
  const hitVendor = touchBounded(endpointMemo, slotKey);
  const candidates = hitVendor
    ? [...all.filter((c) => c.vendor === hitVendor), ...all.filter((c) => c.vendor !== hitVendor)]
    : all;

  if (!candidates.length) {
    const note = noEndpointNote(provider);
    lastForceSucceededAtBySlot.delete(slotKey);
    setBounded(cooldownBySlot, slotKey, { keyTag, until: Date.now() + CACHE_MS, reason: 'no-endpoint', note }, MAX_SLOT_ENTRIES);
    return res.json({ ...head, ok: false, reason: 'no-endpoint', note });
  }

  // 发起或复用探测任务（共享单一 8s 总超时信号）
  let rec;
  if (force) {
    // ③ 新发起强刷：递增全局单调 slotEpoch 淘汰旧普通请求，并置空旧普通 inflight 槽
    curSlotEpoch = nextQuotaEpoch();
    setBounded(slotEpochBySlot, slotKey, curSlotEpoch, MAX_EPOCH_ENTRIES);
    inflightBySlot.delete(slotKey);
  } else {
    const existingNormal = inflightBySlot.get(slotKey);
    if (
      existingNormal
      && existingNormal.slotEpoch === curSlotEpoch
      && existingNormal.providerEpoch === curProviderEpoch
    ) {
      rec = existingNormal;
    }
  }

  if (!rec) {
    const reqProviderEpoch = curProviderEpoch;
    const reqSlotEpoch = curSlotEpoch;
    const isForceReq = force;
    const recordObj = {
      slotEpoch: reqSlotEpoch,
      providerEpoch: reqProviderEpoch,
      promise: null,
    };

    recordObj.promise = (async () => {
      // 整轮探测（含多跳回退）共享单一 8s 总超时信号
      const sharedSignal = AbortSignal.timeout(TIMEOUT_MS);
      const result = candidates.some((c) => c.vendor === 'codex')
        ? await probeCodexQuota(readCodexRateLimits, findCodexBin)
        : await probeQuota(candidates, makeFetcher({ provider, custom, signal: sharedSignal }));

      if (!result.ok) {
        const note = result.note || noteFor(result.reason, custom);
        if (epochsMatch(provider.id, slotKey, reqProviderEpoch, reqSlotEpoch)) {
          endpointMemo.delete(slotKey);
          // 强刷失败（即使下方回放 degraded 旧缓存）必须清除 lastForceSucceededAt 且绝不续期旧缓存 TTL
          if (isForceReq) lastForceSucceededAtBySlot.delete(slotKey);
          setBounded(cooldownBySlot, slotKey, { keyTag, until: Date.now() + CACHE_MS, reason: result.reason, note }, MAX_SLOT_ENTRIES);
        }
        return { reason: result.reason, note };
      }

      const thresholds = await readThresholds();
      const prevAlert = alertBySlot.get(slotKey) || false;
      const low = computeAlert(result, thresholds, prevAlert);
      const ts = Date.now();
      const data = {
        ...head,
        ok: true,
        kind: result.kind,
        currency: result.currency,
        items: result.items,
        low,
        fetchedAt: ts,
        ...(result.annotation ? { note: result.annotation } : {}),
      };

      // 回写前强校验双代际相等，防止旧在途或已删改配置脏写
      if (epochsMatch(provider.id, slotKey, reqProviderEpoch, reqSlotEpoch)) {
        setBounded(endpointMemo, slotKey, result.endpoint, MAX_SLOT_ENTRIES);
        setBounded(alertBySlot, slotKey, low, MAX_SLOT_ENTRIES);
        setBounded(cacheBySlot, slotKey, { at: ts, keyTag, data }, MAX_SLOT_ENTRIES);
        cooldownBySlot.delete(slotKey);
        if (isForceReq) {
          setBounded(lastForceSucceededAtBySlot, slotKey, ts, MAX_SLOT_ENTRIES);
        }
      }
      return { data };
    })();

    const targetMap = isForceReq ? forceInflightBySlot : inflightBySlot;
    targetMap.set(slotKey, recordObj);
    recordObj.promise
      .catch(() => {})
      .finally(() => {
        // 清理指针前强校验对象引用相等
        if (targetMap.get(slotKey) === recordObj) targetMap.delete(slotKey);
      });
    rec = recordObj;
  }

  const out = await rec.promise;
  if (out.data) return res.json(out.data);
  const note = out.note || noteFor(out.reason, custom);
  if (cacheHit) return res.json({ ...head, ...cacheHit.data, degraded: true, note });
  return res.json({ ...head, ok: false, reason: out.reason, note });
});

const CUSTOM_TEST_BLOCKED = '该地址指向内网或本机回环地址，已拒绝（SSRF 防护）。仅允许公网地址。';
const CUSTOM_TEST_KEY_ORIGIN = '地址与已保存的额度地址不同：已保存的密钥只用于已保存的地址，不会发往新地址。请填写额度查询密钥后测试。';

router.post('/custom-providers/quota-test', async (req, res) => {
  const cfg = checkQuotaConfig(req.body);
  if (cfg.error) return res.status(400).json({ ok: false, error: cfg.error });
  try {
    await assertQuotaPublicURL(cfg.url, { allowLoopback: false });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.kind === 'blocked' ? CUSTOM_TEST_BLOCKED : e.message });
  }
  const candidate = { vendor: 'custom', auth: cfg.auth, urls: [cfg.url], path: cfg.path, currency: cfg.currency };
  let apiKey = typeof req.body?.quotaKey === 'string' ? req.body.quotaKey.trim() : '';
  const id = typeof req.body?.id === 'string' ? req.body.id : '';
  if (!apiKey && id) {
    const p = (await readCustomProviders()).find((x) => x.id === id);
    const stored = p?.quotaKey || p?.apiKey || '';
    if (stored && !sameQuotaURL(cfg.url, p.quotaURL)) {
      return res.json({ ok: false, error: CUSTOM_TEST_KEY_ORIGIN });
    }
    apiKey = stored;
  }
  let r;
  try { r = await makeFetcher(apiKey)(cfg.url, candidate); }
  catch { return res.json({ ok: false, error: '请求失败（网络不可达或超时）。' }); }
  if (r.status === 401 || r.status === 403) {
    return res.json({ ok: false, error: `接口拒绝了当前密钥（HTTP ${r.status}）。可在上方填写额度查询密钥。`, httpStatus: r.status });
  }
  if (r.status !== 200) {
    return res.json({ ok: false, error: `请求失败（HTTP ${r.status}）。请检查地址与取值路径。`, httpStatus: r.status });
  }
  const parsed = parseQuota(candidate, [r.body]);
  if (!parsed) {
    const hints = cfg.path ? pathHintsFor(r.body) : [];
    return res.json({
      ok: false,
      error: cfg.path ? `响应里没有「${cfg.path}」这个路径。` : '响应不是可读的数字。',
      ...(hints.length ? { pathHints: hints } : {}),
    });
  }
  return res.json({ ok: true, value: parsed.items[0].value, currency: parsed.currency, path: cfg.path });
});

export default router;
