// 纯内存前端 SWR 缓存（r353）。
// 设计约束：
//   - 仅驻留页面内存 Map，零 Web Storage / 磁盘持久化；
//   - maxEntries = 128 LRU，读命中删后重插刷新序，驱逐优先淘汰无在途请求的空闲条目；
//   - 初始化读 useStore.getState()，再通过 useStore.subscribe 仅在 scope 真正变化时切换隔离域；
//   - force: true 新发起递增 entry.epoch 并淘汰旧普通 inflight；同最新 epoch 并发 force 合并复用；
//   - 活跃 forceInflight 复用于冷读普通请求并跳过 stale 后台刷新；
//   - 每订阅者独立 Promise，signal 已 aborted 立即 reject 不计 refCount，refCount 归零且引用匹配才 abort() 摘槽，必清理事件监听。

import {
  useStore,
  deriveAuthScopeFromState,
  subscribeAuthScopeChange,
  dispatchAuthScopeChange,
} from '../stores/sessionStore.js';

export const DEFAULT_SWR_MAX_ENTRIES = 128;

function makeAbortError() {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

export function normalizeSwrScope(profile) {
  if (typeof profile !== 'string' || !profile.trim() || profile === 'lan-parity') {
    return 'local';
  }
  return profile.trim();
}

export const deriveScopeFromState = deriveAuthScopeFromState;

export function createSwrCache({
  maxEntries = DEFAULT_SWR_MAX_ENTRIES,
  now = Date.now,
  initialScope = 'local',
} = {}) {
  const cache = new Map();
  let currentScope = normalizeSwrScope(initialScope);
  let scopeEpoch = 0;

  function touch(key, entry) {
    if (cache.get(key) !== entry) return;
    cache.delete(key);
    cache.set(key, entry);
  }

  function evictIdle(excludeKey = null) {
    if (cache.size <= maxEntries) return;
    for (const [k, e] of cache) {
      if (cache.size <= maxEntries) break;
      if (k === excludeKey) continue;
      if (!e.inflight && !e.forceInflight) {
        cache.delete(k);
      }
    }
  }

  function ensureEntry(key) {
    let entry = cache.get(key);
    if (!entry) {
      entry = {
        key,
        value: undefined,
        hasValue: false,
        updatedAt: 0,
        epoch: 0,
        inflight: null,
        forceInflight: null,
      };
      cache.set(key, entry);
      evictIdle(key);
    } else {
      touch(key, entry);
    }
    return entry;
  }

  function startRecord(entry, fetcher, { isForce = false, isBackground = false, onBackgroundUpdate } = {}) {
    const controller = new AbortController();
    const rec = {
      isForce,
      isBackground,
      epoch: entry.epoch,
      scope: currentScope,
      scopeEpoch,
      controller,
      refCount: 0,
      promise: null,
    };

    const run = (async () => {
      try {
        const val = await fetcher({ signal: controller.signal, force: isForce });
        if (
          cache.get(entry.key) === entry
          && entry.epoch === rec.epoch
          && currentScope === rec.scope
          && scopeEpoch === rec.scopeEpoch
        ) {
          entry.value = val;
          entry.hasValue = true;
          entry.updatedAt = now();
          touch(entry.key, entry);
          if (isBackground && typeof onBackgroundUpdate === 'function') {
            try { onBackgroundUpdate(val); } catch {}
          }
        }
        return val;
      } finally {
        if (isForce) {
          if (entry.forceInflight === rec) entry.forceInflight = null;
        } else if (entry.inflight === rec) {
          entry.inflight = null;
        }
        evictIdle();
      }
    })();

    if (isBackground) {
      run.catch(() => {});
    }

    rec.promise = run;
    if (isForce) {
      entry.forceInflight = rec;
    } else {
      entry.inflight = rec;
    }
    return rec;
  }

  function subscribeRecord(entry, rec, signal) {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    rec.refCount += 1;

    return new Promise((resolve, reject) => {
      let settled = false;
      let onAbort = null;

      const cleanup = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
          onAbort = null;
        }
      };

      const releaseOnAbort = () => {
        rec.refCount = Math.max(0, rec.refCount - 1);
        if (rec.refCount === 0 && !rec.isBackground) {
          if (rec.isForce) {
            if (entry.forceInflight === rec) entry.forceInflight = null;
          } else if (entry.inflight === rec) {
            entry.inflight = null;
          }
          try { rec.controller.abort(); } catch {}
          evictIdle();
        }
      };

      if (signal) {
        onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          releaseOnAbort();
          reject(makeAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      rec.promise.then(
        (val) => {
          if (settled) return;
          settled = true;
          cleanup();
          rec.refCount = Math.max(0, rec.refCount - 1);
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          rec.refCount = Math.max(0, rec.refCount - 1);
          reject(err);
        },
      );
    });
  }

  function peek(key, { ttlMs = Infinity } = {}) {
    const entry = cache.get(key);
    if (!entry || !entry.hasValue) return null;
    touch(key, entry);
    const stale = Number.isFinite(ttlMs) ? (now() - entry.updatedAt) >= ttlMs : false;
    return { data: entry.value, updatedAt: entry.updatedAt, stale };
  }

  function setValue(key, value) {
    const entry = ensureEntry(key);
    entry.epoch += 1;
    entry.value = value;
    entry.hasValue = true;
    entry.updatedAt = now();
    touch(key, entry);
  }

  function fetchValue(key, fetcher, {
    ttlMs = 30_000,
    force = false,
    signal,
    onBackgroundUpdate,
  } = {}) {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    const entry = ensureEntry(key);

    if (force) {
      if (entry.forceInflight && entry.forceInflight.epoch === entry.epoch) {
        return subscribeRecord(entry, entry.forceInflight, signal);
      }
      entry.epoch += 1;
      entry.inflight = null;
      const rec = startRecord(entry, fetcher, { isForce: true });
      return subscribeRecord(entry, rec, signal);
    }

    if (entry.hasValue) {
      touch(key, entry);
      const isFresh = ttlMs > 0 && (now() - entry.updatedAt) < ttlMs;
      if (isFresh) {
        return Promise.resolve(entry.value);
      }
      // stale: 若已有活跃 forceInflight 直接跳过后台刷；无任何在途时发后台静默刷
      if (!entry.forceInflight && !entry.inflight) {
        startRecord(entry, fetcher, { isForce: false, isBackground: true, onBackgroundUpdate });
      }
      return Promise.resolve(entry.value);
    }

    // 冷未命中：活跃 forceInflight 优先复用给冷读普通请求
    if (entry.forceInflight && entry.forceInflight.epoch === entry.epoch) {
      return subscribeRecord(entry, entry.forceInflight, signal);
    }
    if (entry.inflight && entry.inflight.epoch === entry.epoch) {
      return subscribeRecord(entry, entry.inflight, signal);
    }
    const rec = startRecord(entry, fetcher, { isForce: false });
    return subscribeRecord(entry, rec, signal);
  }

  function invalidate(keyOrPrefix, { prefix = false } = {}) {
    if (keyOrPrefix === undefined) {
      for (const entry of cache.values()) {
        entry.epoch += 1;
        entry.hasValue = false;
        entry.value = undefined;
        entry.updatedAt = 0;
        entry.inflight = null;
        entry.forceInflight = null;
      }
      cache.clear();
      return;
    }
    if (!prefix) {
      const entry = cache.get(keyOrPrefix);
      if (entry) {
        entry.epoch += 1;
        entry.hasValue = false;
        entry.value = undefined;
        entry.updatedAt = 0;
        entry.inflight = null;
        entry.forceInflight = null;
        cache.delete(keyOrPrefix);
      }
      return;
    }
    for (const [k, entry] of [...cache.entries()]) {
      if (k === keyOrPrefix || k.startsWith(keyOrPrefix)) {
        entry.epoch += 1;
        entry.hasValue = false;
        entry.value = undefined;
        entry.updatedAt = 0;
        entry.inflight = null;
        entry.forceInflight = null;
        cache.delete(k);
      }
    }
  }

  function setScope(nextScope) {
    const normalized = normalizeSwrScope(nextScope);
    if (normalized === currentScope) return false;
    currentScope = normalized;
    scopeEpoch += 1;
    // 切换访问态立即中止旧域全部在途请求并清空旧域缓存
    for (const entry of cache.values()) {
      entry.epoch += 1;
      try { entry.inflight?.controller?.abort(); } catch {}
      try { entry.forceInflight?.controller?.abort(); } catch {}
      entry.inflight = null;
      entry.forceInflight = null;
      entry.hasValue = false;
      entry.value = undefined;
      entry.updatedAt = 0;
    }
    cache.clear();
    return true;
  }

  function getScope() {
    return currentScope;
  }

  function size() {
    return cache.size;
  }

  function _inspect(key) {
    const e = cache.get(key);
    if (!e) return null;
    return {
      hasValue: e.hasValue,
      updatedAt: e.updatedAt,
      epoch: e.epoch,
      hasInflight: Boolean(e.inflight),
      hasForceInflight: Boolean(e.forceInflight),
      refCount: e.inflight?.refCount ?? e.forceInflight?.refCount ?? 0,
    };
  }

  function resetAll() {
    scopeEpoch += 1;
    for (const entry of cache.values()) {
      entry.epoch += 1;
      try { entry.inflight?.controller?.abort(); } catch {}
      try { entry.forceInflight?.controller?.abort(); } catch {}
      entry.inflight = null;
      entry.forceInflight = null;
      entry.hasValue = false;
      entry.value = undefined;
      entry.updatedAt = 0;
    }
    cache.clear();
  }

  return {
    peek,
    setValue,
    fetch: fetchValue,
    invalidate,
    resetAll,
    setScope,
    getScope,
    size,
    _inspect,
  };
}

// 默认全局单例：先通过 useStore.getState() 读取全量 remoteAuth 派生存域，再通过 subscribe 仅在 scope 变更时同步隔离（Fail-Closed）
const initialScope = typeof useStore?.getState === 'function'
  ? deriveScopeFromState(useStore.getState())
  : 'pending';

const defaultSwr = createSwrCache({
  maxEntries: DEFAULT_SWR_MAX_ENTRIES,
  initialScope,
});

// 复用 sessionStore 唯一作用域派发总线，避免双监听或 ESM 循环依赖 TDZ
export function subscribeSwrScopeChange(listener) {
  return subscribeAuthScopeChange(listener);
}

subscribeAuthScopeChange((nextScope) => {
  if (nextScope !== defaultSwr.getScope()) {
    defaultSwr.setScope(nextScope);
  }
});

export const peekSwr = (key, opts) => defaultSwr.peek(key, opts);
export const fetchSwr = (key, fetcher, opts) => defaultSwr.fetch(key, fetcher, opts);
export const setSwrValue = (key, value) => defaultSwr.setValue(key, value);
export const invalidateSwr = (keyOrPrefix, opts) => defaultSwr.invalidate(keyOrPrefix, opts);
export const setSwrScope = (nextScope) => {
  const changed = defaultSwr.setScope(nextScope);
  dispatchAuthScopeChange(defaultSwr.getScope());
  return changed;
};
export const getSwrScope = () => defaultSwr.getScope();
export const clearSwrCache = () => defaultSwr.invalidate();
export const resetSwrCache = () => defaultSwr.resetAll();
