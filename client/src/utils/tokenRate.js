/**
 * 消息输出速率（token/s）计算、格式化与短期内存缓存。
 *
 * 口径约定：
 * - 仅当 outputTokens > 0 且 durationMs > 0 且均为有限数时返回有效速率，杜绝 NaN / Infinity；
 * - r251:回合自带 durationMs 时优先按磁盘回合自身 usage.output_tokens / durationMs 计算，
 *   无输出 token 就返回 null，绝不拿 rateCache 顶替；仅当缺少 durationMs 时才回退
 *   tokensPerSec 与 uuid / srcUuids / mergedUuids 短期缓存；历史老消息无耗时数据时返回 null 安全降级隐藏。
 */

const MAX_CACHE = 240;
const rateCache = new Map();

export function computeTokenRate(outputTokens, durationMs) {
  const out = Number(outputTokens);
  const ms = Number(durationMs);
  if (!Number.isFinite(out) || out <= 0) return null;
  if (!Number.isFinite(ms) || ms < 50) return null;
  const rate = out / (ms / 1000);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return rate;
}

export function formatTokenRate(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return null;
  const text = n >= 100 ? n.toFixed(0) : n.toFixed(1);
  return `${text} tok/s`;
}

export function rememberTurnRate(keys, rate) {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return;
  const list = Array.isArray(keys) ? keys : [keys];
  for (const raw of list) {
    if (!raw || typeof raw !== 'string') continue;
    if (rateCache.has(raw)) rateCache.delete(raw);
    rateCache.set(raw, n);
  }
  while (rateCache.size > MAX_CACHE) {
    const oldest = rateCache.keys().next().value;
    if (oldest == null) break;
    rateCache.delete(oldest);
  }
}

export function lookupTurnRate(message) {
  if (!message) return null;
  const hasDur = Number.isFinite(message.durationMs) && message.durationMs > 0;
  if (hasDur) {
    const fromDisk = computeTokenRate(message.usage?.output_tokens, message.durationMs);
    if (fromDisk) return fromDisk;
    if (Number.isFinite(message.tokensPerSec) && message.tokensPerSec > 0) return message.tokensPerSec;
    return null;
  }
  if (Number.isFinite(message.tokensPerSec) && message.tokensPerSec > 0) {
    return message.tokensPerSec;
  }
  if (message.uuid && rateCache.has(message.uuid)) {
    return rateCache.get(message.uuid);
  }
  if (Array.isArray(message.srcUuids)) {
    for (const u of message.srcUuids) {
      if (u && rateCache.has(u)) return rateCache.get(u);
    }
  }
  if (Array.isArray(message.mergedUuids)) {
    for (const u of message.mergedUuids) {
      if (u && rateCache.has(u)) return rateCache.get(u);
    }
  }
  return null;
}
