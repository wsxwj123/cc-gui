// 跨平台系统媒体桥接 — 统一调度器（状态缓存、cacheEpoch 单飞防脏写、连续超时退避冷却、
// 枚举白名单校验、控制/打开节流与并发互斥、字段不变量归一化全部单一收敛于此）。
import {
  KNOWN_APP_IDS, VALID_ACTIONS, VALID_OPEN_APPS,
  normalizeMediaText, sanitizeAppName,
} from './apps.js';
import { createWin32Adapter } from './win32.js';
import { createDarwinAdapter } from './darwin.js';
import { createLinuxAdapter } from './linux.js';

export const STATUS_CACHE_TTL_MS = 800;
export const REFRESH_MIN_GAP_MS = 200;
export const CONTROL_THROTTLE_MS = 200;
export const OPEN_THROTTLE_MS = 500;
export const TIMEOUT_COOLDOWN_THRESHOLD = 3;
export const TIMEOUT_COOLDOWN_MS = 15_000;

const KNOWN_APP_SET = new Set(KNOWN_APP_IDS);

function isTimeoutError(err) {
  if (!err) return false;
  return Boolean(
    err.isTimeout
    || err.killed
    || err.code === 'ETIMEDOUT'
    || err.signal === 'SIGTERM'
    || /timed?\s*out/i.test(String(err.message || '')),
  );
}

export function normalizeMediaStatus(raw, platform, timestamp) {
  const updatedAt = Math.max(1, Math.trunc(Number(timestamp) || Date.now()));
  const available = Boolean(raw?.available);
  if (!available) {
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
      platform: String(platform || ''),
      updatedAt,
    };
  }

  const hasTimeline = Boolean(raw?.hasTimeline);
  let durationMs = 0;
  let positionMs = 0;
  if (hasTimeline) {
    const rawDur = Number(raw?.durationMs);
    const rawPos = Number(raw?.positionMs);
    durationMs = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur) : 0;
    positionMs = Number.isFinite(rawPos) && rawPos > 0 ? Math.round(rawPos) : 0;
    if (durationMs > 0 && positionMs > durationMs) {
      positionMs = durationMs;
    }
  }

  let appId = null;
  if (typeof raw?.appId === 'string' && raw.appId) {
    appId = KNOWN_APP_SET.has(raw.appId) ? raw.appId : 'other';
  }
  const appName = sanitizeAppName(raw?.appName || '');

  return {
    ok: true,
    available: true,
    playing: Boolean(raw?.playing),
    title: normalizeMediaText(raw?.title, 300),
    artist: normalizeMediaText(raw?.artist, 300),
    album: normalizeMediaText(raw?.album, 300),
    positionMs,
    durationMs,
    hasTimeline,
    appId,
    appName,
    canControl: Boolean(raw?.canControl),
    platform: String(platform || ''),
    updatedAt,
  };
}

function createUnsupportedAdapter() {
  return {
    async getStatus() { return { available: false, canControl: false }; },
    async control() { return { executed: false, reason: 'UNAVAILABLE' }; },
    async openApp() { return { opened: false, reason: 'APP_NOT_FOUND' }; },
  };
}

function defaultAdapterFor(platform) {
  if (platform === 'win32') return createWin32Adapter();
  if (platform === 'darwin') return createDarwinAdapter();
  if (platform === 'linux') return createLinuxAdapter();
  return createUnsupportedAdapter();
}

export function createMediaService(deps = {}) {
  const platform = deps.platform || process.platform;
  const adapter = deps.adapter || defaultAdapterFor(platform);
  const now = deps.now || Date.now;

  let cacheEpoch = 0;
  let statusCache = null; // { data, fetchedAt, epoch }
  let inFlightStatus = null; // { promise, epoch }
  let consecutiveTimeouts = 0;
  let cooldownUntil = 0;

  let lastControlAt = 0;
  let inFlightControl = false;

  let lastOpenAt = 0;
  let inFlightOpen = false;

  function makeFallbackEmpty(ts) {
    return normalizeMediaStatus({ available: false, canControl: false }, platform, ts);
  }

  return {
    async getStatus({ refresh = false } = {}) {
      const t = now();
      if (t < cooldownUntil) {
        return makeFallbackEmpty(t);
      }

      if (statusCache) {
        const age = t - statusCache.fetchedAt;
        if (!refresh && age < STATUS_CACHE_TTL_MS) {
          return statusCache.data;
        }
        if (refresh && age < REFRESH_MIN_GAP_MS) {
          return statusCache.data;
        }
      }

      if (inFlightStatus && inFlightStatus.epoch === cacheEpoch) {
        return inFlightStatus.promise;
      }

      const myEpoch = cacheEpoch;
      const myPromise = (async () => {
        try {
          const raw = await adapter.getStatus({ refresh });
          consecutiveTimeouts = 0;
          const finishedAt = now();
          const normalized = normalizeMediaStatus(raw, platform, finishedAt);
          if (myEpoch === cacheEpoch) {
            statusCache = { data: normalized, fetchedAt: finishedAt, epoch: myEpoch };
          }
          return normalized;
        } catch (err) {
          const finishedAt = now();
          if (isTimeoutError(err)) {
            consecutiveTimeouts += 1;
            if (consecutiveTimeouts >= TIMEOUT_COOLDOWN_THRESHOLD) {
              cooldownUntil = finishedAt + TIMEOUT_COOLDOWN_MS;
            }
          }
          return makeFallbackEmpty(finishedAt);
        }
      })();

      inFlightStatus = { promise: myPromise, epoch: myEpoch };
      try {
        return await myPromise;
      } finally {
        // 严格按引用相等清理，防止旧 epoch 探测结束时误清空新 epoch 的在途句柄
        if (inFlightStatus?.promise === myPromise) {
          inFlightStatus = null;
        }
      }
    },

    async control(action) {
      if (typeof action !== 'string' || !VALID_ACTIONS.includes(action)) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'INVALID_ACTION',
            error: 'action 必须是 toggle / play / pause / next / prev 之一',
          },
        };
      }

      const t = now();
      if (inFlightControl) {
        return {
          status: 429,
          body: {
            ok: false,
            code: 'RATE_LIMITED',
            error: '操作过于频繁，请稍后再试',
            retryAfterMs: CONTROL_THROTTLE_MS,
          },
        };
      }
      if (lastControlAt > 0 && t - lastControlAt < CONTROL_THROTTLE_MS) {
        return {
          status: 429,
          body: {
            ok: false,
            code: 'RATE_LIMITED',
            error: '操作过于频繁，请稍后再试',
            retryAfterMs: Math.max(1, Math.ceil(CONTROL_THROTTLE_MS - (t - lastControlAt))),
          },
        };
      }

      lastControlAt = t;
      inFlightControl = true;
      try {
        const result = await adapter.control(action);
        if (result?.executed === true) {
          // 立即失效状态缓存并递增 epoch，阻断旧在途探测回写污染新状态
          cacheEpoch += 1;
          statusCache = null;
          return {
            status: 200,
            body: { ok: true, action, executed: true },
          };
        }
        return {
          status: 200,
          body: {
            ok: false,
            code: 'MEDIA_UNAVAILABLE',
            action,
            executed: false,
            error: '当前环境不支持媒体控制',
          },
        };
      } catch {
        return {
          status: 502,
          body: {
            ok: false,
            code: 'CONTROL_FAILED',
            action,
            executed: false,
            error: '媒体控制执行失败',
          },
        };
      } finally {
        inFlightControl = false;
      }
    },

    async openApp(app) {
      if (typeof app !== 'string' || !VALID_OPEN_APPS.includes(app)) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'INVALID_APP',
            error: 'app 必须是 auto / netease / qqmusic / kugou / kuwo / spotify / apple-music / soda 之一',
          },
        };
      }

      const t = now();
      if (inFlightOpen) {
        return {
          status: 429,
          body: {
            ok: false,
            code: 'RATE_LIMITED',
            error: '操作过于频繁，请稍后再试',
            retryAfterMs: OPEN_THROTTLE_MS,
          },
        };
      }
      if (lastOpenAt > 0 && t - lastOpenAt < OPEN_THROTTLE_MS) {
        return {
          status: 429,
          body: {
            ok: false,
            code: 'RATE_LIMITED',
            error: '操作过于频繁，请稍后再试',
            retryAfterMs: Math.max(1, Math.ceil(OPEN_THROTTLE_MS - (t - lastOpenAt))),
          },
        };
      }

      lastOpenAt = t;
      inFlightOpen = true;
      try {
        const result = await adapter.openApp(app);
        if (result?.opened === true) {
          return {
            status: 200,
            body: { ok: true, app: result.app || app, opened: true },
          };
        }
        return {
          status: 200,
          body: {
            ok: false,
            code: 'APP_NOT_FOUND',
            app,
            opened: false,
            error: '未检测到对应的已安装音乐应用',
          },
        };
      } catch {
        return {
          status: 502,
          body: {
            ok: false,
            code: 'OPEN_FAILED',
            app,
            opened: false,
            error: '打开音乐应用失败',
          },
        };
      } finally {
        inFlightOpen = false;
      }
    },
  };
}
