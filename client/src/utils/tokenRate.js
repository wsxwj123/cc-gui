/**
 * 消息输出速率（token/s）计算、纯解码指标解析、悬停格式化与短期内存缓存。
 *
 * 口径约定：
 * - 仅当 outputTokens > 0 且有效耗时 >= 50ms 且均为有限数时返回有效速率，杜绝 NaN / Infinity；
 * - 优先采信服务端权威 turnMetrics（实时流与历史读盘同源 9 字段，剥离 TTFT / 工具 / 审批与缓冲突吐）；
 * - 无 turnMetrics 时：回合自带 durationMs 优先按磁盘回合自身 usage.output_tokens / durationMs 计算，
 *   无输出 token 或耗时不足 50ms 返回 null，绝不拿缓存顶替；缺 durationMs 时才回退 tokensPerSec 与短期缓存。
 */

const MAX_CACHE = 240;
const MAX_METRICS_CACHE = 200;
const rateCache = new Map();
const metricsCache = new Map();

export const MIN_VALID_DURATION_MS = 50;
export const BUFFERED_TAIL_MAX_STREAM_MS = 1500;
export const BUFFERED_TAIL_MAX_RATIO = 0.06;
export const BUFFERED_TAIL_MIN_OUTPUT_TOKENS = 500;

/**
 * 有效内容 delta 判定（与服务端 server/services/turn-metrics.js 同源）。
 */
export function isContentDeltaEvent(ev) {
  if (!ev || ev.type !== 'content_block_delta' || !ev.delta) return false;
  const d = ev.delta;
  if (d.type === 'text_delta') return typeof d.text === 'string' && d.text.length > 0;
  if (d.type === 'thinking_delta') return typeof d.thinking === 'string' && d.thinking.length > 0;
  if (d.type === 'input_json_delta') return typeof d.partial_json === 'string' && d.partial_json.length > 0;
  return false;
}

/**
 * 假流式/缓冲突吐判定（与服务端 server/services/turn-metrics.js 同口径）。
 */
export function isBufferedTailFlush(outputTokens, streamingMs, durationMs) {
  return Boolean(
    Number.isFinite(durationMs) && durationMs > 0 &&
    Number.isFinite(streamingMs) &&
    streamingMs < BUFFERED_TAIL_MAX_STREAM_MS &&
    (streamingMs / durationMs) < BUFFERED_TAIL_MAX_RATIO &&
    outputTokens >= BUFFERED_TAIL_MIN_OUTPUT_TOKENS
  );
}

export function computeTokenRate(outputTokens, durationMs) {
  const out = Number(outputTokens);
  const ms = Number(durationMs);
  if (!Number.isFinite(out) || out <= 0) return null;
  if (!Number.isFinite(ms) || ms < MIN_VALID_DURATION_MS) return null;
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

export function formatDurationShort(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 59950) return `${(n / 1000).toFixed(1)}s`;
  const totalSec = Math.round(n / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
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

function normalizeTurnMetrics(tm, message = null) {
  if (!tm || typeof tm !== 'object') return null;
  const tps = Number(tm.tps);
  if (!Number.isFinite(tps) || tps <= 0) return null;
  const mode = tm.mode === 'stream' ? 'stream' : (tm.mode === 'whole' ? 'whole' : 'turn');
  const ttftRaw = tm.ttftMs;
  const ttftMs = (ttftRaw != null && Number.isFinite(Number(ttftRaw)) && Number(ttftRaw) >= 0)
    ? Math.round(Number(ttftRaw))
    : null;
  const streamRaw = tm.streamingMs;
  const streamingMs = (streamRaw != null && Number.isFinite(Number(streamRaw)) && Number(streamRaw) > 0)
    ? Math.round(Number(streamRaw))
    : null;
  const apiDurRaw = tm.apiDurationMs;
  const apiDurationMs = (apiDurRaw != null && Number.isFinite(Number(apiDurRaw)) && Number(apiDurRaw) > 0)
    ? Math.round(Number(apiDurRaw))
    : null;
  const turnDurRaw = tm.turnDurationMs;
  const msgDur = (message && Number.isFinite(message.durationMs) && message.durationMs > 0)
    ? Math.round(message.durationMs)
    : null;
  const turnDurationMs = (turnDurRaw != null && Number.isFinite(Number(turnDurRaw)) && Number(turnDurRaw) > 0)
    ? Math.round(Number(turnDurRaw))
    : msgDur;
  const outRaw = Number(tm.outputTokens);
  const outputTokens = Number.isFinite(outRaw) && outRaw > 0
    ? outRaw
    : (Number(message?.usage?.output_tokens) || 0);
  const stepRaw = Number(tm.stepCount);
  const stepCount = Number.isFinite(stepRaw) && stepRaw > 0 ? Math.round(stepRaw) : 1;
  const bufRaw = Number(tm.bufferedCount);
  const bufferedCount = Number.isFinite(bufRaw) && bufRaw > 0 ? Math.round(bufRaw) : 0;
  return {
    tps,
    mode,
    ttftMs,
    streamingMs,
    apiDurationMs,
    turnDurationMs,
    outputTokens,
    stepCount,
    bufferedCount,
  };
}

export function rememberTurnMetrics(keys, turnMetrics) {
  const norm = normalizeTurnMetrics(turnMetrics);
  if (!norm) return;
  const list = Array.isArray(keys) ? keys : [keys];
  for (const raw of list) {
    if (!raw || typeof raw !== 'string') continue;
    if (metricsCache.has(raw)) metricsCache.delete(raw);
    metricsCache.set(raw, norm);
  }
  while (metricsCache.size > MAX_METRICS_CACHE) {
    const oldest = metricsCache.keys().next().value;
    if (oldest == null) break;
    metricsCache.delete(oldest);
  }
}

function lookupFromCache(map, message) {
  if (message.uuid && map.has(message.uuid)) return map.get(message.uuid);
  if (Array.isArray(message.srcUuids)) {
    for (const u of message.srcUuids) {
      if (u && map.has(u)) return map.get(u);
    }
  }
  if (Array.isArray(message.mergedUuids)) {
    for (const u of message.mergedUuids) {
      if (u && map.has(u)) return map.get(u);
    }
  }
  return null;
}

/**
 * 解析消息的结构化速率信息（权威 turnMetrics > 磁盘整轮 > tokensPerSec > 短期缓存）。
 * 无有效正 tps（含 durationMs > 0 但 output_tokens === 0 或耗时 < 50ms）统一返回 null。
 */
export function resolveTurnRateInfo(message) {
  if (!message) return null;
  if (message.turnMetrics) {
    const fromMetrics = normalizeTurnMetrics(message.turnMetrics, message);
    if (fromMetrics) return fromMetrics;
  }
  const hasDur = Number.isFinite(message.durationMs) && message.durationMs > 0;
  if (hasDur) {
    const fromDisk = computeTokenRate(message.usage?.output_tokens, message.durationMs);
    if (fromDisk) {
      return {
        tps: fromDisk,
        mode: 'turn',
        ttftMs: null,
        streamingMs: null,
        apiDurationMs: null,
        turnDurationMs: Math.round(message.durationMs),
        outputTokens: Number(message.usage?.output_tokens) || 0,
        stepCount: 0,
        bufferedCount: 0,
      };
    }
    if (Number.isFinite(message.tokensPerSec) && message.tokensPerSec > 0) {
      return {
        tps: message.tokensPerSec,
        mode: 'turn',
        ttftMs: null,
        streamingMs: null,
        apiDurationMs: null,
        turnDurationMs: Math.round(message.durationMs),
        outputTokens: Number(message.usage?.output_tokens) || 0,
        stepCount: 0,
        bufferedCount: 0,
      };
    }
    return null;
  }
  if (Number.isFinite(message.tokensPerSec) && message.tokensPerSec > 0) {
    return {
      tps: message.tokensPerSec,
      mode: 'turn',
      ttftMs: null,
      streamingMs: null,
      apiDurationMs: null,
      turnDurationMs: null,
      outputTokens: Number(message.usage?.output_tokens) || 0,
      stepCount: 0,
      bufferedCount: 0,
    };
  }
  const cachedMetrics = lookupFromCache(metricsCache, message);
  if (cachedMetrics) return normalizeTurnMetrics(cachedMetrics, message);
  const cachedRate = lookupFromCache(rateCache, message);
  if (Number.isFinite(cachedRate) && cachedRate > 0) {
    return {
      tps: cachedRate,
      mode: 'turn',
      ttftMs: null,
      streamingMs: null,
      apiDurationMs: null,
      turnDurationMs: null,
      outputTokens: Number(message.usage?.output_tokens) || 0,
      stepCount: 0,
      bufferedCount: 0,
    };
  }
  return null;
}

export function lookupTurnRate(message) {
  const info = resolveTurnRateInfo(message);
  return info ? info.tps : null;
}

/**
 * 格式化速率悬停明细（供速率徽章 title 与 usage-line 第 4 行共用）。
 * 无有效正 tps 时统一返回 null。
 */
export function formatRateTooltip(rateInfo) {
  if (!rateInfo || typeof rateInfo !== 'object') return null;
  const rateText = formatTokenRate(rateInfo.tps);
  if (!rateText) return null;
  const ttftText = (rateInfo.ttftMs != null && Number.isFinite(rateInfo.ttftMs) && rateInfo.ttftMs >= 0)
    ? formatDurationShort(rateInfo.ttftMs)
    : '—';
  const turnDurText = (rateInfo.turnDurationMs != null && Number.isFinite(rateInfo.turnDurationMs) && rateInfo.turnDurationMs > 0)
    ? formatDurationShort(rateInfo.turnDurationMs)
    : '—';
  if (rateInfo.mode === 'stream') {
    const multiNote = (rateInfo.stepCount > 1 && Number.isFinite(rateInfo.streamingMs) && rateInfo.streamingMs > 0)
      ? `（${rateInfo.stepCount} 次调用，纯解码 ${formatDurationShort(rateInfo.streamingMs)}）`
      : '';
    return `纯解码速率 ${rateText} · 首字延迟 ${ttftText} · 模式：流式解码${multiNote} · 整轮耗时 ${turnDurText}`;
  }
  if (rateInfo.mode === 'whole') {
    const bufferedNote = rateInfo.bufferedCount > 0 ? '（缓冲突吐已回落）' : '';
    return `输出速率 ${rateText} · 首字延迟 ${ttftText} · 模式：全请求${bufferedNote} · 整轮耗时 ${turnDurText}`;
  }
  return `平均输出速率 ${rateText} · 模式：全请求（历史整轮口径）· 整轮耗时 ${turnDurText}`;
}

export function formatUsageLineRateSuffix(rateInfo) {
  const tip = formatRateTooltip(rateInfo);
  return tip ? `\n${tip}` : '';
}

/** 仅供单元测试检查缓存上限与清理。 */
export function resetRateCachesForTest() {
  rateCache.clear();
  metricsCache.clear();
}

export function metricsCacheSizeForTest() {
  return metricsCache.size;
}
