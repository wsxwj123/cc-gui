// r328: 同 Provider 多 API Key 轮换、故障摘除、403 池级熔断与脱敏纯模块。
// 约束：仅依赖 node:crypto，严禁引入任何项目内相对模块。
import { createHash } from 'node:crypto';

export const MAX_BACKUP_KEYS = 19;
export const MAX_POOL_KEYS = 20;
export const MAX_KEY_LEN = 4096;
export const MAX_LABEL_CODEPOINTS = 40;
export const KEY_POOL_STRATEGIES = new Set(['failover', 'round_robin']);
export const MASKED_PREFIXES = ['sk-', 'tp-', 'pk-', 'gsk_', 'AIza'];

const KEY_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const WHITESPACE_OR_CTRL_RE = /[\s\u0000-\u001f\u007f]/;
const LABEL_CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const MASK_SHAPE_RE = /^(?:sk-|tp-|pk-|gsk_|AIza)?\*{3}[A-Za-z0-9_-]{0,4}$/;

const RATE_LIMIT_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
const FORBIDDEN_BACKOFF_MS = [60_000, 300_000, 900_000];
const QUOTA_COOLING_MS = 1_800_000;
const FORBIDDEN_WINDOW_MS = 60_000;
const FORBIDDEN_BREAKER_MS = 60_000;
const FORBIDDEN_BREAKER_DISTINCT_KEYS = 2;

export function sha256Hex(value, len = 64) {
  const s = typeof value === 'string' ? value : '';
  if (!s) return '';
  return createHash('sha256').update(s).digest('hex').slice(0, len);
}

export function computePoolCredHash(keys) {
  const hashes = [];
  for (const k of Array.isArray(keys) ? keys : []) {
    if (typeof k === 'string' && k.length > 0) {
      hashes.push(sha256Hex(k, 64));
    }
  }
  if (hashes.length === 0) return '';
  hashes.sort();
  return sha256Hex(hashes.join('|'), 16);
}

export function maskApiKey(key) {
  if (typeof key !== 'string' || key.length === 0) return '';
  if (key.length < 12) return '***';
  for (const p of MASKED_PREFIXES) {
    if (key.startsWith(p) && key.length >= p.length + 12) {
      return `${p}***${key.slice(-4)}`;
    }
  }
  return `***${key.slice(-4)}`;
}

export function isMaskedApiKey(key) {
  if (typeof key !== 'string') return false;
  if (key.includes('***') && key.length <= 16) return true;
  return MASK_SHAPE_RE.test(key);
}

export function cleanPoolKey(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: 'API Key 必须是字符串' };
  let s = raw.trim();
  if (/^Bearer\s+/i.test(s)) {
    s = s.replace(/^Bearer\s+/i, '').trim();
  }
  if (!s) return { ok: true, value: '' };
  if (WHITESPACE_OR_CTRL_RE.test(s)) {
    return { ok: false, error: 'API Key 不得包含空白或控制字符' };
  }
  if (s.length > MAX_KEY_LEN) {
    return { ok: false, error: `API Key 过长（上限 ${MAX_KEY_LEN} 字符）` };
  }
  if (isMaskedApiKey(s)) {
    return { ok: false, error: '疑似提交了脱敏掩码串，请填写完整 API Key' };
  }
  return { ok: true, value: s };
}

export function cleanKeyLabel(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: '备注必须是字符串' };
  const cleaned = raw.replace(LABEL_CTRL_RE, '').trim();
  const len = [...cleaned].length;
  if (len > MAX_LABEL_CODEPOINTS) {
    return { ok: false, error: `备注过长（上限 ${MAX_LABEL_CODEPOINTS} 字符）` };
  }
  return { ok: true, value: cleaned };
}

export function isValidKeySlotId(id) {
  return typeof id === 'string' && id !== 'primary' && KEY_ID_RE.test(id);
}

export function normalizeEndpointOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let u;
  try { u = new URL(rawUrl.trim()); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const protocol = u.protocol.toLowerCase();
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = u.port || (protocol === 'https:' ? '443' : '80');
  const displayHost = host.includes(':') ? `[${host}]` : host;
  return {
    protocol,
    host,
    port,
    origin: `${protocol}//${displayHost}:${port}`,
  };
}

function makeSlot({ id, label = '', isPrimary = false, enabled = true, key = '', epoch = 0 }) {
  const cleanK = typeof key === 'string' ? key : '';
  return {
    id,
    label,
    isPrimary: Boolean(isPrimary),
    enabled: Boolean(enabled),
    key: cleanK,
    keyHash: cleanK ? sha256Hex(cleanK, 64) : '',
    status: !enabled ? 'disabled' : 'active',
    cooldownUntil: 0,
    lastErrorCategory: null,
    consecutiveFailures: 0,
    epoch,
  };
}

function buildSlots(primaryKey, apiKeys) {
  const slots = [];
  if (typeof primaryKey === 'string' && primaryKey.length > 0) {
    slots.push(makeSlot({ id: 'primary', label: '主密钥', isPrimary: true, enabled: true, key: primaryKey }));
  }
  if (Array.isArray(apiKeys)) {
    for (const item of apiKeys) {
      if (!item || typeof item !== 'object') continue;
      if (!isValidKeySlotId(item.id)) continue;
      const enabled = item.enabled !== false;
      const key = typeof item.key === 'string' ? item.key : '';
      slots.push(makeSlot({
        id: item.id,
        label: typeof item.label === 'string' ? item.label : '',
        isPrimary: false,
        enabled,
        key,
      }));
    }
  }
  return slots;
}

export class ApiKeyPool {
  constructor({ primaryKey = '', apiKeys = [], strategy = 'failover' } = {}) {
    this.strategy = KEY_POOL_STRATEGIES.has(strategy) ? strategy : 'failover';
    this.slots = buildSlots(primaryKey, apiKeys);
    this.cursor = 0;
    this.forbiddenEvents = [];
    this.forbiddenBreakerUntil = 0;
  }

  getAllSecrets() {
    const out = [];
    for (const s of this.slots) {
      if (s.key) out.push(s.key);
    }
    return out;
  }

  getEnabledSlots() {
    return this.slots.filter((s) => s.enabled && s.key.length > 0);
  }

  getEnabledCount() {
    return this.getEnabledSlots().length;
  }

  getCredHash() {
    return computePoolCredHash(this.getEnabledSlots().map((s) => s.key));
  }

  isSingleKeyMode() {
    return this.getEnabledCount() <= 1;
  }

  _expireCooldowns(now) {
    for (const s of this.slots) {
      if (s.enabled && s.status === 'cooling' && s.cooldownUntil > 0 && now >= s.cooldownUntil) {
        s.status = 'active';
        s.cooldownUntil = 0;
      }
    }
    if (this.forbiddenBreakerUntil > 0 && now >= this.forbiddenBreakerUntil) {
      this.forbiddenBreakerUntil = 0;
      this.forbiddenEvents = [];
    }
    if (this.forbiddenEvents.length > 0) {
      const cutoff = now - FORBIDDEN_WINDOW_MS;
      this.forbiddenEvents = this.forbiddenEvents.filter((ev) => ev.at >= cutoff);
    }
  }

  isForbiddenBreakerOpen(now = Date.now()) {
    this._expireCooldowns(now);
    return this.forbiddenBreakerUntil > 0 && now < this.forbiddenBreakerUntil;
  }

  getSnapshot(now = Date.now()) {
    this._expireCooldowns(now);
    return this.slots.map((s) => ({
      id: s.id,
      label: s.label,
      isPrimary: s.isPrimary,
      enabled: s.enabled,
      hasKey: s.key.length > 0,
      mask: maskApiKey(s.key),
      status: !s.enabled ? 'disabled' : s.status,
      cooldownUntil: s.status === 'cooling' && s.cooldownUntil > now ? s.cooldownUntil : null,
      lastErrorCategory: s.lastErrorCategory,
    }));
  }

  pick({ excludeIds = null, now = Date.now() } = {}) {
    this._expireCooldowns(now);
    const enabledCount = this.getEnabledCount();
    if (enabledCount === 0) return null;

    // 单 Key 恒放行：零冷却拦截
    if (enabledCount === 1) {
      const only = this.slots.find((s) => s.enabled && s.key.length > 0);
      if (!only || (excludeIds && excludeIds.has(only.id))) return null;
      return {
        id: only.id,
        key: only.key,
        isPrimary: only.isPrimary,
        epoch: only.epoch,
        index: this.slots.indexOf(only),
      };
    }

    const n = this.slots.length;
    if (this.strategy === 'round_robin') {
      const start = ((this.cursor % n) + n) % n;
      for (let off = 0; off < n; off += 1) {
        const idx = (start + off) % n;
        const s = this.slots[idx];
        if (!s.enabled || !s.key || s.status !== 'active') continue;
        if (excludeIds && excludeIds.has(s.id)) continue;
        this.cursor = (idx + 1) % n;
        return { id: s.id, key: s.key, isPrimary: s.isPrimary, epoch: s.epoch, index: idx };
      }
      return null;
    }

    for (let idx = 0; idx < n; idx += 1) {
      const s = this.slots[idx];
      if (!s.enabled || !s.key || s.status !== 'active') continue;
      if (excludeIds && excludeIds.has(s.id)) continue;
      return { id: s.id, key: s.key, isPrimary: s.isPrimary, epoch: s.epoch, index: idx };
    }
    return null;
  }

  advanceCursorAfter(index) {
    if (this.strategy !== 'round_robin' || this.slots.length === 0) return;
    if (typeof index === 'number' && index >= 0) {
      this.cursor = (index + 1) % this.slots.length;
    }
  }

  getExhaustedResponse(now = Date.now()) {
    this._expireCooldowns(now);
    const enabled = this.getEnabledSlots();
    if (enabled.length <= 1) return null;

    const cooling = enabled.filter((s) => s.status === 'cooling' && s.cooldownUntil > now);
    if (cooling.length > 0) {
      let minUntil = cooling[0].cooldownUntil;
      for (const s of cooling) {
        if (s.cooldownUntil < minUntil) minUntil = s.cooldownUntil;
      }
      const allQuota = cooling.every((s) => s.lastErrorCategory === 'quota_exhausted');
      return {
        status: 429,
        category: allQuota ? 'quota_exhausted' : 'rate_limited',
        noRetry: allQuota,
        retryAfterSec: Math.max(1, Math.ceil((minUntil - now) / 1000)),
        message: allQuota
          ? '当前服务商全部可用密钥均处于额度耗尽冷却中，请更换或补充密钥后重试'
          : '当前服务商全部可用密钥均处于限流或故障冷却中，请稍后重试',
      };
    }

    const allInvalid = enabled.every((s) => s.status === 'invalid');
    if (allInvalid) {
      return {
        status: 401,
        category: 'auth_invalid',
        noRetry: true,
        retryAfterSec: null,
        message: '当前服务商全部启用密钥均已失效（HTTP 401），请更新密钥后重试',
      };
    }

    return null;
  }

  markSuccess(id, pickedEpoch) {
    if (this.isSingleKeyMode()) return false;
    const slot = this.slots.find((s) => s.id === id);
    if (!slot || !slot.enabled || !slot.key) return false;
    // epoch 代际防覆盖：仅当未在并发期间被更新为故障/重置/编辑时才允许复位 active
    if (typeof pickedEpoch === 'number' && slot.epoch !== pickedEpoch) return false;
    slot.status = 'active';
    slot.cooldownUntil = 0;
    slot.lastErrorCategory = null;
    slot.consecutiveFailures = 0;
    this.forbiddenEvents = [];
    this.forbiddenBreakerUntil = 0;
    return true;
  }

  markFailure(id, { category, keyStateHint, retryAfterMs = null, isAccountSuspended = false, now = Date.now() } = {}) {
    if (this.isSingleKeyMode()) return { breakerOpen: false };
    const slot = this.slots.find((s) => s.id === id);
    if (!slot || !slot.enabled || !slot.key) return { breakerOpen: this.isForbiddenBreakerOpen(now) };
    if (!keyStateHint) return { breakerOpen: this.isForbiddenBreakerOpen(now) };

    this._expireCooldowns(now);
    slot.epoch += 1;
    slot.lastErrorCategory = category || null;

    if (keyStateHint === 'invalid') {
      slot.status = 'invalid';
      slot.cooldownUntil = 0;
      slot.consecutiveFailures += 1;
      return { breakerOpen: this.isForbiddenBreakerOpen(now) };
    }

    if (keyStateHint === 'cooling_long') {
      slot.status = 'cooling';
      slot.consecutiveFailures += 1;
      slot.cooldownUntil = now + QUOTA_COOLING_MS;
      // account_suspended 属确定性封号，不计入通用 403 熔断
      return { breakerOpen: this.isForbiddenBreakerOpen(now) };
    }

    if (keyStateHint === 'cooling') {
      slot.status = 'cooling';
      const idx = Math.min(slot.consecutiveFailures, (category === 'auth_forbidden' ? FORBIDDEN_BACKOFF_MS : RATE_LIMIT_BACKOFF_MS).length - 1);
      slot.consecutiveFailures += 1;
      if (category === 'auth_forbidden' && !isAccountSuspended) {
        const waitMs = FORBIDDEN_BACKOFF_MS[idx];
        slot.cooldownUntil = now + waitMs;
        this.forbiddenEvents.push({ keyId: slot.id, at: now });
        const distinct = new Set(this.forbiddenEvents.map((e) => e.keyId));
        if (distinct.size >= FORBIDDEN_BREAKER_DISTINCT_KEYS) {
          this.forbiddenBreakerUntil = now + FORBIDDEN_BREAKER_MS;
        }
      } else {
        const waitMs = (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0)
          ? Math.min(600_000, Math.max(1_000, Math.floor(retryAfterMs)))
          : RATE_LIMIT_BACKOFF_MS[idx];
        slot.cooldownUntil = now + waitMs;
      }
    }

    return { breakerOpen: this.isForbiddenBreakerOpen(now) };
  }

  reset(keyId = null) {
    let changed = false;
    for (const s of this.slots) {
      if (keyId && s.id !== keyId) continue;
      if (!s.enabled || !s.key) continue;
      s.status = 'active';
      s.cooldownUntil = 0;
      s.lastErrorCategory = null;
      s.consecutiveFailures = 0;
      s.epoch += 1;
      changed = true;
    }
    if (!keyId) {
      this.forbiddenEvents = [];
      this.forbiddenBreakerUntil = 0;
    }
    return changed;
  }

  updateConfig({ primaryKey = '', apiKeys = [], strategy = 'failover' } = {}) {
    const prevById = new Map(this.slots.map((s) => [s.id, s]));
    const nextSlots = buildSlots(primaryKey, apiKeys);
    for (const s of nextSlots) {
      const old = prevById.get(s.id);
      if (old && old.enabled && s.enabled && old.keyHash && old.keyHash === s.keyHash) {
        s.status = old.status;
        s.cooldownUntil = old.cooldownUntil;
        s.lastErrorCategory = old.lastErrorCategory;
        s.consecutiveFailures = old.consecutiveFailures;
        s.epoch = old.epoch;
      } else if (old) {
        s.epoch = old.epoch + 1;
      }
    }
    this.slots = nextSlots;
    this.strategy = KEY_POOL_STRATEGIES.has(strategy) ? strategy : 'failover';
    if (this.slots.length > 0) {
      this.cursor = this.cursor % this.slots.length;
    } else {
      this.cursor = 0;
    }
  }
}
