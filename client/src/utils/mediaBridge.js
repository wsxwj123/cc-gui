// r298:前端只读冻结宿主媒体桥 window.__cguiMedia。
// 设计目标：
//   1. 零订阅零开销：无活跃订阅者时不发请求、不启定时器；
//   2. visibilitychange 监听严格绑定 subscribers.size 0 ↔ >0 与 disposeSkinMediaSubscribers()，
//      切入 hidden 仅停轮询与延迟刷新，绝不摘监听；
//   3. 单飞 + 序号防乱序、无时间线四象限状态机与本地估算计时、单曲深冻结歌词缓存 + lyricsCacheGen 防竞态；
//   4. 全部返回值冻结且纯数据，异常绝不向上抛出到 T2 皮肤脚本。

const POLL_INTERVAL_MS = 3000;
const CONTROL_REFRESH_DELAY_MS = 250;
const LYRIC_OFFSET_MIN_MS = -30_000;
const LYRIC_OFFSET_MAX_MS = 30_000;

function makeEmptyRawState() {
  return {
    ok: true,
    available: false,
    playing: false,
    title: '',
    artist: '',
    album: '',
    positionMs: 0,
    durationMs: 0,
    hasTimeline: false,
    appId: null,
    appName: '',
    canControl: false,
    platform: '',
    updatedAt: 0,
  };
}

function deepFreezeLyrics(raw) {
  const srcLines = Array.isArray(raw?.lines) ? raw.lines : [];
  const frozenLines = Object.freeze(
    srcLines
      .filter((l) => l && typeof l.timeMs === 'number' && Number.isFinite(l.timeMs) && typeof l.text === 'string')
      .map((l) => Object.freeze({ timeMs: Math.max(0, Math.round(l.timeMs)), text: l.text })),
  );
  const out = {
    ok: raw?.ok !== false,
    disabled: Boolean(raw?.disabled),
    cached: Boolean(raw?.cached),
    synced: Boolean(raw?.synced && frozenLines.length > 0),
    instrumental: Boolean(raw?.instrumental),
    lines: frozenLines,
    plainLyrics: typeof raw?.plainLyrics === 'string' ? raw.plainLyrics : null,
    source: typeof raw?.source === 'string' ? raw.source : null,
  };
  if (typeof raw?.code === 'string' && raw.code) out.code = raw.code;
  if (typeof raw?.error === 'string' && raw.error) out.error = raw.error;
  return Object.freeze(out);
}

const FROZEN_EMPTY_LYRICS = deepFreezeLyrics({
  ok: true,
  disabled: false,
  cached: false,
  synced: false,
  instrumental: false,
  lines: [],
  plainLyrics: null,
  source: null,
});

const FROZEN_DISABLED_LYRICS = deepFreezeLyrics({
  ok: true,
  disabled: true,
  cached: false,
  synced: false,
  instrumental: false,
  lines: [],
  plainLyrics: null,
  source: null,
});

const FROZEN_UNAVAILABLE_LYRICS = deepFreezeLyrics({
  ok: true,
  disabled: false,
  cached: false,
  synced: false,
  instrumental: false,
  lines: [],
  plainLyrics: null,
  source: null,
  code: 'LYRICS_UNAVAILABLE',
  error: '歌词服务暂时不可用',
});

function normalizeServerStatus(data) {
  if (!data || typeof data !== 'object') return makeEmptyRawState();
  const available = Boolean(data.available);
  const hasTimeline = available && Boolean(data.hasTimeline);
  const durationMs = hasTimeline && Number.isFinite(Number(data.durationMs)) && Number(data.durationMs) > 0
    ? Math.round(Number(data.durationMs))
    : 0;
  let positionMs = hasTimeline && Number.isFinite(Number(data.positionMs)) && Number(data.positionMs) > 0
    ? Math.round(Number(data.positionMs))
    : 0;
  if (durationMs > 0 && positionMs > durationMs) positionMs = durationMs;

  return {
    ok: true,
    available,
    playing: available ? Boolean(data.playing) : false,
    title: available && typeof data.title === 'string' ? data.title : '',
    artist: available && typeof data.artist === 'string' ? data.artist : '',
    album: available && typeof data.album === 'string' ? data.album : '',
    positionMs,
    durationMs,
    hasTimeline,
    appId: available && typeof data.appId === 'string' ? data.appId : null,
    appName: available && typeof data.appName === 'string' ? data.appName : '',
    canControl: Boolean(data.canControl),
    platform: typeof data.platform === 'string' ? data.platform : '',
    updatedAt: Number.isFinite(Number(data.updatedAt)) && Number(data.updatedAt) > 0
      ? Math.trunc(Number(data.updatedAt))
      : 0,
  };
}

export function createMediaBridge(env = {}) {
  const win = env.window ?? (typeof window !== 'undefined' ? window : null);
  const doc = env.document ?? (typeof document !== 'undefined' ? document : null);
  const fetchImpl = env.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const now = env.now ?? Date.now;
  const setIntervalFn = env.setInterval ?? globalThis.setInterval;
  const clearIntervalFn = env.clearInterval ?? globalThis.clearInterval;
  const setTimeoutFn = env.setTimeout ?? globalThis.setTimeout;
  const clearTimeoutFn = env.clearTimeout ?? globalThis.clearTimeout;

  let rawState = makeEmptyRawState();
  let prevTrackKey = '';
  let prevPlaying = false;
  let anchorPosMs = 0;
  let anchorTimeMs = now();
  let lyricOffsetMs = 0;

  const subscribers = new Set();
  let pollTimer = null;
  let controlRefreshTimer = null;
  let visibilityAttached = false;

  let inFlightRefresh = null;
  let statusReqSeq = 0;
  let latestAppliedSeq = 0;

  // 单曲 1 首深冻结歌词缓存 + 同键单飞 Map + 开关变更代际号
  let cachedLyrics = null; // { key, result }
  const inFlightLyrics = new Map(); // key -> Promise
  let lyricsCacheGen = 0;
  let lyricsEnabledHint = true;

  function isVisible() {
    if (!doc || typeof doc.visibilityState !== 'string') return true;
    return doc.visibilityState === 'visible';
  }

  function computeSnapshot() {
    const t = now();
    let positionMs = 0;
    let estimatedPositionMs = 0;

    if (rawState.available && rawState.title) {
      const elapsed = rawState.playing ? Math.max(0, t - anchorTimeMs) : 0;
      let cur = anchorPosMs + elapsed;
      if (rawState.durationMs > 0 && cur > rawState.durationMs) {
        cur = rawState.durationMs;
      }
      cur = Math.max(0, Math.round(cur));
      if (rawState.hasTimeline) {
        positionMs = cur;
        estimatedPositionMs = cur;
      } else {
        positionMs = 0;
        estimatedPositionMs = cur;
      }
    }

    return Object.freeze({
      ok: true,
      available: rawState.available,
      playing: rawState.playing,
      title: rawState.title,
      artist: rawState.artist,
      album: rawState.album,
      positionMs,
      durationMs: rawState.durationMs,
      hasTimeline: rawState.hasTimeline,
      estimatedPositionMs,
      appId: rawState.appId,
      appName: rawState.appName,
      canControl: rawState.canControl,
      platform: rawState.platform,
      updatedAt: rawState.updatedAt,
      lyricOffsetMs,
    });
  }

  function notifySubscribers() {
    if (subscribers.size === 0) return;
    const snap = computeSnapshot();
    for (const fn of [...subscribers]) {
      try {
        fn(snap);
      } catch {
        // 隔离单个皮肤监听器异常，绝不影响其他监听或宿主轮询
      }
    }
  }

  function applyServerState(next) {
    const t = now();
    const nextTrackKey = (next.available && next.title)
      ? `${next.appId || ''}|${next.title}|${next.artist || ''}`
      : '';

    if (!next.available || !next.title) {
      prevTrackKey = '';
      anchorPosMs = 0;
      anchorTimeMs = t;
      lyricOffsetMs = 0;
    } else if (next.hasTimeline) {
      if (nextTrackKey !== prevTrackKey) {
        prevTrackKey = nextTrackKey;
        lyricOffsetMs = 0;
      }
      anchorPosMs = next.positionMs;
      anchorTimeMs = t;
    } else {
      // 无时间线完整状态转移（切歌 + 同曲四象限）
      if (nextTrackKey !== prevTrackKey) {
        prevTrackKey = nextTrackKey;
        anchorPosMs = 0;
        anchorTimeMs = t;
        lyricOffsetMs = 0;
      } else if (prevPlaying && !next.playing) {
        anchorPosMs = anchorPosMs + Math.max(0, t - anchorTimeMs);
        if (next.durationMs > 0 && anchorPosMs > next.durationMs) {
          anchorPosMs = next.durationMs;
        }
        anchorTimeMs = t;
      } else if (!prevPlaying && next.playing) {
        anchorTimeMs = t;
      } else if (prevPlaying && next.playing) {
        // 持续播放中：保持原锚点不变，避免高频轮询引入漂移
      } else {
        // 持续暂停中：保持已冻结进度，刷新锚点时间
        anchorTimeMs = t;
      }
    }

    prevPlaying = Boolean(next.playing);
    rawState = next;
    notifySubscribers();
  }

  function stopPollingTimers() {
    if (pollTimer !== null) {
      clearIntervalFn(pollTimer);
      pollTimer = null;
    }
    if (controlRefreshTimer !== null) {
      clearTimeoutFn(controlRefreshTimer);
      controlRefreshTimer = null;
    }
  }

  function startPolling() {
    if (pollTimer !== null) return;
    pollTimer = setIntervalFn(() => {
      if (subscribers.size === 0 || !isVisible()) return;
      void refreshInternal(false);
    }, POLL_INTERVAL_MS);
  }

  function onVisibilityChange() {
    if (subscribers.size === 0) return;
    if (isVisible()) {
      void refreshInternal(false);
      startPolling();
    } else {
      // 切入 hidden 仅停轮询与控制后延迟刷新，绝不摘除 visibilitychange 监听器
      stopPollingTimers();
    }
  }

  function attachVisibilityListener() {
    if (visibilityAttached) return;
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisibilityChange);
      visibilityAttached = true;
    }
  }

  function detachVisibilityListener() {
    if (!visibilityAttached) return;
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
    visibilityAttached = false;
  }

  function refreshInternal(force = false) {
    if (!force && inFlightRefresh) return inFlightRefresh;
    if (typeof fetchImpl !== 'function') {
      return Promise.resolve(computeSnapshot());
    }

    const mySeq = ++statusReqSeq;
    const url = force ? '/api/media/status?refresh=1' : '/api/media/status';
    const reqPromise = (async () => {
      try {
        const resp = await fetchImpl(url, { cache: 'no-store' });
        if (!resp || !resp.ok) return computeSnapshot();
        const data = await resp.json().catch(() => null);
        if (!data || typeof data !== 'object') return computeSnapshot();
        // 序号防乱序：较旧的慢响应绝不覆盖较新的已应用状态
        if (mySeq < latestAppliedSeq) return computeSnapshot();
        latestAppliedSeq = mySeq;
        applyServerState(normalizeServerStatus(data));
        return computeSnapshot();
      } catch {
        return computeSnapshot();
      } finally {
        if (inFlightRefresh === reqPromise) {
          inFlightRefresh = null;
        }
      }
    })();

    inFlightRefresh = reqPromise;
    return reqPromise;
  }

  function scheduleControlRefresh() {
    if (controlRefreshTimer !== null) {
      clearTimeoutFn(controlRefreshTimer);
      controlRefreshTimer = null;
    }
    if (!isVisible()) return;
    controlRefreshTimer = setTimeoutFn(() => {
      controlRefreshTimer = null;
      if (!isVisible()) return;
      void refreshInternal(true);
    }, CONTROL_REFRESH_DELAY_MS);
  }

  async function sendControl(action) {
    if (typeof fetchImpl !== 'function') {
      return Object.freeze({ ok: false, code: 'CONTROL_FAILED', action, executed: false, error: '媒体控制请求失败' });
    }
    try {
      const resp = await fetchImpl('/api/media/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data && data.ok === true) {
        scheduleControlRefresh();
        return Object.freeze({
          ok: true,
          action: typeof data.action === 'string' ? data.action : action,
          executed: data.executed === true,
        });
      }
      const out = {
        ok: false,
        code: typeof data?.code === 'string' ? data.code : (resp.status === 429 ? 'RATE_LIMITED' : 'CONTROL_FAILED'),
        action,
        executed: false,
        error: typeof data?.error === 'string' ? data.error : '媒体控制执行失败',
      };
      if (typeof data?.retryAfterMs === 'number' && Number.isFinite(data.retryAfterMs)) {
        out.retryAfterMs = data.retryAfterMs;
      }
      return Object.freeze(out);
    } catch {
      return Object.freeze({
        ok: false,
        code: 'CONTROL_FAILED',
        action,
        executed: false,
        error: '媒体控制请求失败',
      });
    }
  }

  async function openApp(app = 'auto') {
    const target = typeof app === 'string' && app ? app : 'auto';
    if (typeof fetchImpl !== 'function') {
      return Object.freeze({ ok: false, code: 'OPEN_FAILED', app: target, opened: false, error: '打开音乐应用请求失败' });
    }
    try {
      const resp = await fetchImpl('/api/media/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: target }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data && data.ok === true) {
        return Object.freeze({
          ok: true,
          app: typeof data.app === 'string' ? data.app : target,
          opened: data.opened === true,
        });
      }
      const out = {
        ok: false,
        code: typeof data?.code === 'string' ? data.code : (resp.status === 429 ? 'RATE_LIMITED' : 'OPEN_FAILED'),
        app: typeof data?.app === 'string' ? data.app : target,
        opened: false,
        error: typeof data?.error === 'string' ? data.error : '打开音乐应用失败',
      };
      if (typeof data?.retryAfterMs === 'number' && Number.isFinite(data.retryAfterMs)) {
        out.retryAfterMs = data.retryAfterMs;
      }
      return Object.freeze(out);
    } catch {
      return Object.freeze({
        ok: false,
        code: 'OPEN_FAILED',
        app: target,
        opened: false,
        error: '打开音乐应用请求失败',
      });
    }
  }

  function onMediaLyricsPrefChange(e) {
    const enabled = e?.detail?.enabled;
    if (typeof enabled !== 'boolean') return;
    lyricsCacheGen += 1;
    cachedLyrics = null;
    inFlightLyrics.clear();
    lyricsEnabledHint = enabled;
  }

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('cgui:media-lyrics', onMediaLyricsPrefChange);
  }

  async function getLyrics(params) {
    // 开关已明确关闭（本窗口保存 / WS 广播 / 重连校对同步）：直接短路返回深冻结 disabled 态，零请求
    if (lyricsEnabledHint === false) {
      return FROZEN_DISABLED_LYRICS;
    }

    const useParams = params && typeof params === 'object';
    const title = String(useParams && 'title' in params ? (params.title ?? '') : rawState.title).trim();
    if (!title) return FROZEN_EMPTY_LYRICS;

    const artist = String(useParams && 'artist' in params ? (params.artist ?? '') : rawState.artist).trim();
    const album = String(useParams && 'album' in params ? (params.album ?? '') : rawState.album).trim();
    const rawDur = useParams && 'durationMs' in params
      ? params.durationMs
      : (rawState.hasTimeline ? rawState.durationMs : 0);
    const numDur = typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur) : 0;

    const durationSec = numDur > 0 ? Math.round(numDur / 1000) : 0;
    const key = [
      title.toLowerCase(),
      artist.toLowerCase(),
      album.toLowerCase(),
      durationSec > 0 ? String(Math.round(durationSec / 2)) : '',
    ].join('|');

    if (cachedLyrics && cachedLyrics.key === key) {
      return deepFreezeLyrics({ ...cachedLyrics.result, cached: true });
    }
    if (inFlightLyrics.has(key)) {
      return inFlightLyrics.get(key);
    }
    if (typeof fetchImpl !== 'function') {
      return FROZEN_UNAVAILABLE_LYRICS;
    }

    const myGen = lyricsCacheGen;
    const qs = new URLSearchParams();
    qs.set('title', title);
    if (artist) qs.set('artist', artist);
    if (album) qs.set('album', album);
    if (numDur > 0) qs.set('durationMs', String(numDur));

    const reqPromise = (async () => {
      try {
        const resp = await fetchImpl(`/api/media/lyrics?${qs.toString()}`, { cache: 'no-store' });
        if (!resp || !resp.ok) {
          if (myGen !== lyricsCacheGen && lyricsEnabledHint === false) {
            return FROZEN_DISABLED_LYRICS;
          }
          return FROZEN_UNAVAILABLE_LYRICS;
        }
        const data = await resp.json().catch(() => null);
        if (!data || typeof data !== 'object' || data.ok !== true) {
          if (myGen !== lyricsCacheGen && lyricsEnabledHint === false) {
            return FROZEN_DISABLED_LYRICS;
          }
          return FROZEN_UNAVAILABLE_LYRICS;
        }

        // 开关变更竞态拦截：旧在途请求禁止回写；若已关开关则直接返回冻结 disabled: true
        if (myGen !== lyricsCacheGen) {
          if (lyricsEnabledHint === false) return FROZEN_DISABLED_LYRICS;
          return deepFreezeLyrics(data);
        }

        const frozen = deepFreezeLyrics(data);
        // 绝不缓存停用态或失败降级结果
        if (!frozen.disabled && frozen.code !== 'LYRICS_UNAVAILABLE') {
          cachedLyrics = { key, result: frozen };
        }
        return frozen;
      } catch {
        if (myGen !== lyricsCacheGen && lyricsEnabledHint === false) {
          return FROZEN_DISABLED_LYRICS;
        }
        return FROZEN_UNAVAILABLE_LYRICS;
      } finally {
        if (inFlightLyrics.get(key) === reqPromise) {
          inFlightLyrics.delete(key);
        }
      }
    })();

    inFlightLyrics.set(key, reqPromise);
    return reqPromise;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    const wasEmpty = subscribers.size === 0;
    subscribers.add(fn);
    if (wasEmpty) {
      attachVisibilityListener();
      if (isVisible()) {
        void refreshInternal(false);
        startPolling();
      }
    }

    let active = true;
    return function unsubscribe() {
      if (!active) return;
      active = false;
      subscribers.delete(fn);
      if (subscribers.size === 0) {
        stopPollingTimers();
        detachVisibilityListener();
      }
    };
  }

  function setLyricOffset(offsetMs) {
    if (typeof offsetMs !== 'number' || !Number.isFinite(offsetMs)) {
      return lyricOffsetMs;
    }
    lyricOffsetMs = Math.max(LYRIC_OFFSET_MIN_MS, Math.min(LYRIC_OFFSET_MAX_MS, Math.round(offsetMs)));
    return lyricOffsetMs;
  }

  function getLyricOffset() {
    return lyricOffsetMs;
  }

  function getCurrentLyricIndex(lines, options) {
    if (!Array.isArray(lines) || lines.length === 0) return -1;
    const pos = options && typeof options.positionMs === 'number' && Number.isFinite(options.positionMs)
      ? options.positionMs
      : computeSnapshot().estimatedPositionMs;
    const off = options && typeof options.offsetMs === 'number' && Number.isFinite(options.offsetMs)
      ? options.offsetMs
      : lyricOffsetMs;
    const effectivePos = pos + off;

    let lo = 0;
    let hi = lines.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const item = lines[mid];
      const tMs = item && typeof item.timeMs === 'number' && Number.isFinite(item.timeMs) ? item.timeMs : Infinity;
      if (tMs <= effectivePos) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function disposeSubscribers() {
    subscribers.clear();
    stopPollingTimers();
    detachVisibilityListener();
  }

  function destroy() {
    disposeSubscribers();
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('cgui:media-lyrics', onMediaLyricsPrefChange);
    }
  }

  const api = Object.freeze({
    version: 1,
    getState: computeSnapshot,
    // 固定包装防外部传 force=true 绕过前端单飞
    refresh: () => refreshInternal(false),
    subscribe,
    toggle: () => sendControl('toggle'),
    play: () => sendControl('play'),
    pause: () => sendControl('pause'),
    next: () => sendControl('next'),
    prev: () => sendControl('prev'),
    openApp,
    getLyrics,
    setLyricOffset,
    getLyricOffset,
    getCurrentLyricIndex,
  });

  return {
    api,
    disposeSubscribers,
    destroy,
  };
}

let defaultBridge = null;

/**
 * 宿主启动挂载（在 React 挂载与皮肤脚本注入前调用）：不可写、不可配置、深冻结公开对象。
 */
export function installMediaBridge(targetWindow = (typeof window !== 'undefined' ? window : null)) {
  if (!defaultBridge) {
    defaultBridge = createMediaBridge({ window: targetWindow });
  }
  if (targetWindow && !Object.prototype.hasOwnProperty.call(targetWindow, '__cguiMedia')) {
    Object.defineProperty(targetWindow, '__cguiMedia', {
      value: defaultBridge.api,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  }
  return defaultBridge.api;
}

/**
 * 宿主内部钩子：仅由 skins.js 的 disposeT2() 调用，清理漏写 unsubscribe() 的 T2 皮肤残留订阅与定时器。
 * 绝不暴露在 window.__cguiMedia 上。
 */
export function disposeSkinMediaSubscribers() {
  if (defaultBridge) {
    defaultBridge.disposeSubscribers();
  }
}
