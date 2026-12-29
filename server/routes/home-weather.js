// r349 M7: 首页可选实时天气路由（默认纯离线 0 外联 + 四道安全防线 + 45m 缓存 / 60s 失败冷却 / 并发去重）。
import { Router } from 'express';
import {
  loadHomeWeatherPrefs,
  registerHomeWeatherChangedHook,
} from './prefs.js';

export const WEATHER_CACHE_TTL_MS = 45 * 60 * 1000; // 45 分钟成功缓存
export const WEATHER_FAIL_COOLDOWN_MS = 60 * 1000;  // 60 秒失败短冷却
export const WEATHER_FETCH_TIMEOUT_MS = 4000;       // 两步共享单一总超时 4000ms
export const WEATHER_MAX_RESPONSE_BYTES = 64 * 1024; // 单次上游响应流式硬上限 64 KiB
export const WEATHER_ENUMS = Object.freeze(['clear', 'cloudy', 'rain', 'snow', 'fog', 'wind']);

const GEOCODING_BASE = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST_BASE = 'https://api.open-meteo.com/v1/forecast';
const WIND_THRESHOLD_KMH = 32;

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

/**
 * 流式读取上游 JSON 响应体，严格限制 <= maxBytes（默认 64 KiB），避免恶意/异常超大包占用内存。
 */
async function readBoundedJson(res, maxBytes = WEATHER_MAX_RESPONSE_BYTES) {
  if (!res || !res.ok) throw new Error(`HTTP_${res?.status || 'ERR'}`);
  const cl = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) {
    try { await res.body?.cancel?.(); } catch {}
    throw new Error('RESPONSE_TOO_LARGE');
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
          throw new Error('RESPONSE_TOO_LARGE');
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    return JSON.parse(text);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('RESPONSE_TOO_LARGE');
  return JSON.parse(text);
}

/**
 * 校验地理编码返回的经纬度范围（-90..90 / -180..180），防止非法值拼入二次查询。
 */
function parseSafeCoords(geoJson) {
  const first = Array.isArray(geoJson?.results) ? geoJson.results[0] : null;
  const lat = Number(first?.latitude);
  const lon = Number(first?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

/**
 * 构造无全局硬编码耦合的首页实时天气服务（便于路由直接运行及白盒单测注入可控 fetch/clock）。
 */
export function createHomeWeatherService({
  fetchImpl = (...args) => globalThis.fetch(...args),
  loadPrefs = loadHomeWeatherPrefs,
  now = () => Date.now(),
  cacheTtlMs = WEATHER_CACHE_TTL_MS,
  failCooldownMs = WEATHER_FAIL_COOLDOWN_MS,
  timeoutMs = WEATHER_FETCH_TIMEOUT_MS,
  maxBytes = WEATHER_MAX_RESPONSE_BYTES,
} = {}) {
  let generation = 0;
  let successCache = null; // { city, weather, updatedAt, expiresAt }
  let failCooldown = null; // { city, until }
  let inFlight = null;     // { city, gen, promise }

  function clearCache() {
    generation += 1;
    successCache = null;
    failCooldown = null;
    inFlight = null;
  }

  async function fetchLiveWeather(city, reqGen) {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const reqOpts = {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      ...(signal ? { signal } : {}),
    };

    const geoUrl = `${GEOCODING_BASE}?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`;
    const geoRes = await fetchImpl(geoUrl, reqOpts);
    const geoJson = await readBoundedJson(geoRes, maxBytes);
    const coords = parseSafeCoords(geoJson);
    if (!coords) throw new Error('GEO_NOT_FOUND');

    const fcUrl = `${FORECAST_BASE}?latitude=${encodeURIComponent(String(coords.lat))}&longitude=${encodeURIComponent(String(coords.lon))}&current=weather_code,wind_speed_10m&timezone=auto`;
    const fcRes = await fetchImpl(fcUrl, reqOpts);
    const fcJson = await readBoundedJson(fcRes, maxBytes);
    const cur = fcJson?.current;
    if (!cur || typeof cur !== 'object') throw new Error('FORECAST_INVALID');
    const weather = mapOpenMeteoToWeather(cur.weather_code, cur.wind_speed_10m);
    const ts = now();
    if (reqGen === generation) {
      successCache = {
        city,
        weather,
        updatedAt: ts,
        expiresAt: ts + cacheTtlMs,
      };
      failCooldown = null;
    }
    return { ok: true, mode: 'live', weather, cached: false, updatedAt: ts };
  }

  async function resolveWeather() {
    const prefs = await loadPrefs();
    const enabled = prefs?.enabled === true;
    const city = typeof prefs?.city === 'string' ? prefs.city.trim() : '';

    // 离线态或未填城市：0 外联，恒返 clear
    if (!enabled || !city) {
      return { ok: true, mode: 'offline', weather: 'clear' };
    }

    const t = now();
    if (successCache && successCache.city === city && successCache.expiresAt > t) {
      return {
        ok: true,
        mode: 'live',
        weather: successCache.weather,
        cached: true,
        updatedAt: successCache.updatedAt,
      };
    }

    if (failCooldown && failCooldown.city === city && failCooldown.until > t) {
      return { ok: true, mode: 'offline', weather: 'clear', fallback: true };
    }

    if (inFlight && inFlight.city === city && inFlight.gen === generation) {
      return inFlight.promise;
    }

    const reqGen = generation;
    const promise = fetchLiveWeather(city, reqGen)
      .catch(() => {
        if (reqGen === generation) {
          failCooldown = { city, until: now() + failCooldownMs };
        }
        return { ok: true, mode: 'offline', weather: 'clear', fallback: true };
      })
      .finally(() => {
        if (inFlight && inFlight.promise === promise) {
          inFlight = null;
        }
      });

    inFlight = { city, gen: reqGen, promise };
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

// GET /api/home-weather —— 严格忽略所有 req.query，零城市名与经纬度坐标返回，断网/超时一律 200 静默回退 clear。
router.get('/home-weather', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const payload = await defaultService.resolveWeather();
    return res.status(200).json(payload);
  } catch {
    return res.status(200).json({ ok: true, mode: 'offline', weather: 'clear', fallback: true });
  }
});

export default router;
