// 统一后端内存 SWR（Stale-While-Revalidate）缓存与并发控制（r353）。
// 特性：
//   - maxEntries（默认 256）LRU，读命中刷新序，优先淘汰无在途请求的空闲最旧条目；
//   - force: true 新发起时递增 epoch 并置空旧普通 inflight，防慢普通请求脏写覆盖强刷；
//   - 同最新 epoch 并发 force 合并复用不互杀；活跃 forceInflight 复用于冷读普通请求并跳过 stale 后台刷；
//   - 回写缓存与写冷却强校验 entries.get(key) === entry && entry.epoch === rec.epoch 且 !rec.detachedByWarmup；
//   - finally 指针清理强校验对象引用相等；
//   - invalidate 同步递增 epoch、删除条目（一并清空缓存值与 failCooldownUntil）；
//   - 60s 后台刷新失败冷却；支持预热队列按 userSubscribers 解耦超时摘槽。

function makeAbortError() {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

export function createMemorySwr({
  ttlMs: defaultTtlMs = 60_000,
  maxEntries = 256,
  failCooldownMs = 60_000,
  now = Date.now,
} = {}) {
  const entries = new Map();

  function touch(key, entry) {
    if (entries.get(key) !== entry) return;
    entries.delete(key);
    entries.set(key, entry);
  }

  function evictIdle(excludeKey = null) {
    if (entries.size <= maxEntries) return;
    for (const [k, e] of entries) {
      if (entries.size <= maxEntries) break;
      if (k === excludeKey) continue;
      if (!e.inflight && !e.forceInflight) {
        entries.delete(k);
      }
    }
  }

  function ensureEntry(key) {
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        key,
        value: undefined,
        hasValue: false,
        updatedAt: 0,
        epoch: 0,
        inflight: null,
        forceInflight: null,
        failCooldownUntil: 0,
      };
      entries.set(key, entry);
      evictIdle(key);
    } else {
      touch(key, entry);
    }
    return entry;
  }

  function startRecord(entry, fetcher, { isForce = false, isBackground = false, isWarmup = false, onStaleRefreshError } = {}) {
    const controller = new AbortController();
    const rec = {
      isForce,
      isBackground,
      isWarmup,
      epoch: entry.epoch,
      controller,
      userSubscribers: isWarmup || isBackground ? 0 : 0,
      detachedByWarmup: false,
      settled: false,
      promise: null,
    };

    const run = (async () => {
      try {
        const val = await fetcher({ signal: controller.signal, force: isForce, isWarmup });
        if (!rec.detachedByWarmup && entries.get(entry.key) === entry && entry.epoch === rec.epoch) {
          entry.value = val;
          entry.hasValue = true;
          entry.updatedAt = now();
          entry.failCooldownUntil = 0;
          touch(entry.key, entry);
        }
        return { value: val, updatedAt: entry.updatedAt || now(), stale: false, hit: false };
      } catch (err) {
        if (isBackground && !rec.detachedByWarmup && entries.get(entry.key) === entry && entry.epoch === rec.epoch) {
          entry.failCooldownUntil = now() + failCooldownMs;
          if (typeof onStaleRefreshError === 'function') {
            try { onStaleRefreshError(err); } catch {}
          }
        }
        throw err;
      } finally {
        rec.settled = true;
        if (isForce) {
          if (entry.forceInflight === rec) entry.forceInflight = null;
        } else if (entry.inflight === rec) {
          entry.inflight = null;
        }
        evictIdle();
      }
    })();

    // 防止后台刷新或预热无人 await 时触发 unhandledRejection
    if (isBackground || isWarmup) {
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

  function awaitRecord(rec, signal, countUser = true) {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    if (countUser) rec.userSubscribers += 1;
    let released = false;
    const dec = () => {
      if (released) return;
      released = true;
      if (countUser) rec.userSubscribers = Math.max(0, rec.userSubscribers - 1);
    };

    if (!signal) {
      return rec.promise.finally(dec);
    }

    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        dec();
        reject(makeAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      rec.promise.then(
        (res) => {
          if (done) return;
          done = true;
          cleanup();
          dec();
          resolve(res);
        },
        (err) => {
          if (done) return;
          done = true;
          cleanup();
          dec();
          reject(err);
        },
      );
    });
  }

  function peek(key, { ttlMs = defaultTtlMs } = {}) {
    const entry = entries.get(key);
    if (!entry || !entry.hasValue) return null;
    touch(key, entry);
    const stale = ttlMs <= 0 || (now() - entry.updatedAt) >= ttlMs;
    return { value: entry.value, updatedAt: entry.updatedAt, stale };
  }

  function seed(key, value, { updatedAt = now(), onlyIfEmpty = false } = {}) {
    const existing = entries.get(key);
    if (onlyIfEmpty && existing?.hasValue) return false;
    const entry = ensureEntry(key);
    entry.value = value;
    entry.hasValue = true;
    entry.updatedAt = updatedAt;
    entry.failCooldownUntil = 0;
    touch(key, entry);
    return true;
  }

  function get(key, fetcher, {
    force = false,
    ttlMs = defaultTtlMs,
    signal,
    onStaleRefreshError,
  } = {}) {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    const entry = ensureEntry(key);

    if (force) {
      if (entry.forceInflight && entry.forceInflight.epoch === entry.epoch && !entry.forceInflight.detachedByWarmup) {
        return awaitRecord(entry.forceInflight, signal, true);
      }
      // 新发起强刷：递增 epoch 淘汰旧普通请求，并置空旧普通 inflight 槽
      entry.epoch += 1;
      entry.inflight = null;
      const rec = startRecord(entry, fetcher, { isForce: true });
      return awaitRecord(rec, signal, true);
    }

    if (entry.hasValue && ttlMs > 0) {
      touch(key, entry);
      const isFresh = (now() - entry.updatedAt) < ttlMs;
      if (isFresh) {
        return Promise.resolve({ value: entry.value, updatedAt: entry.updatedAt, stale: false, hit: true });
      }
      // 已过期（stale）：若有活跃强刷直接跳过后台刷；否则未在冷却期且无普通在途时发起后台静默刷新
      const hasActiveForce = Boolean(entry.forceInflight && !entry.forceInflight.detachedByWarmup);
      const hasActiveNormal = Boolean(entry.inflight && !entry.inflight.detachedByWarmup);
      if (!hasActiveForce && !hasActiveNormal && now() >= entry.failCooldownUntil) {
        startRecord(entry, fetcher, { isForce: false, isBackground: true, onStaleRefreshError });
      }
      return Promise.resolve({ value: entry.value, updatedAt: entry.updatedAt, stale: true, hit: true });
    }

    // 冷未命中（或 ttlMs <= 0）
    if (ttlMs > 0) {
      if (entry.forceInflight && entry.forceInflight.epoch === entry.epoch && !entry.forceInflight.detachedByWarmup) {
        return awaitRecord(entry.forceInflight, signal, true);
      }
      if (entry.inflight && entry.inflight.epoch === entry.epoch && !entry.inflight.detachedByWarmup) {
        return awaitRecord(entry.inflight, signal, true);
      }
    }

    const rec = startRecord(entry, fetcher, { isForce: false });
    return awaitRecord(rec, signal, true);
  }

  /**
   * 预热专用入口：超时到点时按 userSubscribers 决定仅解除等待（>0）或同步摘槽并 abort（===0）。
   * 摘槽时同步置 detachedByWarmup=true、递增 epoch 并按引用匹配清 entry.inflight，不写入 failCooldownUntil。
   */
  async function warmup(key, fetcher, { timeoutMs = 7000, ttlMs = defaultTtlMs } = {}) {
    const existing = entries.get(key);
    if (existing?.hasValue && ttlMs > 0 && (now() - existing.updatedAt) < ttlMs) {
      return { status: 'hit' };
    }
    const entry = ensureEntry(key);
    if (entry.forceInflight && !entry.forceInflight.detachedByWarmup) {
      return { status: 'already-running' };
    }
    if (entry.inflight && !entry.inflight.detachedByWarmup) {
      return { status: 'already-running' };
    }

    const rec = startRecord(entry, fetcher, { isForce: false, isWarmup: true });
    let timer = null;
    const timeoutToken = Symbol('warmup-timeout');
    try {
      const outcome = await Promise.race([
        rec.promise.then(() => 'done', () => 'error'),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(timeoutToken), timeoutMs);
        }),
      ]);
      if (outcome !== timeoutToken) {
        return { status: outcome };
      }
      if (rec.settled) return { status: 'done' };
      if (rec.userSubscribers > 0) {
        // 已有真实用户请求合流：仅解除预热队列等待，绝不 abort
        return { status: 'handed-off' };
      }
      // 无用户订阅者：同步摘槽、递增代际并取消底层任务，禁止写缓存与冷却
      rec.detachedByWarmup = true;
      if (entries.get(key) === entry) {
        entry.epoch += 1;
        if (entry.inflight === rec) entry.inflight = null;
        if (entry.forceInflight === rec) entry.forceInflight = null;
      }
      try { rec.controller.abort(); } catch {}
      evictIdle();
      return { status: 'detached' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function invalidate(keyOrPrefix, { prefix = false } = {}) {
    if (keyOrPrefix === undefined) {
      for (const entry of entries.values()) {
        entry.epoch += 1;
        entry.hasValue = false;
        entry.value = undefined;
        entry.updatedAt = 0;
        entry.failCooldownUntil = 0;
        entry.inflight = null;
        entry.forceInflight = null;
      }
      entries.clear();
      return;
    }
    if (!prefix) {
      const entry = entries.get(keyOrPrefix);
      if (entry) {
        entry.epoch += 1;
        entry.hasValue = false;
        entry.value = undefined;
        entry.updatedAt = 0;
        entry.failCooldownUntil = 0;
        entry.inflight = null;
        entry.forceInflight = null;
        entries.delete(keyOrPrefix);
      }
      return;
    }
    for (const [k, entry] of [...entries.entries()]) {
      if (k === keyOrPrefix || k.startsWith(keyOrPrefix)) {
        entry.epoch += 1;
        entry.hasValue = false;
        entry.value = undefined;
        entry.updatedAt = 0;
        entry.failCooldownUntil = 0;
        entry.inflight = null;
        entry.forceInflight = null;
        entries.delete(k);
      }
    }
  }

  function size() {
    return entries.size;
  }

  function _inspect(key) {
    const e = entries.get(key);
    if (!e) return null;
    return {
      hasValue: e.hasValue,
      updatedAt: e.updatedAt,
      epoch: e.epoch,
      hasInflight: Boolean(e.inflight),
      hasForceInflight: Boolean(e.forceInflight),
      failCooldownUntil: e.failCooldownUntil,
      userSubscribers: e.inflight?.userSubscribers ?? e.forceInflight?.userSubscribers ?? 0,
    };
  }

  return { peek, seed, get, warmup, invalidate, size, _inspect };
}
