// r398 M3: 单工具全文按需展开纯内存 LRU 与 single-flight 管理器。
// 设计约束：
//   - 纯内存驻留（严禁写入 localStorage / sessionStorage / IndexedDB），随认证切域/登出全清；
//   - LRU 上限 128 条 / 16 MiB；单条序列化体积 > 4 MiB 时直出给当次调用方但不写入 LRU；
//   - 同键并发 single-flight 去重；需求字段不满足或 result 版本摘要推进时穿透重拉；
//   - 字段级条件合并（mergeHydratedToolCall）：绝不覆写工具新到达或已推进的 result。

export const TOOL_PAYLOAD_MAX_ENTRIES = 128;
export const TOOL_PAYLOAD_MAX_BYTES = 16 * 1024 * 1024;
export const TOOL_PAYLOAD_SINGLE_MAX_BYTES = 4 * 1024 * 1024;
// 与后端 server/utils/compact-history.js 保持严格同口径
export const COMPACT_INLINE_IMAGE_MAX_CHARS = 65536;

const textEncoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

let registeredUnauthorizedHandler = null;

/**
 * 注册 HTTP 401 未认证吊销处理回调（避免与 sessionStore.js 产生静态循环导入）。
 * 返回解绑函数，便于测试或卸载时清理。
 */
export function registerToolPayloadUnauthorizedHandler(fn) {
  if (typeof fn !== 'function') {
    registeredUnauthorizedHandler = null;
    return () => {};
  }
  registeredUnauthorizedHandler = fn;
  return () => {
    if (registeredUnauthorizedHandler === fn) {
      registeredUnauthorizedHandler = null;
    }
  };
}

export function utf8ByteLength(str) {
  if (typeof str !== 'string' || str.length === 0) return 0;
  if (textEncoder) return textEncoder.encode(str).byteLength;
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function estimateJsonBytes(value) {
  try {
    const s = JSON.stringify(value);
    return typeof s === 'string' ? utf8ByteLength(s) : 0;
  } catch {
    return 0;
  }
}

/**
 * 与后端 compactToolResult 保持严格同口径：仅当 result.images 内联 Base64 总字符 > 65536 时
 * 后端才会置 images=[] 并写入 _omittedImages = result.images.length；否则为 0。
 */
export function computeExpectedOmittedImages(result) {
  const imgs = Array.isArray(result?.images) ? result.images : [];
  if (imgs.length === 0) return 0;
  let totalChars = 0;
  for (const img of imgs) {
    if (img && typeof img.data === 'string') totalChars += img.data.length;
  }
  return totalChars > COMPACT_INLINE_IMAGE_MAX_CHARS ? imgs.length : 0;
}

export function buildToolPayloadKey(projectHash, sessionId, toolUseId) {
  return `${String(projectHash || '')}\0${String(sessionId || '')}\0${String(toolUseId || '')}`;
}

export function buildCacheEntryFromPayload(projectHash, sessionId, toolUseId, data) {
  const input = data?.input !== undefined ? data.input : {};
  const result = data?.result !== undefined ? data.result : null;
  const hasResult = result != null;
  const resultFullBytes = hasResult && typeof result.content === 'string'
    ? utf8ByteLength(result.content)
    : 0;
  const omittedImages = hasResult ? computeExpectedOmittedImages(result) : 0;
  const resultIsError = Boolean(hasResult && result.isError);
  const bytes = estimateJsonBytes({ input, result });
  return {
    key: buildToolPayloadKey(projectHash, sessionId, toolUseId),
    projectHash,
    sessionId,
    toolUseId,
    name: typeof data?.name === 'string' ? data.name : '',
    input,
    result,
    hasInput: true,
    hasResult,
    resultFullBytes,
    omittedImages,
    resultIsError,
    bytes,
  };
}

/**
 * 判断缓存中的 result 是否仍与当前快照中截断态 result 的摘要完全一致。
 */
export function isResultSnapshotCompatible(snapshotResult, cachedEntry) {
  if (!cachedEntry || cachedEntry.hasResult !== true) return false;
  if (!snapshotResult || typeof snapshotResult !== 'object') return false;
  if (snapshotResult._truncated !== true) return false;
  const snapFullBytes = typeof snapshotResult._fullBytes === 'number' ? snapshotResult._fullBytes : null;
  const snapOmitted = Number.isFinite(snapshotResult._omittedImages) ? snapshotResult._omittedImages : 0;
  const snapIsError = Boolean(snapshotResult.isError);
  if (snapFullBytes !== null && snapFullBytes !== cachedEntry.resultFullBytes) return false;
  if (snapOmitted !== cachedEntry.omittedImages) return false;
  if (snapIsError !== cachedEntry.resultIsError) return false;
  return true;
}

/**
 * 检测工具快照上的 result 相对已缓存条目是否已推进/变更（无→有、字节数/省略图数/错误态变化）。
 */
export function detectResultStale(snapshotResult, cachedEntry) {
  if (!cachedEntry) return false;
  // 1. 缓存曾拉取于工具运行中（无 result），新快照已出现 result
  if (!cachedEntry.hasResult) {
    return snapshotResult != null;
  }
  // 2. 新快照仍为截断态，核对 _fullBytes / _omittedImages / isError
  if (snapshotResult && snapshotResult._truncated === true) {
    return !isResultSnapshotCompatible(snapshotResult, cachedEntry);
  }
  // 3. 新快照已变为未截断 result（或实时更新），比对实际摘要
  if (snapshotResult && typeof snapshotResult === 'object') {
    const snapBytes = typeof snapshotResult.content === 'string' ? utf8ByteLength(snapshotResult.content) : 0;
    const snapOmitted = computeExpectedOmittedImages(snapshotResult);
    const snapIsError = Boolean(snapshotResult.isError);
    return (
      snapBytes !== cachedEntry.resultFullBytes
      || snapOmitted !== cachedEntry.omittedImages
      || snapIsError !== cachedEntry.resultIsError
    );
  }
  return false;
}

/**
 * 严格字段级条件合并：
 * - 仅当当前快照 _inputTruncated === true 且缓存有完整 input 时合入 input 并清除 _inputTruncated；
 * - 仅当当前快照 result._truncated === true 且缓存 result 摘要完全匹配时合入 result 并清除 result._truncated；
 * - 新快照 result 已推进时绝不覆写，标记 staleResult: true 供调用方作废旧缓存并穿透重拉；
 * - 无需合并时原样返回入参 toolCall 引用，避免无效重渲。
 */
export function mergeHydratedToolCall(toolCall, cachedEntry) {
  if (!toolCall || typeof toolCall !== 'object' || !cachedEntry) {
    return { toolCall, staleResult: false, hydrated: false };
  }

  const staleResult = detectResultStale(toolCall.result, cachedEntry);
  const needInputMerge = toolCall._inputTruncated === true && cachedEntry.hasInput === true;
  const needResultMerge = Boolean(
    toolCall.result
    && toolCall.result._truncated === true
    && !staleResult
    && isResultSnapshotCompatible(toolCall.result, cachedEntry),
  );

  if (!needInputMerge && !needResultMerge) {
    return { toolCall, staleResult, hydrated: false };
  }

  const next = { ...toolCall };
  if (needInputMerge) {
    next.input = cachedEntry.input;
    delete next._inputTruncated;
    delete next._inputFullChars;
    delete next._inputFullBytes;
  }
  if (needResultMerge) {
    const mergedRes = { ...toolCall.result, ...cachedEntry.result };
    delete mergedRes._truncated;
    delete mergedRes._fullChars;
    delete mergedRes._fullBytes;
    delete mergedRes._omittedImages;
    next.result = mergedRes;
  }
  if (next._inputTruncated !== true && next.result?._truncated !== true) {
    delete next._truncated;
  }
  return { toolCall: next, staleResult, hydrated: true };
}

export function createToolPayloadStore({
  maxEntries = TOOL_PAYLOAD_MAX_ENTRIES,
  maxBytes = TOOL_PAYLOAD_MAX_BYTES,
  singleMaxBytes = TOOL_PAYLOAD_SINGLE_MAX_BYTES,
  onUnauthorized = null,
} = {}) {
  const lru = new Map(); // key -> entry
  const inFlight = new Map(); // key -> { promise, epoch, keyVersion, controller }
  const keyVersions = new Map(); // key -> monotonic integer version
  const listeners = new Set();
  let totalBytes = 0;
  let scopeEpoch = 0;

  const abortInFlightEntry = (entry) => {
    if (!entry?.controller) return;
    try { entry.controller.abort(); } catch {}
  };

  const notifyUnauthorized = (res) => {
    const handler = typeof onUnauthorized === 'function' ? onUnauthorized : registeredUnauthorizedHandler;
    if (typeof handler === 'function') {
      try { handler(res); } catch {}
    }
  };

  const getKeyVersion = (key) => keyVersions.get(key) || 0;
  const bumpKeyVersion = (key) => {
    const next = getKeyVersion(key) + 1;
    keyVersions.set(key, next);
    return next;
  };

  const notify = () => {
    for (const fn of [...listeners]) {
      try { fn(); } catch {}
    }
  };

  const evictIfNeeded = () => {
    while (
      lru.size > maxEntries
      || (totalBytes > maxBytes && lru.size > 0)
    ) {
      const oldestKey = lru.keys().next().value;
      const oldest = lru.get(oldestKey);
      lru.delete(oldestKey);
      totalBytes = Math.max(0, totalBytes - (oldest?.bytes || 0));
    }
  };

  /** 纯只读查询（render 期绝不修改 Map 顺序）。 */
  const peek = (projectHash, sessionId, toolUseId) => {
    if (!projectHash || !sessionId || !toolUseId) return null;
    const key = buildToolPayloadKey(projectHash, sessionId, toolUseId);
    return lru.get(key) || null;
  };

  /** 显式刷新指定条目的 LRU 热度（仅在交互或 fetch 命中时调用）。 */
  const touch = (projectHash, sessionId, toolUseId) => {
    if (!projectHash || !sessionId || !toolUseId) return null;
    const key = buildToolPayloadKey(projectHash, sessionId, toolUseId);
    const hit = lru.get(key);
    if (!hit) return null;
    lru.delete(key);
    lru.set(key, hit);
    return hit;
  };

  const put = (projectHash, sessionId, toolUseId, entry) => {
    if (!entry) return { stored: false, bypassedLru: false };
    const key = buildToolPayloadKey(projectHash, sessionId, toolUseId);
    if (entry.bytes > singleMaxBytes) {
      // >4 MiB 旁路条目直出前必须清理同键旧 LRU 条目，防止旧降级条目永久遮蔽触发无限重拉循环
      const existing = lru.get(key);
      if (existing) {
        totalBytes = Math.max(0, totalBytes - (existing.bytes || 0));
        lru.delete(key);
        notify();
      }
      return { stored: false, bypassedLru: true };
    }
    const existing = lru.get(key);
    if (existing) {
      totalBytes = Math.max(0, totalBytes - (existing.bytes || 0));
      lru.delete(key);
    }
    lru.set(key, entry);
    totalBytes += entry.bytes || 0;
    evictIfNeeded();
    notify();
    return { stored: true, bypassedLru: false };
  };

  const invalidate = (projectHash, sessionId, toolUseId) => {
    if (!projectHash || !sessionId || !toolUseId) return false;
    const key = buildToolPayloadKey(projectHash, sessionId, toolUseId);
    bumpKeyVersion(key);
    const pending = inFlight.get(key);
    inFlight.delete(key);
    abortInFlightEntry(pending);
    const existing = lru.get(key);
    if (!existing) return false;
    totalBytes = Math.max(0, totalBytes - (existing.bytes || 0));
    lru.delete(key);
    notify();
    return true;
  };

  const invalidateResult = (projectHash, sessionId, toolUseId) => {
    if (!projectHash || !sessionId || !toolUseId) return false;
    const key = buildToolPayloadKey(projectHash, sessionId, toolUseId);
    const nextKeyVer = bumpKeyVersion(key);
    const pending = inFlight.get(key);
    inFlight.delete(key);
    abortInFlightEntry(pending);
    const existing = lru.get(key);
    if (!existing || !existing.hasResult) return false;
    totalBytes = Math.max(0, totalBytes - (existing.bytes || 0));
    lru.delete(key);
    if (existing.hasInput) {
      const nextBytes = estimateJsonBytes({ input: existing.input, result: null });
      const downgraded = {
        ...existing,
        result: null,
        hasResult: false,
        resultFullBytes: 0,
        omittedImages: 0,
        resultIsError: false,
        bytes: nextBytes,
        scopeEpoch,
        keyVersion: nextKeyVer,
      };
      if (nextBytes <= singleMaxBytes) {
        lru.set(key, downgraded);
        totalBytes += nextBytes;
        evictIfNeeded();
      }
    }
    notify();
    return true;
  };

  const clear = () => {
    scopeEpoch += 1;
    keyVersions.clear();
    lru.clear();
    const pendingEntries = Array.from(inFlight.values());
    inFlight.clear();
    for (const entry of pendingEntries) abortInFlightEntry(entry);
    totalBytes = 0;
    notify();
  };

  const fetchPayload = async (
    projectHash,
    sessionId,
    toolUseId,
    {
      needInput = false,
      needResult = false,
      expectedResult = null,
      forceRefresh = false,
      fetchImpl = (...args) => globalThis.fetch(...args),
    } = {},
  ) => {
    if (!projectHash || !sessionId || !toolUseId) {
      return { ok: false, status: 400, error: '缺少会话或工具标识，无法加载完整内容' };
    }
    const key = buildToolPayloadKey(projectHash, sessionId, toolUseId);

    if (!forceRefresh) {
      const hit = peek(projectHash, sessionId, toolUseId);
      if (hit) {
        const inputOk = !needInput || hit.hasInput === true;
        const resultOk = !needResult
          || (hit.hasResult === true && (expectedResult == null || !detectResultStale(expectedResult, hit)));
        if (inputOk && resultOk) {
          touch(projectHash, sessionId, toolUseId);
          return { ok: true, entry: hit, fromCache: true, bypassedLru: false };
        }
      }
      const pending = inFlight.get(key);
      if (pending && pending.epoch === scopeEpoch && pending.keyVersion === getKeyVersion(key)) {
        return pending.promise;
      }
    }

    const prevInFlight = inFlight.get(key);
    if (prevInFlight) {
      inFlight.delete(key);
      abortInFlightEntry(prevInFlight);
    }

    const reqEpoch = scopeEpoch;
    const reqKeyVersion = forceRefresh ? bumpKeyVersion(key) : getKeyVersion(key);
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-payload/${encodeURIComponent(toolUseId)}?projectHash=${encodeURIComponent(projectHash)}`;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const fetchOpts = controller
      ? { signal: controller.signal, cache: 'no-store' }
      : { cache: 'no-store' };
    const flightEntry = { promise: null, epoch: reqEpoch, keyVersion: reqKeyVersion, controller };
    inFlight.set(key, flightEntry);

    const run = (async () => {
      try {
        const res = await fetchImpl(url, fetchOpts);
        if (controller?.signal?.aborted || reqEpoch !== scopeEpoch || getKeyVersion(key) !== reqKeyVersion) {
          return { ok: false, aborted: true };
        }
        const status = Number(res?.status) || 0;
        if (status === 401) {
          notifyUnauthorized(res);
        }
        if (!res || !res.ok) {
          let errMsg = `加载完整内容失败（HTTP ${status || '网络异常'}），请重试`;
          try {
            const body = await res.json();
            if (typeof body?.error === 'string' && body.error.trim()) errMsg = body.error.trim();
          } catch {}
          return { ok: false, status, error: errMsg };
        }
        let data = null;
        try {
          data = await res.json();
        } catch {
          if (controller?.signal?.aborted || reqEpoch !== scopeEpoch || getKeyVersion(key) !== reqKeyVersion) {
            return { ok: false, aborted: true };
          }
          return { ok: false, status: 200, error: '完整内容响应解析失败，请重试' };
        }
        if (controller?.signal?.aborted || reqEpoch !== scopeEpoch || getKeyVersion(key) !== reqKeyVersion) {
          return { ok: false, aborted: true };
        }
        if (!data || data.ok !== true) {
          return { ok: false, status: 200, error: data?.error || '加载完整内容失败，请重试' };
        }
        const entry = {
          ...buildCacheEntryFromPayload(projectHash, sessionId, toolUseId, data),
          scopeEpoch: reqEpoch,
          keyVersion: reqKeyVersion,
        };
        const { bypassedLru } = put(projectHash, sessionId, toolUseId, entry);
        return { ok: true, entry, fromCache: false, bypassedLru };
      } catch (err) {
        if (
          controller?.signal?.aborted
          || err?.name === 'AbortError'
          || reqEpoch !== scopeEpoch
          || getKeyVersion(key) !== reqKeyVersion
        ) {
          return { ok: false, aborted: true };
        }
        return { ok: false, status: 0, error: '网络请求失败，请点击重试' };
      }
    })().finally(() => {
      const cur = inFlight.get(key);
      if (cur === flightEntry) {
        inFlight.delete(key);
      }
    });

    flightEntry.promise = run;
    return run;
  };

  const subscribe = (fn) => {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  };

  const getScopeEpoch = () => scopeEpoch;

  const getStats = () => ({
    entries: lru.size,
    bytes: totalBytes,
    inFlight: inFlight.size,
    scopeEpoch,
  });

  return {
    peek,
    touch,
    put,
    invalidate,
    invalidateResult,
    clear,
    fetch: fetchPayload,
    subscribe,
    getScopeEpoch,
    getStats,
  };
}

export const toolPayloadStore = createToolPayloadStore();

export function getToolPayloadScopeEpoch() {
  return toolPayloadStore.getScopeEpoch();
}

export function clearToolPayloadStore() {
  toolPayloadStore.clear();
}
