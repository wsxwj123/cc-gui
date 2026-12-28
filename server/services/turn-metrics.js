// 服务端单步纯解码测速算法与每会话回合指标状态机（零外部依赖）。
// 核心目标：从单次主会话 API 调用中剥离 TTFT 首字延迟、工具执行耗时、人工审批时间
// 与假流式/缓冲突吐虚高，输出与读盘侧同源一致的 9 字段权威 turnMetrics。

import { claimProxyTiming } from '../utils/proxy-timing.js';

export const MIN_STREAM_MS = 500;
export const MIN_STREAM_OUTPUT_TOKENS = 20;
export const MIN_VALID_DURATION_MS = 50;
export const BUFFERED_TAIL_MAX_STREAM_MS = 1500;
export const BUFFERED_TAIL_MAX_RATIO = 0.06;
export const BUFFERED_TAIL_MIN_OUTPUT_TOKENS = 500;
export const MAX_TRACKER_STEPS = 500;

const MAX_RETRY_DELAY_CLAMP_MS = 60_000;
const MAX_PROXY_AGE_MS = 600_000;
const LATE_ASSISTANT_WINDOW_MS = 5_000;

function positiveNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function uniqueStrings(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item === 'string' && item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * 有效内容 delta 判定（前后端同源规则）：
 * 仅认可非空 text_delta / thinking_delta / input_json_delta，
 * 排除 signature_delta、citations_delta 及空字符串增量。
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
 * 假流式/缓冲突吐判定：
 * 总耗时显著、末段解码窗口 < 1500ms、占比 < 6% 且输出 >= 500 token。
 */
export function isBufferedTailFlush(outputTokens, streamingMs, durationMs) {
  return Boolean(
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 &&
    typeof streamingMs === 'number' && Number.isFinite(streamingMs) &&
    streamingMs >= 0 &&
    streamingMs < BUFFERED_TAIL_MAX_STREAM_MS &&
    (streamingMs / durationMs) < BUFFERED_TAIL_MAX_RATIO &&
    typeof outputTokens === 'number' && Number.isFinite(outputTokens) &&
    outputTokens >= BUFFERED_TAIL_MIN_OUTPUT_TOKENS
  );
}

/**
 * 单步速率判定。
 */
export function resolveStepSpeed({ outputTokens, ttftMs, streamingMs, durationMs, nonStreaming = false }) {
  const outTok = typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  const resolvedDurationMs = (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0)
    ? durationMs
    : (typeof ttftMs === 'number' && Number.isFinite(ttftMs) && ttftMs >= 0 &&
       typeof streamingMs === 'number' && Number.isFinite(streamingMs) && streamingMs > 0
      ? ttftMs + streamingMs
      : null);
  const bufferedTail = !nonStreaming && isBufferedTailFlush(outTok, streamingMs, resolvedDurationMs);
  const isStreamed = Boolean(
    !nonStreaming &&
    typeof streamingMs === 'number' && Number.isFinite(streamingMs) &&
    streamingMs >= MIN_STREAM_MS &&
    outTok >= MIN_STREAM_OUTPUT_TOKENS &&
    !bufferedTail
  );
  const tpsDurationMs = isStreamed ? streamingMs : resolvedDurationMs;
  const rawTps = outTok > 0 && typeof tpsDurationMs === 'number' && Number.isFinite(tpsDurationMs) && tpsDurationMs >= MIN_VALID_DURATION_MS
    ? Number((outTok * 1000 / tpsDurationMs).toFixed(1))
    : null;
  const tps = rawTps != null && rawTps > 0 ? rawTps : null;
  const mode = tps == null ? null : (isStreamed ? 'stream' : 'whole');
  return { durationMs: resolvedDurationMs, tpsDurationMs, tps, mode, isStreamed, bufferedTail };
}

function normalizeStepInput(step) {
  if (!step || typeof step !== 'object') return null;
  const outputTokens = step.outputTokens !== undefined ? step.outputTokens : step.out;
  const ttftMs = step.ttftMs !== undefined ? step.ttftMs : (step.ttft !== undefined ? step.ttft : null);
  const streamingMs = step.streamingMs !== undefined ? step.streamingMs : (step.stream !== undefined ? step.stream : null);
  const durationMs = step.durationMs !== undefined ? step.durationMs : (step.dur !== undefined ? step.dur : null);
  const nonStreaming = Boolean(step.nonStreaming !== undefined ? step.nonStreaming : step.nonStream);
  return {
    outputTokens: typeof outputTokens === 'number' && Number.isFinite(outputTokens) ? outputTokens : 0,
    ttftMs: typeof ttftMs === 'number' && Number.isFinite(ttftMs) ? ttftMs : null,
    streamingMs: typeof streamingMs === 'number' && Number.isFinite(streamingMs) ? streamingMs : null,
    durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : null,
    nonStreaming,
  };
}

/**
 * 单回合多步权威聚合（实时流与历史读盘共用同一纯函数）。
 * 仅输出 9 个契约字段：tps, mode, ttftMs, streamingMs, apiDurationMs,
 * turnDurationMs, outputTokens, stepCount, bufferedCount。
 */
export function aggregateTurnMetrics(steps, turnDurationMs = null) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const streamSteps = [];
  const wholeSteps = [];
  const allValid = [];

  for (const raw of steps) {
    const norm = normalizeStepInput(raw);
    if (!norm) continue;
    const res = resolveStepSpeed(norm);
    if (res.tps == null) continue;
    const item = {
      outputTokens: norm.outputTokens,
      ttftMs: norm.ttftMs,
      streamingMs: norm.streamingMs,
      durationMs: res.durationMs,
      mode: res.mode,
      bufferedTail: res.bufferedTail,
    };
    allValid.push(item);
    if (res.mode === 'stream') streamSteps.push(item);
    else wholeSteps.push(item);
  }

  if (allValid.length === 0) return null;

  let mode;
  let outputTokens;
  let streamingMs;
  let tps;

  if (streamSteps.length > 0) {
    mode = 'stream';
    outputTokens = streamSteps.reduce((sum, s) => sum + s.outputTokens, 0);
    const totalStreamMs = streamSteps.reduce((sum, s) => sum + s.streamingMs, 0);
    if (!(totalStreamMs >= MIN_VALID_DURATION_MS)) return null;
    streamingMs = Math.round(totalStreamMs);
    tps = Number((outputTokens * 1000 / totalStreamMs).toFixed(1));
  } else {
    mode = 'whole';
    outputTokens = wholeSteps.reduce((sum, s) => sum + s.outputTokens, 0);
    const wholeApiDur = wholeSteps.reduce((sum, s) => sum + s.durationMs, 0);
    if (!(wholeApiDur >= MIN_VALID_DURATION_MS)) return null;
    streamingMs = null;
    tps = Number((outputTokens * 1000 / wholeApiDur).toFixed(1));
  }

  if (!Number.isFinite(tps) || tps <= 0) return null;

  const genuineTtfts = [];
  const fallbackTtfts = [];
  let bufferedCount = 0;
  let apiDurSum = 0;

  for (const item of allValid) {
    if (Number.isFinite(item.durationMs) && item.durationMs > 0) apiDurSum += item.durationMs;
    if (item.bufferedTail) bufferedCount += 1;
    if (Number.isFinite(item.ttftMs) && item.ttftMs >= 0) {
      if (item.bufferedTail) fallbackTtfts.push(item.ttftMs);
      else genuineTtfts.push(item.ttftMs);
    }
  }

  const ttftPool = genuineTtfts.length > 0 ? genuineTtfts : fallbackTtfts;
  const ttftMs = ttftPool.length > 0 ? Math.round(ttftPool[0]) : null;
  const resolvedTurnDur = Number.isFinite(Number(turnDurationMs)) && Number(turnDurationMs) > 0
    ? Math.round(Number(turnDurationMs))
    : null;

  return {
    tps,
    mode,
    ttftMs,
    streamingMs,
    apiDurationMs: Math.round(apiDurSum),
    turnDurationMs: resolvedTurnDur,
    outputTokens,
    stepCount: streamSteps.length + wholeSteps.length,
    bufferedCount,
  };
}

/**
 * 每会话槽位上的回合纯解码测速状态机。
 */
export class TurnMetricsTracker {
  constructor({ now = () => Date.now(), claimProxy = claimProxyTiming } = {}) {
    this._now = now;
    this._claimProxy = claimProxy;
    this.turnStartedAt = 0;
    this.pendingRequestStartMs = null;
    this.activeStep = null;
    this.steps = [];
    this.turnDurationMs = 0;
    this.hasTurnDuration = false;
    this.sawResultInTurn = false;
    this.inCompact = false;
    this.isManualCompact = false;
  }

  startTurn(now = this._now(), { isCompact = false } = {}) {
    this.turnStartedAt = now;
    this.pendingRequestStartMs = now;
    this.activeStep = null;
    this.steps = [];
    this.turnDurationMs = 0;
    this.hasTurnDuration = false;
    this.sawResultInTurn = false;
    this.inCompact = Boolean(isCompact);
    this.isManualCompact = Boolean(isCompact);
  }

  _pushStep(step) {
    this.steps.push(step);
    if (this.steps.length > MAX_TRACKER_STEPS) {
      this.steps.splice(0, this.steps.length - MAX_TRACKER_STEPS);
    }
  }

  _resolveRequestStart(proxyEntry, now) {
    if (
      proxyEntry &&
      !proxyEntry.aborted &&
      Number.isFinite(proxyEntry.requestStartMs) &&
      (now - proxyEntry.requestStartMs) >= 0 &&
      (now - proxyEntry.requestStartMs) <= MAX_PROXY_AGE_MS
    ) {
      return proxyEntry.requestStartMs;
    }
    const fallback = this.pendingRequestStartMs != null
      ? this.pendingRequestStartMs
      : (this.turnStartedAt || now);
    if (!Number.isFinite(fallback) || fallback > now) return now;
    return fallback;
  }

  _finalizeActiveStep(endMs, { dropIfZeroOut = false } = {}) {
    const step = this.activeStep;
    this.activeStep = null;
    if (!step) return;
    if (dropIfZeroOut && !(step.outputTokens > 0)) return;

    const proxyEntry = (step.proxyEntry && !step.proxyEntry.aborted) ? step.proxyEntry : null;
    const requestStartMs = step.requestStartMs;
    let finishedMs = endMs;
    let ttftMs = null;
    let streamingMs = null;
    let durationMs = Math.max(0, endMs - requestStartMs);
    let nonStreaming = false;

    if (proxyEntry && (proxyEntry.bufferedReplay === true || proxyEntry.nonStreaming === true)) {
      nonStreaming = true;
      if (Number.isFinite(proxyEntry.finishedMs) && proxyEntry.finishedMs >= requestStartMs) {
        finishedMs = proxyEntry.finishedMs;
      }
      ttftMs = null;
      streamingMs = null;
      durationMs = Math.max(0, finishedMs - requestStartMs);
    } else if (
      proxyEntry &&
      (proxyEntry.source === 'openai-proxy' || proxyEntry.source === 'gemini-proxy') &&
      Number.isFinite(proxyEntry.firstContentMs) &&
      Number.isFinite(proxyEntry.finishedMs) &&
      proxyEntry.finishedMs > proxyEntry.firstContentMs &&
      proxyEntry.firstContentMs >= requestStartMs
    ) {
      finishedMs = proxyEntry.finishedMs;
      ttftMs = Math.max(0, proxyEntry.firstContentMs - requestStartMs);
      streamingMs = proxyEntry.finishedMs - proxyEntry.firstContentMs;
      durationMs = Math.max(0, proxyEntry.finishedMs - requestStartMs);
    } else {
      if (
        proxyEntry &&
        Number.isFinite(proxyEntry.finishedMs) &&
        proxyEntry.finishedMs >= requestStartMs &&
        (step.firstDeltaMs == null || proxyEntry.finishedMs > step.firstDeltaMs)
      ) {
        finishedMs = proxyEntry.finishedMs;
      }
      if (Number.isFinite(step.firstDeltaMs)) {
        ttftMs = Math.max(0, step.firstDeltaMs - requestStartMs);
        streamingMs = Math.max(0, finishedMs - step.firstDeltaMs);
      } else {
        ttftMs = null;
        streamingMs = null;
      }
      durationMs = Math.max(0, finishedMs - requestStartMs);
    }

    this._pushStep({
      msgId: step.msgId,
      uuids: uniqueStrings(step.uuids),
      at: finishedMs,
      requestStartMs,
      finishedMs,
      outputTokens: step.outputTokens,
      ttftMs,
      streamingMs,
      durationMs,
      fromStream: true,
      nonStreaming,
      hasProxyFinished: Boolean(proxyEntry && Number.isFinite(proxyEntry.finishedMs)),
    });
  }

  onQueueLifecycle(m, kind, now = this._now()) {
    if (!m || m.type !== 'command_lifecycle' || m.state !== 'started') return;
    if (kind === 'turn') {
      if (this.sawResultInTurn || !this.activeStep) {
        this.startTurn(now, { isCompact: false });
      }
    } else if (kind === 'absorbed') {
      if (!this.activeStep && this.pendingRequestStartMs == null) {
        this.pendingRequestStartMs = now;
      }
    }
  }

  onMessage(m, { now = this._now(), queueKind = null } = {}) {
    if (!m || typeof m !== 'object') return;
    // 入口第一行隔离：子代理消息与 sidechain 绝不参与主会话测速
    if (m.parent_tool_use_id || m.isSidechain === true) return;

    if (m.type === 'command_lifecycle') {
      if (m.state === 'started' && queueKind) this.onQueueLifecycle(m, queueKind, now);
      return;
    }

    if (m.type === 'system') {
      if (m.subtype === 'init') {
        if (!this.turnStartedAt) this.turnStartedAt = now;
        if (!this.activeStep && this.steps.length === 0) {
          this.pendingRequestStartMs = now;
        }
        return;
      }
      if (m.subtype === 'status') {
        if (m.status === 'compacting') {
          this.inCompact = true;
          this.activeStep = null;
        } else if (this.inCompact) {
          this.inCompact = false;
          this.pendingRequestStartMs = now;
        }
        return;
      }
      if (m.subtype === 'compact_boundary') {
        this.inCompact = false;
        const trigger = m.compact_metadata?.trigger ?? m.compactMetadata?.trigger;
        if (trigger === 'manual') {
          this.isManualCompact = true;
        } else {
          this.pendingRequestStartMs = now;
        }
        return;
      }
      if (m.subtype === 'api_retry') {
        this.activeStep = null;
        const rawDelay = Number(m.retry_delay_ms);
        const clamped = Number.isFinite(rawDelay) && rawDelay > 0
          ? Math.min(rawDelay, MAX_RETRY_DELAY_CLAMP_MS)
          : 0;
        this.pendingRequestStartMs = now + clamped;
        return;
      }
      return;
    }

    if (m.type === 'user') {
      if (!this.inCompact && Array.isArray(m.message?.content)) {
        if (m.message.content.some((b) => b && b.type === 'tool_result')) {
          this.pendingRequestStartMs = now;
        }
      }
      return;
    }

    if (m.type === 'stream_event') {
      if (this.inCompact) return;
      const ev = m.event;
      if (!ev || typeof ev !== 'object') return;

      if (ev.type === 'message_start') {
        const model = ev.message?.model || '';
        if (/^</.test(model)) return;
        if (this.activeStep) {
          this._finalizeActiveStep(this.activeStep.lastContentEventMs || now, { dropIfZeroOut: true });
        }
        const msgId = (typeof ev.message?.id === 'string' && ev.message.id) ? ev.message.id : null;
        const proxyEntry = msgId ? this._claimProxy(msgId, now) : null;
        const requestStartMs = this._resolveRequestStart(proxyEntry, now);
        const outTok = positiveNumber(ev.message?.usage?.output_tokens);
        this.activeStep = {
          msgId,
          uuids: [],
          requestStartMs,
          firstDeltaMs: null,
          lastContentEventMs: null,
          outputTokens: outTok,
          proxyEntry,
          fromStream: true,
        };
        return;
      }

      if (ev.type === 'content_block_delta') {
        if (this.activeStep && isContentDeltaEvent(ev)) {
          if (this.activeStep.firstDeltaMs == null) this.activeStep.firstDeltaMs = now;
          this.activeStep.lastContentEventMs = now;
        }
        return;
      }

      if (ev.type === 'message_delta') {
        if (this.activeStep) {
          const outTok = positiveNumber(ev.usage?.output_tokens);
          if (outTok > this.activeStep.outputTokens) this.activeStep.outputTokens = outTok;
        }
        return;
      }

      if (ev.type === 'message_stop') {
        if (this.activeStep) {
          this._finalizeActiveStep(now, { dropIfZeroOut: false });
          this.pendingRequestStartMs = null;
        }
        return;
      }
      return;
    }

    if (m.type === 'assistant') {
      if (this.inCompact) return;
      const model = m.message?.model || '';
      if (/^</.test(model) || m.is_api_error_message === true) return;
      const msgId = (typeof m.message?.id === 'string' && m.message.id) ? m.message.id : null;
      const uuid = (typeof m.uuid === 'string' && m.uuid) ? m.uuid : null;
      const outTok = positiveNumber(m.message?.usage?.output_tokens);

      // 分支 A：命中活跃流式步
      if (this.activeStep && (!msgId || !this.activeStep.msgId || this.activeStep.msgId === msgId)) {
        if (uuid && !this.activeStep.uuids.includes(uuid)) this.activeStep.uuids.push(uuid);
        if (outTok > this.activeStep.outputTokens) this.activeStep.outputTokens = outTok;
        return;
      }

      const last = this.steps.length > 0 ? this.steps[this.steps.length - 1] : null;

      // 分支 B：回填刚结算的流式步（assistant 晚于 message_stop）
      if (
        !this.activeStep &&
        last &&
        last.fromStream === true &&
        ((msgId && last.msgId === msgId) || (!msgId && Number.isFinite(last.finishedMs) && now - last.finishedMs <= LATE_ASSISTANT_WINDOW_MS))
      ) {
        if (uuid && !last.uuids.includes(uuid)) last.uuids.push(uuid);
        if (outTok > last.outputTokens) last.outputTokens = outTok;
        return;
      }

      // 分支 C：无 stream_event 路径同 msgId 多块合并（尚未出现新步边界）
      if (
        !this.activeStep &&
        last &&
        last.fromStream === false &&
        this.pendingRequestStartMs == null &&
        msgId &&
        last.msgId === msgId
      ) {
        if (uuid && !last.uuids.includes(uuid)) last.uuids.push(uuid);
        if (outTok > last.outputTokens) last.outputTokens = outTok;
        if (!last.hasProxyFinished) {
          last.finishedMs = Math.max(last.finishedMs, now);
          last.durationMs = Math.max(0, last.finishedMs - last.requestStartMs);
          last.at = last.finishedMs;
        }
        return;
      }

      // 分支 D：无 stream_event 新步（若存在异 msgId 未结步则先兜底结算）
      if (this.activeStep) {
        this._finalizeActiveStep(this.activeStep.lastContentEventMs || now, { dropIfZeroOut: true });
      }
      const rawProxy = msgId ? this._claimProxy(msgId, now) : null;
      const proxyEntry = (rawProxy && !rawProxy.aborted) ? rawProxy : null;
      const requestStartMs = this._resolveRequestStart(proxyEntry, now);
      const hasProxyFinished = Boolean(
        proxyEntry && Number.isFinite(proxyEntry.finishedMs) && proxyEntry.finishedMs >= requestStartMs
      );
      const finishedMs = hasProxyFinished ? proxyEntry.finishedMs : now;
      const durationMs = Math.max(0, finishedMs - requestStartMs);
      this._pushStep({
        msgId,
        uuids: uuid ? [uuid] : [],
        at: finishedMs,
        requestStartMs,
        finishedMs,
        outputTokens: outTok,
        ttftMs: null,
        streamingMs: null,
        durationMs,
        fromStream: false,
        nonStreaming: true,
        hasProxyFinished,
      });
      this.pendingRequestStartMs = null;
    }
  }

  onResult(m, now = this._now()) {
    if (this.activeStep) {
      this._finalizeActiveStep(this.activeStep.lastContentEventMs || now, { dropIfZeroOut: true });
      this.pendingRequestStartMs = null;
    }
    this.sawResultInTurn = true;
    const segDur = Number(m?.duration_ms);
    if (Number.isFinite(segDur) && segDur > 0) {
      this.turnDurationMs += segDur;
      this.hasTurnDuration = true;
    }

    if (this.isManualCompact) return null;
    const validSteps = this.steps.filter((s) => resolveStepSpeed(s).tps != null);
    if (validSteps.length === 0) return null;

    const turnMetrics = aggregateTurnMetrics(
      validSteps,
      this.hasTurnDuration ? this.turnDurationMs : null,
    );
    if (!turnMetrics) return null;

    const assistantUuids = [];
    const seenUuid = new Set();
    const persistSteps = [];

    for (const s of validSteps) {
      const uuids = uniqueStrings(s.uuids);
      for (const u of uuids) {
        if (!seenUuid.has(u)) {
          seenUuid.add(u);
          assistantUuids.push(u);
        }
      }
      persistSteps.push({
        msgId: s.msgId || null,
        uuids,
        at: Number.isFinite(s.at) ? Math.round(s.at) : now,
        out: s.outputTokens,
        ttft: Number.isFinite(s.ttftMs) ? Math.round(s.ttftMs) : null,
        stream: Number.isFinite(s.streamingMs) ? Math.round(s.streamingMs) : null,
        dur: Number.isFinite(s.durationMs) ? Math.round(s.durationMs) : null,
        nonStream: Boolean(s.nonStreaming),
      });
    }

    return {
      turnMetrics,
      assistantUuids,
      steps: persistSteps,
    };
  }
}
