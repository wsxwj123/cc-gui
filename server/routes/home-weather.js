// r349 M7 / r353 M1: 首页实时天气路由（默认开启 + 未填城市时 700ms Hedged 双源 IP 粗定位）
// 四态优先级：关闭态 > 公网受限态 > 本机手填城市 > 本机自动 IP 粗定位。
// 安全与隐私防线：
//   - 4 个硬编码 HTTPS 白名单端点，严格忽略 req.query；
//   - redirect: 'error'、仅 Accept: application/json、64 KiB 流式上限、4000ms 单一总预算；
//   - 经纬度 [-90,90] / [-180,180] 严格有限校验，自动定位坐标截断至 2 位小数 (~1.1 km)；
//   - 响应白名单与日志（含 catch 错误日志）严禁出现明文城市、坐标、IP 或带坐标上游 URL；
//   - 阶梯冷却 60s -> 300s，clearCache() 原子递增代际并 abort 全部旧在途，禁旧代际写缓存或冷却。

import { Router } from 'express';
import {
  loadHomeWeatherPrefs,
  registerHomeWeatherChangedHook,
} from './prefs.js';
import { isTunnelRestrictedRead } from '../services/local-only-gate.js';

export const WEATHER_CACHE_TTL_MS = 45 * 60 * 1000;       // 45 分钟成功缓存
export const WEATHER_FAIL_COOLDOWN_MS = 60 * 1000;        // 首次失败冷却 60 秒
export const WEATHER_FAIL_COOLDOWN_MAX_MS = 300 * 1000;   // 连续失败 >=2 次升至 300 秒
export const WEATHER_FETCH_TIMEOUT_MS = 4000;             // 整轮共享单一总超时 4000ms
export const WEATHER_GEOJS_TIMEOUT_MS = 1800;             // 主 IP 粗定位源子超时 1800ms
export const WEATHER_IPSB_TIMEOUT_MS = 1500;              // 备 IP 粗定位源子超时 1500ms
export const WEATHER_HEDGE_DELAY_MS = 700;                // 700ms Hedged 并发回退延迟
export const WEATHER_GEOCODING_TIMEOUT_MS = 1800;         // 手填城市 Geocoding 单步独立子超时 1800ms
export const WEATHER_MAX_RESPONSE_BYTES = 64 * 1024;      // 单次上游响应流式硬上限 64 KiB
export const WEATHER_ENUMS = Object.freeze(['clear', 'cloudy', 'rain', 'snow', 'fog', 'wind']);

export const WEATHER_GEOJS_URL = 'https://get.geojs.io/v1/ip/geo.json';
export const WEATHER_IPSB_URL = 'https://api.ip.sb/geoip';
const GEOCODING_BASE = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST_BASE = 'https://api.open-meteo.com/v1/forecast';
const WIND_THRESHOLD_KMH = 32;

const STATIC_LOG_CODES = new Set([
  'WEATHER_UPSTREAM_TIMEOUT',
  'WEATHER_RESPONSE_TOO_LARGE',
  'WEATHER_BAD_COORDS',
  'WEATHER_GEO_NOT_FOUND',
  'WEATHER_IP_GEO_FAILED',
  'WEATHER_FORECAST_INVALID',
  'WEATHER_UPSTREAM_HTTP',
  'WEATHER_CACHE_CLEARED',
]);

function makeStaticError(code) {
  const err = new Error(code);
  err.staticCode = code;
  return err;
}

/** 仅允许输出静态脱敏错误码，彻底杜绝 err.message 泄露含经纬度的上游 URL 或响应体。 */
export function toSafeWeatherErrorCode(err) {
  if (err && typeof err.staticCode === 'string' && STATIC_LOG_CODES.has(err.staticCode)) {
    return err.staticCode;
  }
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return 'WEATHER_UPSTREAM_TIMEOUT';
  }
  return 'WEATHER_UPSTREAM_ERROR';
}

/**
 * 将 Open-Meteo WMO 天气代码与 10 米风速（km/h）映射为 6 类标准气象枚举。
 * 优先级：雪 > 雨 > 雾 > 大风 (>=32 km/h) > 多云/阴 > 晴。
 */
export function mapOpenMeteoToWeather(weatherCode, windSpeedKmh) {
  const code = Number(weatherCode);
  const wind = Number(windSpeedKmh);
  if (Number.isFinite(code)) {
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82) || (code >= 95 && code <= 99)) return 'rain';
    if (code === 45 || code === 48) return 'fog';
  }
  if (Number.isFinite(wind) && wind >= WIND_THRESHOLD_KMH) return 'wind';
  if (Number.isFinite(code) && (code === 2 || code === 3)) return 'cloudy';
  return 'clear';
}

/** 严格白名单构造响应对象，零城市、经纬度、IP 或多余字段透出。 */
function buildWeatherResponse({ mode, source, weather, cached, updatedAt, fallback }) {
  const out = {
    ok: true,
    mode: mode === 'live' ? 'live' : 'offline',
    source: source === 'city' || source === 'auto' ? source : 'offline',
    weather: WEATHER_ENUMS.includes(weather) ? weather : 'clear',
  };
  if (typeof cached === 'boolean') out.cached = cached;
  if (typeof updatedAt === 'number' && Number.isFinite(updatedAt)) out.updatedAt = updatedAt;
  if (fallback === true) out.fallback = true;
  return out;
}

/** 流式读取上游 JSON 响应体，严格限制 <= maxBytes（默认 64 KiB）。 */
async function readBoundedJson(res, maxBytes = WEATHER_MAX_RESPONSE_BYTES) {
  if (!res || !res.ok) throw makeStaticError('WEATHER_UPSTREAM_HTTP');
  const cl = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) {
    try { await res.body?.cancel?.(); } catch {}
    throw makeStaticError('WEATHER_RESPONSE_TOO_LARGE');
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw makeStaticError('WEATHER_RESPONSE_TOO_LARGE');
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    try { return JSON.parse(text); } catch { throw makeStaticError('WEATHER_FORECAST_INVALID'); }
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw makeStaticError('WEATHER_RESPONSE_TOO_LARGE');
  try { return JSON.parse(text); } catch { throw makeStaticError('WEATHER_FORECAST_INVALID'); }
}

function parseFiniteCoordValue(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return NaN;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/** 严格校验经纬度有限性及 [-90, 90] / [-180, 180] 范围。 */
export function parseSafeCoordsPair(rawLat, rawLon) {
  const lat = parseFiniteCoordValue(rawLat);
  const lon = parseFiniteCoordValue(rawLon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

/** 自动 IP 粗定位坐标截断至小数点后 2 位（~1.1 km 精度脱敏）。 */
export function truncateCoords2(coords) {
  const lat = Math.trunc(coords.lat * 100) / 100;
  const lon = Math.trunc(coords.lon * 100) / 100;
  return { lat, lon };
}

function parseGeocodingCoords(geoJson) {
  const first = Array.isArray(geoJson?.results) ? geoJson.results[0] : null;
  if (!first || typeof first !== 'object') return null;
  return parseSafeCoordsPair(first.latitude, first.longitude);
}

function parseIpGeoCoords(ipJson) {
  if (!ipJson || typeof ipJson !== 'object' || Array.isArray(ipJson)) return null;
  return parseSafeCoordsPair(ipJson.latitude, ipJson.longitude);
}

function createSubController(parentSignal, subTimeoutMs) {
  const ctrl = new AbortController();
  let timer = null;
  const onParentAbort = () => {
    try { ctrl.abort(parentSignal.reason || makeStaticError('WEATHER_UPSTREAM_TIMEOUT')); } catch {}
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  if (Number.isFinite(subTimeoutMs) && subTimeoutMs > 0 && !ctrl.signal.aborted) {
    timer = setTimeout(() => {
      try { ctrl.abort(makeStaticError('WEATHER_UPSTREAM_TIMEOUT')); } catch {}
    }, subTimeoutMs);
  }
  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (parentSignal) {
      try { parentSignal.removeEventListener('abort', onParentAbort); } catch {}
    }
  };
  return { controller: ctrl, signal: ctrl.signal, cleanup };
}

/**
 * 构造首页实时天气服务（支持单测注入 fetchImpl / loadPrefs / now / logger 与超时参数）。
 */
export function createHomeWeatherService({
  fetchImpl = (...args) => globalThis.fetch(...args),
  loadPrefs = loadHomeWeatherPrefs,
  now = () => Date.now(),
  logger = (code) => { console.warn(`[home-weather] ${code}`); },
  cacheTtlMs = WEATHER_CACHE_TTL_MS,
  failCooldownMs = WEATHER_FAIL_COOLDOWN_MS,
  failCooldownMaxMs = WEATHER_FAIL_COOLDOWN_MAX_MS,
  timeoutMs = WEATHER_FETCH_TIMEOUT_MS,
  geojsTimeoutMs = WEATHER_GEOJS_TIMEOUT_MS,
  ipsbTimeoutMs = WEATHER_IPSB_TIMEOUT_MS,
  hedgeDelayMs = WEATHER_HEDGE_DELAY_MS,
  geocodingTimeoutMs = WEATHER_GEOCODING_TIMEOUT_MS,
  maxBytes = WEATHER_MAX_RESPONSE_BYTES,
} = {}) {
  let generation = 0;
  const successCacheBySlot = new Map();       // slotKey -> { source, weather, updatedAt, expiresAt }
  const failCooldownBySlot = new Map();       // slotKey -> untilMs
  const consecutiveFailuresBySlot = new Map(); // slotKey -> count
  const inFlightBySlot = new Map();           // slotKey -> { gen, controller, promise }
  const activeControllers = new Set();        // 所有在途 AbortController（供 clearCache 立即强中止）

  /**
   * 5 项原子清理：
   *   1. 递增 generation（隔离旧代际禁止写缓存/冷却）；
   *   2. 对所有旧在途请求执行 controller.abort()；
   *   3. 清空 successCache；
   *   4. 清空 inFlight 映射；
   *   5. 清空全部槽位 failCooldown 与 consecutiveFailures。
   */
  function clearCache() {
    generation += 1;
    for (const ctrl of [...activeControllers]) {
      try { ctrl.abort(makeStaticError('WEATHER_CACHE_CLEARED')); } catch {}
    }
    activeControllers.clear();
    successCacheBySlot.clear();
    inFlightBySlot.clear();
    failCooldownBySlot.clear();
    consecutiveFailuresBySlot.clear();
  }

  function makeFetchOpts(signal) {
    return {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal,
    };
  }

  /** 700ms Hedged 双源 IP 粗定位（主源 GeoJS 1800ms / 备源 IP.SB 1500ms），共享整轮 totalSignal。 */
  async function resolveIpCoordsHedged(totalSignal) {
    if (totalSignal.aborted) throw makeStaticError('WEATHER_UPSTREAM_TIMEOUT');

    return new Promise((resolve, reject) => {
      let settled = false;
      let backupStarted = false;
      let finishedCount = 0;
      let expectedCount = 1;
      let hedgeTimer = null;
      let primarySub = null;
      let backupSub = null;

      const cleanupAll = () => {
        if (hedgeTimer) {
          clearTimeout(hedgeTimer);
          hedgeTimer = null;
        }
        primarySub?.cleanup();
        backupSub?.cleanup();
        try { totalSignal.removeEventListener('abort', onTotalAbort); } catch {}
      };

      const succeed = (coords, winner) => {
        if (settled) return;
        settled = true;
        if (winner === 'primary') {
          try { backupSub?.controller.abort(); } catch {}
        } else {
          try { primarySub?.controller.abort(); } catch {}
        }
        cleanupAll();
        resolve(truncateCoords2(coords));
      };

      const failOne = () => {
        if (settled) return;
        finishedCount += 1;
        if (!backupStarted) {
          // 主源提前失败/坐标非法：不等满 700ms，立即启动备源
          startBackup();
          return;
        }
        if (finishedCount >= expectedCount) {
          settled = true;
          cleanupAll();
          reject(makeStaticError('WEATHER_IP_GEO_FAILED'));
        }
      };

      const onTotalAbort = () => {
        if (settled) return;
        settled = true;
        try { primarySub?.controller.abort(); } catch {}
        try { backupSub?.controller.abort(); } catch {}
        cleanupAll();
        reject(makeStaticError('WEATHER_UPSTREAM_TIMEOUT'));
      };
      totalSignal.addEventListener('abort', onTotalAbort, { once: true });

      const runSource = (label, url, sub) => {
        Promise.resolve()
          .then(() => fetchImpl(url, makeFetchOpts(sub.signal)))
          .then((res) => readBoundedJson(res, maxBytes))
          .then((json) => {
            const coords = parseIpGeoCoords(json);
            if (!coords) throw makeStaticError('WEATHER_BAD_COORDS');
            succeed(coords, label);
          })
          .catch(() => {
            failOne();
          });
      };

      const startBackup = () => {
        if (settled || backupStarted || totalSignal.aborted) return;
        backupStarted = true;
        expectedCount = 2;
        if (hedgeTimer) {
          clearTimeout(hedgeTimer);
          hedgeTimer = null;
        }
        backupSub = createSubController(totalSignal, ipsbTimeoutMs);
        runSource('backup', WEATHER_IPSB_URL, backupSub);
      };

      primarySub = createSubController(totalSignal, geojsTimeoutMs);
      runSource('primary', WEATHER_GEOJS_URL, primarySub);

      if (hedgeDelayMs > 0) {
        hedgeTimer = setTimeout(() => {
          hedgeTimer = null;
          startBackup();
        }, hedgeDelayMs);
      } else {
        startBackup();
      }
    });
  }

  async function resolveCityCoords(city, totalSignal) {
    const geoSub = createSubController(totalSignal, geocodingTimeoutMs);
    try {
      const geoUrl = `${GEOCODING_BASE}?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`;
      const geoRes = await fetchImpl(geoUrl, makeFetchOpts(geoSub.signal));
      const geoJson = await readBoundedJson(geoRes, maxBytes);
      const coords = parseGeocodingCoords(geoJson);
      if (!coords) throw makeStaticError('WEATHER_GEO_NOT_FOUND');
      return coords;
    } finally {
      geoSub.cleanup();
    }
  }

  async function fetchLiveWeather({ city, slotKey, source, reqGen, roundCtrl }) {
    const totalSub = createSubController(roundCtrl.signal, timeoutMs);
    try {
      const coords = source === 'city'
        ? await resolveCityCoords(city, totalSub.signal)
        : await resolveIpCoordsHedged(totalSub.signal);

      // 定位完成后若已被 clearCache 中止或超时，绝不再发起 Forecast 请求
      if (totalSub.signal.aborted || reqGen !== generation) {
        throw makeStaticError('WEATHER_CACHE_CLEARED');
      }

      const fcUrl = `${FORECAST_BASE}?latitude=${encodeURIComponent(String(coords.lat))}&longitude=${encodeURIComponent(String(coords.lon))}&current=weather_code,wind_speed_10m&timezone=auto`;
      const fcRes = await fetchImpl(fcUrl, makeFetchOpts(totalSub.signal));
      const fcJson = await readBoundedJson(fcRes, maxBytes);
      const cur = fcJson?.current;
      if (!cur || typeof cur !== 'object') throw makeStaticError('WEATHER_FORECAST_INVALID');
      const weather = mapOpenMeteoToWeather(cur.weather_code, cur.wind_speed_10m);
      const ts = now();

      if (reqGen === generation) {
        successCacheBySlot.set(slotKey, {
          source,
          weather,
          updatedAt: ts,
          expiresAt: ts + cacheTtlMs,
        });
        failCooldownBySlot.delete(slotKey);
        consecutiveFailuresBySlot.delete(slotKey);
      }
      return buildWeatherResponse({
        mode: 'live',
        source,
        weather,
        cached: false,
        updatedAt: ts,
      });
    } finally {
      totalSub.cleanup();
    }
  }

  async function resolveWeather({ restricted = false } = {}) {
    const prefs = await loadPrefs();
    const enabled = prefs?.enabled !== false;
    const city = typeof prefs?.city === 'string' ? prefs.city.trim() : '';

    // 优先级 1：关闭态（无论本机还是公网受限态）—— 0 外联，立即返离线晴天
    if (!enabled) {
      return buildWeatherResponse({ mode: 'offline', source: 'offline', weather: 'clear' });
    }

    const source = city ? 'city' : 'auto';
    const slotKey = city ? `city:${city}` : 'auto';
    const t = now();

    // 命中有效成功缓存（本机与受限态共用读命中）
    const cached = successCacheBySlot.get(slotKey);
    if (cached && cached.expiresAt > t) {
      return buildWeatherResponse({
        mode: 'live',
        source: cached.source,
        weather: cached.weather,
        cached: true,
        updatedAt: cached.updatedAt,
      });
    }

    // 优先级 2：公网受限态冷未命中或缓存已过期 —— 严禁宿主机外联，直接返离线晴天（不置 fallback）
    if (restricted) {
      return buildWeatherResponse({ mode: 'offline', source: 'offline', weather: 'clear' });
    }

    // 本机失败冷却中 —— 静默降级不打上游
    const cooldownUntil = failCooldownBySlot.get(slotKey) || 0;
    if (cooldownUntil > t) {
      return buildWeatherResponse({ mode: 'offline', source: 'offline', weather: 'clear', fallback: true });
    }

    // 同模式并发去重
    const existing = inFlightBySlot.get(slotKey);
    if (existing && existing.gen === generation) {
      return existing.promise;
    }

    const reqGen = generation;
    const roundCtrl = new AbortController();
    activeControllers.add(roundCtrl);

    const promise = fetchLiveWeather({ city, slotKey, source, reqGen, roundCtrl })
      .catch((err) => {
        // 严格防旧代际回写冷却与失败计数；日志仅记静态错误码，严禁打印原始 err.message / URL
        if (reqGen === generation) {
          const fails = (consecutiveFailuresBySlot.get(slotKey) || 0) + 1;
          consecutiveFailuresBySlot.set(slotKey, fails);
          const cdMs = fails >= 2 ? failCooldownMaxMs : failCooldownMs;
          failCooldownBySlot.set(slotKey, now() + cdMs);
          if (typeof logger === 'function') {
            try { logger(toSafeWeatherErrorCode(err)); } catch {}
          }
        }
        return buildWeatherResponse({ mode: 'offline', source: 'offline', weather: 'clear', fallback: true });
      })
      .finally(() => {
        activeControllers.delete(roundCtrl);
        const cur = inFlightBySlot.get(slotKey);
        if (cur && cur.promise === promise) {
          inFlightBySlot.delete(slotKey);
        }
      });

    inFlightBySlot.set(slotKey, { gen: reqGen, controller: roundCtrl, promise });
    return promise;
  }

  return { resolveWeather, clearCache };
}

const defaultService = createHomeWeatherService();
export function clearHomeWeatherCache() {
  defaultService.clearCache();
}
registerHomeWeatherChangedHook(() => {
  defaultService.clearCache();
});

const router = Router();

// GET /api/home-weather —— 严格忽略所有 req.query，零城市名、坐标、IP 返回，断网/超时一律 200 静默回退 clear。
router.get('/home-weather', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const restricted = isTunnelRestrictedRead(req);
    const payload = await defaultService.resolveWeather({ restricted });
    return res.status(200).json(payload);
  } catch {
    return res.status(200).json(buildWeatherResponse({
      mode: 'offline',
      source: 'offline',
      weather: 'clear',
      fallback: true,
    }));
  }
});

export default router;
